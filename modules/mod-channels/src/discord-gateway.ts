import {
  assertSafePublicHttpsUrlResolved,
  isRestrictedHost,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  resolveSafePublicDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import { unrefTimer } from '@goodvibes/contracts';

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

export const DISCORD_FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
export const DISCORD_SESSION_RESET_CLOSE_CODES = new Set([1000, 1001, 4007, 4009]);
const DISCORD_RECONNECT_BASE_MS = 3_000;
const DISCORD_RECONNECT_MAX_MS = 60_000;
const DISCORD_HEARTBEAT_MIN_MS = 5_000;
const DISCORD_HEARTBEAT_MAX_MS = 120_000;
const DISCORD_HELLO_TIMEOUT_MS = 15_000;

class DiscordFatalAuthError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'DiscordFatalAuthError';
    this.status = status;
  }
}

export interface DiscordGatewayPayload {
  readonly op: number;
  readonly d?: unknown;
  readonly s?: number | null | undefined;
  readonly t?: string | null | undefined;
}

export interface DiscordInboundMessage {
  readonly id: string;
  readonly channelId: string;
  readonly authorId: string;
  readonly authorName: string;
  readonly content: string;
  readonly isBot: boolean;
  readonly isSystem?: boolean | undefined;
}

/** A message as Discord describes it; undefined when it has no text or no one wrote it. */
export function discordMessageOf(raw: unknown): DiscordInboundMessage | undefined {
  const d = (raw && typeof raw === 'object' && !Array.isArray(raw))
    ? (raw as {
        id?: unknown;
        channel_id?: unknown;
        content?: unknown;
        author?: { id?: unknown; username?: unknown; bot?: unknown; system?: unknown } | null;
      })
    : {};
  const author = (d.author && typeof d.author === 'object' && !Array.isArray(d.author)) ? d.author : undefined;
  const authorId = typeof author?.id === 'string' ? author.id.trim() : '';
  if (
    typeof d.id !== 'string' || !d.id
    || typeof d.channel_id !== 'string' || !d.channel_id
    || typeof d.content !== 'string' || !d.content.trim()
    || !authorId
  ) return undefined;
  return {
    id: d.id,
    channelId: d.channel_id,
    authorId,
    authorName: typeof author?.username === 'string' && author.username.trim() ? author.username : authorId,
    content: d.content,
    isBot: Boolean(author?.bot),
    isSystem: Boolean(author?.system),
  };
}

/**
 * Discord Gateway v10 WebSocket client lifted from v3 `platform/channels/discord-gateway.ts`:
 * - Fetches `/gateway/bot` URL
 * - Handles op 10 Hello -> jittered Heartbeat (op 1) + HeartbeatAck (op 11) watchdog
 * - Sends op 2 Identify on fresh connect or op 6 Resume when `sessionId` + `resumeGatewayUrl` exist
 * - Handles op 7 Reconnect, op 9 InvalidSession, op 0 `READY` / `MESSAGE_CREATE`
 * - Halts permanently on fatal close codes (4004 Authentication failed, 4010–4014 invalid intents/shard)
 */
export class DiscordGatewayClient {
  private ws: WebSocket | null = null;
  private bootstrapAbort: AbortController | null = null;
  private stopped = false;
  private startGen = 0;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private initialHeartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  private helloTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private lastSeq: number | null = null;
  private sessionId: string | null = null;
  private resumeGatewayUrl: string | null = null;
  private usedResumeUrl = false;
  private attemptedResumeHandshake = false;
  private currentConnectionEstablished = false;
  private awaitingAck = false;
  private fatalCloseCode: number | null = null;
  private reconnectAttempts = 0;
  /** The number of the bot this is connected as. */
  userId: string | undefined;

  constructor(
    private readonly options: {
      readonly botToken: string;
      readonly intents?: number | undefined;
      readonly helloTimeoutMs?: number | undefined;
      readonly fetchImpl?: typeof fetch | undefined;
      readonly dnsLookupFn?: DnsLookupFn | undefined;
      readonly webSocketFactory?: ((url: string) => WebSocket) | undefined;
      readonly onMessage: (msg: DiscordInboundMessage) => void;
      readonly onStateChange?: ((state: 'ready' | 'resumed' | 'disconnected' | 'fatal', detail?: string) => void) | undefined;
    },
  ) {}

