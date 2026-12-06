import { assertDeliveryCurrent, runDeliveryPublication, type DeliveryLifetime } from '../utils/delivery-lifetime.js';
import { retireDeliveryResponse } from './delivery-diagnostics.js';
import { DeliveryError } from './delivery.js';
import { createHmac, timingSafeEqual } from 'crypto';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';
import { fetchWithTimeout } from '../utils/fetch-with-timeout.js';
import { HttpStatusError } from '@goodvibes/engine/errors';
import { parseRetryAfterMs } from '@goodvibes/engine/transport-http/http-core';

const MAX_SLACK_ERROR_TEXT_BYTES = 64 * 1024;
const MAX_SLACK_JSON_BYTES = 4 * 1024 * 1024;

async function readBoundedSlackText(response: Response, maxBytes: number, mode: 'truncate' | 'throw'): Promise<string> {
  if (mode === 'throw' && !response.headers.has('transfer-encoding')) {
    const rawLength = response.headers.get('content-length')?.trim();
    if (rawLength && /^\d+$/.test(rawLength)) {
      const parsedLength = Number(rawLength);
      if (!Number.isSafeInteger(parsedLength) || parsedLength > maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`Slack response exceeded the ${maxBytes}-byte limit.`);
      }
    }
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      if (mode === 'throw') throw new Error(`Slack response exceeded the ${maxBytes}-byte limit.`);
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
          throw new Error(`Slack response exceeded the ${maxBytes}-byte limit.`);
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

async function readBoundedSlackJson<T>(response: Response): Promise<T> {
  const raw = await readBoundedSlackText(response, MAX_SLACK_JSON_BYTES, 'throw');
  return JSON.parse(raw) as T;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SlackSlashCommand {
  type: 'slash_command';
  command: string;
  text: string;
  userId: string;
  userName: string;
  channelId: string;
  channelName: string;
  teamId: string;
  responseUrl: string;
}

export interface SlackInteraction {
  type: 'interaction';
  interactionType: string;
  payload: Record<string, unknown>;
  userId: string;
  channelId: string;
  responseUrl?: string | undefined;
}

export interface SlackEventCallback {
  type: 'event_callback';
  eventType: string;
  text: string;
  userId: string;
  channelId: string;
  teamId: string;
  threadTs?: string | undefined;
  eventTs?: string | undefined;
  /** The app's own bot user ids, from the event's `authorizations` (entries with `is_bot: true`). */
  botUserIds: readonly string[];
  raw: Record<string, unknown>;
}

/** The bot user ids an Events API callback names in `authorizations[]` (Slack sets `is_bot` on the app's own). */
function botUserIdsOf(body: Record<string, unknown>): string[] {
  const authorizations = Array.isArray(body.authorizations) ? body.authorizations : [];
  return authorizations.flatMap((entry) => {
    const record = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {};
    return record.is_bot === true && typeof record.user_id === 'string' ? [record.user_id] : [];
  });
}

/** The user ids a Slack message mentions, from Slack's `<@U123>` or `<@U123|name>` markup. */
export function slackMentionedUserIds(text: string): string[] {
  return [...text.matchAll(/<@([A-Z0-9]+)(?:\|[^<>]*)?>/gi)].map((match) => match[1]!.toUpperCase());
}

export type SlackEvent = SlackSlashCommand | SlackInteraction | SlackEventCallback;

export interface SlackOAuthAuthorizeOptions {
  readonly clientId: string;
  readonly redirectUri?: string | undefined;
  readonly scopes?: readonly string[] | undefined;
  readonly userScopes?: readonly string[] | undefined;
  readonly state?: string | undefined;
  readonly teamId?: string | undefined;
}

export interface SlackOAuthExchangeOptions {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly code: string;
  readonly redirectUri?: string | undefined;
}

export interface SlackOAuthExchangeResult {
  readonly ok: boolean;
  readonly access_token?: string | undefined;
  readonly bot_user_id?: string | undefined;
  readonly app_id?: string | undefined;
  readonly team?: { readonly id?: string; readonly name?: string };
  readonly authed_user?: Record<string, unknown> | undefined;
  readonly error?: string | undefined;
  readonly [key: string]: unknown;
}

export interface SlackAuthTestResult {
  readonly ok: boolean;
  readonly url?: string | undefined;
  readonly team?: string | undefined;
  readonly user?: string | undefined;
  readonly team_id?: string | undefined;
  readonly user_id?: string | undefined;
  readonly bot_id?: string | undefined;
  readonly error?: string | undefined;
  readonly [key: string]: unknown;
}

export interface SlackSocketModeConnection {
  readonly ok: boolean;
  readonly url?: string | undefined;
  readonly error?: string | undefined;
  readonly [key: string]: unknown;
}

export interface SlackConversationRecord {
  readonly id: string;
  readonly name?: string | undefined;
  readonly is_channel?: boolean | undefined;
  readonly is_group?: boolean | undefined;
  readonly is_im?: boolean | undefined;
  readonly is_mpim?: boolean | undefined;
  readonly is_archived?: boolean | undefined;
  readonly num_members?: number | undefined;
  readonly [key: string]: unknown;
}

export interface SlackUserRecord {
  readonly id: string;
  readonly name?: string | undefined;
  readonly real_name?: string | undefined;
  readonly is_bot?: boolean | undefined;
  readonly deleted?: boolean | undefined;
  readonly profile?: Record<string, unknown> | undefined;
  readonly [key: string]: unknown;
}

export interface SlackCursorPage<T> {
  readonly ok: boolean;
  readonly entries: readonly T[];
  readonly nextCursor: string;
  readonly error?: string | undefined;
}

export interface SlackSocketModeEnvelope {
  readonly envelope_id?: string | undefined;
  readonly type?: string | undefined;
  readonly accepts_response_payload?: boolean | undefined;
  readonly payload?: Record<string, unknown> | undefined;
  readonly [key: string]: unknown;
}

export interface SlackSocketModeClientOptions {
  readonly appToken: string;
  readonly integration: SlackIntegration;
  /**
   * Handles one envelope. The envelope is acknowledged to Slack once this
   * settles, unless it throws: then Slack is not told it arrived and delivers
   * it again. A handler still running at `ackDeadlineMs` is acknowledged then,
   * since Slack redelivers anything not acknowledged within three seconds.
   */
  readonly onEnvelope: (envelope: SlackSocketModeEnvelope, client: SlackSocketModeClient) => void | Promise<void>;
  /** When an envelope still being handled is acknowledged anyway (default 2.5 s, inside Slack's three seconds). */
  readonly ackDeadlineMs?: number | undefined;
  readonly WebSocketImpl?: typeof WebSocket | undefined;
  /**
   * The socket closed on its own, not because `stop()` was called.
   *
   * A node under LAN leadership has to know: it holds the Slack surface on the
   * strength of being able to read it, and a dropped socket means it cannot.
   * Staying nominally responsible while reading nothing is the starvation this
   * whole design exists to avoid, so the holder stands down and lets another
   * machine take the workspace.
   */
  readonly onClosed?: ((reason: string) => void) | undefined;
  /** How long `start()` waits for the socket to open before reporting that it did not. */
  readonly openTimeoutMs?: number | undefined;
  /** Timer seam for the open deadline; returns its own cancel function. */
  readonly setTimer?: ((fn: () => void, ms: number) => () => void) | undefined;
}

/** A socket that has not opened by now will not; 30 s is well past a slow handshake. */
const SOCKET_OPEN_TIMEOUT_MS = 30_000;
/** Slack redelivers an envelope not acknowledged within 3 s; acknowledge a slow handler before that. */
const SLACK_ACK_DEADLINE_MS = 2_500;

// ---------------------------------------------------------------------------
// SlackIntegration
// ---------------------------------------------------------------------------

/**
 * SlackIntegration, handles inbound webhook verification/parsing and outbound
 * message posting for Slack slash commands and interactions.
 *
 * Env vars:
 *   SLACK_WEBHOOK_URL     , incoming webhook URL for outbound posting
 *   SLACK_BOT_TOKEN       , Bot User OAuth token (xoxb-…) for API calls
 *   SLACK_SIGNING_SECRET  , used to verify X-Slack-Signature on inbound
 */
export class SlackIntegration {
  constructor(
    private webhookUrl?: string,
    private botToken?: string,
  ) {}

  static buildOAuthAuthorizeUrl(options: SlackOAuthAuthorizeOptions): string {
    const url = new URL('https://slack.com/oauth/v2/authorize');
    url.searchParams.set('client_id', options.clientId);
    const scopes = options.scopes?.length ? options.scopes : ['commands', 'chat:write'];
    url.searchParams.set('scope', scopes.join(','));
    if (options.userScopes?.length) url.searchParams.set('user_scope', options.userScopes.join(','));
    if (options.redirectUri) url.searchParams.set('redirect_uri', options.redirectUri);
    if (options.state) url.searchParams.set('state', options.state);
    if (options.teamId) url.searchParams.set('team', options.teamId);
    return url.toString();
  }

  async authTest(token = this.botToken): Promise<SlackAuthTestResult> {
    return this.callApi<SlackAuthTestResult>('auth.test', {}, token);
  }

  async appsConnectionsOpen(appToken: string): Promise<SlackSocketModeConnection> {
    return this.callApi<SlackSocketModeConnection>('apps.connections.open', {}, appToken);
  }

  async exchangeOAuthCode(options: SlackOAuthExchangeOptions): Promise<SlackOAuthExchangeResult> {
    const body = new URLSearchParams({
      client_id: options.clientId,
      client_secret: options.clientSecret,
      code: options.code,
    });
    if (options.redirectUri) body.set('redirect_uri', options.redirectUri);
    const res = await fetchWithTimeout('https://slack.com/api/oauth.v2.access', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body,
      redirect: 'manual',
    });
    if (!res.ok) {
      const err = await readBoundedSlackText(res, MAX_SLACK_ERROR_TEXT_BYTES, 'truncate').catch(() => '');
      throw new HttpStatusError(`SlackIntegration.exchangeOAuthCode failed (${res.status}): ${err}`, { status: res.status });
    }
    return await readBoundedSlackJson<SlackOAuthExchangeResult>(res);
  }

  async listConversations(options: {
    readonly token?: string | undefined;
    readonly cursor?: string | undefined;
    readonly limit?: number | undefined;
    readonly types?: readonly string[] | undefined;
    readonly excludeArchived?: boolean | undefined;
    readonly teamId?: string | undefined;
  } = {}): Promise<SlackCursorPage<SlackConversationRecord>> {
    const data = await this.callApi<{
      ok: boolean;
      channels?: SlackConversationRecord[] | undefined;
      response_metadata?: { next_cursor?: string } | undefined;
      error?: string | undefined;
    }>('conversations.list', {
      limit: String(Math.max(1, Math.min(1000, options.limit ?? 200))),
      types: (options.types?.length ? options.types : ['public_channel', 'private_channel', 'mpim', 'im']).join(','),
      exclude_archived: options.excludeArchived === false ? 'false' : 'true',
      ...(options.cursor ? { cursor: options.cursor } : {}),
      ...(options.teamId ? { team_id: options.teamId } : {}),
    }, options.token ?? this.botToken);
    return {
      ok: data.ok,
      entries: data.channels ?? [],
      nextCursor: data.response_metadata?.next_cursor ?? '',
      ...(data.error ? { error: data.error } : {}),
    };
  }

  async listUsers(options: {
    readonly token?: string | undefined;
    readonly cursor?: string | undefined;
    readonly limit?: number | undefined;
    readonly teamId?: string | undefined;
  } = {}): Promise<SlackCursorPage<SlackUserRecord>> {
    const data = await this.callApi<{
      ok: boolean;
      members?: SlackUserRecord[] | undefined;
      response_metadata?: { next_cursor?: string } | undefined;
      error?: string | undefined;
    }>('users.list', {
      limit: String(Math.max(1, Math.min(1000, options.limit ?? 200))),
      ...(options.cursor ? { cursor: options.cursor } : {}),
      ...(options.teamId ? { team_id: options.teamId } : {}),
    }, options.token ?? this.botToken);
    return {
      ok: data.ok,
      entries: data.members ?? [],
      nextCursor: data.response_metadata?.next_cursor ?? '',
      ...(data.error ? { error: data.error } : {}),
    };
  }

  // -------------------------------------------------------------------------
  // Inbound: verification
  // -------------------------------------------------------------------------

  /**
   * Verify an inbound Slack request using HMAC-SHA256.
   * Slack signs requests with: v0={HMAC-SHA256("v0:{timestamp}:{body}")}
   */
  verifySignature(
    body: string,
    timestamp: string,
    signature: string,
    signingSecret: string,
  ): boolean {
    // The wire comparator accepts only this exact ASCII encoding. Reject an
    // impossible signature before payload authentication or UTF-8 comparison.
    if (typeof signature !== 'string' || signature.length !== 67 || !signature.startsWith('v0=')
      || !/^[a-f0-9]{64}$/.test(signature.slice(3))) return false;
    // Guard against replay attacks (5-minute window)
    const now = Math.floor(Date.now() / 1000);
    const ts = parseInt(timestamp, 10);
    if (Number.isNaN(ts) || Math.abs(now - ts) > 300) {
      logger.warn('SlackIntegration.verifySignature: timestamp outside allowed skew');
      return false;
    }

    const baseString = `v0:${timestamp}:${body}`;
    const hmac = createHmac('sha256', signingSecret).update(baseString).digest('hex');
    const expected = `v0=${hmac}`;

    if (expected.length !== signature.length) return false;
    return timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
  }

  // -------------------------------------------------------------------------
  // Inbound: parsing
  // -------------------------------------------------------------------------

  /**
   * Parse an inbound Slack payload into a typed SlackEvent.
   * Supports slash commands (application/x-www-form-urlencoded) and
   * interaction payloads (JSON-encoded in a "payload" field).
   */
  parseEvent(body: Record<string, unknown>): SlackEvent {
    // Interaction payloads arrive as a JSON string in the "payload" field
    if (typeof body.payload === 'string' || (typeof body.payload === 'object' && body.payload !== null)) {
      let parsed: Record<string, unknown>;
      if (typeof body.payload === 'string') {
        try {
          parsed = JSON.parse(body.payload) as Record<string, unknown>;
        } catch {
          parsed = body;
        }
      } else {
        parsed = body.payload as Record<string, unknown>;
      }
      const user = (parsed.user ?? {}) as Record<string, unknown>;
      const channel = (parsed.channel ?? {}) as Record<string, unknown>;
      return {
        type: 'interaction',
        interactionType: typeof parsed.type === 'string' ? parsed.type : 'unknown',
        payload: parsed,
        userId: typeof user.id === 'string' ? user.id : '',
        channelId: typeof channel.id === 'string' ? channel.id : '',
        responseUrl: typeof parsed.response_url === 'string' ? parsed.response_url : undefined,
      };
    }

    const eventPayload = (body.event ?? null) as Record<string, unknown> | null;
    if (body.type === 'event_callback' && eventPayload && typeof eventPayload === 'object') {
      return {
        type: 'event_callback',
        eventType: typeof eventPayload.type === 'string' ? eventPayload.type : 'unknown',
        text: typeof eventPayload.text === 'string' ? eventPayload.text : '',
        userId: typeof eventPayload.user === 'string' ? eventPayload.user : '',
        channelId: typeof eventPayload.channel === 'string' ? eventPayload.channel : '',
        teamId: typeof body.team_id === 'string' ? body.team_id : '',
        threadTs: typeof eventPayload.thread_ts === 'string' ? eventPayload.thread_ts : undefined,
        eventTs: typeof eventPayload.ts === 'string' ? eventPayload.ts : undefined,
        botUserIds: botUserIdsOf(body),
        raw: body,
      };
    }

    if (typeof body.type === 'string' && (body.type === 'block_actions' || body.type === 'message_action' || body.type === 'view_submission')) {
      const user = (body.user ?? {}) as Record<string, unknown>;
      const channel = (body.channel ?? {}) as Record<string, unknown>;
      return {
        type: 'interaction',
        interactionType: body.type,
        payload: body,
        userId: typeof user.id === 'string' ? user.id : '',
        channelId: typeof channel.id === 'string' ? channel.id : '',
        responseUrl: typeof body.response_url === 'string' ? body.response_url : undefined,
      };
    }

    // Slash command, fields come as top-level form values
    return {
      type: 'slash_command',
      command: typeof body.command === 'string' ? body.command : '',
      text: typeof body.text === 'string' ? body.text : '',
      userId: typeof body.user_id === 'string' ? body.user_id : '',
      userName: typeof body.user_name === 'string' ? body.user_name : '',
      channelId: typeof body.channel_id === 'string' ? body.channel_id : '',
      channelName: typeof body.channel_name === 'string' ? body.channel_name : '',
      teamId: typeof body.team_id === 'string' ? body.team_id : '',
      responseUrl: typeof body.response_url === 'string' ? body.response_url : '',
    };
  }

  private async callApi<T extends { ok?: boolean | undefined; error?: string | undefined }>(
    method: string,
    params: Record<string, string> = {},
    token = this.botToken,
  ): Promise<T> {
    if (!token) {
      throw new Error(`SlackIntegration: token is required for ${method}`);
    }
    const body = new URLSearchParams(params);
    const res = await fetchWithTimeout(`https://slack.com/api/${method}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Bearer ${token}`,
      },
      body,
      redirect: 'manual',
    });
    if (!res.ok) {
      const err = await readBoundedSlackText(res, MAX_SLACK_ERROR_TEXT_BYTES, 'truncate').catch(() => '');
      throw new HttpStatusError(`SlackIntegration.${method} failed (${res.status}): ${err}`, { status: res.status });
    }
    return await readBoundedSlackJson<T>(res);
  }

  // -------------------------------------------------------------------------
  // Outbound: posting
  // -------------------------------------------------------------------------

  /**
   * Post a message to a channel using the Slack Web API (chat.postMessage).
   * Requires SLACK_BOT_TOKEN.
   */
  async postMessage(channel: string, text: string, blocks?: unknown[], lifetime: DeliveryLifetime = {}): Promise<void> {
    if (!this.botToken) {
      throw new DeliveryError('SlackIntegration: botToken is required for postMessage', 'terminal');
    }
    const payload: Record<string, unknown> = { channel, text };
    if (blocks && blocks.length > 0) {
      payload.blocks = blocks;
    }
    assertDeliveryCurrent(lifetime);
    const res = await runDeliveryPublication(lifetime, () => fetchWithTimeout('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        Authorization: `Bearer ${this.botToken}`,
      },
      body: JSON.stringify(payload),
      redirect: 'manual',
      ...(lifetime.signal ? { signal: lifetime.signal } : {}),
    }));
    if (!res.ok) {
      const err = await readBoundedSlackText(res, MAX_SLACK_ERROR_TEXT_BYTES, 'truncate').catch(() => '');
      // A 429 carries the wait Slack names, which the caller's retry honours.
      const retryAfterMs = parseRetryAfterMs(res.headers);
      throw new HttpStatusError(`SlackIntegration.postMessage failed (${res.status}): ${err}`, {
        status: res.status, ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      });
    }
    const data = await readBoundedSlackJson<{ ok: boolean; error?: string }>(res);
    if (data?.ok !== true) {
      const code = data?.error ?? 'unknown';
      // Slack answered and posted nothing; the answer's status says so to the
      // channel router, which may then send it again. Slack names the failure
      // by code; only these can clear on another attempt.
      throw new DeliveryError(`SlackIntegration.postMessage API error: ${code}`, SLACK_TRANSIENT_API_ERRORS.has(code) ? 'retryable' : 'terminal', res.status,
        { retryAfterMs: parseRetryAfterMs(res.headers) });
    }
  }

  /**
   * Post a message via an Incoming Webhook URL.
   * Requires SLACK_WEBHOOK_URL or a URL passed at call time.
   */
  async postWebhook(text: string, blocks?: unknown[], url?: string, lifetime: DeliveryLifetime = {}): Promise<void> {
    const target = url ?? this.webhookUrl;
    if (!target) {
      throw new DeliveryError('SlackIntegration: webhookUrl is required for postWebhook', 'terminal');
    }
    const payload: Record<string, unknown> = { text };
    if (blocks && blocks.length > 0) {
      payload.blocks = blocks;
    }
    assertDeliveryCurrent(lifetime);
    const res = await runDeliveryPublication(lifetime, () => fetchWithTimeout(target, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'manual',
      ...(lifetime.signal ? { signal: lifetime.signal } : {}),
    }));
    if (!res.ok) {
      const err = await readBoundedSlackText(res, MAX_SLACK_ERROR_TEXT_BYTES, 'truncate').catch(() => '');
      const retryAfterMs = parseRetryAfterMs(res.headers);
      throw new HttpStatusError(`SlackIntegration.postWebhook failed (${res.status}): ${err}`, {
        status: res.status, ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      });
    }
    await retireDeliveryResponse(res);
  }

  // -------------------------------------------------------------------------
  // Formatting helpers
  // -------------------------------------------------------------------------

  /**
   * Format an agent result as Slack Block Kit blocks.
   */
  formatAgentResult(agentId: string, task: string, result: string): unknown[] {
    const truncated = result.length > 2900 ? `${result.slice(0, 2900)}\n\n_…truncated_` : result;
    return [
      {
        type: 'header',
        text: { type: 'plain_text', text: 'Agent Complete', emoji: true },
      },
      {
        type: 'section',
        fields: [
          { type: 'mrkdwn', text: `*Task:*\n${task}` },
          { type: 'mrkdwn', text: `*Agent ID:*\n\`${agentId}\`` },
        ],
      },
      { type: 'divider' },
      {
        type: 'section',
        text: { type: 'mrkdwn', text: truncated },
      },
    ];
  }

  /**
   * Format a session summary as Slack Block Kit blocks.
   */
  formatSessionSummary(
    sessionId: string,
    messageCount: number,
    tokensUsed: number,
  ): unknown[] {
    return [
      {
        type: 'header',
        text: { type: 'plain_text', text: 'Session Summary', emoji: true },
      },
      {
        type: 'section',
        fields: [
          { type: 'mrkdwn', text: `*Session ID:*\n\`${sessionId}\`` },
          { type: 'mrkdwn', text: `*Messages:*\n${messageCount}` },
          { type: 'mrkdwn', text: `*Tokens Used:*\n${tokensUsed.toLocaleString()}` },
        ],
      },
    ];
  }
}

