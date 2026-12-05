import { processTelegramUpdate, telegramUpdateReceiveScope } from '../../adapters/telegram/index.js';
import { isAdmissionRefusal, WORK_ADMISSION_RECHECK_MS } from '../../daemon/work-admission.js';
import { PaymentReplyHistoryError } from '../../payments/reply-history.js';
import { summarizeError } from '../../utils/error-display.js';
import { logger } from '../../utils/logger.js';
import { channelCredentials } from '../credential-holder.js';
import { ingressOutcome, type IngressProcessingHealth } from '../ingress-alarm.js';
import { TelegramApiError, TelegramUpdateResponseError, type TelegramBotApi, type TelegramUpdate } from './api.js';
import { classifyTelegramConflict } from './conflict-policy.js';
import type { TelegramIngressCredentials } from './ingress-credentials.js';
import {
  BACKOFF_MAX_MS,
  BACKOFF_MIN_MS,
  CONFLICT_JITTER_MS,
  POLL_TIMEOUT_SECONDS,
  RECEIVE_FAILURES_BEFORE_DEGRADED,
  UPDATE_ATTEMPTS,
  UPDATE_RETRY_MAX_MS,
  type TelegramIngressDeps,
  type TelegramIngressKind,
  type TelegramIngressMode,
  type TelegramIngressStatus,
  type TelegramPollingIdle,
} from './ingress-types.js';
import { TelegramOffsetStore, TelegramOffsetStoreError, type TelegramPollingCursor } from './offset-store.js';
import { TelegramPollingReceiveProgress, TelegramReceiveCoverageError, type TelegramReceiveScope } from './receive-progress.js';
import type { TelegramSourceAccountLease } from './source-account.js';

export interface TelegramPollingHost {
  readonly deps: TelegramIngressDeps;
  readonly credentials: TelegramIngressCredentials;
  readonly processing: IngressProcessingHealth;
  readonly beforeCursorWrite: (() => void) | undefined;
  readonly beforeReceiveSpanWrite: (() => void) | undefined;
  readonly getGeneration: () => number;
  readonly isStopped: () => boolean;
  readonly getAbort: () => AbortController | null;
  readonly getStatus: () => TelegramIngressStatus;
  readonly getCurrentStatus: () => TelegramIngressStatus;
  readonly getReceiveFailure: () => string | null;
  readonly setStatus: (kind: TelegramIngressKind, mode: TelegramIngressMode, reason: string, running?: boolean, failure?: string | null) => void;
  readonly settle: (mode: TelegramIngressMode, reason: string, running?: boolean, severity?: 'warn') => TelegramIngressStatus;
  readonly markBlocked: (reason: string) => void;
  readonly setLoop: (loop: Promise<void>) => void;
  readonly enterPollingIdle: (idle: TelegramPollingIdle) => void;
  readonly clearPollingIdle: () => void;
  readonly delay: (ms: number) => Promise<void>;
  readonly conflictJitterFraction: () => number;
  readonly getCompletedPolls: () => number;
  readonly incrementCompletedPolls: () => void;
}

/** The reason a processor's failure answer gave, or its status. */
async function skippedReason(response: Response): Promise<string> {
  try {
    const body: unknown = await response.clone().json();
    const error = body && typeof body === 'object' ? (body as Record<string, unknown>).error : undefined;
    if (typeof error === 'string' && error.trim()) return error.trim().slice(0, 300);
  } catch {
    // The status is the reason when the answer carried no readable error.
  }
  return `HTTP ${response.status}`;
}

/**
 * Tells the sender of an update that could not be processed why nothing
 * started. A failed notice is logged; the skip itself already reached the
 * owner through the processing health.
 */
