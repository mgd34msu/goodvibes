import type { SurfaceAdapterContext } from '../../adapters/types.js';
import type { ConfigManager } from '../../config/manager.js';
import type { SecretsManager } from '../../config/secrets.js';
import type { ServiceRegistry } from '../../config/service-registry.js';
import type { ChannelIngressAlarm } from '../ingress-alarm.js';
import type { TelegramBotApi } from './api.js';
import type { TelegramSourceAccountOwner } from './source-account.js';

/** Telegram holds the request open this long when there is nothing to report. */
export const POLL_TIMEOUT_SECONDS = 25;
/** Backoff floor and ceiling for transient failures. */
export const BACKOFF_MIN_MS = 1_000;
export const BACKOFF_MAX_MS = 60_000;
/**
 * How many times one update is handed to the processor when it answers with a
 * failure a second attempt can fix (408, 409, 429, 5xx) or throws, before it is
 * skipped. A webhook update gets the same from Telegram's own redelivery.
 */
export const UPDATE_ATTEMPTS = 3;
/** Longest wait honoured between two attempts at one update, so other chats are not held long behind it. */
export const UPDATE_RETRY_MAX_MS = 10_000;
/**
 * Extra random delay added to a conflict retry, so two consumers of one token
 * do not fall into lockstep and terminate each other's long poll forever.
 */
export const CONFLICT_JITTER_MS = 5_000;
/** The route registered by the builtin channel plugin. */
export const TELEGRAM_WEBHOOK_PATH = '/webhook/telegram';
/**
 * Failed polls in a row before the surface reports it is not receiving. One
 * failed long poll is routine; three is an outage the owner should see.
 */
export const RECEIVE_FAILURES_BEFORE_DEGRADED = 3;
/**
 * How often an armed webhook asks Telegram whether its deliveries arrive: the
 * channel health sweep's period, so a dead tunnel shows at the next sweep.
 */
export const WEBHOOK_DELIVERY_CHECK_MS = 60_000;

export type TelegramIngressMode = 'polling' | 'webhook' | 'inactive';

/**
 * What the ingress is doing about receiving, apart from which mode it is in.
 *
 *   receiving  polling returned, or the webhook is registered and Telegram
 *              reports no delivery failure
 *   blocked    polling is up but another receiver holds the bot (Telegram's
 *              409), a cursor saved by an earlier version waits for review, or
 *              the webhook is registered and Telegram cannot deliver to it
 *   retrying   polling or webhook registration is failing and is retried on
 *              the backoff; `reason` says why and when
 *   stopped    stopped on this node, on purpose
 *   inactive   cannot receive until a setting changes (a rejected token, a
 *              missing setting); `reason` says what to fix
 */
export type TelegramIngressKind = 'receiving' | 'blocked' | 'retrying' | 'stopped' | 'inactive';

/**
 * Where the polling loop waits once it has nothing to do until something
 * outside it happens: `polling`, its getUpdates request for `offset` is sent and
 * open; `update-wait`, it waits to try `updateId` again (a refused or failed
 * start); `poll-retry`, it waits to poll again after a failed poll.
 */
export type TelegramPollingIdle =
  | { readonly kind: 'polling'; readonly offset: number | undefined }
  | { readonly kind: 'update-wait'; readonly updateId: number; readonly attempt: number }
  | { readonly kind: 'poll-retry' };

export interface TelegramIngressStatus {
  readonly kind: TelegramIngressKind;
  readonly mode: TelegramIngressMode;
  /** Why this mode, and, when inactive, exactly what to fix. */
  readonly reason: string;
  readonly running: boolean;
  /**
   * The most recent inbound message this node could not PROCESS, while the run
   * of failures lasts. Deliberately not folded into `running`: the loop can be
   * turning over perfectly while everything it hands on throws, which is the
   * defect this field exists for. See IngressProcessingHealth.
   */
  readonly lastError?: string | undefined;
}

export interface TelegramIngressDeps {
  /** Construction-only receive clock; native composition uses Date.now. */
  readonly now?: (() => number) | undefined;
  readonly configManager: ConfigManager;
  readonly secretsManager: SecretsManager;
  readonly serviceRegistry: ServiceRegistry;
  readonly buildSurfaceAdapterContext: () => SurfaceAdapterContext;
  /** Where the getUpdates cursor lives; surface-scoped by the composition root. */
  readonly offsetFilePath: string;
  /** Native host publishes its reader floor before a new cursor format. */
  readonly beforeCursorWrite?: (() => void) | undefined;
  readonly beforeReceiveSpanWrite?: (() => void) | undefined;
  /** Lazy provider identity proof for selected intake and pending payment replies. */
  readonly telegramSourceAccounts?: TelegramSourceAccountOwner | undefined;
  /** Test seam: swap in a client with an injected fetch. */
  readonly createApi?: ((token: string) => TelegramBotApi) | undefined;
  /** Where a skipped message reaches the owner; absent still logs and degrades. */
  readonly ingressAlarm?: ChannelIngressAlarm | undefined;
  /**
   * Telegram told us another process is already long-polling this bot token.
   */
  readonly onConcurrentConsumerConflict?: ((detail: string) => void) | undefined;
  /**
   * Where the conflict-retry jitter comes from: a fraction in [0, 1) scaled by
   * `CONFLICT_JITTER_MS`. Defaults to `Math.random`.
   */
  readonly conflictJitterFraction?: (() => number) | undefined;
}
