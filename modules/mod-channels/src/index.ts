import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule, unrefTimer } from '@goodvibes/contracts';
import { runSchemaMigrations } from '@goodvibes/kernel';
import type { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import {
  assertSafePublicHttpUrl, assertSafePublicHttpsUrl, assertSafeServiceBaseUrl, isCloudMetadataHost, isRestrictedHost,
  pinnedHttpRequestAnyAddress, readBoundedJsonStrict, resolveSafePublicDestination, resolveSafeServiceDestination, type DnsLookupFn,
} from '@goodvibes/sandbox';
import { registerChannelsAbiHandlers } from './abi-routes.ts';
export { MOD_CHANNELS_OWNED_TABLES } from './abi-routes.ts';
import { MOD_CHANNELS_PROFILES_MIGRATIONS } from './migrations.ts';
import { DiscordGatewayClient } from './discord-gateway.ts';
import { ChannelDeadLetterStore, ChannelHealthWatcher, InboundMessageDedup, hashChannelTarget, type ChannelHealthAnnouncement } from './dlq-health.ts';
import { HomeAssistantChatRuntime, type HomeAssistantInputMode } from './homeassistant-chat.ts';
import { AccountCodeUsedError, AccountNotAddedError, accountId, holdsAccountCode, isDroppedInbound, isKnownAccount, needsKnownAccount, newAccountCode } from './own-accounts.ts';
import { SlackSocketModeClient, verifySlackWebhookSignature } from './slack-socket.ts';
import { containsSensitivePaymentMaterial, DelegatedTelegramReviewQueue, DurableChannelOffsetStore, scrubLabeledPaymentMaterial, type DelegatedReviewRecord, type DelegatedReviewState } from './telegram-delegated.ts';
import { normalizeWhatsAppPhone, NtfySubscriber, parseWhatsAppWebhookMessages, publishNtfy, sendWhatsAppMessage, verifyWhatsAppChallenge, verifyWhatsAppWebhookSignature, WHATSAPP_WEBHOOK_MAX_AGE_MS, WHATSAPP_WEBHOOK_MAX_FUTURE_SKEW_MS } from './whatsapp-ntfy.ts';

import { createExtendedConfigExposureGuard, isExtendedChannelKind, registerExtendedChannelRpcs, sendExtendedChannelMessage, validateExtendedChannelTarget, type ExtendedChannelKind, type IrcTransportFn } from './extended-adapters.ts';
export * from './discord-gateway.ts';
export * from './dlq-health.ts';
export * from './extended-adapters.ts';
export * from './homeassistant-chat.ts';
export * from './slack-socket.ts';
export * from './telegram-delegated.ts';
export * from './whatsapp-ntfy.ts';

export type ChannelKind = 'telegram' | 'slack' | 'discord' | 'whatsapp' | 'ntfy' | 'homeassistant' | 'webhook' | ExtendedChannelKind;

export interface ChannelSecretStorePort {
  get(key: string): string | undefined;
  set(key: string, value: string, scope?: 'daemon-needed' | 'surface-local'): void;
  delete(key: string): boolean;
}

export interface ChannelProfile {
  readonly id: string;
  readonly kind: ChannelKind;
  readonly label: string;
  readonly target: string;
  readonly enabled: boolean;
  readonly projectId?: string | undefined;
  readonly listenerActive?: boolean | undefined;
  readonly allowedSenderIds?: readonly string[] | undefined;
  readonly quarantineNonOwner?: boolean | undefined;
  /** Several accounts can write here, so only the ones in `allowedSenderIds` reach GoodVibes. */
  readonly accountRequired?: boolean | undefined;
  /** The one-time code that adds the account it is sent from, until it is used. */
  readonly accountCode?: string | undefined;
  readonly createdAt: number;
}

interface ProfileRow {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  readonly target: string;
  readonly enabled: number;
  readonly project_id: string | null;
  readonly allowed_sender_ids_json: string | null;
  readonly quarantine_non_owner: number | null;
  readonly account_code: string | null;
  readonly created_at: number;
}

const PROFILE_COLUMNS = 'id, kind, label, target, enabled, project_id, allowed_sender_ids_json, quarantine_non_owner, account_code, created_at';

export interface ChannelInboundMessage {
  readonly id: string;
  readonly channelId: string;
  readonly sender: string;
  readonly content: string;
  readonly sessionId?: string | undefined;
  /** Written by an account that is not added on Telegram, and let through from the review by the user. */
  readonly fromReview?: true | undefined;
  readonly receivedAt: number;
}

export type ChannelOutboundFn = (profile: ChannelProfile, text: string) => Promise<{ readonly delivered: boolean }>;

const MAX_RETAINED_CHANNEL_MESSAGES = 5_000;
const MAX_CHANNEL_SENDER_CHARS = 128;
const MAX_CHANNEL_CONTENT_CHARS = 32_768;
const TELEGRAM_TOKEN_RE = /^\d+:[A-Za-z0-9_-]+$/;
const TELEGRAM_POLL_MAX_BACKOFF_MS = 300_000;
const SLACK_ALLOWED_EVENT_TYPES = new Set(['message', 'app_mention']);
const SLACK_ALLOWED_SUBTYPES = new Set(['file_share', 'thread_broadcast']);

class TelegramPollHttpError extends Error {
  readonly status: number;
  readonly retryAfterMs?: number | undefined;
  constructor(status: number, message: string, retryAfterMs?: number) {
    super(message);
    this.name = 'TelegramPollHttpError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

function normalizeAllowedSenderIds(raw?: readonly string[] | null): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const trimmed = item.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function parseAllowedSenderIdsJson(raw: string | null | undefined): string[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    const clean = normalizeAllowedSenderIds(parsed.filter((item): item is string => typeof item === 'string'));
    return clean && clean.length > 0 ? clean : undefined;
  } catch {
    return undefined;
  }
}

/** A Slack or Discord webhook address only sends, so nobody can write there. */
function isAccountRequired(kind: string, target: string): boolean {
  return needsKnownAccount(kind, target) && !/^https?:\/\//i.test(target);
}

function parseTelegramTarget(rawTarget: string): {
  readonly chatId: string;
  readonly allowedSenderIds?: readonly string[] | undefined;
} {
  const trimmed = rawTarget.trim();
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx === -1) return { chatId: trimmed };
  const chatId = trimmed.slice(0, colonIdx).trim();
  const rawSenders = trimmed.slice(colonIdx + 1).split(',').map((s) => s.trim()).filter(Boolean);
  return {
    chatId,
    ...(rawSenders.length > 0 ? { allowedSenderIds: rawSenders } : {}),
  };
}
const EXTERNAL_URL_SECRET_REF_RE = /(?:^|[\s=,;:'"])(?:(?!(?:https?|ircs):\/\/)[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;
const UNRESOLVED_SECRET_REF_RE = /(?:^|[\s=,;:'"])(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;
const URL_SECRET_KEYS = new Set(['NTFY_SERVER_URL', 'HOME_ASSISTANT_URL', 'HOMEASSISTANT_URL', 'HA_URL', 'MATRIX_HOMESERVER_URL', 'MATTERMOST_SERVER_URL', 'TEAMS_SERVICE_URL', 'IRC_SERVER_URL', 'channels.target.origin:matrix', 'channels.target.origin:mattermost', 'channels.target.origin:teams', 'channels.target.origin:irc']);

function isUnresolvedSecretRef(value: string, isUrlKey = false): boolean {
  if (/[\r\n\0]/.test(value)) return true;
  return isUrlKey ? EXTERNAL_URL_SECRET_REF_RE.test(value) : UNRESOLVED_SECRET_REF_RE.test(value);
}

function sanitizeInboundSender(rawSender: string, extraSecrets?: readonly string[]): string {
  const scrubbed = scrubLabeledPaymentMaterial(redactLocalText(rawSender, extraSecrets));
  const singleLine = scrubbed.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  const bounded = singleLine.slice(0, MAX_CHANNEL_SENDER_CHARS).trim();
  return bounded || 'unknown-sender';
}

function assertValidTelegramToken(token: string): string {
  const clean = token.trim();
  if (!TELEGRAM_TOKEN_RE.test(clean)) {
    throw new Error('TELEGRAM_BOT_TOKEN format is invalid (expected <bot_id>:<secret>)');
  }
  return clean;
}

function maskSingleChannelUrl(rawUrl: string): string {
  const pipeIdx = rawUrl.indexOf('|');
  if (pipeIdx !== -1) {
    return `${maskSingleChannelUrl(rawUrl.slice(0, pipeIdx))}|[REDACTED]`;
  }
  if (/^https?:\/\/hooks\.slack\.com\/services\//i.test(rawUrl)) {
    return rawUrl.replace(/(https?:\/\/hooks\.slack\.com\/services\/)[^\s]+/gi, '$1[REDACTED_WEBHOOK]');
  }
  if (/^https?:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\//i.test(rawUrl)) {
    return rawUrl.replace(/(https?:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/)[^\s]+/gi, '$1[REDACTED_WEBHOOK]');
  }
  try {
    const u = new URL(rawUrl);
    const origin = u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : `${u.protocol}//${u.host}`;
    const maskedPath = u.pathname && u.pathname !== '/' ? '/[REDACTED]' : '';
    const maskedSearch = u.search ? '?[REDACTED]' : '';
    return `${origin}${maskedPath}${maskedSearch}`;
  } catch {
    return rawUrl;
  }
}

function extractTargetSecrets(target: string): string[] {
  const trimmed = target.trim();
  const secrets: string[] = [];
  if (trimmed.length >= 4) secrets.push(trimmed);
  if (/^https?:\/\//i.test(trimmed)) {
    const urlCandidate = trimmed.includes('|') ? trimmed.slice(0, trimmed.indexOf('|')).trim() : trimmed;
    try {
      const u = new URL(urlCandidate);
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
  if (/^(?:https?|wss?):\/\/\S+$/i.test(trimmed)) {
    return redactLocalText(maskSingleChannelUrl(trimmed), extraSecrets);
  }
  const maskedUrls = target.replace(/(?:https?|wss?):\/\/[^\s"'<>)\]}]+/gi, (match) => {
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

function isMaskedChannelTarget(raw: string): boolean {
  return /\[REDACTED(?:_WEBHOOK|_BOT_TOKEN)?\]/.test(raw);
}

function isSecretUrlChannelTarget(kind: ChannelKind, validatedTarget: string): boolean {
  return kind === 'ntfy' || kind === 'webhook' || kind === 'teams' || kind === 'mattermost' || /^https?:\/\//i.test(validatedTarget);
}

function requiresHttpsUrlTarget(kind: ChannelKind): boolean {
  return kind === 'slack' || kind === 'discord' || kind === 'telegram' || kind === 'teams';
}

function validateChannelTarget(kind: ChannelKind, raw: string, extraSecrets?: readonly string[]): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('Channel target cannot be empty');
  if (isExtendedChannelKind(kind)) return validateExtendedChannelTarget(kind, trimmed, extraSecrets);
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
  if (kind === 'whatsapp') {
    if (hasScheme) {
      throw new Error('WhatsApp channel target must be "<phoneNumberId>:<senderPhone|*>", not a URL.');
    }
    const parts = trimmed.split(':');
    if (parts.length !== 2) {
      throw new Error('WhatsApp channel target must be "<phoneNumberId>:<senderPhone|*>".');
    }
    const phoneId = parts[0]!.trim();
    const sender = parts[1]!.trim();
    if (!phoneId || !sender) {
      throw new Error('WhatsApp channel target must specify both non-empty phoneNumberId and sender (or "*").');
    }
    return `${phoneId}:${sender}`;
  }
  if (kind === 'homeassistant') {
    if (hasScheme) {
      throw new Error('Home Assistant channel target must be a notify service slug (e.g. "persistent_notification" or "notify.mobile_app"), not a URL.');
    }
    return trimmed;
  }
  const looksLikeUrl = kind === 'webhook' || kind === 'ntfy' || hasScheme;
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
  readonly dedup: InboundMessageDedup;
  readonly health: ChannelHealthWatcher;
  readonly haChat: HomeAssistantChatRuntime;

  private disposed = false;
  private readonly slackSockets = new Map<string, SlackSocketModeClient>();
  private readonly discordGateways = new Map<string, DiscordGatewayClient>();
  private readonly ntfySubscribers = new Map<string, NtfySubscriber>();
  private readonly slackStartGen = new Map<string, number>();
  private readonly discordStartGen = new Map<string, number>();
  private readonly ntfyStartGen = new Map<string, number>();
  private readonly telegramPollTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly telegramPollControllers = new Map<string, AbortController>();
  private readonly telegramPollGen = new Map<string, number>();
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
      readonly secretResolverAsync?: ((key: string) => Promise<string | undefined>) | undefined;
      /**
       * Vault-only async secret resolver that MUST NEVER read `process.env`.
       * Used by `lookupVaultSecretAsync()` to preserve vault-vs-env tier separation
       * (e.g., pinning vault `NTFY_ACCESS_TOKEN` / `HOME_ASSISTANT_TOKEN` strictly against
       * vault URLs so ambient `process.env` overrides cannot hijack destination origins).
       */
      readonly vaultSecretResolverAsync?: ((key: string) => Promise<string | undefined>) | undefined;
      readonly secretStore?: ChannelSecretStorePort | undefined;
      readonly getExtraSecrets?: (() => readonly string[]) | undefined;
      readonly fetchImpl?: typeof fetch | undefined;
      readonly dnsLookupFn?: DnsLookupFn | undefined;
      readonly ircTransport?: IrcTransportFn | undefined;
      readonly webSocketFactory?: ((url: string) => WebSocket) | undefined;
      readonly onInboundMessage?: ((msg: ChannelInboundMessage) => Promise<void> | void) | undefined;
      readonly onPaymentReplyOffer?: ((replyText: string) => Promise<{ readonly handled: boolean }> | { readonly handled: boolean }) | undefined;
      readonly onHealthAlert?: ((alert: ChannelHealthAnnouncement) => Promise<void> | void) | undefined;
      readonly onHomeAssistantTurn?: ((ctx: { readonly conversationId: string; readonly deviceId: string; readonly area?: string | undefined; readonly text: string; readonly authority: 'owner-typed' | 'untrusted-spoken' }) => Promise<string> | string) | undefined;
      readonly isHomeAssistantDevicePaired?: ((deviceId: string) => boolean) | undefined;
      readonly resolveHomeAssistantBaseUrl?: (() => string | undefined) | undefined;
      readonly taintLedger?: UntrustedContentLedger | undefined;
      readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
      readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
    },
  ) {
    runSchemaMigrations(this.db, 'mod-channels-profiles', MOD_CHANNELS_PROFILES_MIGRATIONS, {
      allowBaselineChecksumAdoption: true,
    });
    this.offsets = new DurableChannelOffsetStore(this.db);
    this.delegatedReviews = new DelegatedTelegramReviewQueue(this.db, this.options?.getExtraSecrets);
    this.dlq = new ChannelDeadLetterStore(this.db, this.options?.getExtraSecrets);
    this.dedup = new InboundMessageDedup(24 * 60 * 60_000, 2_000, this.db);
    this.health = new ChannelHealthWatcher(this.db, this.options?.getExtraSecrets);
    this.haChat = new HomeAssistantChatRuntime({
      getExtraSecrets: this.options?.getExtraSecrets,
      onTurn: async (turn) => {
        // When onHomeAssistantTurn bridges to a real daemon session, delegate exposure/taint
        // recording to that handler on the real session ID so synthetic ha_* conversation IDs
        // never leak permanent orphan rows that latch exposure.hasAnyExposed().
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

  private invokeCallbackSafely<T>(cb: ((arg: T) => Promise<void> | void) | undefined, arg: T): void {
    if (!cb) return;
    try {
      const res = cb(arg);
      if (res && typeof (res as Promise<void>).catch === 'function') {
        void (res as Promise<void>).catch(() => {});
      }
    } catch {
      // Isolate synchronous callback errors so delivery, DLQ, health, and dedup state are never corrupted
    }
  }

  private async resolveExternalRefOrThrow(key: string, candidate: string): Promise<string> {
    const isUrlKey = URL_SECRET_KEYS.has(key);
    if (!isUnresolvedSecretRef(candidate, isUrlKey)) return candidate;
    const asyncResolver = this.options?.secretResolverAsync ?? this.options?.vaultSecretResolverAsync;
    if (asyncResolver && !/[\r\n\0]/.test(candidate)) {
      const resolvedRef = (await asyncResolver(candidate))?.trim();
      if (resolvedRef && !isUnresolvedSecretRef(resolvedRef, isUrlKey)) {
        return resolvedRef;
      }
    }
    throw new Error(`Secret "${key}" is an external secret reference and could not be resolved asynchronously`);
  }

  private async lookupVaultSecretAsync(key: string): Promise<string | undefined> {
    if (this.options?.vaultSecretResolverAsync) {
      const resolved = (await this.options.vaultSecretResolverAsync(key))?.trim();
      if (resolved) {
        return this.resolveExternalRefOrThrow(key, resolved);
      }
    }
    const syncVal = this.lookupVaultSecret(key);
    if (!syncVal) return undefined;
    return this.resolveExternalRefOrThrow(key, syncVal);
  }

  private async lookupEnvSecretAsync(key: string): Promise<string | undefined> {
    const envVal = this.lookupEnvSecret(key);
    if (!envVal) return undefined;
    return this.resolveExternalRefOrThrow(key, envVal);
  }

  async lookupSecretAsync(key: string): Promise<string | undefined> {
    const vaultVal = await this.lookupVaultSecretAsync(key);
    if (vaultVal) return vaultVal;
    if (this.options?.secretResolverAsync) {
      const resolved = (await this.options.secretResolverAsync(key))?.trim();
      if (resolved) {
        return this.resolveExternalRefOrThrow(key, resolved);
      }
    }
    return this.lookupEnvSecretAsync(key);
  }

  private resolveSecretSyncOrAsync(key: string): string | undefined | Promise<string | undefined> {
    if (!this.options?.vaultSecretResolverAsync && !this.options?.secretResolverAsync) {
      const syncVal = this.lookupSecret(key);
      if (syncVal && isUnresolvedSecretRef(syncVal, URL_SECRET_KEYS.has(key))) {
        throw new Error(`Secret "${key}" is an external secret reference and could not be resolved asynchronously`);
      }
      return syncVal;
    }
    return this.lookupSecretAsync(key);
  }

  private async lookupFirstVaultSecretAsync(keys: readonly string[]): Promise<string | undefined> {
    for (const key of keys) {
      const val = await this.lookupVaultSecretAsync(key);
      if (val) return val;
    }
    return undefined;
  }

  private async lookupFirstEnvSecretAsync(keys: readonly string[]): Promise<string | undefined> {
    for (const key of keys) {
      const val = await this.lookupEnvSecretAsync(key);
      if (val) return val;
    }
    return undefined;
  }

  private hasSessionsTable(): boolean {
    try {
      const row = this.db.query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions' LIMIT 1",
      ).get();
      return row !== null;
    } catch {
      return false;
    }
  }

  hasSessionVerifier(): boolean {
    return this.options?.isKnownSession !== undefined || this.hasSessionsTable();
  }

  isVerifiedSession(sessionId: string): boolean {
    if (this.options?.isKnownSession) {
      return Boolean(this.options.isKnownSession(sessionId));
    }
    if (this.hasSessionsTable()) {
      try {
        const row = this.db.query<{ status: string }, [string]>(
          'SELECT status FROM sessions WHERE id = ?',
        ).get(sessionId);
        return row !== null && row.status !== 'closed';
      } catch {
        return false;
      }
    }
    return true;
  }

  private isOutboundCapableProfile(profile: Pick<ChannelProfile, 'kind' | 'target'>): boolean {
    if (profile.kind === 'whatsapp') {
      const parts = profile.target.split(':');
      const phoneId = parts[0]?.trim() ?? '';
      const recipient = parts[1]?.trim() ?? '';
      if (!phoneId || !recipient || recipient === '*' || !/^\d{5,20}$/.test(normalizeWhatsAppPhone(recipient))) {
        return false;
      }
    }
    return true;
  }

  private healthyPeerChannelIds(excludeId: string): string[] {
    return this.listProfiles()
      .filter((p) => p.enabled && p.id !== excludeId)
      .filter((p) => {
        const raw = this.getRawProfile(p.id);
        return raw ? this.isOutboundCapableProfile(raw) : false;
      })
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
    readonly target?: string | undefined;
    readonly enabled?: boolean | undefined;
    readonly projectId?: string | null | undefined;
    readonly allowedSenderIds?: readonly string[] | null | undefined;
    readonly quarantineNonOwner?: boolean | undefined;
  }): ChannelProfile {
    const extra = this.extraSecrets();
    const id = input.id !== undefined ? validateChannelId(input.id) : `ch_${randomUUID().slice(0, 10)}`;
    const label = redactLocalText(input.label.trim(), extra);
    if (!label) throw new Error('Channel label cannot be empty');
    const enabled = input.enabled ?? true;
    let existing: ChannelProfile | undefined;
    let existingTargetUnreadable = false;
    try {
      existing = this.getRawProfile(id);
    } catch {
      existingTargetUnreadable = true;
    }

    const rawInputTarget = input.target?.trim();
    const preserveExistingTarget =
      rawInputTarget === undefined
      || rawInputTarget.length === 0
      || isMaskedChannelTarget(rawInputTarget);

    let validatedTarget: string;
    if (preserveExistingTarget) {
      if (!existing || existingTargetUnreadable) {
        throw new Error(
          rawInputTarget && isMaskedChannelTarget(rawInputTarget)
            ? 'Refused masked [REDACTED] channel target; provide the full channel target URL or identifier.'
            : 'Channel target cannot be empty',
        );
      }
      validatedTarget = existing.kind === input.kind
        ? existing.target
        : validateChannelTarget(input.kind, existing.target, extra);
    } else {
      validatedTarget = validateChannelTarget(input.kind, rawInputTarget, extra);
    }

    const maskedTarget = maskChannelTarget(validatedTarget, extra);
    const nextProjectId: string | null =
      input.projectId === undefined
        ? (existing?.projectId ?? null)
        : (input.projectId === null || input.projectId.trim().length === 0
            ? null
            : redactLocalText(input.projectId.trim(), extra).slice(0, 128));
    const nextAllowedSenderIds =
      input.allowedSenderIds === undefined
        ? (existing?.allowedSenderIds ? [...existing.allowedSenderIds] : undefined)
        : (input.allowedSenderIds === null
            ? undefined
            : normalizeAllowedSenderIds(input.allowedSenderIds));
    const normalizedAllowed = nextAllowedSenderIds && nextAllowedSenderIds.length > 0 ? nextAllowedSenderIds : undefined;
    const nextAllowedSenderIdsJson = normalizedAllowed ? JSON.stringify(normalizedAllowed) : null;
    const nextQuarantineNonOwner =
      input.quarantineNonOwner === undefined
        ? (existing?.quarantineNonOwner === true)
        : input.quarantineNonOwner;
    const pointsElsewhere =
      existing !== undefined && (existing.kind !== input.kind || existing.target !== validatedTarget);
    // A channel that is set up without an account gets its one-time code right away. An account
    // entered by its ID needs none, and a code never outlives the chat it was made for.
    const accountRequired = isAccountRequired(input.kind, validatedTarget);
    let nextAccountCode: string | undefined;
    if (accountRequired && existing && !pointsElsewhere) {
      nextAccountCode = normalizedAllowed && input.allowedSenderIds ? undefined : existing.accountCode;
    } else if (accountRequired && !normalizedAllowed) {
      nextAccountCode = newAccountCode();
    }

    if (!enabled || existingTargetUnreadable || pointsElsewhere) {
      this.stopSlackSocketMode(id, { persistStopped: false });
      this.stopDiscordGateway(id, { persistStopped: false });
      this.stopNtfySubscriber(id, { persistStopped: false });
      this.stopTelegramPolling(id, { persistStopped: false });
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
    const row = this.db.query<
      { created_at: number },
      [string, string, string, string, number, string | null, string | null, number, string | null, number]
    >(`
      INSERT INTO mod_channel_profiles (id, kind, label, target, enabled, project_id, allowed_sender_ids_json, quarantine_non_owner, account_code, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        kind = excluded.kind,
        label = excluded.label,
        target = excluded.target,
        enabled = excluded.enabled,
        project_id = excluded.project_id,
        allowed_sender_ids_json = excluded.allowed_sender_ids_json,
        quarantine_non_owner = excluded.quarantine_non_owner,
        account_code = excluded.account_code
      RETURNING created_at
    `).get(
      id,
      input.kind,
      label,
      persistedTarget,
      enabled ? 1 : 0,
      nextProjectId,
      nextAllowedSenderIdsJson,
      nextQuarantineNonOwner ? 1 : 0,
      nextAccountCode ?? null,
      now,
    )!;
    return {
      id,
      kind: input.kind,
      label,
      target: maskedTarget,
      enabled,
      ...(nextProjectId ? { projectId: nextProjectId } : {}),
      listenerActive: this.isListenerActive(id),
      ...(normalizedAllowed ? { allowedSenderIds: normalizedAllowed } : {}),
      quarantineNonOwner: nextQuarantineNonOwner,
      ...(accountRequired ? { accountRequired } : {}),
      ...(nextAccountCode ? { accountCode: nextAccountCode } : {}),
      createdAt: row.created_at,
    };
  }

  removeProfile(id: string): boolean {
    this.stopSlackSocketMode(id, { persistStopped: false });
    this.stopDiscordGateway(id, { persistStopped: false });
    this.stopNtfySubscriber(id, { persistStopped: false });
    this.stopTelegramPolling(id, { persistStopped: false });
    const secretStore = this.options?.secretStore;
    const deletedSecret = secretStore ? secretStore.delete(`channels.target.${id}`) : false;
    const deletedRow = this.db.query('DELETE FROM mod_channel_profiles WHERE id = ?').run(id).changes > 0;
    this.dlq.deleteByChannel(id);
    this.dedup.deleteByChannel(id);
    this.delegatedReviews.deleteByChannel(id);
    this.offsets.deleteOffset(id);
    this.health.deleteByChannel(id);
    this.db.query('DELETE FROM mod_channel_messages WHERE channel_id = ?').run(id);
    return deletedRow || deletedSecret;
  }

  private readProfileRow(id: string): ProfileRow | null {
    return this.db.query<ProfileRow, [string]>(`SELECT ${PROFILE_COLUMNS} FROM mod_channel_profiles WHERE id = ?`).get(id);
  }

  private toProfile(r: ProfileRow, target: string): ChannelProfile {
    const allowedSenderIds = parseAllowedSenderIdsJson(r.allowed_sender_ids_json);
    const accountRequired = isAccountRequired(r.kind, r.target);
    return {
      id: r.id,
      kind: r.kind as ChannelKind,
      label: r.label,
      target,
      enabled: r.enabled === 1,
      ...(r.project_id ? { projectId: r.project_id } : {}),
      listenerActive: this.isListenerActive(r.id),
      ...(allowedSenderIds ? { allowedSenderIds } : {}),
      quarantineNonOwner: r.quarantine_non_owner === 1,
      ...(accountRequired ? { accountRequired } : {}),
      ...(accountRequired && r.account_code ? { accountCode: r.account_code } : {}),
      createdAt: r.created_at,
    };
  }

  private getRawProfile(id: string): ChannelProfile | undefined {
    const r = this.readProfileRow(id);
    if (!r) return undefined;
    const secretStore = this.options?.secretStore;
    const secretTarget = secretStore?.get(`channels.target.${r.id}`);
    if (secretTarget === undefined && /\[REDACTED(?:_WEBHOOK)?\]/.test(r.target)) {
      throw new Error(`Encrypted target secret missing for channel "${r.id}"; re-register the channel profile.`);
    }
    return this.toProfile(r, secretTarget ?? r.target);
  }

  isListenerActive(channelId: string): boolean {
    return (
      this.telegramPollTimers.has(channelId)
      || this.telegramPollInFlight.has(channelId)
      || this.slackSockets.has(channelId)
      || this.discordGateways.has(channelId)
      || this.ntfySubscribers.has(channelId)
    );
  }

  getProfile(id: string): ChannelProfile | undefined {
    const r = this.readProfileRow(id);
    return r ? this.toProfile(r, maskChannelTarget(r.target, this.extraSecrets())) : undefined;
  }

  listProfiles(): ChannelProfile[] {
    const extra = this.extraSecrets();
    return this.db
      .query<ProfileRow, []>(`SELECT ${PROFILE_COLUMNS} FROM mod_channel_profiles ORDER BY created_at DESC`)
      .all()
      .map((r) => this.toProfile(r, maskChannelTarget(r.target, extra)));
  }

  /** Make a new one-time code for the user's own account on this channel. It replaces an earlier one. */
  createAccountCode(channelId: string): { readonly channelId: string; readonly code: string } {
    const r = this.readProfileRow(channelId);
    if (!r) throw new Error(`Unknown channel profile: ${channelId}`);
    if (!isAccountRequired(r.kind, r.target)) {
      throw new Error(`Channel "${r.label}" needs no code: codes are for Slack and Discord channels, and for WhatsApp channels that accept any number.`);
    }
    const code = newAccountCode();
    this.db.query('UPDATE mod_channel_profiles SET account_code = ? WHERE id = ?').run(code, channelId);
    return { channelId, code };
  }

  private setListenerEnabledFlag(channelId: string, enabled: boolean): void {
    try {
      this.db.query('UPDATE mod_channel_profiles SET listener_enabled = ? WHERE id = ?').run(enabled ? 1 : 0, channelId);
    } catch {
      // Ignore if profile was deleted or db is closing
    }
  }

  private persistListenerSettings(
    channelId: string,
    opts?: {
      readonly allowedSenderIds?: readonly string[] | null | undefined;
      readonly quarantineNonOwner?: boolean | undefined;
    },
  ): void {
    if (!opts) return;
    try {
      if (opts.allowedSenderIds !== undefined) {
        const normalized = opts.allowedSenderIds === null ? undefined : normalizeAllowedSenderIds(opts.allowedSenderIds);
        const json = normalized && normalized.length > 0 ? JSON.stringify(normalized) : null;
        // An account entered by its ID needs no code any more.
        this.db.query(
          'UPDATE mod_channel_profiles SET allowed_sender_ids_json = ?1, account_code = CASE WHEN ?1 IS NULL THEN account_code END WHERE id = ?2',
        ).run(json, channelId);
      }
      if (opts.quarantineNonOwner !== undefined) {
        this.db.query('UPDATE mod_channel_profiles SET quarantine_non_owner = ? WHERE id = ?').run(
          opts.quarantineNonOwner ? 1 : 0,
          channelId,
        );
      }
    } catch {
      // Ignore if profile was deleted or db is closing
    }
  }

  /**
   * Restore enabled polling/socket/stream listeners cleanly at module startup without blocking boot.
   * Profiles explicitly stopped by the operator (`listener_enabled = 0`) remain stopped across restarts.
   */
  async restoreEnabledListeners(): Promise<{ readonly started: readonly string[]; readonly skipped: readonly string[] }> {
    const started: string[] = [];
    const skipped: string[] = [];
    if (this.disposed) return { started, skipped };
    const rows = this.db.query<
      { id: string; kind: string; listener_enabled: number | null },
      []
    >('SELECT id, kind, listener_enabled FROM mod_channel_profiles WHERE enabled = 1 ORDER BY created_at ASC').all();

    for (const row of rows) {
      if (this.disposed) break;
      if (row.listener_enabled === 0) {
        skipped.push(row.id);
        continue;
      }
      if (this.isListenerActive(row.id)) {
        started.push(row.id);
        continue;
      }
      let raw: ChannelProfile | undefined;
      try {
        raw = this.getRawProfile(row.id);
      } catch {
        skipped.push(row.id);
        continue;
      }
      if (!raw || !raw.enabled) {
        skipped.push(row.id);
        continue;
      }
      const isUrl = /^https?:\/\//i.test(raw.target);
      try {
        if (raw.kind === 'telegram' && !isUrl) {
          const tok = await this.lookupSecretAsync('TELEGRAM_BOT_TOKEN').catch(() => undefined);
          if (this.disposed) break;
          if (tok && TELEGRAM_TOKEN_RE.test(tok.trim())) {
            this.startTelegramPolling(raw.id);
            started.push(raw.id);
          } else {
            skipped.push(raw.id);
          }
        } else if (raw.kind === 'slack' && !isUrl) {
          const tok = await this.lookupSecretAsync('SLACK_APP_TOKEN').catch(() => undefined);
          if (this.disposed) break;
          if (tok) {
            await this.startSlackSocketMode(raw.id);
            started.push(raw.id);
          } else {
            skipped.push(raw.id);
          }
        } else if (raw.kind === 'discord' && !isUrl && /^\d{1,32}$/.test(raw.target.trim())) {
          const tok = await this.lookupSecretAsync('DISCORD_BOT_TOKEN').catch(() => undefined);
          if (this.disposed) break;
          if (tok) {
            await this.startDiscordGateway(raw.id);
            started.push(raw.id);
          } else {
            skipped.push(raw.id);
          }
        } else if (raw.kind === 'ntfy' && isUrl && row.listener_enabled === 1) {
          await this.startNtfySubscriber(raw.id);
          started.push(raw.id);
        } else {
          skipped.push(raw.id);
        }
      } catch {
        skipped.push(raw.id);
      }
    }
    return { started, skipped };
  }

  /** Add the account that sent the channel's one-time code. The code is spent in the same step. */
  private addAccountByCode(profile: ChannelProfile, code: string, sender: string): boolean {
    const id = accountId(profile.kind, sender);
    if (!id) return false;
    const known = profile.allowedSenderIds ?? [];
    const next = isKnownAccount(profile, sender) ? known : [...known, id];
    return this.db.query(
      'UPDATE mod_channel_profiles SET allowed_sender_ids_json = ?, account_code = NULL WHERE id = ? AND account_code = ?',
    ).run(JSON.stringify(next), profile.id, code).changes > 0;
  }

  /**
   * Receive an inbound message from an external channel. Every way a message arrives ends here.
   * Security invariant: refuses disabled channels, refuses accounts that are not added where several
   * accounts can write (against the list as saved now), prunes message log to bounded retention, and
   * deduplicates by optional `externalMessageId`. A message with the channel's one-time code adds the
   * account it came from and goes no further.
   */
  receiveInbound(input: {
    readonly channelId: string;
    readonly sender: string;
    readonly content: string;
    readonly sessionId?: string | undefined;
    readonly externalMessageId?: string | undefined;
    readonly fromReview?: true | undefined;
  }): ChannelInboundMessage {
    const profile = this.getRawProfile(input.channelId);
    if (!profile) throw new Error(`Unknown channel profile: ${input.channelId}`);
    if (!profile.enabled) throw new Error(`Channel "${input.channelId}" is disabled`);

    const checksAccount = needsKnownAccount(profile.kind, profile.target);
    const code = checksAccount && profile.accountCode && holdsAccountCode(input.content, profile.accountCode)
      ? profile.accountCode
      : undefined;
    // Before the duplicate claim, so nothing is kept of a message that is refused.
    if (checksAccount && !code && !isKnownAccount(profile, input.sender)) {
      throw new AccountNotAddedError(profile.label);
    }

    const normalizedSessionId = input.sessionId?.trim() || undefined;
    const dedupKey = input.externalMessageId ? `${profile.id}:${input.externalMessageId}` : undefined;
    // Slack delivers one message as two events: the claim also keeps the second one with the code away.
    if (dedupKey && !this.dedup.claim(dedupKey)) {
      throw new Error(`Duplicate inbound channel message "${input.externalMessageId}" ignored`);
    }
    if (code) {
      if (this.addAccountByCode(profile, code, input.sender)) throw new AccountCodeUsedError();
      throw new AccountNotAddedError(profile.label);
    }

    try {
      const extra = this.extraSecrets();
      const id = `chm_${randomUUID().slice(0, 10)}`;
      const sender = sanitizeInboundSender(input.sender, extra);
      const content = scrubLabeledPaymentMaterial(redactLocalText(input.content, extra)).slice(0, MAX_CHANNEL_CONTENT_CHARS);
      const receivedAt = Date.now();
      this.db.query(
        'INSERT INTO mod_channel_messages (id, channel_id, sender, content, session_id, received_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(id, profile.id, sender, content, normalizedSessionId ?? null, receivedAt);
      this.db.query(
        'DELETE FROM mod_channel_messages WHERE id NOT IN (SELECT id FROM mod_channel_messages ORDER BY received_at DESC LIMIT ?)',
      ).run(MAX_RETAINED_CHANNEL_MESSAGES);
      // The user's own words mark nothing; only a message from the review is text from outside.
      if (input.fromReview && normalizedSessionId && this.isVerifiedSession(normalizedSessionId)) {
        this.exposure?.record(normalizedSessionId, `channel:${profile.kind}`, `${profile.id}:${sender}`);
        this.options?.taintLedger?.recordRead(normalizedSessionId, `channel:${profile.kind}`, `${profile.id}:${sender}`, `${sender}\n${content}`);
      }
      const record: ChannelInboundMessage = {
        id,
        channelId: profile.id,
        sender,
        content,
        ...(normalizedSessionId !== undefined ? { sessionId: normalizedSessionId } : {}),
        ...(input.fromReview ? { fromReview: true as const } : {}),
        receivedAt,
      };
      this.invokeCallbackSafely(this.options?.onInboundMessage, record);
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
    options?: {
      readonly quarantineNonOwner?: boolean | undefined;
      readonly allowedSenderIds?: readonly string[] | undefined;
    },
  ): Promise<ChannelInboundMessage[]> {
    if (this.disposed) return [];
    const profile = this.getRawProfile(channelId);
    if (!profile || profile.kind !== 'telegram') throw new Error(`Unknown telegram channel profile: ${channelId}`);
    if (!profile.enabled) throw new Error(`Channel "${channelId}" is disabled`);
    const gen = this.telegramPollGen.get(channelId) ?? 0;
    const rawToken = await this.lookupSecretAsync('TELEGRAM_BOT_TOKEN');
    if (this.disposed || (this.telegramPollGen.get(channelId) ?? 0) !== gen) return [];
    if (!rawToken) throw new Error('TELEGRAM_BOT_TOKEN is not configured');
    const token = assertValidTelegramToken(rawToken);
    const pollErrorSecrets = [...(this.extraSecrets() ?? []), rawToken, token];
    if (this.telegramPollInFlight.has(channelId)) return [];
    this.telegramPollInFlight.add(channelId);
    const pollAc = new AbortController();
    this.telegramPollControllers.set(channelId, pollAc);
    try {
    const fetchImpl = this.options?.fetchImpl ?? fetch;
    const currentOffset = this.offsets.getOffset(channelId);
    const url = `https://api.telegram.org/bot${token}/getUpdates?offset=${currentOffset}&limit=25`;
    let resp: Response;
    try {
      const signal = AbortSignal.any([pollAc.signal, AbortSignal.timeout(15_000)]);
      if (fetchImpl === fetch) {
        const dest = await resolveSafePublicDestination(url, this.options?.dnsLookupFn, { requireHttps: true });
        if (this.disposed || (this.telegramPollGen.get(channelId) ?? 0) !== gen) return [];
        resp = await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, { method: 'GET', signal });
        if (resp.status >= 300 && resp.status < 400) {
          await resp.body?.cancel().catch(() => {});
          throw new Error(`Telegram getUpdates redirect rejected (HTTP ${resp.status})`);
        }
      } else {
        resp = await fetchImpl(url, { redirect: 'error', signal });
      }
    } catch (err) {
      if (this.disposed || pollAc.signal.aborted || (this.telegramPollGen.get(channelId) ?? 0) !== gen) {
        return [];
      }
      throw new Error(`Telegram getUpdates failed: ${maskChannelTarget(err instanceof Error ? err.message : String(err), pollErrorSecrets)}`);
    }
    if (this.disposed || (this.telegramPollGen.get(channelId) ?? 0) !== gen) {
      await resp.body?.cancel().catch(() => {});
      return [];
    }
    if (!resp.ok) {
      let retryAfterMs: number | undefined;
      const retryHeader = resp.headers?.get?.('retry-after')?.trim();
      if (retryHeader && /^\d+$/.test(retryHeader)) {
        retryAfterMs = Number.parseInt(retryHeader, 10) * 1000;
      }
      if (resp.status === 429 && retryAfterMs === undefined) {
        try {
          const errBody = await readBoundedJsonStrict(resp, 16 * 1024, 'Telegram error') as {
            parameters?: { retry_after?: unknown } | null;
          };
          const sec = errBody?.parameters?.retry_after;
          if (typeof sec === 'number' && Number.isFinite(sec) && sec > 0) {
            retryAfterMs = Math.round(sec * 1000);
          }
        } catch {
          await resp.body?.cancel().catch(() => {});
        }
      } else {
        await resp.body?.cancel().catch(() => {});
      }
      throw new TelegramPollHttpError(resp.status, `Telegram getUpdates failed: HTTP ${resp.status}`, retryAfterMs);
    }
    let rawBody: unknown;
    try {
      rawBody = await readBoundedJsonStrict(resp, 512 * 1024, 'Telegram updates');
    } catch (err) {
      throw new Error(`Telegram getUpdates parse failed: ${maskChannelTarget(err instanceof Error ? err.message : String(err), pollErrorSecrets)}`);
    }
    const body = (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody))
      ? (rawBody as {
          ok?: boolean;
          result?: unknown;
        })
      : {};
    if (this.disposed || (this.telegramPollGen.get(channelId) ?? 0) !== gen) return [];
    const ingested: ChannelInboundMessage[] = [];
    const updates = Array.isArray(body.result) ? body.result : [];
    const parsedTarget = profile.target && !profile.target.startsWith('http')
      ? parseTelegramTarget(profile.target)
      : undefined;
    const effectiveAllowedSenderIds =
      options?.allowedSenderIds !== undefined
        ? normalizeAllowedSenderIds(options.allowedSenderIds)
        : profile.allowedSenderIds;
    const effectiveQuarantineNonOwner =
      options?.quarantineNonOwner !== undefined
        ? options.quarantineNonOwner
        : profile.quarantineNonOwner === true;
    const explicitAllowedSenders = new Set<string>([
      ...(parsedTarget?.allowedSenderIds ?? []),
      ...(effectiveAllowedSenderIds ?? []),
    ]);
    for (const updRaw of updates) {
      if (this.disposed || (this.telegramPollGen.get(channelId) ?? 0) !== gen) break;
      if (!updRaw || typeof updRaw !== 'object' || Array.isArray(updRaw)) continue;
      const upd = updRaw as {
        update_id?: number;
        message?: {
          chat?: { id?: number | string; type?: string } | null;
          from?: { id?: number | string; is_bot?: boolean; username?: string; first_name?: string } | null;
          text?: string;
        } | null;
      };
      const msg = (upd.message && typeof upd.message === 'object' && !Array.isArray(upd.message)) ? upd.message : undefined;
      const rawFrom = (msg?.from && typeof msg.from === 'object' && !Array.isArray(msg.from)) ? msg.from : undefined;
      const fromId = typeof rawFrom?.id === 'number' && Number.isSafeInteger(rawFrom.id)
        ? String(rawFrom.id)
        : (typeof rawFrom?.id === 'string' && /^-?\d+$/.test(rawFrom.id.trim()) ? rawFrom.id.trim() : '');
      // Require an explicit non-bot sender with a valid immutable from.id (reject missing msg.from / msg.from.id).
      if (msg?.text && rawFrom && rawFrom.is_bot !== true && fromId) {
        const chatId = String(msg.chat?.id ?? '');
        const sender = `tg:${fromId}`;
        // Configured target chat MUST explicitly match a non-HTTP target (never an HTTP URL or wildcard)
        const isConfiguredTargetChat = Boolean(parsedTarget?.chatId && chatId === parsedTarget.chatId);
        const isGroupChat = msg.chat?.type === 'group' || msg.chat?.type === 'supergroup' || chatId.startsWith('-');
        // Enforce sender allowlist when configured, AND require an explicit sender allowlist for group/supergroup chats.
        const isSenderAllowed = explicitAllowedSenders.size > 0
          ? explicitAllowedSenders.has(fromId)
          : !isGroupChat;
        // Payment approvals require a verified 1:1 private owner DM (fail-closed: explicit private chat + sender matches chat)
        const isPrivateOwnerDm = isConfiguredTargetChat
          && !isGroupChat
          && /^[1-9]\d*$/.test(chatId)
          && msg.chat?.type === 'private'
          && fromId === chatId;

        // NEVER accept, persist, or forward standalone/labeled CVV security codes or raw 12-19 digit PAN sequences over Telegram
        let containsSensitivePaymentCode = containsSensitivePaymentMaterial(msg.text);

        if (!isConfiguredTargetChat || !isSenderAllowed) {
          if (effectiveQuarantineNonOwner && !containsSensitivePaymentCode) {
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
          if (this.disposed || (this.telegramPollGen.get(channelId) ?? 0) !== gen) break;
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
              if (!isDroppedInbound(err)) throw err;
            }
          }
        }
      }
      // Advance durable offset ONLY AFTER processing completes cleanly
      if (!this.disposed && (this.telegramPollGen.get(channelId) ?? 0) === gen && typeof upd.update_id === 'number' && upd.update_id >= currentOffset) {
        this.offsets.saveOffset(channelId, upd.update_id + 1);
      }
    }
    return ingested;
    } finally {
      if (this.telegramPollControllers.get(channelId) === pollAc) {
        this.telegramPollControllers.delete(channelId);
      }
      this.telegramPollInFlight.delete(channelId);
    }
  }

  /** Verify an inbound Slack Events webhook using `SLACK_SIGNING_SECRET` (or `slack.signingSecret`). */
  verifySlackRequest(
    timestampSec: string,
    rawBody: string,
    signatureHeader: string,
    options?: { readonly resolvedSigningSecret?: string | undefined },
  ): boolean {
    const secret =
      options?.resolvedSigningSecret?.trim()
      || this.lookupSecret('SLACK_SIGNING_SECRET')
      || this.lookupSecret('slack.signingSecret');
    if (!secret || isUnresolvedSecretRef(secret)) return false;
    return verifySlackWebhookSignature({ signingSecret: secret, timestampSec, rawBody, signatureHeader });
  }

  /** Async Slack Events webhook verification supporting external secret refs (`op://...`). */
  async verifySlackRequestAsync(
    timestampSec: string,
    rawBody: string,
    signatureHeader: string,
    options?: { readonly resolvedSigningSecret?: string | undefined },
  ): Promise<boolean> {
    let secret = options?.resolvedSigningSecret?.trim();
    if (secret) {
      if (isUnresolvedSecretRef(secret)) return false;
    } else {
      for (const key of ['SLACK_SIGNING_SECRET', 'slack.signingSecret'] as const) {
        try {
          const candidate = await this.lookupSecretAsync(key);
          if (candidate && !isUnresolvedSecretRef(candidate)) {
            secret = candidate;
            break;
          }
        } catch {
          // Try secondary fallback key before failing closed
        }
      }
    }
    if (!secret || isUnresolvedSecretRef(secret)) return false;
    return verifySlackWebhookSignature({ signingSecret: secret, timestampSec, rawBody, signatureHeader });
  }

  /** Verify an inbound WhatsApp Cloud API GET challenge using `WHATSAPP_VERIFY_TOKEN` (or `whatsapp.verifyToken`). */
  verifyWhatsAppGetChallenge(
    mode?: string,
    token?: string,
    challenge?: string,
    options?: { readonly resolvedVerifyToken?: string | undefined },
  ): string | null {
    const expected =
      options?.resolvedVerifyToken?.trim()
      || this.lookupSecret('WHATSAPP_VERIFY_TOKEN')
      || this.lookupSecret('whatsapp.verifyToken');
    if (!expected || isUnresolvedSecretRef(expected)) return null;
    return verifyWhatsAppChallenge({ mode, token, challenge, expectedVerifyToken: expected });
  }

  /** Async WhatsApp Cloud API GET challenge verification supporting external secret refs (`op://...`). */
  async verifyWhatsAppGetChallengeAsync(
    mode?: string,
    token?: string,
    challenge?: string,
    options?: { readonly resolvedVerifyToken?: string | undefined },
  ): Promise<string | null> {
    let expected = options?.resolvedVerifyToken?.trim();
    if (expected) {
      if (isUnresolvedSecretRef(expected)) return null;
    } else {
      for (const key of ['WHATSAPP_VERIFY_TOKEN', 'whatsapp.verifyToken'] as const) {
        try {
          const candidate = await this.lookupSecretAsync(key);
          if (candidate && !isUnresolvedSecretRef(candidate)) {
            expected = candidate;
            break;
          }
        } catch {
          // Try secondary fallback key before failing closed
        }
      }
    }
    if (!expected || isUnresolvedSecretRef(expected)) return null;
    return verifyWhatsAppChallenge({ mode, token, challenge, expectedVerifyToken: expected });
  }

  /** List quarantined delegated Telegram reviews, recording exposure and taint when read by a verified session. */
  listDelegatedReviews(state?: DelegatedReviewState, sessionId?: string): DelegatedReviewRecord[] {
    const cleanSessionId = sessionId?.trim() || this.options?.resolveCallerSessionId?.()?.trim() || undefined;
    const reviews = this.delegatedReviews.list(state);
    if (reviews.length > 0 && cleanSessionId && this.isVerifiedSession(cleanSessionId)) {
      for (const r of reviews) {
        const source = `${r.channelId}:${r.sender}`;
        this.exposure?.record(cleanSessionId, 'channel:telegram-delegated', source);
        this.options?.taintLedger?.recordRead(cleanSessionId, 'channel:telegram-delegated', source, `${r.sender}\n${r.content}`);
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
    const cleanSessionId = sessionId?.trim() || undefined;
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
        ...(cleanSessionId ? { sessionId: cleanSessionId } : {}),
        externalMessageId: `delegated_${review.id}`,
        fromReview: true,
      });
      return { review, dispatched };
    }
    return { review };
  }

  /** Start a background Telegram polling loop for an enabled Telegram channel profile. */
  startTelegramPolling(
    channelId: string,
    opts?: {
      readonly sessionId?: string | undefined;
      readonly intervalMs?: number | undefined;
      readonly quarantineNonOwner?: boolean | undefined;
      readonly allowedSenderIds?: readonly string[] | undefined;
    },
  ): void {
    if (this.disposed) return;
    const profile = this.getRawProfile(channelId);
    if (!profile || profile.kind !== 'telegram') throw new Error(`Unknown telegram channel profile: ${channelId}`);
    if (!profile.enabled) throw new Error(`Channel "${channelId}" is disabled`);
    this.stopTelegramPolling(channelId, { persistStopped: false });
    this.persistListenerSettings(channelId, {
      allowedSenderIds: opts?.allowedSenderIds,
      quarantineNonOwner: opts?.quarantineNonOwner,
    });
    this.setListenerEnabledFlag(channelId, true);
    const gen = this.bumpStartGen(this.telegramPollGen, channelId);
    const rawInterval = opts?.intervalMs ?? 5_000;
    const baseIntervalMs = Number.isFinite(rawInterval)
      ? Math.max(1_000, Math.min(Math.floor(rawInterval), TELEGRAM_POLL_MAX_BACKOFF_MS))
      : 5_000;
    let consecutiveFailures = 0;

    const scheduleNext = (delayMs: number): void => {
      if (this.disposed || (this.telegramPollGen.get(channelId) ?? 0) !== gen) return;
      const clampedDelay = Math.max(1_000, Math.min(Math.floor(delayMs), TELEGRAM_POLL_MAX_BACKOFF_MS));
      const timer = setTimeout(() => {
        if (this.telegramPollTimers.get(channelId) === timer) {
          this.telegramPollTimers.delete(channelId);
        }
        if (this.disposed || (this.telegramPollGen.get(channelId) ?? 0) !== gen) return;
        if (this.telegramPollInFlight.has(channelId)) {
          scheduleNext(baseIntervalMs);
          return;
        }
        // Each poll reads the listed IDs and the review setting as they are saved now.
        void this.pollTelegramUpdates(channelId, opts?.sessionId).then(
          () => {
            if (this.disposed || (this.telegramPollGen.get(channelId) ?? 0) !== gen) return;
            if (consecutiveFailures > 0) {
              const alert = this.health.recordSuccess(channelId, this.healthyPeerChannelIds(channelId));
              if (alert) this.invokeCallbackSafely(this.options?.onHealthAlert, alert);
            }
            consecutiveFailures = 0;
            scheduleNext(baseIntervalMs);
          },
          (err) => {
            if (this.disposed || (this.telegramPollGen.get(channelId) ?? 0) !== gen) return;
            consecutiveFailures += 1;
            const safeMsg = maskChannelTarget(err instanceof Error ? err.message : String(err), this.extraSecrets());
            const alert = this.health.recordFailure(channelId, safeMsg, this.healthyPeerChannelIds(channelId));
            if (alert) this.invokeCallbackSafely(this.options?.onHealthAlert, alert);
            if (err instanceof TelegramPollHttpError && (err.status === 401 || err.status === 403)) {
              // Fatal authentication error: halt polling permanently instead of hammering Telegram.
              this.stopTelegramPolling(channelId);
              return;
            }
            const expBackoff = Math.min(
              TELEGRAM_POLL_MAX_BACKOFF_MS,
              baseIntervalMs * (2 ** Math.min(consecutiveFailures, 6)),
            );
            const retryAfter = err instanceof TelegramPollHttpError && err.status === 429 && err.retryAfterMs
              ? Math.min(TELEGRAM_POLL_MAX_BACKOFF_MS, Math.max(1_000, err.retryAfterMs))
              : 0;
            const nextDelay = Math.max(retryAfter, Math.round(expBackoff * (0.75 + Math.random() * 0.25)));
            scheduleNext(nextDelay);
          },
        );
      }, clampedDelay);
      unrefTimer(timer);
      this.telegramPollTimers.set(channelId, timer);
    };

    scheduleNext(baseIntervalMs);
  }

  stopTelegramPolling(channelId: string, opts?: { readonly persistStopped?: boolean | undefined }): boolean {
    if (opts?.persistStopped !== false) {
      this.setListenerEnabledFlag(channelId, false);
    }
    this.bumpStartGen(this.telegramPollGen, channelId);
    const ac = this.telegramPollControllers.get(channelId);
    if (ac) {
      this.telegramPollControllers.delete(channelId);
      try { ac.abort(); } catch { /* ignore */ }
    }
    const existing = this.telegramPollTimers.get(channelId);
    if (!existing) return Boolean(ac);
    clearTimeout(existing);
    this.telegramPollTimers.delete(channelId);
    return true;
  }

  private ingestVerifiedWhatsAppPayload(
    profile: ChannelProfile,
    appSecret: string,
    rawBody: string,
    signatureHeader: string,
    sessionId?: string,
    nowMs = Date.now(),
  ): ChannelInboundMessage[] {
    if (!verifyWhatsAppWebhookSignature(appSecret, rawBody, signatureHeader)) {
      throw new Error('Invalid WhatsApp X-Hub-Signature-256 webhook signature');
    }
    let bodyObj: unknown;
    try {
      bodyObj = JSON.parse(rawBody) as unknown;
    } catch {
      throw new Error('Invalid WhatsApp webhook JSON payload');
    }
    // Fail closed on malformed WhatsApp target: must be `<numericPhoneNumberId>:<senderPhone|*>`
    const targetParts = profile.target.split(':');
    if (targetParts.length !== 2) {
      return [];
    }
    const targetPhoneId = targetParts[0]!.trim();
    const trimmedTargetSender = targetParts[1]!.trim();
    if (!targetPhoneId || !/^\d{1,32}$/.test(targetPhoneId) || !trimmedTargetSender) {
      return [];
    }
    const isWildcardSender = trimmedTargetSender === '*';
    const normalizedTargetSender = isWildcardSender
      ? undefined
      : normalizeWhatsAppPhone(trimmedTargetSender);
    if (!isWildcardSender && !normalizedTargetSender) {
      return [];
    }
    const cleanSessionId = sessionId?.trim() || undefined;
    const parsed = parseWhatsAppWebhookMessages(bodyObj);
    const out: ChannelInboundMessage[] = [];
    for (const m of parsed) {
      // Replay protection: fail closed when timestamp is missing or malformed, and enforce freshness window.
      if (
        m.timestampValid !== true
        || !Number.isFinite(m.timestampMs)
        || (nowMs - m.timestampMs) > WHATSAPP_WEBHOOK_MAX_AGE_MS
        || (m.timestampMs - nowMs) > WHATSAPP_WEBHOOK_MAX_FUTURE_SKEW_MS
      ) {
        continue;
      }
      // Fail closed when metadata.phone_number_id is omitted or does not match the configured targetPhoneId.
      if (!m.phoneNumberId || m.phoneNumberId !== targetPhoneId) {
        continue;
      }
      if (normalizedTargetSender && normalizeWhatsAppPhone(m.from) !== normalizedTargetSender) {
        continue;
      }
      // Always record verified canonical m.from as sender — never let untrusted display names overwrite m.from.
      const senderLabel = m.from;
      try {
        out.push(this.receiveInbound({
          channelId: profile.id,
          sender: senderLabel,
          content: m.text,
          ...(cleanSessionId ? { sessionId: cleanSessionId } : {}),
          externalMessageId: `wa_${m.id}`,
        }));
      } catch (err) {
        if (!isDroppedInbound(err)) throw err;
      }
    }
    return out;
  }

  ingestWhatsAppWebhook(
    channelId: string,
    rawBody: string,
    signatureHeader: string,
    sessionId?: string,
    options?: { readonly resolvedAppSecret?: string | undefined; readonly nowMs?: number | undefined },
  ): ChannelInboundMessage[] {
    const profile = this.getRawProfile(channelId);
    if (!profile || profile.kind !== 'whatsapp') throw new Error(`Unknown whatsapp channel profile: ${channelId}`);
    if (!profile.enabled) throw new Error(`Channel "${channelId}" is disabled`);
    const appSecret =
      options?.resolvedAppSecret?.trim()
      || this.lookupSecret('WHATSAPP_APP_SECRET')
      || this.lookupSecret('whatsapp.appSecret');
    if (!appSecret) throw new Error('WHATSAPP_APP_SECRET is not configured');
    if (isUnresolvedSecretRef(appSecret)) {
      throw new Error('WHATSAPP_APP_SECRET is an external secret reference; use ingestWhatsAppWebhookAsync or supply resolvedAppSecret');
    }
    return this.ingestVerifiedWhatsAppPayload(profile, appSecret, rawBody, signatureHeader, sessionId, options?.nowMs);
  }

  /**
   * Async WhatsApp Cloud API webhook verifier & ingestor supporting external secret refs (`op://...`),
   * `whatsapp.appSecret` fallback, and pre-resolved `options.resolvedAppSecret`.
   */
  async ingestWhatsAppWebhookAsync(
    channelId: string,
    rawBody: string,
    signatureHeader: string,
    sessionId?: string,
    options?: { readonly resolvedAppSecret?: string | undefined; readonly nowMs?: number | undefined },
  ): Promise<ChannelInboundMessage[]> {
    const profile = this.getRawProfile(channelId);
    if (!profile || profile.kind !== 'whatsapp') throw new Error(`Unknown whatsapp channel profile: ${channelId}`);
    if (!profile.enabled) throw new Error(`Channel "${channelId}" is disabled`);
    let appSecret = options?.resolvedAppSecret?.trim();
    if (appSecret) {
      if (isUnresolvedSecretRef(appSecret)) {
        throw new Error('WHATSAPP_APP_SECRET contains an unresolved secret reference');
      }
    } else {
      let lastErr: unknown;
      for (const key of ['WHATSAPP_APP_SECRET', 'whatsapp.appSecret'] as const) {
        try {
          const candidate = await this.lookupSecretAsync(key);
          if (candidate && !isUnresolvedSecretRef(candidate)) {
            appSecret = candidate;
            break;
          }
        } catch (err) {
          lastErr = err;
        }
      }
      if (!appSecret && lastErr) {
        throw lastErr;
      }
    }
    if (!appSecret) throw new Error('WHATSAPP_APP_SECRET is not configured');
    if (isUnresolvedSecretRef(appSecret)) {
      throw new Error('WHATSAPP_APP_SECRET contains an unresolved secret reference');
    }
    return this.ingestVerifiedWhatsAppPayload(profile, appSecret, rawBody, signatureHeader, sessionId, options?.nowMs);
  }

  async startSlackSocketMode(
    channelId: string,
    sessionId?: string,
    opts?: { readonly allowedSenderIds?: readonly string[] | undefined },
  ): Promise<void> {
    if (this.disposed) return;
    const profile = this.getRawProfile(channelId);
    if (!profile || profile.kind !== 'slack') throw new Error(`Unknown slack channel profile: ${channelId}`);
    if (!profile.enabled) throw new Error(`Channel "${channelId}" is disabled`);
    if (/^https?:\/\//i.test(profile.target)) {
      throw new Error(`Slack channel "${channelId}" target must be a Slack channel ID (not a webhook URL) for Socket Mode`);
    }
    const maybeToken = this.resolveSecretSyncOrAsync('SLACK_APP_TOKEN');
    let appToken: string | undefined;
    let gen: number;
    if (maybeToken instanceof Promise) {
      this.stopSlackSocketMode(channelId, { persistStopped: false });
      gen = this.bumpStartGen(this.slackStartGen, channelId);
      appToken = await maybeToken;
      if (this.disposed || this.slackStartGen.get(channelId) !== gen) return;
    } else {
      appToken = maybeToken;
      if (!appToken) throw new Error('SLACK_APP_TOKEN is not configured');
      this.stopSlackSocketMode(channelId, { persistStopped: false });
      gen = this.bumpStartGen(this.slackStartGen, channelId);
    }
    if (!appToken) throw new Error('SLACK_APP_TOKEN is not configured');
    // Saved before the client starts, so the first message already meets it.
    this.persistListenerSettings(channelId, { allowedSenderIds: opts?.allowedSenderIds });
    const client = new SlackSocketModeClient({
      appToken,
      fetchImpl: this.options?.fetchImpl,
      dnsLookupFn: this.options?.dnsLookupFn,
      webSocketFactory: this.options?.webSocketFactory,
      onEvent: (ev) => {
        // Explicit event-type allowlist: only ingest user message / app_mention events
        if (!SLACK_ALLOWED_EVENT_TYPES.has(ev.type)) return;
        // Ignore bot/self messages and non-content message subtypes (message_changed, message_deleted, etc.)
        const subtype = typeof ev.raw['subtype'] === 'string' ? ev.raw['subtype'] : undefined;
        if (ev.raw['bot_id'] || (subtype !== undefined && !SLACK_ALLOWED_SUBTYPES.has(subtype))) return;
        // Strict channel scoping: ignore events outside the configured profile.target channel
        if (!ev.channelId || ev.channelId !== profile.target) return;
        if (ev.text && ev.sender) {
          // Prioritize clientMsgId / (channelId, eventTs) BEFORE eventId so dual `app_mention` + `message`
          // deliveries for the same Slack message deduplicate cleanly.
          const stableExternalId = ev.clientMsgId
            ? `slack_cmsg_${ev.clientMsgId}`
            : (ev.channelId && ev.eventTs)
              ? `slack_ts_${ev.channelId}_${ev.eventTs}`
              : ev.eventId
                ? `slack_ev_${ev.eventId}`
                : ev.envelopeId
                  ? `slack_${ev.envelopeId}`
                  : undefined;
          const cleanSessionId = sessionId?.trim() || undefined;
          try {
            this.receiveInbound({
              channelId,
              sender: ev.sender,
              content: ev.text,
              ...(cleanSessionId ? { sessionId: cleanSessionId } : {}),
              ...(stableExternalId ? { externalMessageId: stableExternalId } : {}),
            });
          } catch { /* a repeat, an account that is not added, or the one-time code */ }
        }
      },
    });
    this.slackSockets.set(channelId, client);
    try {
      await client.start();
    } catch (err) {
      if (this.slackSockets.get(channelId) === client) {
        this.slackSockets.delete(channelId);
      }
      await Promise.resolve(client.stop()).catch(() => {});
      const errorSecrets = [
        ...(this.extraSecrets() ?? []),
        ...extractTargetSecrets(profile.target),
        ...(appToken.length >= 4 ? [appToken] : []),
      ];
      throw new Error(maskChannelTarget(err instanceof Error ? err.message : String(err), errorSecrets));
    }
    if (this.disposed || this.slackStartGen.get(channelId) !== gen) {
      if (this.slackSockets.get(channelId) === client) {
        this.slackSockets.delete(channelId);
      }
      await Promise.resolve(client.stop()).catch(() => {});
      return;
    }
    this.setListenerEnabledFlag(channelId, true);
  }

  stopSlackSocketMode(channelId: string, opts?: { readonly persistStopped?: boolean | undefined }): boolean {
    if (opts?.persistStopped !== false) {
      this.setListenerEnabledFlag(channelId, false);
    }
    this.bumpStartGen(this.slackStartGen, channelId);
    const existing = this.slackSockets.get(channelId);
    if (!existing) return false;
    existing.stop();
    this.slackSockets.delete(channelId);
    return true;
  }

  async startDiscordGateway(
    channelId: string,
    sessionId?: string,
    opts?: { readonly allowedSenderIds?: readonly string[] | undefined },
  ): Promise<void> {
    if (this.disposed) return;
    const profile = this.getRawProfile(channelId);
    if (!profile || profile.kind !== 'discord') throw new Error(`Unknown discord channel profile: ${channelId}`);
    if (!profile.enabled) throw new Error(`Channel "${channelId}" is disabled`);
    if (/^https?:\/\//i.test(profile.target) || !/^\d{1,32}$/.test(profile.target.trim())) {
      throw new Error(`Discord channel "${channelId}" target must be a numeric Discord channel ID (not a webhook URL) for Gateway mode`);
    }
    const maybeToken = this.resolveSecretSyncOrAsync('DISCORD_BOT_TOKEN');
    let botToken: string | undefined;
    let gen: number;
    if (maybeToken instanceof Promise) {
      this.stopDiscordGateway(channelId, { persistStopped: false });
      gen = this.bumpStartGen(this.discordStartGen, channelId);
      botToken = await maybeToken;
      if (this.disposed || this.discordStartGen.get(channelId) !== gen) return;
    } else {
      botToken = maybeToken;
      if (!botToken) throw new Error('DISCORD_BOT_TOKEN is not configured');
      this.stopDiscordGateway(channelId, { persistStopped: false });
      gen = this.bumpStartGen(this.discordStartGen, channelId);
    }
    if (!botToken) throw new Error('DISCORD_BOT_TOKEN is not configured');
    this.persistListenerSettings(channelId, { allowedSenderIds: opts?.allowedSenderIds });
    const gw = new DiscordGatewayClient({
      botToken,
      fetchImpl: this.options?.fetchImpl,
      dnsLookupFn: this.options?.dnsLookupFn,
      webSocketFactory: this.options?.webSocketFactory,
      onMessage: (msg) => {
        if (msg.isBot || msg.isSystem || !msg.content.trim()) return;
        // Strict channel scoping: ignore messages from guild/DM channels other than profile.target
        if (msg.channelId !== profile.target) return;
        try {
          this.receiveInbound({
            channelId,
            sender: `discord:${msg.authorId}`,
            content: msg.content,
            ...(sessionId ? { sessionId } : {}),
            externalMessageId: `discord_${msg.id}`,
          });
        } catch { /* a repeat, an account that is not added, or the one-time code */ }
      },
    });
    this.discordGateways.set(channelId, gw);
    try {
      await gw.start();
    } catch (err) {
      if (this.discordGateways.get(channelId) === gw) {
        this.discordGateways.delete(channelId);
      }
      await Promise.resolve(gw.stop()).catch(() => {});
      const errorSecrets = [
        ...(this.extraSecrets() ?? []),
        ...extractTargetSecrets(profile.target),
        ...(botToken.length >= 4 ? [botToken] : []),
      ];
      throw new Error(maskChannelTarget(err instanceof Error ? err.message : String(err), errorSecrets));
    }
    if (this.disposed || this.discordStartGen.get(channelId) !== gen) {
      if (this.discordGateways.get(channelId) === gw) {
        this.discordGateways.delete(channelId);
      }
      await Promise.resolve(gw.stop()).catch(() => {});
      return;
    }
    this.setListenerEnabledFlag(channelId, true);
  }

  stopDiscordGateway(channelId: string, opts?: { readonly persistStopped?: boolean | undefined }): boolean {
    if (opts?.persistStopped !== false) {
      this.setListenerEnabledFlag(channelId, false);
    }
    this.bumpStartGen(this.discordStartGen, channelId);
    const existing = this.discordGateways.get(channelId);
    if (!existing) return false;
    existing.stop();
    this.discordGateways.delete(channelId);
    return true;
  }

  private pinNtfyTokenToOrigin(
    topicUrl: string,
    token: string | undefined,
    configuredServerUrl: string | undefined,
  ): string | undefined {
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

  private resolvePinnedNtfyAccessTokenSync(topicUrl: string): string | undefined {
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
    if (token && isUnresolvedSecretRef(token)) {
      throw new Error('Secret "NTFY_ACCESS_TOKEN" is an external secret reference and could not be resolved asynchronously');
    }
    if (configuredServerUrl && isUnresolvedSecretRef(configuredServerUrl, true)) {
      throw new Error('Secret "NTFY_SERVER_URL" is an external secret reference and could not be resolved asynchronously');
    }
    return this.pinNtfyTokenToOrigin(topicUrl, token, configuredServerUrl);
  }

  private async resolvePinnedNtfyAccessTokenAsync(topicUrl: string): Promise<string | undefined> {
    const vaultToken = await this.lookupVaultSecretAsync('NTFY_ACCESS_TOKEN');
    let token: string | undefined;
    let configuredServerUrl: string | undefined;
    if (vaultToken) {
      token = vaultToken;
      configuredServerUrl = await this.lookupVaultSecretAsync('NTFY_SERVER_URL');
    } else if (!this.options?.vaultSecretResolverAsync && this.options?.secretResolverAsync) {
      const resolvedTok = (await this.options.secretResolverAsync('NTFY_ACCESS_TOKEN'))?.trim();
      if (resolvedTok) {
        token = await this.resolveExternalRefOrThrow('NTFY_ACCESS_TOKEN', resolvedTok);
        const resolvedSrv = (await this.options.secretResolverAsync('NTFY_SERVER_URL'))?.trim();
        configuredServerUrl = resolvedSrv ? await this.resolveExternalRefOrThrow('NTFY_SERVER_URL', resolvedSrv) : undefined;
      } else {
        token = await this.lookupEnvSecretAsync('NTFY_ACCESS_TOKEN');
        configuredServerUrl = await this.lookupEnvSecretAsync('NTFY_SERVER_URL');
      }
    } else {
      token = await this.lookupEnvSecretAsync('NTFY_ACCESS_TOKEN');
      configuredServerUrl = await this.lookupEnvSecretAsync('NTFY_SERVER_URL');
    }
    return this.pinNtfyTokenToOrigin(topicUrl, token, configuredServerUrl);
  }

  async startNtfySubscriber(channelId: string, sessionId?: string): Promise<void> {
    if (this.disposed) return;
    const profile = this.getRawProfile(channelId);
    if (!profile || profile.kind !== 'ntfy') throw new Error(`Unknown ntfy channel profile: ${channelId}`);
    if (!profile.enabled) throw new Error(`Channel "${channelId}" is disabled`);
    this.stopNtfySubscriber(channelId, { persistStopped: false });
    const gen = this.bumpStartGen(this.ntfyStartGen, channelId);
    const accessToken = (this.options?.vaultSecretResolverAsync || this.options?.secretResolverAsync)
      ? await this.resolvePinnedNtfyAccessTokenAsync(profile.target)
      : this.resolvePinnedNtfyAccessTokenSync(profile.target);
    if (this.disposed || this.ntfyStartGen.get(channelId) !== gen) return;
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
    // Register BEFORE awaiting sub.start() so stopNtfySubscriber()/dispose() can immediately abort a stalled openStream().
    this.ntfySubscribers.set(channelId, sub);
    try {
      // Propagate SSRF/auth/HTTP/timeout errors synchronously before returning!
      await sub.start();
    } catch (err) {
      if (this.ntfySubscribers.get(channelId) === sub) {
        this.ntfySubscribers.delete(channelId);
      }
      await Promise.resolve(sub.stop()).catch(() => {});
      const errorSecrets = [
        ...(this.extraSecrets() ?? []),
        ...extractTargetSecrets(profile.target),
        ...(accessToken && accessToken.length >= 4 ? [accessToken] : []),
      ];
      throw new Error(maskChannelTarget(err instanceof Error ? err.message : String(err), errorSecrets));
    }
    if (this.disposed || this.ntfyStartGen.get(channelId) !== gen) {
      if (this.ntfySubscribers.get(channelId) === sub) {
        this.ntfySubscribers.delete(channelId);
      }
      await Promise.resolve(sub.stop()).catch(() => {});
      return;
    }
    this.setListenerEnabledFlag(channelId, true);
  }

  stopNtfySubscriber(channelId: string, opts?: { readonly persistStopped?: boolean | undefined }): boolean {
    if (opts?.persistStopped !== false) {
      this.setListenerEnabledFlag(channelId, false);
    }
    this.bumpStartGen(this.ntfyStartGen, channelId);
    const existing = this.ntfySubscribers.get(channelId);
    if (!existing) return false;
    existing.stop();
    this.ntfySubscribers.delete(channelId);
    return true;
  }

  async send(
    channelId: string,
    text: string,
    opts?: {
      readonly skipDlq?: boolean | undefined;
      readonly throwOnUndelivered?: boolean | undefined;
    },
  ): Promise<{ readonly delivered: boolean; readonly error?: string | undefined }> {
    if (this.disposed) {
      throw new Error('ChannelManager has been disposed');
    }
    const profile = this.getRawProfile(channelId);
    if (!profile) throw new Error(`Unknown channel profile: ${channelId}`);
    if (!profile.enabled) throw new Error(`Channel "${channelId}" is disabled`);
    const extra = this.extraSecrets();
    const targetSecrets = extractTargetSecrets(profile.target);
    const errorSecrets: string[] = extra ? [...extra, ...targetSecrets] : [...targetSecrets];
    const addErrorSecret = (secret: string | undefined): void => {
      const trimmed = secret?.trim();
      if (trimmed && trimmed.length >= 4) errorSecrets.push(trimmed);
    };
    const safeText = redactLocalText(text, extra);

    const recordOk = (delivered: boolean, errDetail?: string): { readonly delivered: boolean; readonly error?: string | undefined } => {
      if (delivered) {
        if (!this.disposed) {
          const peers = this.healthyPeerChannelIds(profile.id);
          const alert = this.health.recordSuccess(profile.id, peers);
          if (alert) this.invokeCallbackSafely(this.options?.onHealthAlert, alert);
        }
        return { delivered: true };
      }
      const reason = errDetail ? maskChannelTarget(errDetail, errorSecrets) : 'Channel endpoint rejected delivery';
      if (this.disposed) {
        return { delivered: false, error: reason };
      }
      const peers = this.healthyPeerChannelIds(profile.id);
      if (!opts?.skipDlq) {
        this.dlq.enqueue({
          channelId: profile.id,
          maskedTarget: maskChannelTarget(profile.target, errorSecrets),
          rawTarget: profile.target,
          text: redactLocalText(safeText, errorSecrets),
          errorReason: reason,
        });
      }
      const alert = this.health.recordFailure(profile.id, reason, peers);
      if (alert) this.invokeCallbackSafely(this.options?.onHealthAlert, alert);
      return { delivered: false, error: reason };
    };

    const finalize = (
      res: { readonly delivered: boolean; readonly error?: string | undefined },
    ): { readonly delivered: boolean; readonly error?: string | undefined } => {
      if (!res.delivered && opts?.throwOnUndelivered) {
        throw new Error(`Channel delivery failed: ${res.error ?? 'unknown error'}`);
      }
      return res;
    };

    if (this.outbound) {
      let outboundRes: { readonly delivered: boolean; readonly error?: string | undefined };
      try {
        const r = await this.outbound(profile, safeText);
        outboundRes = recordOk(r.delivered);
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        const res = recordOk(false, rawMsg);
        throw new Error(`Channel delivery failed: ${res.error ?? 'Channel endpoint rejected delivery'}`);
      }
      return finalize(outboundRes);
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

    let deliveryResult: { readonly delivered: boolean; readonly error?: string | undefined };
    try {
      if (profile.kind === 'telegram' && !isUrl) {
        const rawToken = await this.lookupSecretAsync('TELEGRAM_BOT_TOKEN');
        addErrorSecret(rawToken);
        if (!rawToken) throw new Error('TELEGRAM_BOT_TOKEN is not configured');
        const token = assertValidTelegramToken(rawToken);
        addErrorSecret(token);
        const telegramChatId = parseTelegramTarget(profile.target).chatId;
        const resp = await postPinnedPublic(
          `https://api.telegram.org/bot${token}/sendMessage`,
          { 'content-type': 'application/json' },
          JSON.stringify({ chat_id: telegramChatId, text: safeText }),
          true,
        );
        await resp.body?.cancel().catch(() => {});
        deliveryResult = recordOk(resp.ok, resp.ok ? undefined : `HTTP ${resp.status}`);
      } else if (profile.kind === 'slack' && !isUrl) {
        const token = await this.lookupSecretAsync('SLACK_BOT_TOKEN');
        addErrorSecret(token);
        if (!token) throw new Error('SLACK_BOT_TOKEN is not configured');
        const resp = await postPinnedPublic(
          'https://slack.com/api/chat.postMessage',
          { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          JSON.stringify({ channel: profile.target, text: safeText }),
          true,
        );
        if (!resp.ok) {
          await resp.body?.cancel().catch(() => {});
          deliveryResult = recordOk(false, `HTTP ${resp.status}`);
        } else {
          const rawData = await readBoundedJsonStrict(resp, 64 * 1024, 'Slack API');
          const data = (rawData && typeof rawData === 'object' && !Array.isArray(rawData))
            ? (rawData as { ok?: unknown; error?: unknown })
            : {};
          const slackErr = typeof data.error === 'string' && data.error.trim()
            ? data.error.trim()
            : (data.ok === true ? undefined : `Slack API error (HTTP ${resp.status})`);
          deliveryResult = recordOk(data.ok === true, slackErr);
        }
      } else if (profile.kind === 'discord' && !isUrl) {
        const token = await this.lookupSecretAsync('DISCORD_BOT_TOKEN');
        addErrorSecret(token);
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
        deliveryResult = recordOk(resp.ok, resp.ok ? undefined : `HTTP ${resp.status}`);
      } else if (profile.kind === 'whatsapp') {
        const accessToken = await this.lookupSecretAsync('WHATSAPP_ACCESS_TOKEN');
        addErrorSecret(accessToken);
        if (!accessToken) throw new Error('WHATSAPP_ACCESS_TOKEN is not configured');
        // Target format: `<phoneNumberId>:<recipientPhone>` (wildcard '*' is strictly inbound-only)
        const [phoneNumberId, rawTo] = profile.target.split(':');
        const to = rawTo?.trim();
        if (!phoneNumberId || !to || to === '*' || !/^\d{5,20}$/.test(normalizeWhatsAppPhone(to))) {
          throw new Error('WhatsApp outbound target must be "<phoneNumberId>:<recipientPhone>" (wildcard "*" is inbound-only)');
        }
        const res = await sendWhatsAppMessage({
          phoneNumberId,
          to,
          text: safeText,
          accessToken,
          fetchImpl,
          dnsLookupFn: this.options?.dnsLookupFn,
        });
        deliveryResult = recordOk(res.delivered, res.delivered ? undefined : 'WhatsApp API error');
      } else if (profile.kind === 'ntfy') {
        const accessToken = await this.resolvePinnedNtfyAccessTokenAsync(profile.target);
        addErrorSecret(accessToken);
        const res = await publishNtfy({
          topicUrl: profile.target,
          message: safeText,
          ...(accessToken ? { accessToken } : {}),
          fetchImpl,
          dnsLookupFn: this.options?.dnsLookupFn,
        });
        deliveryResult = recordOk(res.delivered, res.delivered ? undefined : 'ntfy publish error');
      } else if (profile.kind === 'homeassistant') {
        const persistedHaUrl = this.options?.resolveHomeAssistantBaseUrl?.()?.trim() || undefined;
        const haUrlKeys = ['HOME_ASSISTANT_URL', 'HOMEASSISTANT_URL', 'HA_URL'] as const;
        const haTokenKeys = [
          'HOME_ASSISTANT_TOKEN',
          'HOMEASSISTANT_TOKEN',
          'HA_TOKEN',
          'HOME_ASSISTANT_ACCESS_TOKEN',
          'HOMEASSISTANT_ACCESS_TOKEN',
          'HA_ACCESS_TOKEN',
        ] as const;
        const vaultHaToken = await this.lookupFirstVaultSecretAsync(haTokenKeys);
        let rawHaUrl: string | undefined;
        let haToken: string | undefined;
        if (persistedHaUrl) {
          rawHaUrl = persistedHaUrl;
          haToken = vaultHaToken;
          if (!haToken && !this.options?.vaultSecretResolverAsync && this.options?.secretResolverAsync) {
            for (const key of haTokenKeys) {
              const cand = (await this.options.secretResolverAsync(key))?.trim();
              if (cand) {
                haToken = await this.resolveExternalRefOrThrow(key, cand);
                break;
              }
            }
          }
          if (!haToken) {
            haToken = await this.lookupFirstEnvSecretAsync(haTokenKeys);
          }
        } else if (vaultHaToken) {
          const vaultHaUrl = await this.lookupFirstVaultSecretAsync(haUrlKeys);
          if (!vaultHaUrl) {
            throw new Error(
              'Refused Home Assistant delivery: vault token requires a pinned URL via ha.configure or vault HOME_ASSISTANT_URL/HOMEASSISTANT_URL/HA_URL (will not send vault token to process.env URL)',
            );
          }
          rawHaUrl = vaultHaUrl;
          haToken = vaultHaToken;
        } else {
          let resolvedTokenFromAsync: string | undefined;
          let resolvedUrlFromAsync: string | undefined;
          if (!this.options?.vaultSecretResolverAsync && this.options?.secretResolverAsync) {
            for (const key of haTokenKeys) {
              const cand = (await this.options.secretResolverAsync(key))?.trim();
              if (cand) {
                resolvedTokenFromAsync = await this.resolveExternalRefOrThrow(key, cand);
                break;
              }
            }
            for (const key of haUrlKeys) {
              const cand = (await this.options.secretResolverAsync(key))?.trim();
              if (cand) {
                resolvedUrlFromAsync = await this.resolveExternalRefOrThrow(key, cand);
                break;
              }
            }
          }
          if (resolvedTokenFromAsync) {
            haToken = resolvedTokenFromAsync;
            rawHaUrl = (await this.lookupFirstVaultSecretAsync(haUrlKeys)) ?? resolvedUrlFromAsync;
            if (!rawHaUrl) {
              throw new Error(
                'Refused Home Assistant delivery: resolved token requires a pinned URL via ha.configure or vault/resolver HOME_ASSISTANT_URL/HOMEASSISTANT_URL/HA_URL (will not send resolved token to process.env URL)',
              );
            }
          } else {
            rawHaUrl = (await this.lookupFirstVaultSecretAsync(haUrlKeys))
              ?? resolvedUrlFromAsync
              ?? (await this.lookupFirstEnvSecretAsync(haUrlKeys));
            haToken = await this.lookupFirstEnvSecretAsync(haTokenKeys);
          }
        }
        addErrorSecret(haToken);
        if (!rawHaUrl || !haToken) {
          throw new Error(
            'HOME_ASSISTANT_URL/HOMEASSISTANT_URL/HA_URL (or ha.configure baseUrl) and HOME_ASSISTANT_TOKEN/HOMEASSISTANT_TOKEN/HA_TOKEN/HOME_ASSISTANT_ACCESS_TOKEN/HOMEASSISTANT_ACCESS_TOKEN/HA_ACCESS_TOKEN are required for Home Assistant channel delivery',
          );
        }
        const haDest = fetchImpl === fetch || this.options?.dnsLookupFn
          ? await resolveSafeServiceDestination(rawHaUrl, 'HOME_ASSISTANT_URL', { dnsLookupFn: this.options?.dnsLookupFn })
          : { url: new URL(assertSafeServiceBaseUrl(rawHaUrl, 'HOME_ASSISTANT_URL')), addresses: [] as readonly string[] };
        if (haDest.url.protocol === 'http:') {
          const isPrivateTarget = haDest.addresses.length > 0
            ? haDest.addresses.every((addr) => isRestrictedHost(addr) && !isCloudMetadataHost(addr))
            : isRestrictedHost(haDest.url.hostname) && !isCloudMetadataHost(haDest.url.hostname);
          if (!isPrivateTarget) {
            throw new Error(
              `Refusing to send Home Assistant Bearer token over cleartext http:// to public host "${haDest.url.hostname}"; use https://`,
            );
          }
        }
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
        deliveryResult = recordOk(resp.ok, resp.ok ? undefined : `HTTP ${resp.status}`);
      } else if (isExtendedChannelKind(profile.kind)) {
        const hasVault = Boolean(this.options?.vaultSecretResolverAsync || this.options?.secretResolver || this.options?.secretStore);
        const lookupLegacySecretAsync = !this.options?.vaultSecretResolverAsync && this.options?.secretResolverAsync
          ? async (k: string): Promise<string | undefined> => { const r = (await this.options!.secretResolverAsync!(k))?.trim(); return r ? this.resolveExternalRefOrThrow(k, r) : undefined; }
          : undefined;
        const res = await sendExtendedChannelMessage({ kind: profile.kind, target: profile.target, text: safeText, lookupSecretAsync: (k) => this.lookupSecretAsync(k), ...(hasVault ? { lookupVaultSecretAsync: (k) => this.lookupVaultSecretAsync(k) } : {}), ...(lookupLegacySecretAsync ? { lookupLegacySecretAsync } : {}), lookupEnvSecretAsync: (k) => this.lookupEnvSecretAsync(k), addErrorSecret, fetchImpl, dnsLookupFn: this.options?.dnsLookupFn, ircTransport: this.options?.ircTransport });
        deliveryResult = recordOk(res.delivered, res.error);
      } else {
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
        deliveryResult = recordOk(resp.ok, resp.ok ? undefined : `HTTP ${resp.status}`);
      }
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const res = recordOk(false, rawMsg);
      throw new Error(`Channel delivery failed: ${res.error ?? 'Channel endpoint rejected delivery'}`);
    }
    return finalize(deliveryResult);
  }

  /**
   * Replay a dead-lettered message. Enforces destination-changed guard: if the channel's target
   * changed since the original failure, requires explicit `toCurrent: true`.
   */
  async replayDeadLetter(dlqId: string, options?: { readonly toCurrent?: boolean | undefined }): Promise<{ readonly delivered: boolean }> {
    if (this.disposed) {
      throw new Error('ChannelManager has been disposed');
    }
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
      if (this.disposed) return res;
      if (res.delivered) this.dlq.markReplayed(dlqId);
      else this.dlq.recordReplayFailure(dlqId, 'Replay rejected by destination');
      return res;
    } catch (err) {
      if (!this.disposed) {
        this.dlq.recordReplayFailure(dlqId, err instanceof Error ? err.message : String(err));
      }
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
    for (const k of this.telegramPollGen.keys()) this.bumpStartGen(this.telegramPollGen, k);
    for (const k of this.telegramPollControllers.keys()) this.bumpStartGen(this.telegramPollGen, k);
    for (const sock of this.slackSockets.values()) sock.stop();
    this.slackSockets.clear();
    for (const gw of this.discordGateways.values()) gw.stop();
    this.discordGateways.clear();
    for (const sub of this.ntfySubscribers.values()) sub.stop();
    this.ntfySubscribers.clear();
    for (const ac of this.telegramPollControllers.values()) {
      try { ac.abort(); } catch { /* ignore */ }
    }
    this.telegramPollControllers.clear();
    for (const timer of this.telegramPollTimers.values()) clearTimeout(timer);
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
    readonly secretResolverAsync?: ((key: string) => Promise<string | undefined>) | undefined;
    readonly vaultSecretResolverAsync?: ((key: string) => Promise<string | undefined>) | undefined;
    readonly secretStore?: ChannelSecretStorePort | undefined;
    readonly getExtraSecrets?: (() => readonly string[]) | undefined;
    readonly fetchImpl?: typeof fetch | undefined;
    readonly dnsLookupFn?: DnsLookupFn | undefined;
    readonly ircTransport?: IrcTransportFn | undefined;
    readonly onInboundMessage?: ((msg: ChannelInboundMessage) => Promise<void> | void) | undefined;
    readonly onPaymentReplyOffer?: ((replyText: string) => Promise<{ readonly handled: boolean }> | { readonly handled: boolean }) | undefined;
    readonly onHealthAlert?: ((alert: ChannelHealthAnnouncement) => Promise<void> | void) | undefined;
    readonly onHomeAssistantTurn?: ((ctx: { readonly conversationId: string; readonly deviceId: string; readonly area?: string | undefined; readonly text: string; readonly authority: 'owner-typed' | 'untrusted-spoken' }) => Promise<string> | string) | undefined;
    readonly isHomeAssistantDevicePaired?: ((deviceId: string) => boolean) | undefined;
    readonly resolveHomeAssistantBaseUrl?: (() => string | undefined) | undefined;
    readonly warmSecrets?: (() => Promise<void>) | undefined;
    readonly getCallerPrincipal?: (() => { readonly kind: 'owner' | 'device'; readonly deviceId?: string | undefined } | undefined) | undefined;
    readonly onReady?: ((manager: ChannelManager | null) => void) | undefined;
    readonly taintLedger?: UntrustedContentLedger | undefined;
    readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
    readonly isSessionExposed?: ((sessionId: string) => boolean) | undefined;
    readonly hasAnyExposedSession?: (() => boolean) | undefined;
    readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
    readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
  },
): GoodVibesModule {
  let manager: ChannelManager | null = null;
  let disposed = true;
  let enqueueChannelOutbound: ((channelId: string, text: string, idempotencyKey?: string) => Promise<void>) | null = null;
  const getManager = (): ChannelManager => {
    if (disposed) throw new Error('mod-channels module has been disposed');
    if (!manager) {
      manager = new ChannelManager(db, exposure, outbound, {
        ...options,
        onHealthAlert: options?.onHealthAlert ?? (async (alert) => {
          if (disposed || alert.notifyChannelId === alert.failedChannelId) return;
          if (enqueueChannelOutbound) {
            const alertKey = `ch-health:${alert.failedChannelId}:${alert.notifyChannelId}:${alert.kind}:${Math.floor(Date.now() / 60_000)}`;
            await enqueueChannelOutbound(alert.notifyChannelId, alert.message, alertKey);
            return;
          }
          await manager?.send(alert.notifyChannelId, alert.message, { skipDlq: true }).catch(() => {});
        }),
      });
    }
    return manager;
  };
  return defineModule({
    manifest: {
      id: 'mod-channels',
      name: 'Messaging Channels',
      version: '4.3.0',
      kind: 'channel',
      description: 'Telegram (durable offsets + delegated review + payment replies), Slack Socket Mode, Discord Gateway WS, WhatsApp, ntfy, Home Assistant chat, DLQ, and cross-channel health watcher',
      capabilities: [
        'channels.upsertProfile', 'channels.listProfiles', 'channels.removeProfile', 'channels.createAccountCode', 'channels.receiveInbound', 'channels.pollTelegram',
        'channels.telegram.startPolling', 'channels.telegram.stopPolling',
        'channels.send', 'channels.dlq.list', 'channels.dlq.replay', 'channels.health.list',
        'channels.delegated.list', 'channels.delegated.resolve', 'channels.homeassistant.turn',
        'channels.slack.startSocket', 'channels.slack.stopSocket', 'channels.slack.verifyWebhook',
        'channels.discord.startGateway', 'channels.discord.stopGateway',
        'channels.ntfy.startSubscriber', 'channels.ntfy.stopSubscriber', 'channels.whatsapp.verifyChallenge', 'channels.whatsapp.ingestWebhook', 'channels.extended.configure', 'channels.teams.verifyWebhook', 'channels.mattermost.verifyWebhook',
      ],
    },
    setup(ctx) {
      disposed = false;
      enqueueChannelOutbound = registerChannelsAbiHandlers(ctx, {
        getActiveManager: () => (!disposed ? getManager() : null),
        resolveSecretAsync: options?.secretResolverAsync,
        warmSecrets: options?.warmSecrets,
      });
      options?.onReady?.(getManager());
      void getManager().restoreEnabledListeners().catch(() => {});
      const assertOwnerSession = (method: string, sessionId?: string): string | undefined => {
        const normalized = sessionId !== undefined ? sessionId.trim() : undefined;
        if (sessionId !== undefined && !normalized) {
          throw new Error('sessionId cannot be empty or whitespace-only.');
        }
        const callerSessionId = options?.resolveCallerSessionId?.()?.trim() || undefined;
        if (callerSessionId !== undefined && normalized !== undefined && normalized !== callerSessionId) {
          throw new Error(
            `Refused ${method}: sessionId "${normalized}" does not match caller session "${callerSessionId}".`,
          );
        }
        const effectiveSessionId = normalized ?? callerSessionId;
        // Fail closed: ALWAYS invoke isNonOwnerSession even when sessionId is omitted.
        if (options?.isNonOwnerSession?.(effectiveSessionId ?? '')) {
          throw new Error(
            `Refused ${method}: non-owner / peer-exposed session${effectiveSessionId ? ` "${effectiveSessionId}"` : ''} cannot access private owner channels.`,
          );
        }
        if (effectiveSessionId && getManager().hasSessionVerifier() && !getManager().isVerifiedSession(effectiveSessionId)) {
          throw new Error(`Refused ${method}: unknown or closed sessionId "${effectiveSessionId}".`);
        }
        return effectiveSessionId;
      };
      const assertNotExposedForConfig = createExtendedConfigExposureGuard({ isSessionExposed: options?.isSessionExposed, hasAnyExposedSession: options?.hasAnyExposedSession, exposure, isVerifiedSession: (sid) => getManager().isVerifiedSession(sid) });
      ctx.registerRpc({
        method: 'channels.upsertProfile',
        riskClass: 'admin',
        description: 'Register or update a messaging channel profile',
        inputSchema: z.object({
          id: z.string().trim().regex(CHANNEL_ID_RE, 'Invalid channel identifier').refine(
            (val) => !RESERVED_CHANNEL_IDS.has(val),
            { message: 'Reserved channel identifier' },
          ).optional(),
          kind: z.enum(['telegram', 'slack', 'discord', 'whatsapp', 'ntfy', 'homeassistant', 'webhook', 'matrix', 'teams', 'mattermost', 'irc']),
          label: z.string().trim().min(1).max(256),
          target: z.string().trim().min(1).max(2_048).optional(),
          enabled: z.boolean().optional(),
          projectId: z.string().trim().max(128).nullable().optional(),
          allowedSenderIds: z.array(z.string().trim().min(1)).max(200).nullable().optional(),
          quarantineNonOwner: z.boolean().optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('channels.upsertProfile');
          return getManager().upsertProfile(p);
        },
      });
      ctx.registerRpc({
        method: 'channels.listProfiles',
        riskClass: 'admin',
        description: 'List configured messaging channel profiles (with webhook/bot secrets masked)',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          assertOwnerSession('channels.listProfiles');
          return { profiles: getManager().listProfiles() };
        },
      });
      ctx.registerRpc({
        method: 'channels.removeProfile',
        riskClass: 'admin',
        description: 'Remove a messaging channel profile and its encrypted target secret',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => {
          assertOwnerSession('channels.removeProfile');
          return { removed: getManager().removeProfile(p.id) };
        },
      });
      ctx.registerRpc({
        method: 'channels.createAccountCode',
        riskClass: 'admin',
        description: 'Create the one-time code that adds the account it is sent from to a Slack, Discord or open WhatsApp channel (replaces an earlier code)',
        inputSchema: z.object({ channelId: z.string().min(1) }),
        handler: async (p) => {
          assertOwnerSession('channels.createAccountCode');
          return getManager().createAccountCode(p.channelId);
        },
      });
      ctx.registerRpc({
        method: 'channels.receiveInbound',
        riskClass: 'admin',
        description: 'Ingest an inbound external channel message (marks session exposed)',
        inputSchema: z.object({
          channelId: z.string().min(1),
          sender: z.string().trim().min(1).max(256),
          content: z.string().min(1).max(65_536),
          sessionId: z.string().trim().min(1),
          externalMessageId: z.string().max(256).optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('channels.receiveInbound', p.sessionId);
          try {
            return getManager().receiveInbound(p);
          } catch (err) {
            if (err instanceof AccountCodeUsedError) return { accountAdded: true };
            throw err;
          }
        },
      });
      ctx.registerRpc({
        method: 'channels.pollTelegram',
        riskClass: 'admin',
        description: 'Poll Telegram Bot API for new inbound messages using durable SQLite offsets',
        inputSchema: z.object({
          channelId: z.string().min(1),
          sessionId: z.string().trim().min(1).optional(),
          quarantineNonOwner: z.boolean().optional(),
          allowedSenderIds: z.array(z.string().trim().min(1)).max(200).optional(),
        }),
        handler: async (p) => {
          const cleanSessionId = assertOwnerSession('channels.pollTelegram', p.sessionId);
          return {
            messages: await getManager().pollTelegramUpdates(p.channelId, cleanSessionId, {
              quarantineNonOwner: p.quarantineNonOwner,
              allowedSenderIds: p.allowedSenderIds,
            }),
          };
        },
      });
      ctx.registerRpc({
        method: 'channels.send',
        riskClass: 'admin',
        description: 'Send a message through an enabled channel profile (auto-DLQs & tracks health on failure)',
        inputSchema: z.object({ channelId: z.string().min(1), text: z.string().min(1).max(65_536) }),
        handler: async (p) => {
          assertOwnerSession('channels.send');
          return getManager().send(p.channelId, p.text);
        },
      });
      ctx.registerRpc({
        method: 'channels.dlq.list',
        riskClass: 'admin',
        description: 'List dead-lettered failed outbound channel messages',
        inputSchema: z.object({ status: z.enum(['queued', 'replayed', 'discarded']).optional() }).optional(),
        handler: async (p) => {
          assertOwnerSession('channels.dlq.list');
          return { items: getManager().dlq.list(p?.status) };
        },
      });
      ctx.registerRpc({
        method: 'channels.dlq.replay',
        riskClass: 'admin',
        description: 'Replay a dead-lettered channel message (requires toCurrent: true if target changed)',
        inputSchema: z.object({ id: z.string().min(1), toCurrent: z.boolean().optional() }),
        handler: async (p) => {
          assertOwnerSession('channels.dlq.replay');
          return getManager().replayDeadLetter(p.id, { toCurrent: p.toCurrent });
        },
      });
      ctx.registerRpc({
        method: 'channels.health.list',
        riskClass: 'admin',
        description: 'Inspect per-channel health status and consecutive failure counters',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          assertOwnerSession('channels.health.list');
          return { health: getManager().health.listAll() };
        },
      });
      ctx.registerRpc({
        method: 'channels.delegated.list',
        riskClass: 'admin',
        description: 'List quarantined third-party delegated Telegram messages awaiting owner review',
        inputSchema: z.object({
          state: z.enum(['pending', 'approved', 'denied']).optional(),
          sessionId: z.string().trim().min(1).optional(),
        }).optional(),
        handler: async (p) => {
          const cleanSessionId = assertOwnerSession('channels.delegated.list', p?.sessionId);
          return { reviews: getManager().listDelegatedReviews(p?.state, cleanSessionId) };
        },
      });
      ctx.registerRpc({
        method: 'channels.delegated.resolve',
        riskClass: 'admin',
        description: 'Approve or deny a quarantined third-party Telegram message (approved messages are dispatched to inbound)',
        inputSchema: z.object({
          id: z.string().min(1),
          decision: z.enum(['approved', 'denied']),
          sessionId: z.string().trim().min(1).optional(),
        }),
        handler: async (p) => {
          const cleanSessionId = assertOwnerSession('channels.delegated.resolve', p.sessionId);
          return getManager().resolveDelegatedReview(p.id, p.decision, cleanSessionId);
        },
      });
      ctx.registerRpc({
        method: 'channels.telegram.startPolling',
        riskClass: 'admin',
        description: 'Start a background Telegram polling loop for an enabled Telegram channel',
        inputSchema: z.object({
          channelId: z.string().min(1),
          sessionId: z.string().trim().min(1).optional(),
          intervalMs: z.number().int().min(1000).max(300000).optional(),
          quarantineNonOwner: z.boolean().optional(),
          allowedSenderIds: z.array(z.string().trim().min(1)).max(200).optional(),
        }),
        handler: async (p) => {
          const cleanSessionId = assertOwnerSession('channels.telegram.startPolling', p.sessionId);
          getManager().startTelegramPolling(p.channelId, { ...p, sessionId: cleanSessionId });
          return { started: true };
        },
      });
      ctx.registerRpc({
        method: 'channels.telegram.stopPolling',
        riskClass: 'admin',
        description: 'Stop a background Telegram polling loop',
        inputSchema: z.object({ channelId: z.string().min(1) }),
        handler: async (p) => {
          assertOwnerSession('channels.telegram.stopPolling');
          return { stopped: getManager().stopTelegramPolling(p.channelId) };
        },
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
        handler: async (p) => {
          assertOwnerSession('channels.slack.verifyWebhook');
          return { valid: await getManager().verifySlackRequestAsync(p.timestampSec, p.rawBody, p.signatureHeader) };
        },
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
          assertOwnerSession('channels.whatsapp.verifyChallenge');
          const challenge = await getManager().verifyWhatsAppGetChallengeAsync(p.mode, p.token, p.challenge);
          return { valid: challenge !== null, ...(challenge !== null ? { challenge } : {}) };
        },
      });
      ctx.registerRpc({
        method: 'channels.homeassistant.turn',
        riskClass: 'write',
        description: 'Handle a Home Assistant Assist/chat turn with server-enforced typed vs spoken authority separation',
        inputSchema: z.object({
          conversationId: z.string().max(128).optional(),
          messageId: z.string().max(128).optional(),
          deviceId: z.string().trim().min(1).max(128),
          area: z.string().max(128).optional(),
          text: z.string().min(1).max(16_384),
          inputMode: z.enum(['typed', 'spoken']),
        }),
        handler: async (p) => {
          const requestedDeviceId = p.deviceId.trim();
          let effectiveDeviceId = requestedDeviceId;
          let callerAuthorized = false;
          if (options?.getCallerPrincipal) {
            const caller = options.getCallerPrincipal();
            if (caller?.kind === 'owner') {
              effectiveDeviceId = requestedDeviceId;
              callerAuthorized = options?.isHomeAssistantDevicePaired?.(requestedDeviceId) ?? false;
            } else if (caller?.kind === 'device') {
              const authDeviceId = caller.deviceId?.trim() ?? '';
              if (!authDeviceId) {
                effectiveDeviceId = 'unauthenticated';
                callerAuthorized = false;
              } else {
                // Never forward a spoofed deviceId: bind strictly to the authenticated device principal.
                effectiveDeviceId = authDeviceId;
                callerAuthorized = authDeviceId === requestedDeviceId
                  && (options?.isHomeAssistantDevicePaired?.(authDeviceId) ?? false);
              }
            } else {
              // Unauthenticated caller: never forward caller-supplied deviceId into HA session/dedup state.
              effectiveDeviceId = 'unauthenticated';
              callerAuthorized = false;
            }
          } else {
            callerAuthorized = options?.isHomeAssistantDevicePaired?.(requestedDeviceId) ?? false;
          }
          return getManager().haChat.handleTurn({
            ...p,
            deviceId: effectiveDeviceId,
            inputMode: p.inputMode as HomeAssistantInputMode,
            isPairedOwner: callerAuthorized,
          });
        },
      });
      ctx.registerRpc({
        method: 'channels.slack.startSocket',
        riskClass: 'admin',
        description: 'Start Slack Socket Mode listener for a configured Slack channel',
        inputSchema: z.object({
          channelId: z.string().min(1),
          sessionId: z.string().trim().min(1).optional(),
          allowedSenderIds: z.array(z.string().trim().min(1)).max(200).optional(),
        }),
        handler: async (p) => {
          const cleanSessionId = assertOwnerSession('channels.slack.startSocket', p.sessionId);
          await getManager().startSlackSocketMode(p.channelId, cleanSessionId, { allowedSenderIds: p.allowedSenderIds });
          return { started: true };
        },
      });
      ctx.registerRpc({
        method: 'channels.slack.stopSocket',
        riskClass: 'admin',
        description: 'Stop an active Slack Socket Mode listener for a configured Slack channel',
        inputSchema: z.object({ channelId: z.string().min(1) }),
        handler: async (p) => {
          assertOwnerSession('channels.slack.stopSocket');
          return { stopped: getManager().stopSlackSocketMode(p.channelId) };
        },
      });
      ctx.registerRpc({
        method: 'channels.discord.startGateway',
        riskClass: 'admin',
        description: 'Start Discord Gateway v10 WebSocket listener for a configured Discord channel',
        inputSchema: z.object({
          channelId: z.string().min(1),
          sessionId: z.string().trim().min(1).optional(),
          allowedSenderIds: z.array(z.string().trim().min(1)).max(200).optional(),
        }),
        handler: async (p) => {
          const cleanSessionId = assertOwnerSession('channels.discord.startGateway', p.sessionId);
          await getManager().startDiscordGateway(p.channelId, cleanSessionId, { allowedSenderIds: p.allowedSenderIds });
          return { started: true };
        },
      });
      ctx.registerRpc({
        method: 'channels.discord.stopGateway',
        riskClass: 'admin',
        description: 'Stop an active Discord Gateway v10 WebSocket listener for a configured Discord channel',
        inputSchema: z.object({ channelId: z.string().min(1) }),
        handler: async (p) => {
          assertOwnerSession('channels.discord.stopGateway');
          return { stopped: getManager().stopDiscordGateway(p.channelId) };
        },
      });
      ctx.registerRpc({
        method: 'channels.ntfy.startSubscriber',
        riskClass: 'admin',
        description: 'Start ntfy NDJSON stream subscriber for a configured ntfy channel',
        inputSchema: z.object({ channelId: z.string().min(1), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p) => {
          const cleanSessionId = assertOwnerSession('channels.ntfy.startSubscriber', p.sessionId);
          await getManager().startNtfySubscriber(p.channelId, cleanSessionId);
          return { started: true };
        },
      });
      ctx.registerRpc({
        method: 'channels.ntfy.stopSubscriber',
        riskClass: 'admin',
        description: 'Stop an active ntfy NDJSON stream subscriber for a configured ntfy channel',
        inputSchema: z.object({ channelId: z.string().min(1) }),
        handler: async (p) => {
          assertOwnerSession('channels.ntfy.stopSubscriber');
          return { stopped: getManager().stopNtfySubscriber(p.channelId) };
        },
      });
      ctx.registerRpc({
        method: 'channels.whatsapp.ingestWebhook',
        riskClass: 'admin',
        description: 'Verify X-Hub-Signature-256 and ingest inbound WhatsApp Cloud API webhook payload',
        inputSchema: z.object({
          channelId: z.string().min(1),
          rawBody: z.string().min(1),
          signatureHeader: z.string().min(1),
          sessionId: z.string().trim().min(1).optional(),
        }),
        handler: async (p) => {
          const cleanSessionId = assertOwnerSession('channels.whatsapp.ingestWebhook', p.sessionId);
          return {
            messages: await getManager().ingestWhatsAppWebhookAsync(p.channelId, p.rawBody, p.signatureHeader, cleanSessionId),
          };
        },
      });
      registerExtendedChannelRpcs(ctx, { assertOwnerSession, assertNotExposed: assertNotExposedForConfig, secretStore: options?.secretStore, lookupSecretAsync: (k) => getManager().lookupSecretAsync(k) });
      ctx.registerTool?.({
        name: 'channel_send',
        description: 'Send a message through an enabled GoodVibes messaging channel (Slack, Discord, Telegram, WhatsApp, ntfy, Home Assistant, Webhook, Matrix, Teams, Mattermost, IRC).',
        riskClass: 'network',
        inputSchema: z.object({ channelId: z.string().min(1), text: z.string().min(1).max(65_536) }),
        activityLabel: (input) => `Sending message to channel ${(input as { channelId?: string }).channelId ?? ''}`,
        execute: async (input, toolCtx) => {
          const toolSessionId = (toolCtx?.sessionId ?? '').trim();
          const callerSessionId = options?.resolveCallerSessionId?.()?.trim() ?? '';
          if (callerSessionId && toolSessionId && toolSessionId !== callerSessionId) {
            return {
              output: `Refused channel_send: sessionId "${toolSessionId}" does not match caller session "${callerSessionId}".`,
              isError: true,
            };
          }
          const sid = toolSessionId || callerSessionId;
          if (options?.isNonOwnerSession?.(sid)) {
            return {
              output: 'Refused channel_send: non-owner / peer-exposed session cannot send messages on owner channels.',
              isError: true,
            };
          }
          if (sid && getManager().hasSessionVerifier() && !getManager().isVerifiedSession(sid)) {
            return {
              output: `Refused channel_send: unknown or closed sessionId "${sid}".`,
              isError: true,
            };
          }
          const exposed = Boolean(
            options?.isSessionExposed?.(sid)
            || (sid ? exposure?.isExposed(sid) : exposure?.hasAnyExposed()),
          );
          if (exposed) {
            return {
              output: 'Refused channel_send: session has been exposed to untrusted external content and cannot send messages on owner channels.',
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
      disposed = true;
      enqueueChannelOutbound = null;
      options?.onReady?.(null);
      manager?.dispose();
      manager = null;
    },
  });
}
