import { randomBytes } from 'node:crypto';
import { summarizeError } from '../../utils/error-display.js';
import { logger } from '../../utils/logger.js';
import { isLoopbackHost } from '../../utils/reachable-base-url.js';
import { channelCredentials } from '../credential-holder.js';
import { TelegramApiError, TelegramBotApi } from './api.js';
import type { TelegramIngressCredentials } from './ingress-credentials.js';
import {
  BACKOFF_MAX_MS,
  BACKOFF_MIN_MS,
  TELEGRAM_WEBHOOK_PATH,
  WEBHOOK_DELIVERY_CHECK_MS,
  type TelegramIngressDeps,
  type TelegramIngressKind,
  type TelegramIngressMode,
  type TelegramIngressStatus,
} from './ingress-types.js';
import { TelegramOffsetStore, TelegramOffsetStoreError } from './offset-store.js';

export interface TelegramWebhookHost {
  readonly deps: TelegramIngressDeps;
  readonly credentials: TelegramIngressCredentials;
  readonly beforeCursorWrite: (() => void) | undefined;
  readonly beforeReceiveSpanWrite: (() => void) | undefined;
  readonly getGeneration: () => number;
  readonly isStopped: () => boolean;
  readonly setStopped: (stopped: boolean) => void;
  readonly getAbort: () => AbortController | null;
  readonly setAbort: (abort: AbortController | null) => void;
  readonly getWebhookSetup: () => Promise<TelegramIngressStatus> | null;
  readonly setWebhookSetup: (setup: Promise<TelegramIngressStatus> | null) => void;
  readonly getWebhookDeliveryFailure: () => string | null;
  readonly setWebhookDeliveryFailure: (failure: string | null) => void;
  readonly getStatus: () => TelegramIngressStatus;
  readonly getCurrentStatus: () => TelegramIngressStatus;
  readonly setStatus: (kind: TelegramIngressKind, mode: TelegramIngressMode, reason: string, running?: boolean, failure?: string | null) => void;
  readonly settle: (mode: TelegramIngressMode, reason: string, running?: boolean, severity?: 'warn') => TelegramIngressStatus;
}

/**
 * Telegram only delivers webhooks to a public HTTPS address. A loopback or
 * private-range URL is the single most likely misconfiguration (the daemon's
 * own default base URL is loopback), and silently accepting it produces a
 * webhook that is registered but never fires, indistinguishable from the bug
 * this file fixes. Reject it up front with a message naming the fix.
 */
export function describeWebhookUrlProblem(rawUrl: string): string | null {
  if (!rawUrl.trim()) {
    return 'no public base URL is configured (web.publicBaseUrl)';
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return `web.publicBaseUrl is not a valid URL (${rawUrl})`;
  }
  if (url.protocol !== 'https:') {
    return `Telegram only delivers webhooks over HTTPS, but web.publicBaseUrl is ${url.protocol}//`;
  }
  // URL keeps the brackets on an IPv6 host (`[::1]`).
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const isLoopback = isLoopbackHost(host) || host === '::' || host === '0.0.0.0';
  const isPrivate = /^10\./.test(host)
    || /^192\.168\./.test(host)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    || /^169\.254\./.test(host)
    || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)
    || /^f[cd][0-9a-f]{2}:/.test(host)
    || /^fe[89ab][0-9a-f]:/.test(host)
    || host.endsWith('.local')
    || host.endsWith('.internal');
  if (isLoopback || isPrivate) {
    return `web.publicBaseUrl points at ${url.hostname}, which Telegram's servers cannot reach`;
  }
  return null;
}

/**
 * Remove a webhook THIS deployment registered, and only that one.
 *
 * Checked against the configured public base URL first, so disabling the
 * surface never silently tears down a webhook pointing somewhere else, the
 * same bot token may legitimately be driven by another deployment, and
 * deleting its registration would break a system we do not own.
 */
function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47 /* '/' */) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

export async function retractOwnWebhook(
  deps: TelegramIngressDeps,
  token: string,
  signal: AbortSignal,
  owned: () => boolean,
): Promise<void> {
  const base = stripTrailingSlashes(String(deps.configManager.get('web.publicBaseUrl') ?? ''));
  if (!base || !owned()) return;
  const api = deps.createApi?.(token) ?? new TelegramBotApi(token);
  try {
    const info = await api.getWebhookInfo(signal);
    if (!owned() || !info.url || info.url !== `${base}${TELEGRAM_WEBHOOK_PATH}`) return;
    await api.deleteWebhook(false, signal);
    if (!owned()) return;
    logger.info('Telegram ingress: retracted the webhook for a disabled surface', { url: info.url });
  } catch (error) {
    if (!owned()) return;
    logger.warn('Telegram ingress: could not retract the webhook for a disabled surface', {
      error: summarizeError(error),
    });
  }
}

