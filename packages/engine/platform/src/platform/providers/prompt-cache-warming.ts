import { createHash } from 'node:crypto';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';

/** Hard upper bound on idle prompt-cache warming window (minutes). */
export const MAX_PROMPT_CACHE_WARM_IDLE_MINUTES = 30;
/** Default idle warming window when opted in (minutes). */
export const DEFAULT_PROMPT_CACHE_WARM_IDLE_MINUTES = 15;
/** Default keepalive cadence within the idle window (minutes). */
export const DEFAULT_PROMPT_CACHE_WARM_INTERVAL_MINUTES = 4;
/** Default consecutive cache-miss pings before warming pauses until the next real user turn. */
export const DEFAULT_PROMPT_CACHE_WARM_MAX_MISS_STREAK = 2;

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

export type PromptCacheWarmSkipReason =
  | 'disabled'
  | 'paused'
  | 'idle-window-expired'
  | 'budget-exceeded'
  | 'negative-ev'
  | 'unreplayable-thinking'
  | 'miss-streak-disabled'
  | 'in-flight'
  | 'skipped'
  | 'disposed';

export type PromptCacheWarmPingResult =
  | boolean
  | void
  | {
      readonly sent: boolean;
      readonly cacheHit?: boolean | undefined;
      readonly reason?: PromptCacheWarmSkipReason | undefined;
    };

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
  /** Optional pre-flight guard (e.g. cache capability, prefix size, or replayability check). */
  readonly shouldWarm?: (() => { readonly ok: boolean; readonly reason?: PromptCacheWarmSkipReason | undefined }) | undefined;
  /** Optional estimator of expected USD cache-write savings avoided by keeping the cache warm (`undefined` when pricing is unknown). */
  readonly estimateCacheWriteSavingsUsd?: (() => number | undefined) | undefined;
  /** Minimum savings-to-ping-cost ratio required for positive expected value (default 1). */
  readonly minExpectedValueRatio?: number | undefined;
  /** Optional minimum cacheable prefix token count required before sending a warm ping. */
  readonly minCacheableTokens?: number | undefined;
  /** Optional estimator of the current cacheable prefix token count (used with `minCacheableTokens`). */
  readonly getEstimatedCacheableTokens?: (() => number) | undefined;
  /** Consecutive warm pings with `cacheHit: false` before auto-disabling until `touch()` (default 2). */
  readonly maxMissStreak?: number | undefined;
  /** Optional settings-change subscription so runtime config edits take effect immediately. */
  readonly subscribeSettings?: ((onChange: () => void) => () => void) | undefined;
  /** Executes the minimal 1-token prefix-keeping request. Return `false` or `{ sent: false }` when skipped. */
  readonly sendWarmPing: (signal: AbortSignal) => Promise<PromptCacheWarmPingResult>;
  /** Injectable clock for deterministic tests. */
  readonly now?: (() => number) | undefined;
}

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
 * - Gates pings on positive expected value and auto-disables after consecutive
 *   cache misses until the next real user turn (`touch()`).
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
  private consecutiveMisses = 0;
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

  private get maxMissStreakLimit(): number {
    if (this.options.maxMissStreak === undefined) return DEFAULT_PROMPT_CACHE_WARM_MAX_MISS_STREAK;
    if (!Number.isFinite(this.options.maxMissStreak) || this.options.maxMissStreak <= 0) return 0;
    return Math.floor(this.options.maxMissStreak);
  }

  private isMissStreakDisabled(): boolean {
    const limit = this.maxMissStreakLimit;
    return limit > 0 && this.consecutiveMisses >= limit;
  }

  get pingsSent(): number {
    return this.warmCount;
  }

  get missStreak(): number {
    return this.consecutiveMisses;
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
    if (!this.paused && !this.inFlight && !this.isMissStreakDisabled()) {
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
    this.consecutiveMisses = 0;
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
    this.consecutiveMisses = 0;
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

    if (this.isMissStreakDisabled()) {
      this.clearTimer();
      return { sent: false, reason: 'miss-streak-disabled' };
    }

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

    if (this.options.shouldWarm) {
      const verdict = this.options.shouldWarm();
      if (!verdict.ok) {
        return { sent: false, reason: verdict.reason ?? 'skipped' };
      }
    }

    if (
      typeof this.options.minCacheableTokens === 'number'
      && Number.isFinite(this.options.minCacheableTokens)
      && this.options.minCacheableTokens > 0
      && this.options.getEstimatedCacheableTokens
    ) {
      const tokens = this.options.getEstimatedCacheableTokens();
      if (!Number.isFinite(tokens) || tokens < this.options.minCacheableTokens) {
        return { sent: false, reason: 'negative-ev' };
      }
    }

    if (this.options.estimateCacheWriteSavingsUsd) {
      const savingsUsd = this.options.estimateCacheWriteSavingsUsd();
      if (savingsUsd === undefined) {
        if (estimatedPingCost > 0) {
          return { sent: false, reason: 'negative-ev' };
        }
      } else {
        const ratio = typeof this.options.minExpectedValueRatio === 'number'
          && Number.isFinite(this.options.minExpectedValueRatio)
          && this.options.minExpectedValueRatio > 0
          ? this.options.minExpectedValueRatio
          : 1;
        if (
          !Number.isFinite(savingsUsd)
          || savingsUsd < 0
          || (estimatedPingCost > 0 && savingsUsd <= estimatedPingCost * ratio)
        ) {
          return { sent: false, reason: 'negative-ev' };
        }
      }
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
      if (result !== undefined && typeof result === 'object') {
        if (!result.sent) {
          return { sent: false, reason: result.reason ?? 'skipped' };
        }
        this.warmCount += 1;
        if (result.cacheHit === true) {
          this.consecutiveMisses = 0;
        } else if (result.cacheHit === false) {
          this.consecutiveMisses += 1;
          if (this.isMissStreakDisabled()) {
            this.clearTimer();
          }
        }
        return { sent: true };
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
      if (
        gen === this.resetGeneration
        && !controller.signal.aborted
        && !this.disposed
        && !this.paused
        && !this.isMissStreakDisabled()
      ) {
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
    if (this.disposed || this.paused || this.isMissStreakDisabled()) return;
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