  isMadeWith(token: string | undefined): boolean {
    return this.options.botToken === token;
  }

  getState(): {
    readonly sessionId: string | null;
    readonly lastSeq: number | null;
    readonly fatalCloseCode: number | null;
  } {
    return {
      sessionId: this.sessionId,
      lastSeq: this.lastSeq,
      fatalCloseCode: this.fatalCloseCode,
    };
  }

  private formatGatewayWsUrl(rawBase: string): string {
    const parsed = new URL(rawBase);
    if (parsed.username || parsed.password) {
      throw new Error('Refused Discord gateway URL containing embedded credentials');
    }
    if (parsed.protocol !== 'wss:') {
      throw new Error(`Refused non-TLS Discord gateway URL: ${parsed.protocol}`);
    }
    if (isRestrictedHost(parsed.hostname)) {
      throw new Error(`Refused restricted host in Discord gateway URL: ${parsed.hostname}`);
    }
    const host = parsed.hostname.trim().toLowerCase().replace(/\.$/, '');
    if (
      host !== 'discord.gg'
      && !host.endsWith('.discord.gg')
      && host !== 'discord.com'
      && !host.endsWith('.discord.com')
    ) {
      throw new Error(`Refused non-Discord gateway hostname: ${parsed.hostname}`);
    }
    if (!parsed.searchParams.has('v')) parsed.searchParams.set('v', '10');
    if (!parsed.searchParams.has('encoding')) parsed.searchParams.set('encoding', 'json');
    return parsed.toString();
  }

  private async validateResolvedGatewayWsUrl(rawBase: string): Promise<string> {
    const formatted = this.formatGatewayWsUrl(rawBase);
    if (!this.options.webSocketFactory || this.options.dnsLookupFn !== undefined) {
      const parsed = new URL(formatted);
      const httpsEquivalent = `https://${parsed.host}${parsed.pathname}${parsed.search}`;
      await assertSafePublicHttpsUrlResolved(httpsEquivalent, this.options.dnsLookupFn);
    }
    return formatted;
  }