export async function startTelegramWebhook(
  host: TelegramWebhookHost,
  api: TelegramBotApi,
  token: string,
  generation: number,
  credentialRevision: number,
  credentialSnapshot: string | null,
): Promise<TelegramIngressStatus> {
  const base = String(host.deps.configManager.get('web.publicBaseUrl') ?? '');
  const problem = describeWebhookUrlProblem(base);
  if (problem) {
    return host.settle('inactive',
      `Telegram webhook mode cannot start: ${problem}. `
      + 'Either publish the daemon at a public HTTPS URL, or set surfaces.telegram.mode=polling '
      + 'to receive messages without one.');
  }

  if (generation !== host.getGeneration()) return host.getStatus();
  host.setStopped(false);
  const lifetime = new AbortController();
  host.setAbort(lifetime);
  const sourceOwner = host.deps.telegramSourceAccounts;
  const attachWebhook = sourceOwner?.attachWebhook?.bind(sourceOwner);
  const live = (): boolean => generation === host.getGeneration() && !host.isStopped()
    && host.getAbort() === lifetime && !lifetime.signal.aborted
    && Boolean(host.deps.configManager.get('surfaces.telegram.enabled'))
    && host.deps.configManager.get('surfaces.telegram.mode') === 'webhook'
    && String(host.deps.configManager.get('web.publicBaseUrl') ?? '') === base;
  const currentCredentials = (): boolean => live() && host.credentials.isWatching
    && host.credentials.revision === credentialRevision
    && host.credentials.sourceCredentialsUnchanged(credentialSnapshot, token);
  // External credential resolvers without a local currentness fence retain
  // configured-secret ingress, but cannot lend native payment authority.
  const managed = attachWebhook !== undefined && typeof sourceOwner?.authorizeWebhook === 'function'
    && currentCredentials();
  const url = `${stripTrailingSlashes(base)}${TELEGRAM_WEBHOOK_PATH}`;
  const register = async (attempt: number): Promise<TelegramIngressStatus> => {
    // Each acknowledged native registration gets its own private credential.
    // Keep configured shared-secret ingress for embedders, without native proof.
    let secret: string;
    try {
      secret = managed ? `gvtw_${randomBytes(24).toString('base64url')}` : await host.credentials.resolveWebhookSecret();
      if (!live()) { lifetime.abort(); return host.getStatus(); }
      if (managed && !currentCredentials()) {
        lifetime.abort();
        return host.settle('inactive', 'Telegram credentials changed during webhook setup; run the Telegram start account action to set it up with the current credentials');
      }
      if (!managed && !secret) {
        // Without a secret the webhook route answers 503 to every update, so
        // registering would report "receiving" while every message is refused.
        lifetime.abort();
        return host.settle('inactive', 'Telegram webhook mode needs a secret to verify inbound updates: set surfaces.telegram.webhookSecret, '
          + 'or set surfaces.telegram.mode=polling to receive messages without a public URL.');
      }
      // Registering webhook delivery gives up native polling custody. Save
      // that gap before the provider can route original updates elsewhere.
      const store = new TelegramOffsetStore(host.deps.offsetFilePath, api.botId, host.beforeCursorWrite, host.beforeReceiveSpanWrite);
      if (store.load().mode !== 'blocked') {
        const cursor = store.retainPolling();
        try {
          const spans = cursor.receiveSpans();
          if (spans.length) cursor.replaceReceiveSpans(spans.map(span => ({ ...span, invalid: true })), () => {
            if (!currentCredentials()) throw new Error('Telegram registration owner changed');
          });
        } finally { cursor.release(); }
      }
      await api.setWebhook(url, secret || undefined, lifetime.signal);
      if (!live()) { lifetime.abort(); return host.getStatus(); }
      if (managed && !currentCredentials()) {
        lifetime.abort();
        return host.settle('inactive', 'Telegram credentials changed during webhook setup; run the Telegram start account action to set it up with the current credentials');
      }
      if (managed && attachWebhook) attachWebhook({
        secret,
        lifetime: lifetime.signal,
        readIdentity: signal => api.getVerifiedIdentity(signal),
        isCurrentSync: currentCredentials,
        isCurrent: async () => {
          if (!currentCredentials()) return false;
          const currentToken = await host.credentials.resolveBotToken();
          return currentCredentials() && currentToken === token;
        },
      });
    } catch (error) {
      const wasLive = live();
      if (!wasLive) { lifetime.abort(); return host.getStatus(); }
      // Provider text may echo the private registration credential, so the
      // reasons below name the failure class and never quote the provider.
      if (error instanceof TelegramApiError && error.isUnauthorized) {
        lifetime.abort();
        // A token rotated in a password manager is read afresh by the next start, send and retest.
        channelCredentials.release();
        return host.settle('inactive', 'Telegram webhook registration failed: the bot token was rejected. '
          + 'Check surfaces.telegram.botToken; retrying cannot fix a revoked or mistyped token.');
      }
      // Everything else is retried on the capped backoff while the surface
      // stays enabled in webhook mode: the network or tunnel not up yet,
      // Telegram unable to resolve the public host, a cursor that would not save.
      // A settings change restarts setup at once.
      const delayMs = Math.min(BACKOFF_MIN_MS * 2 ** Math.min(attempt - 1, 16), BACKOFF_MAX_MS);
      // A cursor that would not save is not a connectivity problem; say what it is.
      const cause = error instanceof TelegramOffsetStoreError
        ? error.message
        : 'check that web.publicBaseUrl reaches this daemon over HTTPS';
      const failure = `Telegram webhook registration failed (attempt ${attempt}); retrying in ${Math.ceil(delayMs / 1_000)}s: ${cause}`;
      logger.error('Telegram is enabled but is NOT receiving messages', { surface: 'telegram', action: failure });
      host.setStatus('retrying', 'webhook', failure, false, failure);
      retryWebhookRegistration(host, lifetime, delayMs, () => register(attempt + 1));
      return host.getCurrentStatus();
    }
    if (!secret) {
      logger.warn('Telegram ingress: webhook registered without a secret token', {
        detail: 'set surfaces.telegram.webhookSecret so inbound callbacks can be verified',
      });
    }
    watchWebhookDelivery(host, api, url, lifetime);
    return host.settle('webhook', `Telegram updates will be delivered to ${url}`, false);
  };
  // Publish setup ownership before injected provider/resolver code can run.
  const setup = Promise.resolve().then(() => register(1));
  host.setWebhookSetup(setup);
  try {
    return await setup;
  } finally {
    if (host.getWebhookSetup() === setup) host.setWebhookSetup(null);
  }
}

