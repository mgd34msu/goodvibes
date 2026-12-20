/**
 * Dual-layer sleep-edge monitoring:
 * 1. OS monitor child process (`dbus-monitor` / `gdbus monitor` / `busctl monitor`
 *    on Linux, `log stream` on macOS) with bounded line reader, bounded restart
 *    backoff, and clean teardown.
 * 2. Monotonic (`process.hrtime.bigint()`) vs wall-clock (`Date.now()`)
 *    sleep-jump detector fallback that works across Linux, macOS, and Windows
 *    without requiring any external platform binary.
 * 3. `SleepEdgeCoordinator` combining both layers with bounded listeners,
 *    per-listener error isolation, duplicate wake/sleep debouncing, and a
 *    bounded sleep/wake event history buffer.
 */
import {
  readStdoutLinesBounded,
  stopPowerChildGracefully,
  trackSleepWatcher,
  untrackSleepWatcher,
  type PowerChildHandle,
} from './child-hygiene.ts';
import type {
  PowerPlatformSeam,
  PowerSleepEdgeEvent,
  PowerSleepEdgeHooks,
  PowerTimerApi,
} from './types.ts';

/** Consecutive short-lived watcher exits before the OS watcher is left off. */
export const SLEEP_WATCH_MAX_RESTARTS = 3;

/** Default initial restart backoff in ms (exponentially doubled up to 30s). */
export const SLEEP_WATCH_DEFAULT_BACKOFF_MS = 250;

/** Default continuous healthy uptime in ms required before resetting the restart counter. */
export const SLEEP_WATCH_DEFAULT_HEALTHY_UPTIME_MS = 30_000;

/** Default maximum sleep/wake listeners registered on one coordinator. */
export const MAX_SLEEP_EDGE_LISTENERS = 64;

/** Default maximum history entries kept for reconnect diagnostics. */
export const MAX_SLEEP_HISTORY = 50;

export interface WatchSleepEdgeInput {
  readonly label: string;
  readonly spawnWatcher: () => PowerChildHandle;
  /** Builds a fresh line handler per spawned child so parser state never leaks across respawns. */
  readonly createLineHandler: () => (line: string) => void;
  /** Fires at most once when the watcher stops permanently, with a human-readable reason. */
  readonly onWatcherOff?: ((reason: string) => void) | undefined;
  readonly maxRestarts?: number | undefined;
  readonly restartBackoffMs?: number | undefined;
  /** Continuous uptime in ms before resetting the restart counter (default 30_000). */
  readonly healthyUptimeMs?: number | undefined;
  readonly maxLineBytes?: number | undefined;
  readonly timers?: PowerTimerApi | undefined;
}

/**
 * Supervise a long-lived OS sleep-edge watcher child process with bounded line
 * reading, bounded restart backoff, and clean graceful teardown.
 */
