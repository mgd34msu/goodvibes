import { createHash } from 'node:crypto';
import { assertDeliveryCurrent, runDeliveryPublication, type DeliveryLifetime } from '../utils/delivery-lifetime.js';
import { retireDeliveryResponse } from './delivery-diagnostics.js';
import { DeliveryError } from './delivery.js';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';
import { fetchWithTimeout, instrumentedFetch } from '../utils/fetch-with-timeout.js';
import { encodeSafePathSegment } from '../utils/path-segment.js';
import { HttpStatusError } from '@goodvibes/engine/errors';
import { VERSION } from '../version.js';

const USER_AGENT = `DiscordBot (https://github.com/mgd34msu/goodvibes, ${VERSION})`;
const MAX_DISCORD_ERROR_TEXT_BYTES = 64 * 1024;
const MAX_DISCORD_JSON_BYTES = 4 * 1024 * 1024;
const opaqueInstrumentedFetch = (url: string | URL | Request, init?: RequestInit): Promise<Response> =>
  instrumentedFetch(url, init, 'opaque-url');

async function readBoundedDiscordText(response: Response, maxBytes: number, mode: 'truncate' | 'throw'): Promise<string> {
  if (mode === 'throw' && !response.headers.has('transfer-encoding')) {
    const rawLength = response.headers.get('content-length')?.trim();
    if (rawLength && /^\d+$/.test(rawLength)) {
      const parsedLength = Number(rawLength);
      if (!Number.isSafeInteger(parsedLength) || parsedLength > maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`Discord response exceeded the ${maxBytes}-byte limit.`);
      }
    }
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      if (mode === 'throw') throw new Error(`Discord response exceeded the ${maxBytes}-byte limit.`);
      return new TextDecoder().decode(bytes.subarray(0, maxBytes));
    }
    return new TextDecoder().decode(bytes);
  }
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let text = '';
  let completed = false;
  let cancelled = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      if (totalBytes + value.byteLength > maxBytes) {
        if (mode === 'throw') {
          cancelled = true;
          await reader.cancel().catch(() => undefined);
          throw new Error(`Discord response exceeded the ${maxBytes}-byte limit.`);
        }
        const remaining = maxBytes - totalBytes;
        if (remaining > 0) {
          text += decoder.decode(value.subarray(0, remaining), { stream: true });
        }
        cancelled = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      totalBytes += value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    if (!completed && !cancelled) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
}

