import { createHash } from 'node:crypto';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';

/** Hard upper bound on idle prompt-cache warming window (minutes). */
export const MAX_PROMPT_CACHE_WARM_IDLE_MINUTES = 30;
/** Default idle warming window when opted in (minutes). */
export const DEFAULT_PROMPT_CACHE_WARM_IDLE_MINUTES = 15;
/** Default keepalive cadence within the idle window (minutes). */
export const DEFAULT_PROMPT_CACHE_WARM_INTERVAL_MINUTES = 4;

export interface PromptCacheWarmingSettings {
  readonly enabled: boolean;
  readonly maxIdleWindowMinutes: number;
  readonly intervalMinutes: number;
}

export const DEFAULT_PROMPT_CACHE_WARMING_SETTINGS: PromptCacheWarmingSettings = {
  enabled: false,
  maxIdleWindowMinutes: DEFAULT_PROMPT_CACHE_WARM_IDLE_MINUTES,
  intervalMinutes: DEFAULT_PROMPT_CACHE_WARM_INTERVAL_MINUTES,
};

/**
 * Compute a deterministic prompt cache routing key derived strictly from
 * provider, model, and stable system prompt prefix. Deliberately excludes
 * `reasoningEffort` / thinking-level so toggling effort mid-session does not
 * invalidate the provider's prompt cache bucket.
 */
export function computeStablePromptCacheKey(
  provider: string,
  model: string,
  systemPrompt?: string | undefined,
): string {
  const hash = createHash('sha256')
    .update(provider.toLowerCase())
    .update('\0')
    .update(model)
    .update('\0')
    .update(systemPrompt ?? '')
    .digest('hex')
    .slice(0, 24);
  return `gv-pc-${hash}`;
}

/**
 * Clamp and validate prompt cache warming settings, enforcing the 30-minute
 * hard idle ceiling.
 */
export function normalizePromptCacheWarmingSettings(
  raw: Partial<PromptCacheWarmingSettings> | undefined,
): PromptCacheWarmingSettings {
  const enabled = raw?.enabled === true;
  const rawWindow = typeof raw?.maxIdleWindowMinutes === 'number' && Number.isFinite(raw.maxIdleWindowMinutes)
    ? Math.floor(raw.maxIdleWindowMinutes)
    : DEFAULT_PROMPT_CACHE_WARM_IDLE_MINUTES;
  const maxIdleWindowMinutes = Math.max(1, Math.min(MAX_PROMPT_CACHE_WARM_IDLE_MINUTES, rawWindow));
  const rawInterval = typeof raw?.intervalMinutes === 'number' && Number.isFinite(raw.intervalMinutes)
    ? Math.floor(raw.intervalMinutes)
    : DEFAULT_PROMPT_CACHE_WARM_INTERVAL_MINUTES;
  const intervalMinutes = Math.max(1, Math.min(maxIdleWindowMinutes, Math.min(15, rawInterval)));
  return { enabled, maxIdleWindowMinutes, intervalMinutes };
}

export interface PromptCacheWarmerOptions {
  /** Read current opt-in warming settings live (respects runtime config edits). */
  readonly getSettings: () => PromptCacheWarmingSettings;
  /** Current session spend in USD, checked against budget ceiling before each warm ping. */
  readonly getSessionSpendUsd: () => number;
  /** Budget alert ceiling in USD (0 = no budget cap). */
  readonly getBudgetAlertUsd: () => number;
  /** Estimated USD cost of a single minimal 1-token warm ping (default 0.005). */
  readonly estimatedPingCostUsd?: number | undefined;
  /** Dynamic USD cost estimator for a warm ping (takes precedence over `estimatedPingCostUsd`). */
  readonly estimatePingCostUsd?: (() => number) | undefined;
  /** Optional settings-change subscription so runtime config edits take effect immediately. */
  readonly subscribeSettings?: ((onChange: () => void) => () => void) | undefined;
  /** Executes the minimal 1-token prefix-keeping request. Return `false` when skipped before sending. */
  readonly sendWarmPing: (signal: AbortSignal) => Promise<boolean | void>;
  /** Injectable clock for deterministic tests. */
  readonly now?: (() => number) | undefined;
}

export type PromptCacheWarmSkipReason =
  | 'disabled'
  | 'paused'
  | 'idle-window-expired'
  | 'budget-exceeded'
  | 'in-flight'
  | 'skipped'
  | 'disposed';

export interface PromptCacheWarmAttempt {
  readonly sent: boolean;
  readonly reason?: PromptCacheWarmSkipReason | undefined;
}

/**
 * Opt-in, budget-capped idle prompt-cache warmer.
 *
 * - Off by default (`provider.promptCacheWarming.enabled === false`).
 * - Strictly capped at `<= 30` idle minutes after last real turn activity.
 * - Immediately refuses warm pings whenever session spend (plus estimated ping
 *   cost) meets or exceeds `behavior.budgetAlertUsd` (when > 0).
 * - Uses `.unref()` on timers so idle warming never prevents process exit.
 */
export class PromptCacheWarmer {
  private lastActivityAt: number;
  private paused = false;
  private disposed = false;
  private inFlight = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private activeAbort: AbortController | undefined;
  private unsubscribeSettings: (() => void) | undefined;
  private warmCount = 0;
  private resetGeneration = 0;

