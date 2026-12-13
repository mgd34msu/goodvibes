import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import type { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import {
  assertSafePublicHttpUrl,
  assertSafePublicHttpsUrl,
  assertSafeServiceBaseUrl,
  isRestrictedHost,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  resolveSafePublicDestination,
  resolveSafeServiceDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import { DiscordGatewayClient } from './discord-gateway.ts';
import {
  ChannelDeadLetterStore,
  ChannelHealthWatcher,
  InboundMessageDedup,
  hashChannelTarget,
  type ChannelHealthAnnouncement,
} from './dlq-health.ts';
import { HomeAssistantChatRuntime, type HomeAssistantInputMode } from './homeassistant-chat.ts';
import { SlackSocketModeClient, verifySlackWebhookSignature } from './slack-socket.ts';
import {
  containsSensitivePaymentMaterial,
  DelegatedTelegramReviewQueue,
  DurableChannelOffsetStore,
  scrubLabeledPaymentMaterial,
  type DelegatedReviewRecord,
  type DelegatedReviewState,
} from './telegram-delegated.ts';
import {
  NtfySubscriber,
  parseWhatsAppWebhookMessages,
  publishNtfy,
  sendWhatsAppMessage,
  verifyWhatsAppChallenge,
  verifyWhatsAppWebhookSignature,
} from './whatsapp-ntfy.ts';

export * from './discord-gateway.ts';
export * from './dlq-health.ts';
export * from './homeassistant-chat.ts';
export * from './slack-socket.ts';
export * from './telegram-delegated.ts';
export * from './whatsapp-ntfy.ts';

export type ChannelKind = 'telegram' | 'slack' | 'discord' | 'whatsapp' | 'ntfy' | 'homeassistant' | 'webhook';

export interface ChannelSecretStorePort {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
  delete(key: string): boolean;
}

export interface ChannelProfile {
  readonly id: string;
  readonly kind: ChannelKind;
  readonly label: string;
  readonly target: string;
  readonly enabled: boolean;
  readonly createdAt: number;
}

export interface ChannelInboundMessage {
  readonly id: string;
  readonly channelId: string;
  readonly sender: string;
  readonly content: string;
  readonly sessionId?: string | undefined;
  readonly receivedAt: number;
}

export type ChannelOutboundFn = (profile: ChannelProfile, text: string) => Promise<{ readonly delivered: boolean }>;

const MAX_RETAINED_CHANNEL_MESSAGES = 5_000;
const TELEGRAM_TOKEN_RE = /^\d+:[A-Za-z0-9_-]+$/;

function assertValidTelegramToken(token: string): string {
  const clean = token.trim();
  if (!TELEGRAM_TOKEN_RE.test(clean)) {
    throw new Error('TELEGRAM_BOT_TOKEN format is invalid (expected <bot_id>:<secret>)');
  }
  return clean;
}

function maskSingleChannelUrl(rawUrl: string): string {
  if (/^https?:\/\/hooks\.slack\.com\/services\//i.test(rawUrl)) {
    return rawUrl.replace(/(https?:\/\/hooks\.slack\.com\/services\/)[^\s]+/gi, '$1[REDACTED_WEBHOOK]');
  }
  if (/^https?:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\//i.test(rawUrl)) {
    return rawUrl.replace(/(https?:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/)[^\s]+/gi, '$1[REDACTED_WEBHOOK]');
  }
  try {
    const u = new URL(rawUrl);
    const maskedPath = u.pathname && u.pathname !== '/' ? '/[REDACTED]' : '';
    const maskedSearch = u.search ? '?[REDACTED]' : '';
    return `${u.origin}${maskedPath}${maskedSearch}`;
  } catch {
    return rawUrl;
  }
}

function extractTargetSecrets(target: string): string[] {
  const trimmed = target.trim();
  const secrets: string[] = [];
  if (trimmed.length >= 4) secrets.push(trimmed);
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      if (u.password && u.password.length >= 4) secrets.push(u.password);
      const isSlack = /^hooks\.slack\.com$/i.test(u.hostname) && u.pathname.toLowerCase().startsWith('/services/');
      const isDiscord = /^(?:canary\.|ptb\.)?discord(?:app)?\.com$/i.test(u.hostname)
        && /^\/api\/(?:v\d+\/)?webhooks\//i.test(u.pathname);
      const segments = u.pathname.split('/').filter(Boolean);
      const startIdx = isSlack
        ? 1
        : isDiscord
          ? segments.findIndex((s) => s.toLowerCase() === 'webhooks') + 1
          : 0;
      for (let i = Math.max(0, startIdx); i < segments.length; i += 1) {
        const seg = segments[i]!;
        if (seg.length >= 4) secrets.push(seg);
        try {
          const decoded = decodeURIComponent(seg);
          if (decoded !== seg && decoded.length >= 4) secrets.push(decoded);
        } catch {
          // ignore malformed percent encoding
        }
      }
      for (const [, val] of u.searchParams) {
        if (val.length >= 4) secrets.push(val);
      }
      if (u.search.length > 1) {
        for (const part of u.search.slice(1).split('&')) {
          const eqIdx = part.indexOf('=');
          const rawVal = eqIdx === -1 ? part : part.slice(eqIdx + 1);
          if (rawVal.length >= 4) secrets.push(rawVal);
        }
      }
    } catch {
      // best-effort URL secret extraction
    }
  }
  return secrets;
}

function maskChannelTarget(target: string, extraSecrets?: readonly string[]): string {
  const trimmed = target.trim();
  if (/^https?:\/\/\S+$/i.test(trimmed)) {
    return redactLocalText(maskSingleChannelUrl(trimmed), extraSecrets);
  }
  const maskedUrls = target.replace(/https?:\/\/[^\s"'<>)\]}]+/gi, (match) => {
    const trailing = match.match(/[.,;:!?]+$/)?.[0] ?? '';
    const candidate = trailing ? match.slice(0, -trailing.length) : match;
    return `${maskSingleChannelUrl(candidate)}${trailing}`;
  });
  return redactLocalText(maskedUrls, extraSecrets)
    .replace(/(https?:\/\/hooks\.slack\.com\/services\/)[^\s]+/gi, '$1[REDACTED_WEBHOOK]')
    .replace(/(https?:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/)[^\s]+/gi, '$1[REDACTED_WEBHOOK]')
    .replace(/(\/bot|\bbot)\d{6,}(?::|%3A)[A-Za-z0-9_-]{20,}/gi, '$1[REDACTED_BOT_TOKEN]')
    .replace(/(?<![A-Za-z0-9])\d{6,}(?::|%3A)[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/gi, '[REDACTED_BOT_TOKEN]');
}

function isSecretUrlChannelTarget(kind: ChannelKind, validatedTarget: string): boolean {
  return kind === 'ntfy' || kind === 'webhook' || /^https?:\/\//i.test(validatedTarget);
}

function requiresHttpsUrlTarget(kind: ChannelKind): boolean {
  return kind === 'slack' || kind === 'discord' || kind === 'telegram';
}

function validateChannelTarget(kind: ChannelKind, raw: string, extraSecrets?: readonly string[]): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('Channel target cannot be empty');
  const looksLikeUrl = kind === 'webhook' || kind === 'ntfy' || /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
  if (looksLikeUrl) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch (err) {
      throw new Error(`Invalid channel URL: ${maskChannelTarget(err instanceof Error ? err.message : String(err), extraSecrets)}`);
    }
    if (requiresHttpsUrlTarget(kind)) {
      if (parsed.protocol !== 'https:') {
        throw new Error(`Channel target for "${kind}" must use https:// (got ${parsed.protocol})`);
      }
    } else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Channel target must use http:// or https:// (got ${parsed.protocol})`);
    }
    if (parsed.username || parsed.password) {
      throw new Error('Refused URL with embedded credentials');
    }
    if (isRestrictedHost(parsed.hostname)) {
      throw new Error(`Blocked restricted channel host: ${parsed.hostname}`);
    }
    return parsed.toString();
  }
  return trimmed;
}

export class ChannelManager {
  readonly offsets: DurableChannelOffsetStore;
  readonly delegatedReviews: DelegatedTelegramReviewQueue;
  readonly dlq: ChannelDeadLetterStore;
  readonly dedup = new InboundMessageDedup();
  readonly health: ChannelHealthWatcher;
  readonly haChat: HomeAssistantChatRuntime;

