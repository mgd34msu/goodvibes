import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  assertSafePublicHttpsUrlResolved,
  isRestrictedHost,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  resolveSafePublicDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import { unrefTimer } from '@goodvibes/contracts';

export interface SlackSocketEnvelope {
  readonly envelope_id?: string | undefined;
  readonly type?: string | undefined;
  readonly payload?: Record<string, unknown> | undefined;
  readonly reason?: string | undefined;
}

export interface SlackSocketEvent {
  readonly envelopeId?: string | undefined;
  readonly eventId?: string | undefined;
  readonly clientMsgId?: string | undefined;
  readonly eventTs?: string | undefined;
  readonly type: string;
  readonly channelId?: string | undefined;
  readonly sender?: string | undefined;
  readonly text?: string | undefined;
  readonly raw: Record<string, unknown>;
}

const SLACK_RECONNECT_BASE_MS = 3_000;
const SLACK_RECONNECT_MAX_MS = 60_000;
const SLACK_CONNECT_TIMEOUT_MS = 15_000;
const SLACK_IDLE_TIMEOUT_MS = 90_000;
const SLACK_PING_INTERVAL_MS = 30_000;
const SLACK_HEALTHY_CONNECTION_MS = 5_000;

interface PingCapableWebSocket extends WebSocket {
  ping?: (data?: string | BufferSource) => void;
}
const SLACK_FATAL_AUTH_ERRORS = new Set([
  'invalid_auth',
  'token_revoked',
  'token_expired',
  'account_inactive',
  'not_authed',
  'missing_scope',
]);

class SlackFatalAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SlackFatalAuthError';
  }
}

