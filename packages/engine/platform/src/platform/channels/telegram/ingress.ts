/**
 * ingress.ts, supervises the Telegram INBOUND path.
 *
 * Mode is decided by `surfaces.telegram.mode` (`polling` or `webhook`), which
 * are mutually exclusive by construction. Polling mechanics live in
 * `ingress-polling.ts`, webhook registration and delivery watch in
 * `ingress-webhook.ts`, and credential/identity fencing in
 * `ingress-credentials.ts`.
 */
import { logger } from '../../utils/logger.js';
import { IngressProcessingHealth } from '../ingress-alarm.js';
import { TelegramBotApi, type TelegramBotIdentity } from './api.js';
import { TelegramCursorMigration } from './cursor-migration.js';
import type { TelegramCursorMigrationResult, TelegramCursorPreview } from './cursor-migration-data.js';
import { TelegramIngressCredentials } from './ingress-credentials.js';
import { startTelegramPollingSetup, type TelegramPollingHost } from './ingress-polling.js';
import type {
  TelegramIngressDeps,
  TelegramIngressKind,
  TelegramIngressMode,
  TelegramIngressStatus,
  TelegramPollingIdle,
} from './ingress-types.js';
import {
  describeWebhookUrlProblem,
  retractOwnWebhook,
  startTelegramWebhook,
  type TelegramWebhookHost,
} from './ingress-webhook.js';
import { bindEarlierTelegramCursor, TelegramOffsetStoreError } from './offset-store.js';

export { describeWebhookUrlProblem };
export type {
  TelegramIngressDeps,
  TelegramIngressKind,
  TelegramIngressMode,
  TelegramIngressStatus,
  TelegramPollingIdle,
};

export class TelegramIngressSupervisor {
  private stopped = true;
  private generation = 0;
  private abort: AbortController | null = null;
  private loop: Promise<void> | null = null;
  private readonly retiringLoops = new Set<Promise<void>>();
  private webhookSetup: Promise<TelegramIngressStatus> | null = null;
  private pollingSetup: Promise<TelegramIngressStatus> | null = null;
  private cursorMigration: TelegramCursorMigration | undefined;
  private readonly cursorMigrations = new Set<TelegramCursorMigration>();
  private currentStatus: TelegramIngressStatus = {
    kind: 'inactive',
    mode: 'inactive',
    reason: 'not started',
    running: false,
  };
  /**
   * Why polling is not receiving, while it is not. Kept apart from
   * `currentStatus` because a blocked or failing loop is still running, and
   * only a poll that comes back proves it receives again.
   */
  private receiveFailure: string | null = null;
  /** Why Telegram says an armed webhook's deliveries are not arriving, while that lasts. */
  private webhookDeliveryFailure: string | null = null;
  /** Polls that came back, counted so a rebuilt receiver resets its backoff once it works again. */
  private completedPolls = 0;
  /** Where the polling loop waits now, or null while it is working; see {@link whenPollingIdle}. */
  private pollingIdle: TelegramPollingIdle | null = null;
  private readonly pollingIdleWaiters = new Set<{
    readonly match: (idle: TelegramPollingIdle) => boolean;
    readonly resolve: (idle: TelegramPollingIdle) => void;
    readonly reject: (error: Error) => void;
  }>();

  /** Whether this node can PROCESS what it receives, see IngressProcessingHealth. */
  private readonly processing: IngressProcessingHealth;
  private readonly credentials: TelegramIngressCredentials;
  private readonly beforeCursorWrite: (() => void) | undefined;
  private readonly beforeReceiveSpanWrite: (() => void) | undefined;
  private readonly webhookHost: TelegramWebhookHost;
  private readonly pollingHost: TelegramPollingHost;