  private disposed = false;
  private readonly slackSockets = new Map<string, SlackSocketModeClient>();
  private readonly discordGateways = new Map<string, DiscordGatewayClient>();
  private readonly ntfySubscribers = new Map<string, NtfySubscriber>();
  private readonly slackStartGen = new Map<string, number>();
  private readonly discordStartGen = new Map<string, number>();
  private readonly ntfyStartGen = new Map<string, number>();
  private readonly telegramPollTimers = new Map<string, ReturnType<typeof setInterval>>();
  private readonly telegramPollInFlight = new Set<string>();
  private readonly dlqReplayInFlight = new Set<string>();

  private bumpStartGen(map: Map<string, number>, channelId: string): number {
    const next = (map.get(channelId) ?? 0) + 1;
    map.set(channelId, next);
    return next;
  }

  constructor(
    private readonly db: Database,
    private readonly exposure?: ExposureTracker,
    private readonly outbound?: ChannelOutboundFn,
    private readonly options?: {
      readonly secretResolver?: ((key: string) => string | undefined) | undefined;
      readonly secretStore?: ChannelSecretStorePort | undefined;
      readonly getExtraSecrets?: (() => readonly string[]) | undefined;
      readonly fetchImpl?: typeof fetch | undefined;
      readonly dnsLookupFn?: DnsLookupFn | undefined;
      readonly webSocketFactory?: ((url: string) => WebSocket) | undefined;
      readonly onInboundMessage?: ((msg: ChannelInboundMessage) => Promise<void> | void) | undefined;
      readonly onPaymentReplyOffer?: ((replyText: string) => Promise<{ readonly handled: boolean }> | { readonly handled: boolean }) | undefined;
      readonly onHealthAlert?: ((alert: ChannelHealthAnnouncement) => Promise<void> | void) | undefined;
      readonly onHomeAssistantTurn?: ((ctx: { readonly conversationId: string; readonly deviceId: string; readonly area?: string | undefined; readonly text: string; readonly authority: 'owner-typed' | 'untrusted-spoken' }) => Promise<string> | string) | undefined;
      readonly isHomeAssistantDevicePaired?: ((deviceId: string) => boolean) | undefined;
      readonly taintLedger?: UntrustedContentLedger | undefined;
    },
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_channel_profiles (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        label TEXT NOT NULL,
        target TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_channel_messages (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        sender TEXT NOT NULL,
        content TEXT NOT NULL,
        session_id TEXT,
        received_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_channel_messages_received ON mod_channel_messages(received_at);
    `);
    this.offsets = new DurableChannelOffsetStore(this.db);
    this.delegatedReviews = new DelegatedTelegramReviewQueue(this.db, this.options?.getExtraSecrets);
    this.dlq = new ChannelDeadLetterStore(this.db, this.options?.getExtraSecrets);
    this.health = new ChannelHealthWatcher(this.db, this.options?.getExtraSecrets);
    this.haChat = new HomeAssistantChatRuntime({
      getExtraSecrets: this.options?.getExtraSecrets,
      onTurn: async (turn) => {
        if (this.options?.onHomeAssistantTurn) {
          return this.options.onHomeAssistantTurn(turn);
        }
        if (turn.authority !== 'owner-typed') {
          this.exposure?.record(turn.conversationId, 'channel:homeassistant-spoken', turn.deviceId);
          this.options?.taintLedger?.recordRead(turn.conversationId, 'channel:homeassistant-spoken', turn.deviceId, turn.text);
        }
        return `Received (${turn.authority}): ${turn.text}`;
      },
    });
  }

  private lookupVaultSecret(key: string): string | undefined {
    return this.options?.secretResolver?.(key)?.trim()
      || this.options?.secretStore?.get(key)?.trim()
      || undefined;
  }

  private lookupEnvSecret(key: string): string | undefined {
    return process.env[key]?.trim() || undefined;
  }

  private lookupSecret(key: string): string | undefined {
    return this.lookupVaultSecret(key) ?? this.lookupEnvSecret(key);
  }

  private healthyPeerChannelIds(excludeId: string): string[] {
    return this.listProfiles()
      .filter((p) => p.enabled && p.id !== excludeId)
      .filter((p) => this.health.get(p.id)?.healthy !== false)
      .map((p) => p.id);
  }

  private extraSecrets(): readonly string[] | undefined {
    return this.options?.getExtraSecrets?.();
  }

  upsertProfile(input: {
    readonly id?: string | undefined;
    readonly kind: ChannelKind;
    readonly label: string;
    readonly target: string;
    readonly enabled?: boolean | undefined;
  }): ChannelProfile {
    const extra = this.extraSecrets();
    const id = input.id !== undefined ? validateChannelId(input.id) : `ch_${randomUUID().slice(0, 10)}`;
    const label = redactLocalText(input.label.trim(), extra);
    if (!label) throw new Error('Channel label cannot be empty');
    const validatedTarget = validateChannelTarget(input.kind, input.target, extra);
    const maskedTarget = maskChannelTarget(validatedTarget, extra);
    const enabled = input.enabled ?? true;
    let existing: ChannelProfile | undefined;
    let existingTargetUnreadable = false;
    try {
      existing = this.getRawProfile(id);
    } catch {
      existingTargetUnreadable = true;
    }
    if (
      !enabled
      || existingTargetUnreadable
      || (existing !== undefined && (existing.kind !== input.kind || existing.target !== validatedTarget))
    ) {
      this.stopSlackSocketMode(id);
      this.stopDiscordGateway(id);
      this.stopNtfySubscriber(id);
      this.stopTelegramPolling(id);
    }
    const secretStore = this.options?.secretStore;
    let persistedTarget = validatedTarget;
    if (secretStore) {
      if (isSecretUrlChannelTarget(input.kind, validatedTarget)) {
        secretStore.set(`channels.target.${id}`, validatedTarget);
        persistedTarget = maskedTarget;
      } else {
        secretStore.delete(`channels.target.${id}`);
      }
    }
    const now = Date.now();
    const row = this.db.query<{ created_at: number }, [string, string, string, string, number, number]>(`
      INSERT INTO mod_channel_profiles (id, kind, label, target, enabled, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, label = excluded.label, target = excluded.target, enabled = excluded.enabled
      RETURNING created_at
    `).get(id, input.kind, label, persistedTarget, enabled ? 1 : 0, now)!;
    return {
      id,
      kind: input.kind,
      label,
      target: maskedTarget,
      enabled,
      createdAt: row.created_at,
    };
  }

  removeProfile(id: string): boolean {
    this.stopSlackSocketMode(id);
    this.stopDiscordGateway(id);
    this.stopNtfySubscriber(id);
    this.stopTelegramPolling(id);
    const secretStore = this.options?.secretStore;
    const deletedSecret = secretStore ? secretStore.delete(`channels.target.${id}`) : false;
    const deletedRow = this.db.query('DELETE FROM mod_channel_profiles WHERE id = ?').run(id).changes > 0;
    return deletedRow || deletedSecret;
  }

  private getRawProfile(id: string): ChannelProfile | undefined {
    const r = this.db.query<
      { id: string; kind: string; label: string; target: string; enabled: number; created_at: number },
      [string]
    >('SELECT * FROM mod_channel_profiles WHERE id = ?').get(id);
    if (!r) return undefined;
    const secretStore = this.options?.secretStore;
    const secretTarget = secretStore?.get(`channels.target.${r.id}`);
    if (secretTarget === undefined && /\[REDACTED(?:_WEBHOOK)?\]/.test(r.target)) {
      throw new Error(`Encrypted target secret missing for channel "${r.id}"; re-register the channel profile.`);
    }
    return {
      id: r.id,
      kind: r.kind as ChannelKind,
      label: r.label,
      target: secretTarget ?? r.target,
      enabled: r.enabled === 1,
      createdAt: r.created_at,
    };
  }

  listProfiles(): ChannelProfile[] {
    const extra = this.extraSecrets();
    return this.db.query<
      { id: string; kind: string; label: string; target: string; enabled: number; created_at: number },
      []
    >('SELECT * FROM mod_channel_profiles ORDER BY created_at DESC').all().map((r) => ({
      id: r.id,
      kind: r.kind as ChannelKind,
      label: r.label,
      target: maskChannelTarget(r.target, extra),
      enabled: r.enabled === 1,
      createdAt: r.created_at,
    }));
  }

  /**
   * Receive an inbound message from an external channel.
   * Security invariant: refuses disabled channels, prunes message log to bounded retention,
   * deduplicates by optional `externalMessageId`, and ALWAYS marks the target session as externally exposed.
   */
  receiveInbound(input: {
    readonly channelId: string;
    readonly sender: string;
    readonly content: string;
    readonly sessionId?: string | undefined;
    readonly externalMessageId?: string | undefined;
  }): ChannelInboundMessage {
    const profile = this.getRawProfile(input.channelId);
    if (!profile) throw new Error(`Unknown channel profile: ${input.channelId}`);
    if (!profile.enabled) throw new Error(`Channel "${input.channelId}" is disabled`);

    const dedupKey = input.externalMessageId ? `${profile.id}:${input.externalMessageId}` : undefined;
    if (dedupKey && !this.dedup.claim(dedupKey)) {
      throw new Error(`Duplicate inbound channel message "${input.externalMessageId}" ignored`);
    }

    try {
      const extra = this.extraSecrets();
      const id = `chm_${randomUUID().slice(0, 10)}`;
      const sender = scrubLabeledPaymentMaterial(redactLocalText(input.sender.trim(), extra));
      const content = scrubLabeledPaymentMaterial(redactLocalText(input.content, extra));
      const receivedAt = Date.now();
      this.db.query(
        'INSERT INTO mod_channel_messages (id, channel_id, sender, content, session_id, received_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(id, profile.id, sender, content, input.sessionId ?? null, receivedAt);
      this.db.query(
        'DELETE FROM mod_channel_messages WHERE id NOT IN (SELECT id FROM mod_channel_messages ORDER BY received_at DESC LIMIT ?)',
      ).run(MAX_RETAINED_CHANNEL_MESSAGES);
      if (input.sessionId) {
        this.exposure?.record(input.sessionId, `channel:${profile.kind}`, `${profile.id}:${sender}`);
        this.options?.taintLedger?.recordRead(input.sessionId, `channel:${profile.kind}`, `${profile.id}:${sender}`, `${sender}\n${content}`);
      }
      const record: ChannelInboundMessage = {
        id,
        channelId: profile.id,
        sender,
        content,
        ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
        receivedAt,
      };
      if (this.options?.onInboundMessage) {
        void Promise.resolve(this.options.onInboundMessage(record)).catch(() => {});
      }
      return record;
    } catch (err) {
      if (dedupKey) this.dedup.release(dedupKey);
      throw err;
    }
  }

  /**
   * Poll Telegram Bot API `getUpdates` using durable SQLite `mod_channel_offsets`:
   * - Owner-chat replies are offered to `onPaymentReplyOffer` first (for payment approval/CVV windows).
   * - Messages from non-owner chats can be quarantined into `DelegatedTelegramReviewQueue` when `quarantineNonOwner` is enabled.
   */
  async pollTelegramUpdates(
    channelId: string,
    sessionId?: string,
    options?: { readonly quarantineNonOwner?: boolean | undefined },
  ): Promise<ChannelInboundMessage[]> {
    const profile = this.getRawProfile(channelId);
    if (!profile || profile.kind !== 'telegram') throw new Error(`Unknown telegram channel profile: ${channelId}`);
    if (!profile.enabled) throw new Error(`Channel "${channelId}" is disabled`);
    const rawToken = this.lookupSecret('TELEGRAM_BOT_TOKEN');
    if (!rawToken) throw new Error('TELEGRAM_BOT_TOKEN is not configured');
    const token = assertValidTelegramToken(rawToken);
    if (this.telegramPollInFlight.has(channelId)) return [];
    this.telegramPollInFlight.add(channelId);
    try {
    const fetchImpl = this.options?.fetchImpl ?? fetch;
    const currentOffset = this.offsets.getOffset(channelId);
    const url = `https://api.telegram.org/bot${token}/getUpdates?offset=${currentOffset}&limit=25`;
    let resp: Response;
    try {
      const signal = AbortSignal.timeout(15_000);
      if (fetchImpl === fetch) {
        const dest = await resolveSafePublicDestination(url, this.options?.dnsLookupFn, { requireHttps: true });
        resp = await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, { method: 'GET', signal });
        if (resp.status >= 300 && resp.status < 400) {
          await resp.body?.cancel().catch(() => {});
          throw new Error(`Telegram getUpdates redirect rejected (HTTP ${resp.status})`);
        }
      } else {
        resp = await fetchImpl(url, { redirect: 'error', signal });
      }
    } catch (err) {
      throw new Error(`Telegram getUpdates failed: ${maskChannelTarget(err instanceof Error ? err.message : String(err), this.extraSecrets())}`);
    }
    if (!resp.ok) throw new Error(`Telegram getUpdates failed: HTTP ${resp.status}`);
    const body = (await readBoundedJsonStrict(resp, 512 * 1024, 'Telegram updates')) as {
      ok?: boolean;
      result?: Array<{
        update_id?: number;
        message?: {
          chat?: { id?: number | string; type?: string };
          from?: { id?: number | string; is_bot?: boolean; username?: string; first_name?: string };
          text?: string;
        };
      }>;
    };
    const ingested: ChannelInboundMessage[] = [];
    for (const upd of body.result ?? []) {
      const msg = upd.message;
      if (msg?.text && msg.from?.is_bot !== true) {
        const chatId = String(msg.chat?.id ?? '');
        const sender = msg.from?.username ?? msg.from?.first_name ?? (chatId || 'telegram-user');
        // Configured target chat MUST explicitly match a non-HTTP target (never an HTTP URL or wildcard)
        const isConfiguredTargetChat = Boolean(profile.target && !profile.target.startsWith('http') && chatId === profile.target);
        // Payment approvals require a verified 1:1 private owner DM (fail-closed: explicit private chat + sender matches chat)
        const isPrivateOwnerDm = isConfiguredTargetChat
          && /^[1-9]\d*$/.test(chatId)
          && msg.chat?.type === 'private'
          && msg.from?.id !== undefined
          && String(msg.from.id) === chatId;

        // NEVER accept, persist, or forward standalone/labeled CVV security codes or raw 12-19 digit PAN sequences over Telegram
        let containsSensitivePaymentCode = containsSensitivePaymentMaterial(msg.text);

        if (!isConfiguredTargetChat) {
          if (options?.quarantineNonOwner && !containsSensitivePaymentCode) {
            this.delegatedReviews.enqueue({ channelId, sender, content: msg.text });
          }
        } else {
          let handledByPayments = false;
          if (isPrivateOwnerDm && !containsSensitivePaymentCode && this.options?.onPaymentReplyOffer) {
            try {
              const offer = await this.options.onPaymentReplyOffer(msg.text);
              handledByPayments = offer.handled;
            } catch {
              // Fail-closed: if onPaymentReplyOffer rejects/refuses card or CVV material,
              // NEVER persist into mod_channel_messages or dispatch to onInboundMessage.
              containsSensitivePaymentCode = true;
            }
          }
          if (!handledByPayments && !containsSensitivePaymentCode) {
            try {
              ingested.push(this.receiveInbound({
                channelId,
                sender,
                content: msg.text,
                ...(sessionId ? { sessionId } : {}),
                ...(typeof upd.update_id === 'number' ? { externalMessageId: `tg_${upd.update_id}` } : {}),
              }));
            } catch (err) {
              if (!(err instanceof Error && /Duplicate inbound channel message/i.test(err.message))) {
                throw err;
              }
            }
          }
        }
      }
      // Advance durable offset ONLY AFTER processing completes cleanly
      if (typeof upd.update_id === 'number' && upd.update_id >= currentOffset) {
        this.offsets.saveOffset(channelId, upd.update_id + 1);
      }
    }
    return ingested;
    } finally {
      this.telegramPollInFlight.delete(channelId);
    }
  }

  /** Verify and ingest an inbound Slack Events webhook using `SLACK_SIGNING_SECRET`. */
  verifySlackRequest(timestampSec: string, rawBody: string, signatureHeader: string): boolean {
    const secret = this.lookupSecret('SLACK_SIGNING_SECRET');
    if (!secret) return false;
    return verifySlackWebhookSignature({ signingSecret: secret, timestampSec, rawBody, signatureHeader });
  }

  /** Verify and ingest an inbound WhatsApp Cloud API webhook using `WHATSAPP_APP_SECRET` / `WHATSAPP_VERIFY_TOKEN`. */
  verifyWhatsAppGetChallenge(mode?: string, token?: string, challenge?: string): string | null {
    const expected = this.lookupSecret('WHATSAPP_VERIFY_TOKEN');
    if (!expected) return null;
    return verifyWhatsAppChallenge({ mode, token, challenge, expectedVerifyToken: expected });
  }

  /** List quarantined delegated Telegram reviews, recording exposure and taint when read by a session. */
  listDelegatedReviews(state?: DelegatedReviewState, sessionId?: string): DelegatedReviewRecord[] {
    const reviews = this.delegatedReviews.list(state);
    if (sessionId && reviews.length > 0) {
      for (const r of reviews) {
        const source = `${r.channelId}:${r.sender}`;
        this.exposure?.record(sessionId, 'channel:telegram-delegated', source);
        this.options?.taintLedger?.recordRead(sessionId, 'channel:telegram-delegated', source, `${r.sender}\n${r.content}`);
      }
    }
    return reviews;
  }

  /** Resolve a quarantined delegated Telegram message; when approved, immediately dispatches it into `receiveInbound`. */
  resolveDelegatedReview(
    id: string,
    decision: 'approved' | 'denied',
    sessionId?: string,
  ): { readonly review: ReturnType<DelegatedTelegramReviewQueue['resolve']>; readonly dispatched?: ChannelInboundMessage | undefined } {
    if (decision === 'approved') {
      const pending = this.delegatedReviews.get(id);
      if (!pending || pending.state !== 'pending') {
        throw new Error(`Delegated review "${id}" not found or already resolved`);
      }
      const profile = this.getRawProfile(pending.channelId);
      if (!profile) throw new Error(`Unknown channel profile: ${pending.channelId}`);
      if (!profile.enabled) throw new Error(`Channel "${pending.channelId}" is disabled`);
    }
    const review = this.delegatedReviews.resolve(id, decision);
    if (decision === 'approved') {
      const dispatched = this.receiveInbound({
        channelId: review.channelId,
        sender: review.sender,
        content: review.content,
        ...(sessionId ? { sessionId } : {}),
        externalMessageId: `delegated_${review.id}`,
      });
      return { review, dispatched };
    }
    return { review };
  }

  /** Start a background Telegram polling loop for an enabled Telegram channel profile. */
  startTelegramPolling(
    channelId: string,
    opts?: { readonly sessionId?: string | undefined; readonly intervalMs?: number | undefined; readonly quarantineNonOwner?: boolean | undefined },
  ): void {
    const profile = this.getRawProfile(channelId);
    if (!profile || profile.kind !== 'telegram') throw new Error(`Unknown telegram channel profile: ${channelId}`);
    if (!profile.enabled) throw new Error(`Channel "${channelId}" is disabled`);
    this.stopTelegramPolling(channelId);
    const intervalMs = Math.max(1_000, Math.min(opts?.intervalMs ?? 5_000, 300_000));
    const timer = setInterval(() => {
      if (this.telegramPollInFlight.has(channelId)) return;
      void this.pollTelegramUpdates(channelId, opts?.sessionId, { quarantineNonOwner: opts?.quarantineNonOwner }).catch(() => {});
    }, intervalMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    this.telegramPollTimers.set(channelId, timer);
  }

  stopTelegramPolling(channelId: string): boolean {
    const existing = this.telegramPollTimers.get(channelId);
    if (!existing) return false;
    clearInterval(existing);
    this.telegramPollTimers.delete(channelId);
    return true;
  }

  ingestWhatsAppWebhook(channelId: string, rawBody: string, signatureHeader: string, sessionId?: string): ChannelInboundMessage[] {
    const profile = this.getRawProfile(channelId);
    if (!profile || profile.kind !== 'whatsapp') throw new Error(`Unknown whatsapp channel profile: ${channelId}`);
    if (!profile.enabled) throw new Error(`Channel "${channelId}" is disabled`);
    const appSecret = this.lookupSecret('WHATSAPP_APP_SECRET');
    if (!appSecret) throw new Error('WHATSAPP_APP_SECRET is not configured');
    if (!verifyWhatsAppWebhookSignature(appSecret, rawBody, signatureHeader)) {
      throw new Error('Invalid WhatsApp X-Hub-Signature-256 webhook signature');
    }
    let bodyObj: unknown;
    try {
      bodyObj = JSON.parse(rawBody) as unknown;
    } catch {
      throw new Error('Invalid WhatsApp webhook JSON payload');
    }
    const [targetPhoneIdRaw, targetSenderRaw] = profile.target.split(':');
    const targetPhoneId = targetPhoneIdRaw?.trim();
    const normalizeWhatsAppPhone = (raw: string): string => raw.trim().replace(/^\+/, '').replace(/\s+/g, '');
    const trimmedTargetSender = targetSenderRaw?.trim();
    const normalizedTargetSender =
      trimmedTargetSender && trimmedTargetSender !== '*'
        ? normalizeWhatsAppPhone(trimmedTargetSender)
        : undefined;
    const parsed = parseWhatsAppWebhookMessages(bodyObj);
    const out: ChannelInboundMessage[] = [];
    for (const m of parsed) {
      if (targetPhoneId && (m.phoneNumberId ? m.phoneNumberId !== targetPhoneId : !normalizedTargetSender)) {
        continue;
      }
      if (normalizedTargetSender && normalizeWhatsAppPhone(m.from) !== normalizedTargetSender) {
        continue;
      }
      try {
        out.push(this.receiveInbound({
          channelId,
          sender: m.senderName ?? m.from,
          content: m.text,
          ...(sessionId ? { sessionId } : {}),
          externalMessageId: `wa_${m.id}`,
        }));
      } catch (err) {
        if (err instanceof Error && /Duplicate inbound channel message/i.test(err.message)) {
          continue;
        }
        throw err;
      }
    }
    return out;
  }

  async startSlackSocketMode(channelId: string, sessionId?: string): Promise<void> {
    if (this.disposed) return;
    const profile = this.getRawProfile(channelId);
    if (!profile || profile.kind !== 'slack') throw new Error(`Unknown slack channel profile: ${channelId}`);
    if (!profile.enabled) throw new Error(`Channel "${channelId}" is disabled`);
    if (/^https?:\/\//i.test(profile.target)) {
      throw new Error(`Slack channel "${channelId}" target must be a Slack channel ID (not a webhook URL) for Socket Mode`);
    }
    const appToken = this.lookupSecret('SLACK_APP_TOKEN');
    if (!appToken) throw new Error('SLACK_APP_TOKEN is not configured');
    this.stopSlackSocketMode(channelId);
    const gen = this.bumpStartGen(this.slackStartGen, channelId);
    const client = new SlackSocketModeClient({
      appToken,
      fetchImpl: this.options?.fetchImpl,
      dnsLookupFn: this.options?.dnsLookupFn,
      webSocketFactory: this.options?.webSocketFactory,
      onEvent: (ev) => {
        // Ignore bot/self messages to prevent reply loops
        if (ev.raw['bot_id'] || ev.raw['subtype'] === 'bot_message') return;
        // Strict channel scoping: ignore events outside the configured profile.target channel
        if (!ev.channelId || ev.channelId !== profile.target) return;
        if (ev.text && ev.sender) {
          try {
            this.receiveInbound({
              channelId,
              sender: ev.sender,
              content: ev.text,
              ...(sessionId ? { sessionId } : {}),
              ...(ev.envelopeId ? { externalMessageId: `slack_${ev.envelopeId}` } : {}),
            });
          } catch { /* ignore duplicates */ }
        }
      },
    });
    await client.start();
    if (this.disposed || this.slackStartGen.get(channelId) !== gen) {
      await Promise.resolve(client.stop()).catch(() => {});
      return;
    }
    this.slackSockets.set(channelId, client);
  }

  stopSlackSocketMode(channelId: string): boolean {
    this.bumpStartGen(this.slackStartGen, channelId);
    const existing = this.slackSockets.get(channelId);
    if (!existing) return false;
    existing.stop();
    this.slackSockets.delete(channelId);
    return true;
  }

  async startDiscordGateway(channelId: string, sessionId?: string): Promise<void> {
    if (this.disposed) return;
    const profile = this.getRawProfile(channelId);
    if (!profile || profile.kind !== 'discord') throw new Error(`Unknown discord channel profile: ${channelId}`);
    if (!profile.enabled) throw new Error(`Channel "${channelId}" is disabled`);
    if (/^https?:\/\//i.test(profile.target) || !/^\d{1,32}$/.test(profile.target.trim())) {
      throw new Error(`Discord channel "${channelId}" target must be a numeric Discord channel ID (not a webhook URL) for Gateway mode`);
    }
    const botToken = this.lookupSecret('DISCORD_BOT_TOKEN');
    if (!botToken) throw new Error('DISCORD_BOT_TOKEN is not configured');
    this.stopDiscordGateway(channelId);
    const gen = this.bumpStartGen(this.discordStartGen, channelId);
    const gw = new DiscordGatewayClient({
      botToken,
      fetchImpl: this.options?.fetchImpl,
      dnsLookupFn: this.options?.dnsLookupFn,
      webSocketFactory: this.options?.webSocketFactory,
      onMessage: (msg) => {
        if (msg.isBot) return;
        // Strict channel scoping: ignore messages from guild/DM channels other than profile.target
        if (msg.channelId !== profile.target) return;
        try {
          this.receiveInbound({
            channelId,
            sender: msg.authorName,
            content: msg.content,
            ...(sessionId ? { sessionId } : {}),
            externalMessageId: `discord_${msg.id}`,
          });
        } catch { /* ignore duplicates */ }
      },
    });
    await gw.start();
    if (this.disposed || this.discordStartGen.get(channelId) !== gen) {
      await Promise.resolve(gw.stop()).catch(() => {});
      return;
    }
    this.discordGateways.set(channelId, gw);
  }

  stopDiscordGateway(channelId: string): boolean {
    this.bumpStartGen(this.discordStartGen, channelId);
    const existing = this.discordGateways.get(channelId);
    if (!existing) return false;
    existing.stop();
    this.discordGateways.delete(channelId);
    return true;
  }

  private resolvePinnedNtfyAccessToken(topicUrl: string): string | undefined {
    const vaultToken = this.lookupVaultSecret('NTFY_ACCESS_TOKEN');
    let token: string | undefined;
    let configuredServerUrl: string | undefined;
    if (vaultToken) {
      token = vaultToken;
      configuredServerUrl = this.lookupVaultSecret('NTFY_SERVER_URL');
    } else {
      token = this.lookupEnvSecret('NTFY_ACCESS_TOKEN');
      configuredServerUrl = this.lookupEnvSecret('NTFY_SERVER_URL');
    }
    if (!token || !configuredServerUrl) return undefined;
    try {
      const targetParsed = new URL(topicUrl);
      if (targetParsed.protocol !== 'https:') return undefined;
      const targetOrigin = assertSafePublicHttpsUrl(topicUrl).origin;
      const pinnedOrigin = assertSafePublicHttpsUrl(configuredServerUrl).origin;
      return targetOrigin === pinnedOrigin ? token : undefined;
    } catch {
      return undefined;
    }
  }

  async startNtfySubscriber(channelId: string, sessionId?: string): Promise<void> {
    if (this.disposed) return;
    const profile = this.getRawProfile(channelId);
    if (!profile || profile.kind !== 'ntfy') throw new Error(`Unknown ntfy channel profile: ${channelId}`);
    if (!profile.enabled) throw new Error(`Channel "${channelId}" is disabled`);
    this.stopNtfySubscriber(channelId);
    const gen = this.bumpStartGen(this.ntfyStartGen, channelId);
    const accessToken = this.resolvePinnedNtfyAccessToken(profile.target);
    const sub = new NtfySubscriber({
      topicUrl: profile.target,
      ...(accessToken ? { accessToken } : {}),
      fetchImpl: this.options?.fetchImpl,
      dnsLookupFn: this.options?.dnsLookupFn,
      onMessage: (ev) => {
        try {
          this.receiveInbound({
            channelId,
            sender: ev.title ?? ev.topic,
            content: ev.message,
            ...(sessionId ? { sessionId } : {}),
            externalMessageId: `ntfy_${ev.id}`,
          });
        } catch { /* duplicate skipped */ }
      },
    });
    // Propagate SSRF/auth/HTTP errors synchronously before returning!
    await sub.start();
    if (this.disposed || this.ntfyStartGen.get(channelId) !== gen) {
      await Promise.resolve(sub.stop()).catch(() => {});
      return;
    }
    this.ntfySubscribers.set(channelId, sub);
  }

  stopNtfySubscriber(channelId: string): boolean {
    this.bumpStartGen(this.ntfyStartGen, channelId);
    const existing = this.ntfySubscribers.get(channelId);
    if (!existing) return false;
    existing.stop();
    this.ntfySubscribers.delete(channelId);
    return true;
  }

  async send(channelId: string, text: string, opts?: { readonly skipDlq?: boolean | undefined }): Promise<{ readonly delivered: boolean }> {
    const profile = this.getRawProfile(channelId);
    if (!profile) throw new Error(`Unknown channel profile: ${channelId}`);
    if (!profile.enabled) throw new Error(`Channel "${channelId}" is disabled`);
    const extra = this.extraSecrets();
    const targetSecrets = extractTargetSecrets(profile.target);
    const errorSecrets = extra ? [...extra, ...targetSecrets] : targetSecrets;
    const safeText = redactLocalText(text, extra);

    const recordOk = (delivered: boolean, errDetail?: string): { readonly delivered: boolean } => {
      const peers = this.healthyPeerChannelIds(profile.id);
      if (delivered) {
        const alert = this.health.recordSuccess(profile.id, peers);
        if (alert && this.options?.onHealthAlert) void Promise.resolve(this.options.onHealthAlert(alert)).catch(() => {});
      } else {
        const reason = errDetail ? maskChannelTarget(errDetail, errorSecrets) : 'Channel endpoint rejected delivery';
        if (!opts?.skipDlq) {
          this.dlq.enqueue({
            channelId: profile.id,
            maskedTarget: maskChannelTarget(profile.target, extra),
            rawTarget: profile.target,
            text: safeText,
            errorReason: reason,
          });
        }
        const alert = this.health.recordFailure(profile.id, reason, peers);
        if (alert && this.options?.onHealthAlert) void Promise.resolve(this.options.onHealthAlert(alert)).catch(() => {});
      }
      return { delivered };
    };

    if (this.outbound) {
      try {
        const r = await this.outbound(profile, safeText);
        return recordOk(r.delivered);
      } catch (err) {
        const msg = maskChannelTarget(err instanceof Error ? err.message : String(err), errorSecrets);
        recordOk(false, msg);
        throw new Error(`Channel delivery failed: ${msg}`);
      }
    }

    const fetchImpl = this.options?.fetchImpl ?? fetch;
    const isUrl = /^https?:\/\//i.test(profile.target);

    const postPinnedPublic = async (
      rawUrl: string,
      headers: Record<string, string>,
      body: string,
      requireHttps = false,
    ): Promise<Response> => {
      const parsedUrl = requireHttps ? assertSafePublicHttpsUrl(rawUrl) : assertSafePublicHttpUrl(rawUrl);
      const dest = fetchImpl === fetch || this.options?.dnsLookupFn
        ? await resolveSafePublicDestination(parsedUrl.toString(), this.options?.dnsLookupFn, { requireHttps })
        : { url: parsedUrl, addresses: [] as readonly string[] };
      const signal = AbortSignal.timeout(15_000);
      if (fetchImpl === fetch && dest.addresses.length > 0) {
        const resp = await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, {
          method: 'POST',
          headers,
          body,
          signal,
        });
        if (resp.status >= 300 && resp.status < 400) {
          await resp.body?.cancel().catch(() => {});
          throw new Error(`Channel redirect rejected (HTTP ${resp.status})`);
        }
        return resp;
      }
      return fetchImpl(dest.url.toString(), {
        method: 'POST',
        redirect: 'error',
        headers,
        signal,
        body,
      });
    };

    try {
      if (profile.kind === 'telegram' && !isUrl) {
        const rawToken = this.lookupSecret('TELEGRAM_BOT_TOKEN');
        if (!rawToken) throw new Error('TELEGRAM_BOT_TOKEN is not configured');
        const token = assertValidTelegramToken(rawToken);
        const resp = await postPinnedPublic(
          `https://api.telegram.org/bot${token}/sendMessage`,
          { 'content-type': 'application/json' },
          JSON.stringify({ chat_id: profile.target, text: safeText }),
          true,
        );
        await resp.body?.cancel().catch(() => {});
        return recordOk(resp.ok, resp.ok ? undefined : `HTTP ${resp.status}`);
      }

      if (profile.kind === 'slack' && !isUrl) {
        const token = this.lookupSecret('SLACK_BOT_TOKEN');
        if (!token) throw new Error('SLACK_BOT_TOKEN is not configured');
        const resp = await postPinnedPublic(
          'https://slack.com/api/chat.postMessage',
          { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          JSON.stringify({ channel: profile.target, text: safeText }),
          true,
        );
        const data = (await readBoundedJsonStrict(resp, 64 * 1024, 'Slack API')) as { ok?: boolean; error?: string };
        return recordOk(resp.ok && Boolean(data.ok), data.error);
      }

      if (profile.kind === 'discord' && !isUrl) {
        const token = this.lookupSecret('DISCORD_BOT_TOKEN');
        if (!token) throw new Error('DISCORD_BOT_TOKEN is not configured');
        const safeChan = profile.target.trim();
        if (!/^\d{1,32}$/.test(safeChan)) {
          throw new Error('Invalid Discord channel ID: expected a 1-32 digit numeric snowflake');
        }
        const resp = await postPinnedPublic(
          `https://discord.com/api/v10/channels/${safeChan}/messages`,
          { 'content-type': 'application/json', authorization: `Bot ${token}` },
          JSON.stringify({ content: safeText }),
          true,
        );
        await resp.body?.cancel().catch(() => {});
        return recordOk(resp.ok, resp.ok ? undefined : `HTTP ${resp.status}`);
      }

      if (profile.kind === 'whatsapp') {
        const accessToken = this.lookupSecret('WHATSAPP_ACCESS_TOKEN');
        if (!accessToken) throw new Error('WHATSAPP_ACCESS_TOKEN is not configured');
        // Target format: `<phoneNumberId>:<recipientPhone>`
        const [phoneNumberId, to] = profile.target.split(':');
        if (!phoneNumberId || !to) throw new Error('WhatsApp target must be "<phoneNumberId>:<recipientPhone>"');
        const res = await sendWhatsAppMessage({
          phoneNumberId,
          to,
          text: safeText,
          accessToken,
          fetchImpl,
          dnsLookupFn: this.options?.dnsLookupFn,
        });
        return recordOk(res.delivered, res.delivered ? undefined : 'WhatsApp API error');
      }

      if (profile.kind === 'ntfy') {
        const accessToken = this.resolvePinnedNtfyAccessToken(profile.target);
        const res = await publishNtfy({
          topicUrl: profile.target,
          message: safeText,
          ...(accessToken ? { accessToken } : {}),
          fetchImpl,
          dnsLookupFn: this.options?.dnsLookupFn,
        });
        return recordOk(res.delivered, res.delivered ? undefined : 'ntfy publish error');
      }

      if (profile.kind === 'homeassistant') {
        let persistedHaUrl: string | undefined;
        const haTable = this.db.query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mod_homeassistant_config'",
        ).get();
        if (haTable) {
          const row = this.db.query<{ base_url: string }, []>(
            'SELECT base_url FROM mod_homeassistant_config WHERE id = 1',
          ).get();
          const trimmed = row?.base_url?.trim();
          if (trimmed) persistedHaUrl = trimmed;
        }
        const vaultHaUrl = this.lookupVaultSecret('HOME_ASSISTANT_URL')
          ?? this.lookupVaultSecret('HOMEASSISTANT_URL')
          ?? this.lookupVaultSecret('HA_URL');
        const vaultHaToken = this.lookupVaultSecret('HOME_ASSISTANT_TOKEN')
          ?? this.lookupVaultSecret('HOMEASSISTANT_TOKEN')
          ?? this.lookupVaultSecret('HA_TOKEN')
          ?? this.lookupVaultSecret('HOME_ASSISTANT_ACCESS_TOKEN')
          ?? this.lookupVaultSecret('HOMEASSISTANT_ACCESS_TOKEN')
          ?? this.lookupVaultSecret('HA_ACCESS_TOKEN');
        const envHaUrl = this.lookupEnvSecret('HOME_ASSISTANT_URL')
          ?? this.lookupEnvSecret('HOMEASSISTANT_URL')
          ?? this.lookupEnvSecret('HA_URL');
        const envHaToken = this.lookupEnvSecret('HOME_ASSISTANT_TOKEN')
          ?? this.lookupEnvSecret('HOMEASSISTANT_TOKEN')
          ?? this.lookupEnvSecret('HA_TOKEN')
          ?? this.lookupEnvSecret('HOME_ASSISTANT_ACCESS_TOKEN')
          ?? this.lookupEnvSecret('HOMEASSISTANT_ACCESS_TOKEN')
          ?? this.lookupEnvSecret('HA_ACCESS_TOKEN');

        let rawHaUrl: string | undefined;
        let haToken: string | undefined;
        if (persistedHaUrl) {
          rawHaUrl = persistedHaUrl;
          haToken = vaultHaToken ?? envHaToken;
        } else if (vaultHaToken) {
          if (!vaultHaUrl) {
            throw new Error(
              'Refused Home Assistant delivery: vault token requires a pinned URL via ha.configure or vault HOME_ASSISTANT_URL/HOMEASSISTANT_URL/HA_URL (will not send vault token to process.env URL)',
            );
          }
          rawHaUrl = vaultHaUrl;
          haToken = vaultHaToken;
        } else {
          rawHaUrl = envHaUrl;
          haToken = envHaToken;
        }
        if (!rawHaUrl || !haToken) {
          throw new Error(
            'HOME_ASSISTANT_URL/HOMEASSISTANT_URL/HA_URL (or ha.configure baseUrl) and HOME_ASSISTANT_TOKEN/HOMEASSISTANT_TOKEN/HA_TOKEN/HOME_ASSISTANT_ACCESS_TOKEN/HOMEASSISTANT_ACCESS_TOKEN/HA_ACCESS_TOKEN are required for Home Assistant channel delivery',
          );
        }
        const haDest = fetchImpl === fetch || this.options?.dnsLookupFn
          ? await resolveSafeServiceDestination(rawHaUrl, 'HOME_ASSISTANT_URL', { dnsLookupFn: this.options?.dnsLookupFn })
          : { url: new URL(assertSafeServiceBaseUrl(rawHaUrl, 'HOME_ASSISTANT_URL')), addresses: [] as readonly string[] };
        const safeHaBase = `${haDest.url.origin}${haDest.url.pathname.replace(/\/$/, '')}`;
        const target = profile.target.trim();
        const isPersistent = target === 'persistent_notification' || target === 'persistent_notification.create';
        let endpoint: string;
        if (isPersistent) {
          endpoint = `${safeHaBase}/api/services/persistent_notification/create`;
        } else {
          const serviceName = target.replace(/^notify\./, '');
          if (!/^[a-z0-9_]+$/.test(serviceName)) {
            throw new Error('Invalid Home Assistant notify service name: expected lowercase slug [a-z0-9_]+');
          }
          endpoint = `${safeHaBase}/api/services/notify/${serviceName}`;
        }
        const headers = { authorization: `Bearer ${haToken}`, 'content-type': 'application/json' };
        const body = JSON.stringify(isPersistent ? { title: profile.label, message: safeText } : { message: safeText });
        const signal = AbortSignal.timeout(15_000);
        let resp: Response;
        if (fetchImpl === fetch && haDest.addresses.length > 0) {
          resp = await pinnedHttpRequestAnyAddress(new URL(endpoint), haDest.addresses, {
            method: 'POST',
            headers,
            body,
            signal,
          });
          if (resp.status >= 300 && resp.status < 400) {
            await resp.body?.cancel().catch(() => {});
            throw new Error(`Home Assistant redirect rejected (HTTP ${resp.status})`);
          }
        } else {
          resp = await fetchImpl(endpoint, {
            method: 'POST',
            redirect: 'error',
            headers,
            signal,
            body,
          });
        }
        await resp.body?.cancel().catch(() => {});
        return recordOk(resp.ok, resp.ok ? undefined : `HTTP ${resp.status}`);
      }

      // Webhook / URL delivery with full SSRF + DNS rebinding guard (always validated synchronously even with injected fetchImpl)
      const requireHttps = requiresHttpsUrlTarget(profile.kind);
      const parsed = requireHttps
        ? assertSafePublicHttpsUrl(profile.target)
        : assertSafePublicHttpUrl(profile.target);
      const payload =
        profile.kind === 'discord'
          ? { content: safeText }
          : profile.kind === 'telegram'
            ? { chat_id: parsed.searchParams.get('chat_id') ?? undefined, text: safeText }
            : { text: safeText, content: safeText };
      const resp = await postPinnedPublic(
        parsed.toString(),
        { 'content-type': 'application/json' },
        JSON.stringify(payload),
        requireHttps,
      );
      await resp.body?.cancel().catch(() => {});
      return recordOk(resp.ok, resp.ok ? undefined : `HTTP ${resp.status}`);
    } catch (err) {
      const msg = maskChannelTarget(err instanceof Error ? err.message : String(err), errorSecrets);
      recordOk(false, msg);
      throw new Error(`Channel delivery failed: ${msg}`);
    }
  }

  /**
   * Replay a dead-lettered message. Enforces destination-changed guard: if the channel's target
   * changed since the original failure, requires explicit `toCurrent: true`.
   */
  async replayDeadLetter(dlqId: string, options?: { readonly toCurrent?: boolean | undefined }): Promise<{ readonly delivered: boolean }> {
    if (this.dlqReplayInFlight.has(dlqId)) {
      throw new Error(`Dead-letter item "${dlqId}" replay is already in flight`);
    }
    const item = this.dlq.get(dlqId);
    if (!item || item.status !== 'queued') {
      throw new Error(`Dead-letter item "${dlqId}" not found or not queued`);
    }
    const profile = this.getRawProfile(item.channelId);
    if (!profile) throw new Error(`Channel "${item.channelId}" no longer exists`);
    if (hashChannelTarget(profile.target) !== item.originalTargetHash && !options?.toCurrent) {
      throw new Error(
        `Refused DLQ replay for "${dlqId}": destination target for channel "${item.channelId}" changed since original failure. Pass toCurrent: true to confirm sending to the new destination.`,
      );
    }
    this.dlqReplayInFlight.add(dlqId);
    try {
      const res = await this.send(item.channelId, item.text, { skipDlq: true });
      if (res.delivered) this.dlq.markReplayed(dlqId);
      else this.dlq.recordReplayFailure(dlqId, 'Replay rejected by destination');
      return res;
    } catch (err) {
      this.dlq.recordReplayFailure(dlqId, err instanceof Error ? err.message : String(err));
      throw err;
    } finally {
      this.dlqReplayInFlight.delete(dlqId);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const k of this.slackStartGen.keys()) this.bumpStartGen(this.slackStartGen, k);
    for (const k of this.discordStartGen.keys()) this.bumpStartGen(this.discordStartGen, k);
    for (const k of this.ntfyStartGen.keys()) this.bumpStartGen(this.ntfyStartGen, k);
    for (const sock of this.slackSockets.values()) sock.stop();
    this.slackSockets.clear();
    for (const gw of this.discordGateways.values()) gw.stop();
    this.discordGateways.clear();
    for (const sub of this.ntfySubscribers.values()) sub.stop();
    this.ntfySubscribers.clear();
    for (const timer of this.telegramPollTimers.values()) clearInterval(timer);
    this.telegramPollTimers.clear();
  }
}

const CHANNEL_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const RESERVED_CHANNEL_IDS = new Set(['__proto__', 'constructor', 'prototype']);

function validateChannelId(raw: string): string {
  const trimmed = raw.trim();
  if (!CHANNEL_ID_RE.test(trimmed) || RESERVED_CHANNEL_IDS.has(trimmed)) {
    throw new Error(`Invalid channel identifier: "${raw}"`);
  }
  return trimmed;
}

export function createChannelsModule(
  db: Database,
  exposure?: ExposureTracker,
  outbound?: ChannelOutboundFn,
  options?: {
    readonly secretResolver?: ((key: string) => string | undefined) | undefined;
    readonly secretStore?: ChannelSecretStorePort | undefined;
    readonly getExtraSecrets?: (() => readonly string[]) | undefined;
    readonly fetchImpl?: typeof fetch | undefined;
    readonly onInboundMessage?: ((msg: ChannelInboundMessage) => Promise<void> | void) | undefined;
    readonly onPaymentReplyOffer?: ((replyText: string) => Promise<{ readonly handled: boolean }> | { readonly handled: boolean }) | undefined;
    readonly onHealthAlert?: ((alert: ChannelHealthAnnouncement) => Promise<void> | void) | undefined;
    readonly onHomeAssistantTurn?: ((ctx: { readonly conversationId: string; readonly deviceId: string; readonly area?: string | undefined; readonly text: string; readonly authority: 'owner-typed' | 'untrusted-spoken' }) => Promise<string> | string) | undefined;
    readonly isHomeAssistantDevicePaired?: ((deviceId: string) => boolean) | undefined;
    readonly getCallerPrincipal?: (() => { readonly kind: 'owner' | 'device'; readonly deviceId?: string | undefined } | undefined) | undefined;
    readonly onReady?: ((manager: ChannelManager | null) => void) | undefined;
    readonly taintLedger?: UntrustedContentLedger | undefined;
    readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
  },
): GoodVibesModule {
  let manager: ChannelManager | null = null;
  const getManager = (): ChannelManager => {
    if (!manager) manager = new ChannelManager(db, exposure, outbound, options);
    return manager;
  };
  return defineModule({
    manifest: {
      id: 'mod-channels',
      name: 'Messaging Channels',
      version: '4.0.0-alpha.1',
      kind: 'channel',
      description: 'Telegram (durable offsets + delegated review + payment replies), Slack Socket Mode, Discord Gateway WS, WhatsApp, ntfy, Home Assistant chat, DLQ, and cross-channel health watcher',
      capabilities: [
        'channels.upsertProfile', 'channels.listProfiles', 'channels.removeProfile', 'channels.receiveInbound', 'channels.pollTelegram',
        'channels.telegram.startPolling', 'channels.telegram.stopPolling',
        'channels.send', 'channels.dlq.list', 'channels.dlq.replay', 'channels.health.list',
        'channels.delegated.list', 'channels.delegated.resolve', 'channels.homeassistant.turn',
        'channels.slack.startSocket', 'channels.slack.stopSocket', 'channels.slack.verifyWebhook',
        'channels.discord.startGateway', 'channels.discord.stopGateway',
        'channels.ntfy.startSubscriber', 'channels.ntfy.stopSubscriber',
        'channels.whatsapp.verifyChallenge', 'channels.whatsapp.ingestWebhook',
      ],
    },
    setup(ctx) {
      options?.onReady?.(getManager());
      const assertOwnerSession = (method: string, sessionId?: string): void => {
        if (sessionId !== undefined && options?.isNonOwnerSession?.(sessionId)) {
          throw new Error(
            `Refused ${method}: non-owner / peer-exposed session "${sessionId}" cannot access private owner channels.`,
          );
        }
      };
      ctx.registerRpc({
        method: 'channels.upsertProfile',
        riskClass: 'admin',
        description: 'Register or update a messaging channel profile',
        inputSchema: z.object({
          id: z.string().trim().regex(CHANNEL_ID_RE, 'Invalid channel identifier').refine(
            (val) => !RESERVED_CHANNEL_IDS.has(val),
            { message: 'Reserved channel identifier' },
          ).optional(),
          kind: z.enum(['telegram', 'slack', 'discord', 'whatsapp', 'ntfy', 'homeassistant', 'webhook']),
          label: z.string().trim().min(1),
          target: z.string().trim().min(1),
          enabled: z.boolean().optional(),
        }),
        handler: async (p) => getManager().upsertProfile(p),
      });
      ctx.registerRpc({
        method: 'channels.listProfiles',
        riskClass: 'admin',
        description: 'List configured messaging channel profiles (with webhook/bot secrets masked)',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ profiles: getManager().listProfiles() }),
      });
      ctx.registerRpc({
        method: 'channels.removeProfile',
        riskClass: 'admin',
        description: 'Remove a messaging channel profile and its encrypted target secret',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ removed: getManager().removeProfile(p.id) }),
      });
      ctx.registerRpc({
        method: 'channels.receiveInbound',
        riskClass: 'admin',
        description: 'Ingest an inbound external channel message (marks session exposed)',
        inputSchema: z.object({
          channelId: z.string().min(1),
          sender: z.string().trim().min(1),
          content: z.string().min(1),
          sessionId: z.string().trim().min(1),
          externalMessageId: z.string().optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('channels.receiveInbound', p.sessionId);
          return getManager().receiveInbound(p);
        },
      });
      ctx.registerRpc({
        method: 'channels.pollTelegram',
        riskClass: 'admin',
        description: 'Poll Telegram Bot API for new inbound messages using durable SQLite offsets',
        inputSchema: z.object({
          channelId: z.string().min(1),
          sessionId: z.string().optional(),
          quarantineNonOwner: z.boolean().optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('channels.pollTelegram', p.sessionId);
          return {
            messages: await getManager().pollTelegramUpdates(p.channelId, p.sessionId, { quarantineNonOwner: p.quarantineNonOwner }),
          };
        },
      });
      ctx.registerRpc({
        method: 'channels.send',
        riskClass: 'admin',
        description: 'Send a message through an enabled channel profile (auto-DLQs & tracks health on failure)',
        inputSchema: z.object({ channelId: z.string().min(1), text: z.string().min(1) }),
        handler: async (p) => getManager().send(p.channelId, p.text),
      });
      ctx.registerRpc({
        method: 'channels.dlq.list',
        riskClass: 'admin',
        description: 'List dead-lettered failed outbound channel messages',
        inputSchema: z.object({ status: z.enum(['queued', 'replayed', 'discarded']).optional() }).optional(),
        handler: async (p) => ({ items: getManager().dlq.list(p?.status) }),
      });
      ctx.registerRpc({
        method: 'channels.dlq.replay',
        riskClass: 'admin',
        description: 'Replay a dead-lettered channel message (requires toCurrent: true if target changed)',
        inputSchema: z.object({ id: z.string().min(1), toCurrent: z.boolean().optional() }),
        handler: async (p) => getManager().replayDeadLetter(p.id, { toCurrent: p.toCurrent }),
      });
      ctx.registerRpc({
        method: 'channels.health.list',
        riskClass: 'admin',
        description: 'Inspect per-channel health status and consecutive failure counters',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ health: getManager().health.listAll() }),
      });
      ctx.registerRpc({
        method: 'channels.delegated.list',
        riskClass: 'admin',
        description: 'List quarantined third-party delegated Telegram messages awaiting owner review',
        inputSchema: z.object({
          state: z.enum(['pending', 'approved', 'denied']).optional(),
          sessionId: z.string().min(1).optional(),
        }).optional(),
        handler: async (p) => {
          assertOwnerSession('channels.delegated.list', p?.sessionId);
          return { reviews: getManager().listDelegatedReviews(p?.state, p?.sessionId) };
        },
      });
      ctx.registerRpc({
        method: 'channels.delegated.resolve',
        riskClass: 'admin',
        description: 'Approve or deny a quarantined third-party Telegram message (approved messages are dispatched to inbound)',
        inputSchema: z.object({
          id: z.string().min(1),
          decision: z.enum(['approved', 'denied']),
          sessionId: z.string().optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('channels.delegated.resolve', p.sessionId);
          return getManager().resolveDelegatedReview(p.id, p.decision, p.sessionId);
        },
      });
      ctx.registerRpc({
        method: 'channels.telegram.startPolling',
        riskClass: 'admin',
        description: 'Start a background Telegram polling loop for an enabled Telegram channel',
        inputSchema: z.object({
          channelId: z.string().min(1),
          sessionId: z.string().optional(),
          intervalMs: z.number().int().min(1000).max(300000).optional(),
          quarantineNonOwner: z.boolean().optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('channels.telegram.startPolling', p.sessionId);
          getManager().startTelegramPolling(p.channelId, p);
          return { started: true };
        },
      });
      ctx.registerRpc({
        method: 'channels.telegram.stopPolling',
        riskClass: 'admin',
        description: 'Stop a background Telegram polling loop',
        inputSchema: z.object({ channelId: z.string().min(1) }),
        handler: async (p) => ({ stopped: getManager().stopTelegramPolling(p.channelId) }),
      });
      ctx.registerRpc({
        method: 'channels.slack.verifyWebhook',
        riskClass: 'admin',
        description: 'Verify X-Slack-Signature HMAC-SHA256 webhook signature',
        inputSchema: z.object({
          timestampSec: z.string().min(1),
          rawBody: z.string(),
          signatureHeader: z.string().min(1),
        }),
        handler: async (p) => ({ valid: getManager().verifySlackRequest(p.timestampSec, p.rawBody, p.signatureHeader) }),
      });
      ctx.registerRpc({
        method: 'channels.whatsapp.verifyChallenge',
        riskClass: 'admin',
        description: 'Verify WhatsApp Cloud API GET hub.challenge subscription handshake',
        inputSchema: z.object({
          mode: z.string().optional(),
          token: z.string().optional(),
          challenge: z.string().optional(),
        }),
        handler: async (p) => {
          const challenge = getManager().verifyWhatsAppGetChallenge(p.mode, p.token, p.challenge);
          return { valid: challenge !== null, ...(challenge !== null ? { challenge } : {}) };
        },
      });
      ctx.registerRpc({
        method: 'channels.homeassistant.turn',
        riskClass: 'write',
        description: 'Handle a Home Assistant Assist/chat turn with server-enforced typed vs spoken authority separation',
        inputSchema: z.object({
          conversationId: z.string().optional(),
          messageId: z.string().optional(),
          deviceId: z.string().min(1),
          area: z.string().optional(),
          text: z.string().min(1),
          inputMode: z.enum(['typed', 'spoken']),
        }),
        handler: async (p) => {
          const devicePaired = options?.isHomeAssistantDevicePaired?.(p.deviceId) ?? false;
          let callerAuthorized = devicePaired;
          if (callerAuthorized && options?.getCallerPrincipal) {
            const caller = options.getCallerPrincipal();
            callerAuthorized = caller?.kind === 'owner'
              || (caller?.kind === 'device' && caller.deviceId === p.deviceId);
          }
          return getManager().haChat.handleTurn({
            ...p,
            inputMode: p.inputMode as HomeAssistantInputMode,
            isPairedOwner: callerAuthorized,
          });
        },
      });
      ctx.registerRpc({
        method: 'channels.slack.startSocket',
        riskClass: 'admin',
        description: 'Start Slack Socket Mode listener for a configured Slack channel',
        inputSchema: z.object({ channelId: z.string().min(1), sessionId: z.string().optional() }),
        handler: async (p) => {
          assertOwnerSession('channels.slack.startSocket', p.sessionId);
          await getManager().startSlackSocketMode(p.channelId, p.sessionId);
          return { started: true };
        },
      });
      ctx.registerRpc({
        method: 'channels.slack.stopSocket',
        riskClass: 'admin',
        description: 'Stop an active Slack Socket Mode listener for a configured Slack channel',
        inputSchema: z.object({ channelId: z.string().min(1) }),
        handler: async (p) => ({ stopped: getManager().stopSlackSocketMode(p.channelId) }),
      });
      ctx.registerRpc({
        method: 'channels.discord.startGateway',
        riskClass: 'admin',
        description: 'Start Discord Gateway v10 WebSocket listener for a configured Discord channel',
        inputSchema: z.object({ channelId: z.string().min(1), sessionId: z.string().optional() }),
        handler: async (p) => {
          assertOwnerSession('channels.discord.startGateway', p.sessionId);
          await getManager().startDiscordGateway(p.channelId, p.sessionId);
          return { started: true };
        },
      });
      ctx.registerRpc({
        method: 'channels.discord.stopGateway',
        riskClass: 'admin',
        description: 'Stop an active Discord Gateway v10 WebSocket listener for a configured Discord channel',
        inputSchema: z.object({ channelId: z.string().min(1) }),
        handler: async (p) => ({ stopped: getManager().stopDiscordGateway(p.channelId) }),
      });
      ctx.registerRpc({
        method: 'channels.ntfy.startSubscriber',
        riskClass: 'admin',
        description: 'Start ntfy NDJSON stream subscriber for a configured ntfy channel',
        inputSchema: z.object({ channelId: z.string().min(1), sessionId: z.string().optional() }),
        handler: async (p) => {
          assertOwnerSession('channels.ntfy.startSubscriber', p.sessionId);
          await getManager().startNtfySubscriber(p.channelId, p.sessionId);
          return { started: true };
        },
      });
      ctx.registerRpc({
        method: 'channels.ntfy.stopSubscriber',
        riskClass: 'admin',
        description: 'Stop an active ntfy NDJSON stream subscriber for a configured ntfy channel',
        inputSchema: z.object({ channelId: z.string().min(1) }),
        handler: async (p) => ({ stopped: getManager().stopNtfySubscriber(p.channelId) }),
      });
      ctx.registerRpc({
        method: 'channels.whatsapp.ingestWebhook',
        riskClass: 'admin',
        description: 'Verify X-Hub-Signature-256 and ingest inbound WhatsApp Cloud API webhook payload',
        inputSchema: z.object({
          channelId: z.string().min(1),
          rawBody: z.string().min(1),
          signatureHeader: z.string().min(1),
          sessionId: z.string().optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('channels.whatsapp.ingestWebhook', p.sessionId);
          return {
            messages: getManager().ingestWhatsAppWebhook(p.channelId, p.rawBody, p.signatureHeader, p.sessionId),
          };
        },
      });
      ctx.registerTool?.({
        name: 'channel_send',
        description: 'Send a message through an enabled GoodVibes messaging channel (Slack, Discord, Telegram, WhatsApp, ntfy, Webhook).',
        riskClass: 'network',
        inputSchema: z.object({ channelId: z.string().min(1), text: z.string().min(1) }),
        activityLabel: (input) => `Sending message to channel ${(input as { channelId?: string }).channelId ?? ''}`,
        execute: async (input, toolCtx) => {
          if (options?.isNonOwnerSession?.(toolCtx?.sessionId ?? '')) {
            return {
              output: 'Refused channel_send: non-owner / peer-exposed session cannot send messages on owner channels.',
              isError: true,
            };
          }
          const p = input as { channelId: string; text: string };
          const res = await getManager().send(p.channelId, p.text);
          return { output: res.delivered ? `Delivered to ${p.channelId}` : `Delivery to ${p.channelId} was not accepted`, isError: !res.delivered };
        },
      });
    },
    dispose() {
      options?.onReady?.(null);
      manager?.dispose();
      manager = null;
    },
  });
}
