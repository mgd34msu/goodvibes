import {
  assertSafePublicHttpsUrlResolved,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  requestUntilSilent,
  resolveSafePublicDestination,
  SILENCE_MS,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import { unrefTimer } from '@goodvibes/contracts';
import { discordSaid, type Said } from './incoming-files.ts';
import { asSentence, errorText, listenRefused, LISTEN_SENTENCES, movedText, notOpenedText, refusalOf, TokenRefusedError } from './channel-errors.ts';
import { socketAddress } from './socket-address.ts';

const UNRESOLVED_SECRET_REF_RE = /(?:^|[\s=,;:'"])(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;

function isUnresolvedSecretValue(value: string): boolean {
  return /[\r\n\0]/.test(value) || UNRESOLVED_SECRET_REF_RE.test(value);
}

export const DISCORD_FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
export const DISCORD_SESSION_RESET_CLOSE_CODES = new Set([1000, 1001, 4007, 4009]);

/** Why Discord ended a connection for good. */
function refusedText(code: number, reason = ''): string {
  if (code === 4004) return 'Discord did not accept the token.';
  // The names of the switch and of its page are those of Discord.
  if (code === 4014) return 'Discord does not let this bot read messages. Turn on "Message Content Intent" for it, under Bot in the settings of your app at Discord, and then start listening again.';
  return asSentence(`Discord refused the connection (code ${code})${reason ? `: ${reason}` : ''}`);
}

const DISCORD_RECONNECT_BASE_MS = 3_000;
const DISCORD_RECONNECT_MAX_MS = 60_000;
const DISCORD_HEARTBEAT_MIN_MS = 5_000;
const DISCORD_HEARTBEAT_MAX_MS = 120_000;

class DiscordFatalAuthError extends TokenRefusedError {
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

export interface DiscordInboundMessage extends Said {
  readonly id: string;
  readonly channelId: string;
  readonly authorId: string;
  readonly authorName: string;
  readonly isBot: boolean;
  readonly isSystem?: boolean | undefined;
}

/** A message as Discord describes it; undefined when there is nothing in it or no one wrote it. */
export function discordMessageOf(raw: unknown): DiscordInboundMessage | undefined {
  const d = (raw && typeof raw === 'object' && !Array.isArray(raw))
    ? (raw as {
        id?: unknown;
        channel_id?: unknown;
        author?: { id?: unknown; username?: unknown; bot?: unknown; system?: unknown } | null;
      })
    : {};
  const author = (d.author && typeof d.author === 'object' && !Array.isArray(d.author)) ? d.author : undefined;
  const authorId = typeof author?.id === 'string' ? author.id.trim() : '';
  const said = discordSaid(raw);
  if (
    typeof d.id !== 'string' || !d.id
    || typeof d.channel_id !== 'string' || !d.channel_id
    || (!said.content && !said.files)
    || !authorId
  ) return undefined;
  return {
    id: d.id,
    channelId: d.channel_id,
    authorId,
    authorName: typeof author?.username === 'string' && author.username.trim() ? author.username : authorId,
    ...said,
    isBot: Boolean(author?.bot),
    isSystem: Boolean(author?.system),
  };
}

/**
 * Discord Gateway v10 WebSocket client:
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
  private answerTimer: ReturnType<typeof setTimeout> | null = null;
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
      readonly fetchImpl?: typeof fetch | undefined;
      readonly dnsLookupFn?: DnsLookupFn | undefined;
      readonly webSocketFactory?: ((url: string) => WebSocket) | undefined;
      readonly onMessage: (msg: DiscordInboundMessage) => void;
      /** `error`: it could not connect and tries again; `fatal`: Discord refused it, and it has given up. Both say why. */
      readonly onStateChange?: ((state: 'ready' | 'resumed' | 'disconnected' | 'error' | 'fatal', detail?: string) => void) | undefined;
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
    const parsed = socketAddress('Discord', rawBase, ['discord.gg', 'discord.com']);
    if (!parsed.searchParams.has('v')) parsed.searchParams.set('v', '10');
    if (!parsed.searchParams.has('encoding')) parsed.searchParams.set('encoding', 'json');
    return parsed.toString();
  }

  private async validateResolvedGatewayWsUrl(rawBase: string, signal: AbortSignal): Promise<string> {
    const formatted = this.formatGatewayWsUrl(rawBase);
    if (!this.options.webSocketFactory || this.options.dnsLookupFn !== undefined) {
      const parsed = new URL(formatted);
      const httpsEquivalent = `https://${parsed.host}${parsed.pathname}${parsed.search}`;
      await assertSafePublicHttpsUrlResolved(httpsEquivalent, this.options.dnsLookupFn, { signal });
    }
    return formatted;
  }

  async resolveGatewayUrl(): Promise<string> {
    const botToken = this.options.botToken.trim();
    if (!botToken || isUnresolvedSecretValue(botToken)) {
      throw new Error('The saved token for Discord is not one (DISCORD_BOT_TOKEN).');
    }
    try { this.bootstrapAbort?.abort(); } catch { /* ignore */ }
    const ac = new AbortController();
    this.bootstrapAbort = ac;
    if (this.resumeGatewayUrl) return this.validateResolvedGatewayWsUrl(this.resumeGatewayUrl, ac.signal);
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const gatewayApiUrl = 'https://discord.com/api/v10/gateway/bot';
    const headers = { authorization: `Bot ${botToken}` };
    try {
      const dest = fetchImpl === fetch
        ? await resolveSafePublicDestination(gatewayApiUrl, this.options.dnsLookupFn, { requireHttps: true, signal: ac.signal })
        : undefined;
      const resp = await requestUntilSilent('Discord', (signal) => (dest
        ? pinnedHttpRequestAnyAddress(dest.url, dest.addresses, { method: 'GET', headers, signal })
        : fetchImpl(gatewayApiUrl, { redirect: 'error', headers, signal })), ac.signal);
      if (dest && resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(movedText('Discord', resp.status));
      }
      if (!resp.ok) {
        const refusal = await refusalOf('Discord', resp, {}, LISTEN_SENTENCES);
        throw resp.status === 401 || resp.status === 403 ? new DiscordFatalAuthError(resp.status, refusal.text) : listenRefused(refusal);
      }
      const rawData = await readBoundedJsonStrict(resp, 64 * 1024, 'Discord');
      const data = (rawData && typeof rawData === 'object' && !Array.isArray(rawData))
        ? (rawData as { url?: unknown })
        : {};
      const wsUrl = await this.validateResolvedGatewayWsUrl(
        typeof data.url === 'string' && data.url ? data.url : 'wss://gateway.discord.gg',
        ac.signal,
      );
      if (ac.signal.aborted) throw new Error('Discord gateway/bot aborted');
      return wsUrl;
    } finally {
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
    // Nothing can be seen arriving before it is open, and then before the first word of Discord.
    this.startAnswerTimeout(gen, ws);
    ws.addEventListener('open', () => {
      if (this.ws === ws) this.startAnswerTimeout(gen, ws);
    });

    ws.addEventListener('message', (ev) => {
      if (this.ws !== ws) return;
      this.handleRawPayload(String(ev.data), (out) => {
        try { ws.send(JSON.stringify(out)); } catch { /* ignore */ }
      });
    });

    ws.addEventListener('close', (ev) => {
      if (this.ws !== ws) return;
      this.clearAnswerTimeout();
      this.clearHeartbeat();
      this.ws = null;
      const { code = 1000, reason } = ev as CloseEvent;
      const wasEstablished = this.currentConnectionEstablished;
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
        this.options.onStateChange?.('fatal', refusedText(code, reason));
        return;
      }
      // One that could not be resumed begins anew in a moment.
      if (!wasEstablished && !failedResumeAttempt && !this.stopped) {
        this.options.onStateChange?.('error', notOpenedText('Discord', reason));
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
      this.clearAnswerTimeout();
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
      // It can go on answering the heartbeat and never say that the bot is signed in, which messages need.
      if (this.ws) this.startAnswerTimeout(this.startGen, this.ws);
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
      if (pkt.t === 'READY' || pkt.t === 'RESUMED') this.clearAnswerTimeout();
      // Before it says RESUMED, everything that was missed arrives.
      else if (this.ws && !this.currentConnectionEstablished) this.startAnswerTimeout(this.startGen, this.ws);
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

  private startAnswerTimeout(gen: number, wsRef: WebSocket): void {
    this.clearAnswerTimeout();
    this.answerTimer = setTimeout(() => {
      this.answerTimer = null;
      if (this.stopped || gen !== this.startGen || this.ws !== wsRef) return;
      this.options.onStateChange?.('error', 'Discord did not answer for a minute.');
      this.forceReconnectSocket(4000, false);
    }, SILENCE_MS);
    unrefTimer(this.answerTimer);
  }

  private clearAnswerTimeout(): void {
    if (this.answerTimer) {
      clearTimeout(this.answerTimer);
      this.answerTimer = null;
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
    this.clearAnswerTimeout();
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
        this.options.onStateChange?.('error', errorText('Discord', err));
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
    this.clearAnswerTimeout();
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