  constructor(private readonly deps: TelegramIngressDeps) {
    this.processing = new IngressProcessingHealth('telegram', deps.ingressAlarm);
    this.credentials = new TelegramIngressCredentials(deps);
    this.beforeCursorWrite = deps.beforeCursorWrite?.bind(deps);
    this.beforeReceiveSpanWrite = deps.beforeReceiveSpanWrite?.bind(deps);
    this.webhookHost = {
      deps,
      credentials: this.credentials,
      beforeCursorWrite: this.beforeCursorWrite,
      beforeReceiveSpanWrite: this.beforeReceiveSpanWrite,
      getGeneration: () => this.generation,
      isStopped: () => this.stopped,
      setStopped: (stopped) => { this.stopped = stopped; },
      getAbort: () => this.abort,
      setAbort: (abort) => { this.abort = abort; },
      getWebhookSetup: () => this.webhookSetup,
      setWebhookSetup: (setup) => { this.webhookSetup = setup; },
      getWebhookDeliveryFailure: () => this.webhookDeliveryFailure,
      setWebhookDeliveryFailure: (failure) => { this.webhookDeliveryFailure = failure; },
      getStatus: () => this.status,
      getCurrentStatus: () => this.currentStatus,
      setStatus: (kind, mode, reason, running, failure) => this.setStatus(kind, mode, reason, running, failure),
      settle: (mode, reason, running, severity) => this.settle(mode, reason, running, severity),
    };
    this.pollingHost = {
      deps,
      credentials: this.credentials,
      processing: this.processing,
      beforeCursorWrite: this.beforeCursorWrite,
      beforeReceiveSpanWrite: this.beforeReceiveSpanWrite,
      getGeneration: () => this.generation,
      isStopped: () => this.stopped,
      getAbort: () => this.abort,
      getStatus: () => this.status,
      getCurrentStatus: () => this.currentStatus,
      getReceiveFailure: () => this.receiveFailure,
      setStatus: (kind, mode, reason, running, failure) => this.setStatus(kind, mode, reason, running, failure),
      settle: (mode, reason, running, severity) => this.settle(mode, reason, running, severity),
      markBlocked: (reason) => this.markBlocked(reason),
      setLoop: (loop) => { this.loop = loop; },
      enterPollingIdle: (idle) => this.enterPollingIdle(idle),
      clearPollingIdle: () => { this.pollingIdle = null; },
      delay: (ms) => this.delay(ms),
      conflictJitterFraction: () => this.conflictJitterFraction(),
      getCompletedPolls: () => this.completedPolls,
      incrementCompletedPolls: () => { this.completedPolls += 1; },
    };
  }

  /**
   * The fraction the conflict jitter is drawn from, clamped into [0, 1).
   */
  private conflictJitterFraction(): number {
    const draw = this.deps.conflictJitterFraction?.() ?? Math.random();
    if (!Number.isFinite(draw) || draw <= 0) return 0;
    return draw >= 1 ? 0.999_999 : draw;
  }

  get status(): TelegramIngressStatus {
    // Merged rather than stored on `currentStatus`: the mode transitions below
    // REPLACE that object wholesale, so a processing failure recorded there
    // would be erased by the next routine status refresh.
    const delivery = this.currentStatus.mode === 'webhook' ? this.webhookDeliveryFailure : null;
    const failures = [this.receiveFailure ?? undefined, delivery ?? undefined, this.processing.lastError].filter((entry): entry is string => Boolean(entry));
    if (failures.length === 0) return this.currentStatus;
    const base = delivery !== null && this.currentStatus.kind === 'receiving' ? { ...this.currentStatus, kind: 'blocked' as const, reason: delivery } : this.currentStatus;
    return { ...base, lastError: failures.join('; ') };
  }

  /**
   * Whether the bot token resolves differently from the one the latest start
   * used. Lets a secret-store write restart ingress only when it is this
   * bot's credential that changed.
   */
  botTokenChangedSinceStart(): Promise<boolean> {
    return this.credentials.botTokenChangedSinceStart();
  }

  /**
   * The numeric id of the bot the latest start() resolved a token for, read
   * from the token itself, or null when no usable token was resolved. Known
   * before getMe answers, and whether or not it ever does.
   */
  get servingBotId(): string | null {
    return this.credentials.servingBotId;
  }