async function notifySkippedSender(api: TelegramBotApi, scope: TelegramReceiveScope, reason: string): Promise<void> {
  const text = `Your message could not be taken (${reason}), so nothing was started. Send it again in a few minutes.`;
  try {
    await api.sendMessage({ chatId: scope.conversationId, text, threadId: scope.threadId });
  } catch (error) {
    logger.warn('Telegram ingress: could not tell the sender a skipped message was not taken', {
      surface: 'telegram', conversationId: scope.conversationId, error: summarizeError(error),
    });
  }
}

export async function startTelegramPollingSetup(
  host: TelegramPollingHost,
  api: TelegramBotApi,
  token: string,
  generation: number,
  credentialRevision: number,
  credentialSnapshot: string | null,
  lifetime: AbortController,
): Promise<TelegramIngressStatus> {
  const owned = () => generation === host.getGeneration() && !host.isStopped() && host.getAbort() === lifetime && !lifetime.signal.aborted;
  if (!owned()) return host.getStatus();
  // Deleting first is what makes the two modes mutually exclusive: leaving a
  // stale webhook registered would make every getUpdates return 409.
  let priorWebhook = true;
  try {
    const info = await api.getWebhookInfo(lifetime.signal);
    priorWebhook = info.url.length > 0;
  } catch { /* Unknown earlier receiving custody cannot certify old silence. */ }
  if (!owned()) return host.getStatus();
  try {
    await api.deleteWebhook(false, lifetime.signal);
  } catch (error) {
    if (!owned()) return host.getStatus();
    logger.warn('Telegram ingress: could not clear a registered webhook before polling', {
      error: summarizeError(error),
      detail: 'polling will report a conflict if one is still registered',
    });
  }
  if (!owned()) return host.getStatus();
  const live = (): boolean => generation === host.getGeneration() && !host.isStopped()
    && host.getAbort() === lifetime && !lifetime.signal.aborted
    && Boolean(host.deps.configManager.get('surfaces.telegram.enabled'))
    && host.deps.configManager.get('surfaces.telegram.mode') === 'polling';
  const attachSource = (cursor: TelegramPollingCursor, receiveProgress: TelegramPollingReceiveProgress) => host.deps.telegramSourceAccounts?.attach({
    receiveProgress,
    lifetime: lifetime.signal,
    readIdentity: (signal) => api.getVerifiedIdentity(signal),
    isCurrentSync: () => {
      cursor.assertCurrent();
      return live() && host.credentials.isWatching && host.credentials.revision === credentialRevision
        && host.credentials.sourceCredentialsUnchanged(credentialSnapshot, token);
    },
    isCurrent: async () => {
      cursor.assertCurrent();
      if (!live()) return false;
      const currentToken = await host.credentials.resolveBotToken();
      cursor.assertCurrent();
      return live() && currentToken === token;
    },
  });
  // Queue partition only, not proof of sender/payment authority. Actual
  // replies still acquire the original verified native account capability.
  let store: TelegramOffsetStore;
  try { store = new TelegramOffsetStore(host.deps.offsetFilePath, api.botId, host.beforeCursorWrite, host.beforeReceiveSpanWrite); }
  catch {
    lifetime.abort();
    return host.settle('inactive', 'The Telegram bot identity cannot select a saved cursor. Check its bot token, then run the Telegram start account action.');
  }
  const start = store.load();
  const createStore = (): TelegramOffsetStore => new TelegramOffsetStore(host.deps.offsetFilePath, api.botId, host.beforeCursorWrite, host.beforeReceiveSpanWrite);
  // Reserve the runner before any dependency can synchronously reenter stop.
  host.setLoop(runOwnedPolling(host, api, store, createStore, lifetime.signal, attachSource, priorWebhook)
    .finally(() => { lifetime.abort(); }));
  if (start.mode === 'blocked') {
    // An earlier-version cursor waiting for review; the loop polls once it is bound.
    host.markBlocked(start.reason);
    return host.getCurrentStatus();
  }
  return host.settle('polling',
    `long-polling Telegram getUpdates for bot ${api.botId} (no public URL required)`, true);
}