export function watchSleepEdge(input: WatchSleepEdgeInput): () => Promise<void> {
  const maxRestarts =
    input.maxRestarts !== undefined && Number.isFinite(input.maxRestarts) && input.maxRestarts >= 0
      ? Math.floor(input.maxRestarts)
      : SLEEP_WATCH_MAX_RESTARTS;
  const baseBackoffMs =
    input.restartBackoffMs !== undefined && Number.isFinite(input.restartBackoffMs) && input.restartBackoffMs >= 0
      ? Math.floor(input.restartBackoffMs)
      : SLEEP_WATCH_DEFAULT_BACKOFF_MS;
  const healthyUptimeMs =
    input.healthyUptimeMs !== undefined
    && Number.isFinite(input.healthyUptimeMs)
    && input.healthyUptimeMs >= 1
      ? Math.floor(input.healthyUptimeMs)
      : SLEEP_WATCH_DEFAULT_HEALTHY_UPTIME_MS;
  const setTimer = input.timers?.setTimeout ?? setTimeout;
  const clearTimer = input.timers?.clearTimeout ?? clearTimeout;

  let stopped = false;
  let stopPromise: Promise<void> | null = null;
  let notifiedOff = false;
  let restarts = 0;
  let activeChild: PowerChildHandle | null = null;
  let cancelReader: (() => void) | null = null;
  let restartTimer: ReturnType<typeof setTimeout> | null = null;
  let healthyUptimeTimer: ReturnType<typeof setTimeout> | null = null;

  const notifyOff = (reason: string): void => {
    if (notifiedOff) return;
    notifiedOff = true;
    try {
      input.onWatcherOff?.(reason);
    } catch {
      // Isolate observer errors
    }
  };

  const clearHealthyUptimeTimer = (): void => {
    if (healthyUptimeTimer !== null) {
      clearTimer(healthyUptimeTimer);
      healthyUptimeTimer = null;
    }
  };

  const clearRestartTimer = (): void => {
    if (restartTimer !== null) {
      clearTimer(restartTimer);
      restartTimer = null;
    }
  };

  const cleanupCurrent = (graceful: boolean): Promise<void> => {
    clearHealthyUptimeTimer();
    cancelReader?.();
    cancelReader = null;
    const child = activeChild;
    activeChild = null;
    if (!child) return Promise.resolve();
    if (!graceful) {
      untrackSleepWatcher(child);
      return Promise.resolve();
    }
    return stopPowerChildGracefully(child)
      .catch(() => undefined)
      .finally(() => {
        untrackSleepWatcher(child);
      });
  };

  const start = (): void => {
    if (stopped) return;
    clearHealthyUptimeTimer();
    let child: PowerChildHandle;
    try {
      child = input.spawnWatcher();
    } catch {
      if (!stopped) {
        notifyOff(
          `GoodVibes cannot start ${input.label} to watch for system sleep; falling back to clock-jump wake detection.`,
        );
      }
      return;
    }

    if (stopped) {
      trackSleepWatcher(child);
      const teardown = stopPowerChildGracefully(child)
        .catch(() => undefined)
        .finally(() => {
          untrackSleepWatcher(child);
        });
      stopPromise = stopPromise
        ? Promise.all([stopPromise, teardown]).then(() => undefined)
        : teardown;
      return;
    }

    activeChild = child;
    trackSleepWatcher(child);

    let handleLine: (line: string) => void;
    try {
      handleLine = input.createLineHandler();
      cancelReader = readStdoutLinesBounded(
        child.stdout,
        (line) => {
          if (stopped || activeChild !== child) return;
          handleLine(line);
        },
        { maxLineBytes: input.maxLineBytes },
      );

      let healthyTimerFired = false;
      const timer = setTimer(() => {
        healthyTimerFired = true;
        if (healthyUptimeTimer === timer) {
          healthyUptimeTimer = null;
        }
        if (stopped || activeChild !== child) return;
        restarts = 0;
      }, healthyUptimeMs);
      if (!healthyTimerFired && !stopped && activeChild === child) {
        healthyUptimeTimer = timer;
        (timer as unknown as { unref?: () => void }).unref?.();
      } else if (!healthyTimerFired) {
        clearTimer(timer);
      }
    } catch {
      void cleanupCurrent(true);
      if (!stopped) {
        notifyOff(
          `GoodVibes cannot start ${input.label} to watch for system sleep; falling back to clock-jump wake detection.`,
        );
      }
      return;
    }

    void child.exited.then(
      () => {
        if (stopped || activeChild !== child) return;
        void cleanupCurrent(false);
        if (restarts >= maxRestarts) {
          notifyOff(
            `GoodVibes stopped watching OS sleep transitions after ${input.label} exited repeatedly; falling back to clock-jump wake detection.`,
          );
          return;
        }
        restarts += 1;
        const delayMs = baseBackoffMs === 0 ? 0 : Math.min(30_000, baseBackoffMs * (2 ** (restarts - 1)));
        clearRestartTimer();
        let restartTimerFired = false;
        let nextRestartTimer: ReturnType<typeof setTimeout>;
        try {
          nextRestartTimer = setTimer(() => {
            restartTimerFired = true;
            if (restartTimer === nextRestartTimer) {
              restartTimer = null;
            }
            start();
          }, delayMs);
        } catch {
          if (!stopped) {
            notifyOff(
              `GoodVibes could not schedule a restart for ${input.label}; falling back to clock-jump wake detection.`,
            );
          }
          return;
        }
        if (!restartTimerFired && !stopped) {
          restartTimer = nextRestartTimer;
          (nextRestartTimer as unknown as { unref?: () => void }).unref?.();
        } else if (!restartTimerFired) {
          clearTimer(nextRestartTimer);
        }
      },
      () => {
        if (stopped || activeChild !== child) return;
        void cleanupCurrent(false);
        notifyOff(
          `GoodVibes lost the ${input.label} sleep-edge watcher; falling back to clock-jump wake detection.`,
        );
      },
    );
  };

  start();

  return (): Promise<void> => {
    if (stopPromise) return stopPromise;
    stopped = true;
    clearRestartTimer();
    stopPromise = cleanupCurrent(true);
    return stopPromise;
  };
}