/** chat.postMessage error codes a retry can clear; every other code (a missing channel, a revoked token) is permanent. */
const SLACK_TRANSIENT_API_ERRORS: ReadonlySet<string> = new Set([
  'ratelimited', 'rate_limited', 'service_unavailable', 'fatal_error', 'internal_error', 'request_timeout', 'unknown',
]);

function defaultSocketTimer(fn: () => void, ms: number): () => void {
  const handle = setTimeout(fn, ms);
  (handle as unknown as { unref?: () => void }).unref?.();
  return () => { clearTimeout(handle); };
}

export class SlackSocketModeClient {
  private socket: WebSocket | null = null;
  private started = false;
  /** The one start in progress, shared by every concurrent `start()` caller. */
  private startInFlight: Promise<SlackSocketModeConnection> | null = null;
  /** Bumped by `stop()` so a start that was awaiting the API does not open a socket after it. */
  private epoch = 0;
  private readonly WebSocketImpl: typeof WebSocket;
  /** Envelopes being handled (and acknowledged or withheld) right now. */
  private readonly handling = new Set<Promise<void>>();

  constructor(private readonly options: SlackSocketModeClientOptions) {
    this.WebSocketImpl = options.WebSocketImpl ?? WebSocket;
  }

  start(): Promise<SlackSocketModeConnection> {
    if (this.started) {
      return Promise.resolve({ ok: true, url: undefined });
    }
    if (this.startInFlight) return this.startInFlight;
    const inFlight = this.openSocket().finally(() => {
      if (this.startInFlight === inFlight) this.startInFlight = null;
    });
    this.startInFlight = inFlight;
    return inFlight;
  }