async function readBoundedDiscordJson<T>(response: Response): Promise<T> {
  const raw = await readBoundedDiscordText(response, MAX_DISCORD_JSON_BYTES, 'throw');
  return JSON.parse(raw) as T;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Discord interaction types (subset used here) */
export const DiscordInteractionType = {
  Ping: 1,
  ApplicationCommand: 2,
  MessageComponent: 3,
  ApplicationCommandAutocomplete: 4,
  ModalSubmit: 5,
} as const;

/** Discord interaction response types */
export const DiscordInteractionResponseType = {
  Pong: 1,
  ChannelMessageWithSource: 4,
  DeferredChannelMessageWithSource: 5,
  DeferredUpdateMessage: 6,
} as const;

export interface DiscordInteraction {
  id: string;
  type: number;
  applicationId: string;
  token: string;
  guildId?: string | undefined;
  channelId?: string | undefined;
  userId: string;
  commandName?: string | undefined;
  commandOptions?: Array<{ name: string; value: unknown }> | undefined;
  raw: Record<string, unknown>;
}

export interface DiscordOAuthAuthorizeOptions {
  readonly clientId: string;
  readonly redirectUri?: string | undefined;
  readonly scopes?: readonly string[] | undefined;
  readonly permissions?: string | undefined;
  readonly guildId?: string | undefined;
  readonly disableGuildSelect?: boolean | undefined;
  readonly state?: string | undefined;
}

export interface DiscordApplicationCommandOption {
  readonly type: number;
  readonly name: string;
  readonly description: string;
  readonly required?: boolean | undefined;
}

export interface DiscordApplicationCommand {
  readonly id?: string | undefined;
  readonly application_id?: string | undefined;
  readonly guild_id?: string | undefined;
  readonly name: string;
  readonly description: string;
  readonly type?: number | undefined;
  readonly options?: readonly DiscordApplicationCommandOption[] | undefined;
  readonly default_member_permissions?: string | null | undefined;
  readonly dm_permission?: boolean | undefined;
}

export interface DiscordGatewayBotResponse {
  readonly url: string;
  readonly shards: number;
  readonly session_start_limit?: Record<string, unknown> | undefined;
}

export interface DiscordGatewayDispatch {
  readonly op: number;
  readonly t?: string | undefined;
  readonly s?: number | undefined;
  readonly d?: Record<string, unknown> | null | undefined;
}

export interface DiscordGatewayClientOptions {
  readonly token: string;
  readonly integration: DiscordIntegration;
  readonly intents?: number | undefined;
  readonly gatewayUrl?: string | undefined;
  readonly onDispatch: (dispatch: DiscordGatewayDispatch, client: DiscordGatewayClient) => void | Promise<void>;
  readonly WebSocketImpl?: typeof WebSocket | undefined;
  /**
   * The gateway closed on its own, not because `stop()` was called.
   *
   * A node under LAN leadership holds the Discord surface on the strength of
   * being able to read it, and a dropped gateway means it cannot. Staying
   * nominally responsible while reading nothing is the starvation this design
   * exists to avoid, so the holder stands down and another machine takes it.
   */
  readonly onClosed?: ((reason: string, code?: number) => void) | undefined;
  /** Random source for the first-heartbeat jitter (0 to 1); a seam for tests. */
  readonly jitter?: (() => number) | undefined;
  /** How long `start()` waits for the socket to open before reporting that it did not. */
  readonly openTimeoutMs?: number | undefined;
  /** Timer seam for the open deadline; returns its own cancel function. */
  readonly setTimer?: ((fn: () => void, ms: number) => () => void) | undefined;
  /**
   * A session an earlier client held (its {@link DiscordGatewayClient.resumeState}).
   * The first connection resumes it, so Discord replays what was sent while
   * no client was connected; a session Discord no longer knows falls back to
   * a fresh Identify.
   */
  readonly resume?: DiscordResumeState | null | undefined;
}

/** What a gateway client needs to resume a session: Discord's session id, where to reconnect, and the last event seen. */
export interface DiscordResumeState {
  readonly sessionId: string;
  readonly resumeGatewayUrl: string;
  readonly sequence: number | null;
}

/** A socket that has not opened by now will not; 30 s is well past a slow handshake. */
const SOCKET_OPEN_TIMEOUT_MS = 30_000;

function defaultSocketTimer(fn: () => void, ms: number): () => void {
  const handle = setTimeout(fn, ms);
  (handle as unknown as { unref?: () => void }).unref?.();
  return () => { clearTimeout(handle); };
}

export const DiscordGatewayOpcode = {
  Dispatch: 0,
  Heartbeat: 1,
  Identify: 2,
  Resume: 6,
  Reconnect: 7,
  InvalidSession: 9,
  Hello: 10,
  HeartbeatAck: 11,
} as const;

export const DiscordGatewayIntent = {
  Guilds: 1 << 0,
  GuildMessages: 1 << 9,
  DirectMessages: 1 << 12,
  MessageContent: 1 << 15,
} as const;

// ---------------------------------------------------------------------------
// DiscordIntegration
// ---------------------------------------------------------------------------

/**
 * DiscordIntegration, handles inbound interaction verification/parsing and
 * outbound message posting for Discord slash commands and webhooks.
 *
 * Env vars:
 *   DISCORD_WEBHOOK_URL  , webhook URL for outbound posting
 *   DISCORD_BOT_TOKEN    , bot token for Discord API calls
 *   DISCORD_PUBLIC_KEY   , Ed25519 public key for interaction verification
 */
export class DiscordIntegration {
  constructor(
    private webhookUrl?: string,
    private botToken?: string,
  ) {}

  static buildOAuthAuthorizeUrl(options: DiscordOAuthAuthorizeOptions): string {
    const url = new URL('https://discord.com/oauth2/authorize');
    url.searchParams.set('client_id', options.clientId);
    url.searchParams.set('scope', (options.scopes?.length ? options.scopes : ['bot', 'applications.commands']).join(' '));
    if (options.redirectUri) url.searchParams.set('redirect_uri', options.redirectUri);
    if (options.permissions) url.searchParams.set('permissions', options.permissions);
    if (options.guildId) url.searchParams.set('guild_id', options.guildId);
    if (options.disableGuildSelect !== undefined) url.searchParams.set('disable_guild_select', options.disableGuildSelect ? 'true' : 'false');
    if (options.state) url.searchParams.set('state', options.state);
    return url.toString();
  }

  static buildGoodVibesCommand(): DiscordApplicationCommand {
    return {
      name: 'goodvibes',
      description: 'Send a prompt to GoodVibes.',
      type: 1,
      options: [
        {
          type: 3,
          name: 'prompt',
          description: 'Prompt or control command to run.',
          required: true,
        },
      ],
    };
  }

  async getGatewayBot(token = this.botToken): Promise<DiscordGatewayBotResponse> {
    return this.apiFetch<DiscordGatewayBotResponse>('/gateway/bot', { token });
  }

  async getCurrentBotUser(token = this.botToken): Promise<Record<string, unknown>> {
    return this.apiFetch<Record<string, unknown>>('/users/@me', { token });
  }

  async listGuildChannels(guildId: string, token = this.botToken): Promise<Array<Record<string, unknown>>> {
    this.validateSnowflake(guildId, 'guildId');
    return this.apiFetch<Array<Record<string, unknown>>>(`/guilds/${guildId}/channels`, { token });
  }

  async listGuildMembers(
    guildId: string,
    options: { readonly token?: string; readonly limit?: number; readonly after?: string } = {},
  ): Promise<Array<Record<string, unknown>>> {
    this.validateSnowflake(guildId, 'guildId');
    const params = new URLSearchParams({
      limit: String(Math.max(1, Math.min(1000, options.limit ?? 100))),
    });
    if (options.after) params.set('after', options.after);
    return this.apiFetch<Array<Record<string, unknown>>>(`/guilds/${guildId}/members?${params.toString()}`, {
      token: options.token ?? this.botToken,
    });
  }

  async registerGlobalCommand(
    applicationId: string,
    command: DiscordApplicationCommand,
    token = this.botToken,
  ): Promise<DiscordApplicationCommand> {
    this.validateSnowflake(applicationId, 'applicationId');
    return this.apiFetch<DiscordApplicationCommand>(`/applications/${applicationId}/commands`, {
      method: 'POST',
      token,
      body: command,
    });
  }

  async registerGuildCommand(
    applicationId: string,
    guildId: string,
    command: DiscordApplicationCommand,
    token = this.botToken,
  ): Promise<DiscordApplicationCommand> {
    this.validateSnowflake(applicationId, 'applicationId');
    this.validateSnowflake(guildId, 'guildId');
    return this.apiFetch<DiscordApplicationCommand>(`/applications/${applicationId}/guilds/${guildId}/commands`, {
      method: 'POST',
      token,
      body: command,
    });
  }

  async bulkOverwriteGuildCommands(
    applicationId: string,
    guildId: string,
    commands: readonly DiscordApplicationCommand[],
    token = this.botToken,
  ): Promise<DiscordApplicationCommand[]> {
    this.validateSnowflake(applicationId, 'applicationId');
    this.validateSnowflake(guildId, 'guildId');
    return this.apiFetch<DiscordApplicationCommand[]>(`/applications/${applicationId}/guilds/${guildId}/commands`, {
      method: 'PUT',
      token,
      body: commands,
    });
  }

  // -------------------------------------------------------------------------
  // Inbound: verification
  // -------------------------------------------------------------------------

  /**
   * Verify an inbound Discord interaction using Ed25519.
   * Discord signs: timestamp + body with the application's public key.
   */
  async verifySignature(
    body: string,
    signature: string,
    timestamp: string,
    publicKey: string,
  ): Promise<boolean> {
    try {
      const keyBytes = this.hexToBytes(publicKey);
      const sigBytes = this.hexToBytes(signature);
      const message = new TextEncoder().encode(timestamp + body);

      const cryptoKey = await crypto.subtle.importKey(
        'raw',
        keyBytes,
        { name: 'Ed25519' },
        false,
        ['verify'],
      );

      return await crypto.subtle.verify('Ed25519', cryptoKey, sigBytes, message);
    } catch (err) {
      logger.warn('DiscordIntegration.verifySignature: verification error', {
        error: summarizeError(err),
      });
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // Inbound: parsing
  // -------------------------------------------------------------------------

  /**
   * Parse an inbound Discord interaction payload into a typed DiscordInteraction.
   */
  parseInteraction(body: Record<string, unknown>): DiscordInteraction {
    const member = (body.member ?? {}) as Record<string, unknown>;
    const memberUser = (member.user ?? {}) as Record<string, unknown>;
    const directUser = (body.user ?? {}) as Record<string, unknown>;
    // Guild interactions put the user under member.user; DMs put it under user
    const userObj = Object.keys(memberUser).length > 0 ? memberUser : directUser;

    const data = (body.data ?? {}) as Record<string, unknown>;
    const options = Array.isArray(data.options)
      ? (data.options as Array<Record<string, unknown>>).map((o) => ({
          name: typeof o.name === 'string' ? o.name : '',
          value: o.value,
        }))
      : undefined;

    return {
      id: typeof body.id === 'string' ? body.id : '',
      type: typeof body.type === 'number' ? body.type : 0,
      applicationId: typeof body.application_id === 'string' ? body.application_id : '',
      token: typeof body.token === 'string' ? body.token : '',
      guildId: typeof body.guild_id === 'string' ? body.guild_id : undefined,
      channelId: typeof body.channel_id === 'string' ? body.channel_id : undefined,
      userId: typeof userObj.id === 'string' ? userObj.id : '',
      commandName: typeof data.name === 'string' ? data.name : undefined,
      commandOptions: options,
      raw: body,
    };
  }

  // -------------------------------------------------------------------------
  // Outbound: posting
  // -------------------------------------------------------------------------

  /**
   * Post a message via Discord webhook URL.
   */
  async postWebhook(content: string, embeds?: unknown[], url?: string, lifetime: DeliveryLifetime = {}): Promise<void> {
    const target = url ?? this.webhookUrl;
    if (!target) {
      throw new DeliveryError('DiscordIntegration: webhookUrl is required for postWebhook', 'terminal');
    }
    const payload: Record<string, unknown> = {};
    if (content) payload.content = content;
    if (embeds && embeds.length > 0) payload.embeds = embeds;

    assertDeliveryCurrent(lifetime);
    const res = await runDeliveryPublication(lifetime, () => fetchWithTimeout(target, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
      body: JSON.stringify(payload),
      redirect: 'manual',
      ...(lifetime.signal ? { signal: lifetime.signal } : {}),
    }, undefined, opaqueInstrumentedFetch));
    if (!res.ok) {
      const err = await readBoundedDiscordText(res, MAX_DISCORD_ERROR_TEXT_BYTES, 'truncate').catch(() => '');
      throw new HttpStatusError(`DiscordIntegration.postWebhook failed (${res.status}): ${err}`, { status: res.status });
    }
    await retireDeliveryResponse(res);
  }

  /**
   * Post a message to a channel via the Discord Bot API.
   * Requires DISCORD_BOT_TOKEN.
   */
  /**
   * `effect` is the identity of this message for every attempt at it (an
   * `announces` value): it is sent as Discord's `nonce` with `enforce_nonce`,
   * so a repeat of the same message, a retry or a send again after a restart,
   * is dropped by Discord instead of posted twice.
   */
  async postMessage(channelId: string, content: string, embeds?: unknown[], lifetime: DeliveryLifetime = {}, effect?: string): Promise<void> {
    if (!this.botToken) {
      throw new DeliveryError('DiscordIntegration: botToken is required for postMessage', 'terminal');
    }
    this.validateSnowflake(channelId, 'channelId');
    const payload: Record<string, unknown> = {};
    if (content) payload.content = content;
    if (embeds && embeds.length > 0) payload.embeds = embeds;
    if (effect) {
      // Discord takes a nonce of at most 25 characters: a digest of the identity.
      payload.nonce = createHash('sha256').update(effect).digest('base64url').slice(0, 25);
      payload.enforce_nonce = true;
    }

    assertDeliveryCurrent(lifetime);
    const res = await runDeliveryPublication(lifetime, () => fetchWithTimeout(`https://discord.com/api/v10/channels/${channelId}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': USER_AGENT,
        Authorization: `Bot ${this.botToken}`,
      },
      body: JSON.stringify(payload),
      redirect: 'manual',
      ...(lifetime.signal ? { signal: lifetime.signal } : {}),
    }, undefined, instrumentedFetch));
    if (!res.ok) {
      const err = await readBoundedDiscordText(res, MAX_DISCORD_ERROR_TEXT_BYTES, 'truncate').catch(() => '');
      throw new HttpStatusError(`DiscordIntegration.postMessage failed (${res.status}): ${err}`, { status: res.status });
    }
    await retireDeliveryResponse(res);
  }

  /**
   * Respond to an interaction via the Discord interactions endpoint.
   * Use this to send the deferred acknowledgment or a follow-up.
   */
  async respondToInteraction(
    interactionId: string,
    interactionToken: string,
    type: number,
    data?: Record<string, unknown>,
  ): Promise<void> {
    this.validateSnowflake(interactionId, 'interactionId');
    const safeToken = encodeSafePathSegment(interactionToken, 'Discord interaction token');
    const payload: Record<string, unknown> = { type };
    if (data) payload.data = data;

    const res = await fetchWithTimeout(
      `https://discord.com/api/v10/interactions/${interactionId}/${safeToken}/callback`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
        body: JSON.stringify(payload),
        redirect: 'manual',
      },
      undefined,
      opaqueInstrumentedFetch,
    );
    // 204 No Content is the normal success code
    if (!res.ok && res.status !== 204) {
      const err = await readBoundedDiscordText(res, MAX_DISCORD_ERROR_TEXT_BYTES, 'truncate').catch(() => '');
      throw new HttpStatusError(`DiscordIntegration.respondToInteraction failed (${res.status}): ${err}`, { status: res.status });
    }
    await retireDeliveryResponse(res);
  }

  /**
   * Edit the original deferred interaction response (follow-up).
   */
  async editOriginalResponse(
    applicationId: string,
    interactionToken: string,
    content: string,
    embeds?: unknown[],
    lifetime: DeliveryLifetime = {},
  ): Promise<void> {
    this.validateSnowflake(applicationId, 'applicationId');
    const safeToken = encodeSafePathSegment(interactionToken, 'Discord interaction token');
    const payload: Record<string, unknown> = { content };
    if (embeds && embeds.length > 0) payload.embeds = embeds;

    assertDeliveryCurrent(lifetime);
    const res = await runDeliveryPublication(lifetime, () => fetchWithTimeout(
      `https://discord.com/api/v10/webhooks/${applicationId}/${safeToken}/messages/@original`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
        body: JSON.stringify(payload),
        redirect: 'manual',
        ...(lifetime.signal ? { signal: lifetime.signal } : {}),
      },
      undefined,
      opaqueInstrumentedFetch,
    ));
    if (!res.ok) {
      const err = await readBoundedDiscordText(res, MAX_DISCORD_ERROR_TEXT_BYTES, 'truncate').catch(() => '');
      throw new HttpStatusError(
        `DiscordIntegration.editOriginalResponse failed (${res.status}): ${err}`,
        { status: res.status },
      );
    }
    await retireDeliveryResponse(res);
  }

  private async apiFetch<T>(
    path: string,
    options: {
      readonly method?: string | undefined;
      readonly token?: string | undefined;
      readonly body?: unknown | undefined;
    } = {},
  ): Promise<T> {
    const token = options.token ?? this.botToken;
    if (!token) {
      throw new Error(`DiscordIntegration: botToken is required for ${path}`);
    }
    const res = await fetchWithTimeout(`https://discord.com/api/v10${path}`, {
      method: options.method ?? 'GET',
      headers: {
        Authorization: `Bot ${token}`,
        'User-Agent': USER_AGENT,
        ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      redirect: 'manual',
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    }, undefined, instrumentedFetch);
    if (!res.ok) {
      const err = await readBoundedDiscordText(res, MAX_DISCORD_ERROR_TEXT_BYTES, 'truncate').catch(() => '');
      throw new HttpStatusError(`DiscordIntegration.apiFetch ${path} failed (${res.status}): ${err}`, { status: res.status });
    }
    return await readBoundedDiscordJson<T>(res);
  }

  // -------------------------------------------------------------------------
  // Formatting helpers
  // -------------------------------------------------------------------------

  /**
   * Format an agent result as a Discord embed object.
   */
  formatAgentResult(agentId: string, task: string, result: string): unknown {
    const truncated =
      result.length > 4000 ? `${result.slice(0, 4000)}\n\n*…truncated*` : result;
    return {
      title: 'Agent Complete',
      color: 0x57f287, // green
      fields: [
        { name: 'Task', value: task.slice(0, 1024), inline: false },
        { name: 'Agent ID', value: `\`${agentId}\``, inline: true },
      ],
      description: truncated,
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Format a session summary as a Discord embed object.
   */
  formatSessionSummary(
    sessionId: string,
    messageCount: number,
    tokensUsed: number,
  ): unknown {
    return {
      title: 'Session Summary',
      color: 0x5865f2, // blurple
      fields: [
        { name: 'Session ID', value: `\`${sessionId}\``, inline: false },
        { name: 'Messages', value: String(messageCount), inline: true },
        { name: 'Tokens Used', value: tokensUsed.toLocaleString(), inline: true },
      ],
      timestamp: new Date().toISOString(),
    };
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  private hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
    if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
      throw new Error('DiscordIntegration: invalid hex string');
    }
    const buf = new ArrayBuffer(hex.length / 2);
    const bytes = new Uint8Array(buf);
    for (let i = 0; i < bytes.length; i++) {
      bytes[i]! = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
    return bytes;
  }

  private validateSnowflake(id: string, name: string): void {
    if (!/^\d{17,20}$/.test(id)) {
      throw new DeliveryError(`DiscordIntegration: invalid ${name}: ${id}`, 'terminal');
    }
  }
}

export class DiscordGatewayClient {
  private socket: WebSocket | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private firstBeat: ReturnType<typeof setTimeout> | null = null;
  /** A heartbeat was sent and op 11 has not come back: two in a row means the connection is dead. */
  private awaitingAck = false;
  /** Dispatches run one at a time so an async handler cannot reorder events. */
  private dispatchQueue: Promise<void> = Promise.resolve();
  private sequence: number | null = null;
  /** The session READY named; a reconnect resumes it instead of identifying anew. */
  private session: { readonly id: string; readonly resumeUrl: string } | null = null;
  private started = false;
  /** The one start in progress, shared by every concurrent `start()` caller. */
  private startInFlight: Promise<DiscordGatewayBotResponse> | null = null;
  /** Bumped by `stop()` so a start that was awaiting the gateway lookup does not open a socket after it. */
  private epoch = 0;
  private readonly WebSocketImpl: typeof WebSocket;

  constructor(private readonly options: DiscordGatewayClientOptions) {
    this.WebSocketImpl = options.WebSocketImpl ?? WebSocket;
    if (options.resume) {
      this.session = { id: options.resume.sessionId, resumeUrl: options.resume.resumeGatewayUrl };
      this.sequence = options.resume.sequence;
    }
  }

  /** The session a later client can resume, or null when there is none to resume. */
  resumeState(): DiscordResumeState | null {
    return this.session ? { sessionId: this.session.id, resumeGatewayUrl: this.session.resumeUrl, sequence: this.sequence } : null;
  }

  start(): Promise<DiscordGatewayBotResponse> {
    if (this.started && this.socket) {
      return Promise.resolve({
        url: this.options.gatewayUrl ?? '',
        shards: 1,
      });
    }
    if (this.startInFlight) return this.startInFlight;
    const inFlight = this.openSocket().finally(() => {
      if (this.startInFlight === inFlight) this.startInFlight = null;
    });
    this.startInFlight = inFlight;
    return inFlight;
  }

  private async openSocket(): Promise<DiscordGatewayBotResponse> {
    const epoch = this.epoch;
    // A resumable session reconnects where Discord said to, with no lookup.
    const gateway = this.session
      ? { url: this.session.resumeUrl, shards: 1 }
      : this.options.gatewayUrl
        ? { url: this.options.gatewayUrl, shards: 1 }
        : await this.options.integration.getGatewayBot(this.options.token);
    // stop() ran while the gateway URL was being fetched: do not open a socket nobody wants.
    if (epoch !== this.epoch) throw new Error('DiscordGatewayClient: stopped before the gateway connection opened');
    const url = `${gateway.url.replace(/(?<!\/)\/+$/, '')}/?v=10&encoding=json`;
    const socket = new this.WebSocketImpl(url);
    this.socket = socket;
    // `started` means the gateway socket is open, not that one was constructed:
    // a start that resolved at construction reported a connection not yet made.
    let opened = false;
    const opening = new Promise<DiscordGatewayBotResponse>((resolve, reject) => {
      const schedule = this.options.setTimer ?? defaultSocketTimer;
      const cancelDeadline = schedule(() => fail('the Discord gateway connection did not open in time'),
        this.options.openTimeoutMs ?? SOCKET_OPEN_TIMEOUT_MS);
      const fail = (error: string): void => {
        cancelDeadline();
        if (this.socket === socket) {
          this.socket = null;
          socket.close();
        }
        reject(new Error(`DiscordGatewayClient: ${error}`));
      };
      socket.addEventListener('open', () => {
        if (this.socket !== socket || opened) return;
        opened = true;
        cancelDeadline();
        this.started = true;
        resolve(gateway);
      });
      socket.addEventListener('error', () => {
        if (!opened) fail('the gateway connection failed before it opened');
      });
      socket.addEventListener('close', (event: { code?: number; reason?: string } | undefined) => {
        // A socket that is no longer current was either closed on purpose (stop()
        // detaches it first) or replaced; its close must not touch the live one's
        // heartbeat or started state.
        // Before it opened, even a deliberate stop() has to settle the start.
        if (!opened) return fail('the gateway connection closed before it opened');
        if (this.socket !== socket) return;
        this.socket = null;
        this.cleanup();
        // The close code says why: 4004 (bad token) and 4013/4014 (intent not
        // enabled) are permanent, a network drop has no useful code.
        const code = typeof event?.code === 'number' && event.code > 0 ? event.code : undefined;
        const detail = typeof event?.reason === 'string' && event.reason ? `: ${event.reason}` : '';
        this.options.onClosed?.(
          code === undefined ? 'the Discord gateway connection closed' : `the Discord gateway connection closed (code ${code}${detail})`,
          code,
        );
      });
    });
    socket.addEventListener('message', (event) => {
      if (this.socket !== socket) return;
      void this.handleMessage(event.data).catch((error: unknown) => {
        logger.warn('[discord] gateway message handling failed', { error: summarizeError(error) });
      });
    });
    return opening;
  }

  stop(): void {
    this.epoch += 1;
    const socket = this.socket;
    this.cleanup();
    this.socket = null;
    socket?.close();
  }

  send(op: number, d: unknown): void {
    if (!this.socket || this.socket.readyState !== this.WebSocketImpl.OPEN) return;
    this.socket.send(JSON.stringify({ op, d }));
  }

  get isStarted(): boolean {
    return this.started;
  }

  private async handleMessage(data: unknown): Promise<void> {
    const raw = typeof data === 'string' ? data : data instanceof Buffer ? data.toString('utf-8') : String(data);
    let dispatch: DiscordGatewayDispatch;
    try {
      dispatch = JSON.parse(raw) as DiscordGatewayDispatch;
    } catch (error) {
      logger.warn('DiscordGatewayClient: invalid gateway payload', {
        error: summarizeError(error),
      });
      return;
    }
    if (typeof dispatch.s === 'number') this.sequence = dispatch.s;
    if (dispatch.op === DiscordGatewayOpcode.Hello) {
      const hello = dispatch.d ?? {};
      const interval = typeof hello.heartbeat_interval === 'number' ? hello.heartbeat_interval : 45_000;
      this.startHeartbeat(interval);
      if (this.session) this.resume(this.session.id);
      else this.identify();
      return;
    }
    if (dispatch.op === DiscordGatewayOpcode.HeartbeatAck) {
      this.awaitingAck = false;
      return;
    }
    if (dispatch.op === DiscordGatewayOpcode.Heartbeat) {
      this.send(DiscordGatewayOpcode.Heartbeat, this.sequence);
      return;
    }
    if (dispatch.op === DiscordGatewayOpcode.Reconnect) {
      // Routine: Discord moves sessions between servers. Resume at once, here,
      // so nothing sent meanwhile is lost and the owner is not told of a drop.
      this.reconnectInPlace('the Discord gateway asked this client to reconnect');
      return;
    }
    if (dispatch.op === DiscordGatewayOpcode.InvalidSession) {
      const hadSession = this.session !== null;
      if ((dispatch as { readonly d?: unknown }).d !== true) {
        // Discord no longer knows the session: the next connection identifies anew.
        this.session = null;
        this.sequence = null;
      }
      // A resume that was refused reconnects here (resuming when Discord said it
      // may, identifying anew otherwise). A fresh Identify that was refused is
      // not retried in place, so a refusal cannot loop; the owner reconnects.
      if (hadSession) {
        this.reconnectInPlace('the Discord gateway asked this client to reconnect its session');
        return;
      }
      this.declareDead('the Discord gateway rejected the session');
      return;
    }
    if (dispatch.op === DiscordGatewayOpcode.Dispatch && dispatch.t === 'READY') {
      const sessionId = dispatch.d?.['session_id'];
      const resumeUrl = dispatch.d?.['resume_gateway_url'];
      this.session = typeof sessionId === 'string' && sessionId && typeof resumeUrl === 'string' && resumeUrl
        ? { id: sessionId, resumeUrl }
        : null;
    }
    if (dispatch.op === DiscordGatewayOpcode.Dispatch) {
      const run = this.dispatchQueue.then(() => this.options.onDispatch(dispatch, this));
      this.dispatchQueue = run.catch(() => undefined);
      await run;
    }
  }

  /**
   * Close the live socket and open the next one on this client, resuming the
   * session when there is one. Only a reconnect that cannot open is reported
   * to the owner, as a close would be.
   */
  private reconnectInPlace(reason: string): void {
    const socket = this.socket;
    if (!socket) return;
    this.socket = null;
    this.cleanup();
    socket.close();
    const epoch = this.epoch;
    const reopening = this.openSocket().finally(() => {
      if (this.startInFlight === reopening) this.startInFlight = null;
    });
    this.startInFlight = reopening;
    reopening.catch((error: unknown) => {
      if (epoch !== this.epoch) return;
      this.options.onClosed?.(`${reason}, and the new connection failed: ${summarizeError(error)}`);
    });
  }

  private resume(sessionId: string): void {
    this.send(DiscordGatewayOpcode.Resume, {
      token: this.options.token,
      session_id: sessionId,
      seq: this.sequence,
    });
  }

  /** Give up on the live socket and tell the owner, as a close would. */
  private declareDead(reason: string): void {
    const socket = this.socket;
    if (!socket) return;
    this.socket = null;
    this.cleanup();
    socket.close();
    this.options.onClosed?.(reason);
  }

  private identify(): void {
    this.send(DiscordGatewayOpcode.Identify, {
      token: this.options.token,
      intents: this.options.intents
        ?? (DiscordGatewayIntent.Guilds | DiscordGatewayIntent.GuildMessages | DiscordGatewayIntent.DirectMessages | DiscordGatewayIntent.MessageContent),
      properties: {
        os: process.platform,
        browser: 'goodvibes-platform',
        device: 'goodvibes-platform',
      },
    });
  }

  private startHeartbeat(intervalMs: number): void {
    this.clearHeartbeat();
    this.awaitingAck = false;
    const beat = (): void => {
      if (this.awaitingAck) {
        this.declareDead('the Discord gateway stopped acknowledging heartbeats');
        return;
      }
      this.awaitingAck = true;
      this.send(DiscordGatewayOpcode.Heartbeat, this.sequence);
    };
    // Discord asks for the first beat after interval * jitter, not at once. The
    // steady interval starts from that first beat so the gap to the second beat
    // is a full interval and an ack in flight is never judged missing early.
    this.firstBeat = setTimeout(() => {
      this.firstBeat = null;
      beat();
      if (!this.socket) return;
      this.heartbeat = setInterval(beat, intervalMs);
      this.heartbeat.unref?.();
    }, Math.floor(intervalMs * (this.options.jitter ?? Math.random)()));
    this.firstBeat.unref?.();
  }

  private cleanup(): void {
    this.started = false;
    this.clearHeartbeat();
  }

  private clearHeartbeat(): void {
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
    if (this.firstBeat) {
      clearTimeout(this.firstBeat);
      this.firstBeat = null;
    }
  }
}