export interface ClockJumpDetectorOptions {
  readonly onWake: (event: PowerSleepEdgeEvent) => void;
  /** Poll cadence in ms (default 5000). */
  readonly intervalMs?: number | undefined;
  /** Minimum unexpected forward jump in ms to classify as wake-from-sleep (default 15000). */
  readonly jumpThresholdMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly hrtimeNs?: (() => bigint) | undefined;
  readonly timers?: PowerTimerApi | undefined;
}

export interface ClockJumpSleepDetector {
  /** Manually run one sample check (useful for deterministic unit tests). */
  checkNow(): PowerSleepEdgeEvent | null;
  /**
   * Sample the current observed wall/monotonic jump in ms and advance the baseline
   * without emitting a separate `clock-jump` wake event (prevents double-emitting
   * when an OS wake signal arrives right after resume).
   */
  sampleJumpMs(): number;
  /** Stop the periodic timer. Idempotent. */
  stop(): void;
  readonly active: boolean;
}

/**
 * Cross-platform sleep/wake detector comparing wall-clock (`Date.now()`) against
 * monotonic (`process.hrtime.bigint()`) progress and expected tick cadence.
 *
 * - On Linux, `CLOCK_MONOTONIC` pauses during suspend while wall-clock jumps, so
 *   `wallDeltaMs - monoDeltaMs >= jumpThresholdMs` identifies sleep cleanly.
 * - On macOS/Windows (where monotonic clocks may advance across sleep),
 *   `wallDeltaMs - intervalMs >= jumpThresholdMs` detects suspend/resume.
 * - Backward NTP steps (`wallDeltaMs <= 0`) are ignored safely.
 */