  private async openSocket(): Promise<SlackSocketModeConnection> {
    const epoch = this.epoch;
    const connection = await this.options.integration.appsConnectionsOpen(this.options.appToken);
    if (!connection.ok || !connection.url) {
      return connection;
    }
    // stop() ran while the connection URL was being fetched: do not open a socket nobody wants.
    if (epoch !== this.epoch) return { ok: false, error: 'stopped before the connection opened' };
    const socket = new this.WebSocketImpl(connection.url);
    this.socket = socket;
    // `started` means the socket is open, not that one was constructed: a start
    // that resolved at construction reported a connection that had not been made.
    let opened = false;
    const opening = new Promise<SlackSocketModeConnection>((resolve) => {
      const schedule = this.options.setTimer ?? defaultSocketTimer;
      const cancelDeadline = schedule(() => fail('the Slack Socket Mode connection did not open in time'),
        this.options.openTimeoutMs ?? SOCKET_OPEN_TIMEOUT_MS);
      const fail = (error: string): void => {
        cancelDeadline();
        if (opened || this.socket !== socket) return resolve({ ok: false, error });
        this.socket = null;
        socket.close();
        resolve({ ok: false, error });
      };
      socket.addEventListener('open', () => {
        if (this.socket !== socket || opened) return;
        opened = true;
        cancelDeadline();
        this.started = true;
        resolve(connection);
      });
      socket.addEventListener('error', () => {
        if (!opened) fail('the Slack Socket Mode connection failed before it opened');
      });
      socket.addEventListener('close', () => {
        // A socket that is no longer current was either closed on purpose (stop()
        // detaches it first) or replaced; its close says nothing about the live one.
        // Before it opened, even a deliberate stop() has to settle the start.
        if (!opened) return fail('the Slack Socket Mode connection closed before it opened');
        if (this.socket !== socket) return;
        this.started = false;
        this.socket = null;
        this.options.onClosed?.('the Slack Socket Mode connection closed');
      });
    });
    socket.addEventListener('message', (event) => {
      if (this.socket !== socket) return;
      const handling = this.handleMessage(event.data).catch((error: unknown) => {
        logger.warn('[slack] socket message handling failed', { error: summarizeError(error) });
      });
      this.handling.add(handling);
      void handling.then(() => { this.handling.delete(handling); });
    });
    return opening;
  }

