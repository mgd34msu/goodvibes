import { createHmac, timingSafeEqual } from 'node:crypto';
import { readBoundedJsonStrict } from '@goodvibes/sandbox';

export interface SlackSocketEnvelope {
  readonly envelope_id?: string | undefined;
  readonly type?: string | undefined;
  readonly payload?: Record<string, unknown> | undefined;
  readonly reason?: string | undefined;
}

export interface SlackSocketEvent {
  readonly envelopeId?: string | undefined;
  readonly type: string;
  readonly channelId?: string | undefined;
  readonly sender?: string | undefined;
  readonly text?: string | undefined;
  readonly raw: Record<string, unknown>;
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
  if (!/^\d{1,12}$/.test(params.timestampSec.trim())) return false;
  const ts = Number.parseInt(params.timestampSec.trim(), 10);
  if (!Number.isFinite(ts)) return false;
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  if (Math.abs(nowSec - ts) > 300) return false;
  if (!params.signatureHeader.startsWith('v0=')) return false;

  const base = `v0:${params.timestampSec}:${params.rawBody}`;
  const expected = `v0=${createHmac('sha256', params.signingSecret).update(base).digest('hex')}`;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(params.signatureHeader, 'utf8');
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
  private stopped = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private connected = false;

  constructor(
    private readonly options: {
      readonly appToken: string;
      readonly fetchImpl?: typeof fetch | undefined;
      readonly webSocketFactory?: ((url: string) => WebSocket) | undefined;
      readonly onEvent: (ev: SlackSocketEvent) => void;
      readonly onStateChange?: ((state: 'connected' | 'disconnected' | 'error', detail?: string) => void) | undefined;
    },
  ) {}

  isConnected(): boolean {
    return this.connected;
  }

  async openSocketUrl(): Promise<string> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const resp = await fetchImpl('https://slack.com/api/apps.connections.open', {
      method: 'POST',
      headers: { authorization: `Bearer ${this.options.appToken}`, 'content-type': 'application/x-www-form-urlencoded' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) throw new Error(`Slack apps.connections.open failed: HTTP ${resp.status}`);
    const data = (await readBoundedJsonStrict(resp, 64 * 1024, 'Slack connections.open')) as { ok?: boolean; url?: string; error?: string };
    if (!data.ok || !data.url) throw new Error(`Slack Socket Mode rejected: ${data.error ?? 'unknown error'}`);
    const parsed = new URL(data.url);
    if (parsed.protocol !== 'wss:') throw new Error(`Refused non-TLS Slack Socket Mode URL: ${parsed.protocol}`);
    return parsed.toString();
  }

  async start(): Promise<void> {
    this.stop();
    this.stopped = false;
    const wsUrl = await this.openSocketUrl();
    const ws = this.options.webSocketFactory ? this.options.webSocketFactory(wsUrl) : new WebSocket(wsUrl);
    this.ws = ws;

    ws.addEventListener('open', () => {
      this.connected = true;
      this.options.onStateChange?.('connected');
    });

    ws.addEventListener('message', (ev) => {
      this.handleRawFrame(String(ev.data), (ackPayload) => {
        try { ws.send(ackPayload); } catch { /* ignore */ }
      });
    });

    ws.addEventListener('close', () => {
      this.connected = false;
      this.ws = null;
      this.options.onStateChange?.('disconnected');
      if (!this.stopped) this.scheduleReconnect();
    });

    ws.addEventListener('error', () => {
      this.options.onStateChange?.('error', 'WebSocket error');
    });
  }

  /** Exposed cleanly for deterministic frame-level unit testing without opening live sockets. */
  handleRawFrame(rawData: string, sendAck: (json: string) => void): void {
    let env: SlackSocketEnvelope;
    try {
      env = JSON.parse(rawData) as SlackSocketEnvelope;
    } catch {
      return;
    }
    if (env.envelope_id) {
      sendAck(JSON.stringify({ envelope_id: env.envelope_id }));
    }
    if (env.type === 'disconnect') {
      try { this.ws?.close(); } catch { /* ignore */ }
      return;
    }
    if (env.type === 'events_api' && env.payload) {
      const inner = (env.payload['event'] as Record<string, unknown> | undefined) ?? {};
      const evType = typeof inner['type'] === 'string' ? inner['type'] : 'events_api';
      this.options.onEvent({
        ...(env.envelope_id ? { envelopeId: env.envelope_id } : {}),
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
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped) void this.start().catch(() => { this.scheduleReconnect(); });
    }, 3_000);
    (this.reconnectTimer as unknown as { unref?: () => void }).unref?.();
  }

  stop(): void {
    this.stopped = true;
    this.connected = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    try { this.ws?.close(); } catch { /* ignore */ }
    this.ws = null;
  }
}