export function createClockJumpSleepDetector(
  options: ClockJumpDetectorOptions,
): ClockJumpSleepDetector {
  const intervalMs =
    options.intervalMs !== undefined && Number.isFinite(options.intervalMs) && options.intervalMs > 0
      ? Math.max(250, Math.floor(options.intervalMs))
      : 5_000;
  const jumpThresholdMs =
    options.jumpThresholdMs !== undefined && Number.isFinite(options.jumpThresholdMs) && options.jumpThresholdMs > 0
      ? Math.max(1_000, Math.floor(options.jumpThresholdMs))
      : 15_000;
  const now = options.now ?? Date.now;
  const hrtimeNs = options.hrtimeNs ?? (() => process.hrtime.bigint());
  const setTimer = options.timers?.setTimeout ?? setTimeout;
  const clearTimer = options.timers?.clearTimeout ?? clearTimeout;

  let running = true;
  let lastWallMs = now();
  let lastMonoNs = hrtimeNs();
  let timer: ReturnType<typeof setTimeout> | null = null;

  const measureJump = (): { readonly wallMs: number; readonly detectedJumpMs: number } => {
    const wallMs = now();
    const monoNs = hrtimeNs();
    const wallDeltaMs = wallMs - lastWallMs;
    const monoDeltaMs = Number(monoNs - lastMonoNs) / 1_000_000;
    lastWallMs = wallMs;
    lastMonoNs = monoNs;

    // Ignore backward wall-clock NTP adjustments
    if (wallDeltaMs <= 0) return { wallMs, detectedJumpMs: 0 };

    const suspendDivergenceMs = wallDeltaMs - Math.max(0, monoDeltaMs);
    const wallOvershootMs = wallDeltaMs - intervalMs;
    const detectedJumpMs = Math.max(0, suspendDivergenceMs, wallOvershootMs);
    return { wallMs, detectedJumpMs };
  };

  const checkNow = (): PowerSleepEdgeEvent | null => {
    if (!running) return null;
    const { wallMs, detectedJumpMs } = measureJump();
    if (detectedJumpMs >= jumpThresholdMs) {
      const event: PowerSleepEdgeEvent = {
        kind: 'wake',
        timestamp: wallMs,
        source: 'clock-jump',
        jumpMs: Math.round(detectedJumpMs),
      };
      try {
        options.onWake(event);
      } catch {
        // Isolate callback errors
      }
      return event;
    }
    return null;
  };

  const sampleJumpMs = (): number => {
    const { detectedJumpMs } = measureJump();
    return Math.round(detectedJumpMs);
  };

  const scheduleNext = (): void => {
    if (!running) return;
    timer = setTimer(() => {
      timer = null;
      if (!running) return;
      checkNow();
      scheduleNext();
    }, intervalMs);
    (timer as unknown as { unref?: () => void }).unref?.();
  };

  scheduleNext();

  return {
    checkNow,
    sampleJumpMs,
    stop: () => {
      running = false;
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
    },
    get active(): boolean {
      return running;
    },
  };
}

export interface SleepEdgeCoordinatorOptions {
  readonly seam?: Pick<PowerPlatformSeam, 'onPrepareForSleep'> | undefined;
  readonly enableClockJump?: boolean | undefined;
  readonly clockJumpIntervalMs?: number | undefined;
  readonly clockJumpThresholdMs?: number | undefined;
  /** Duplicate wake/before-sleep debounce window in ms (default 2000). */
  readonly debounceMs?: number | undefined;
  readonly maxListeners?: number | undefined;
  readonly maxHistory?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly hrtimeNs?: (() => bigint) | undefined;
  readonly timers?: PowerTimerApi | undefined;
  readonly onStatusChange?: (() => void) | undefined;
}

export interface SleepEdgeStatusView {
  readonly watching: boolean;
  readonly osWatcherActive: boolean;
  readonly clockJumpActive: boolean;
  readonly note: string | null;
  readonly lastSleepAt: number | null;
  readonly lastWakeAt: number | null;
}

/**
 * Coordinates OS sleep-edge watchers and monotonic clock-jump detection with
 * bounded listeners, error isolation, duplicate event debouncing, and history.
 */
export class SleepEdgeCoordinator {
  private readonly listeners = new Set<PowerSleepEdgeHooks>();
  private readonly history: PowerSleepEdgeEvent[] = [];
  private readonly maxListeners: number;
  private readonly maxHistory: number;
  private readonly debounceMs: number;
  private readonly now: () => number;

  private unsubscribeOs: (() => void | Promise<void>) | null = null;
  private pendingOsStop: Promise<void> | null = null;
  private clockDetector: ClockJumpSleepDetector | null = null;
  private osWatcherOffNote: string | null = null;
  private lastSleepAt: number | null = null;
  private pendingSleepAt: number | null = null;
  private lastWakeAt: number | null = null;
  private lastBeforeSleepEmitAt: number | null = null;
  private lastWakeEmitAt: number | null = null;
  private started = false;
  private startGen = 0;
  private dispatchChain: Promise<void> = Promise.resolve();

  constructor(private readonly options: SleepEdgeCoordinatorOptions = {}) {
    this.maxListeners =
      options.maxListeners !== undefined && Number.isFinite(options.maxListeners) && options.maxListeners >= 1
        ? Math.floor(options.maxListeners)
        : MAX_SLEEP_EDGE_LISTENERS;
    this.maxHistory =
      options.maxHistory !== undefined && Number.isFinite(options.maxHistory) && options.maxHistory >= 1
        ? Math.floor(options.maxHistory)
        : MAX_SLEEP_HISTORY;
    this.debounceMs =
      options.debounceMs !== undefined && Number.isFinite(options.debounceMs) && options.debounceMs >= 0
        ? Math.floor(options.debounceMs)
        : 2_000;
    this.now = options.now ?? Date.now;
  }