  async resolveGatewayUrl(): Promise<string> {
    const botToken = this.options.botToken.trim();
    if (!botToken || isUnresolvedSecretValue(botToken)) {
      throw new Error('Discord botToken is missing, malformed, or contains an unresolved secret reference');
    }
    if (this.resumeGatewayUrl) return this.validateResolvedGatewayWsUrl(this.resumeGatewayUrl);
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const gatewayApiUrl = 'https://discord.com/api/v10/gateway/bot';
    const headers = { authorization: `Bot ${botToken}` };
    try { this.bootstrapAbort?.abort(); } catch { /* ignore */ }
    const ac = new AbortController();
    this.bootstrapAbort = ac;
    const timer = setTimeout(() => {
      try { ac.abort(new Error('Discord gateway/bot timed out after 15000ms')); } catch { /* ignore */ }
    }, 15_000);
    unrefTimer(timer);
    try {
      let resp: Response;
      if (fetchImpl === fetch) {
        const dest = await resolveSafePublicDestination(gatewayApiUrl, this.options.dnsLookupFn, { requireHttps: true });
        if (ac.signal.aborted) throw new Error('Discord gateway/bot aborted');
        resp = await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, { method: 'GET', headers, signal: ac.signal });
        if (resp.status >= 300 && resp.status < 400) {
          await resp.body?.cancel().catch(() => {});
          throw new Error(`Discord gateway/bot redirect rejected (HTTP ${resp.status})`);
        }
      } else {
        resp = await fetchImpl(gatewayApiUrl, {
          redirect: 'error',
          headers,
          signal: ac.signal,
        });
      }
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => {});
        if (resp.status === 401 || resp.status === 403) {
          throw new DiscordFatalAuthError(resp.status, `Discord gateway/bot auth failed: HTTP ${resp.status}`);
        }
        throw new Error(`Discord gateway/bot failed: HTTP ${resp.status}`);
      }
      const rawData = await readBoundedJsonWithAbort(resp, 64 * 1024, 'Discord gateway', ac.signal);
      const data = (rawData && typeof rawData === 'object' && !Array.isArray(rawData))
        ? (rawData as { url?: unknown })
        : {};
      const wsUrl = await this.validateResolvedGatewayWsUrl(
        typeof data.url === 'string' && data.url ? data.url : 'wss://gateway.discord.gg',
      );
      if (ac.signal.aborted) throw new Error('Discord gateway/bot aborted');
      return wsUrl;
    } finally {
      clearTimeout(timer);
      if (this.bootstrapAbort === ac) this.bootstrapAbort = null;
    }
  }

  async start(): Promise<void> {
    this.reconnectAttempts = 0;
    return this.connectInternal();
  }

  private async connectInternal(): Promise<void> {
    try { this.bootstrapAbort?.abort(); } catch { /* ignore */ }
    this.bootstrapAbort = null;
    this.clearHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try { this.ws.close(1000); } catch { /* ignore */ }
      this.ws = null;
    }
    this.stopped = false;
    this.fatalCloseCode = null;
    const gen = ++this.startGen;
    const attemptedResume = Boolean(this.resumeGatewayUrl);
    this.usedResumeUrl = attemptedResume;
    this.attemptedResumeHandshake = false;
    this.currentConnectionEstablished = false;
    let url: string;
    try {
      url = await this.resolveGatewayUrl();
    } catch (err) {
      if (this.stopped || gen !== this.startGen) return;
      this.resumeGatewayUrl = null;
      this.usedResumeUrl = false;
      throw err;
    }
    if (this.stopped || gen !== this.startGen) return;
    let ws: WebSocket;
    try {
      ws = this.options.webSocketFactory ? this.options.webSocketFactory(url) : new WebSocket(url);
    } catch (err) {
      if (attemptedResume) {
        this.resumeGatewayUrl = null;
        this.usedResumeUrl = false;
      }
      throw err;
    }
    if (this.stopped || gen !== this.startGen) {
      try { ws.close(1000); } catch { /* ignore */ }
      return;
    }
    this.ws = ws;
    this.startHelloTimeout(gen, ws);

    ws.addEventListener('message', (ev) => {
      if (this.ws !== ws) return;
      this.handleRawPayload(String(ev.data), (out) => {
        try { ws.send(JSON.stringify(out)); } catch { /* ignore */ }
      });
    });

    ws.addEventListener('close', (ev) => {
      if (this.ws !== ws) return;
      this.clearHelloTimeout();
      this.clearHeartbeat();
      this.ws = null;
      const code = (ev as CloseEvent).code ?? 1000;
      const failedResumeAttempt = (this.usedResumeUrl || this.attemptedResumeHandshake) && !this.currentConnectionEstablished;
      if (DISCORD_SESSION_RESET_CLOSE_CODES.has(code) || failedResumeAttempt) {
        this.clearSessionState();
      }
      this.usedResumeUrl = false;
      this.attemptedResumeHandshake = false;
      this.currentConnectionEstablished = false;
      if (DISCORD_FATAL_CLOSE_CODES.has(code)) {
        this.clearSessionState();
        this.fatalCloseCode = code;
        this.stopped = true;
        this.options.onStateChange?.('fatal', `Discord fatal close code ${code}`);
        return;
      }
      this.options.onStateChange?.('disconnected', `close ${code}`);
      if (!this.stopped) this.scheduleReconnect();
    });
  }

  /**
   * Pure state-machine payload processor — directly testable without live sockets.
   */
  handleRawPayload(raw: string, send: (payload: DiscordGatewayPayload) => void): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const pkt = parsed as DiscordGatewayPayload;
    if (typeof pkt.s === 'number') this.lastSeq = pkt.s;

    // Op 10: Hello
    if (pkt.op === 10) {
      this.clearHelloTimeout();
      const helloData = (pkt.d && typeof pkt.d === 'object' && !Array.isArray(pkt.d))
        ? (pkt.d as { heartbeat_interval?: number })
        : undefined;
      const rawInterval = Number(helloData?.heartbeat_interval);
      const intervalMs = Number.isFinite(rawInterval)
        ? Math.min(DISCORD_HEARTBEAT_MAX_MS, Math.max(DISCORD_HEARTBEAT_MIN_MS, Math.floor(rawInterval)))
        : 41_250;
      this.startHeartbeat(intervalMs, send);
      const botToken = this.options.botToken.trim();
      if (this.sessionId && this.lastSeq !== null) {
        this.attemptedResumeHandshake = true;
        send({
          op: 6,
          d: { token: botToken, session_id: this.sessionId, seq: this.lastSeq },
        });
      } else {
        // Default intents: GUILDS (1) | GUILD_MESSAGES (512) | DIRECT_MESSAGES (4096) | MESSAGE_CONTENT (32768)
        send({
          op: 2,
          d: {
            token: botToken,
            intents: this.options.intents ?? (1 | 512 | 4096 | 32768),
            properties: { os: process.platform, browser: 'goodvibes', device: 'goodvibes' },
          },
        });
      }
      return;
    }

    // Op 1: Server-requested immediate heartbeat
    if (pkt.op === 1) {
      send({ op: 1, d: this.lastSeq });
      return;
    }

    // Op 11: Heartbeat ACK
    if (pkt.op === 11) {
      this.awaitingAck = false;
      return;
    }

    // Op 7: Reconnect
    if (pkt.op === 7) {
      this.clearHeartbeat();
      this.forceReconnectSocket(4000, this.currentConnectionEstablished);
      return;
    }

    // Op 9: Invalid Session (d === true means resumable; false means drop session)
    if (pkt.op === 9) {
      this.clearHeartbeat();
      if (pkt.d !== true) {
        this.clearSessionState();
      }
      // If Invalid Session occurs during a Resume handshake (not yet established), never preserve stale session state.
      this.forceReconnectSocket(4000, pkt.d === true && this.currentConnectionEstablished);
      return;
    }

    // Op 0: Dispatch
    if (pkt.op === 0) {
      if (pkt.t === 'READY') {
        const d = (pkt.d && typeof pkt.d === 'object' && !Array.isArray(pkt.d))
          ? (pkt.d as { session_id?: unknown; resume_gateway_url?: unknown; user?: { id?: unknown } | null })
          : {};
        if (typeof d.user?.id === 'string') this.userId = d.user.id;
        if (typeof d.session_id === 'string' && d.session_id) this.sessionId = d.session_id;
        if (typeof d.resume_gateway_url === 'string' && d.resume_gateway_url) {
          try { this.resumeGatewayUrl = this.formatGatewayWsUrl(d.resume_gateway_url); } catch { this.resumeGatewayUrl = null; }
        }
        this.attemptedResumeHandshake = false;
        this.currentConnectionEstablished = true;
        this.reconnectAttempts = 0;
        this.options.onStateChange?.('ready');
      } else if (pkt.t === 'RESUMED') {
        this.attemptedResumeHandshake = false;
        this.currentConnectionEstablished = true;
        this.reconnectAttempts = 0;
        this.options.onStateChange?.('resumed');
      } else if (pkt.t === 'MESSAGE_CREATE') {
        const message = discordMessageOf(pkt.d);
        if (message) this.options.onMessage(message);
      }
    }
  }

  private startHelloTimeout(gen: number, wsRef: WebSocket): void {
    this.clearHelloTimeout();
    const rawTimeout = this.options.helloTimeoutMs ?? DISCORD_HELLO_TIMEOUT_MS;
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.min(DISCORD_HEARTBEAT_MAX_MS, Math.max(50, Math.floor(rawTimeout)))
      : DISCORD_HELLO_TIMEOUT_MS;
    this.helloTimer = setTimeout(() => {
      this.helloTimer = null;
      if (this.stopped || gen !== this.startGen || this.ws !== wsRef) return;
      this.forceReconnectSocket(4000, false);
    }, timeoutMs);
    unrefTimer(this.helloTimer);
  }

  private clearHelloTimeout(): void {
    if (this.helloTimer) {
      clearTimeout(this.helloTimer);
      this.helloTimer = null;
    }
  }

  private startHeartbeat(intervalMs: number, send: (payload: DiscordGatewayPayload) => void): void {
    this.clearHeartbeat();
    this.awaitingAck = false;
    const safeIntervalMs = Number.isFinite(intervalMs)
      ? Math.min(DISCORD_HEARTBEAT_MAX_MS, Math.max(DISCORD_HEARTBEAT_MIN_MS, Math.floor(intervalMs)))
      : 41_250;
    const gen = this.startGen;
    const wsRef = this.ws;
    const beat = (): void => {
      if (this.stopped || gen !== this.startGen || this.ws !== wsRef || !this.ws) {
        this.clearHeartbeat();
        return;
      }
      if (this.awaitingAck) {
        // Missed Heartbeat ACK -> zombie connection; stop heartbeat timer, force reconnect and clear stale resume URL
        this.clearHeartbeat();
        this.resumeGatewayUrl = null;
        this.forceReconnectSocket(4000, this.currentConnectionEstablished);
        return;
      }
      this.awaitingAck = true;
      send({ op: 1, d: this.lastSeq });
    };
    // Discord Gateway v10 requires jittering the initial heartbeat by `interval * random()`
    const firstDelay = Math.max(50, Math.floor(safeIntervalMs * Math.random()));
    this.initialHeartbeatTimer = setTimeout(() => {
      this.initialHeartbeatTimer = null;
      if (this.stopped || gen !== this.startGen || this.ws !== wsRef || !this.ws) return;
      beat();
      if (this.stopped || gen !== this.startGen || this.ws !== wsRef || !this.ws) return;
      this.heartbeatTimer = setInterval(beat, safeIntervalMs);
      unrefTimer(this.heartbeatTimer);
    }, firstDelay);
    unrefTimer(this.initialHeartbeatTimer);
  }

  private clearSessionState(): void {
    this.sessionId = null;
    this.lastSeq = null;
    this.resumeGatewayUrl = null;
  }

  private forceReconnectSocket(code = 4000, preserveSession = false): void {
    this.clearHelloTimeout();
    this.clearHeartbeat();
    const sock = this.ws;
    const failedResumeAttempt = (this.usedResumeUrl || this.attemptedResumeHandshake) && !this.currentConnectionEstablished;
    if (!preserveSession && (DISCORD_SESSION_RESET_CLOSE_CODES.has(code) || failedResumeAttempt)) {
      this.clearSessionState();
    }
    if (!sock) {
      this.usedResumeUrl = false;
      this.attemptedResumeHandshake = false;
      this.currentConnectionEstablished = false;
      if (!this.stopped) this.scheduleReconnect();
      return;
    }
    // Detach immediately before calling sock.close(code) so half-open TCP drops cannot
    // stall reconnect waiting for a WebSocket close handshake that never arrives.
    this.ws = null;
    this.usedResumeUrl = false;
    this.attemptedResumeHandshake = false;
    this.currentConnectionEstablished = false;
    try {
      if (sock.readyState !== 3) {
        sock.close(code);
      }
    } catch { /* ignore */ }
    this.options.onStateChange?.('disconnected', `forced close ${code}`);
    if (!this.stopped) this.scheduleReconnect();
  }

  private clearHeartbeat(): void {
    if (this.initialHeartbeatTimer) {
      clearTimeout(this.initialHeartbeatTimer);
      this.initialHeartbeatTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const gen = this.startGen;
    const expDelay = Math.min(DISCORD_RECONNECT_MAX_MS, DISCORD_RECONNECT_BASE_MS * (2 ** Math.min(this.reconnectAttempts, 6)));
    const delay = Math.max(50, Math.round(expDelay * (0.5 + Math.random() * 0.5)));
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped || gen !== this.startGen) return;
      const attemptGen = this.startGen + 1;
      void this.connectInternal().catch((err) => {
        if (this.stopped || this.startGen !== attemptGen) return;
        if (err instanceof DiscordFatalAuthError) {
          this.clearSessionState();
          this.fatalCloseCode = 4004;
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
    try { this.bootstrapAbort?.abort(); } catch { /* ignore */ }
    this.bootstrapAbort = null;
    this.clearHelloTimeout();
    this.clearHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    try { this.ws?.close(1000); } catch { /* ignore */ }
    this.ws = null;
    this.clearSessionState();
    this.usedResumeUrl = false;
    this.attemptedResumeHandshake = false;
    this.currentConnectionEstablished = false;
  }
}