/**
 * Own the polling cursor and retry anything recoverable. Only a rejected bot
 * token ends receiving (runPollLoop settles that, and a token change restarts
 * it).
 */
async function runOwnedPolling(
  host: TelegramPollingHost,
  api: TelegramBotApi,
  initialStore: TelegramOffsetStore,
  createStore: () => TelegramOffsetStore,
  lifetime: AbortSignal,
  attach: (cursor: TelegramPollingCursor, progress: TelegramPollingReceiveProgress) => TelegramSourceAccountLease | undefined,
  priorWebhook = false,
): Promise<void> {
  await Promise.resolve();
  let store = initialStore;
  let gap = priorWebhook;
  let backoffMs = BACKOFF_MIN_MS;
  const owned = (): boolean => !host.isStopped() && !lifetime.aborted && host.getAbort()?.signal === lifetime;
  while (owned()) {
    let cursor: TelegramPollingCursor;
    try { cursor = store.retainPolling(); }
    catch (error) {
      if (error instanceof TelegramOffsetStoreError && error.kind === 'unbound') {
        host.markBlocked(error.message);
        await host.delay(backoffMs);
      } else {
        await retryReceiving(host, error, backoffMs);
      }
      backoffMs = Math.min(backoffMs * 2, BACKOFF_MAX_MS);
      store = createStore();
      continue;
    }
    const pollsBefore = host.getCompletedPolls();
    let failure: unknown = null;
    try {
      lifetime.throwIfAborted();
      if (!owned()) return;
      const progress = new TelegramPollingReceiveProgress(lifetime, host.deps.now ?? Date.now, cursor);
      // Receive coverage is unknown across a webhook period or a failed poll loop.
      if (gap) progress.gap();
      const source = attach(cursor, progress);
      await runPollLoop(host, api, cursor, lifetime, source, progress);
    } catch (error) {
      failure = error;
    } finally {
      // Even an injected getUpdates that ignores abort finishes before the
      // next session takes the cursor.
      cursor.release();
    }
    // runPollLoop returns on its own only when stopped or the token was rejected.
    if (!owned() || failure === null) return;
    if (host.getCompletedPolls() > pollsBefore) backoffMs = BACKOFF_MIN_MS;
    await retryReceiving(host, failure, backoffMs);
    backoffMs = Math.min(backoffMs * 2, BACKOFF_MAX_MS);
    gap = true;
  }
}

/** Say why receiving is not working and when it resumes, then wait that long. */
async function retryReceiving(host: TelegramPollingHost, error: unknown, delayMs: number): Promise<void> {
  if (host.isStopped()) return;
  const detail = error instanceof Error && error.message ? error.message : summarizeError(error);
  const failure = `Telegram receiving failed and resumes in ${Math.ceil(delayMs / 1_000)}s: ${detail}`;
  logger.error('Telegram is enabled but is NOT receiving messages', { surface: 'telegram', action: failure });
  host.setStatus('retrying', 'polling', failure, true, failure);
  await host.delay(delayMs);
}