  private chainOsStop(unsub?: (() => void | Promise<void>) | null): Promise<void> | null {
    const prevPending = this.pendingOsStop;
    if (!prevPending && !unsub) return null;
    if (!unsub) return prevPending;
    const combined = Promise.all([
      prevPending ?? Promise.resolve(),
      Promise.resolve().then(() => unsub()).catch(() => undefined),
    ]).then(() => undefined);
    this.pendingOsStop = combined;
    void combined.finally(() => {
      if (this.pendingOsStop === combined) {
        this.pendingOsStop = null;
      }
    });
    return combined;
  }

  private emitStatusChange(): void {
    try {
      this.options.onStatusChange?.();
    } catch {
      // Isolate status observer failures
    }
  }

  /** Start OS watcher (if supported) and monotonic clock-jump fallback. Idempotent. */
  start(): void {
    if (this.started) return;
    const gen = ++this.startGen;
    this.started = true;
    this.osWatcherOffNote = null;

    let localUnsubOs: (() => void | Promise<void>) | null = null;
    try {
      if (this.options.seam?.onPrepareForSleep) {
        let off = false;
        const unsub = this.options.seam.onPrepareForSleep(
          (sleeping, source) => {
            if (!this.started || this.startGen !== gen) return;
            const ts = this.now();
            let jumpMs: number | undefined;
            if (!sleeping) {
              const elapsedSinceSleep = this.pendingSleepAt !== null ? Math.max(0, ts - this.pendingSleepAt) : 0;
              const observedClockJump = this.clockDetector?.sampleJumpMs() ?? 0;
              jumpMs = Math.max(elapsedSinceSleep, observedClockJump);
            }
            const event: PowerSleepEdgeEvent = {
              kind: sleeping ? 'before-sleep' : 'wake',
              timestamp: ts,
              source: source ?? 'dbus',
              ...(jumpMs !== undefined ? { jumpMs } : {}),
            };
            void this.recordAndDispatch(event);
          },
          (reason) => {
            if (!this.started || this.startGen !== gen) return;
            off = true;
            this.osWatcherOffNote = reason;
            this.unsubscribeOs = null;
            this.emitStatusChange();
          },
        );
        if (!this.started || this.startGen !== gen) {
          this.chainOsStop(unsub);
          return;
        }
        if (!off) {
          localUnsubOs = unsub;
          this.unsubscribeOs = unsub;
        }
      }

      if (!this.started || this.startGen !== gen) return;

      if (this.options.enableClockJump !== false) {
        const detector = createClockJumpSleepDetector({
          onWake: (event) => {
            if (!this.started || this.startGen !== gen) return;
            void this.recordAndDispatch(event);
          },
          intervalMs: this.options.clockJumpIntervalMs,
          jumpThresholdMs: this.options.clockJumpThresholdMs,
          now: this.now,
          hrtimeNs: this.options.hrtimeNs,
          timers: this.options.timers,
        });
        if (!this.started || this.startGen !== gen) {
          try {
            detector.stop();
          } catch {
            // Isolate cleanup of superseded clock-jump detector
          }
          return;
        }
        this.clockDetector = detector;
      }
    } catch (err) {
      if (this.startGen === gen) {
        this.started = false;
        this.startGen += 1;
        const unsubToClean = this.unsubscribeOs ?? localUnsubOs;
        this.unsubscribeOs = null;
        const detectorToClean = this.clockDetector;
        this.clockDetector = null;
        if (unsubToClean) {
          this.chainOsStop(unsubToClean);
        }
        if (detectorToClean) {
          try { detectorToClean.stop(); } catch { /* isolate */ }
        }
      }
      throw err;
    }

    if (this.started && this.startGen === gen) {
      this.emitStatusChange();
    }
  }