  /** The resolved bot identity, or null when getMe has not succeeded yet. */
  get identity(): TelegramBotIdentity | null {
    return this.credentials.identity;
  }

  /**
   * The public numeric id of the bot this node can ACTUALLY read, or null when
   * no token resolves.
   */
  resolveServableBotId(): Promise<string | null> {
    return this.credentials.resolveServableBotId();
  }

  /**
   * Arm exactly one ingress path. Safe to call repeatedly: an already-running
   * supervisor is stopped first, so a config change re-decides cleanly rather
   * than layering a second loop on top of the first.
   */
  async start(): Promise<TelegramIngressStatus> {
    const stopping = this.stop();
    const generation = this.generation;
    await stopping;
    if (generation !== this.generation) return this.status;
    this.credentials.watchSourceCredentials();
    const credentialRevision = this.credentials.revision;
    const credentialSnapshot = this.credentials.sourceCredentialSnapshot();

    const config = this.deps.configManager;
    const enabled = Boolean(config.get('surfaces.telegram.enabled'));
    const token = await this.credentials.resolveBotToken();
    if (generation !== this.generation) return this.status;
    this.credentials.setStartedToken(token);

    if (!enabled) {
      // Retraction is setup work too: a later stop/start must abort and drain
      // this exact original provider request before registering a replacement.
      if (!token) return this.settle('inactive', 'the Telegram surface is disabled (surfaces.telegram.enabled=false)');
      const lifetime = new AbortController(); this.abort = lifetime;
      const owned = () => generation === this.generation && this.abort === lifetime && !lifetime.signal.aborted;
      const setup = Promise.resolve().then(async () => {
        if (!owned()) return this.status;
        await retractOwnWebhook(this.deps, token, lifetime.signal, owned);
        if (!owned()) return this.status;
        // A configured token with the surface off is a common unfinished setup.
        return this.settle('inactive',
          'a Telegram bot token is configured but surfaces.telegram.enabled is false; set it to true to receive messages',
          false, 'warn');
      });
      // Publish before provider code can reenter stop, as in webhook setup.
      this.webhookSetup = setup;
      try { return await setup; }
      finally {
        if (this.webhookSetup === setup) this.webhookSetup = null;
        if (this.abort === lifetime) this.abort = null;
      }
    }
    if (!token) {
      return this.settle('inactive',
        'the Telegram surface is enabled but no bot token resolved; set surfaces.telegram.botToken '
        + '(a goodvibes://secrets/... reference is fine) or the TELEGRAM_BOT_TOKEN environment variable');
    }

    const mode = String(config.get('surfaces.telegram.mode') ?? 'webhook');
    const api = this.deps.createApi?.(token) ?? new TelegramBotApi(token);
    const migration = new TelegramCursorMigration({
      filePath: this.deps.offsetFilePath,
      beforeWrite: this.beforeCursorWrite,
      identity: async owner => {
        const incarnation = typeof config.getConfigurationIncarnation === 'function' ? config.getConfigurationIncarnation() : undefined;
        const current = () => {
          owner.assertCurrent();
          if (generation !== this.generation || this.stopped || !config.get('surfaces.telegram.enabled')
            || config.get('surfaces.telegram.mode') !== 'polling' || this.credentials.revision !== credentialRevision
            || !this.credentials.sourceCredentialsUnchanged(credentialSnapshot, token)
            || incarnation !== (typeof config.getConfigurationIncarnation === 'function' ? config.getConfigurationIncarnation() : undefined)) {
            throw new TelegramOffsetStoreError('unavailable');
          }
        };
        current(); const identity = await api.getVerifiedIdentity(owner.signal); current();
        if (!identity) throw new TelegramOffsetStoreError('unavailable');
        return Object.freeze({ id: identity.id, username: identity.username, assertCurrent: current });
      },
    });
    this.cursorMigration = migration; this.cursorMigrations.add(migration);
    // Before resolveBotIdentity records this bot as the discovered one.
    this.credentials.setEarlierCursorHeld(bindEarlierTelegramCursor(this.deps.offsetFilePath,
      String(config.get('surfaces.telegram.discoveredBotTokenId') ?? ''), this.beforeCursorWrite) === 'held');

    // Learn who this bot is before arming ingress, so the very first message is
    // matched against a real handle rather than an empty string.
    await this.credentials.resolveBotIdentity(api, () => generation === this.generation);
    if (generation !== this.generation) return this.status;

    if (mode === 'polling') return this.startPolling(api, token, generation, credentialRevision, credentialSnapshot);
    if (mode === 'webhook') return startTelegramWebhook(this.webhookHost, api, token, generation, credentialRevision, credentialSnapshot);
    return this.settle('inactive', `surfaces.telegram.mode is "${mode}", which is not a supported ingress mode`);
  }