  constructor(private readonly options: PromptCacheWarmerOptions) {
    this.lastActivityAt = this.now();
    if (this.options.subscribeSettings) {
      this.unsubscribeSettings = this.options.subscribeSettings(() => this.refreshSettings());
    }
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  get pingsSent(): number {
    return this.warmCount;
  }

  /** Replace the settings-change subscription (cleaned up automatically on `dispose()`). */
  bindSettingsSubscription(unsubscribe: () => void): void {
    this.unsubscribeSettings?.();
    if (this.disposed) {
      unsubscribe();
      this.unsubscribeSettings = undefined;
      return;
    }
    this.unsubscribeSettings = unsubscribe;
  }

  /** Re-evaluate warming settings immediately when runtime configuration changes. */
  refreshSettings(): void {
    if (this.disposed) return;
    const settings = normalizePromptCacheWarmingSettings(this.options.getSettings());
    if (!settings.enabled) {
      this.clearTimer();
      this.activeAbort?.abort();
      this.activeAbort = undefined;
      return;
    }
    if (!this.paused && !this.inFlight) {
      this.scheduleNext();
    }
  }

  /** Reset session-scoped warming state (on /clear, /new, /resume, or session switch). */
  reset(options?: { readonly preservePaused?: boolean | undefined }): void {
    if (this.disposed) return;
    this.resetGeneration += 1;
    this.clearTimer();
    this.activeAbort?.abort();
    this.activeAbort = undefined;
    this.warmCount = 0;
    if (options?.preservePaused !== true) {
      this.paused = false;
    }
    this.lastActivityAt = this.now();
  }

  /** Record live conversation activity and reschedule the next idle check. */
  touch(): void {
    if (this.disposed) return;
    this.lastActivityAt = this.now();
    this.paused = false;
    this.scheduleNext();
  }

  /** Pause warming while an active turn is executing (and abort any in-flight ping). */
  pause(): void {
    this.paused = true;
    this.clearTimer();
    this.activeAbort?.abort();
    this.activeAbort = undefined;
  }

  /** Stop all timers and cancel any in-flight warm ping permanently. */
  dispose(): void {
    this.disposed = true;
    this.resetGeneration += 1;
    this.unsubscribeSettings?.();
    this.unsubscribeSettings = undefined;
    this.clearTimer();
    this.activeAbort?.abort();
    this.activeAbort = undefined;
  }

  /** Evaluate guards and optionally send a single warm ping now. */
  async tick(): Promise<PromptCacheWarmAttempt> {
    if (this.disposed) return { sent: false, reason: 'disposed' };
    if (this.paused) return { sent: false, reason: 'paused' };
    if (this.inFlight) return { sent: false, reason: 'in-flight' };

    const settings = normalizePromptCacheWarmingSettings(this.options.getSettings());
    if (!settings.enabled) return { sent: false, reason: 'disabled' };

    const idleMs = Math.max(0, this.now() - this.lastActivityAt);
    const maxIdleMs = settings.maxIdleWindowMinutes * 60_000;
    if (idleMs > maxIdleMs) {
      this.clearTimer();
      return { sent: false, reason: 'idle-window-expired' };
    }

    const budgetAlertUsd = this.options.getBudgetAlertUsd();
    const rawEstimate = this.options.estimatePingCostUsd
      ? this.options.estimatePingCostUsd()
      : (this.options.estimatedPingCostUsd ?? 0.005);
    const estimatedPingCost = Number.isFinite(rawEstimate) && rawEstimate >= 0 ? rawEstimate : 0.005;
    if (budgetAlertUsd > 0 && (this.options.getSessionSpendUsd() + estimatedPingCost) >= budgetAlertUsd) {
      this.clearTimer();
      return { sent: false, reason: 'budget-exceeded' };
    }

    const gen = this.resetGeneration;
    const controller = new AbortController();
    this.activeAbort = controller;
    this.inFlight = true;
    try {
      const result = await this.options.sendWarmPing(controller.signal);
      if (gen !== this.resetGeneration || controller.signal.aborted || this.disposed) {
        return { sent: false, reason: this.disposed ? 'disposed' : 'skipped' };
      }
      if (result === false) {
        return { sent: false, reason: 'skipped' };
      }
      this.warmCount += 1;
      return { sent: true };
    } catch (error: unknown) {
      if (!controller.signal.aborted) {
        logger.debug('[PromptCacheWarmer] idle cache warm ping failed', { error: summarizeError(error) });
      }
      return { sent: false };
    } finally {
      this.inFlight = false;
      if (this.activeAbort === controller) this.activeAbort = undefined;
      if (gen === this.resetGeneration && !controller.signal.aborted && !this.disposed && !this.paused) {
        this.scheduleNext();
      }
    }
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private scheduleNext(): void {
    this.clearTimer();
    if (this.disposed || this.paused) return;
    const settings = normalizePromptCacheWarmingSettings(this.options.getSettings());
    if (!settings.enabled) return;
    const idleMs = Math.max(0, this.now() - this.lastActivityAt);
    const maxIdleMs = settings.maxIdleWindowMinutes * 60_000;
    if (idleMs >= maxIdleMs) return;

    const delayMs = Math.min(settings.intervalMinutes * 60_000, Math.max(1_000, maxIdleMs - idleMs));
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.tick();
    }, delayMs);
    this.timer.unref?.();
  }
}