  /** Stop OS watcher and clock-jump detector cleanly and await child teardown. Idempotent. */
  async stop(): Promise<void> {
    if (!this.started) {
      while (!this.started && this.pendingOsStop) {
        await this.pendingOsStop;
      }
      return;
    }
    this.started = false;
    this.startGen += 1;
    const unsubOs = this.unsubscribeOs;
    this.unsubscribeOs = null;
    const detector = this.clockDetector;
    this.clockDetector = null;

    const osStopPromise = this.chainOsStop(unsubOs);
    if (detector) {
      try {
        detector.stop();
      } catch {
        // Isolate clock-jump detector stop failures
      }
    }
    if (osStopPromise) {
      try {
        await osStopPromise;
      } finally {
        if (this.pendingOsStop === osStopPromise) {
          this.pendingOsStop = null;
        }
      }
    }
    this.emitStatusChange();
  }

  /** Subscribe bounded sleep/wake lifecycle hooks. Throws if max listener cap exceeded. */
  subscribe(hooks: PowerSleepEdgeHooks): () => void {
    if (this.listeners.size >= this.maxListeners && !this.listeners.has(hooks)) {
      throw new Error(`SleepEdgeCoordinator listener limit (${this.maxListeners}) reached`);
    }
    this.listeners.add(hooks);
    return () => {
      this.listeners.delete(hooks);
    };
  }

  /** Run a manual clock-jump check (returns emitted event if a jump was detected). */
  checkClockJumpNow(): PowerSleepEdgeEvent | null {
    return this.clockDetector?.checkNow() ?? null;
  }

  /** Record & dispatch a sleep/wake event (subject to duplicate debouncing). */
  recordAndDispatch(event: PowerSleepEdgeEvent): Promise<boolean> {
    const lastSameAt = event.kind === 'before-sleep'
      ? this.lastBeforeSleepEmitAt
      : this.lastWakeEmitAt;
    if (
      lastSameAt !== null
      && this.debounceMs > 0
      && event.timestamp - lastSameAt >= 0
      && event.timestamp - lastSameAt < this.debounceMs
    ) {
      return Promise.resolve(false);
    }

    if (event.kind === 'before-sleep') {
      this.lastBeforeSleepEmitAt = event.timestamp;
      this.lastSleepAt = event.timestamp;
      this.pendingSleepAt = event.timestamp;
    } else {
      this.lastWakeEmitAt = event.timestamp;
      this.lastWakeAt = event.timestamp;
      this.pendingSleepAt = null;
    }

    this.history.push(event);
    while (this.history.length > this.maxHistory) {
      this.history.shift();
    }

    const run = async (): Promise<void> => {
      for (const hook of [...this.listeners]) {
        if (!this.listeners.has(hook)) continue;
        try {
          if (event.kind === 'before-sleep') {
            await hook.onBeforeSleep?.(event);
          } else {
            await hook.onWake?.(event);
          }
        } catch {
          // Isolate individual listener failures so remaining subsystems still reconnect
        }
      }
      this.emitStatusChange();
    };

    const next = this.dispatchChain.then(run, run);
    this.dispatchChain = next;
    return next.then(() => true);
  }

  /** Wait for all queued sleep/wake callbacks to settle. */
  flush(): Promise<void> {
    return this.dispatchChain;
  }

  /** Return bounded sleep/wake history (most recent last; optional limit from end). */
  getHistory(limit?: number): readonly PowerSleepEdgeEvent[] {
    if (limit !== undefined && Number.isFinite(limit) && limit >= 0) {
      return this.history.slice(Math.max(0, this.history.length - Math.floor(limit)));
    }
    return [...this.history];
  }

  getStatus(): SleepEdgeStatusView {
    const osWatcherActive = this.unsubscribeOs !== null;
    const clockJumpActive = this.clockDetector?.active === true;
    return {
      watching: osWatcherActive || clockJumpActive,
      osWatcherActive,
      clockJumpActive,
      note: this.osWatcherOffNote,
      lastSleepAt: this.lastSleepAt,
      lastWakeAt: this.lastWakeAt,
    };
  }
}
