import {
  assertSafePublicHttpsUrlResolved,
  isRestrictedHost,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  resolveSafePublicDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';

export const DISCORD_FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);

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
  private stopped = false;
  private startGen = 0;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private initialHeartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private lastSeq: number | null = null;
  private sessionId: string | null = null;
  private resumeGatewayUrl: string | null = null;
  private awaitingAck = false;
  private fatalCloseCode: number | null = null;

  constructor(
    private readonly options: {
      readonly botToken: string;
      readonly intents?: number | undefined;
      readonly fetchImpl?: typeof fetch | undefined;
      readonly dnsLookupFn?: DnsLookupFn | undefined;
      readonly webSocketFactory?: ((url: string) => WebSocket) | undefined;
      readonly onMessage: (msg: DiscordInboundMessage) => void;
      readonly onStateChange?: ((state: 'ready' | 'resumed' | 'disconnected' | 'fatal', detail?: string) => void) | undefined;
    },
  ) {}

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
    if (this.resumeGatewayUrl) return this.validateResolvedGatewayWsUrl(this.resumeGatewayUrl);
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const gatewayApiUrl = 'https://discord.com/api/v10/gateway/bot';
    const headers = { authorization: `Bot ${this.options.botToken}` };
    const signal = AbortSignal.timeout(15_000);
    let resp: Response;
    if (fetchImpl === fetch) {
      const dest = await resolveSafePublicDestination(gatewayApiUrl, this.options.dnsLookupFn, { requireHttps: true });
      resp = await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, { method: 'GET', headers, signal });
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(`Discord gateway/bot redirect rejected (HTTP ${resp.status})`);
      }
    } else {
      resp = await fetchImpl(gatewayApiUrl, {
        redirect: 'error',
        headers,
        signal,
      });
    }
    if (!resp.ok) throw new Error(`Discord gateway/bot failed: HTTP ${resp.status}`);
    const data = (await readBoundedJsonStrict(resp, 64 * 1024, 'Discord gateway')) as { url?: string };
    return this.validateResolvedGatewayWsUrl(data.url || 'wss://gateway.discord.gg');
  }

  async start(): Promise<void> {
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
    let url: string;
    try {
      url = await this.resolveGatewayUrl();
    } catch (err) {
      this.resumeGatewayUrl = null;
      throw err;
    }
    if (this.stopped || gen !== this.startGen) return;
    const ws = this.options.webSocketFactory ? this.options.webSocketFactory(url) : new WebSocket(url);
    if (this.stopped || gen !== this.startGen) {
      try { ws.close(1000); } catch { /* ignore */ }
      return;
    }
    this.ws = ws;

    ws.addEventListener('message', (ev) => {
      if (this.ws !== ws) return;
      this.handleRawPayload(String(ev.data), (out) => {
        try { ws.send(JSON.stringify(out)); } catch { /* ignore */ }
      });
    });

    ws.addEventListener('close', (ev) => {
      if (this.ws !== ws) return;
      this.clearHeartbeat();
      this.ws = null;
      const code = (ev as CloseEvent).code ?? 1000;
      if (DISCORD_FATAL_CLOSE_CODES.has(code)) {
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
    let pkt: DiscordGatewayPayload;
    try {
      pkt = JSON.parse(raw) as DiscordGatewayPayload;
    } catch {
      return;
    }
    if (typeof pkt.s === 'number') this.lastSeq = pkt.s;

    // Op 10: Hello
    if (pkt.op === 10) {
      const raw = Number((pkt.d as { heartbeat_interval?: number } | undefined)?.heartbeat_interval);
      const intervalMs = Number.isFinite(raw) ? Math.max(5_000, raw) : 41_250;
      this.startHeartbeat(intervalMs, send);
      if (this.sessionId && this.lastSeq !== null) {
        send({
          op: 6,
          d: { token: this.options.botToken, session_id: this.sessionId, seq: this.lastSeq },
        });
      } else {
        // Default intents: GUILDS (1) | GUILD_MESSAGES (512) | DIRECT_MESSAGES (4096) | MESSAGE_CONTENT (32768)
        send({
          op: 2,
          d: {
            token: this.options.botToken,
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
      try { this.ws?.close(4000); } catch { /* ignore */ }
      return;
    }

    // Op 9: Invalid Session (d === true means resumable; false means drop session)
    if (pkt.op === 9) {
      if (pkt.d !== true) {
        this.sessionId = null;
        this.resumeGatewayUrl = null;
        this.lastSeq = null;
      }
      try { this.ws?.close(4000); } catch { /* ignore */ }
      return;
    }

    // Op 0: Dispatch
    if (pkt.op === 0) {
      if (pkt.t === 'READY') {
        const d = (pkt.d as { session_id?: string; resume_gateway_url?: string } | undefined) ?? {};
        if (d.session_id) this.sessionId = d.session_id;
        if (d.resume_gateway_url) {
          try { this.resumeGatewayUrl = this.formatGatewayWsUrl(d.resume_gateway_url); } catch { this.resumeGatewayUrl = null; }
        }
        this.options.onStateChange?.('ready');
      } else if (pkt.t === 'RESUMED') {
        this.options.onStateChange?.('resumed');
      } else if (pkt.t === 'MESSAGE_CREATE') {
        const d = (pkt.d as {
          id?: string;
          channel_id?: string;
          content?: string;
          author?: { id?: string; username?: string; bot?: boolean };
        } | undefined) ?? {};
        if (d.id && d.channel_id && typeof d.content === 'string') {
          this.options.onMessage({
            id: d.id,
            channelId: d.channel_id,
            authorId: d.author?.id ?? 'unknown',
            authorName: d.author?.username ?? 'discord-user',
            content: d.content,
            isBot: Boolean(d.author?.bot),
          });
        }
      }
    }
  }

  private startHeartbeat(intervalMs: number, send: (payload: DiscordGatewayPayload) => void): void {
    this.clearHeartbeat();
    this.awaitingAck = false;
    const safeIntervalMs = Number.isFinite(intervalMs) ? Math.max(5_000, intervalMs) : 41_250;
    const beat = (): void => {
      if (this.awaitingAck) {
        // Missed Heartbeat ACK -> zombie connection; force reconnect and clear stale resume URL
        this.resumeGatewayUrl = null;
        try { this.ws?.close(4000); } catch { /* ignore */ }
        return;
      }
      this.awaitingAck = true;
      send({ op: 1, d: this.lastSeq });
    };
    // Discord Gateway v10 requires jittering the initial heartbeat by `interval * random()`
    const firstDelay = Math.max(50, Math.floor(safeIntervalMs * Math.random()));
    this.initialHeartbeatTimer = setTimeout(() => {
      this.initialHeartbeatTimer = null;
      beat();
      this.heartbeatTimer = setInterval(beat, safeIntervalMs);
      (this.heartbeatTimer as unknown as { unref?: () => void }).unref?.();
    }, firstDelay);
    (this.initialHeartbeatTimer as unknown as { unref?: () => void }).unref?.();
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
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped || gen !== this.startGen) return;
      const attemptGen = this.startGen + 1;
      void this.start().catch(() => {
        if (!this.stopped && this.startGen === attemptGen) this.scheduleReconnect();
      });
    }, 3_000);
    (this.reconnectTimer as unknown as { unref?: () => void }).unref?.();
  }

  stop(): void {
    this.stopped = true;
    this.startGen += 1;
    this.clearHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    try { this.ws?.close(1000); } catch { /* ignore */ }
    this.ws = null;
  }
}