async function runPollLoop(
  host: TelegramPollingHost,
  api: TelegramBotApi,
  cursor: TelegramPollingCursor,
  lifetime: AbortSignal,
  sourceAccount?: TelegramSourceAccountLease,
  receiveProgress?: TelegramPollingReceiveProgress,
): Promise<void> {
  let backoffMs = BACKOFF_MIN_MS;
  let conflictRecoveries = 0;
  let failedPolls = 0;

  while (!host.isStopped() && !lifetime.aborted) {
    try {
      const offset = cursor.capture().observation.offset ?? undefined;
      const startedAtMs = receiveProgress?.beginRequest();
      const request = api.getUpdates({
        offset,
        timeoutSeconds: receiveProgress?.timeoutSeconds(POLL_TIMEOUT_SECONDS) ?? POLL_TIMEOUT_SECONDS,
        signal: lifetime,
      });
      host.enterPollingIdle({ kind: 'polling', offset });
      let updates: Awaited<typeof request>;
      try { updates = await request; } finally { host.clearPollingIdle(); }
      lifetime.throwIfAborted(); cursor.assertCurrent();
      host.incrementCompletedPolls();
      backoffMs = BACKOFF_MIN_MS;
      conflictRecoveries = 0;
      failedPolls = 0;
      // A poll that came back is the only proof the surface recovered, so it
      // is the only thing that clears a blocked status.
      const priorFailure = host.getReceiveFailure();
      if (priorFailure !== null) {
        logger.info('Telegram ingress: polling recovered and is receiving messages again', {
          surface: 'telegram',
          previous: priorFailure,
        });
        host.setStatus('receiving', 'polling',
          `long-polling Telegram getUpdates for bot ${api.botId} (no public URL required)`, true);
      }
      if (updates.length > 0) {
        const persist = (next: number): void => {
          cursor.save(next, () => {
            lifetime.throwIfAborted();
            if (host.isStopped() || host.getAbort()?.signal !== lifetime) throw new Error('Telegram polling owner retired');
          });
        };
        await dispatchBatch(host, updates, api, persist, offset, sourceAccount, receiveProgress);
      }
      cursor.assertCurrent();
      host.deps.telegramSourceAccounts?.prunePaymentReceiveSpans?.();
      if (startedAtMs !== undefined) receiveProgress?.completeRequest(startedAtMs, updates.length === 0);
    } catch (error) {
      if (host.isStopped() || lifetime.aborted || (error instanceof Error && error.name === 'AbortError')) return;
      // A receive span that would not save, the payment reply archive or the
      // receive record could not be trusted: nothing past it is confirmed.
      // The owner marks a receive gap and resumes (runOwnedPolling).
      if (error instanceof TelegramOffsetStoreError || error instanceof PaymentReplyHistoryError
        || error instanceof TelegramUpdateResponseError || error instanceof TelegramReceiveCoverageError) throw error;
      if (error instanceof TelegramApiError && error.errorCode === 409) receiveProgress?.gap();

      const terminal = await handlePollError(host, error, api, () => {
        conflictRecoveries += 1;
        return conflictRecoveries;
      }, lifetime);
      if (host.isStopped() || lifetime.aborted) return;
      if (terminal) {
        host.setStatus('inactive', 'inactive', terminal);
        return;
      }
      failedPolls += 1;
      if (failedPolls >= RECEIVE_FAILURES_BEFORE_DEGRADED && host.getReceiveFailure() === null) {
        const failure = `Telegram polling has failed ${failedPolls} times in a row and is retrying; `
          + `no messages are being received (${summarizeError(error)})`;
        host.setStatus('retrying', 'polling', host.getCurrentStatus().reason, true, failure);
        logger.error('Telegram is enabled but is NOT receiving messages', { surface: 'telegram', action: failure });
      }
      const dictated = error instanceof TelegramApiError && error.retryAfterSeconds !== null
        ? error.retryAfterSeconds * 1_000
        : null;
      // Jitter, so two consumers of the same token do not settle into
      // lockstep and spend the rest of the day terminating each other's long
      // poll at the same instant. Only ever adds delay, never removes it.
      const jitter = error instanceof TelegramApiError && error.errorCode === 409
        ? Math.floor(host.conflictJitterFraction() * CONFLICT_JITTER_MS)
        : 0;
      host.enterPollingIdle({ kind: 'poll-retry' });
      try { await host.delay((dictated ?? backoffMs) + jitter); } finally { host.clearPollingIdle(); }
      backoffMs = Math.min(backoffMs * 2, BACKOFF_MAX_MS);
    }
  }
}

/**
 * Classify a poll failure. Returns a terminal reason when retrying cannot
 * possibly help, a revoked token, so the loop stops with an actionable message
 * instead of backing off forever against something only the operator can fix.
 */