  /**
   * Resolves with the first wait of the polling loop that `match` accepts: the
   * wait it is in now, if that matches, else the next one it enters.
   */
  whenPollingIdle(match: (idle: TelegramPollingIdle) => boolean = () => true): Promise<TelegramPollingIdle> {
    const now = this.pollingIdle;
    if (now && match(now)) return Promise.resolve(now);
    return new Promise((resolve, reject) => { this.pollingIdleWaiters.add({ match, resolve, reject }); });
  }

  private enterPollingIdle(idle: TelegramPollingIdle): void {
    this.pollingIdle = idle;
    if (this.pollingIdleWaiters.size === 0) return;
    for (const waiter of [...this.pollingIdleWaiters]) {
      if (!waiter.match(idle)) continue;
      this.pollingIdleWaiters.delete(waiter);
      waiter.resolve(idle);
    }
  }

  /**
   * Terminate the poll loop promptly and drop any in-flight long-poll.
   */
  async stop(): Promise<void> {
    const generation = ++this.generation;
    this.pollingIdle = null;
    for (const waiter of this.pollingIdleWaiters) waiter.reject(new Error('Telegram ingress stopped before the polling loop reached that wait'));
    this.pollingIdleWaiters.clear();
    this.cursorMigration = undefined;
    const retiringMigrations = [...this.cursorMigrations];
    const migrationClose = Promise.allSettled(retiringMigrations.map(async owner => { await owner.close(); this.cursorMigrations.delete(owner); }))
      .then(results => { if (results.some(result => result.status === 'rejected')) throw new Error('Telegram cursor recovery did not retire cleanly'); });
    this.deps.telegramSourceAccounts?.invalidate();
    this.credentials.stopWatching();
    this.stopped = true;
    const abort = this.abort;
    abort?.abort();
    const loop = this.loop;
    this.loop = null;
    if (loop) {
      this.retiringLoops.add(loop);
      const retired = () => { this.retiringLoops.delete(loop); };
      void loop.then(retired, retired);
    }
    const retiringLoops = [...this.retiringLoops];
    const webhookSetup = this.webhookSetup, pollingSetup = this.pollingSetup;
    // A second stop/start must join work already retired by the first stop.
    // Clearing the active pointer does not release the original queue lease.
    await Promise.allSettled(retiringLoops);
    if (webhookSetup) await webhookSetup.catch(() => { /* setup reports its own failures */ });
    if (pollingSetup) await pollingSetup.catch(() => { /* setup reports its own failures */ });
    await migrationClose;
    if (this.abort === abort) this.abort = null;
    // A stopped supervisor is not in polling or webhook mode any more.
    if (generation === this.generation && this.currentStatus.mode !== 'inactive') {
      this.setStatus('stopped', 'inactive', 'Telegram ingress is stopped on this node');
    }
  }

  previewCursorMigration(): Promise<TelegramCursorPreview> {
    return this.cursorMigration?.preview() ?? Promise.reject(new TelegramOffsetStoreError('unavailable'));
  }