  stop(): void {
    this.epoch += 1;
    const socket = this.socket;
    this.started = false;
    this.socket = null;
    socket?.close();
  }

  ack(envelopeId: string, payload?: Record<string, unknown>): void {
    this.send({
      envelope_id: envelopeId,
      ...(payload ? { payload } : {}),
    });
  }

  send(payload: Record<string, unknown>): void {
    if (!this.socket || this.socket.readyState !== this.WebSocketImpl.OPEN) return;
    this.socket.send(JSON.stringify(payload));
  }

  get isStarted(): boolean {
    return this.started;
  }

  /**
   * Resolves when every envelope received so far has been handled and its
   * acknowledgement sent or withheld, including envelopes that arrive while
   * waiting. Nothing to wait for resolves at once.
   */
  async idle(): Promise<void> {
    while (this.handling.size > 0) await Promise.allSettled([...this.handling]);
  }

  private async handleMessage(data: unknown): Promise<void> {
    const raw = typeof data === 'string' ? data : data instanceof Buffer ? data.toString('utf-8') : String(data);
    let envelope: SlackSocketModeEnvelope;
    try {
      envelope = JSON.parse(raw) as SlackSocketModeEnvelope;
    } catch (error) {
      logger.warn('SlackSocketModeClient: invalid JSON envelope', {
        error: summarizeError(error),
      });
      return;
    }
    const envelopeId = envelope.envelope_id;
    if (!envelopeId) {
      await this.options.onEnvelope(envelope, this);
      return;
    }
    let acknowledged = false;
    const acknowledge = (): void => {
      if (acknowledged) return;
      acknowledged = true;
      this.ack(envelopeId);
    };
    const schedule = this.options.setTimer ?? defaultSocketTimer;
    const cancelDeadline = schedule(acknowledge, this.options.ackDeadlineMs ?? SLACK_ACK_DEADLINE_MS);
    try {
      await this.options.onEnvelope(envelope, this);
      acknowledge();
    } catch (error) {
      logger.warn(acknowledged
        ? '[slack] envelope failed after its acknowledgement deadline; Slack will not deliver it again'
        : '[slack] envelope was not accepted; Slack will deliver it again', { error: summarizeError(error) });
    } finally {
      cancelDeadline();
    }
  }
}