async function handlePollError(
  host: TelegramPollingHost,
  error: unknown,
  api: TelegramBotApi,
  countConflict: () => number,
  lifetime: AbortSignal,
): Promise<string | null> {
  if (error instanceof TelegramApiError && error.errorCode === 409) {
    await handleConflict(host, error, api, countConflict(), lifetime);
    // NEVER terminal. See handleConflict.
    return null;
  }

  if (error instanceof TelegramApiError && error.isUnauthorized) {
    // A token rotated in a password manager is read afresh by the next start, send and retest.
    channelCredentials.release();
    const reason = 'Telegram polling stopped: the bot token was rejected '
      + `(${error.message}). Check surfaces.telegram.botToken, a revoked or mistyped token `
      + 'cannot be recovered by retrying.';
    logger.error('Telegram ingress: bot token rejected', { detail: reason });
    return reason;
  }

  logger.warn('Telegram ingress: poll failed; backing off', { error: summarizeError(error) });
  return null;
}

/**
 * A 409 Conflict, handled so that it can never end the loop.
 * `getWebhookInfo` is the authority for telling a registered webhook apart
 * from a competing consumer.
 */
async function handleConflict(
  host: TelegramPollingHost,
  error: TelegramApiError,
  api: TelegramBotApi,
  attempt: number,
  lifetime: AbortSignal,
): Promise<void> {
  // Both provider calls below ride the loop's lifetime: stop() must not wait
  // on them, and an answer that lands after stop() must not report anything.
  const retired = (): boolean => host.isStopped() || lifetime.aborted;
  const webhookUrl = await registeredWebhookUrl(api, lifetime);
  if (retired()) return;
  const action = classifyTelegramConflict({
    description: error.description || `HTTP ${String(error.errorCode)}`,
    webhookUrl,
    clustered: Boolean(host.deps.configManager.get('cluster.enabled')),
    attempt,
  });

  if (action.kind === 'clear-webhook') {
    try {
      await api.deleteWebhook(false, lifetime);
    } catch (deleteError) {
      if (retired()) return;
      logger.warn('Telegram ingress: deleteWebhook failed while clearing a conflict', {
        surface: 'telegram',
        error: summarizeError(deleteError),
      });
    }
    if (retired()) return;
    if (action.escalate && action.reason !== null) {
      host.markBlocked(action.reason);
    } else {
      logger.warn('Telegram ingress: a webhook may be registered, so polling is blocked (409)', {
        surface: 'telegram',
        attempt,
        webhookUrl: action.webhookUrl ?? '(none reported by getWebhookInfo)',
        action: 'removing the webhook and retrying',
      });
    }
    return;
  }

  if (action.escalate) {
    host.markBlocked(action.reason);
  } else {
    logger.warn('Telegram ingress: another consumer holds this bot token', {
      surface: 'telegram',
      attempt,
      detail: action.reason,
    });
  }
  // Told on every occurrence: a coordinator that wants to stand this node
  // down can, and one that is not running simply has no listener.
  host.deps.onConcurrentConsumerConflict?.(action.reason);
}

/**
 * Ask Telegram whether a webhook is actually registered.
 */
async function registeredWebhookUrl(api: TelegramBotApi, signal: AbortSignal): Promise<string | null> {
  try {
    const info = await api.getWebhookInfo(signal);
    const url = typeof info.url === 'string' ? info.url.trim() : '';
    return url.length > 0 ? url : null;
  } catch (error) {
    if (signal.aborted) return null;
    logger.warn('Telegram ingress: could not read webhook status while classifying a conflict', {
      surface: 'telegram',
      error: summarizeError(error),
      detail: 'treating the conflict as a competing consumer, which is the recoverable reading',
    });
    return null;
  }
}

/** Wait to try an update again, announced as the loop's wait (see whenPollingIdle). */
async function updateWait(host: TelegramPollingHost, updateId: number, attempt: number, ms: number): Promise<void> {
  host.enterPollingIdle({ kind: 'update-wait', updateId, attempt });
  try { await host.delay(ms); } finally { host.clearPollingIdle(); }
}

