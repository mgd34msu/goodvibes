import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  actingChat, type ActingChat, defineModule, type GoodVibesModule, homeAssistantSignIn, type OutsideKey, RefusedError, type SharedListHandle, type SharedPut,
  type ShareList, unrefTimer, whyNotRead,
} from '@goodvibes/contracts';
import { sentUnreadable } from '@goodvibes/contracts/connection-failure-text';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { runSchemaMigrations } from '@goodvibes/kernel';
import type { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { redactKnownValues } from '@goodvibes/redaction';
import {
  assertSafeServiceBaseUrl, CloudAddressError, isAtHome, isCloudMetadataHost, MAX_LIST_PAGE_BYTES, pinnedHttpRequestAnyAddress, readBoundedJsonStrict, requestUntilSilent, resolveSafePublicDestination, resolveSafeServiceDestination, type DnsLookupFn, type ResolvedDestination,
} from '@goodvibes/sandbox';
import { registerChannelsAbiHandlers } from './abi-routes.ts';
export { MOD_CHANNELS_OWNED_TABLES } from './abi-routes.ts';
import { MOD_CHANNELS_PROFILES_MIGRATIONS } from './migrations.ts';
import { DiscordGatewayClient } from './discord-gateway.ts';
import { albumSaid, ArrivedFileSchema, contentOf, FileLaterError, inWords, ntfySaid, slackSaid, type ArrivedFile, type FileAsking, type Said } from './incoming-files.ts';
export type { ArrivedFile } from './incoming-files.ts';
import { ChannelDeadLetterStore, ChannelHealthWatcher, InboundMessageDedup, hashChannelTarget, type ChannelDeadLetterRecord, type FailedTry } from './dlq-health.ts';
import { HomeAssistantChatRuntime, type HomeAssistantInputMode } from './homeassistant-chat.ts';
import { AccountCodeUsedError, AccountNotAddedError, DuplicateMessageError, accountCodeIn, accountId, isDroppedInbound, isKnownAccount, needsKnownAccount, newAccountCode } from './allowed-accounts.ts';
import { markInDiscord, markInSlack, markOnNtfy, type ServiceCall } from './answer-claims.ts';
import { inOrder, isSameText, saidInDiscord, saidInSlack, saidOnNtfy, type SaidInChat } from './channel-history.ts';
import { ownAddress, ownDestination } from './channel-addresses.ts';
import { sharedChannels, type SharedChannel } from './shared-channels.ts';
import { placeOf, type AnsweringMachine, type ArrivedMessage, type MessageSharing, type MessageTaker, type SaidAround } from './answer-coordination.ts';
import { numberRowOf, saidOnTelegram, telegramMessageId, TelegramNumbers, type AskTelegram, type HeardUpTo } from './telegram-history.ts';
import { TelegramDelivery, TelegramSends } from './telegram-delivery.ts';
import { BESIDE_EARLIER_POLL_MS, HURRIED_POLL_MS, TELEGRAM_POLL_MS, TELEGRAM_WAIT_S, TelegramTurn } from './telegram-poll-lease.ts';
import { EarlierFetches, type FetchedUpdate, type TimeSpan } from './legacy-poll-detection.ts';
import { HeardChannels } from './channel-cursors.ts';
import {
  discordHistory, discordMessageId, discordTime, MissedMessages, ntfyMessageId, seenOnNtfy, slackHistory, slackMessageId,
  type OwnMessages, type SeenOnNtfy,
} from './missed-messages.ts';
import { hasArrivedInDiscord, hasArrivedInSlack, hasArrivedOnNtfy, SLACK_MESSAGE, type Asked } from './delivery-check.ts';
import { channelInWords, channelNamed, type NamedChannel } from './channel-lookup.ts';
import { AGAIN_AFTER_MS, deliver, pause, type Delivery, type DeliveryOptions, type Route, type Sent } from './message-delivery.ts';
import { asSentence, errorText, isOwnWord, LISTEN_SENTENCES, lookedUp, mayPass, movedText, noAnswerOf, noneSaved, refusalOf, refusalSaid, serviceName, TokenRefusedError } from './channel-errors.ts';
import { SlackSocketModeClient, verifySlackWebhookSignature } from './slack-socket.ts';
import { sizeInSlack, SlackNames, toSlack } from './slack-text.ts';
import { DelegatedTelegramReviewQueue, DurableChannelOffsetStore, senderLine, type DelegatedReviewRecord, type DelegatedReviewState } from './telegram-delegated.ts';
import { WaitingMessages, type ReceivedMessage } from './pending-messages.ts';
import { normalizeWhatsAppPhone, NtfySubscriber, type NtfyInboundEvent, parseWhatsAppWebhookMessages, publishNtfy, sendWhatsAppMessage, verifyWhatsAppChallenge, verifyWhatsAppWebhookSignature, whatsAppNumberId } from './whatsapp-ntfy.ts';

import {
  extendedRoute, isExtendedChannelKind, noTokenSaved, registerExtendedChannelRpcs, validateExtendedChannelTarget,
  type ExtendedChannelKind, type ExtendedChannelSecretStorePort,
} from './extended-adapters.ts';
import type { IrcTransportFn } from './irc.ts';
export * from './discord-gateway.ts';
export * from './dlq-health.ts';
export * from './extended-adapters.ts';
export * from './homeassistant-chat.ts';
export type { AnsweringMachine, ArrivedMessage, MessageSharing, MessageTaker, SaidAround } from './answer-coordination.ts';
export * from './slack-socket.ts';
export * from './telegram-delegated.ts';
export * from './whatsapp-ntfy.ts';

export type ChannelKind = 'telegram' | 'slack' | 'discord' | 'whatsapp' | 'ntfy' | 'homeassistant' | 'webhook' | ExtendedChannelKind;

export interface ChannelSecretStorePort {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
  delete(key: string): boolean;
  /** Whether something is saved there, also when it is a reference that can't be read now. */
  has?(key: string): boolean;
}

export interface ChannelProfile {
  readonly id: string;
  readonly kind: ChannelKind;
  readonly label: string;
  /** With the ID of the chat once that is known; in the list of channels always as the user has given it. */
  readonly target: string;
  /** How the user has given the chat, when that was not by the ID in `target`. */
  readonly givenAs?: string | undefined;
  readonly enabled: boolean;
  readonly projectId?: string | undefined;
  readonly listenerActive?: boolean | undefined;
  /** GoodVibes listens to it or goes on trying to, until it is stopped; only in the list of channels. */
  readonly listenerBegun?: boolean | undefined;
  /** It is not known yet whether that works; only in the list of channels. */
  readonly listenerConnecting?: boolean | undefined;
  /** The names of the secrets it can't listen or answer without and that are not saved; only in the list of channels. */
  readonly missingSecrets?: readonly string[] | undefined;
  /** Its secret address is no longer saved and has to be entered again; only in the list of channels. */
  readonly isAddressMissing?: boolean | undefined;
  /** Why what was written while nothing listened can't be fetched, or what of it was left out; only in the list of channels. */
  readonly missedProblem?: string | undefined;
  /** Why nothing comes from it now though it should be listened to, in whole sentences. */
  readonly listenProblem?: string | undefined;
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
  readonly chat_id: string | null;
  readonly enabled: number;
  readonly project_id: string | null;
  readonly allowed_sender_ids_json: string | null;
  readonly quarantine_non_owner: number | null;
  readonly account_code: string | null;
  readonly created_at: number;
}

const SWITCHED_OFF = 'The channels were switched off meanwhile, or GoodVibes stopped.';
const PROFILE_COLUMNS = 'id, kind, label, target, chat_id, enabled,project_id, allowed_sender_ids_json, quarantine_non_owner, account_code, created_at';

export interface ChannelInboundMessage extends Said {
  readonly id: string;
  readonly channelId: string;
  readonly sender: string;
  readonly sessionId?: string | undefined;
  /** Written by an account that is not added on Telegram, and let through from the review by the user. */
  readonly fromReview?: true | undefined;
  readonly receivedAt: number;
}

/** How it stands with a channel that GoodVibes listens to. */
export interface ChannelListener {
  readonly id: string;
  /** The user has not stopped it. */
  readonly isWanted: boolean;
  /** It listens, connects, or is tried again. */
  readonly isAtWork: boolean;
  /** What it needs for that is being looked for. */
  readonly isBeginning: boolean;
}

export type ChannelOutboundFn = (profile: ChannelProfile, text: string) => Promise<{ readonly delivered: boolean }>;

/** What the service around the channels does with what arrives there. */
interface ChannelInboundPort {
  /** Settles with false when the message can't be answered here. The chat is told why, unless another machine may answer it. */
  readonly onInboundMessage?: ((msg: ChannelInboundMessage, mayGoElsewhere?: boolean) => Promise<boolean | void> | void) | undefined;
  readonly onPaymentReplyOffer?: ((replyText: string) => Promise<{ readonly handled: boolean }> | { readonly handled: boolean }) | undefined;
  /** Settles which of the user's machines answers a chat that several have set up. */
  readonly sharing?: MessageSharing | undefined;
  /** Tells the user in the session of the channel about messages that were left out. False when it has none yet. */
  readonly onMessagesLeftOut?: ((channelId: string, text: string) => boolean) | undefined;
  /** Whether a session here has this message already. */
  readonly isInSession?: ((messageId: string) => boolean) | undefined;
  /** The same project on this machine, for one that was chosen on another machine. Undefined when it isn't here. */
  readonly projectHere?: ((projectId: string) => string | undefined) | undefined;
}

interface SendOptions extends DeliveryOptions {
  /** What does not arrive is not kept among the messages that did not. */
  readonly skipDlq?: boolean | undefined;
  /** It says something about another channel. When it does not arrive, nobody is told of that in turn. */
  readonly isNotice?: boolean | undefined;
  /** Another machine is to send what is left of it: from then on it is as when GoodVibes ends. */
  readonly end?: AbortSignal | undefined;
}

const aborted = (signal: AbortSignal): Promise<void> => new Promise((resolve) => {
  if (signal.aborted) resolve();
  else signal.addEventListener('abort', () => resolve(), { once: true });
});

/** What the apps show of a delivery. */
const outcomeOf = ({ delivered, error }: Delivery): Pick<Delivery, 'delivered' | 'error'> => ({ delivered, ...(error === undefined ? {} : { error }) });

/** What one message holds, as each service counts it. */
const TELEGRAM_CHARS = 4_096;
const DISCORD_CHARS = 2_000;
const WHATSAPP_CHARS = 4_096;
const NTFY_BYTES = 4_096;
/** Slack itself makes several messages of a text over 4,000 characters, and counts some of them as more than one. */
const SLACK_CHARS = 3_800;
/** A text with @everyone or @here in it calls nobody. */
const CALLED_IN_DISCORD = { parse: ['users', 'roles'] };
/** The way to a phone takes 4,096 bytes with everything that Home Assistant adds. */
const PHONE_BYTES = 3_000;
/** Discord makes no second message of one it got in the past few minutes. */
const DISCORD_ONCE_FOR_MS = 2 * 60_000;
const utf8Bytes = (text: string): number => Buffer.byteLength(text);

const SlackSaidSchema = z.object({ ok: z.boolean().optional(), error: z.string().optional(), ts: z.string().optional(), channel: z.string().optional() });
const SlackChannelsSchema = z.object({
  channels: z.array(z.object({ id: z.string(), name: z.string() })),
  response_metadata: z.object({ next_cursor: z.string().optional() }).optional(),
});

const messageIdOf = ({ place, id }: Pick<ArrivedMessage, 'place' | 'id'>): string =>
  `chm_${createHash('sha256').update([place, id].join('\0')).digest('hex').slice(0, 32)}`;

type NtfyIntake = Pick<ConstructorParameters<typeof NtfySubscriber>[0], 'since' | 'onOpen' | 'onMessage'>;

const MAX_RETAINED_CHANNEL_MESSAGES = 5_000;
const MAX_CHANNEL_SENDER_CHARS = 128;
const TELEGRAM_TOKEN_RE = /^\d+:[A-Za-z0-9_-]+$/;
const TELEGRAM_POLL_MAX_BACKOFF_MS = 300_000;
/** So many updates Telegram gives at once. */
const TELEGRAM_PAGE = 25;
/** An offset further above the last update than this counts for nothing at Telegram, which then gives all that waits. */
const TELEGRAM_OFFSET_REACH = 10;
const UpdateSchema = z.object({ update_id: z.number() });
/** An answer to something older hardly comes later than what is looked at. */
const SAID_BEFORE_MS = 60_000;
const NumberedUpdateSchema = z.object({
  message: z.object({
    message_id: z.number(),
    /** The second in which it was written. */
    date: z.number().optional(),
    chat: z.object({ id: z.union([z.number(), z.string()]) }),
  }),
});
const AlbumUpdateSchema = z.object({ message: z.object({ media_group_id: z.string(), chat: z.object({ id: z.union([z.number(), z.string()]) }) }) });
/** The pictures of an album are sent together, so each comes right after the one before. */
const ALBUM_REST_MS = 700;
/** So long after a file could not be got it is asked for once more. The last time is after about 40 seconds. */
const FILE_AGAIN_MS = [2_000, 8_000, 30_000];
/** A service that wants to be left alone for longer than this is not waited for. */
const FILE_WAIT_MS = 5 * 60_000;
const telegramId = (updateId: number): string => `tg_${updateId}`;
/** Those that never came here get a number of their own, below the ones Telegram gives. */
const BEFORE_ALL_UPDATES = 1_000_000_000_000;
const NamedChatSchema = z.object({ message: z.object({ chat: z.object({ id: z.number(), username: z.string() }) }) });
const TelegramSentSchema =z.object({ result: z.object({ message_id: z.number(), chat: z.object({ id: z.number() }).optional() }) });
const LISTENER_RETRY_MS = 3_000;
const LISTENER_RETRY_MAX_MS = 60_000;
const LISTENER_TOKENS = { telegram: 'TELEGRAM_BOT_TOKEN', slack: 'SLACK_APP_TOKEN', discord: 'DISCORD_BOT_TOKEN' } as const;
/** Which kind of channel listens with a secret. */
const LISTENS_WITH: Readonly<Record<string, ChannelKind>> = {
  TELEGRAM_BOT_TOKEN: 'telegram', SLACK_APP_TOKEN: 'slack', DISCORD_BOT_TOKEN: 'discord', NTFY_ACCESS_TOKEN: 'ntfy', NTFY_SERVER_URL: 'ntfy',
};

/** Asked for one channel by hand, instead of what is saved for it. */
interface PollSettings {
  readonly quarantineNonOwner?: boolean | undefined;
  readonly allowedSenderIds?: readonly string[] | undefined;
}

interface WhichReviews {
  readonly state?: DelegatedReviewState | undefined;
  readonly channelId?: string | undefined;
  /** Only those of a backup, or only those of unknown senders. */
  readonly isFromBackup?: boolean | undefined;
}

const reviewOf = ({ id, record }: ReturnType<WaitingMessages['undecided']>[number]): DelegatedReviewRecord => ({
  id, channelId: record.channelId, sender: record.sender, content: inWords(record), state: 'pending', createdAt: record.receivedAt, isFromBackup: true,
});

/** What else says whether a channel has the secrets it needs. */
const OTHER_CHANNEL_SECRETS = new Set(['SLACK_BOT_TOKEN', 'SLACK_SIGNING_SECRET', 'slack.signingSecret']);
const SLACK_ALLOWED_EVENT_TYPES = new Set(['message', 'app_mention']);
const SLACK_ALLOWED_SUBTYPES = new Set(['file_share', 'thread_broadcast']);

/** The token is a part of the address there. */
const TELEGRAM_STATUSES = { 404: 'token' } as const;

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

type FetchedByAnother = TimeSpan & { readonly isUnsure?: boolean; readonly since?: number };

const around = (time: number): NonNullable<ArrivedMessage['cameAt']> => ({ from: time, to: time });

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

/**
 * Whether a chat is given by its name, or in Slack by the person in it. It can be written to that way, but what comes from
 * it only has its ID.
 */
function isGivenByName(kind: string, target: string): boolean {
  if (/^https?:\/\//i.test(target)) return false;
  return kind === 'telegram' ? target.trim().startsWith('@') : kind === 'slack' && !/^[CDG][A-Z\d]+$/.test(target.trim());
}

/** Whether it stands for the chat with a person, which gets its ID with the first message. */
const isSlackPerson = (target: string): boolean => /^(?:@|[A-Z][A-Z\d]+$)/.test(target.trim());

/** A chat as the user has given it. */
const givenTarget = ({ target, givenAs }: Pick<ChannelProfile, 'target' | 'givenAs'>): string => givenAs ?? target;

const EXTERNAL_URL_SECRET_REF_RE =/(?:^|[\s=,;:'"])(?:(?!(?:https?|ircs):\/\/)[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;
const UNRESOLVED_SECRET_REF_RE = /(?:^|[\s=,;:'"])(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;
const URL_SECRET_KEYS = new Set(['NTFY_SERVER_URL', 'HOME_ASSISTANT_URL', 'HOMEASSISTANT_URL', 'HA_URL', 'TEAMS_SERVICE_URL', 'IRC_SERVER_URL', 'channels.target.origin:teams', 'channels.target.origin:irc']);

function isUnresolvedSecretRef(value: string, isUrlKey = false): boolean {
  if (/[\r\n\0]/.test(value)) return true;
  return isUrlKey ? EXTERNAL_URL_SECRET_REF_RE.test(value) : UNRESOLVED_SECRET_REF_RE.test(value);
}

const notReadFromManager = (key: string): Error => new Error(`${key} is only a reference to where it is kept, such as in a password manager, and could not be read there. Put the reference right or enter what it stands for.`);

const noAppSecret = (): Error => new Error(noneSaved('app secret for WhatsApp', 'WHATSAPP_APP_SECRET'));

const CHANNEL_IS_GONE = 'This channel no longer exists.';

const TRIED_AGAIN = 'GoodVibes tries again by itself.';

/** Why nothing comes from a channel, in whole sentences. */
function troubleText(why: string, isTriedAgain: boolean): string {
  const text = asSentence(why);
  return isTriedAgain && !text.endsWith(TRIED_AGAIN) ? `${text} ${TRIED_AGAIN}` : text;
}

const switchedOff = ({ label }: { readonly label: string }): Error => new Error(`The channel "${label}" is switched off.`);

const NOT_A_TELEGRAM_TOKEN = 'The saved Telegram token is not one. BotFather gives it out as a number, a colon and a long word.';

function assertValidTelegramToken(token: string): string {
  const clean = token.trim();
  if (!TELEGRAM_TOKEN_RE.test(clean)) throw new Error(NOT_A_TELEGRAM_TOKEN);
  return clean;
}

/** The ID of the bot, which its token begins with. */
const telegramBotOf = (token: string): string => token.slice(0, token.indexOf(':'));

function updateIdOf(update: unknown): number | undefined {
  return UpdateSchema.safeParse(update).data?.update_id;
}

/** The album a message belongs to; none for any other. */
function albumOf(update: unknown): string | undefined {
  const message = AlbumUpdateSchema.safeParse(update).data?.message;
  return message && `${message.chat.id}:${message.media_group_id}`;
}

/** The messages one by one, and those of an album together. */
function inAlbums(updates: readonly unknown[]): unknown[][] {
  const albums: unknown[][] = [];
  for (const update of updates) {
    const last = albums.at(-1);
    const album = albumOf(update);
    if (last && album !== undefined && albumOf(last[0]) === album) last.push(update);
    else albums.push([update]);
  }
  return albums;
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

/** What must not show in an error of a channel. */
const secretsOf = ({ target }: ChannelProfile, token: string | undefined): string[] => [
  ...extractTargetSecrets(target),
  ...(token && token.length >= 4 ? [token] : []),
];

/** What others could write there with. The ID or the name of a channel is none. */
function extractTargetSecrets(target: string): string[] {
  const trimmed = target.trim();
  const secrets: string[] = [];
  if (/^https?:\/\//i.test(trimmed)) {
    secrets.push(trimmed);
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
      // Hidden as well, `webhook` in an address would leave a hole in "The webhook refused it", and the first `hooks` of
      // `https://hooks.example.com/hooks/…` one in the name of the server, which may be read.
      const hide = (part: string): void => { if (part.length >= 4 && !isOwnWord(part) && !u.host.includes(part.toLowerCase())) secrets.push(part); };
      for (let i = Math.max(0, startIdx); i < segments.length; i += 1) {
        const seg = segments[i]!;
        hide(seg);
        try {
          const decoded = decodeURIComponent(seg);
          if (decoded !== seg) hide(decoded);
        } catch {
          // ignore malformed percent encoding
        }
      }
      for (const [, val] of u.searchParams) hide(val);
      if (u.search.length > 1) {
        for (const part of u.search.slice(1).split('&')) {
          const eqIdx = part.indexOf('=');
          hide(eqIdx === -1 ? part : part.slice(eqIdx + 1));
        }
      }
    } catch {
      // best-effort URL secret extraction
    }
  }
  return secrets;
}

/** Hides what GoodVibes itself sends a channel's messages with: the address and `ownSecrets`. */
function maskChannelTarget(target: string, ownSecrets: readonly string[] = []): string {
  const trimmed = target.trim();
  if (/^(?:https?|wss?):\/\/\S+$/i.test(trimmed)) return maskSingleChannelUrl(trimmed);
  const maskedUrls = target.replace(/(?:https?|wss?):\/\/[^\s"'<>)\]}]+/gi, (match) => {
    const trailing = match.match(/[.,;:!?]+$/)?.[0] ?? '';
    const candidate = trailing ? match.slice(0, -trailing.length) : match;
    return `${maskSingleChannelUrl(candidate)}${trailing}`;
  });
  return redactKnownValues(maskedUrls, ownSecrets)
    .replace(/(https?:\/\/hooks\.slack\.com\/services\/)[^\s]+/gi, '$1[REDACTED_WEBHOOK]')
    .replace(/(https?:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/)[^\s]+/gi, '$1[REDACTED_WEBHOOK]')
    .replace(/(\/bot|\bbot)\d{6,}(?::|%3A)[A-Za-z0-9_-]{20,}/gi, '$1[REDACTED_BOT_TOKEN]')
    .replace(/(?<![A-Za-z0-9])\d{6,}(?::|%3A)[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/gi, '[REDACTED_BOT_TOKEN]');
}

/** An error of a channel as a person reads it: what is hidden in it is left out. */
const shownError = (text: string, ownSecrets: readonly string[] = []): string =>
  maskChannelTarget(text, ownSecrets).replace(/\[REDACTED(?:_[A-Z]+)*\]/g, '…');

function isMaskedChannelTarget(raw: string): boolean {
  return /\[REDACTED(?:_WEBHOOK|_BOT_TOKEN)?\]/.test(raw);
}

function isSecretUrlChannelTarget(kind: ChannelKind, validatedTarget: string): boolean {
  return kind === 'ntfy' || kind === 'webhook' || kind === 'teams' || kind === 'mattermost' || /^https?:\/\//i.test(validatedTarget);
}

function requiresHttpsUrlTarget(kind: ChannelKind): boolean {
  return kind === 'slack' || kind === 'discord' || kind === 'telegram' || kind === 'teams';
}

const NOT_DISCORD_CHANNEL = 'The ID of a Discord channel is a long number. A right click on the channel copies it, once Developer Mode is on in the settings of Discord.';
const NOT_TELEGRAM_CHAT = 'The ID of a chat in Telegram is a number, with a minus in front of it for a group or a channel. A public group or channel can also be given by its name, such as @my_channel.';
const NOT_SLACK_CHANNEL = 'The ID of a Slack channel is one word, such as C0123456789. Slack shows it in the details of the channel. A public channel can also be given by its name, such as #general.';

/** The ID of a Discord channel, which becomes a part of the address messages are sent to. */
function discordChannelId(target: string): string {
  const id = target.trim();
  if (!/^\d{1,32}$/.test(id)) throw new Error(NOT_DISCORD_CHANNEL);
  return id;
}

/** The chat, and after a colon the accounts that may write there. */
function telegramChat(target: string): string {
  if (/^(?:bot)?\d{6,}:[\w-]{30,}$/i.test(target)) {
    throw new Error('That is the token of a bot, which belongs to the sign-in for Telegram. Here goes the ID of the chat.');
  }
  if (!/^(?:-?[1-9]\d{0,15}|@[a-z]\w*)$/i.test(parseTelegramTarget(target).chatId)) throw new Error(NOT_TELEGRAM_CHAT);
  return target;
}

/** Slack takes the ID of a channel, a chat or a person as well as the name of a channel, in any script. */
function slackChannel(target: string): string {
  if (!/^[#@]?[\p{L}\p{M}\p{N}_.-]+$/u.test(target)) throw new Error(NOT_SLACK_CHANNEL);
  return target;
}

/** Links that open a chat for a person. Whatever is sent there is lost without a word. */
const LINKS_TO_CHATS: Readonly<Partial<Record<ChannelKind, readonly [RegExp, string]>>> = {
  discord: [/^https:\/\/(?:\w+\.)?discord(?:app)?\.com\/channels(?:\/|$)/i, NOT_DISCORD_CHANNEL],
  slack: [/^https:\/\/(?:(?!hooks\.)[\w-]+\.)*slack\.com(?:\/|$)/i, NOT_SLACK_CHANNEL],
  telegram: [/^https:\/\/(?:t\.me|telegram\.me|web\.telegram\.org)(?:\/|$)/i, NOT_TELEGRAM_CHAT],
};

/** The service of Home Assistant that shows a notification, as a part of its address. */
function homeNotificationPath(target: string): string {
  const name = target.trim();
  if (name === 'persistent_notification' || name === 'persistent_notification.create') return 'persistent_notification/create';
  const service = name.replace(/^notify\./, '');
  if (!/^[a-z0-9_]+$/.test(service)) {
    throw new Error('The name of a notification in Home Assistant has only small letters, digits and underscores, such as notify.mobile_app_my_phone.');
  }
  return `notify/${service}`;
}

function validateChannelTarget(kind: ChannelKind, raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('Say which channel it is.');
  if (isExtendedChannelKind(kind)) return validateExtendedChannelTarget(kind, trimmed);
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
  if (kind === 'whatsapp') {
    const parts = hasScheme ? [] : trimmed.split(':');
    const phoneId = parts[0]?.trim();
    const sender = parts[1]?.trim();
    if (parts.length !== 2 || !phoneId || !sender) {
      throw new Error('Write the ID of your WhatsApp number, a colon and the phone number that may write to it, or * for any number.');
    }
    return `${whatsAppNumberId(phoneId)}:${sender}`;
  }
  if (kind === 'homeassistant') {
    if (hasScheme) {
      throw new Error('Write the name of the notification in Home Assistant, such as persistent_notification or notify.mobile_app_my_phone, not an address.');
    }
    homeNotificationPath(trimmed);
    return trimmed;
  }
  const looksLikeUrl = kind === 'webhook' || kind === 'ntfy' || hasScheme;
  if (looksLikeUrl) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error('That is no address. It begins with https://.');
    }
    if (requiresHttpsUrlTarget(kind)) {
      if (parsed.protocol !== 'https:') {
        throw new Error('This address has to begin with https://.');
      }
    } else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('This address has to begin with https:// or http://.');
    }
    if (parsed.username || parsed.password) {
      throw new Error('This address has a name or password in it. Leave them out.');
    }
    if (isCloudMetadataHost(parsed.hostname)) throw new CloudAddressError(parsed.hostname);
    const [link, sentence] = LINKS_TO_CHATS[kind] ?? [];
    if (link?.test(parsed.toString())) throw new Error(sentence);
    return parsed.toString();
  }
  if (kind === 'discord') return discordChannelId(trimmed);
  return kind === 'telegram' ? telegramChat(trimmed) : slackChannel(trimmed);
}

export class ChannelManager implements MessageTaker {
  readonly offsets: DurableChannelOffsetStore;
  readonly delegatedReviews: DelegatedTelegramReviewQueue;
  readonly dlq: ChannelDeadLetterStore;
  readonly dedup: InboundMessageDedup;
  private readonly waiting: WaitingMessages;
  private readonly heard: HeardChannels;
  readonly health: ChannelHealthWatcher;
  readonly haChat: HomeAssistantChatRuntime;

  private disposed = false;
  /** Nothing is on its way any more, and nothing more is kept. */
  private isClosed = false;
  private readonly slackSockets = new Map<string, SlackSocketModeClient>();
  private readonly discordGateways = new Map<string, DiscordGatewayClient>();
  private readonly ntfySubscribers = new Map<string, NtfySubscriber>();
  /** What was written on Slack and Discord while nothing listened, by the channel. */
  private readonly missed = new Map<string, MissedMessages>();
  /** Why nothing comes from a channel that is listened to, or should be, in whole sentences. */
  private readonly troubles = new Map<string, string>();
  /** The channels of which another one is being told that they don't work. */
  private readonly telling = new Set<string>();
  /** The last text of each channel that is being sent; the next one waits for it. */
  private readonly sending = new Map<string, Promise<void>>();
  /** The messages that a service has not answered yet. */
  private readonly asking = new Set<Promise<void>>();
  /** GoodVibes ends. */
  private readonly end = new AbortController();
  /** The answer of Slack, or nothing when it can't be asked. */
  private readonly askSlack = async (request: string): Promise<unknown> => {
    const token = await this.lookupSecretAsync('SLACK_BOT_TOKEN');
    if (!token) return undefined;
    return (await this.callService('GET', `https://slack.com/api/${request}`, { headers: { authorization: `Bearer ${token}` }, signal: this.end.signal })).json();
  };
  private readonly slackNames = new SlackNames(this.askSlack);
  /** For each channel with a connection to Slack, what it does once the ID of its chat is known. */
  private readonly onChatKnown = new Map<string, () => void>();
  private readonly slackStartGen = new Map<string, number>();
  private readonly discordStartGen = new Map<string, number>();
  private readonly ntfyStartGen = new Map<string, number>();
  private readonly telegramPollTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly telegramPollControllers = new Map<string, AbortController>();
  private readonly telegramPollGen = new Map<string, number>();
  private readonly telegramPollInFlight = new Set<string>();
  /** The channels that are polled again and again. */
  private readonly telegramPolling = new Set<string>();
  private readonly telegramLoops = new Map<string, {
    /** Telegram has answered, which one request finds out for all of them. */
    worksAgain(): void;
    /** The next request doesn't wait for its time. */
    askNow(): void;
  }>();
  private readonly telegramTurn = new TelegramTurn();
  private readonly earlierFetches = new EarlierFetches();
  private readonly telegramNumbers = new Map<string, TelegramNumbers>();
  private readonly telegramSends: TelegramSends;
  /** What has been heard from Telegram; 'unknown' when another machine has asked since, undefined when nobody has since the start. */
  private telegramHeard: HeardUpTo | 'unknown' | undefined;
  /** When this installation was updated from 4.4.0 or an earlier version. */
  private readonly updatedAt: number;
  /** When Telegram was asked last, if all that came since then has come here. */
  private telegramAskedAt = 0;
  /** How much later it is by the clock of Telegram than here. */
  private telegramAheadMs = 0;
  /** From when on a request may wait at Telegram again, by the clock of `performance`. */
  private telegramWaitsFrom = 0;
  /** The last request that waited there was cut off. */
  private isTelegramWaitCut = false;
  /** Another machine takes over in a moment. */
  private isHandingOver = false;
  private takingKept: Promise<boolean> | undefined;
  private readonly dlqReplayInFlight = new Set<string>();
  /** Something about the channels has changed that a screen shows. */
  onChanged: (() => void) | undefined;
  /** The user has set up, changed or removed a channel. */
  onSetUp: (() => void) | undefined;
  /** From the start of the module on, a channel that is saved begins to listen by itself. */
  private isRunning = false;
  /** The last attempt of each channel to begin to listen; the next one waits for it. */
  private readonly beginning = new Map<string, Promise<boolean>>();
  private readonly retries = new Map<string, ReturnType<typeof setTimeout>>();
  /** The connections that are not there yet. */
  private readonly connecting = new Set<object>();
  /** The Slack and Discord channels whose connection has neither opened nor failed since it was begun. */
  private readonly opening = new Set<string>();
  /** The bot of the token that was read last. */
  private telegramBotId: string | undefined;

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
       * Vault-only async secret resolver that MUST NEVER read `process.env`: what is saved comes before what is set there.
       */
      readonly vaultSecretResolverAsync?: ((key: string) => Promise<string | undefined>) | undefined;
      /** What is known of a key that another password manager keeps, without waiting for that one. */
      readonly outsideKey?: ((key: string) => OutsideKey | undefined) | undefined;
      readonly secretStore?: ChannelSecretStorePort | undefined;
      readonly fetchImpl?: typeof fetch | undefined;
      readonly dnsLookupFn?: DnsLookupFn | undefined;
      readonly ircTransport?: IrcTransportFn | undefined;
      readonly webSocketFactory?: ((url: string) => WebSocket) | undefined;
      /** The channels the user lets GoodVibes write to by itself, the best one for a word about another channel first. */
      readonly writesByItselfTo?: (() => readonly string[]) | undefined;
      readonly onHomeAssistantTurn?: ((ctx: { readonly conversationId: string; readonly deviceId: string; readonly area?: string | undefined; readonly text: string }) => Promise<string> | string) | undefined;
      readonly resolveHomeAssistantBaseUrl?: (() => string | undefined) | undefined;
      readonly taintLedger?: UntrustedContentLedger | undefined;
      readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
      readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
    } & ChannelInboundPort,
  ) {
    runSchemaMigrations(this.db, 'mod-channels-profiles', MOD_CHANNELS_PROFILES_MIGRATIONS, {
      allowBaselineChecksumAdoption: true,
    });
    this.updatedAt = this.db.query<{ at: number }, []>(
      "SELECT applied_at AS at FROM schema_migrations WHERE namespace = 'mod-channels-profiles' AND version = 5",
    ).get()?.at ?? 0;
    this.offsets = new DurableChannelOffsetStore(this.db);
    this.telegramSends = new TelegramSends(this.db, this.offsets);
    this.delegatedReviews = new DelegatedTelegramReviewQueue(this.db);
    this.dlq = new ChannelDeadLetterStore(this.db);
    this.dedup = new InboundMessageDedup(this.db);
    this.waiting = new WaitingMessages(this.db);
    this.heard = new HeardChannels(this.db);
    this.health = new ChannelHealthWatcher(this.db);
    this.haChat = new HomeAssistantChatRuntime({
      onTurn: this.options?.onHomeAssistantTurn,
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

  private async resolveExternalRefOrThrow(key: string, candidate: string): Promise<string> {
    const isUrlKey = URL_SECRET_KEYS.has(key);
    if (!isUnresolvedSecretRef(candidate, isUrlKey)) return candidate;
    const asyncResolver = this.options?.secretResolverAsync ?? this.options?.vaultSecretResolverAsync;
    if (asyncResolver && !/[\r\n\0]/.test(candidate)) {
      // What is no name of a saved value either is refused there with a sentence about names
      const resolvedRef = (await asyncResolver(candidate).catch(() => undefined))?.trim();
      if (resolvedRef && !isUnresolvedSecretRef(resolvedRef, isUrlKey)) {
        return resolvedRef;
      }
    }
    throw this.notGiven(key);
  }

  /** What is entered under this name only says where it is kept, and it can't be read there. */
  private notGiven(key: string): Error {
    const kept = this.options?.outsideKey?.(key);
    return kept && kept.value === undefined ? new Error(whyNotRead(key, kept)) : notReadFromManager(key);
  }

  private async lookupVaultSecretAsync(key: string): Promise<string | undefined> {
    const { vaultSecretResolverAsync, secretStore } = this.options ?? {};
    if (vaultSecretResolverAsync) {
      const resolved = (await vaultSecretResolverAsync(key))?.trim();
      if (resolved) {
        return this.resolveExternalRefOrThrow(key, resolved);
      }
      // What was entered last would be passed over without a word, and something older used instead.
      if (resolved === undefined && secretStore?.has?.(key)) throw this.notGiven(key);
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
    const { secretResolverAsync } = this.options ?? {};
    if (secretResolverAsync) {
      const resolved = (await secretResolverAsync(key))?.trim();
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
        throw this.notGiven(key);
      }
      return syncVal;
    }
    return this.lookupSecretAsync(key);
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

  /** A try to reach a channel has failed. When that lasts, the user is told in another one. */
  private noteFailure({ id, label }: Pick<ChannelProfile, 'id' | 'label'>, reason: string, how?: FailedTry): void {
    const fault = this.health.recordFailure(id, reason, how);
    if (!fault || this.telling.has(id)) return;
    const { tries, lastError } = fault;
    this.telling.add(id);
    void this.tellElsewhere(id, `The channel "${label}" doesn't work${tries === 1 ? ':' : ` after ${tries} tries. The last time:`} ${asSentence(lastError)}`).then((isTold) => {
      const now = isTold && !this.disposed ? this.health.get(id) : null;
      if (now?.healthy === false) this.health.noteTold(id);
      else if (now) this.tellWorksAgain(id, label);
    }).catch(() => {}).finally(() => { this.telling.delete(id); });
  }

  private noteSuccess({ id, label }: Pick<ChannelProfile, 'id' | 'label'>): void {
    if (this.health.recordSuccess(id)) this.tellWorksAgain(id, label);
  }

  private tellWorksAgain(id: string, label: string): void {
    void this.tellElsewhere(id, `The channel "${label}" works again.`).catch(() => {});
  }

  /** Says something about a channel in the first one that takes it of those GoodVibes may write to by itself. False when none does. */
  private async tellElsewhere(about: string, text: string): Promise<boolean> {
    const others = (this.options?.writesByItselfTo?.() ?? []).filter((id) => {
      const other = id === about ? undefined : this.readableProfile(id);
      return other?.enabled === true && this.isOutboundCapableProfile(other);
    });
    for (const id of others) {
      const isThere = await this.send(id, text, { skipDlq: true, isNotice: true }).then(({ delivered }) => delivered, () => false);
      if (isThere) return true;
    }
    return false;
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
    const id = input.id !== undefined ? validateChannelId(input.id) : `ch_${randomUUID().slice(0, 10)}`;
    const label = input.label.trim();
    if (!label) throw new Error('Give the channel a name.');
    const enabled = input.enabled ?? true;
    const saved = this.readProfileRow(id);
    const readable = this.readableProfile(id);
    /** When its address can't be read, all the rest of it is still there. */
    const existing = saved ? this.toProfile(saved, readable ? givenTarget(readable) : saved.target) : undefined;

    const rawInputTarget = input.target?.trim();
    const preserveExistingTarget =
      rawInputTarget === undefined
      || rawInputTarget.length === 0
      || isMaskedChannelTarget(rawInputTarget);
    /** Something else of it is changed, and its address stays to be entered. */
    const staysWithoutAddress = preserveExistingTarget && existing !== undefined && isMaskedChannelTarget(existing.target);

    let validatedTarget: string;
    if (preserveExistingTarget) {
      if (!existing || (staysWithoutAddress && (rawInputTarget || existing.kind !== input.kind))) {
        throw new Error(
          rawInputTarget && isMaskedChannelTarget(rawInputTarget)
            ? 'The secret part of this address is hidden. Enter the whole address.'
            : 'Say which channel it is.',
        );
      }
      validatedTarget = existing.kind === input.kind
        ? existing.target
        : validateChannelTarget(input.kind, existing.target);
    } else {
      validatedTarget = validateChannelTarget(input.kind, rawInputTarget);
    }

    const maskedTarget = staysWithoutAddress ? validatedTarget : maskChannelTarget(validatedTarget);
    const nextProjectId: string | null =
      input.projectId === undefined
        ? (existing?.projectId ?? null)
        : (input.projectId === null || input.projectId.trim().length === 0
            ? null
            : input.projectId.trim().slice(0, 128));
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

    if (!enabled || pointsElsewhere) {
      this.endListening(id);
      this.heard.forget(id);
    }
    const secretStore = this.options?.secretStore;
    let persistedTarget = validatedTarget;
    if (secretStore && !staysWithoutAddress) {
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
        chat_id = CASE WHEN kind = excluded.kind AND target = excluded.target THEN chat_id END,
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
    this.noteTurned(id);
    this.changed();
    if (enabled && this.isRunning) void this.listen(id);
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

  private endListening(id: string): void {
    this.stopSlackSocketMode(id, { persistStopped: false });
    this.stopDiscordGateway(id, { persistStopped: false });
    this.stopNtfySubscriber(id, { persistStopped: false });
    this.stopTelegramPolling(id, { persistStopped: false });
    this.endRetry(id);
    this.troubles.delete(id);
  }

  /** The channels, or only `id`, as the other machines of the group get them. */
  sharedChannels(id?: string): Map<string, SharedChannel> {
    return new Map(this.db.query<ProfileRow & { readonly listener_enabled: number | null }, [string | null]>(
      `SELECT ${PROFILE_COLUMNS}, listener_enabled FROM mod_channel_profiles WHERE id = coalesce(?1, id)`,
    ).all(id ?? null).map((row) => [row.id, {
      kind: row.kind,
      label: row.label,
      target: row.target,
      ...(row.chat_id ? { chatId: row.chat_id } : {}),
      enabled: row.enabled === 1,
      projectId: row.project_id,
      allowedSenderIds: row.allowed_sender_ids_json,
      quarantineNonOwner: row.quarantine_non_owner === 1,
      accountCode: row.account_code,
      isListenedTo: row.listener_enabled === null ? null : row.listener_enabled === 1,
      createdAt: row.created_at,
    }]));
  }

  /** Stores a channel that was set up or changed on another machine. */
  putShared(id: string, channel: SharedChannel): SharedPut {
    const address = this.options?.secretStore?.get(`channels.target.${id}`);
    if (isMaskedChannelTarget(channel.target) && address === undefined) return 'later';
    const isSamePlace = (other: string): boolean => {
      const profile = this.readableProfile(other);
      return profile?.kind === channel.kind && givenTarget(profile) === (address ?? channel.target);
    };
    const before = this.sharedChannels();
    if ([...before.keys()].some((other) => other !== id && isSamePlace(other))) return 'declined';
    const was = before.get(id);
    const leadsElsewhere = was !== undefined && (was.kind !== channel.kind || was.target !== channel.target);
    // The other machine may not have learned yet which chat the name stands for.
    const chatId = channel.chatId ?? (leadsElsewhere ? undefined : was?.chatId);
    this.db.query(
      `INSERT INTO mod_channel_profiles
        (id, kind, label, target, chat_id, enabled, project_id, allowed_sender_ids_json, quarantine_non_owner, account_code, listener_enabled, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, label = excluded.label, target = excluded.target, chat_id = excluded.chat_id, enabled = excluded.enabled,
          project_id = excluded.project_id, allowed_sender_ids_json = excluded.allowed_sender_ids_json,
          quarantine_non_owner = excluded.quarantine_non_owner, account_code = excluded.account_code, listener_enabled = excluded.listener_enabled`,
    ).run(
      id, channel.kind, channel.label, channel.target, chatId ?? null, channel.enabled ? 1 : 0, channel.projectId, channel.allowedSenderIds,
      channel.quarantineNonOwner ? 1 : 0, channel.accountCode, channel.isListenedTo === null ? null : channel.isListenedTo ? 1 : 0, channel.createdAt,
    );
    if (leadsElsewhere || (was?.chatId && was.chatId !== chatId)) this.heard.forget(id);
    this.noteTurned(id);
    if (leadsElsewhere || !this.isListenerWanted(id)) this.endListening(id);
    else if (chatId !== was?.chatId) this.onChatKnown.get(id)?.();
    this.changed();
    if (this.isRunning) void this.listen(id);
    return 'put';
  }

  removeProfile(id: string): boolean {
    this.endListening(id);
    const secretStore = this.options?.secretStore;
    const deletedSecret = secretStore ? secretStore.delete(`channels.target.${id}`) : false;
    const deletedRow = this.db.query('DELETE FROM mod_channel_profiles WHERE id = ?').run(id).changes > 0;
    this.dlq.deleteByChannel(id);
    this.dedup.deleteByChannel(id);
    this.waiting.removeOf(id);
    this.delegatedReviews.deleteByChannel(id);
    this.offsets.deleteOffset(id);
    this.telegramSends.deleteByChannel(id);
    this.health.deleteByChannel(id);
    this.db.query('DELETE FROM mod_channel_messages WHERE channel_id = ?').run(id);
    this.changed();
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
      ...(r.project_id ? { projectId: this.options?.projectHere?.(r.project_id) ?? r.project_id } : {}),
      listenerActive: this.isListenerActive(r.id),
      ...(allowedSenderIds ? { allowedSenderIds } : {}),
      quarantineNonOwner: r.quarantine_non_owner === 1,
      ...(accountRequired ? { accountRequired } : {}),
      ...(accountRequired && r.account_code ? { accountCode: r.account_code } : {}),
      createdAt: r.created_at,
    };
  }

  /** The secrets a channel can't listen or answer without, as far as they are not saved. */
  private missingSecrets(kind: string, target: string): string[] {
    if (/^https?:\/\//i.test(target)) return [];
    const has = (key: string): boolean => {
      try {
        return this.lookupSecret(key) !== undefined || this.options?.secretStore?.has?.(key) === true;
      } catch {
        // It is saved and can't be read now.
        return true;
      }
    };
    switch (kind) {
      case 'telegram': return has('TELEGRAM_BOT_TOKEN') ? [] : ['TELEGRAM_BOT_TOKEN'];
      case 'discord': return has('DISCORD_BOT_TOKEN') ? [] : ['DISCORD_BOT_TOKEN'];
      case 'slack': return [
        // With the signing secret Slack can send the messages here by itself.
        ...(has('SLACK_APP_TOKEN') || has('SLACK_SIGNING_SECRET') || has('slack.signingSecret') ? [] : ['SLACK_APP_TOKEN']),
        ...(has('SLACK_BOT_TOKEN') ? [] : ['SLACK_BOT_TOKEN']),
      ];
      default: return [];
    }
  }

  /** The channel that an agent names, or what to tell it when that is not one of them. */
  channelCalled(name: string): NamedChannel | string {
    const rows = this.db.query<Omit<NamedChannel, 'enabled'> & { readonly enabled: number }, []>('SELECT id, kind, label, enabled FROM mod_channel_profiles ORDER BY created_at, id').all();
    return channelNamed(rows.map((row) => ({ ...row, enabled: row.enabled === 1 })), name);
  }

  private named(id: string): { readonly id: string; readonly label: string } {
    return { id, label: this.readProfileRow(id)?.label ?? id };
  }

  private getRawProfile(id: string): ChannelProfile | undefined {
    const r = this.readProfileRow(id);
    if (!r) return undefined;
    const secretTarget = this.options?.secretStore?.get(`channels.target.${r.id}`);
    if (secretTarget === undefined && isMaskedChannelTarget(r.target)) {
      throw new Error(`The secret address of the channel "${r.label}" is no longer saved. Enter it again.`);
    }
    const given = secretTarget ?? r.target;
    if (!r.chat_id) return this.toProfile(r, given);
    // Behind the chat in Telegram can stand the accounts that may write there.
    return { ...this.toProfile(r, r.kind === 'telegram' ? given.replace(/^[^:]*/, r.chat_id) : r.chat_id), givenAs: given };
  }

  /**
   * The service has said which chat the name stands for that the user has given. What is written there arrives from now on,
   * and in Slack also what came after the message of GoodVibes at `position`, which brought the ID.
   */
  private knowChat(channelId: string, chatId: string, position?: string): void {
    const row = this.disposed ? null : this.readProfileRow(channelId);
    if (!row || row.chat_id === chatId || !isGivenByName(row.kind, row.target)) return;
    this.db.query('UPDATE mod_channel_profiles SET chat_id = ? WHERE id = ?').run(chatId, channelId);
    // Another chat has that name now.
    if (row.chat_id) this.heard.forget(channelId);
    if (position !== undefined) this.heard.keep(channelId, { position });
    this.changed();
    const hear = this.onChatKnown.get(channelId);
    if (hear) hear();
    else if (this.isRunning) void this.listen(channelId);
  }

  /** What comes from a Telegram group with a name can be for a channel that has only that name. */
  private knowTelegramChat(name: string, chatId: string): void {
    const rows = this.db.query<ProfileRow, []>(`SELECT ${PROFILE_COLUMNS} FROM mod_channel_profiles WHERE kind = 'telegram' AND target LIKE '@%'`).all();
    for (const { id, target, chat_id } of rows) {
      const isSame = parseTelegramTarget(target).chatId.toLowerCase() === `@${name.toLowerCase()}`;
      // A person can give up the name, and then somebody else can have it.
      if (isSame && (chat_id === null || chatId.startsWith('-'))) this.knowChat(id, chatId);
    }
  }

  /** Asks Slack which channel has this name. Without the permission for that, the first message of GoodVibes there tells it. */
  private async findSlackChat({ id, target }: ChannelProfile): Promise<void> {
    if (isSlackPerson(target)) return;
    const name = target.trim().replace(/^#/, '').toLowerCase();
    for (let cursor: string | undefined = ''; cursor !== undefined;) {
      const page = SlackChannelsSchema.safeParse(
        await this.askSlack(`conversations.list?limit=1000&exclude_archived=true${cursor && `&cursor=${encodeURIComponent(cursor)}`}`),
      ).data;
      const found = page?.channels.find((channel) => channel.name.toLowerCase() === name);
      if (found) return this.knowChat(id, found.id);
      cursor = page?.response_metadata?.next_cursor || undefined;
    }
  }

  /** What leads to the channel is saved apart from it, and is no longer there. */
  private isAddressMissing({ id, target }: ProfileRow): boolean {
    if (!isMaskedChannelTarget(target)) return false;
    try {
      return this.options?.secretStore?.get(`channels.target.${id}`) === undefined;
    } catch {
      // It is saved and can't be read now.
      return false;
    }
  }

  isListenerActive(channelId: string): boolean {
    if (this.telegramPolling.has(channelId)) return true;
    const connection = this.connectionOf(channelId);
    return connection !== undefined && !this.connecting.has(connection);
  }

  /** Whether the connection to a channel was begun and has neither opened nor failed yet. */
  isListenerConnecting(channelId: string): boolean {
    const connection = this.connectionOf(channelId);
    return connection !== undefined && !this.troubles.has(channelId) && (this.connecting.has(connection) || this.opening.has(channelId));
  }

  /** What listens to a channel, also when it is still connecting. */
  private connectionOf(channelId: string): SlackSocketModeClient | DiscordGatewayClient | NtfySubscriber | undefined {
    return this.slackSockets.get(channelId) ?? this.discordGateways.get(channelId) ?? this.ntfySubscribers.get(channelId);
  }

  private changed(): void {
    this.options?.sharing?.placesChanged();
    this.onSetUp?.();
    this.onChanged?.();
  }

  getProfile(id: string): ChannelProfile | undefined {
    const r = this.readProfileRow(id);
    return r ? this.toProfile(r, maskChannelTarget(r.target)) : undefined;
  }

  listProfiles(): ChannelProfile[] {
    return this.db
      .query<ProfileRow, []>(`SELECT ${PROFILE_COLUMNS} FROM mod_channel_profiles ORDER BY created_at DESC`)
      .all()
      .map((r) => {
        const missingSecrets = r.enabled === 1 ? this.missingSecrets(r.kind, r.target) : [];
        const missedProblem = [this.missed.get(r.id)?.problem, this.heard.leftOutText(r.id)].filter((text) => text !== undefined).join(' ');
        const isAddressMissing = this.isAddressMissing(r);
        const listenProblem = r.enabled === 1 && missingSecrets.length === 0 && !isAddressMissing ? this.troubles.get(r.id) ?? this.nameProblem(r) : undefined;
        return {
          ...this.toProfile(r, maskChannelTarget(r.target)),
          listenerBegun: this.isListenerActive(r.id) || this.connectionOf(r.id) !== undefined || this.retries.has(r.id),
          listenerConnecting: this.isListenerConnecting(r.id),
          ...(missingSecrets.length > 0 ? { missingSecrets } : {}),
          ...(isAddressMissing ? { isAddressMissing } : {}),
          ...(listenProblem ? { listenProblem } : {}),
          ...(missedProblem ? { missedProblem } : {}),
        };
      });
  }

  /** Why nothing comes from a chat that the user has given by its name, though GoodVibes listens to its service. */
  private nameProblem({ id, kind, target, chat_id }: ProfileRow): string | undefined {
    if (!isGivenByName(kind, target) || !this.isListenerWanted(id)) return undefined;
    if (chat_id) {
      const place = placeOf(kind, chat_id, this.telegramBotId);
      const other = this.listening().find((each) => each.place === place);
      return other && other.id !== id ? `What you write there arrives through the channel "${this.named(other.id).label}", which leads to the same chat.` : undefined;
    }
    if (kind !== 'slack' || this.isListenerConnecting(id)) return undefined;
    return isSlackPerson(target)
      ? 'GoodVibes only sends there so far. What you write arrives once one of you has sent a first message there.'
      : 'GoodVibes only sends there so far. What you write arrives once it has sent a first message there, or once the Slack app has the permission channels:read.';
  }

  /** Make a new one-time code for the user's own account on this channel. It replaces an earlier one. */
  createAccountCode(channelId: string): { readonly channelId: string; readonly code: string } {
    const r = this.readProfileRow(channelId);
    if (!r) throw new Error(CHANNEL_IS_GONE);
    if (!isAccountRequired(r.kind, r.target)) {
      throw new Error(`Channel "${r.label}" needs no code: codes are for Slack and Discord channels, and for WhatsApp channels that accept any number.`);
    }
    const code = newAccountCode();
    this.db.query('UPDATE mod_channel_profiles SET account_code = ? WHERE id = ?').run(code, channelId);
    this.changed();
    return { channelId, code };
  }

  private setListenerEnabledFlag(channelId: string, enabled: boolean): void {
    if (!enabled) {
      this.troubles.delete(channelId);
      this.endRetry(channelId);
    }
    try {
      this.db.query('UPDATE mod_channel_profiles SET listener_enabled = ? WHERE id = ?').run(enabled ? 1 : 0, channelId);
      this.noteTurned(channelId);
      this.changed();
    } catch {
      // Ignore if profile was deleted or db is closing
    }
  }

  /** What is written in a chat while the user has it stopped is not for GoodVibes. Slack, Discord and ntfy begin anew after that. */
  private noteTurned(channelId: string): void {
    if (!this.disposed && this.readProfileRow(channelId)?.kind === 'telegram') this.heard.turned(channelId, !this.isListenerWanted(channelId));
  }

  private setTelegramBot(token: string): string {
    const botId = telegramBotOf(token);
    if (botId !== this.telegramBotId) {
      this.telegramBotId = botId;
      this.earlierFetches.clear();
      this.options?.sharing?.placesChanged();
    }
    return botId;
  }

  /** The channels messages arrive from by themselves, with the place of each. */
  listening(): { readonly id: string; readonly place: string }[] {
    if (this.disposed) return [];
    const rows = this.db.query<{ id: string; kind: string; target: string; chat_id: string | null; listener_enabled: number | null }, []>(
      `SELECT id, kind, target, chat_id, listener_enabled FROM mod_channel_profiles
        WHERE enabled = 1 AND listener_enabled IS NOT 0 ORDER BY chat_id IS NOT NULL, created_at, id`,
    ).all();
    const taken = new Set<string>();
    return rows.flatMap(({ id, kind, target, chat_id, listener_enabled }) => {
      if (kind === 'ntfy' && listener_enabled !== 1) return [];
      // A topic is part of its address, and the row holds that without it.
      const given = kind === 'ntfy' ? this.options?.secretStore?.get(`channels.target.${id}`) ?? target : target;
      const place = placeOf(kind, chat_id ?? given, this.telegramBotId);
      // A chat can also be there by its ID, and then that channel is the one for it.
      if (place === undefined || (chat_id !== null && taken.has(place))) return [];
      taken.add(place);
      return [{ id, place }];
    });
  }

  /** Whether what comes from this place is for that channel. */
  private isFor({ id, kind, target, givenAs }: ChannelProfile, place: string): boolean {
    if (placeOf(kind, target, this.telegramBotId) !== place) return false;
    return givenAs === undefined || (this.listening().find((each) => each.place === place)?.id ?? id) === id;
  }

  /** The Slack channel that is set up for a chat, also when GoodVibes does not listen to it. */
  slackChannelAt(chat: string): string | undefined {
    const rows = this.db.query<ProfileRow, []>(`SELECT ${PROFILE_COLUMNS} FROM mod_channel_profiles WHERE kind = 'slack' AND enabled = 1 ORDER BY created_at DESC`).all();
    return (rows.find(({ target }) => target.trim() === chat) ?? rows.find(({ chat_id }) => chat_id === chat))?.id;
  }

  private channelAt(place: string): ChannelProfile | undefined {
    const found = this.listening().find((c) => c.place === place);
    return found && this.getRawProfile(found.id);
  }

  places(): readonly string[] {
    return this.listening().map(({ place }) => place);
  }

  accounts(): readonly string[] {
    return this.telegramBotId && this.places().some((place) => place.startsWith('telegram:')) ? [`telegram:${this.telegramBotId}`] : [];
  }

  accepts(message: ArrivedMessage): boolean {
    const profile = this.channelAt(message.place);
    if (!profile) return false;
    if (profile.kind === 'telegram') return this.isTelegramSenderAllowed(profile, message.sender.replace(/^tg:/, ''), message.isGroup === true);
    if (!needsKnownAccount(profile.kind, profile.target)) return true;
    // A one-time code is for the machine that made it.
    const code = accountCodeIn(message.content);
    return code !== undefined ? code === profile.accountCode : isKnownAccount(profile, message.sender);
  }

  async take(message: ArrivedMessage, isLast = false): Promise<boolean> {
    const profile = this.channelAt(message.place);
    if (!profile) return false;
    const code = needsKnownAccount(profile.kind, profile.target) ? accountCodeIn(message.content) : undefined;
    if (code === undefined) {
      // The same id on every machine, and when it comes again after GoodVibes ended in the middle, so that no session gets it twice.
      const record = this.store(profile, message, messageIdOf(message));
      if (await this.options?.onInboundMessage?.(record, !isLast) === false && !isLast) {
        // The machine that answers it keeps it.
        this.db.query('DELETE FROM mod_channel_messages WHERE id = ?').run(record.id);
        return false;
      }
    } else if (!this.addAccountByCode(profile, code, message.sender)) {
      return false;
    }
    // Only now, so that it is not lost when GoodVibes ends in the middle.
    this.noteTaken(message);
    this.tellLeftOut(profile.id);
    return true;
  }

  readFiles(json: string): Said['files'] {
    return z.array(ArrivedFileSchema).parse(JSON.parse(json));
  }

  async claimAtService({ place, id, writtenAt }: ArrivedMessage, me: AnsweringMachine): Promise<boolean> {
    const profile = this.channelAt(place);
    switch (profile?.kind) {
      case 'slack': {
        // Slack brings a message to one machine only, but shows it to each one that asks for what it missed.
        const token = writtenAt ? await this.lookupSecretAsync('SLACK_BOT_TOKEN') : undefined;
        return !token || markInSlack(this.callService, token, profile.target, writtenAt!, me);
      }
      case 'discord': {
        // One that comes from another machine once more has no message of its own there.
        const token = id.startsWith(discordMessageId('')) ? await this.lookupSecretAsync('DISCORD_BOT_TOKEN') : undefined;
        return !token || markInDiscord(this.callService, token, profile.target, id.slice(discordMessageId('').length), me);
      }
      case 'ntfy': {
        if (!writtenAt) return true;
        const token = await this.ntfyTokenFor(profile.target);
        return markOnNtfy(this.callService, token, profile.target, { id: id.slice(ntfyMessageId('').length), since: writtenAt }, me);
      }
      // Telegram gave it to this machine alone (see `telegram-poll-lease.ts`), and WhatsApp knows only one address to send to.
      default: return true;
    }
  }

  /**
   * What was said last in the chat of this channel, the oldest first and with the ids its messages have here. Telegram
   * and WhatsApp give nothing out twice: undefined.
   */
  async lastMessages(channelId: string, sender: string): Promise<readonly SaidInChat[] | undefined> {
    const profile = this.getRawProfile(channelId);
    const place = this.listening().find(({ id }) => id === channelId)?.place;
    if (!profile || place === undefined) return undefined;
    const account = profile.kind === 'ntfy' ? sender : accountId(profile.kind, sender);
    const said = await this.lastSaid(profile, (each) => each === account);
    return said && Promise.all(said.map(async (each) => ({
      ...each, id: messageIdOf({ place, id: each.id }), text: profile.kind === 'slack' ? await this.slackNames.read(each.text) : each.text,
    })));
  }

  private async lastSaid({ kind, target }: ChannelProfile, isUser: (account: string) => boolean, since?: number): Promise<readonly SaidInChat[] | undefined> {
    if (kind === 'ntfy') return inOrder(await saidOnNtfy(this.callService, await this.ntfyTokenFor(target), target, isUser));
    if (kind !== 'slack' && kind !== 'discord') return undefined;
    const token = await this.lookupSecretAsync(kind === 'slack' ? 'SLACK_BOT_TOKEN' : 'DISCORD_BOT_TOKEN');
    return token ? inOrder(await (kind === 'slack' ? saidInSlack : saidInDiscord)(this.callService, token, target.trim(), isUser, since)) : undefined;
  }

  /**
   * Which of these replies of an earlier version stand in the chat, the oldest said at `since`. It has not kept under
   * which numbers. True as well for one that is among the undelivered messages; undefined when the chat can't be asked.
   */
  async whichSaid(channelId: string, texts: readonly string[], since: number): Promise<readonly (boolean | undefined)[]> {
    const isOneOf = (open: { readonly text: string }[], text: string): boolean => {
      const at = open.findIndex((each) => isSameText(each.text, text));
      if (at >= 0) open.splice(at, 1);
      return at >= 0;
    };
    const undelivered = this.dlq.list(undefined, channelId).filter(({ createdAt }) => createdAt >= since);
    const inTheApp = texts.map((text) => isOneOf(undelivered, text) || undefined);
    const profile = this.getRawProfile(channelId);
    if (!profile || inTheApp.every(Boolean)) return inTheApp;
    // The clock of the service may go otherwise than the one here.
    const from = since - SAID_BEFORE_MS;
    const ask = async ([wait, ...later]: readonly number[]): Promise<readonly SaidInChat[] | undefined> => {
      try {
        return await this.lastSaid(profile, () => true, from);
      } catch (err) {
        // Told by the service itself that the app may not read there, or not reached often enough.
        if (err instanceof z.ZodError || wait === undefined) return undefined;
      }
      await pause(wait, [this.end.signal]);
      return this.end.signal.aborted ? undefined : ask(later);
    };
    const said = await Promise.race([ask(AGAIN_AFTER_MS), aborted(this.end.signal)]);
    // A topic with nothing in it may be one that keeps nothing.
    if (!said || (profile.kind === 'ntfy' && said.length === 0)) return inTheApp;
    const open = said.filter(({ isReply, at }) => isReply && at >= from);
    return texts.map((text, i) => inTheApp[i] ?? isOneOf(open, text));
  }

  async saidAround({ place, id: messageId, writtenAt, cameAt }: ArrivedMessage): Promise<readonly SaidAround[]> {
    const profile = this.channelAt(place);
    if (!profile) return [];
    const { kind, target } = profile;
    const since = (cameAt?.from ?? Date.now()) - SAID_BEFORE_MS;
    const own = this.ownMessages(place);
    const isByAnother = async (id: string | undefined): Promise<boolean> => id !== undefined && !await own.isFromHere(id) && !await own.isFromLinked(id);
    const said: SaidAround[] = [];
    if (kind === 'telegram') {
      const token = await this.lookupSecretAsync('TELEGRAM_BOT_TOKEN');
      if (!token || writtenAt === undefined) return [];
      const { chatId } = parseTelegramTarget(target);
      const found = await this.numbersIn(chatId).around(Number(writtenAt), since, chatId, this.askingTelegram(token));
      const waiting = new Set(this.earlierFetches.open().flatMap(({ id, fetched }) => (fetched ? [] : [telegramId(id)])));
      for (const { number, isByBot, from, to, fetched, id = String(number) === writtenAt ? messageId : telegramMessageId(number) } of found) {
        if (!isByBot || await isByAnother(id)) said.push({ id, isReply: isByBot, from, to, fetched, isWaiting: waiting.has(id) });
      }
      return said;
    }
    // ntfy gives the second only.
    const later = kind === 'ntfy' ? 999 : 0;
    const numberOf = (id: string): string | undefined => (
      kind === 'slack' ? slackMessageId(target.trim(), { ts: id }) : kind === 'discord' ? discordMessageId(id) : ntfyMessageId(id)
    );
    const isUser = (account: string): boolean => !needsKnownAccount(kind, target) || isKnownAccount(profile, account);
    for (const { id, isReply, at } of await this.lastSaid(profile, isUser, since) ?? []) {
      if (at + later >= since && (!isReply || await isByAnother(numberOf(id)))) said.push({ id, isReply, from: at, to: at + later });
    }
    return said;
  }

  private numbersIn(chatId: string): TelegramNumbers {
    const row = numberRowOf(chatId);
    const numbers = this.telegramNumbers.get(row) ?? new TelegramNumbers();
    this.telegramNumbers.set(row, numbers);
    return numbers;
  }

  private askingTelegram(token: string): AskTelegram {
    return {
      call: (method, url, init = {}) => this.request(method, url, init, true, 'Telegram'),
      url: `https://api.telegram.org/bot${assertValidTelegramToken(token)}`,
      signal: this.end.signal,
    };
  }

  isTaken({ place, id }: Pick<ArrivedMessage, 'place' | 'id'>): boolean {
    // A machine that has missed it asks with its number.
    const [, number] = /^telegram_(\d+)$/.exec(id) ?? [];
    const knownAs = number === undefined ? undefined : this.numbersIn(place.slice(place.lastIndexOf(':') + 1)).idOf(Number(number));
    if (knownAs !== undefined && knownAs !== id) return true;
    return this.listening().some((c) => c.place === place && this.dedup.has(`${c.id}:${id}`))
      // GoodVibes may have ended between giving it to the session and noting that.
      || this.options?.isInSession?.(messageIdOf({ place, id })) === true;
  }

  noteTaken({ place, id }: Pick<ArrivedMessage, 'place' | 'id'>, isByEarlier = false): void {
    for (const c of this.listening()) {
      if (c.place !== place) continue;
      this.dedup.note(`${c.id}:${id}`);
      this.dedup.release(`${c.id}:left:${id}`);
      if (isByEarlier) this.dedup.claim(`${c.id}:earlier:${id}`);
    }
  }

  isLeftOut({ place, id }: Pick<ArrivedMessage, 'place' | 'id'>): boolean {
    return this.listening().some((c) => c.place === place && this.dedup.has(`${c.id}:left:${id}`));
  }

  /** Up to 4.4.0 a message was noted before it was answered. So one from just before the update may have no answer. */
  isOnlyNoted({ place, id }: Pick<ArrivedMessage, 'place' | 'id'>): boolean {
    return this.listening().some((c) => c.place === place && this.dedup.isFromBefore(`${c.id}:${id}`, this.updatedAt));
  }

  isByEarlier({ place, id }: Pick<ArrivedMessage, 'place' | 'id'>): boolean {
    return this.listening().some((c) => c.place === place && this.dedup.has(`${c.id}:earlier:${id}`));
  }

  /** Takes a text as the answer to a question about a purchase; false when it is none. */
  private async offerReply(content: string): Promise<boolean> {
    try {
      return (await this.options?.onPaymentReplyOffer?.(content))?.handled === true;
    } catch {
      // An open purchase refused it: a card number or security code for it is not taken over a channel
      // and doesn't become a message either.
      return true;
    }
  }

  /**
   * A message a listener or webhook got, for this channel here if there is one. When other machines have the same chat
   * set up, one of them may be the one to answer it. Settles with the message as it was taken here, or else with whether
   * it was answered.
   */
  private async pass(message: ReceivedMessage, channelId: string | undefined, keptAs?: number): Promise<ChannelInboundMessage | boolean> {
    if (this.disposed) return false;
    // The others may take a while to answer. ntfy keeps its messages itself.
    const isKept = message.id !== undefined && !message.place.startsWith('ntfy:') && this.options?.sharing?.isShared(message.place) === true;
    const waitingId = keptAs ?? (isKept ? this.waiting.add(channelId, { arrived: message }) : undefined);
    const forget = (): void => {
      if (waitingId !== undefined && !this.disposed) this.waiting.remove(waitingId);
    };
    try {
      const passed = await this.passOn(message, channelId);
      forget();
      return passed;
    } catch (err) {
      if (isDroppedInbound(err)) forget();
      throw err;
    }
  }

  private async passOn(message: ReceivedMessage, channelId: string | undefined): Promise<ChannelInboundMessage | boolean> {
    const { place, id, ...rest } = message;
    if (id !== undefined && this.options?.sharing?.isShared(place)) {
      if (await this.options.sharing.settle({ ...rest, place, id })) return true;
      // One that is refused here too goes no further. A webhook also brings messages of a chat that is not listened to.
      if (this.places().includes(place)) return false;
    }
    if (channelId === undefined || this.disposed) return false;
    return this.receiveInbound({
      channelId, sender: rest.sender, content: rest.content, files: rest.files, sessionId: rest.sessionId, externalMessageId: id,
      messageId: id === undefined ? undefined : messageIdOf({ place, id }),
    });
  }

  /**
   * A message in a Slack channel. Slack gives each one to a single connection of its app, so it can be for another
   * channel here than the one that got it, or for another machine.
   */
  async receiveFromSlack(message: {
    readonly slackChannel: string;
    readonly sender: string;
    readonly content: string;
    readonly files?: Said['files'];
    /** `message` when Slack brings everything that is written there. */
    readonly event: string;
    readonly id?: string | undefined;
    readonly writtenAt?: string | undefined;
    readonly sessionId?: string | undefined;
  }, channelId?: string): Promise<boolean> {
    const { slackChannel, event, ...rest } = message;
    const place = `slack:${slackChannel}`;
    if (channelId === undefined && slackChannel.startsWith('D') && !this.channelAt(place)) {
      // The chat with a person, whose ID is another one than that of the person.
      const withPerson = this.slackChannelAt(rest.sender);
      if (withPerson !== undefined) this.knowChat(withPerson, slackChannel);
    }
    const id = channelId ?? this.channelAt(place)?.id;
    if (id !== undefined && event === 'message' && !this.heard.of(id).hearsAll) this.heard.keep(id, { hearsAll: true });
    const pass = (): Promise<ChannelInboundMessage | boolean> => {
      const hand = (content: string): Promise<ChannelInboundMessage | boolean> => this.pass({ ...rest, content, place }, id);
      const said = this.slackNames.read(rest.content);
      return typeof said === 'string' ? hand(said) : said.then(hand);
    };
    const missed = id === undefined ? undefined : this.missed.get(id);
    return await (missed ? missed.live(rest.writtenAt, pass) : pass()) !== false;
  }

  /** Asks Slack or Discord for what is written in a channel while nothing listens, from its next `begin()` on. */
  private watchForMissed({ id, kind, target }: ChannelProfile, sessionId?: string): MissedMessages {
    this.endMissed(id);
    const channel = target.trim();
    const isSlack = kind === 'slack';
    const place = `${kind}:${channel}`;
    const from = {
      call: this.callService,
      channel,
      token: () => this.lookupSecretAsync(isSlack ? 'SLACK_BOT_TOKEN' : 'DISCORD_BOT_TOKEN'),
      own: this.ownMessages(place),
    };
    const writtenAt = (position: string): number => (isSlack ? Number(position) * 1000 : discordTime(position));
    const about = (position: string): Pick<ArrivedMessage, 'place' | 'cameAt' | 'writtenAt'> => (
      { place, cameAt: around(writtenAt(position)), ...(isSlack ? { writtenAt: position } : {}) }
    );
    const { heard } = this;
    const missed = new MissedMessages({
      history: isSlack
        // Whatever is written in a direct message is for the app.
        ? slackHistory({ ...from, hearsAll: () => channel.startsWith('D') || heard.of(id).hearsAll === true, read: (text) => this.slackNames.read(text) })
        : discordHistory({ ...from, ownId: () => this.discordGateways.get(id)?.userId }),
      heard: () => heard.of(id).position,
      keep: (position) => heard.keep(id, { position }),
      seenUpTo: () => heard.of(id).seenUpTo,
      keepSeenUpTo: (seenUpTo) => heard.keep(id, { seenUpTo }),
      listenedUntil: () => heard.of(id).listenedUntil,
      keepListenedUntil: (listenedUntil) => heard.keep(id, { listenedUntil }),
      repliesMissing: () => heard.of(id).repliesMissing,
      keepRepliesMissing: (repliesMissing) => heard.keep(id, { repliesMissing }),
      take: (message, position) => this.pass({ ...message, ...about(position), sessionId }, id),
      leaveOut: (message, position) => this.leaveOut({ ...message, ...about(position), sessionId }, id, writtenAt(position)),
      onCaughtUp: () => this.tellLeftOut(id),
      onChanged: () => this.onChanged?.(),
    });
    this.missed.set(id, missed);
    return missed;
  }

  private endMissed(id: string): void {
    this.missed.get(id)?.stop();
    this.missed.delete(id);
  }

  /** Which messages of GoodVibes in a chat are from this installation, or from another machine that has the chat too. */
  private ownMessages(place: string): OwnMessages {
    return {
      isFromHere: async (id) => {
        if (this.isTaken({ place, id })) return true;
        // It may be there already while the service has not answered yet.
        await Promise.all(this.asking);
        return this.isTaken({ place, id });
      },
      isFromLinked: async (id) => await this.options?.sharing?.isKnown({ place, id }) === true,
    };
  }

  /**
   * Another run of GoodVibes has seen this message, and may have done what it says long ago. So it is not done here once
   * more, and the user is told.
   */
  private async leaveOut(message: ArrivedMessage, channelId: string, writtenAt: number): Promise<void> {
    // The user's account is still to be added here.
    if (accountCodeIn(message.content) !== undefined) return void await this.pass(message, channelId);
    if (this.isTaken(message) || !this.accepts(message)) return;
    const { sharing } = this.options ?? {};
    const isAnswered = await sharing?.isKnown(message) === true;
    if (!isAnswered && sharing && sharing.countEarlier() > 0) return void await this.pass({ ...message, isSeen: true }, channelId);
    if (this.disposed || this.isTaken(message)) return;
    this.db.transaction(() => {
      this.noteTaken(message);
      // The other machine may only be about to answer it, and asks whether this one has.
      for (const { id, place } of this.listening()) if (place === message.place) this.dedup.claim(`${id}:left:${message.id}`);
      if (!isAnswered) this.heard.leaveOut(channelId, writtenAt);
    })();
  }

  /** What was left out is told in the session of the channel. Until there is one, it stands in the list of the channels. */
  private tellLeftOut(channelId: string): void {
    const text = this.heard.leftOutText(channelId);
    if (text === undefined || this.disposed) return;
    if (this.options?.onMessagesLeftOut?.(channelId, text)) this.heard.keep(channelId, { leftOut: undefined });
    this.onChanged?.();
  }

  private isTelegramSenderAllowed(profile: ChannelProfile, senderId: string, isGroup: boolean): boolean {
    const allowed = [...(parseTelegramTarget(profile.target).allowedSenderIds ?? []), ...(profile.allowedSenderIds ?? [])];
    return allowed.length > 0 ? allowed.some((known) => accountId('telegram', known) === senderId) : !isGroup;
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
      this.onSetUp?.();
    } catch {
      // Ignore if profile was deleted or db is closing
    }
  }

  /** What had arrived when GoodVibes ended, and no session had yet. */
  private bringWaiting(): void {
    for (const { id, channelId, message } of this.waiting.list()) {
      if (message.isFromBackup) {
        if ('taken' in message) continue;
        const { arrived } = message;
        const profile = this.channelAt(arrived.place);
        // One for a chat that only another machine has set up is asked for there.
        this.db.transaction(() => {
          if (profile && this.accepts({ ...arrived, id: arrived.id ?? '' })) this.keepFromBackup(profile, arrived);
          this.waiting.remove(id);
        })();
        continue;
      }
      const isGone = channelId !== undefined && this.readableProfile(channelId)?.enabled !== true;
      if (isGone) this.waiting.remove(id);
      else if ('taken' in message) this.handOver(id, message.taken);
      else this.pass(message.arrived, channelId, id).catch(() => { /* a repeat, or it stays for the next start */ });
    }
  }

  /** A message that had arrived when a backup was made. It may have been answered since, so the user decides on it. */
  private keepFromBackup(profile: ChannelProfile, { id, ...message }: ReceivedMessage): void {
    if (id !== undefined && !this.dedup.claim(`${profile.id}:${id}`)) return;
    const code = needsKnownAccount(profile.kind, profile.target) ? accountCodeIn(message.content) : undefined;
    if (code !== undefined) this.addAccountByCode(profile, code, message.sender);
    else this.waiting.add(profile.id, { taken: this.store(profile, message, `chm_${randomUUID()}`), isFromBackup: true });
  }

  /** It stays among the waiting ones until its session has it; the rejection says that GoodVibes ends before that. */
  private handOver(waitingId: number, record: ChannelInboundMessage): void {
    const { onInboundMessage } = this.options ?? {};
    void (async () => onInboundMessage?.(record))().then(() => {
      this.waiting.remove(waitingId);
      this.tellLeftOut(record.channelId);
    }).catch(() => {});
  }

  /**
   * Restore enabled polling/socket/stream listeners cleanly at module startup without blocking boot.
   * From then on, a channel that is saved begins to listen in the same way.
   */
  async restoreEnabledListeners(): Promise<{ readonly started: readonly string[]; readonly skipped: readonly string[] }> {
    const started: string[] = [];
    const skipped: string[] = [];
    if (this.disposed) return { started, skipped };
    this.isRunning = true;
    this.bringWaiting();
    const rows = this.db.query<{ id: string }, []>('SELECT id FROM mod_channel_profiles WHERE enabled = 1 ORDER BY created_at ASC').all();
    const isListening = await Promise.all(rows.map(({ id }) => this.listen(id)));
    rows.forEach(({ id }, idx) => (isListening[idx] ? started : skipped).push(id));
    return { started, skipped };
  }

  /** The channels that are on and whose messages GoodVibes gets by listening to the service. */
  listeners(): readonly ChannelListener[] {
    if (this.disposed) return [];
    return this.db.query<{ id: string }, []>(
      "SELECT id FROM mod_channel_profiles WHERE enabled = 1 AND kind IN ('telegram', 'slack', 'discord', 'ntfy') ORDER BY created_at, id",
    ).all().map(({ id }) => ({
      id,
      isWanted: this.isListenerWanted(id),
      isAtWork: this.isListenerActive(id) || this.connectionOf(id) !== undefined || this.retries.has(id),
      isBeginning: this.beginning.has(id),
    }));
  }

  /** Stops listening to a channel until the user starts that again, or starts it. */
  turnListener(id: string, isOn: boolean): void {
    if (isOn) {
      this.setListenerEnabledFlag(id, true);
      if (this.isRunning) void this.listen(id);
      return;
    }
    const kind = this.readProfileRow(id)?.kind;
    if (kind === 'telegram') this.stopTelegramPolling(id);
    else if (kind === 'slack') this.stopSlackSocketMode(id);
    else if (kind === 'discord') this.stopDiscordGateway(id);
    else if (kind === 'ntfy') this.stopNtfySubscriber(id);
  }

  /** A secret was saved, replaced or removed: what listens with it goes on with the new one, or ends when there is none. */
  secretChanged(key: string): void {
    const ownAddressOf = /^channels\.target\.(.+)$/.exec(key)?.[1];
    if (ownAddressOf !== undefined && !this.disposed && this.connectionOf(ownAddressOf)) {
      this.endListening(ownAddressOf);
      void this.listen(ownAddressOf);
    }
    const kind = LISTENS_WITH[key];
    if (this.disposed || (!kind && !OTHER_CHANNEL_SECRETS.has(key))) return;
    this.onChanged?.();
    if (!this.isRunning) return;
    // The other ones are all of Slack, which can also bring the messages here by itself.
    const rows = this.db.query<{ id: string }, [string]>('SELECT id FROM mod_channel_profiles WHERE enabled = 1 AND kind = ? ORDER BY created_at, id').all(kind ?? 'slack');
    for (const { id } of rows) {
      const missed = this.missed.get(id);
      if (missed?.problem) missed.begin();
      void this.listen(id, 0, kind !== undefined);
    }
  }

  /** Ends a connection that was made with another token than the one that is saved now. */
  private async endWithOldToken(id: string): Promise<void> {
    const profile = this.readableProfile(id);
    if (!profile) return;
    const { kind, target } = profile;
    if (kind !== 'telegram' && kind !== 'slack' && kind !== 'discord' && kind !== 'ntfy') return;
    const token = await (kind === 'ntfy' ? this.ntfyTokenFor(target) : this.lookupSecretAsync(LISTENER_TOKENS[kind])).catch(() => undefined);
    if (kind === 'telegram') {
      if (token) {
        // Each poll reads the token, so only the one that waits at Telegram now has to end, and the next one comes at once.
        for (const poll of this.telegramPollControllers.values()) poll.abort();
        this.telegramLoops.get(id)?.askNow();
        return;
      }
      if (!this.telegramPolling.has(id)) return;
      this.stopTelegramPolling(id, { persistStopped: false });
    } else {
      if (this.connectionOf(id)?.isMadeWith(token) !== false) return;
      if (kind === 'slack') this.stopSlackSocketMode(id, { persistStopped: false });
      else if (kind === 'discord') this.stopDiscordGateway(id, { persistStopped: false });
      else this.stopNtfySubscriber(id, { persistStopped: false });
    }
    this.changed();
  }

  /**
   * Begins to listen to a channel, unless it is off, was stopped by the user or has no token. A service that can't be
   * reached, as when the computer has no network yet, is tried again until it can.
   */
  private listen(id: string, attempt = 0, isTokenNew = false): Promise<boolean> {
    if (isTokenNew) {
      this.noteTrouble(id);
      // One that still connects with the old token is not waited for.
      void this.endWithOldToken(id).catch(() => {});
    }
    const begun = (this.beginning.get(id) ?? Promise.resolve(false)).then(async () => {
      this.endRetry(id);
      try {
        if (isTokenNew) await this.endWithOldToken(id);
        const isListening = await this.beginToListen(id);
        // The user is starting it, and it is not known yet whether that works.
        if (isListening || !this.connectionOf(id)) return isListening;
      } catch (err) {
        if (err instanceof TokenRefusedError) return false;
        if (this.isListenerWanted(id) && !this.isListenerActive(id)) this.noteTrouble(id, err instanceof Error ? err.message : String(err), true);
      }
      if (this.isListenerWanted(id)) this.retryLater(id, attempt);
      return false;
    });
    this.beginning.set(id, begun);
    void begun.then(() => {
      if (this.beginning.get(id) === begun) this.beginning.delete(id);
    });
    return begun;
  }

  private retryLater(id: string, attempt = 0): void {
    this.endRetry(id);
    const retry = setTimeout(() => void this.listen(id, attempt + 1), Math.min(LISTENER_RETRY_MAX_MS, LISTENER_RETRY_MS * 2 ** Math.min(attempt, 5)));
    unrefTimer(retry);
    this.retries.set(id, retry);
  }

  private endRetry(id: string): void {
    clearTimeout(this.retries.get(id));
    this.retries.delete(id);
  }

  private readableProfile(id: string): ChannelProfile | undefined {
    try {
      return this.getRawProfile(id);
    } catch {
      // Its address can't be read; it has to be entered again.
      return undefined;
    }
  }

  private async beginToListen(id: string): Promise<boolean> {
    if (!this.isListenerWanted(id)) return false;
    if (this.isListenerActive(id) || this.connectionOf(id)) return this.isListenerActive(id);
    /** It can't begin before something is entered or put right. */
    const mustBePutRight = (err: unknown): undefined => {
      if (this.isListenerWanted(id)) this.noteTrouble(id, err instanceof Error ? err.message : String(err));
      return undefined;
    };
    let profile: ChannelProfile | undefined;
    try {
      profile = this.getRawProfile(id);
    } catch (err) {
      mustBePutRight(err);
    }
    if (!profile) return false;
    const { kind, target } = profile;
    const isUrl = /^https?:\/\//i.test(target);
    if (kind === 'ntfy') {
      if (isUrl) await this.startNtfySubscriber(id);
      return this.isListenerActive(id);
    }
    if (isUrl || (kind !== 'telegram' && kind !== 'slack' && kind !== 'discord')) return false;
    if (kind === 'discord' && !/^\d{1,32}$/.test(target.trim())) return false;
    const token = (await this.lookupSecretAsync(LISTENER_TOKENS[kind]).catch(mustBePutRight))?.trim();
    if (!token && kind === 'slack' && !this.missed.has(id) && await this.isBroughtBySlack() && this.isListenerWanted(id)) {
      // Nothing begins there, so what was missed is asked for once.
      if (isGivenByName(kind, target)) await this.findSlackChat(profile).catch(() => {});
      const known = this.readableProfile(id);
      if (known && !isGivenByName(kind, known.target) && !this.missed.has(id) && this.isListenerWanted(id)) this.watchForMissed(known).begin();
    }
    // It may have been turned off or stopped meanwhile.
    if (!token || !this.isListenerWanted(id)) return false;
    if (kind === 'telegram') {
      if (!TELEGRAM_TOKEN_RE.test(token)) {
        mustBePutRight(NOT_A_TELEGRAM_TOKEN);
        return false;
      }
      this.setTelegramBot(token);
      this.startTelegramPolling(id);
    } else {
      await (kind === 'slack' ? this.startSlackSocketMode(id) : this.startDiscordGateway(id));
    }
    return this.isListenerActive(id);
  }

  /** Whether Slack can send its messages to the address of GoodVibes and show what was written before. */
  private async isBroughtBySlack(): Promise<boolean> {
    const has = async (key: string): Promise<boolean> => Boolean(await this.lookupSecretAsync(key).catch(() => undefined));
    return (await has('SLACK_SIGNING_SECRET') || await has('slack.signingSecret')) && await has('SLACK_BOT_TOKEN');
  }

  /** Whether a channel is on and was not stopped by the user. An ntfy topic is only listened to once the user has started that. */
  private isListenerWanted(id: string): boolean {
    if (this.disposed) return false;
    const row = this.db.query<{ kind: string; enabled: number; listener_enabled: number | null }, [string]>(
      'SELECT kind, enabled, listener_enabled FROM mod_channel_profiles WHERE id = ?',
    ).get(id);
    return row?.enabled === 1 && (row.kind === 'ntfy' ? row.listener_enabled === 1 : row.listener_enabled !== 0);
  }

  /** Add the account that sent the channel's one-time code. The code is spent in the same step. */
  private addAccountByCode(profile: ChannelProfile, code: string, sender: string): boolean {
    const id = accountId(profile.kind, sender);
    if (!id) return false;
    const known = profile.allowedSenderIds ?? [];
    const next = isKnownAccount(profile, sender) ? known : [...known, id];
    const isAdded = this.db.query(
      'UPDATE mod_channel_profiles SET allowed_sender_ids_json = ?, account_code = NULL WHERE id = ? AND account_code = ?',
    ).run(JSON.stringify(next), profile.id, code).changes > 0;
    if (isAdded) this.changed();
    return isAdded;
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
    readonly files?: Said['files'];
    readonly sessionId?: string | undefined;
    readonly externalMessageId?: string | undefined;
    /** The id it has in the sessions of every machine. */
    readonly messageId?: string | undefined;
    readonly fromReview?: true | undefined;
  }): ChannelInboundMessage {
    const profile = this.getRawProfile(input.channelId);
    if (!profile) throw new Error(CHANNEL_IS_GONE);
    if (!profile.enabled) throw switchedOff(profile);

    const checksAccount = needsKnownAccount(profile.kind, profile.target);
    const code = checksAccount && profile.accountCode && accountCodeIn(input.content) === profile.accountCode
      ? profile.accountCode
      : undefined;
    // Before the duplicate claim, so nothing is kept of a message that is refused.
    if (checksAccount && !code && !isKnownAccount(profile, input.sender)) {
      throw new AccountNotAddedError(profile.label);
    }

    const { externalMessageId } = input;
    const claim = (): void => {
      if (externalMessageId && !this.dedup.claim(`${profile.id}:${externalMessageId}`)) throw new DuplicateMessageError(externalMessageId);
    };
    if (code) {
      // Slack delivers one message as two events: the claim also keeps the second one with the code away.
      claim();
      if (this.addAccountByCode(profile, code, input.sender)) throw new AccountCodeUsedError();
      throw new AccountNotAddedError(profile.label);
    }

    try {
      // In one step, so that it is not known as received while nothing of it is kept.
      const { record, waitingId } = this.db.transaction(() => {
        claim();
        const stored = this.store(profile, input, input.messageId ?? `chm_${randomUUID()}`);
        return { record: stored, waitingId: this.waiting.add(profile.id, { taken: stored }) };
      })();
      const { sessionId, sender, content } = record;
      // The user's own words mark nothing; only a message from the review is text from outside.
      if (input.fromReview && sessionId && this.isVerifiedSession(sessionId)) {
        this.exposure?.record(sessionId, `channel:${profile.kind}`, `${profile.id}:${sender}`);
        this.options?.taintLedger?.recordRead(sessionId, `channel:${profile.kind}`, `${profile.id}:${sender}`, `${sender}\n${content}`);
      }
      this.handOver(waitingId, record);
      return record;
    } catch (err) {
      if (externalMessageId && !(err instanceof DuplicateMessageError)) this.dedup.release(`${profile.id}:${externalMessageId}`);
      throw err;
    }
  }

  private store(profile: ChannelProfile, input: Said & {
    readonly sender: string;
    readonly sessionId?: string | undefined;
    readonly fromReview?: true | undefined;
  }, id: string): ChannelInboundMessage {
    const normalizedSessionId = input.sessionId?.trim() || undefined;
    const sender = senderLine(input.sender, MAX_CHANNEL_SENDER_CHARS);
    const { content, files } = input;
    const receivedAt = Date.now();
    this.db.query(
      'INSERT OR REPLACE INTO mod_channel_messages (id, channel_id, sender, content, session_id, received_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(id, profile.id, sender, inWords(input), normalizedSessionId ?? null, receivedAt);
    this.db.query(
      'DELETE FROM mod_channel_messages WHERE id NOT IN (SELECT id FROM mod_channel_messages ORDER BY received_at DESC LIMIT ?)',
    ).run(MAX_RETAINED_CHANNEL_MESSAGES);
    return {
      id,
      channelId: profile.id,
      sender,
      content,
      ...(files ? { files } : {}),
      ...(normalizedSessionId !== undefined ? { sessionId: normalizedSessionId } : {}),
      ...(input.fromReview ? { fromReview: true as const } : {}),
      receivedAt,
    };
  }

  /**
   * Poll Telegram Bot API `getUpdates` using durable SQLite `mod_channel_offsets`:
   * - Owner-chat replies are offered to `onPaymentReplyOffer` first (for payment approval/CVV windows).
   * - One request gets the messages of every chat of the bot, so each goes to the channel, here or on another
   *   machine, that is set up for its chat; a request made for one channel answers with the messages of all of them.
   * - Messages from non-owner chats can be quarantined into `DelegatedTelegramReviewQueue` when `quarantineNonOwner` is enabled.
   */
  async pollTelegramUpdates(channelId: string, sessionId?: string, options?: PollSettings): Promise<ChannelInboundMessage[]> {
    return (await this.pollTelegram(channelId, sessionId, options, false)).ingested;
  }

  /**
   * With `canWait`, Telegram lets the request wait until somebody writes. That takes this machine to be the only one that
   * asks: Telegram ends a request when another one comes. `isAtOnce`: it is to be asked again right away. `isUnsure`:
   * whether Telegram can be reached has not shown.
   */
  private async pollTelegram(channelId: string, sessionId: string | undefined, options: PollSettings | undefined, canWait: boolean): Promise<{
    readonly ingested: ChannelInboundMessage[];
    readonly isAtOnce: boolean;
    readonly isUnsure: boolean;
  }> {
    const ingested: ChannelInboundMessage[] = [];
    let isAtOnce = false;
    let isUnsure = false;
    const nothing = { ingested, isAtOnce, isUnsure };
    if (this.disposed) return nothing;
    const profile = this.getRawProfile(channelId);
    if (!profile || profile.kind !== 'telegram') throw new Error(CHANNEL_IS_GONE);
    if (!profile.enabled) throw switchedOff(profile);
    const gen = this.telegramPollGen.get(channelId) ?? 0;
    const isCurrent = (): boolean => !this.disposed && (this.telegramPollGen.get(channelId) ?? 0) === gen;
    const rawToken = await this.lookupSecretAsync('TELEGRAM_BOT_TOKEN');
    if (!isCurrent()) return nothing;
    if (!rawToken) throw noTokenSaved('Telegram', 'TELEGRAM_BOT_TOKEN');
    const token = assertValidTelegramToken(rawToken);
    const botId = this.setTelegramBot(token);
    const { sharing } = this.options ?? {};
    if (this.telegramPollInFlight.size > 0) return { ...nothing, isUnsure: true };
    const account = `telegram:${botId}`;
    /** What the other machines have to do with it now. */
    const look = () => {
      const isBesideEarlier = sharing !== undefined && sharing.countEarlier() > 0;
      const fetchesHere = sharing?.fetchesHere(account) !== false;
      const isShared = this.places().some((place) => place.startsWith(`${account}:`) && sharing?.isShared(place) === true);
      if (!fetchesHere || isBesideEarlier) this.telegramAskedAt = 0;
      if (!isBesideEarlier && !(fetchesHere && isShared)) this.telegramHeard = 'unknown';
      if (!fetchesHere) this.telegramTurn.leave();
      return { isBesideEarlier, fetchesHere, isShared };
    };
    const first = look();
    if (!first.fetchesHere && !first.isBesideEarlier && this.keptUpdates(botId).length === 0) return nothing;
    const mayWait = (): boolean => canWait && performance.now() >= this.telegramWaitsFrom
      && !(sharing && (sharing.countEarlier() > 0 || !sharing.fetchesHere(account) || sharing.placeAmongUnreached(account) !== undefined));
    this.telegramPollInFlight.add(channelId);
    const pollAc = new AbortController();
    this.telegramPollControllers.set(channelId, pollAc);
    const take = (album: readonly unknown[]): Promise<boolean> => {
      const named = NamedChatSchema.safeParse(album[0]).data?.message.chat;
      if (named) this.knowTelegramChat(named.username, String(named.id));
      const polled: ChannelProfile = {
        // It may have been changed while the request waited.
        ...(this.readableProfile(channelId) ?? profile),
        ...(options?.allowedSenderIds !== undefined ? { allowedSenderIds: normalizeAllowedSenderIds(options.allowedSenderIds) } : {}),
        ...(options?.quarantineNonOwner !== undefined ? { quarantineNonOwner: options.quarantineNonOwner } : {}),
      };
      return this.takeTelegramUpdate(album, { botId, polled, sessionId, isCurrent, ingested });
    };
    const takeKept = (): Promise<boolean> => this.takeKeptUpdates(botId, take);
    try {
      if (first.isBesideEarlier) {
        await this.pollBesideEarlier({ token, botId, channelId, account, signal: pollAc.signal, isCurrent });
        const isTaken = takeKept();
        // Until it is known who answers one of them, the others must not be missed.
        if (options) await isTaken;
        else isTaken.catch(() => { /* it stays for the next time */ });
        return nothing;
      }
      this.earlierFetches.clear();
      if (!first.fetchesHere) await takeKept();
      for (;;) {
        const { isBesideEarlier, fetchesHere, isShared } = look();
        if (isBesideEarlier || !fetchesHere) break;
        const askedAt = Date.now();
        const offset = this.offsets.getBotOffset(botId, channelId);
        const isWaiting = mayWait();
        const endWait = isWaiting ? this.watchWait(mayWait, pollAc) : undefined;
        let updates: readonly unknown[] | undefined;
        try {
          updates = await this.askForWhole(token, offset, pollAc.signal, isCurrent, isWaiting ? TELEGRAM_WAIT_S : 0);
          if (isWaiting) {
            this.telegramTurn.hasWaited(Date.now());
            if (updates) this.isTelegramWaitCut = false;
          }
        } catch (err) {
          const isRefused = err instanceof TelegramPollHttpError && [401, 403, 404, 429].includes(err.status);
          if (!isWaiting || isRefused) throw err;
          // Whether Telegram can be reached at all shows when it is asked without waiting. When that works and the next one
          // that waits is cut off too, another program asks for the messages, or something on the way lets no request wait.
          this.telegramWaitsFrom = performance.now() + (this.isTelegramWaitCut ? TELEGRAM_POLL_MAX_BACKOFF_MS : TELEGRAM_POLL_MS);
          this.isTelegramWaitCut = true;
          isAtOnce = true;
          isUnsure = true;
          break;
        } finally {
          endWait?.();
        }
        // It has waited until its time was over, or until something has changed here.
        isAtOnce = pollAc.signal.aborted || (isWaiting && Date.now() - askedAt >= TELEGRAM_POLL_MS);
        isUnsure = !updates;
        // Telegram gives nobody any more what comes before the offset.
        if (!updates) break;
        if (isShared) {
          const came = { from: this.telegramAskedAt, to: Date.now() };
          this.noteNumbers(channelId, askedAt, updates.flatMap((update) => {
            const id = updateIdOf(update);
            return id === undefined ? [] : [{ id, update, came }];
          }));
          this.heardTelegram(askedAt);
        }
        this.telegramAskedAt = askedAt;
        if (!await takeKept()) break;
        const ids = updates.map(updateIdOf).filter((id) => id !== undefined);
        const place = sharing?.placeAmongUnreached(account);
        if (!this.telegramTurn.isMine(place, askedAt, ids.length > 0 ? Math.min(...ids) : undefined)) break;
        // Telegram takes no notice of a number so far above its own: it counts from another one since a quiet week.
        const from = Math.max(...ids) < offset - TELEGRAM_OFFSET_REACH ? 0 : offset;
        if (!ids.some((id) => id >= from)) break;
        if (place === undefined) {
          let areTaken = true;
          try {
            for (const album of inAlbums(updates)) {
              areTaken = await take(album);
              if (!areTaken) break;
              // Only now, so that it comes again when GoodVibes ends in the middle.
              const id = updateIdOf(album.at(-1));
              if (id !== undefined && id >= from) this.offsets.saveBotOffset(botId, channelId, id + 1);
            }
          } catch (err) {
            const next = this.offsets.getBotOffset(botId, channelId);
            if (next !== offset) await this.askTelegram(token, next, pollAc.signal, isCurrent).catch(() => {});
            throw err;
          }
          // Telegram only forgets them when it is asked the next time, and gives them to any other machine until then.
          if (areTaken) continue;
          break;
        }
        // Another machine may be there that can't be asked. It must not get them too, so they are taken from Telegram first.
        this.db.transaction(() => {
          for (const update of updates) this.keepUpdate(botId, update);
          this.offsets.saveBotOffset(botId, channelId, Math.max(...ids) + 1);
        })();
      }
      return { ingested, isAtOnce, isUnsure };
    } finally {
      if (this.telegramPollControllers.get(channelId) === pollAc) {
        this.telegramPollControllers.delete(channelId);
      }
      this.telegramPollInFlight.delete(channelId);
    }
  }

  /** Ends a request that waits at Telegram when it no longer may, and when the computer has slept: its connection is gone then. */
  private watchWait(mayWait: () => boolean, request: AbortController): () => void {
    let lookedAt = Date.now();
    const timer = setInterval(() => {
      const hasSlept = Date.now() - lookedAt > 2 * TELEGRAM_POLL_MS;
      lookedAt = Date.now();
      if (hasSlept || !mayWait()) request.abort();
    }, TELEGRAM_POLL_MS);
    unrefTimer(timer);
    return () => clearInterval(timer);
  }

  /**
   * A machine with an earlier version asks for the same messages, answers them while it leads, and else lets them go.
   * So this one looks at what waits without making Telegram forget it, until it is known who answers.
   */
  private async pollBesideEarlier({ token, botId, channelId, account, signal, isCurrent }: {
    readonly token: string;
    readonly botId: string;
    readonly channelId: string;
    readonly account: string;
    readonly signal: AbortSignal;
    readonly isCurrent: () => boolean;
  }): Promise<void> {
    const { earlierFetches } = this;
    const sharing = this.options!.sharing!;
    const kept = this.telegramHeard ? undefined : this.heard.of(channelId).numbers;
    const last = kept?.messages.at(-1);
    if (kept && last) {
      this.numbersIn('').restore(kept);
      this.telegramHeard = { number: last[0], at: kept.until };
    }
    for (;;) {
      const heard = typeof this.telegramHeard === 'object' ? this.telegramHeard : undefined;
      const isLate = (): boolean => heard !== undefined && Date.now() - heard.at > TELEGRAM_POLL_MS;
      const unknown = heard && isLate() ? await this.unknownInChats(heard, this.askingTelegram(token)).catch(() => undefined) : undefined;
      if (!isCurrent()) return;
      const askedAt = Date.now();
      const updates = await this.askTelegram(token, this.offsets.getBotOffset(botId, channelId), signal, isCurrent);
      if (!updates) return;
      const waiting = new Map(updates.flatMap((update) => {
        const id = updateIdOf(update);
        return id === undefined ? [] : [[id, update] as const];
      }));
      const isOnlyOne = sharing.countEarlier() < 2;
      const gone = earlierFetches.saw(waiting, updates.length < TELEGRAM_PAGE, askedAt, isOnlyOne);
      this.db.transaction(() => {
        for (const { update, fetched } of gone) this.keepUpdate(botId, update, fetched);
      })();
      const open = earlierFetches.open();
      this.noteNumbers(
        channelId,
        askedAt,
        // The other machine gets it within its next round.
        open.map(({ came, ...rest }) => ({ ...rest, came: { from: came.from, to: came.to + TELEGRAM_POLL_MS } })),
        [...gone, ...open.flatMap(({ update, came, fetched }) => (fetched ? [{ update, fetched: { ...fetched, since: came.from } }] : []))],
      );
      // What Telegram has forgotten was fetched a round before.
      if (unknown && heard) this.keepMissed(botId, heard, unknown, isOnlyOne ? askedAt - TELEGRAM_POLL_MS : askedAt);
      // When the chats could not be looked at, or Telegram answered late, that is made up for the next time.
      if (unknown || !isLate()) this.heardTelegram(askedAt);
      const isMine = sharing.fetchesHere(account)
        && this.telegramTurn.isMine(sharing.placeAmongUnreached(account), askedAt, earlierFetches.open()[0]?.id);
      const ledUntil = sharing.earlierLedUntil();
      const isForgotten = this.db.transaction(() => {
        for (const each of isMine ? earlierFetches.open() : []) {
          const fetched = earlierFetches.fetchedThere(each, ledUntil);
          this.keepUpdate(botId, each.update, fetched && { ...fetched, since: each.came.from });
          earlierFetches.settle(each.id);
        }
        const next = isMine ? earlierFetches.settledBelow() : undefined;
        if (next === undefined) return false;
        this.offsets.saveBotOffset(botId, channelId, next);
        earlierFetches.forgets(next);
        return true;
      })();
      earlierFetches.looked();
      // Telegram forgets them when it is asked the next time.
      if (!isForgotten) return;
    }
  }

  /**
   * Keeps which messages the numbers belong to that Telegram has given out. A machine that goes back to an earlier
   * version may answer the chat from then on, and is only known by the messages nobody else has sent.
   */
  private noteNumbers(
    channelId: string,
    askedAt: number,
    updates: readonly { readonly id: number; readonly update: unknown; readonly came: TimeSpan }[],
    gone: readonly FetchedUpdate[] = [],
  ): void {
    if (updates.length + gone.length === 0 && !this.isHandingOver) return;
    const kept = this.heard.of(channelId).numbers;
    if (kept) this.numbersIn('').restore(kept);
    const isNew = updates.map(({ id, update, came: { from, to } }) => {
      const { message } = NumberedUpdateSchema.safeParse(update).data ?? {};
      // After a start only Telegram knows how long it has waited there.
      const since = from > 0 ? from : Math.min(to, Math.max(0, (message?.date ?? 0) - 1) * 1_000);
      const chatId = String(message?.chat.id);
      return message !== undefined && this.numbersIn(chatId).came(message.message_id, { chatId, id: telegramId(id), from: since, to });
    }).some(Boolean);
    const isFetched = gone.map(({ update, fetched }) => {
      const { message } = NumberedUpdateSchema.safeParse(update).data ?? {};
      return message !== undefined && this.numbersIn(String(message.chat.id)).wasFetched(message.message_id, fetched);
    }).some(Boolean);
    if (isNew || isFetched || this.isHandingOver) this.heard.keep(channelId, { numbers: this.numbersIn('').toKeep(askedAt) });
  }

  /** All that came until then is known here. */
  private heardTelegram(at: number): void {
    const number = this.numbersIn('').last();
    if (number !== undefined) this.telegramHeard = { number, at };
  }

  /**
   * A machine with an earlier version that doesn't lead fetches what is written to the bot too, and lets it go. So what
   * came while this one didn't ask for longer than a round of the other may be gone from Telegram. It still stands in
   * the chat. In a group it may not be meant for the bot, so only the user's own chats are looked at.
   */
  private async unknownInChats(heard: HeardUpTo, ask: AskTelegram): Promise<ReadonlyMap<string, readonly number[]>> {
    const chatIds = this.places().flatMap((place) => /^telegram:[^:]*:([1-9]\d*)$/.exec(place)?.[1] ?? []);
    return new Map(await Promise.all(chatIds.map(async (chatId) => [chatId, await this.numbersIn(chatId).unknownSince(heard, chatId, ask)] as const)));
  }

  /**
   * `unknown`: what stood in the chats before Telegram was asked for what waits. What it didn't give out then, it never
   * will: another machine has fetched it, by `until` at the latest.
   */
  private keepMissed(botId: string, heard: HeardUpTo, unknown: ReadonlyMap<string, readonly number[]>, until: number): void {
    for (const [chatId, numbers] of unknown) {
      for (const number of numbers) {
        const came = this.numbersIn(chatId).missed(number, chatId, heard, until);
        const message = { message_id: number, chat: { id: chatId, type: 'private' }, from: { id: chatId, is_bot: false } };
        if (came) this.keepUpdate(botId, { update_id: number - BEFORE_ALL_UPDATES, isMissed: true, message }, { ...came, since: came.from });
      }
    }
  }

  /** What a message says that never came here. */
  private async readMissed(channel: ChannelProfile, chatId: string, number: number): Promise<Said | undefined> {
    const token = await this.lookupSecretAsync('TELEGRAM_BOT_TOKEN');
    if (!token) throw noTokenSaved('Telegram', 'TELEGRAM_BOT_TOKEN');
    const from = Date.now();
    return saidOnTelegram(chatId, number, this.askingTelegram(token), (copy) => {
      this.noteSent(channel, telegramMessageId(copy));
      this.numbersIn(chatId).sent(copy, { chatId, from, to: Date.now() });
    });
  }

  async whenClear(): Promise<void> {
    if (this.telegramPolling.size > 0) await this.earlierFetches.whenClear();
  }

  isCatchingUp(): boolean {
    return [...this.missed.values()].some(({ isBehind }) => isBehind) || [...this.ntfySubscribers.values()].some(({ isOpen }) => !isOpen);
  }

  cameBefore(): readonly NonNullable<ArrivedMessage['cameAt']>[] {
    if (!this.telegramBotId || this.telegramPolling.size === 0) return [];
    return this.keptUpdates(this.telegramBotId).flatMap(({ update_json }) => {
      const { fetched } = JSON.parse(update_json) as { readonly fetched?: FetchedByAnother };
      return fetched ? [fetched] : [];
    });
  }

  handsOver(): void {
    this.isHandingOver = true;
  }

  async whenHandedOver(): Promise<void> {
    if (this.telegramPolling.size > 0) await this.earlierFetches.whenFetched();
    // Whoever asked Telegram begins with it now.
    await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
    await this.takingKept;
  }

  /** Goes through what was taken from Telegram, one after the other; false when it could not be finished. */
  private takeKeptUpdates(botId: string, take: (album: readonly unknown[]) => Promise<boolean>): Promise<boolean> {
    this.takingKept ??= (async () => {
      for (;;) {
        const kept = this.keptUpdates(botId, TELEGRAM_PAGE);
        const [album] = inAlbums(kept.map(({ update_json }) => JSON.parse(update_json) as unknown));
        if (!album) return true;
        if (!await take(album)) return false;
        this.db.transaction(() => {
          for (const { update_id } of kept.slice(0, album.length)) this.db.query('DELETE FROM mod_channel_fetched_updates WHERE bot_id = ? AND update_id = ?').run(botId, update_id);
        })();
      }
    })().finally(() => { this.takingKept = undefined; });
    return this.takingKept;
  }

  /** With `fetched`, another machine has got it too, in this time, or may have. */
  private keepUpdate(botId: string, update: unknown, fetched?: FetchedByAnother): void {
    const id = updateIdOf(update);
    if (id === undefined) return;
    this.db.query('INSERT OR IGNORE INTO mod_channel_fetched_updates (bot_id, update_id, update_json) VALUES (?, ?, ?)')
      .run(botId, id, JSON.stringify(fetched ? { ...(update as object), fetched } : update));
  }

  /** What was taken from Telegram but not answered yet. */
  private keptUpdates(botId: string, limit = -1): { readonly update_id: number; readonly update_json: string }[] {
    return this.db.query<{ update_id: number; update_json: string }, [string, number]>(
      'SELECT update_id, update_json FROM mod_channel_fetched_updates WHERE bot_id = ? ORDER BY update_id LIMIT ?',
    ).all(botId, limit);
  }

  /** The messages from this offset on. When the last one is of an album, the rest of that is waited for, so that it comes as one. */
  private async askForWhole(token: string, offset: number, stopped: AbortSignal, isCurrent: () => boolean, waitS: number): Promise<readonly unknown[] | undefined> {
    for (let before = 0; ;) {
      const updates = await this.askTelegram(token, offset, stopped, isCurrent, before === 0 ? waitS : 0);
      const albums = inAlbums(updates ?? []);
      const last = albums.at(-1);
      if (!updates || !last || albumOf(last[0]) === undefined || last.length === before) return updates;
      // The rest of it comes with the next ones.
      if (updates.length >= TELEGRAM_PAGE && albums.length > 1) return updates.slice(0, -last.length);
      before = last.length;
      await pause(ALBUM_REST_MS, [stopped]);
    }
  }

  /** The messages from this offset on; undefined when the poll was stopped meanwhile. When there are none, Telegram waits for one for up to `waitS`. */
  private async askTelegram(token: string, offset: number, stopped: AbortSignal, isCurrent: () => boolean, waitS = 0): Promise<readonly unknown[] | undefined> {
    const pollErrorSecrets = [token];
    const fetchImpl = this.options?.fetchImpl ?? fetch;
    const url = `https://api.telegram.org/bot${token}/getUpdates?offset=${offset}&limit=${TELEGRAM_PAGE}${waitS > 0 ? `&timeout=${waitS}` : ''}`;
    let resp: Response;
    try {
      const dest = fetchImpl === fetch ? await resolveSafePublicDestination(url, this.options?.dnsLookupFn, { requireHttps: true, signal: stopped }) : undefined;
      if (!isCurrent()) return undefined;
      resp = await requestUntilSilent('Telegram', (signal) => (dest
        ? pinnedHttpRequestAnyAddress(dest.url, dest.addresses, { method: 'GET', signal })
        : fetchImpl(url, { redirect: 'error', signal })), stopped);
      if (dest && resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(movedText('Telegram', resp.status));
      }
    } catch (err) {
      if (stopped.aborted || !isCurrent()) return undefined;
      throw new Error(shownError(errorText('Telegram', err), pollErrorSecrets));
    }
    if (!isCurrent()) {
      await resp.body?.cancel().catch(() => {});
      return undefined;
    }
    if (!resp.ok) {
      const { text, waitMs } = await refusalOf('Telegram', resp, TELEGRAM_STATUSES, LISTEN_SENTENCES);
      throw new TelegramPollHttpError(resp.status, shownError(text, pollErrorSecrets), waitMs);
    }
    const there = Date.parse(resp.headers.get('date') ?? '');
    this.telegramAheadMs = Number.isNaN(there) ? 0 : there - Date.now();
    let rawBody: unknown;
    try {
      rawBody = await readBoundedJsonStrict(resp, MAX_LIST_PAGE_BYTES, 'Telegram');
    } catch (err) {
      throw new Error(shownError(errorText('Telegram', err), pollErrorSecrets));
    }
    const body = (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody))
      ? (rawBody as {
          ok?: boolean;
          result?: unknown;
        })
      : {};
    if (!isCurrent()) return undefined;
    const updates: readonly unknown[] = Array.isArray(body.result) ? body.result : [];
    // What goes out from now on has a higher number than these.
    const newest = new Map(updates.flatMap((update) => {
      const { message } = NumberedUpdateSchema.safeParse(update).data ?? {};
      return message ? [[String(message.chat.id), message.message_id] as const] : [];
    }));
    for (const [chatId, number] of newest) this.telegramSends.saw({ botId: telegramBotOf(token), chatId }, number);
    return updates;
  }

  /**
   * Gives a message to the machine and channel it is for; false when the poll was stopped meanwhile. The others after the
   * first one are the rest of its album.
   */
  private async takeTelegramUpdate([updRaw, ...rest]: readonly unknown[], { botId, polled, sessionId, isCurrent, ingested }: {
    readonly botId: string;
    readonly polled: ChannelProfile;
    readonly sessionId: string | undefined;
    readonly isCurrent: () => boolean;
    readonly ingested: ChannelInboundMessage[];
  }): Promise<boolean> {
    if (!isCurrent()) return false;
    if (!updRaw || typeof updRaw !== 'object' || Array.isArray(updRaw)) return true;
    const upd = updRaw as {
      update_id?: number;
      /** It came here in a backup, see `keepFromBackup`. */
      isFromBackup?: boolean;
      /** See `keepUpdate`. */
      fetched?: FetchedByAnother;
      /** It never came here, see `keepMissed`. */
      isMissed?: boolean;
      message?: {
        message_id?: number;
        /** The second in which it was written. */
        date?: number;
        chat?: { id?: number | string; type?: string } | null;
        from?: { id?: number | string; is_bot?: boolean; username?: string; first_name?: string } | null;
      } | null;
    };
    const msg = (upd.message && typeof upd.message === 'object' && !Array.isArray(upd.message)) ? upd.message : undefined;
    const rawFrom = (msg?.from && typeof msg.from === 'object' && !Array.isArray(msg.from)) ? msg.from : undefined;
    const fromId = typeof rawFrom?.id === 'number' && Number.isSafeInteger(rawFrom.id)
      ? String(rawFrom.id)
      : (typeof rawFrom?.id === 'string' && /^-?\d+$/.test(rawFrom.id.trim()) ? rawFrom.id.trim() : '');
    // Require an explicit non-bot sender with a valid immutable from.id (reject missing msg.from / msg.from.id).
    if (!msg || !rawFrom || rawFrom.is_bot === true || !fromId) return true;
    const seen = albumSaid([updRaw, ...rest].map((update) => (update as { readonly message?: unknown }).message));
    // Somebody came into the group, or something else that nobody has written
    const isEmpty = ({ content, files }: Said): boolean => !content && !files;
    if (!upd.isMissed && isEmpty(seen)) return true;
    const { sharing } = this.options ?? {};
    const chatId = String(msg.chat?.id ?? '');
    const sender = `tg:${fromId}`;
    const place = `telegram:${botId}:${chatId}`;
    // The chat MUST explicitly match a non-HTTP target (never an HTTP URL or wildcard)
    const target = this.isFor(polled, place) ? polled : this.channelAt(place);
    if (target && typeof msg.date === 'number' && this.heard.wasStoppedAt(target.id, msg.date, this.telegramAheadMs)) return true;
    const isGroupChat = msg.chat?.type === 'group' || msg.chat?.type === 'supergroup' || chatId.startsWith('-');
    // Payment approvals require a verified 1:1 private owner DM (fail-closed: explicit private chat + sender matches chat)
    const isPrivateOwnerDm = !isGroupChat
      && /^[1-9]\d*$/.test(chatId)
      && msg.chat?.type === 'private'
      && fromId === chatId;
    const externalMessageId = upd.isMissed ? telegramMessageId(msg.message_id!) : typeof upd.update_id === 'number' ? telegramId(upd.update_id) : undefined;
    const listenerSessionId = target === polled ? sessionId || undefined : undefined;
    const isShared = externalMessageId !== undefined && !upd.isFromBackup
      && (sharing?.isShared(place) === true || (isPrivateOwnerDm && sharing?.isAwaited(place) === true));
    const { fetched } = upd;
    const read = upd.isMissed ? () => this.readMissed(target ?? polled, chatId, msg.message_id!) : undefined;
    const isAnswered = isShared && await sharing!.settle({
      place, id: externalMessageId, sender, ...seen, read, isGroup: isGroupChat, isDirect: isPrivateOwnerDm, sessionId: listenerSessionId,
      ...(typeof msg.message_id === 'number' ? { writtenAt: String(msg.message_id) } : {}),
      ...(fetched ? { cameAt: { from: fetched.from, to: fetched.to, since: fetched.since, fetched: fetched.isUnsure ? 'maybe' : 'yes' } } : {}),
    });
    if (!isCurrent()) return false;
    if (isAnswered) {
      for (const id of rest.map(updateIdOf)) if (id !== undefined) this.noteTaken({ place, id: telegramId(id) });
      return true;
    }
    const said = read ? await read() : seen;
    if (!isCurrent()) return false;
    if (!said || isEmpty(said)) return true;
    const { content, files } = said;

    // Enforce sender allowlist when configured, AND require an explicit sender allowlist for group/supergroup chats.
    if (!target || !this.isTelegramSenderAllowed(target, fromId, isGroupChat)) {
      const holder = target ?? polled;
      if (holder.quarantineNonOwner) {
        this.delegatedReviews.enqueue({ channelId: holder.id, sender, ...said });
        this.onChanged?.();
      }
    } else if (upd.isFromBackup) {
      this.keepFromBackup(target, { place, id: externalMessageId, sender, ...said });
      this.onChanged?.();
    } else if (!isShared) {
      const takenByPayments = isPrivateOwnerDm && !files && await this.offerReply(content);
      if (!isCurrent()) return false;
      if (!takenByPayments) {
        try {
          ingested.push(this.receiveInbound({ channelId: target.id, sender, ...said, sessionId: listenerSessionId, externalMessageId }));
        } catch (err) {
          if (!isDroppedInbound(err)) throw err;
        }
      }
    }
    return true;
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

  private reviewsFromBackup({ state = 'pending', channelId, isFromBackup = true }: WhichReviews): DelegatedReviewRecord[] {
    return state === 'pending' && isFromBackup ? this.waiting.undecided(channelId).map(reviewOf) : [];
  }

  countDelegatedReviews(which: WhichReviews): number {
    const ofUnknown = which.isFromBackup === true ? 0 : this.delegatedReviews.count(which.state, which.channelId);
    return this.reviewsFromBackup(which).length + ofUnknown;
  }

  /**
   * What waits for the user's decision: messages of a backup that no session had, and what unknown senders wrote on
   * Telegram. Those of unknown senders mark the verified session that reads them.
   */
  listDelegatedReviews(
    state?: DelegatedReviewState,
    sessionId?: string,
    { limit = 100, offset = 0, ...which }: Omit<WhichReviews, 'state'> & { readonly limit?: number | undefined; readonly offset?: number | undefined } = {},
  ): DelegatedReviewRecord[] {
    const cleanSessionId = sessionId?.trim() || this.options?.resolveCallerSessionId?.()?.trim() || undefined;
    const allFromBackup = this.reviewsFromBackup({ ...which, state });
    const fromBackup = allFromBackup.slice(offset, offset + limit);
    const reviews = which.isFromBackup === true || fromBackup.length === limit
      ? []
      : this.delegatedReviews.list(state, which.channelId, limit - fromBackup.length, Math.max(0, offset - allFromBackup.length));
    if (reviews.length > 0 && cleanSessionId && this.isVerifiedSession(cleanSessionId)) {
      for (const r of reviews) {
        const source = `${r.channelId}:${r.sender}`;
        this.exposure?.record(cleanSessionId, 'channel:telegram-delegated', source);
        this.options?.taintLedger?.recordRead(cleanSessionId, 'channel:telegram-delegated', source, `${r.sender}\n${r.content}`);
      }
    }
    return [...fromBackup, ...reviews.map(({ files, ...review }) => ({ ...review, content: inWords({ content: review.content, files }) }))];
  }

  /** Resolve a quarantined delegated Telegram message; when approved, immediately dispatches it into `receiveInbound`. */
  resolveDelegatedReview(
    id: string,
    decision: 'approved' | 'denied',
    sessionId?: string,
  ): { readonly review: ReturnType<DelegatedTelegramReviewQueue['resolve']>; readonly dispatched?: ChannelInboundMessage | undefined } {
    const cleanSessionId = sessionId?.trim() || undefined;
    if (this.waiting.hasName(id)) return this.resolveFromBackup(id, decision, cleanSessionId);
    if (decision === 'approved') {
      const pending = this.delegatedReviews.get(id);
      if (!pending || pending.state !== 'pending') {
        throw new Error('This message was already approved or rejected.');
      }
      const profile = this.getRawProfile(pending.channelId);
      if (!profile) throw new Error(CHANNEL_IS_GONE);
      if (!profile.enabled) throw switchedOff(profile);
    }
    const review = this.delegatedReviews.resolve(id, decision);
    this.onChanged?.();
    if (decision === 'approved') {
      const dispatched = this.receiveInbound({
        channelId: review.channelId,
        sender: review.sender,
        content: review.content,
        files: review.files,
        ...(cleanSessionId ? { sessionId: cleanSessionId } : {}),
        externalMessageId: `delegated_${review.id}`,
        fromReview: true,
      });
      return { review, dispatched };
    }
    return { review };
  }

  /** What the user himself had written goes to the agent as it would have when it arrived. */
  private resolveFromBackup(
    id: string,
    decision: 'approved' | 'denied',
    sessionId: string | undefined,
  ): { readonly review: DelegatedReviewRecord; readonly dispatched?: ChannelInboundMessage | undefined } {
    const waiting = this.waiting.undecided().find((message) => message.id === id);
    const profile = waiting && this.getRawProfile(waiting.record.channelId);
    if (decision === 'approved' && profile?.enabled === false) throw switchedOff(profile);
    const waitingId = this.waiting.decide(id, decision === 'approved');
    if (!waiting || waitingId === undefined) throw new Error('This message was already approved or rejected.');
    this.onChanged?.();
    const review = { ...reviewOf(waiting), state: decision, resolvedAt: Date.now() };
    if (decision === 'denied') return { review };
    const dispatched = { ...waiting.record, ...(sessionId ? { sessionId } : {}) };
    this.handOver(waitingId, dispatched);
    return { review, dispatched };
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
    if (!profile || profile.kind !== 'telegram') throw new Error(CHANNEL_IS_GONE);
    if (!profile.enabled) throw switchedOff(profile);
    this.stopTelegramPolling(channelId, { persistStopped: false });
    this.persistListenerSettings(channelId, {
      allowedSenderIds: opts?.allowedSenderIds,
      quarantineNonOwner: opts?.quarantineNonOwner,
    });
    this.telegramPolling.add(channelId);
    this.setListenerEnabledFlag(channelId, true);
    const gen = this.bumpStartGen(this.telegramPollGen, channelId);
    const rawInterval = opts?.intervalMs ?? TELEGRAM_POLL_MS;
    const baseIntervalMs = Number.isFinite(rawInterval)
      ? Math.max(1_000, Math.min(Math.floor(rawInterval), TELEGRAM_POLL_MAX_BACKOFF_MS))
      : TELEGRAM_POLL_MS;
    let consecutiveFailures = 0;
    const pauseMs = (): number => {
      if (!this.options?.sharing?.countEarlier()) return baseIntervalMs;
      return this.isHandingOver || this.earlierFetches.isWatched() ? HURRIED_POLL_MS : Math.min(baseIntervalMs, BESIDE_EARLIER_POLL_MS);
    };

    const scheduleNext = (delayMs: number): void => {
      if (this.disposed || (this.telegramPollGen.get(channelId) ?? 0) !== gen) return;
      const clampedDelay = Math.max(HURRIED_POLL_MS, Math.min(Math.floor(delayMs), TELEGRAM_POLL_MAX_BACKOFF_MS));
      const timer = setTimeout(() => {
        if (this.telegramPollTimers.get(channelId) === timer) {
          this.telegramPollTimers.delete(channelId);
        }
        if (this.disposed || (this.telegramPollGen.get(channelId) ?? 0) !== gen) return;
        // One request gets what is written in every chat of the bot, so the other channels only look whether it still runs.
        if (this.telegramPollInFlight.size > 0) {
          scheduleNext(pauseMs());
          return;
        }
        // After an error a short request shows sooner that Telegram can be reached again.
        void this.pollTelegram(channelId, opts?.sessionId, undefined, opts?.intervalMs === undefined && consecutiveFailures === 0).then(
          ({ isAtOnce, isUnsure }) => {
            if (this.disposed || (this.telegramPollGen.get(channelId) ?? 0) !== gen) return;
            if (!isUnsure) for (const loop of this.telegramLoops.values()) loop.worksAgain();
            scheduleNext(isAtOnce ? 0 : pauseMs());
          },
          (err) => {
            if (this.disposed || (this.telegramPollGen.get(channelId) ?? 0) !== gen) return;
            this.earlierFetches.looked(true);
            consecutiveFailures += 1;
            const safeMsg = shownError(err instanceof Error ? err.message : String(err));
            const isRefused = err instanceof TelegramPollHttpError
              ? err.status === 401 || err.status === 403
              : err instanceof Error && err.message === NOT_A_TELEGRAM_TOKEN;
            this.noteFailure(this.named(channelId), safeMsg, { isForGood: isRefused, countsWithinMs: 2 * TELEGRAM_POLL_MAX_BACKOFF_MS });
            this.noteTrouble(channelId, safeMsg, !isRefused);
            if (isRefused) {
              // No more polls with this token, until another one is saved.
              this.stopTelegramPolling(channelId, { persistStopped: false });
              this.changed();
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

    const moveNext = (delayMs: number): void => {
      const next = this.telegramPollTimers.get(channelId);
      if (!next) return;
      clearTimeout(next);
      scheduleNext(delayMs);
    };
    this.telegramLoops.set(channelId, {
      worksAgain: () => {
        this.noteTrouble(channelId);
        if (consecutiveFailures === 0) return;
        consecutiveFailures = 0;
        this.noteSuccess(this.named(channelId));
        moveNext(pauseMs());
      },
      askNow: () => moveNext(0),
    });
    const begin = (): void => scheduleNext(0);
    const whenReady = this.options?.sharing?.whenReady?.();
    if (whenReady) void whenReady.then(begin, begin);
    else begin();
  }

  stopTelegramPolling(channelId: string, opts?: { readonly persistStopped?: boolean | undefined }): boolean {
    const wasListening = this.telegramPolling.delete(channelId);
    this.telegramLoops.delete(channelId);
    if (this.telegramPolling.size === 0) this.earlierFetches.clear();
    if (opts?.persistStopped !== false) {
      this.setListenerEnabledFlag(channelId, false);
    }
    this.bumpStartGen(this.telegramPollGen, channelId);
    const ac = this.telegramPollControllers.get(channelId);
    if (ac) {
      this.telegramPollControllers.delete(channelId);
      try { ac.abort(); } catch { /* ignore */ }
    }
    clearTimeout(this.telegramPollTimers.get(channelId));
    this.telegramPollTimers.delete(channelId);
    return wasListening || ac !== undefined;
  }

  /** The messages of a verified payload that are for this channel. */
  private readWhatsAppPayload(
    profile: ChannelProfile,
    appSecret: string,
    rawBody: string,
    signatureHeader: string,
    sessionId?: string,
  ): ArrivedMessage[] {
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
    const out: ArrivedMessage[] = [];
    for (const m of parsed) {
      // However old it is: WhatsApp keeps sending what it could not deliver. One that was taken is known by its number.
      // Fail closed when metadata.phone_number_id is omitted or does not match the configured targetPhoneId.
      if (!m.phoneNumberId || m.phoneNumberId !== targetPhoneId) {
        continue;
      }
      if (normalizedTargetSender && normalizeWhatsAppPhone(m.from) !== normalizedTargetSender) {
        continue;
      }
      // Always record verified canonical m.from as sender — never let untrusted display names overwrite m.from.
      out.push({ place: `whatsapp:${profile.target}`, id: `wa_${m.id}`, sender: m.from, content: m.text, files: m.files, sessionId: cleanSessionId });
    }
    return out;
  }

  ingestWhatsAppWebhook(
    channelId: string,
    rawBody: string,
    signatureHeader: string,
    sessionId?: string,
    options?: { readonly resolvedAppSecret?: string | undefined },
  ): ChannelInboundMessage[] {
    const profile = this.getRawProfile(channelId);
    if (!profile || profile.kind !== 'whatsapp') throw new Error(CHANNEL_IS_GONE);
    if (!profile.enabled) throw switchedOff(profile);
    const appSecret =
      options?.resolvedAppSecret?.trim()
      || this.lookupSecret('WHATSAPP_APP_SECRET')
      || this.lookupSecret('whatsapp.appSecret');
    if (!appSecret) throw noAppSecret();
    if (isUnresolvedSecretRef(appSecret)) throw this.notGiven('WHATSAPP_APP_SECRET');
    const out: ChannelInboundMessage[] = [];
    for (const { id, sender, content, files, sessionId: boundTo } of this.readWhatsAppPayload(profile, appSecret, rawBody, signatureHeader, sessionId)) {
      try {
        out.push(this.receiveInbound({ channelId, sender, content, files, sessionId: boundTo, externalMessageId: id }));
      } catch (err) {
        if (!isDroppedInbound(err)) throw err;
      }
    }
    return out;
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
    options?: { readonly resolvedAppSecret?: string | undefined },
  ): Promise<ChannelInboundMessage[]> {
    const profile = this.getRawProfile(channelId);
    if (!profile || profile.kind !== 'whatsapp') throw new Error(CHANNEL_IS_GONE);
    if (!profile.enabled) throw switchedOff(profile);
    let appSecret = options?.resolvedAppSecret?.trim();
    if (!appSecret) {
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
    if (!appSecret) throw noAppSecret();
    if (isUnresolvedSecretRef(appSecret)) throw this.notGiven('WHATSAPP_APP_SECRET');
    const out: ChannelInboundMessage[] = [];
    for (const message of this.readWhatsAppPayload(profile, appSecret, rawBody, signatureHeader, sessionId)) {
      try {
        const passed = await this.pass(message, channelId);
        if (typeof passed === 'object') out.push(passed);
      } catch (err) {
        if (!isDroppedInbound(err)) throw err;
      }
    }
    return out;
  }

  /**
   * Begins a connection that listens to a channel. The error says why that is not possible, and so does the channel then.
   * When the service can't be reached it is tried again until it can, and not when the service refuses.
   */
  private async connect<Connection extends { start(): Promise<void>; stop(): void }>(
    connections: Map<string, Connection>,
    starts: ReadonlyMap<string, number>,
    { id, kind }: ChannelProfile,
    connection: Connection,
    secrets: readonly string[],
  ): Promise<void> {
    const start = starts.get(id);
    const giveUp = (): void => {
      if (connections.get(id) === connection) {
        connections.delete(id);
        this.endMissed(id);
      }
      connection.stop();
    };
    // What was wrong before says nothing about what the user begins now.
    if (!this.beginning.has(id)) {
      this.endRetry(id);
      this.noteTrouble(id);
    }
    // It is there before it has begun, so that a stop can end that.
    connections.set(id, connection);
    this.connecting.add(connection);
    if (kind !== 'ntfy') this.opening.add(id);
    // The next try of one that could not be reached shows nothing new.
    if (!this.troubles.has(id)) this.onChanged?.();
    try {
      await connection.start();
    } catch (err) {
      giveUp();
      const why = shownError(errorText(serviceName(kind), err), [...secrets]);
      if (this.disposed || starts.get(id) !== start) throw new Error(why);
      if (!this.beginning.has(id) && mayPass(serviceName(kind), err)) {
        this.setListenerEnabledFlag(id, true);
        this.retryLater(id);
      }
      const isRefused = err instanceof TokenRefusedError;
      const isTriedAgain = !isRefused && (this.beginning.has(id) || this.retries.has(id));
      this.noteTrouble(id, why, isTriedAgain);
      throw new (isRefused ? TokenRefusedError : Error)(troubleText(why, isTriedAgain));
    } finally {
      this.connecting.delete(connection);
    }
    if (this.disposed || starts.get(id) !== start) giveUp();
    else this.setListenerEnabledFlag(id, true);
  }

  /** The service refuses a connection for good, for example because its token was withdrawn. */
  private refused(connections: Map<string, { stop(): void }>, channelId: string, connection: { stop(): void }, why: string): void {
    if (connections.get(channelId) !== connection) return;
    connections.delete(channelId);
    connection.stop();
    this.endMissed(channelId);
    this.noteTrouble(channelId, why);
    this.changed();
  }

  /** Why nothing comes from a channel that is listened to; without `why`, it comes again. */
  private noteTrouble(channelId: string, why?: string, isTriedAgain = false): void {
    const text = why === undefined ? undefined : troubleText(why, isTriedAgain);
    const wasOpening = this.opening.delete(channelId);
    const before = this.troubles.get(channelId);
    // One without an earlier reason said "Connecting…" until now.
    if (before === text && !(wasOpening && before === undefined)) return;
    if (text === undefined) this.troubles.delete(channelId);
    else this.troubles.set(channelId, text);
    this.onChanged?.();
  }

  async startSlackSocketMode(
    channelId: string,
    sessionId?: string,
    opts?: { readonly allowedSenderIds?: readonly string[] | undefined },
  ): Promise<void> {
    if (this.disposed) return;
    const profile = this.getRawProfile(channelId);
    if (!profile || profile.kind !== 'slack') throw new Error(CHANNEL_IS_GONE);
    if (!profile.enabled) throw switchedOff(profile);
    if (/^https?:\/\//i.test(profile.target)) {
      throw new Error(`"${profile.label}" is saved with a webhook address, which can only send. To read what is written there, enter the ID of the Slack channel instead.`);
    }
    const maybeToken = this.resolveSecretSyncOrAsync('SLACK_APP_TOKEN');
    let appToken: string | undefined;
    if (maybeToken instanceof Promise) {
      this.stopSlackSocketMode(channelId, { persistStopped: false });
      const gen = this.bumpStartGen(this.slackStartGen, channelId);
      appToken = await maybeToken;
      if (this.disposed || this.slackStartGen.get(channelId) !== gen) return;
    } else {
      appToken = maybeToken;
      if (!appToken) throw noTokenSaved('the Slack app', 'SLACK_APP_TOKEN');
      this.stopSlackSocketMode(channelId, { persistStopped: false });
      this.bumpStartGen(this.slackStartGen, channelId);
    }
    if (!appToken) throw noTokenSaved('the Slack app', 'SLACK_APP_TOKEN');
    // Saved before the client starts, so the first message already meets it.
    this.persistListenerSettings(channelId, { allowedSenderIds: opts?.allowedSenderIds });
    const secrets = secretsOf(profile, appToken);
    let missed: MissedMessages | undefined;
    let isConnected = false;
    const hear = (): void => {
      const now = this.readableProfile(channelId);
      if (now && !isGivenByName('slack', now.target)) missed = this.watchForMissed(now, sessionId?.trim() || undefined);
    };
    hear();
    this.onChatKnown.set(channelId, () => {
      hear();
      if (isConnected) missed?.begin();
    });
    const client = new SlackSocketModeClient({
      appToken,
      fetchImpl: this.options?.fetchImpl,
      dnsLookupFn: this.options?.dnsLookupFn,
      webSocketFactory: this.options?.webSocketFactory,
      onReady: () => {
        this.noteTrouble(channelId);
        isConnected = true;
        if (missed) missed.begin();
        else void this.findSlackChat(profile).catch(() => {});
      },
      onStateChange: (state, why = '') => {
        if (state !== 'connected') isConnected = false;
        if (state === 'disconnected') missed?.interrupted(client.aliveAt);
        else if (state === 'fatal') this.refused(this.slackSockets, channelId, client, shownError(why, secrets));
        else if (state === 'error') this.noteTrouble(channelId, shownError(why, secrets), true);
      },
      onEvent: (ev) => {
        // Explicit event-type allowlist: only ingest user message / app_mention events
        if (!SLACK_ALLOWED_EVENT_TYPES.has(ev.type)) return;
        // Ignore bot/self messages and non-content message subtypes (message_changed, message_deleted, etc.)
        const subtype = typeof ev.raw['subtype'] === 'string' ? ev.raw['subtype'] : undefined;
        if (ev.raw['bot_id'] || (subtype !== undefined && !SLACK_ALLOWED_SUBTYPES.has(subtype))) return;
        const said = slackSaid(ev.raw);
        if (ev.channelId && ev.sender && (said.content || said.files)) {
          // Prioritize clientMsgId / (channelId, eventTs) BEFORE eventId so dual `app_mention` + `message`
          // deliveries for the same Slack message deduplicate cleanly.
          const stableExternalId = slackMessageId(ev.channelId, { clientMsgId: ev.clientMsgId, ts: ev.eventTs })
            ?? (ev.eventId ? `slack_ev_${ev.eventId}` : ev.envelopeId ? `slack_${ev.envelopeId}` : undefined);
          // Strict channel scoping: an event outside this channel only counts for the one that is set up for it
          const now = this.readableProfile(channelId);
          const isOwn = now !== undefined && this.isFor(now, `slack:${ev.channelId}`);
          this.receiveFromSlack({
            slackChannel: ev.channelId,
            sender: ev.sender,
            ...said,
            event: ev.type,
            id: stableExternalId,
            writtenAt: ev.eventTs,
            sessionId: isOwn ? sessionId?.trim() || undefined : undefined,
          }, isOwn ? channelId : undefined).catch(() => { /* a repeat, an account that is not added, or the one-time code */ });
        }
      },
    });
    await this.connect(this.slackSockets, this.slackStartGen, profile, client, secrets);
  }

  stopSlackSocketMode(channelId: string, opts?: { readonly persistStopped?: boolean | undefined }): boolean {
    this.onChatKnown.delete(channelId);
    this.endMissed(channelId);
    if (opts?.persistStopped !== false) {
      this.setListenerEnabledFlag(channelId, false);
      this.heard.forget(channelId);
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
    if (!profile || profile.kind !== 'discord') throw new Error(CHANNEL_IS_GONE);
    if (!profile.enabled) throw switchedOff(profile);
    if (/^https?:\/\//i.test(profile.target) || !/^\d{1,32}$/.test(profile.target.trim())) {
      throw new Error(`To read what is written in "${profile.label}", enter the ID of the Discord channel, which is a long number. A webhook address can only send.`);
    }
    const maybeToken = this.resolveSecretSyncOrAsync('DISCORD_BOT_TOKEN');
    let botToken: string | undefined;
    if (maybeToken instanceof Promise) {
      this.stopDiscordGateway(channelId, { persistStopped: false });
      const gen = this.bumpStartGen(this.discordStartGen, channelId);
      botToken = await maybeToken;
      if (this.disposed || this.discordStartGen.get(channelId) !== gen) return;
    } else {
      botToken = maybeToken;
      if (!botToken) throw noTokenSaved('Discord', 'DISCORD_BOT_TOKEN');
      this.stopDiscordGateway(channelId, { persistStopped: false });
      this.bumpStartGen(this.discordStartGen, channelId);
    }
    if (!botToken) throw noTokenSaved('Discord', 'DISCORD_BOT_TOKEN');
    this.persistListenerSettings(channelId, { allowedSenderIds: opts?.allowedSenderIds });
    const missed = this.watchForMissed(profile, sessionId || undefined);
    const secrets = secretsOf(profile, botToken);
    const gw = new DiscordGatewayClient({
      botToken,
      fetchImpl: this.options?.fetchImpl,
      dnsLookupFn: this.options?.dnsLookupFn,
      webSocketFactory: this.options?.webSocketFactory,
      onStateChange: (state, why = '') => {
        if (state === 'fatal') this.refused(this.discordGateways, channelId, gw, shownError(why, secrets));
        else if (state === 'error') this.noteTrouble(channelId, shownError(why, secrets), true);
        else if (state === 'disconnected') missed.interrupted();
        else {
          this.noteTrouble(channelId);
          missed.begin();
        }
      },
      onMessage: (msg) => {
        if (msg.isBot || msg.isSystem) return;
        // Strict channel scoping: ignore messages from guild/DM channels other than profile.target
        if (msg.channelId !== profile.target) return;
        const cameAt = around(Date.now());
        missed.live(msg.id, () => this.pass({
          place: `discord:${msg.channelId}`,
          id: discordMessageId(msg.id),
          sender: `discord:${msg.authorId}`,
          content: msg.content,
          files: msg.files,
          cameAt,
          sessionId: sessionId || undefined,
        }, channelId)).catch(() => { /* a repeat, an account that is not added, or the one-time code */ });
      },
    });
    await this.connect(this.discordGateways, this.discordStartGen, profile, gw, secrets);
  }

  stopDiscordGateway(channelId: string, opts?: { readonly persistStopped?: boolean | undefined }): boolean {
    this.endMissed(channelId);
    if (opts?.persistStopped !== false) {
      this.setListenerEnabledFlag(channelId, false);
      this.heard.forget(channelId);
    }
    this.bumpStartGen(this.discordStartGen, channelId);
    const existing = this.discordGateways.get(channelId);
    if (!existing) return false;
    existing.stop();
    this.discordGateways.delete(channelId);
    return true;
  }

  /** The token for a topic. Where a server is entered with it, the topics of other servers are open to everyone and get none. */
  private async ntfyTokenFor(topicUrl: string): Promise<string | undefined> {
    const topic = new URL(topicUrl);
    const token = await this.lookupSecretAsync('NTFY_ACCESS_TOKEN');
    const server = token && await this.lookupSecretAsync('NTFY_SERVER_URL');
    if (!token) return undefined;
    // Unencrypted it goes only to a server at home.
    if (topic.protocol === 'http:' && !isAtHome(await this.ownDestination(topicUrl, 'the ntfy topic', false, this.end.signal))) return undefined;
    if (!server) return token;
    // GoodVibes up to 4.4 also saved a name alone, such as ntfy.example.com.
    const address = /^[a-z][a-z0-9+.-]*:\/\//i.test(server) ? server : `https://${server}`;
    return URL.canParse(address) && new URL(address).origin === topic.origin ? token : undefined;
  }

  /**
   * Takes the messages of a topic in their order and each once, and keeps how far it has got, so that ntfy can send
   * what was written while GoodVibes was off.
   */
  private ntfyIntake(channelId: string, { isListening, seenSince, take, leaveOut }: {
    readonly isListening: () => boolean;
    /** What another run of GoodVibes has done with what was written since then. */
    readonly seenSince: (time: number) => Promise<SeenOnNtfy>;
    /** `cameAt` is missing for what was written before the connection. */
    readonly take: (ev: NtfyInboundEvent, cameAt?: ArrivedMessage['cameAt']) => Promise<unknown>;
    readonly leaveOut: (ev: NtfyInboundEvent) => Promise<unknown>;
  }): NtfyIntake {
    const { heard } = this;
    const arrived = new Set<string>();
    let inOrder: Promise<unknown> = Promise.resolve();
    let isBehind = false;
    /** What was written between these times comes now, but was missed. */
    let missed: { readonly from: number; readonly to: number; seen?: Promise<SeenOnNtfy> } | undefined;
    const settle = async (ev: NtfyInboundEvent, cameAt: ArrivedMessage['cameAt']): Promise<unknown> => {
      if (!missed || ev.timeMs > missed.to * 1000) return take(ev, cameAt);
      missed.seen ??= seenSince(missed.from);
      const { seen, marked } = await missed.seen;
      if (marked.has(ev.id)) return undefined;
      return seen.has(ev.id) ? leaveOut(ev) : take(ev);
    };
    return {
      since: () => heard.of(channelId).time,
      onOpen: (time) => {
        const from = heard.of(channelId).time;
        if (from === undefined) heard.keep(channelId, { time, ids: [] });
        missed = from === undefined ? undefined : { from, to: time };
      },
      onMessage: (ev) => {
        const time = Math.floor(ev.timeMs / 1000);
        const before = heard.of(channelId);
        // ntfy sends the messages of the last second again.
        if (arrived.has(ev.id) || (before.time === time && before.ids?.includes(ev.id))) return;
        arrived.add(ev.id);
        const cameAt = around(Date.now());
        inOrder = inOrder.then(() => settle(ev, cameAt)).then(() => true, isDroppedInbound).then((isSettled) => {
          arrived.delete(ev.id);
          // What could not be taken before GoodVibes ended is fetched again at the next start, and what follows it too.
          isBehind ||= !isSettled || this.disposed;
          if (isBehind || !isListening()) return;
          const last = heard.of(channelId);
          if (last.time === undefined || last.time < time) heard.keep(channelId, { time, ids: [ev.id] });
          else if (last.time === time) heard.keep(channelId, { time, ids: [...last.ids ?? [], ev.id] });
          if (arrived.size === 0) this.tellLeftOut(channelId);
        });
      },
    };
  }

  async startNtfySubscriber(channelId: string, sessionId?: string): Promise<void> {
    if (this.disposed) return;
    const profile = this.getRawProfile(channelId);
    if (!profile || profile.kind !== 'ntfy') throw new Error(CHANNEL_IS_GONE);
    if (!profile.enabled) throw switchedOff(profile);
    this.stopNtfySubscriber(channelId, { persistStopped: false });
    const gen = this.bumpStartGen(this.ntfyStartGen, channelId);
    const accessToken = await this.ntfyTokenFor(profile.target);
    if (this.disposed || this.ntfyStartGen.get(channelId) !== gen) return;
    const place = `ntfy:${profile.target}`;
    const arrivedMessage = (ev: NtfyInboundEvent, cameAt: ArrivedMessage['cameAt']): ArrivedMessage => ({
      place,
      id: ntfyMessageId(ev.id),
      sender: ev.title ?? ev.topic,
      ...ntfySaid(ev),
      writtenAt: String(Math.floor(ev.timeMs / 1000)),
      // It gives the second only.
      cameAt: cameAt ?? { from: ev.timeMs, to: ev.timeMs + 999 },
      sessionId: sessionId || undefined,
    });
    const secrets = secretsOf(profile, accessToken);
    const intake = this.ntfyIntake(channelId, {
      isListening: () => this.ntfySubscribers.get(channelId) === sub,
      seenSince: (since) => seenOnNtfy({
        call: this.callService, token: accessToken, topicUrl: profile.target, since, own: this.ownMessages(place), signal: sub.stopping,
      }),
      take: (ev, cameAt) => this.pass(arrivedMessage(ev, cameAt), channelId),
      leaveOut: (ev) => this.leaveOut(arrivedMessage(ev, undefined), channelId, ev.timeMs),
    });
    const sub: NtfySubscriber = new NtfySubscriber({
      topicUrl: profile.target,
      ...(accessToken ? { accessToken } : {}),
      fetchImpl: this.options?.fetchImpl,
      dnsLookupFn: this.options?.dnsLookupFn,
      ...intake,
      onOpen: (time) => {
        this.noteTrouble(channelId);
        intake.onOpen?.(time);
      },
      onRefused: (why) => this.refused(this.ntfySubscribers, channelId, sub, shownError(why, secrets)),
      onTrouble: (why) => this.noteTrouble(channelId, shownError(why, secrets), true),
    });
    await this.connect(this.ntfySubscribers, this.ntfyStartGen, profile, sub, secrets);
  }

  stopNtfySubscriber(channelId: string, opts?: { readonly persistStopped?: boolean | undefined }): boolean {
    if (opts?.persistStopped !== false) {
      this.setListenerEnabledFlag(channelId, false);
      this.heard.forget(channelId);
    }
    this.bumpStartGen(this.ntfyStartGen, channelId);
    const existing = this.ntfySubscribers.get(channelId);
    if (!existing) return false;
    existing.stop();
    this.ntfySubscribers.delete(channelId);
    return true;
  }

  /**
   * The channels of the user's own Telegram chats that are listened to, the ones an answer about a purchase is taken
   * from, or only `askedIn` when that is one of them.
   */
  ownerChats(askedIn?: string): readonly string[] {
    /** One channel for each chat. */
    const chats = new Map<string, string>();
    for (const { id, kind, enabled } of this.listProfiles()) {
      if (kind !== 'telegram' || !enabled || !this.isListenerActive(id)) continue;
      try {
        const { chatId } = parseTelegramTarget(this.getRawProfile(id)?.target ?? '');
        if (/^[1-9]\d*$/.test(chatId) && (id === askedIn || !chats.has(chatId))) chats.set(chatId, id);
      } catch {
        // A chat whose target can't be read gets nothing.
      }
    }
    const ids = [...chats.values()];
    return askedIn !== undefined && ids.includes(askedIn) ? [askedIn] : ids;
  }

  /** A token goes out unencrypted only to a server at home. */
  private readonly callService: ServiceCall = (method, url, init = {}) => this.request(method, url, init, init.headers?.['authorization'] !== undefined);

  private ownDestination(address: string, what: string, isSecret: boolean, signal: AbortSignal | undefined): Promise<ResolvedDestination> {
    const { fetchImpl = fetch, dnsLookupFn } = this.options ?? {};
    return ownDestination(address, what, { isSecret, isLookedUp: fetchImpl === fetch || dnsLookupFn !== undefined, dnsLookupFn, signal });
  }

  private async request(method: string, rawUrl: string, init: NonNullable<Parameters<ServiceCall>[2]>, isSecret: boolean, service = 'The service'): Promise<Response> {
    const resp = await this.answerOf(method, rawUrl, init, isSecret, service);
    if (resp.status >= 300 && resp.status < 400) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(movedText(service, resp.status));
    }
    return resp;
  }

  /** One that leads on to another address comes as it is, and is not followed. */
  private async answerOf(method: string, rawUrl: string, { headers = {}, body, signal: stopped }: NonNullable<Parameters<ServiceCall>[2]>, isSecret: boolean, service: string): Promise<Response> {
    const fetchImpl = this.options?.fetchImpl ?? fetch;
    const dest = await this.ownDestination(rawUrl, service, isSecret, stopped);
    const init = { method, headers: { ...headers }, ...(body !== undefined ? { body } : {}) };
    return requestUntilSilent(service, (signal) => (fetchImpl === fetch && dest.addresses.length > 0
      ? pinnedHttpRequestAnyAddress(dest.url, dest.addresses, { ...init, signal })
      : fetchImpl(dest.url.toString(), { ...init, signal, redirect: 'manual' })), stopped);
  }

  /**
   * Gets a file that came with a message, and gives its content to `write`. That begins anew when the content breaks off.
   * The error says why it could not be had.
   */
  async fetchFile<T>(channelId: string, file: ArrivedFile, write: (content: AsyncIterable<Uint8Array>) => Promise<T>, signal: AbortSignal): Promise<T> {
    const service = serviceName(file.at.service);
    const secrets = new Set<string>();
    const asking: FileAsking = {
      signal,
      ask: (address, headers = {}) =>
        this.answerOf('GET', address, { headers: { 'user-agent': `GoodVibes/${GOODVIBES_VERSION}`, ...headers }, signal }, headers['authorization'] !== undefined, service),
      token: async (key) => {
        const token = await this.lookupSecretAsync(key);
        if (!token) throw new Error(noneSaved('token', key));
        secrets.add(token);
        return token;
      },
      ntfy: async () => {
        const topicUrl = this.getRawProfile(channelId)?.target;
        if (topicUrl === undefined) throw new Error(CHANNEL_IS_GONE);
        return { topicUrl, token: await this.ntfyTokenFor(topicUrl) };
      },
    };
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await write(contentOf(file, asking));
      } catch (err) {
        signal.throwIfAborted();
        const isPassing = err instanceof FileLaterError || noAnswerOf(service, err) !== undefined;
        const wait = Math.max(FILE_AGAIN_MS[attempt] ?? Infinity, err instanceof FileLaterError ? err.waitMs ?? 0 : 0);
        if (!isPassing || wait > FILE_WAIT_MS) throw new Error(shownError(errorText(service, err), [...secrets]));
        await pause(wait, [signal]);
        signal.throwIfAborted();
      }
    }
  }

  /** Puts a text that is not sent by itself among those that did not arrive, where the user can send it again. */
  keepUndelivered(channelId: string, text: string, errorReason: string): void {
    const target = this.getRawProfile(channelId)?.target;
    if (target === undefined) return;
    this.dlq.enqueue({ channelId, maskedTarget: maskChannelTarget(target), rawTarget: target, text, errorReason });
    this.onChanged?.();
  }

  /**
   * Sends a text of any length, in as many messages as the channel needs. The texts of a channel go out one after the
   * other. Throws when it was not even tried, as without a token.
   */
  async send(channelId: string, text: string, opts: SendOptions = {}): Promise<Delivery> {
    const before = this.sending.get(channelId);
    const { stop } = opts;
    const sent = (async (): Promise<Delivery> => {
      // Stopped while others go out, it doesn't wait for them.
      if (before) await Promise.race([before, ...(stop ? [aborted(stop)] : [])]);
      return await this.sendText(channelId, text, opts);
    })();
    const settled = sent.then(() => before, () => before);
    this.sending.set(channelId, settled);
    try {
      return await sent;
    } finally {
      if (this.sending.get(channelId) === settled) this.sending.delete(channelId);
    }
  }

  /** Lets the messages that are on their way arrive, and sends no more. What is left of a text is kept. */
  async stopSending(): Promise<void> {
    this.end.abort();
    await Promise.all(this.sending.values());
  }

  /** What the service answers may be the number of a message that is shown in the channel already. */
  private async onItsWay<T>(request: Promise<T>): Promise<T> {
    const settled = request.then(() => {}, () => {}).then(() => { this.asking.delete(settled); });
    this.asking.add(settled);
    return request;
  }

  /** Later, a message of GoodVibes that is not known here is one of another run of it. */
  private noteSent({ id: channelId, kind, target }: ChannelProfile, messageId: string): void {
    const place = placeOf(kind, target, this.telegramBotId);
    // Also of a channel that isn't listened to, as none is when GoodVibes is ending: a message whose answer got lost is looked for among them.
    if (place !== undefined || this.disposed) this.dedup.claim(`${channelId}:${messageId}`);
    if (place !== undefined && !this.disposed) this.noteTaken({ place, id: messageId });
  }

  private async sendText(channelId: string, text: string, opts: SendOptions): Promise<Delivery> {
    if (this.isClosed) {
      throw new Error(SWITCHED_OFF);
    }
    const profile = this.getRawProfile(channelId);
    if (!profile) throw new Error(CHANNEL_IS_GONE);
    if (!profile.enabled) throw switchedOff(profile);
    const errorSecrets = extractTargetSecrets(profile.target);
    const addErrorSecret = (secret: string | undefined): void => {
      const trimmed = secret?.trim();
      if (trimmed && trimmed.length >= 4) errorSecrets.push(trimmed);
    };

    const onceId = opts.onceId ?? randomUUID();
    const record = (delivery: Delivery): Delivery => {
      if (delivery.delivered) {
        this.noteSuccess(profile);
        return delivery;
      }
      const error = delivery.error ? shownError(delivery.error, errorSecrets) : 'it was refused, and no reason was given';
      const { rest = text, triedAt, isStopped, isCutShort } = delivery;
      const undelivered = { ...delivery, error };
      if (isStopped) return undelivered;
      if (!opts.skipDlq && !(isCutShort && opts.onMessage)) {
        this.dlq.enqueue({
          channelId: profile.id,
          maskedTarget: maskChannelTarget(givenTarget(profile)),
          rawTarget: givenTarget(profile),
          text: rest,
          errorReason: error,
          onceId,
          triedAt,
        });
        this.onChanged?.();
      }
      if (isCutShort) return undelivered;
      if (!opts.isNotice) this.noteFailure(profile, error);
      return undelivered;
    };
    const notTried = (err: unknown): Error =>
      new Error(`The message was not sent: ${record({ delivered: false, error: err instanceof Error ? err.message : String(err) }).error}`);

    const end = opts.end ? AbortSignal.any([this.end.signal, opts.end]) : this.end.signal;
    if (end.aborted) return record({ delivered: false, error: 'GoodVibes ended before it was sent.', triedAt: opts.triedAt, foundBy: opts.foundBy, isCutShort: true });

    if (this.outbound) {
      let outcome: Delivery;
      try {
        outcome = await this.outbound(profile, text);
      } catch (err) {
        throw notTried(err);
      }
      return record(outcome);
    }

    const fetchImpl = this.options?.fetchImpl ?? fetch;
    const isUrl = /^https?:\/\//i.test(profile.target);
    const service = serviceName(profile.kind);

    const post = (rawUrl: string, headers: Readonly<Record<string, string>>, body: string, stop: AbortSignal | undefined, isSecret = true): Promise<Response> =>
      this.request('POST', rawUrl, { headers, body, ...(stop ? { signal: stop } : {}) }, isSecret, service);

    const sentOf = async (resp: Response, meaning?: Parameters<typeof refusalOf>[2]): Promise<Sent> => {
      if (!resp.ok) return { refusal: await refusalOf(service, resp, meaning) };
      await resp.body?.cancel().catch(() => {});
      return {};
    };
    /** What is asked about a message whose answer got lost. */
    const asked = (messageId: (id: string) => string, message: string, id: string, since: number): Asked => ({
      call: this.callService,
      id,
      text: message,
      since,
      onFound: (found) => this.noteSent(profile, messageId(found)),
      isAnother: (found) => this.dedup.has(`${profile.id}:${messageId(found)}`) || this.isTaken({ place: `${profile.kind}:${profile.target.trim()}`, id: messageId(found) }),
    });
    /**
     * The service has taken a message, and its number got lost with the rest of the answer. It is looked for, or the next
     * message with the same words could be taken for this one.
     */
    const withoutNumber = async (lookUp: () => Promise<boolean | undefined>): Promise<Sent> => (
      await lookUp().catch(() => false) === false ? { noAnswer: sentUnreadable(service, 'only a part of it came'), isEndUnknown: true } : {}
    );

    let route: Route;
    try {
      if (profile.kind === 'telegram' && !isUrl) {
        const rawToken = await this.lookupSecretAsync('TELEGRAM_BOT_TOKEN');
        addErrorSecret(rawToken);
        if (!rawToken) throw noTokenSaved('Telegram', 'TELEGRAM_BOT_TOKEN');
        const token = assertValidTelegramToken(rawToken);
        addErrorSecret(token);
        const telegramChatId = parseTelegramTarget(profile.target).chatId;
        // A group goes on being written to by its name. A person can only be written to by ID.
        const to = telegramChatId.startsWith('-') ? parseTelegramTarget(givenTarget(profile)).chatId : telegramChatId;
        const chat ={ botId: telegramBotOf(token), chatId: telegramChatId };
        const place = `telegram:${chat.botId}:${telegramChatId}`;
        const { sharing } = this.options ?? {};
        const sends = this.telegramSends;
        const telegram = new TelegramDelivery({
          sends,
          numbers: this.numbersIn(telegramChatId),
          chat,
          ask: this.askingTelegram(token),
          isAnother: async (number) => {
            const known = { place, id: telegramMessageId(number) };
            return this.isTaken(known) || await sharing?.isKnown(known) === true;
          },
          onArrived: (number, from) => {
            if (!sharing?.isShared(place)) return;
            this.noteSent(profile, telegramMessageId(number));
            this.numbersIn(telegramChatId).sent(number, { chatId: telegramChatId, from, to: Date.now() });
          },
        });
        let isFirstTry = false;
        route = {
          service,
          limit: TELEGRAM_CHARS,
          goesOut: (id) => {
            isFirstTry = sends.goesOut(id, profile.id, chat);
            return String(sends.of(id, chat)?.after ?? 0);
          },
          send: async (message, id, stop) => {
            const from = Date.now();
            const resp = await post(
              `https://api.telegram.org/bot${token}/sendMessage`,
              { 'content-type': 'application/json' },
              JSON.stringify({ chat_id: to, text: message }),
              stop,
            );
            if (!resp.ok) {
              if (isFirstTry && resp.status < 500) sends.forget(id);
              return sentOf(resp, TELEGRAM_STATUSES);
            }
            const sent = TelegramSentSchema.safeParse(await resp.json().catch(() => undefined)).data?.result;
            if (sent?.chat) this.knowChat(profile.id, String(sent.chat.id));
            const number = sent?.message_id;
            if (number === undefined) return withoutNumber(() => telegram.isThere(message, id, from));
            // It has arrived, whatever comes of the rest.
            await telegram.arrived(message, id, number, from, stop).catch(() => {});
            return {};
          },
          isThere: (message, id, since, foundBy) => {
            if (foundBy !== undefined) sends.triedElsewhere(id, profile.id, chat, Number(foundBy));
            return telegram.isThere(message, id, since);
          },
        };
      } else if (profile.kind === 'slack' && !isUrl) {
        const token = await this.lookupSecretAsync('SLACK_BOT_TOKEN');
        addErrorSecret(token);
        if (!token) throw noTokenSaved('the Slack bot', 'SLACK_BOT_TOKEN');
        // Slack takes a name only for writing.
        const [channel, to] = [profile.target.trim(), givenTarget(profile).trim()];
        const messageId = (ts: string): string => slackMessageId(channel, { ts })!;
        // Slack gives it back only to an app, which a token of another kind may not be.
        let isMarked = true;
        const send = async (message: string, id: string, stop: AbortSignal | undefined): Promise<Sent> => {
          const resp = await post(
            'https://slack.com/api/chat.postMessage',
            { 'content-type': 'application/json', authorization: `Bearer ${token}` },
            JSON.stringify({ channel: to, text: toSlack(message),...(isMarked ? { metadata: { event_type: SLACK_MESSAGE, event_payload: { id } } } : {}) }),
            stop,
          );
          if (!resp.ok) return sentOf(resp);
          const { ok, error, ts, channel: chat } = SlackSaidSchema.catch({}).parse(await readBoundedJsonStrict(resp, 64 * 1024, service));
          if (ok) {
            if (chat !== undefined) this.knowChat(profile.id, chat, ts);
            if (ts !== undefined) this.noteSent(this.readableProfile(profile.id) ?? profile, slackMessageId(chat ?? channel, { ts })!);
            return {};
          }
          // With one of these, Slack may have done it all the same.
          if (!isMarked || !error?.includes('metadata')) return { refusal: refusalSaid(service, error), isEndUnknown: /^(?:fatal|internal)_error$/.test(error ?? '') };
          isMarked = false;
          return send(message, id, stop);
        };
        route = {
          service,
          limit: SLACK_CHARS,
          sizeOf: sizeInSlack,
          send,
          isThere: async (message, id, since) => (isMarked ? hasArrivedInSlack(asked(messageId, message, id, since), token, channel) : undefined),
        };
      } else if (profile.kind === 'discord' && !isUrl) {
        const token = await this.lookupSecretAsync('DISCORD_BOT_TOKEN');
        addErrorSecret(token);
        if (!token) throw noTokenSaved('Discord', 'DISCORD_BOT_TOKEN');
        const safeChan = discordChannelId(profile.target);
        route = {
          service,
          limit: DISCORD_CHARS,
          onceForMs: DISCORD_ONCE_FOR_MS,
          send: async (message, id, stop) => {
            const from = Date.now();
            const resp = await post(
              `https://discord.com/api/v10/channels/${safeChan}/messages`,
              { 'content-type': 'application/json', authorization: `Bot ${token}` },
              JSON.stringify({ content: message, nonce: id, enforce_nonce: true, allowed_mentions: CALLED_IN_DISCORD }),
              stop,
            );
            if (!resp.ok) return sentOf(resp);
            const said = await readBoundedJsonStrict(resp, 1024 * 1024, 'Discord').catch(() => undefined) as { readonly id?: unknown } | null | undefined;
            if (typeof said?.id !== 'string') return withoutNumber(() => hasArrivedInDiscord(asked(discordMessageId, message, id, from), token, safeChan));
            this.noteSent(profile, discordMessageId(said.id));
            return {};
          },
          isThere: (message, id, since) => hasArrivedInDiscord(asked(discordMessageId, message, id, since), token, safeChan),
        };
      } else if (profile.kind === 'whatsapp') {
        const accessToken = await this.lookupSecretAsync('WHATSAPP_ACCESS_TOKEN');
        addErrorSecret(accessToken);
        if (!accessToken) throw noTokenSaved('WhatsApp', 'WHATSAPP_ACCESS_TOKEN');
        // Target format: `<phoneNumberId>:<recipientPhone>` (wildcard '*' is strictly inbound-only)
        const [phoneNumberId, rawTo] = profile.target.split(':');
        const to = rawTo?.trim();
        if (!phoneNumberId || !to || to === '*' || !/^\d{5,20}$/.test(normalizeWhatsAppPhone(to))) {
          throw new Error('This WhatsApp channel takes messages from any number, so there is none to send this to.');
        }
        route = {
          service,
          limit: WHATSAPP_CHARS,
          send: (message, _id, stop) => sendWhatsAppMessage({
            phoneNumberId,
            to,
            text: message,
            accessToken,
            fetchImpl,
            dnsLookupFn: this.options?.dnsLookupFn,
            stop,
          }),
        };
      } else if (profile.kind === 'ntfy') {
        const accessToken = await this.ntfyTokenFor(profile.target);
        addErrorSecret(accessToken);
        route = {
          service,
          limit: NTFY_BYTES,
          sizeOf: utf8Bytes,
          send: async (message, id, stop) => {
            const from = Date.now();
            const { id: ntfyId, isCut, ...sent } = await publishNtfy({
              topicUrl: profile.target,
              message,
              ...(accessToken ? { accessToken } : {}),
              fetchImpl,
              dnsLookupFn: this.options?.dnsLookupFn,
              sequenceId: id,
              stop,
            });
            if (ntfyId !== undefined) this.noteSent(profile, ntfyMessageId(ntfyId));
            if (isCut) return withoutNumber(() => hasArrivedOnNtfy(asked(ntfyMessageId, message, id, from), accessToken, profile.target));
            return sent;
          },
          isThere: (message, id, since) => hasArrivedOnNtfy(asked(ntfyMessageId, message, id, since), accessToken, profile.target),
        };
      } else if (profile.kind === 'homeassistant') {
        const { secretResolverAsync, vaultSecretResolverAsync } = this.options ?? {};
        const { address: rawHaUrl, token: haToken } = await homeAssistantSignIn({
          address: this.options?.resolveHomeAssistantBaseUrl?.()?.trim(),
          readSaved: (name) => this.lookupVaultSecretAsync(name),
          readEither: vaultSecretResolverAsync || !secretResolverAsync ? undefined : async (name) => {
            const found = (await secretResolverAsync(name))?.trim();
            return found ? this.resolveExternalRefOrThrow(name, found) : undefined;
          },
          readEnv: (name) => this.lookupEnvSecretAsync(name),
        });
        addErrorSecret(haToken);
        if (!rawHaUrl || !haToken) {
          throw new Error(
            'Home Assistant is not set up yet. Enter its address and token under Personal, Home Assistant.',
          );
        }
        const haBase = assertSafeServiceBaseUrl(rawHaUrl, 'HOME_ASSISTANT_URL');
        const homeOf = async (stop: AbortSignal | undefined): Promise<ResolvedDestination> => {
          const haDest = fetchImpl === fetch || this.options?.dnsLookupFn
            ? await lookedUp(resolveSafeServiceDestination(haBase, 'HOME_ASSISTANT_URL', { dnsLookupFn: this.options?.dnsLookupFn, signal: stop }), stop)
            : { url: new URL(haBase), addresses: [] };
          if (haDest.url.protocol === 'http:' && !isAtHome(haDest)) {
            throw new Error(`The address of Home Assistant has to begin with https:// because ${haDest.url.hostname} is on the internet.`);
          }
          return haDest;
        };
        const path = homeNotificationPath(profile.target);
        const isPersistent = path.startsWith('persistent_notification/');
        const isPhone = path.startsWith('notify/mobile_app_');
        const endpoint = `${haBase}/api/services/${path}`;
        const headers = { authorization: `Bearer ${haToken}`, 'content-type': 'application/json' };
        route = {
          service,
          ...(isPhone ? { limit: PHONE_BYTES, sizeOf: utf8Bytes } : {}),
          // One with the same number takes the place of the first.
          ...(isPersistent || isPhone ? { onceForMs: Number.POSITIVE_INFINITY } : {}),
          send: async (message, id, stop) => {
            const body = JSON.stringify(isPersistent ? { title: profile.label, message, notification_id: id } : { message, ...(isPhone ? { data: { tag: id } } : {}) });
            const init = { method: 'POST', headers, body };
            const { addresses } = await homeOf(stop);
            const isPinned = fetchImpl === fetch && addresses.length > 0;
            const resp = await requestUntilSilent(service, (signal) => (isPinned
              ? pinnedHttpRequestAnyAddress(new URL(endpoint), addresses, { ...init, signal })
              : fetchImpl(endpoint, { ...init, redirect: 'error', signal })), stop);
            if (isPinned && resp.status >= 300 && resp.status < 400) {
              await resp.body?.cancel().catch(() => {});
              throw new Error(movedText(service, resp.status));
            }
            return sentOf(resp);
          },
        };
      } else if (isExtendedChannelKind(profile.kind)) {
        route = await extendedRoute({
          kind: profile.kind,
          target: profile.target,
          lookupSecretAsync: (key) => this.lookupSecretAsync(key),
          lookupVaultSecretAsync: (key) => this.lookupVaultSecretAsync(key),
          addErrorSecret,
          fetchImpl,
          dnsLookupFn: this.options?.dnsLookupFn,
          ircTransport: this.options?.ircTransport,
          post,
        });
      } else {
        const isSecret = requiresHttpsUrlTarget(profile.kind);
        const parsed = ownAddress(profile.target, service, isSecret);
        // A webhook of Slack can also be entered as one of any other service
        const isSlack = profile.kind === 'slack' || /^hooks\.slack(?:-gov)?\.com$/.test(parsed.hostname);
        const payload = (message: string): object =>
          profile.kind === 'discord'
            ? { content: message, allowed_mentions: CALLED_IN_DISCORD }
            : profile.kind === 'telegram'
              ? { chat_id: parsed.searchParams.get('chat_id') ?? undefined, text: message }
              : isSlack ? { text: toSlack(message), content: toSlack(message) } : { text: message, content: message };
        route = {
          service,
          limit: profile.kind === 'discord' ? DISCORD_CHARS : profile.kind === 'telegram' ? TELEGRAM_CHARS : isSlack ? SLACK_CHARS : undefined,
          ...(isSlack ? { sizeOf: sizeInSlack } : {}),
          send: async (message, _id, stop) =>
            sentOf(await post(parsed.toString(), { 'content-type': 'application/json' }, JSON.stringify(payload(message)), stop, isSecret)),
        };
      }
    } catch (err) {
      throw notTried(err);
    }
    const { isThere } = route;
    const delivery = await deliver({
      ...route,
      send: (...message) => this.onItsWay(route.send(...message)),
      ...(isThere ? { isThere: (...message) => this.onItsWay(isThere(...message)) } : {}),
    }, text, end, { ...opts, onceId });
    // Nothing of it went out, and it was not the service's fault.
    if (delivery.isFault && delivery.rest === text) throw notTried(new Error(delivery.error));
    return record(delivery);
  }

  /** A message that did not arrive and that the user can still decide on. */
  private waitingDeadLetter(dlqId: string): ChannelDeadLetterRecord {
    if (this.disposed) {
      throw new Error(SWITCHED_OFF);
    }
    if (this.dlqReplayInFlight.has(dlqId)) {
      throw new Error('This message is being sent right now.');
    }
    const item = this.dlq.get(dlqId);
    if (!item || item.status !== 'queued') {
      throw new Error('This message was already sent, or it is no longer kept.');
    }
    return item;
  }

  /** A message that did not arrive is not to be sent any more. */
  discardDeadLetter(dlqId: string): void {
    this.dlq.discard(this.waitingDeadLetter(dlqId).id);
    this.onChanged?.();
  }

  /**
   * Sends a message that did not arrive once more. When the channel has another address than when it was written, it
   * goes there only with `toCurrent`: the person may have meant it for whoever was at the former one.
   */
  async replayDeadLetter(dlqId: string, options?: { readonly toCurrent?: boolean | undefined; readonly stop?: AbortSignal | undefined }): Promise<Delivery> {
    const item = this.waitingDeadLetter(dlqId);
    const profile = this.getRawProfile(item.channelId);
    if (!profile) throw new Error(CHANNEL_IS_GONE);
    const isSamePlace = hashChannelTarget(givenTarget(profile)) === item.originalTargetHash;
    if (!isSamePlace && !options?.toCurrent) {
      throw new RefusedError('CHANNEL_MOVED', `"${profile.label}" has had another address since this message was written.`);
    }
    this.dlqReplayInFlight.add(dlqId);
    try {
      const res = await this.send(item.channelId, item.text, {
        skipDlq: true,
        onceId: item.onceId,
        // One for another address can't have arrived there.
        ...(isSamePlace ? { triedAt: item.triedAt, mayRepeat: true } : {}),
        onMessage: (rest, triedAt) => this.dlq.keepRest(dlqId, rest, triedAt),
        stop: options?.stop,
      });
      if (res.delivered) {
        this.dlq.markReplayed(dlqId);
      } else {
        this.dlq.keepRest(dlqId, res.rest ?? item.text, res.triedAt);
        this.dlq.recordReplayFailure(dlqId, res.error ?? 'The channel did not take the message.');
      }
      return res;
    } catch (err) {
      if (!this.isClosed) {
        this.dlq.keepRest(dlqId, item.text, item.triedAt);
        this.dlq.recordReplayFailure(dlqId, err instanceof Error ? err.message : String(err));
      }
      throw err;
    } finally {
      this.dlqReplayInFlight.delete(dlqId);
      if (!this.disposed) this.onChanged?.();
    }
  }

  /** Settles when what was on its way has arrived, and what was not sent is kept. */
  async dispose(): Promise<void> {
    this.disposed = true;
    for (const k of this.slackStartGen.keys()) this.bumpStartGen(this.slackStartGen, k);
    for (const k of this.discordStartGen.keys()) this.bumpStartGen(this.discordStartGen, k);
    for (const k of this.ntfyStartGen.keys()) this.bumpStartGen(this.ntfyStartGen, k);
    for (const k of this.telegramPollGen.keys()) this.bumpStartGen(this.telegramPollGen, k);
    for (const k of this.telegramPollControllers.keys()) this.bumpStartGen(this.telegramPollGen, k);
    for (const missed of this.missed.values()) missed.stop();
    this.missed.clear();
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
    this.telegramPolling.clear();
    this.earlierFetches.clear();
    for (const timer of this.retries.values()) clearTimeout(timer);
    this.retries.clear();
    this.end.abort();
    if (this.sending.size > 0) await this.stopSending();
    this.isClosed = true;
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
    readonly outsideKey?: ((key: string) => OutsideKey | undefined) | undefined;
    readonly secretStore?: (ChannelSecretStorePort & ExtendedChannelSecretStorePort) | undefined;
    readonly fetchImpl?: typeof fetch | undefined;
    readonly dnsLookupFn?: DnsLookupFn | undefined;
    readonly ircTransport?: IrcTransportFn | undefined;
    readonly writesByItselfTo?: (() => readonly string[]) | undefined;
    readonly onHomeAssistantTurn?: ((ctx: { readonly conversationId: string; readonly deviceId: string; readonly area?: string | undefined; readonly text: string }) => Promise<string> | string) | undefined;
    readonly resolveHomeAssistantBaseUrl?: (() => string | undefined) | undefined;
    readonly getCallerPrincipal?: (() => { readonly kind: 'owner' | 'device'; readonly deviceId?: string | undefined } | undefined) | undefined;
    readonly onReady?: ((manager: ChannelManager | null) => void) | undefined;
    readonly taintLedger?: UntrustedContentLedger | undefined;
    readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
    readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
    readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
    /** For what the other machines of the group are to have too. */
    readonly shareList?: ShareList | undefined;
  } & ChannelInboundPort,
): GoodVibesModule {
  let shared: SharedListHandle | undefined;
  let manager: ChannelManager | null = null;
  let disposed = true;
  const getManager = (): ChannelManager => {
    if (disposed) throw new Error(SWITCHED_OFF);
    manager ??= new ChannelManager(db, exposure, outbound, options);
    return manager;
  };
  return defineModule({
    manifest: {
      id: 'mod-channels',
      name: 'Messaging Channels',
      version: '4.7.1',
      kind: 'channel',
      description: 'Chats with GoodVibes over Telegram, Slack, Discord, WhatsApp, ntfy and Home Assistant, and messages from it to Matrix, Teams, Mattermost, IRC and webhooks',
      capabilities: [
        'channels.upsertProfile', 'channels.listProfiles', 'channels.removeProfile', 'channels.createAccountCode', 'channels.receiveInbound', 'channels.pollTelegram',
        'channels.telegram.startPolling', 'channels.telegram.stopPolling',
        'channels.send', 'channels.dlq.list', 'channels.dlq.replay', 'channels.dlq.discard', 'channels.health.list',
        'channels.delegated.list', 'channels.delegated.resolve', 'channels.homeassistant.turn',
        'channels.slack.startSocket', 'channels.slack.stopSocket', 'channels.slack.verifyWebhook',
        'channels.discord.startGateway', 'channels.discord.stopGateway',
        'channels.ntfy.startSubscriber', 'channels.ntfy.stopSubscriber', 'channels.whatsapp.verifyChallenge', 'channels.whatsapp.ingestWebhook', 'channels.extended.configure', 'channels.teams.verifyWebhook', 'channels.mattermost.verifyWebhook',
      ],
    },
    setup(ctx) {
      disposed = false;
      registerChannelsAbiHandlers(ctx, {
        getActiveManager: () => (!disposed ? getManager() : null),
        resolveSecretAsync: options?.secretResolverAsync,
      });
      options?.onReady?.(getManager());
      shared = options?.shareList?.(sharedChannels(getManager));
      getManager().onSetUp = () => shared?.changed();
      void getManager().restoreEnabledListeners().catch(() => {});
      const chatFor = (sessionId: string | undefined): ActingChat => actingChat(sessionId, {
        caller: options?.resolveCallerSessionId?.(),
        isLedFromChannel: options?.isNonOwnerSession,
        isKnown: (id) => !getManager().hasSessionVerifier() || getManager().isVerifiedSession(id),
      }, 'your channels');
      const assertOwnerSession = (sessionId?: string): string | undefined => {
        const chat = chatFor(sessionId);
        if (chat.refusal !== undefined) throw new Error(chat.refusal);
        return chat.sessionId;
      };
      /** It may have been stopped again before the service answered, or its connection opens only now. */
      const begunAs = (channelId: string): { readonly started: boolean; readonly isConnecting: boolean } => ({
        started: getManager().isListenerActive(channelId),
        isConnecting: getManager().isListenerConnecting(channelId),
      });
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
          allowedSenderIds: z.array(z.string().trim().min(1)).nullable().optional(),
          quarantineNonOwner: z.boolean().optional(),
        }),
        handler: async (p) => {
          assertOwnerSession();
          return getManager().upsertProfile(p);
        },
      });
      ctx.registerRpc({
        method: 'channels.listProfiles',
        riskClass: 'admin',
        description: 'List configured messaging channel profiles (with webhook/bot secrets masked)',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          assertOwnerSession();
          return { profiles: getManager().listProfiles() };
        },
      });
      ctx.registerRpc({
        method: 'channels.removeProfile',
        riskClass: 'admin',
        description: 'Remove a messaging channel profile and its encrypted target secret',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => {
          assertOwnerSession();
          return { removed: getManager().removeProfile(p.id) };
        },
      });
      ctx.registerRpc({
        method: 'channels.createAccountCode',
        riskClass: 'admin',
        description: 'Create the one-time code that adds the account it is sent from to a Slack, Discord or open WhatsApp channel (replaces an earlier code)',
        inputSchema: z.object({ channelId: z.string().min(1) }),
        handler: async (p) => {
          assertOwnerSession();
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
          assertOwnerSession(p.sessionId);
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
          allowedSenderIds: z.array(z.string().trim().min(1)).optional(),
        }),
        handler: async (p) => {
          const cleanSessionId = assertOwnerSession(p.sessionId);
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
        description: 'Send a text of any length through an enabled channel profile, in as many messages as it needs. What does not arrive is kept in the dead letters.',
        inputSchema: z.object({ channelId: z.string().min(1), text: z.string().min(1) }),
        handler: async (p, call) => {
          assertOwnerSession();
          return outcomeOf(await getManager().send(p.channelId, p.text, { stop: call?.signal }));
        },
      });
      ctx.registerRpc({
        method: 'channels.dlq.list',
        riskClass: 'admin',
        description: 'List dead-lettered failed outbound channel messages, of all channels or of one, newest first, and how many there are',
        inputSchema: z.object({
          status: z.enum(['queued', 'replayed', 'discarded']).optional(),
          channelId: z.string().min(1).optional(),
          limit: z.number().int().min(1).max(1_000).optional(),
          offset: z.number().int().min(0).optional(),
        }).optional(),
        handler: async (p) => {
          assertOwnerSession();
          const { dlq } = getManager();
          return { items: dlq.list(p?.status, p?.channelId, p?.limit, p?.offset), total: dlq.count(p?.status, p?.channelId) };
        },
      });
      ctx.registerRpc({
        method: 'channels.dlq.replay',
        riskClass: 'admin',
        description: 'Send a message that did not arrive once more (with toCurrent: true, when the channel has another address by now)',
        inputSchema: z.object({ id: z.string().min(1), toCurrent: z.boolean().optional() }),
        handler: async (p, call) => {
          assertOwnerSession();
          return outcomeOf(await getManager().replayDeadLetter(p.id, { toCurrent: p.toCurrent, stop: call?.signal }));
        },
      });
      ctx.registerRpc({
        method: 'channels.dlq.discard',
        riskClass: 'admin',
        description: 'Take a message that did not arrive out of those that wait to be sent again, so that it is never sent',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => {
          assertOwnerSession();
          getManager().discardDeadLetter(p.id);
          return { discarded: true };
        },
      });
      ctx.registerRpc({
        method: 'channels.health.list',
        riskClass: 'admin',
        description: 'Inspect per-channel health status and consecutive failure counters',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          assertOwnerSession();
          return { health: getManager().health.listAll() };
        },
      });
      ctx.registerRpc({
        method: 'channels.delegated.list',
        riskClass: 'admin',
        description: 'List quarantined third-party delegated Telegram messages awaiting owner review and unanswered messages of an imported backup, of all channels or of one, newest first, and how many there are',
        inputSchema: z.object({
          state: z.enum(['pending', 'approved', 'denied']).optional(),
          channelId: z.string().min(1).optional(),
          isFromBackup: z.boolean().optional(),
          sessionId: z.string().trim().min(1).optional(),
          limit: z.number().int().min(1).max(1_000).optional(),
          offset: z.number().int().min(0).optional(),
        }).optional(),
        handler: async (p) => {
          const cleanSessionId = assertOwnerSession(p?.sessionId);
          const manager = getManager();
          return {
            reviews: manager.listDelegatedReviews(p?.state, cleanSessionId, p),
            total: manager.countDelegatedReviews(p ?? {}),
          };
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
          const cleanSessionId = assertOwnerSession(p.sessionId);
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
          allowedSenderIds: z.array(z.string().trim().min(1)).optional(),
        }),
        handler: async (p) => {
          const cleanSessionId = assertOwnerSession(p.sessionId);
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
          assertOwnerSession();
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
          assertOwnerSession();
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
          assertOwnerSession();
          const challenge = await getManager().verifyWhatsAppGetChallengeAsync(p.mode, p.token, p.challenge);
          return { valid: challenge !== null, ...(challenge !== null ? { challenge } : {}) };
        },
      });
      ctx.registerRpc({
        method: 'channels.homeassistant.turn',
        riskClass: 'write',
        description: 'Handle a Home Assistant Assist/chat turn, typed or spoken, as the user',
        inputSchema: z.object({
          conversationId: z.string().max(128).optional(),
          messageId: z.string().max(128).optional(),
          deviceId: z.string().trim().min(1).max(128),
          area: z.string().max(128).optional(),
          text: z.string().min(1),
          inputMode: z.enum(['typed', 'spoken']),
        }),
        handler: async (p) => {
          let deviceId = p.deviceId;
          if (options?.getCallerPrincipal) {
            const caller = options.getCallerPrincipal();
            // A paired device speaks only for itself, whatever device it names.
            if (caller?.kind !== 'owner') deviceId = caller?.deviceId?.trim() || 'unauthenticated';
          }
          return getManager().haChat.handleTurn({ ...p, deviceId, inputMode: p.inputMode as HomeAssistantInputMode });
        },
      });
      ctx.registerRpc({
        method: 'channels.slack.startSocket',
        riskClass: 'admin',
        description: 'Start Slack Socket Mode listener for a configured Slack channel',
        inputSchema: z.object({
          channelId: z.string().min(1),
          sessionId: z.string().trim().min(1).optional(),
          allowedSenderIds: z.array(z.string().trim().min(1)).optional(),
        }),
        handler: async (p) => {
          const cleanSessionId = assertOwnerSession(p.sessionId);
          await getManager().startSlackSocketMode(p.channelId, cleanSessionId, { allowedSenderIds: p.allowedSenderIds });
          return begunAs(p.channelId);
        },
      });
      ctx.registerRpc({
        method: 'channels.slack.stopSocket',
        riskClass: 'admin',
        description: 'Stop an active Slack Socket Mode listener for a configured Slack channel',
        inputSchema: z.object({ channelId: z.string().min(1) }),
        handler: async (p) => {
          assertOwnerSession();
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
          allowedSenderIds: z.array(z.string().trim().min(1)).optional(),
        }),
        handler: async (p) => {
          const cleanSessionId = assertOwnerSession(p.sessionId);
          await getManager().startDiscordGateway(p.channelId, cleanSessionId, { allowedSenderIds: p.allowedSenderIds });
          return begunAs(p.channelId);
        },
      });
      ctx.registerRpc({
        method: 'channels.discord.stopGateway',
        riskClass: 'admin',
        description: 'Stop an active Discord Gateway v10 WebSocket listener for a configured Discord channel',
        inputSchema: z.object({ channelId: z.string().min(1) }),
        handler: async (p) => {
          assertOwnerSession();
          return { stopped: getManager().stopDiscordGateway(p.channelId) };
        },
      });
      ctx.registerRpc({
        method: 'channels.ntfy.startSubscriber',
        riskClass: 'admin',
        description: 'Start ntfy NDJSON stream subscriber for a configured ntfy channel',
        inputSchema: z.object({ channelId: z.string().min(1), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p) => {
          const cleanSessionId = assertOwnerSession(p.sessionId);
          await getManager().startNtfySubscriber(p.channelId, cleanSessionId);
          return begunAs(p.channelId);
        },
      });
      ctx.registerRpc({
        method: 'channels.ntfy.stopSubscriber',
        riskClass: 'admin',
        description: 'Stop an active ntfy NDJSON stream subscriber for a configured ntfy channel',
        inputSchema: z.object({ channelId: z.string().min(1) }),
        handler: async (p) => {
          assertOwnerSession();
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
          const cleanSessionId = assertOwnerSession(p.sessionId);
          return {
            messages: await getManager().ingestWhatsAppWebhookAsync(p.channelId, p.rawBody, p.signatureHeader, cleanSessionId),
          };
        },
      });
      registerExtendedChannelRpcs(ctx, {
        assertOwnerSession,
        secretStore: options?.secretStore,
        lookupSecretAsync: (k) => getManager().lookupSecretAsync(k),
      });
      ctx.registerTool?.({
        name: 'channel_send',
        description: 'Send a message through a messaging channel of the user (Slack, Discord, Telegram, WhatsApp, ntfy, Home Assistant, Webhook, Matrix, Teams, Mattermost, IRC).',
        riskClass: 'network',
        inputSchema: z.object({
          channel: z.string().trim().min(1).describe('What the user calls the channel, or its service when there is only one of it, such as "telegram". When none fits, the answer lists the channels.'),
          text: z.string().min(1).describe('Of any length. A long text arrives as several messages.'),
        }),
        activityLabel: (input) => `Sending a message to ${(input as { channel?: string } | undefined)?.channel ?? 'a channel'}`,
        execute: async (input, toolCtx) => {
          const { refusal } = chatFor(toolCtx?.sessionId?.trim() || undefined);
          if (refusal !== undefined) return { output: refusal, isError: true };
          const p = input as { channel: string; text: string };
          const channel = getManager().channelCalled(p.channel);
          if (typeof channel === 'string') return { output: channel, isError: true };
          const name = channelInWords(channel);
          const { delivered, error, isStopped } = await getManager().send(channel.id, p.text, { stop: toolCtx?.signal });
          if (delivered) return { output: `Delivered to ${name}.`, isError: false };
          const kept = 'What did not arrive is kept in GoodVibes, where the user can send it again, so do not send it once more.';
          return { output: `Not delivered to ${name}: ${error}${isStopped ? '' : ` ${kept}`}`, isError: true };
        },
      });
    },
    async dispose() {
      disposed = true;
      shared?.stop();
      shared = undefined;
      options?.onReady?.(null);
      const ended = manager?.dispose();
      manager = null;
      options?.sharing?.placesChanged();
      await ended;
    },
  });
}