/**
 * Run a webhook registration again after `delayMs`, as owned setup work so
 * stop() aborts the wait and joins the attempt, never racing it.
 */
function retryWebhookRegistration(
  host: TelegramWebhookHost,
  lifetime: AbortController,
  delayMs: number,
  attempt: () => Promise<TelegramIngressStatus>,
): void {
  if (lifetime.signal.aborted) return;
  const onAbort = (): void => { clearTimeout(timer); };
  const timer = setTimeout(() => {
    lifetime.signal.removeEventListener('abort', onAbort);
    if (lifetime.signal.aborted || host.getAbort() !== lifetime) return;
    const retry = Promise.resolve().then(attempt);
    host.setWebhookSetup(retry);
    const release = (): void => { if (host.getWebhookSetup() === retry) host.setWebhookSetup(null); };
    void retry.then(release, release);
  }, delayMs);
  (timer as unknown as { unref?: () => void }).unref?.();
  lifetime.signal.addEventListener('abort', onAbort, { once: true });
}

/**
 * "Registered" is not "delivered": Telegram keeps the evidence of whether its
 * deliveries arrive (the updates it is holding and its last delivery error),
 * so an armed webhook asks for it on the health sweep's period.
 */
function watchWebhookDelivery(
  host: TelegramWebhookHost,
  api: TelegramBotApi,
  url: string,
  lifetime: AbortController,
): void {
  host.setWebhookDeliveryFailure(null);
  let since = Math.floor((host.deps.now?.() ?? Date.now()) / 1_000);
  let lastPending: number | null = null;
  let checking = false;
  const check = async (): Promise<void> => {
    if (checking || lifetime.signal.aborted) return;
    checking = true;
    try {
      const info = await api.getWebhookInfo(lifetime.signal);
      if (lifetime.signal.aborted || host.getAbort() !== lifetime) return;
      const problems: string[] = [];
      if (info.url !== url) problems.push(info.url ? `Telegram now delivers to a different address (${info.url})` : 'Telegram has no webhook registered for this bot');
      if (info.lastErrorDate !== undefined && info.lastErrorDate >= since) {
        problems.push(`Telegram reports its last delivery failed: ${info.lastErrorMessage ?? 'no reason given'}`);
      }
      if (lastPending !== null && info.pendingUpdateCount > lastPending) {
        problems.push(`${info.pendingUpdateCount} updates are waiting at Telegram`);
      }
      lastPending = info.pendingUpdateCount;
      since = Math.floor((host.deps.now?.() ?? Date.now()) / 1_000);
      const failure = problems.length > 0
        ? `Telegram cannot deliver to ${url}: ${problems.join('; ')}. Check that web.publicBaseUrl reaches this daemon over HTTPS.`
        : null;
      if (failure !== host.getWebhookDeliveryFailure()) {
        if (failure) logger.error('Telegram is enabled but is NOT receiving messages', { surface: 'telegram', action: failure });
        else logger.info('Telegram ingress: webhook deliveries are arriving again', { surface: 'telegram' });
        host.setWebhookDeliveryFailure(failure);
      }
    } catch (error) {
      if (!lifetime.signal.aborted) {
        logger.warn('Telegram ingress: could not read webhook delivery status', { surface: 'telegram', error: summarizeError(error) });
      }
    } finally {
      checking = false;
    }
  };
  const timer = setInterval(() => { void check(); }, WEBHOOK_DELIVERY_CHECK_MS);
  (timer as unknown as { unref?: () => void }).unref?.();
  lifetime.signal.addEventListener('abort', () => { clearInterval(timer); }, { once: true });
}