/**
 * Hand each update to the SAME processor the webhook route uses, saving the
 * confirmation offset past each one as soon as its processing returned, so a
 * crash or stop mid-batch replays only the update that was in flight.
 */
async function dispatchBatch(
  host: TelegramPollingHost,
  updates: readonly TelegramUpdate[],
  api: TelegramBotApi,
  persist: (next: number) => void,
  current: number | undefined,
  sourceAccount?: TelegramSourceAccountLease,
  receiveProgress?: TelegramPollingReceiveProgress,
): Promise<void> {
  let offset = current;
  const context = host.deps.buildSurfaceAdapterContext();
  for (const update of updates) {
    if (host.isStopped()) break;
    const updateId = typeof update.update_id === 'number' ? update.update_id : null;
    const scope = telegramUpdateReceiveScope(update);
    const messageUpdate = ['message', 'edited_message', 'channel_post', 'edited_channel_post'].some(key => Object.hasOwn(update, key));
    if (messageUpdate && !scope) receiveProgress?.gap();
    let attempt = 0;
    let settled = false;
    while (!settled) {
      attempt += 1;
      const lastAttempt = attempt >= UPDATE_ATTEMPTS;
      try {
        const response = await processTelegramUpdate(update, context, {
          sendMessage: (input) => api.sendMessage(input),
          botId: api.botId,
          ...(sourceAccount ? { acquireSourceAccount: sourceAccount.acquire } : {}),
        });
        // The daemon is restarting into an update and could not keep this update (a delegated review): it is not
        // an attempt; the poller waits, and a stop leaves the offset before it so the next process fetches it again.
        if (isAdmissionRefusal(response) && updateId !== null) {
          attempt -= 1;
          await updateWait(host, updateId, attempt, WORK_ADMISSION_RECHECK_MS);
          if (host.isStopped()) return;
          continue;
        }
        const outcome = ingressOutcome(response);
        if (outcome === 'failed' && updateId !== null && !lastAttempt) {
          const dictated = Number(response.headers.get('retry-after'));
          await updateWait(host, updateId, attempt, Math.min(UPDATE_RETRY_MAX_MS, Number.isFinite(dictated) && dictated > 0 ? dictated * 1_000 : BACKOFF_MIN_MS * 2 ** (attempt - 1)));
        } else if (outcome === 'failed' && updateId !== null) {
          settled = true;
          receiveProgress?.gap(scope);
          host.processing.recordFailure(`Telegram update could not be processed after ${attempt} tries (HTTP ${response.status}) and was skipped`, { updateId });
          // The sender, who passed the channel policy to get this far, is told
          // why nothing started instead of hearing nothing.
          if (scope) await notifySkippedSender(api, scope, await skippedReason(response));
        } else {
          settled = true;
          if (!response.ok) receiveProgress?.gap(scope);
          if (outcome === 'processed') host.processing.recordSuccess();
          else if (outcome === 'failed') host.processing.recordFailure(`Telegram update could not be processed (HTTP ${response.status}) and was skipped`, { updateId });
        }
      } catch (error) {
        if (error instanceof PaymentReplyHistoryError) throw error;
        if (!lastAttempt && updateId !== null) {
          await updateWait(host, updateId, attempt, BACKOFF_MIN_MS * 2 ** (attempt - 1));
        } else {
          settled = true;
          receiveProgress?.gap(scope);
          host.processing.recordFailure(summarizeError(error), { updateId });
          if (scope) await notifySkippedSender(api, scope, 'it could not be processed');
        }
      }
      // A stop during the wait leaves the offset where it is, so the update is fetched again on the next start.
      if (!settled && host.isStopped()) return;
    }
    if (updateId !== null) {
      offset = Math.max(offset ?? 0, updateId + 1);
      persist(offset);
    }
  }
}