  async commitCursorMigration(input: { readonly previewId: string; readonly confirm: true }): Promise<TelegramCursorMigrationResult> {
    const owner = this.cursorMigration, generation = this.generation;
    if (!owner) throw new TelegramOffsetStoreError('unavailable');
    const result = await owner.commit(input);
    // The write may be complete when shutdown wins the next microtask. Never
    // restart a retired serving owner or call the saved write a failure.
    let running = false;
    if (this.cursorMigration === owner && generation === this.generation) {
      try { const status = await this.start(); running = status.mode === 'polling' && status.running; }
      catch { /* Saved migration stands; channel status can be inspected. */ }
    }
    return Object.freeze({
      state: 'migrated', ...result, running,
      message: running ? 'The saved cursor is bound to this bot and polling has restarted.'
        : 'The saved cursor is bound to this bot. Check channel status before restarting polling.',
    });
  }

  private async startPolling(
    api: TelegramBotApi,
    token: string,
    generation: number,
    credentialRevision: number,
    credentialSnapshot: string | null,
  ): Promise<TelegramIngressStatus> {
    if (generation !== this.generation) return this.status;
    this.stopped = false;
    const lifetime = new AbortController(); this.abort = lifetime;
    // Publish ownership before provider code, including an injected transport,
    // can reenter stop. A replacement joins the original setup's actual work.
    const setup = Promise.resolve().then(() => startTelegramPollingSetup(
      this.pollingHost, api, token, generation, credentialRevision, credentialSnapshot, lifetime,
    ));
    this.pollingSetup = setup;
    try { return await setup; }
    finally { if (this.pollingSetup === setup) this.pollingSetup = null; }
  }

  private markBlocked(reason: string): void {
    const full = `Telegram polling is blocked: ${reason}`;
    if (this.currentStatus.reason !== full) {
      logger.error('Telegram is enabled but is NOT receiving messages', {
        surface: 'telegram',
        action: full,
      });
    }
    // Running, but not receiving: health reads this as degraded, not healthy.
    this.setStatus('blocked', 'polling', full, true, full);
  }

  private setStatus(
    kind: TelegramIngressKind,
    mode: TelegramIngressMode,
    reason: string,
    running = false,
    failure: string | null = null,
  ): void {
    this.currentStatus = { kind, mode, reason, running };
    this.receiveFailure = kind === 'blocked' || kind === 'retrying' ? failure : null;
  }

  private delay(ms: number): Promise<void> {
    // stop() may have landed while the caller was awaiting something else;
    // never begin a fresh backoff sleep for a loop that is already finished.
    if (this.stopped) return Promise.resolve();
    return new Promise((resolve) => {
      const signal = this.abort?.signal;
      const onAbort = (): void => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      (timer as unknown as { unref?: () => void }).unref?.();
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private settle(
    mode: TelegramIngressMode,
    reason: string,
    running = false,
    severity?: 'warn',
  ): TelegramIngressStatus {
    // Polling setup alone proves nothing about receiving, so a failure carried
    // across a restart is cleared only by a poll that returns. Any other mode
    // replaces polling, and with it the polling failure.
    const carried = mode === 'polling' ? this.receiveFailure : null;
    this.setStatus(
      mode === 'inactive' ? 'inactive' : carried !== null ? 'retrying' : 'receiving',
      mode,
      reason,
      running,
      carried,
    );
    if (mode !== 'inactive') {
      logger.info('Telegram ingress active', { surface: 'telegram', mode, reason });
      return this.currentStatus;
    }
    if (severity === 'warn') {
      logger.warn('Telegram ingress is inactive', { surface: 'telegram', action: reason });
      return this.currentStatus;
    }
    const enabled = Boolean(this.deps.configManager.get('surfaces.telegram.enabled'));
    if (enabled) {
      logger.error('Telegram is enabled but is NOT receiving messages', { surface: 'telegram', action: reason });
    } else {
      logger.info('Telegram ingress is inactive', { surface: 'telegram', reason });
    }
    return this.currentStatus;
  }
}