const UNRESOLVED_SECRET_REF_RE = /(?:^|[\s=,;:'"])(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;

function isUnresolvedSecretValue(value: string): boolean {
  return /[\r\n\0]/.test(value) || UNRESOLVED_SECRET_REF_RE.test(value);
}

async function readBoundedJsonWithAbort(
  resp: Response,
  maxBytes: number,
  label: string,
  signal: AbortSignal,
): Promise<unknown> {
  if (signal.aborted) {
    await resp.body?.cancel().catch(() => {});
    throw signal.reason instanceof Error ? signal.reason : new Error(`${label} aborted`);
  }
  return new Promise<unknown>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      void resp.body?.cancel().catch(() => {});
      reject(signal.reason instanceof Error ? signal.reason : new Error(`${label} aborted`));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    readBoundedJsonStrict(resp, maxBytes, label).then(
      (val) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Verify Slack Events API / Slash Command `X-Slack-Signature` (`v0=<hex>`) using
 * constant-time HMAC-SHA256 comparison and a 5-minute replay timestamp window.
 */
export function verifySlackWebhookSignature(params: {
  readonly signingSecret: string;
  readonly timestampSec: string;
  readonly rawBody: string;
  readonly signatureHeader: string;
  readonly nowMs?: number | undefined;
}): boolean {
  const secret = params.signingSecret.trim();
  if (!secret || isUnresolvedSecretValue(secret)) return false;
  const timestamp = params.timestampSec.trim();
  if (!/^\d{1,12}$/.test(timestamp)) return false;
  const ts = Number.parseInt(timestamp, 10);
  if (!Number.isFinite(ts)) return false;
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  if (Math.abs(nowSec - ts) > 300) return false;
  const signature = params.signatureHeader.trim();
  if (!signature.startsWith('v0=')) return false;

  const base = `v0:${timestamp}:${params.rawBody}`;
  const expected = `v0=${createHmac('sha256', secret).update(base).digest('hex')}`;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signature, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Slack Socket Mode WebSocket client lifted from v3 `platform/channels/slack-socket.ts`:
 * - Calls `apps.connections.open` using the app-level token (`SLACK_APP_TOKEN`)
 * - Immediately ACKs every `envelope_id` over WebSocket
 * - Reconnects cleanly on `disconnect` envelopes or socket drops until `stop()` is called
 */
export class SlackSocketModeClient {
  private ws: WebSocket | null = null;
  private bootstrapAbort: AbortController | null = null;
  private stopped = false;
  private startGen = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private healthyTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private connected = false;
  private lastSignAt: number | undefined;

  constructor(
    private readonly options: {
      readonly appToken: string;
      readonly connectTimeoutMs?: number | undefined;
      readonly idleTimeoutMs?: number | undefined;
      readonly pingIntervalMs?: number | undefined;
      readonly healthyConnectionMs?: number | undefined;
      readonly fetchImpl?: typeof fetch | undefined;
      readonly dnsLookupFn?: DnsLookupFn | undefined;
      readonly webSocketFactory?: ((url: string) => WebSocket) | undefined;
      readonly onEvent: (ev: SlackSocketEvent) => void;
      /** From now on Slack brings what is written, each time the connection begins. */
      readonly onReady?: (() => void) | undefined;
      readonly onStateChange?: ((state: 'connected' | 'disconnected' | 'error' | 'fatal', detail?: string) => void) | undefined;
    },
  ) {}

  isConnected(): boolean {
    return this.connected;
  }

  /** When something came from Slack last. After this computer slept, that is before its sleep. */
  get aliveAt(): number | undefined {
    return this.lastSignAt;
  }

  isMadeWith(token: string | undefined): boolean {
    return this.options.appToken === token;
  }

  async openSocketUrl(): Promise<string> {
    const appToken = this.options.appToken.trim();
    if (!appToken || isUnresolvedSecretValue(appToken)) {
      throw new Error('Slack appToken is missing, malformed, or contains an unresolved secret reference');
    }
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const openApiUrl = 'https://slack.com/api/apps.connections.open';
    const headers = { authorization: `Bearer ${appToken}`, 'content-type': 'application/x-www-form-urlencoded' };
    try { this.bootstrapAbort?.abort(); } catch { /* ignore */ }
    const ac = new AbortController();
    this.bootstrapAbort = ac;
    const timer = setTimeout(() => {
      try { ac.abort(new Error('Slack apps.connections.open timed out after 15000ms')); } catch { /* ignore */ }
    }, 15_000);
    unrefTimer(timer);
    try {
      let resp: Response;
      if (fetchImpl === fetch) {
        const dest = await resolveSafePublicDestination(openApiUrl, this.options.dnsLookupFn, { requireHttps: true });
        if (ac.signal.aborted) throw new Error('Slack apps.connections.open aborted');
        resp = await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, { method: 'POST', headers, signal: ac.signal });
        if (resp.status >= 300 && resp.status < 400) {
          await resp.body?.cancel().catch(() => {});
          throw new Error(`Slack apps.connections.open redirect rejected (HTTP ${resp.status})`);
        }
      } else {
        resp = await fetchImpl(openApiUrl, {
          method: 'POST',
          redirect: 'error',
          headers,
          signal: ac.signal,
        });
      }
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => {});
        if (resp.status === 401 || resp.status === 403) {
          throw new SlackFatalAuthError(`Slack apps.connections.open auth failed: HTTP ${resp.status}`);
        }
        throw new Error(`Slack apps.connections.open failed: HTTP ${resp.status}`);
      }
      const rawData = await readBoundedJsonWithAbort(resp, 64 * 1024, 'Slack connections.open', ac.signal);
      const data = (rawData && typeof rawData === 'object' && !Array.isArray(rawData))
        ? (rawData as { ok?: boolean; url?: string; error?: string })
        : {};
      if (!data.ok || typeof data.url !== 'string' || !data.url) {
        const errCode = typeof data.error === 'string' ? data.error : 'unknown error';
        if (SLACK_FATAL_AUTH_ERRORS.has(errCode)) {
          throw new SlackFatalAuthError(`Slack Socket Mode auth rejected: ${errCode}`);
        }
        throw new Error(`Slack Socket Mode rejected: ${errCode}`);
      }
      const parsed = new URL(data.url);
      if (parsed.username || parsed.password) {
        throw new Error('Refused Slack Socket Mode URL containing embedded credentials');
      }
      if (parsed.protocol !== 'wss:') throw new Error(`Refused non-TLS Slack Socket Mode URL: ${parsed.protocol}`);
      if (isRestrictedHost(parsed.hostname)) {
        throw new Error(`Refused restricted host in Slack Socket Mode URL: ${parsed.hostname}`);
      }
      const host = parsed.hostname.trim().toLowerCase().replace(/\.$/, '');
      if (
        host !== 'slack-msgs.com'
        && !host.endsWith('.slack-msgs.com')
        && host !== 'slack.com'
        && !host.endsWith('.slack.com')
      ) {
        throw new Error(`Refused non-Slack Socket Mode hostname: ${parsed.hostname}`);
      }
      if (!this.options.webSocketFactory || this.options.dnsLookupFn !== undefined) {
        const httpsEquivalent = `https://${parsed.host}${parsed.pathname}${parsed.search}`;
        await assertSafePublicHttpsUrlResolved(httpsEquivalent, this.options.dnsLookupFn);
        if (ac.signal.aborted) throw new Error('Slack apps.connections.open aborted');
      }
      return parsed.toString();
    } finally {
      clearTimeout(timer);
      if (this.bootstrapAbort === ac) this.bootstrapAbort = null;
    }
  }

  async start(): Promise<void> {
    this.reconnectAttempts = 0;
    return this.connectInternal();
  }

  private clearConnectionTimers(): void {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.healthyTimer) {
      clearTimeout(this.healthyTimer);
      this.healthyTimer = null;
    }
  }

  private getEffectiveIdleTimeoutMs(): number {
    const rawIdle = this.options.idleTimeoutMs ?? SLACK_IDLE_TIMEOUT_MS;
    return Number.isFinite(rawIdle) && rawIdle > 0
      ? Math.min(3_600_000, Math.max(50, Math.floor(rawIdle)))
      : SLACK_IDLE_TIMEOUT_MS;
  }

  private resetIdleTimer(gen: number, wsRef: WebSocket): void {
    this.lastSignAt = Date.now();
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const pingCapable = wsRef as PingCapableWebSocket;
    if (typeof pingCapable.ping !== 'function' && this.options.idleTimeoutMs === undefined) {
      // Without RFC 6455 ping/pong liveness support, do not tear down healthy quiet connections on an application-frame timer.
      return;
    }
    const idleMs = this.getEffectiveIdleTimeoutMs();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.stopped || gen !== this.startGen || this.ws !== wsRef) return;
      this.forceReconnectSocket('idle watchdog timeout');
    }, idleMs);
    unrefTimer(this.idleTimer);
  }

  private startPingKeepalive(gen: number, wsRef: WebSocket): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    const pingCapable = wsRef as PingCapableWebSocket;
    if (typeof pingCapable.ping !== 'function') return;
    const idleMs = this.getEffectiveIdleTimeoutMs();
    const defaultPingMs = Math.max(25, Math.min(SLACK_PING_INTERVAL_MS, Math.floor(idleMs / 3)));
    const rawPing = this.options.pingIntervalMs ?? defaultPingMs;
    const pingMs = Number.isFinite(rawPing) && rawPing > 0
      ? Math.min(Math.max(25, Math.floor(idleMs / 2)), Math.max(25, Math.floor(rawPing)))
      : defaultPingMs;
    this.pingTimer = setInterval(() => {
      if (this.stopped || gen !== this.startGen || this.ws !== wsRef || !this.connected) return;
      if (wsRef.readyState !== 1) return;
      try {
        pingCapable.ping?.();
      } catch {
        // Ignore ping errors; idle watchdog or close event will trigger reconnect.
      }
    }, pingMs);
    unrefTimer(this.pingTimer);
  }

  private forceReconnectSocket(reason?: string): void {
    this.clearConnectionTimers();
    const sock = this.ws;
    this.ws = null;
    this.connected = false;
    if (sock) {
      try {
        if (sock.readyState !== 3) sock.close();
      } catch { /* ignore */ }
    }
    this.options.onStateChange?.('disconnected', reason);
    if (!this.stopped) this.scheduleReconnect();
  }

  private async connectInternal(): Promise<void> {
    try { this.bootstrapAbort?.abort(); } catch { /* ignore */ }
    this.bootstrapAbort = null;
    this.clearConnectionTimers();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }
    this.connected = false;
    this.stopped = false;
    const gen = ++this.startGen;
    let wsUrl: string;
    try {
      wsUrl = await this.openSocketUrl();
    } catch (err) {
      if (this.stopped || gen !== this.startGen) return;
      throw err;
    }
    if (this.stopped || gen !== this.startGen) return;
    const ws = this.options.webSocketFactory ? this.options.webSocketFactory(wsUrl) : new WebSocket(wsUrl);
    if (this.stopped || gen !== this.startGen) {
      try { ws.close(); } catch { /* ignore */ }
      return;
    }
    this.ws = ws;

    const rawConnect = this.options.connectTimeoutMs ?? SLACK_CONNECT_TIMEOUT_MS;
    const connectMs = Number.isFinite(rawConnect) && rawConnect > 0
      ? Math.min(300_000, Math.max(50, Math.floor(rawConnect)))
      : SLACK_CONNECT_TIMEOUT_MS;
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (this.stopped || gen !== this.startGen || this.ws !== ws) return;
      this.forceReconnectSocket('connect timeout');
    }, connectMs);
    unrefTimer(this.connectTimer);

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      if (this.connectTimer) {
        clearTimeout(this.connectTimer);
        this.connectTimer = null;
      }
      this.connected = true;
      this.resetIdleTimer(gen, ws);
      this.startPingKeepalive(gen, ws);
      // Do NOT reset backoff immediately on open — wait for sustained health or a Slack hello frame.
      const rawHealthy = this.options.healthyConnectionMs ?? SLACK_HEALTHY_CONNECTION_MS;
      const healthyMs = Number.isFinite(rawHealthy) && rawHealthy >= 0
        ? Math.min(300_000, Math.floor(rawHealthy))
        : SLACK_HEALTHY_CONNECTION_MS;
      if (this.healthyTimer) clearTimeout(this.healthyTimer);
      this.healthyTimer = setTimeout(() => {
        this.healthyTimer = null;
        if (this.stopped || gen !== this.startGen || this.ws !== ws || !this.connected) return;
        this.reconnectAttempts = 0;
      }, healthyMs);
      unrefTimer(this.healthyTimer);
      this.options.onStateChange?.('connected');
    });

    const onControlFrame = (): void => {
      if (this.ws !== ws) return;
      this.resetIdleTimer(gen, ws);
    };
    (ws as EventTarget).addEventListener('ping', onControlFrame);
    (ws as EventTarget).addEventListener('pong', onControlFrame);

    ws.addEventListener('message', (ev) => {
      if (this.ws !== ws) return;
      this.resetIdleTimer(gen, ws);
      this.handleRawFrame(String(ev.data), (ackPayload) => {
        try { ws.send(ackPayload); } catch { /* ignore */ }
      });
    });

    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      this.clearConnectionTimers();
      this.connected = false;
      this.ws = null;
      this.options.onStateChange?.('disconnected');
      if (!this.stopped) this.scheduleReconnect();
    });

    ws.addEventListener('error', () => {
      if (this.ws !== ws) return;
      this.options.onStateChange?.('error', 'WebSocket error');
    });
  }

  /** Exposed cleanly for deterministic frame-level unit testing without opening live sockets. */
  handleRawFrame(rawData: string, sendAck: (json: string) => void): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawData) as unknown;
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const env = parsed as SlackSocketEnvelope;
    if (typeof env.envelope_id === 'string' && env.envelope_id) {
      sendAck(JSON.stringify({ envelope_id: env.envelope_id }));
    }
    if (env.type === 'hello') {
      this.reconnectAttempts = 0;
      this.options.onReady?.();
      return;
    }
    if (env.type === 'disconnect') {
      // Detach immediately so half-open TCP sockets cannot stall reconnect waiting for a close handshake.
      if (this.ws) {
        this.forceReconnectSocket(typeof env.reason === 'string' ? `disconnect: ${env.reason}` : 'disconnect');
      }
      return;
    }
    if (env.type === 'events_api' && env.payload && typeof env.payload === 'object' && !Array.isArray(env.payload)) {
      const rawInner = env.payload['event'];
      const inner = (rawInner && typeof rawInner === 'object' && !Array.isArray(rawInner))
        ? (rawInner as Record<string, unknown>)
        : {};
      const evType = typeof inner['type'] === 'string' ? inner['type'] : 'events_api';
      const eventId = typeof env.payload['event_id'] === 'string' && env.payload['event_id'].trim()
        ? env.payload['event_id'].trim()
        : undefined;
      const clientMsgId = typeof inner['client_msg_id'] === 'string' && inner['client_msg_id'].trim()
        ? inner['client_msg_id'].trim()
        : undefined;
      const eventTs = typeof inner['ts'] === 'string' && inner['ts'].trim()
        ? inner['ts'].trim()
        : undefined;
      this.options.onEvent({
        ...(typeof env.envelope_id === 'string' && env.envelope_id ? { envelopeId: env.envelope_id } : {}),
        ...(eventId ? { eventId } : {}),
        ...(clientMsgId ? { clientMsgId } : {}),
        ...(eventTs ? { eventTs } : {}),
        type: evType,
        ...(typeof inner['channel'] === 'string' ? { channelId: inner['channel'] } : {}),
        ...(typeof inner['user'] === 'string' ? { sender: inner['user'] } : {}),
        ...(typeof inner['text'] === 'string' ? { text: inner['text'] } : {}),
        raw: inner,
      });
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const gen = this.startGen;
    const expDelay = Math.min(SLACK_RECONNECT_MAX_MS, SLACK_RECONNECT_BASE_MS * (2 ** Math.min(this.reconnectAttempts, 6)));
    const delay = Math.max(50, Math.round(expDelay * (0.5 + Math.random() * 0.5)));
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped || gen !== this.startGen) return;
      const attemptGen = this.startGen + 1;
      void this.connectInternal().catch((err) => {
        if (this.stopped || this.startGen !== attemptGen) return;
        if (err instanceof SlackFatalAuthError) {
          this.stopped = true;
          this.options.onStateChange?.('fatal', err.message);
          return;
        }
        this.scheduleReconnect();
      });
    }, delay);
    unrefTimer(this.reconnectTimer);
  }

  stop(): void {
    this.stopped = true;
    this.startGen += 1;
    this.reconnectAttempts = 0;
    this.connected = false;
    this.clearConnectionTimers();
    try { this.bootstrapAbort?.abort(); } catch { /* ignore */ }
    this.bootstrapAbort = null;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    try { this.ws?.close(); } catch { /* ignore */ }
    this.ws = null;
  }
}
