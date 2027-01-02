/**
 * Unified PowerManager orchestrating:
 * 1. OS platform inhibitor seams (`linux-logind`, `darwin-caffeinate`, or `unavailable`)
 * 2. Reference-counted work signals (`activeTurns`, `activeRemoteSessions`,
 *    `activeClusterWork`, `activeSchedules`, plus named holds with hard work cap)
 * 3. Remote keep-awake policy (`off`, `while-active`, `always-while-remote-enabled`, `manual`),
 *    battery/AC awareness (`allowOnBattery`), and bounded-TTL keep-awake leases (max 24h)
 * 4. Dual-layer sleep-edge monitoring (`PrepareForSleep` / macOS `log stream` +
 *    monotonic vs wall-clock jump detector) with bounded listeners and history
 * 5. Strictly lazy lifecycle (`start()` / `dispose()`) with bounded-TTL
 *    keep-awake leases (`acquireKeepAwake()` / `releaseKeepAwake()`) and
 *    unified `status()`.
 */
import { platform as osPlatform } from 'node:os';
import { defaultRegisterProcessExitHooks } from './child-hygiene.ts';
import { createDarwinCaffeinateSeam } from './darwin-caffeinate.ts';
import {
  DEFAULT_POWER_POLICY,
  KEEP_AWAKE_NEVER_CHOSEN,
  KEEP_AWAKE_NOT_HELD,
  KEEP_AWAKE_NOT_SAVED,
  KEEP_AWAKE_REQUEST_NOT_APPLIED,
  KeepAwakeLeaseStore,
  LID_SWITCH_HONEST_SPLIT,
  MAX_LEASE_TTL_MS,
  MIN_LEASE_TTL_MS,
  evaluateKeepAwakeDemand,
  keepAwakeCondition,
  keepAwakeUnsupportedNote,
  type AcquireLeaseInput,
} from './keep-awake-remote.ts';
import { createLinuxLogindSeam } from './linux-logind.ts';
import { SleepEdgeCoordinator } from './sleep-edge-watch.ts';
import {
  createUnavailablePowerSeam,
  type KeepAwakeLease,
  type KeepAwakePolicyMode,
  type PowerInhibitBackend,
  type PowerInhibitClass,
  type PowerInhibitHandle,
  type PowerInhibitMode,
  type PowerInhibitStatus,
  type PowerPlatformSeam,
  type PowerPolicyConfig,
  type PowerPolicyPatch,
  type PowerSleepEdgeEvent,
  type PowerSleepEdgeHooks,
  type PowerSourceKind,
  type PowerTimerApi,
  type WorkSignalKind,
} from './types.ts';
import { WorkSignalTracker } from './work-signals.ts';
import { unrefTimer } from '@goodvibes/contracts';

const WORK_CLASSES: readonly PowerInhibitClass[] = ['idle', 'sleep'];
const KEEP_AWAKE_CLASSES: readonly PowerInhibitClass[] = ['idle', 'sleep', 'handle-lid-switch'];
const MIN_WORK_INHIBIT_MINUTES = 1;
const MAX_WORK_INHIBIT_MINUTES = 1_440;
const MAX_RAPID_HANDLE_LOSSES = 3;
const RAPID_HANDLE_LOSS_WINDOW_MS = 30_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const DEFAULT_POWER_SOURCE_POLL_INTERVAL_MS = 10_000;

const VALID_POLICY_MODES: ReadonlySet<string> = new Set<KeepAwakePolicyMode>([
  'off',
  'while-active',
  'always-while-remote-enabled',
  'manual',
]);
const VALID_INHIBIT_MODES: ReadonlySet<string> = new Set<PowerInhibitMode>(['block', 'delay']);

const SUBSCRIBED_POWER_CONFIG_KEYS = [
  'power.keepAwake',
  'power.mode',
  'power.allowOnBattery',
  'power.inhibitWhileWorking',
  'power.workInhibitMaxMinutes',
  'power.defaultLeaseTtlMs',
  'power.maxLeaseTtlMs',
  'power.inhibitMode',
  'power.remoteEnabled',
] as const;

function isKeepAwakePolicyMode(value: unknown): value is KeepAwakePolicyMode {
  return typeof value === 'string' && VALID_POLICY_MODES.has(value);
}

function isPowerInhibitMode(value: unknown): value is PowerInhibitMode {
  return typeof value === 'string' && VALID_INHIBIT_MODES.has(value);
}

function policiesEqual(a: PowerPolicyConfig, b: PowerPolicyConfig): boolean {
  return (
    a.mode === b.mode
    && a.allowOnBattery === b.allowOnBattery
    && a.inhibitWhileWorking === b.inhibitWhileWorking
    && a.workInhibitMaxMinutes === b.workInhibitMaxMinutes
    && a.defaultLeaseTtlMs === b.defaultLeaseTtlMs
    && a.maxLeaseTtlMs === b.maxLeaseTtlMs
    && a.inhibitMode === b.inhibitMode
    && a.remoteEnabled === b.remoteEnabled
  );
}

export interface WorkSignalMutationInput {
  readonly signal: WorkSignalKind;
  readonly action?: 'set' | 'increment' | 'decrement' | undefined;
  readonly count?: number | undefined;
  readonly id?: string | undefined;
  readonly reason?: string | undefined;
}

export interface PowerManagerOptions {
  readonly seam?: PowerPlatformSeam | undefined;
  readonly policy?: PowerPolicyPatch | undefined;
  readonly readConfig?: ((key: string) => unknown) | undefined;
  readonly writeConfig?: ((key: string, value: unknown) => void) | undefined;
  readonly subscribeConfig?: ((key: string, cb: (newValue: unknown) => void) => () => void) | undefined;
  readonly holdsKeepAwake?: (() => boolean) | undefined;
  /** Whether another device can open GoodVibes here right now. Asked for while the mode goes by it. */
  readonly isRemoteAccessOn?: (() => Promise<boolean>) | undefined;
  readonly onStateChanged?: ((state: PowerInhibitStatus) => void) | undefined;
  readonly registerProcessExitHooks?: ((cleanup: () => void) => () => void) | undefined;
  readonly enableClockJump?: boolean | undefined;
  readonly clockJumpIntervalMs?: number | undefined;
  readonly clockJumpThresholdMs?: number | undefined;
  readonly powerSourcePollIntervalMs?: number | undefined;
  readonly sleepEdgeDebounceMs?: number | undefined;
  readonly maxSleepListeners?: number | undefined;
  readonly maxSleepHistory?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly hrtimeNs?: (() => bigint) | undefined;
  readonly timers?: PowerTimerApi | undefined;
}

/** Create the host OS power seam for the given platform. */
export function createHostPowerSeam(platform: NodeJS.Platform = osPlatform()): PowerPlatformSeam {
  if (platform === 'linux') return createLinuxLogindSeam();
  if (platform === 'darwin') return createDarwinCaffeinateSeam();
  return createUnavailablePowerSeam(`no power seam for ${platform}`);
}

function clampConfiguredDefaultTtl(value: number): number {
  return Math.max(MIN_LEASE_TTL_MS, Math.min(MAX_LEASE_TTL_MS, Math.floor(value)));
}

function mergePolicy(
  base: PowerPolicyConfig,
  patch?: PowerPolicyPatch,
  unclampedDefaultLeaseTtlMs?: number,
): PowerPolicyConfig {
  const maxLeaseTtlMs = patch?.maxLeaseTtlMs !== undefined
    && Number.isFinite(patch.maxLeaseTtlMs)
    ? Math.max(MIN_LEASE_TTL_MS, Math.min(MAX_LEASE_TTL_MS, Math.floor(patch.maxLeaseTtlMs)))
    : base.maxLeaseTtlMs;
  const rawDefaultTtl = patch?.defaultLeaseTtlMs !== undefined
    && Number.isFinite(patch.defaultLeaseTtlMs)
    ? patch.defaultLeaseTtlMs
    : (unclampedDefaultLeaseTtlMs ?? base.defaultLeaseTtlMs);
  const defaultLeaseTtlMs = Math.max(MIN_LEASE_TTL_MS, Math.min(maxLeaseTtlMs, Math.floor(rawDefaultTtl)));
  const workInhibitMaxMinutes = patch?.workInhibitMaxMinutes !== undefined
    && Number.isFinite(patch.workInhibitMaxMinutes)
    ? Math.max(
        MIN_WORK_INHIBIT_MINUTES,
        Math.min(MAX_WORK_INHIBIT_MINUTES, Math.floor(patch.workInhibitMaxMinutes)),
      )
    : base.workInhibitMaxMinutes;

  return {
    mode: isKeepAwakePolicyMode(patch?.mode) ? patch.mode : base.mode,
    allowOnBattery: typeof patch?.allowOnBattery === 'boolean' ? patch.allowOnBattery : base.allowOnBattery,
    inhibitWhileWorking: typeof patch?.inhibitWhileWorking === 'boolean' ? patch.inhibitWhileWorking : base.inhibitWhileWorking,
    workInhibitMaxMinutes,
    defaultLeaseTtlMs,
    maxLeaseTtlMs,
    inhibitMode: isPowerInhibitMode(patch?.inhibitMode) ? patch.inhibitMode : base.inhibitMode,
    remoteEnabled: typeof patch?.remoteEnabled === 'boolean' ? patch.remoteEnabled : base.remoteEnabled,
  };
}

export class PowerManager {
  private readonly seam: PowerPlatformSeam;
  private readonly options: PowerManagerOptions;
  private readonly now: () => number;
  private readonly setTimer: typeof setTimeout;
  private readonly clearTimer: typeof clearTimeout;

  private readonly workSignals: WorkSignalTracker;
  private readonly leaseStore: KeepAwakeLeaseStore;
  private readonly sleepEdge: SleepEdgeCoordinator;

  private readonly basePolicy: PowerPolicyConfig;
  private readonly baseConfiguredDefaultLeaseTtlMs: number;
  private configuredDefaultLeaseTtlMs: number;
  private policy: PowerPolicyConfig;
  private powerSource: PowerSourceKind = 'unknown';
  private blockedByBattery = false;
  private batteryNote: string | null = null;

  private workHandle: PowerInhibitHandle | null = null;
  private workHandleMode: 'block' | 'delay' | null = null;
  private workHandleOnAc: boolean | null = null;
  private workHeldSince: number | null = null;
  private workCapTimer: ReturnType<typeof setTimeout> | null = null;
  private workCapDeadlineMs: number | null = null;
  private powerSourcePollTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly powerSourcePollIntervalMs: number;
  private readonly cappedWork = new Set<string>();
  private workLossCount = 0;
  private workLastLossAt = 0;

  private keepAwakeHandle: PowerInhibitHandle | null = null;
  private keepAwakeHandleMode: 'block' | 'delay' | null = null;
  private keepAwakeHandleOnAc: boolean | null = null;
  private keepAwakeHeldSince: number | null = null;
  private keepAwakeLossCount = 0;
  private keepAwakeLastLossAt = 0;
  private ownerKeepAwakeEnabled = false;
  /** The settings that count now and could not be stored. */
  private readonly unsaved = new Set<string>();
  private seamAvailable: boolean | null = null;
  /** Undefined while the mode doesn't go by it, and until the first answer. */
  private isRemoteAccessOn: boolean | undefined;
  private lookingAtRemoteAccess: Promise<void> | undefined;

  private started = false;
  private startPromise: Promise<void> | null = null;
  private stopped = false;
  private stopPromise: Promise<void> | null = null;
  private readonly configUnsubscribes: Array<() => void> = [];
  private unregisterExitHooks: (() => void) | null = null;
  private transition: Promise<void> = Promise.resolve();
  /** Called whenever what `status` says may be different now. */
  onChanged: (() => void) | undefined;

  constructor(options: PowerManagerOptions = {}) {
    this.options = options;

    this.seam = this.options.seam ?? createHostPowerSeam();
    this.now = this.options.now ?? Date.now;
    this.setTimer = this.options.timers?.setTimeout ?? setTimeout;
    this.clearTimer = this.options.timers?.clearTimeout ?? clearTimeout;
    this.powerSourcePollIntervalMs =
      this.options.powerSourcePollIntervalMs !== undefined && Number.isFinite(this.options.powerSourcePollIntervalMs)
        ? Math.max(0, Math.floor(this.options.powerSourcePollIntervalMs))
        : DEFAULT_POWER_SOURCE_POLL_INTERVAL_MS;
    this.baseConfiguredDefaultLeaseTtlMs =
      this.options.policy?.defaultLeaseTtlMs !== undefined
      && Number.isFinite(this.options.policy.defaultLeaseTtlMs)
        ? clampConfiguredDefaultTtl(this.options.policy.defaultLeaseTtlMs)
        : DEFAULT_POWER_POLICY.defaultLeaseTtlMs;
    this.configuredDefaultLeaseTtlMs = this.baseConfiguredDefaultLeaseTtlMs;
    this.basePolicy = mergePolicy(DEFAULT_POWER_POLICY, this.options.policy, this.baseConfiguredDefaultLeaseTtlMs);
    this.policy = this.basePolicy;

    this.workSignals = new WorkSignalTracker(this.now);
    this.leaseStore = new KeepAwakeLeaseStore({
      now: this.now,
      timers: this.options.timers,
      defaultTtlMs: this.policy.defaultLeaseTtlMs,
      maxTtlMs: this.policy.maxLeaseTtlMs,
      onExpired: () => {
        if (!this.stopped) {
          void this.enqueue(() => this.reconcileAll());
        }
      },
    });
    this.sleepEdge = new SleepEdgeCoordinator({
      seam: this.seam,
      enableClockJump: this.options.enableClockJump,
      clockJumpIntervalMs: this.options.clockJumpIntervalMs,
      clockJumpThresholdMs: this.options.clockJumpThresholdMs,
      debounceMs: this.options.sleepEdgeDebounceMs,
      maxListeners: this.options.maxSleepListeners,
      maxHistory: this.options.maxSleepHistory,
      now: this.now,
      hrtimeNs: this.options.hrtimeNs,
      timers: this.options.timers,
      onStatusChange: () => this.emitState(),
    });

    // Retry refused keep-awake inhibitors automatically upon host wake.
    this.sleepEdge.subscribe({
      onWake: async () => {
        if (!this.stopped) {
          await this.enqueue(() => this.reconcileAll());
        }
      },
    });
  }

  /**
   * Start OS power management: reap dead-owner orphans, probe availability and
   * power source, install process-death cleanup hooks, start sleep-edge
   * monitoring, and apply any persisted keep-awake toggle. Strictly lazy until called.
   */
  start(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.startPromise) return this.startPromise;
    if (this.started) return Promise.resolve();
    this.started = true;

    const p = this.startInternal().finally(() => {
      if (this.startPromise === p) {
        this.startPromise = null;
      }
    });
    this.startPromise = p;
    return p;
  }

  private async startInternal(): Promise<void> {
    try {
      await this.seam.reapOrphans?.();
    } catch {
      // Best-effort orphan cleanup
    }
    if (this.stopped) return;

    // Only the status tells it, so nothing waits until the system has answered.
    void this.seam.isAvailable().then((isAvailable) => {
      this.seamAvailable = isAvailable;
      if (!this.stopped) this.emitState();
    }, () => {});

    await this.refreshPowerSource();
    if (this.stopped) return;

    try {
      this.unregisterExitHooks ??= (this.options.registerProcessExitHooks ?? defaultRegisterProcessExitHooks)(
        () => this.releaseAllHoldsNow(),
      );

      this.sleepEdge.start();

      this.hydratePolicyFromConfig(false);

      if (this.readBoolConfig('power.keepAwake', false) && this.holdsKeepAwakeHere()) {
        this.ownerKeepAwakeEnabled = true;
      }
      if (this.stopped) return;

      if (this.options.subscribeConfig && this.configUnsubscribes.length === 0) {
        for (const key of SUBSCRIBED_POWER_CONFIG_KEYS) {
          const unsub = this.options.subscribeConfig(key, (newValue) => {
            void this.applyConfigChange(key, newValue).catch(() => undefined);
          });
          if (this.stopped) {
            if (typeof unsub === 'function') {
              try { unsub(); } catch { /* ignore */ }
            }
            return;
          }
          if (typeof unsub === 'function') {
            this.configUnsubscribes.push(unsub);
          }
        }
      }

      void this.lookAtRemoteAccess();
      await this.enqueue(() => this.reconcileAll());
    } catch (err) {
      for (const unsub of this.configUnsubscribes.splice(0)) {
        try { unsub(); } catch { /* ignore */ }
      }
      try { await this.sleepEdge.stop(); } catch { /* ignore */ }
      const unregisterExit = this.unregisterExitHooks;
      this.unregisterExitHooks = null;
      try { unregisterExit?.(); } catch { /* ignore */ }
      try { this.clearWorkCapTimer(); } catch { /* ignore */ }
      try { this.clearPowerSourcePollTimer(); } catch { /* ignore */ }
      this.ownerKeepAwakeEnabled = false;
      this.unsaved.clear();
      this.blockedByBattery = false;
      this.batteryNote = null;
      await this.enqueue(async () => {
        try { this.clearWorkCapTimer(); } catch { /* ignore */ }
        try { this.clearPowerSourcePollTimer(); } catch { /* ignore */ }
        const w = this.workHandle;
        const k = this.keepAwakeHandle;
        this.workHandle = null;
        this.workHandleMode = null;
        this.workHandleOnAc = null;
        this.workHeldSince = null;
        this.workLossCount = 0;
        this.workLastLossAt = 0;
        this.keepAwakeHandle = null;
        this.keepAwakeHandleMode = null;
        this.keepAwakeHandleOnAc = null;
        this.keepAwakeHeldSince = null;
        this.keepAwakeLossCount = 0;
        this.keepAwakeLastLossAt = 0;
        await Promise.all([
          this.safeReleaseHandle(w),
          this.safeReleaseHandle(k),
        ]);
      });
      this.started = false;
      this.startPromise = null;
      throw err;
    }
  }

  /** Cleanly stop sleep-edge watchers, clear all timers, and release all OS inhibitors. */
  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    if (this.stopped) return Promise.resolve();
    this.stopped = true;
    this.started = false;
    this.ownerKeepAwakeEnabled = false;
    this.unsaved.clear();
    this.blockedByBattery = false;
    this.batteryNote = null;

    const configUnsubs = this.configUnsubscribes.splice(0);
    const unregisterExit = this.unregisterExitHooks;
    this.unregisterExitHooks = null;

    this.stopPromise = (async () => {
      try {
        for (const unsub of configUnsubs) {
          try {
            unsub();
          } catch {
            // Best-effort config unsubscribe cleanup
          }
        }
        try {
          await this.sleepEdge.stop();
        } catch {
          // Best-effort sleep-edge teardown
        }
        try {
          this.leaseStore.dispose();
        } catch {
          // Best-effort keep-awake lease store teardown
        }
        try {
          this.workSignals.clear();
        } catch {
          // Best-effort work signal cleanup
        }
        try {
          this.cappedWork.clear();
        } catch {
          // Best-effort capped-work set cleanup
        }
        try {
          this.clearWorkCapTimer();
        } catch {
          // Best-effort work cap timer cleanup
        }
        try {
          this.clearPowerSourcePollTimer();
        } catch {
          // Best-effort power source poll timer cleanup
        }

        await this.enqueue(async () => {
          try {
            this.clearWorkCapTimer();
          } catch {
            // Best-effort re-clear in case an in-flight transition re-armed the cap timer
          }
          try {
            this.clearPowerSourcePollTimer();
          } catch {
            // Best-effort re-clear in case an in-flight transition re-armed the poll timer
          }
          const w = this.workHandle;
          const k = this.keepAwakeHandle;
          this.workHandle = null;
          this.workHandleMode = null;
          this.workHandleOnAc = null;
          this.workHeldSince = null;
          this.workLossCount = 0;
          this.workLastLossAt = 0;
          this.keepAwakeHandle = null;
          this.keepAwakeHandleMode = null;
          this.keepAwakeHandleOnAc = null;
          this.keepAwakeHeldSince = null;
          this.keepAwakeLossCount = 0;
          this.keepAwakeLastLossAt = 0;
          await Promise.all([
            this.safeReleaseHandle(w),
            this.safeReleaseHandle(k),
          ]);
        });
      } finally {
        if (unregisterExit) {
          try {
            unregisterExit();
          } catch {
            // Best-effort process exit hook cleanup
          }
        }
      }
    })();

    return this.stopPromise;
  }

  /** Stop the power manager and release all OS inhibitors and timers. */
  async dispose(): Promise<void> {
    await this.stop();
  }

  /** Synchronous emergency hold release for process `'exit'` handlers. */
  releaseAllHoldsNow(): void {
    const w = this.workHandle;
    const k = this.keepAwakeHandle;
    this.workHandle = null;
    this.workHandleMode = null;
    this.workHandleOnAc = null;
    this.workHeldSince = null;
    this.keepAwakeHandle = null;
    this.keepAwakeHandleMode = null;
    this.keepAwakeHandleOnAc = null;
    this.keepAwakeHeldSince = null;

    try {
      this.clearWorkCapTimer();
    } catch {
      // Isolate timer clear failures so handles still release
    }
    try {
      if (w?.releaseNow) w.releaseNow();
      else void this.safeReleaseHandle(w);
    } catch {
      // Isolate work handle release failures so keep-awake handle still releases
    }
    try {
      if (k?.releaseNow) k.releaseNow();
      else void this.safeReleaseHandle(k);
    } catch {
      // Isolate keep-awake handle release failures
    }
  }

  /** Register sleep-edge lifecycle hooks (`onBeforeSleep` / `onWake`). */
  onSleepEdge(hooks: PowerSleepEdgeHooks): () => void {
    return this.sleepEdge.subscribe(hooks);
  }

  /** Read bounded sleep/wake history timestamps for reconnect diagnostics. */
  getSleepHistory(limit?: number): readonly PowerSleepEdgeEvent[] {
    return this.sleepEdge.getHistory(limit);
  }

  /** Run one immediate monotonic vs wall-clock jump check (useful in tests). */
  checkClockJumpNow(): PowerSleepEdgeEvent | null {
    return this.sleepEdge.checkClockJumpNow();
  }

  /** Wait for all queued inhibitor transitions and sleep-edge dispatches to settle. */
  async flush(): Promise<void> {
    await this.transition;
    await this.sleepEdge.flush();
  }

  /** Inspect current policy configuration. */
  getPolicy(): PowerPolicyConfig {
    return { ...this.policy };
  }

  /** Update power policy configuration, persist all modified keys, and immediately reconcile OS inhibitors. */
  async setPolicy(patch: PowerPolicyPatch): Promise<PowerInhibitStatus> {
    if (this.stopped) return this.status();
    if (patch.defaultLeaseTtlMs !== undefined && Number.isFinite(patch.defaultLeaseTtlMs)) {
      this.configuredDefaultLeaseTtlMs = clampConfiguredDefaultTtl(patch.defaultLeaseTtlMs);
    }
    this.policy = mergePolicy(this.policy, patch, this.configuredDefaultLeaseTtlMs);
    this.leaseStore.setBounds(this.policy.defaultLeaseTtlMs, this.policy.maxLeaseTtlMs);
    const persistEntries: Array<readonly [string, unknown]> = [];
    if (patch.mode !== undefined) persistEntries.push(['power.mode', this.policy.mode]);
    if (patch.allowOnBattery !== undefined) persistEntries.push(['power.allowOnBattery', this.policy.allowOnBattery]);
    if (patch.inhibitWhileWorking !== undefined) persistEntries.push(['power.inhibitWhileWorking', this.policy.inhibitWhileWorking]);
    if (patch.workInhibitMaxMinutes !== undefined) persistEntries.push(['power.workInhibitMaxMinutes', this.policy.workInhibitMaxMinutes]);
    if (patch.defaultLeaseTtlMs !== undefined) persistEntries.push(['power.defaultLeaseTtlMs', this.configuredDefaultLeaseTtlMs]);
    if (patch.maxLeaseTtlMs !== undefined) persistEntries.push(['power.maxLeaseTtlMs', this.policy.maxLeaseTtlMs]);
    if (patch.inhibitMode !== undefined) persistEntries.push(['power.inhibitMode', this.policy.inhibitMode]);
    if (patch.remoteEnabled !== undefined) persistEntries.push(['power.remoteEnabled', this.policy.remoteEnabled]);
    for (const [key, value] of persistEntries) this.store(key, value);
    void this.lookAtRemoteAccess();
    await this.enqueue(() => this.reconcileAll());
    return this.status();
  }

  /** What can't be stored counts all the same, and the status says so. */
  private store(key: string, value: unknown): void {
    try {
      this.options.writeConfig?.(key, value);
      this.unsaved.delete(key);
    } catch {
      this.unsaved.add(key);
    }
  }

  /** Tailscale tells nobody when it opens or closes an address, so this is asked again with every look at the power source. */
  private lookAtRemoteAccess(): Promise<void> {
    return (this.lookingAtRemoteAccess ??= (async () => {
      const before = this.isRemoteAccessOn;
      const isOn = this.goesByRemoteAccess() ? await this.options.isRemoteAccessOn?.().catch(() => before) : undefined;
      if (this.stopped || isOn === before) return;
      this.isRemoteAccessOn = isOn;
      void this.enqueue(() => this.reconcileAll());
    })().finally(() => { this.lookingAtRemoteAccess = undefined; }));
  }

  private goesByRemoteAccess(): boolean {
    return this.policy.mode === 'always-while-remote-enabled';
  }

  /** Apply one live `power.*` config update (e.g., pushed from daemon `settings.set` or `subscribeConfig`). */
  async applyConfigChange(key: string, value: unknown): Promise<PowerInhibitStatus> {
    if (this.stopped) return this.status();
    if (this.unsaved.delete(key)) this.emitState();
    if (key === 'power.keepAwake') {
      const enabled = value === true && this.holdsKeepAwakeHere();
      if (enabled === this.ownerKeepAwakeEnabled) return this.status();
      return this.setKeepAwake(enabled, { persist: false });
    }

    let patch: PowerPolicyPatch | null = null;
    let nextConfiguredDefault: number | undefined;
    switch (key) {
      case 'power.mode':
        if (value === undefined) patch = { mode: this.basePolicy.mode };
        else if (isKeepAwakePolicyMode(value)) patch = { mode: value };
        break;
      case 'power.allowOnBattery':
        if (value === undefined) patch = { allowOnBattery: this.basePolicy.allowOnBattery };
        else if (typeof value === 'boolean') patch = { allowOnBattery: value };
        break;
      case 'power.inhibitWhileWorking':
        if (value === undefined) patch = { inhibitWhileWorking: this.basePolicy.inhibitWhileWorking };
        else if (typeof value === 'boolean') patch = { inhibitWhileWorking: value };
        break;
      case 'power.workInhibitMaxMinutes':
        if (value === undefined) patch = { workInhibitMaxMinutes: this.basePolicy.workInhibitMaxMinutes };
        else if (typeof value === 'number' && Number.isFinite(value) && value > 0) patch = { workInhibitMaxMinutes: value };
        break;
      case 'power.defaultLeaseTtlMs':
        if (value === undefined) {
          nextConfiguredDefault = this.baseConfiguredDefaultLeaseTtlMs;
          patch = { defaultLeaseTtlMs: nextConfiguredDefault };
        } else if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
          nextConfiguredDefault = clampConfiguredDefaultTtl(value);
          patch = { defaultLeaseTtlMs: value };
        }
        break;
      case 'power.maxLeaseTtlMs':
        if (value === undefined) patch = { maxLeaseTtlMs: this.basePolicy.maxLeaseTtlMs };
        else if (typeof value === 'number' && Number.isFinite(value) && value > 0) patch = { maxLeaseTtlMs: value };
        break;
      case 'power.inhibitMode':
        if (value === undefined) patch = { inhibitMode: this.basePolicy.inhibitMode };
        else if (isPowerInhibitMode(value)) patch = { inhibitMode: value };
        break;
      case 'power.remoteEnabled':
        if (value === undefined) patch = { remoteEnabled: this.basePolicy.remoteEnabled };
        else if (typeof value === 'boolean') patch = { remoteEnabled: value };
        break;
      default:
        return this.status();
    }

    if (!patch) return this.status();
    if (nextConfiguredDefault !== undefined) {
      this.configuredDefaultLeaseTtlMs = nextConfiguredDefault;
    }
    const merged = mergePolicy(this.policy, patch, this.configuredDefaultLeaseTtlMs);
    if (policiesEqual(merged, this.policy)) return this.status();
    this.policy = merged;
    this.leaseStore.setBounds(this.policy.defaultLeaseTtlMs, this.policy.maxLeaseTtlMs);
    void this.lookAtRemoteAccess();
    await this.enqueue(() => this.reconcileAll());
    return this.status();
  }

  /** Re-read all `power.*` keys from `readConfig` (resetting cleared keys to defaults) and reconcile live OS inhibitors. */
  async reloadConfig(): Promise<PowerInhibitStatus> {
    if (this.stopped) return this.status();
    if (this.options.readConfig) {
      const read = this.options.readConfig;
      const patch = this.readPolicyPatchFromConfig(read);
      const rawKeepAwake = read('power.keepAwake');
      const nextKeepAwake = rawKeepAwake === true && this.holdsKeepAwakeHere();
      this.applyHydratedPolicy(patch, true);
      this.ownerKeepAwakeEnabled = nextKeepAwake;
      this.unsaved.clear();
      void this.lookAtRemoteAccess();
    }
    await this.enqueue(() => this.reconcileAll());
    return this.status();
  }

  /** Update a reference-counted work signal and reconcile OS inhibitors. */
  async setWorkSignal(input: WorkSignalMutationInput): Promise<PowerInhibitStatus> {
    if (this.stopped) return this.status();
    const action = input.action ?? (input.count !== undefined ? 'set' : 'increment');
    if (action === 'set') {
      this.workSignals.setCount(input.signal, input.count ?? 0, input.reason);
    } else if (action === 'increment') {
      this.workSignals.increment(input.signal, input.id, input.reason);
    } else {
      this.workSignals.decrement(input.signal, input.id);
    }
    await this.enqueue(() => this.reconcileAll());
    return this.status();
  }

  /** Hold a named work inhibitor (idempotent per id). */
  holdWork(id: string, reason: string): void {
    if (this.stopped) return;
    const key = id.trim();
    if (!key) return;
    if (this.workSignals.holdNamed(key, reason)) {
      void this.enqueue(() => this.reconcileAll());
    }
  }

  /** Release a named work hold; OS inhibitor drops when last work signal drains. */
  releaseWork(id: string): void {
    const key = id.trim();
    if (!key) return;
    this.cappedWork.delete(key);
    if (!this.workSignals.releaseNamed(key) || this.stopped) return;
    void this.enqueue(() => this.reconcileAll());
  }

  /** Acquire or renew a bounded-TTL keep-awake lease and reconcile OS inhibitors. */
  async acquireKeepAwake(
    input: AcquireLeaseInput = {},
  ): Promise<{ readonly lease: KeepAwakeLease; readonly status: PowerInhibitStatus }> {
    if (this.stopped) {
      throw new Error('PowerManager has stopped');
    }
    const lease = this.leaseStore.acquire(input);
    await this.enqueue(() => this.reconcileAll());
    return { lease, status: this.status() };
  }

  /** Release one keep-awake lease by ID, or all leases when omitted / `all: true`. */
  async releaseKeepAwake(
    options: { readonly leaseId?: string | undefined; readonly all?: boolean | undefined } = {},
  ): Promise<{ readonly released: number; readonly status: PowerInhibitStatus }> {
    if (options.all === false && !options.leaseId?.trim()) {
      return { released: 0, status: this.status() };
    }
    const targetId = options.all ? undefined : options.leaseId;
    const released = this.leaseStore.release(targetId);
    if (!this.stopped) {
      await this.enqueue(() => this.reconcileAll());
    }
    return { released, status: this.status() };
  }

  /** List all active non-expired keep-awake leases. */
  listKeepAwakeLeases(): readonly KeepAwakeLease[] {
    return this.leaseStore.list();
  }

  /** Toggle the owner daemon-held keep-awake switch. */
  async setKeepAwake(
    enabled: boolean,
    options: { readonly persist?: boolean | undefined } = {},
  ): Promise<PowerInhibitStatus> {
    if (this.stopped) {
      const current = this.status();
      return {
        ...current,
        keepAwake: {
          ...current.keepAwake,
          note: KEEP_AWAKE_REQUEST_NOT_APPLIED,
        },
      };
    }

    this.ownerKeepAwakeEnabled = enabled && this.holdsKeepAwakeHere();
    if (options.persist !== false) this.store('power.keepAwake', enabled);

    await this.enqueue(() => this.reconcileAll());
    return this.status();
  }

  /** Current unified sleep-ownership status snapshot. */
  status(): PowerInhibitStatus {
    const leases = this.leaseStore.list();
    const workSnap = this.workSignals.snapshot();
    const allWorkReasons = this.workSignals.activeReasons(this.cappedWork);
    const capMinutes = this.effectiveCapMinutes();
    const sleepEdgeStatus = this.sleepEdge.getStatus();

    const demand = this.stopped
      ? {
          shouldHoldWork: false,
          shouldHoldKeepAwake: false,
          shouldHoldAny: false,
          blockedByBattery: false,
          batteryNote: null,
          keepAwakeReasons: [] as readonly string[],
          workReasons: [] as readonly string[],
        }
      : evaluateKeepAwakeDemand({
          policy: this.policy,
          powerSource: this.powerSource,
          hasActiveWork: this.workSignals.hasActiveWork(this.cappedWork),
          workReasons: allWorkReasons,
          leases,
          ownerKeepAwakeEnabled: this.ownerKeepAwakeEnabled,
          isRemoteAccessOn: this.isRemoteAccessOn,
        });

    const keepAwakeActiveDemand = !this.stopped && demand.keepAwakeReasons.length > 0;

    const workHeld = this.workHandle !== null;
    const keepAwakeHeld = this.keepAwakeHandle !== null;
    const active = workHeld || keepAwakeHeld;

    const backend: PowerInhibitBackend =
      this.keepAwakeHandle?.backend ?? this.workHandle?.backend ?? 'none';

    const acquiredAt = this.keepAwakeHeldSince ?? this.workHeldSince ?? undefined;

    const reason = this.stopped
      ? undefined
      : this.blockedByBattery && this.batteryNote
        ? this.batteryNote
        : (keepAwakeActiveDemand && leases.length > 0 ? leases[leases.length - 1]?.reason : undefined)
          ?? demand.workReasons[0]
          ?? (keepAwakeActiveDemand ? demand.keepAwakeReasons[demand.keepAwakeReasons.length - 1] : undefined);

    const keepAwakeGranted: readonly PowerInhibitClass[] = this.keepAwakeHandle?.grantedClasses ?? [];
    const keepAwakeDenied: readonly PowerInhibitClass[] = this.keepAwakeHandle?.deniedClasses ?? [];

    const keepAwakeView = {
      enabled: keepAwakeActiveDemand,
      held: keepAwakeHeld,
      grantedClasses: keepAwakeGranted,
      deniedClasses: keepAwakeDenied,
    };

    const noteParts: string[] = [];
    if (this.blockedByBattery && this.batteryNote) {
      noteParts.push(this.batteryNote);
    } else if (this.policy.mode === 'off') {
      if (this.ownerKeepAwakeEnabled || leases.length > 0) noteParts.push(KEEP_AWAKE_NEVER_CHOSEN);
    } else if (keepAwakeActiveDemand && !keepAwakeHeld) {
      noteParts.push(
        this.seamAvailable === false
          ? keepAwakeUnsupportedNote(this.seam.platform)
          : KEEP_AWAKE_NOT_HELD,
      );
    } else if (keepAwakeHeld && keepAwakeDenied.includes('handle-lid-switch')) {
      noteParts.push(LID_SWITCH_HONEST_SPLIT);
    }
    if (this.unsaved.size > 0) noteParts.push(KEEP_AWAKE_NOT_SAVED);

    const workCapAnchor = this.workHeldSince !== null
      ? (this.workSignals.earliestUncappedStartedAt(this.cappedWork) ?? this.workHeldSince)
      : null;

    return {
      active,
      ...(this.goesByRemoteAccess() ? { isRemoteAccessOn: this.policy.remoteEnabled || this.isRemoteAccessOn } : {}),
      ...(this.unsaved.size > 0 ? { isUnsaved: true } : {}),
      ...(reason !== undefined ? { reason } : {}),
      backend,
      ...(acquiredAt !== undefined ? { acquiredAt } : {}),
      platform: this.seam.platform,
      powerSource: this.powerSource,
      blockedByBattery: this.blockedByBattery,
      policy: { ...this.policy },
      workSignals: workSnap,
      leases,
      work: {
        held: workHeld,
        grantedClasses: this.workHandle?.grantedClasses ?? [],
        deniedClasses: this.workHandle?.deniedClasses ?? [],
        reasons: allWorkReasons,
        heldSince: this.workHeldSince,
        capMinutes,
        capExpiresAt: workCapAnchor !== null ? workCapAnchor + capMinutes * 60_000 : null,
        capExpired: this.cappedWork.size > 0 || this.workSignals.hasCappedCategorySignals(),
      },
      keepAwake: {
        ...keepAwakeView,
        state: keepAwakeCondition({
          ...keepAwakeView,
          paused: this.blockedByBattery,
        }),
        note: noteParts.length > 0 ? noteParts.join(' ') : null,
      },
      sleepEdge: sleepEdgeStatus,
    };
  }

  private readBoolConfig(key: string, fallback: boolean): boolean {
    const val = this.options.readConfig?.(key);
    return typeof val === 'boolean' ? val : fallback;
  }

  private readPolicyPatchFromConfig(read: (key: string) => unknown): PowerPolicyPatch {
    const patch: {
      mode?: KeepAwakePolicyMode;
      allowOnBattery?: boolean;
      inhibitWhileWorking?: boolean;
      workInhibitMaxMinutes?: number;
      defaultLeaseTtlMs?: number;
      maxLeaseTtlMs?: number;
      inhibitMode?: PowerInhibitMode;
      remoteEnabled?: boolean;
    } = {};

    const rawMode = read('power.mode');
    if (isKeepAwakePolicyMode(rawMode)) {
      patch.mode = rawMode;
    }
    const rawAllowOnBattery = read('power.allowOnBattery');
    if (typeof rawAllowOnBattery === 'boolean') {
      patch.allowOnBattery = rawAllowOnBattery;
    }
    const rawInhibit = read('power.inhibitWhileWorking');
    if (typeof rawInhibit === 'boolean') {
      patch.inhibitWhileWorking = rawInhibit;
    }
    const rawCap = read('power.workInhibitMaxMinutes');
    if (typeof rawCap === 'number' && Number.isFinite(rawCap) && rawCap > 0) {
      patch.workInhibitMaxMinutes = rawCap;
    }
    const rawDefaultTtl = read('power.defaultLeaseTtlMs');
    if (typeof rawDefaultTtl === 'number' && Number.isFinite(rawDefaultTtl) && rawDefaultTtl > 0) {
      patch.defaultLeaseTtlMs = rawDefaultTtl;
    }
    const rawMaxTtl = read('power.maxLeaseTtlMs');
    if (typeof rawMaxTtl === 'number' && Number.isFinite(rawMaxTtl) && rawMaxTtl > 0) {
      patch.maxLeaseTtlMs = rawMaxTtl;
    }
    const rawInhibitMode = read('power.inhibitMode');
    if (isPowerInhibitMode(rawInhibitMode)) {
      patch.inhibitMode = rawInhibitMode;
    }
    const rawRemoteEnabled = read('power.remoteEnabled');
    if (typeof rawRemoteEnabled === 'boolean') {
      patch.remoteEnabled = rawRemoteEnabled;
    }
    return patch;
  }

  private applyHydratedPolicy(patch: PowerPolicyPatch, resetClearedToDefault: boolean): void {
    if (patch.defaultLeaseTtlMs !== undefined && Number.isFinite(patch.defaultLeaseTtlMs)) {
      this.configuredDefaultLeaseTtlMs = clampConfiguredDefaultTtl(patch.defaultLeaseTtlMs);
    } else if (resetClearedToDefault) {
      this.configuredDefaultLeaseTtlMs = this.baseConfiguredDefaultLeaseTtlMs;
    }
    const base = resetClearedToDefault ? this.basePolicy : this.policy;
    this.policy = mergePolicy(base, patch, this.configuredDefaultLeaseTtlMs);
    this.leaseStore.setBounds(this.policy.defaultLeaseTtlMs, this.policy.maxLeaseTtlMs);
  }

  private hydratePolicyFromConfig(resetClearedToDefault = false): void {
    if (!this.options.readConfig) return;
    const patch = this.readPolicyPatchFromConfig(this.options.readConfig);
    this.applyHydratedPolicy(patch, resetClearedToDefault);
  }

  private safeReleaseHandle(handle: PowerInhibitHandle | null | undefined): Promise<void> {
    return Promise.resolve()
      .then(() => handle?.release())
      .catch(() => undefined);
  }

  private capExpiredWorkSignals(nowMs = this.now()): number {
    const effectiveCapMs = this.effectiveCapMinutes() * 60_000;
    let newlyCapped = 0;
    for (const [id, entry] of this.workSignals.namedEntries()) {
      if (!this.cappedWork.has(id) && nowMs - entry.startedAt >= effectiveCapMs) {
        this.cappedWork.add(id);
        newlyCapped += 1;
      }
    }
    newlyCapped += this.workSignals.capExpiredCategories(nowMs, effectiveCapMs);
    return newlyCapped;
  }

  private effectiveCapMinutes(): number {
    return this.policy.workInhibitMaxMinutes;
  }

  private clearWorkCapTimer(): void {
    if (this.workCapTimer !== null) {
      this.clearTimer(this.workCapTimer);
      this.workCapTimer = null;
    }
    this.workCapDeadlineMs = null;
  }

  private clearPowerSourcePollTimer(): void {
    if (this.powerSourcePollTimer !== null) {
      this.clearTimer(this.powerSourcePollTimer);
      this.powerSourcePollTimer = null;
    }
  }

  private shouldPollPowerSource(): boolean {
    if (this.stopped || !this.started) return false;
    if (this.policy.mode === 'off') return false;
    if (this.powerSourcePollIntervalMs <= 0) return false;
    if (this.goesByRemoteAccess()) return true;
    if (!this.seam.readPowerSource) return false;
    const hasWorkDemand =
      this.policy.inhibitWhileWorking
      && this.policy.mode === 'while-active'
      && this.workSignals.hasActiveWork(this.cappedWork);
    return (
      this.workHandle !== null
      || this.keepAwakeHandle !== null
      || this.blockedByBattery
      || this.ownerKeepAwakeEnabled
      || this.leaseStore.list().length > 0
      || hasWorkDemand
    );
  }

  private syncPowerSourcePollTimer(): void {
    if (!this.shouldPollPowerSource()) {
      this.clearPowerSourcePollTimer();
      return;
    }
    if (this.powerSourcePollTimer !== null) return;
    const delayMs = Math.min(MAX_TIMER_DELAY_MS, Math.max(1, this.powerSourcePollIntervalMs));
    this.powerSourcePollTimer = this.setTimer(() => {
      this.powerSourcePollTimer = null;
      void this.lookAtRemoteAccess();
      void this.enqueue(async () => {
        if (!this.shouldPollPowerSource()) return;
        const prev = this.powerSource;
        const next = await this.refreshPowerSource();
        if (this.stopped) return;
        if (next !== prev) {
          await this.reconcileAll();
        } else {
          this.syncPowerSourcePollTimer();
        }
      });
    }, delayMs);
    unrefTimer(this.powerSourcePollTimer);
  }

  private computeWorkCapDeadlineMs(): number | null {
    if (!this.workHandle) return null;
    const anchor = this.workSignals.earliestUncappedStartedAt(this.cappedWork) ?? this.workHeldSince;
    if (anchor === null) return null;
    return anchor + this.effectiveCapMinutes() * 60_000;
  }

  private holdsKeepAwakeHere(): boolean {
    return this.options.holdsKeepAwake?.() ?? true;
  }

  private async refreshPowerSource(): Promise<PowerSourceKind> {
    if (!this.seam.readPowerSource) return this.powerSource;
    try {
      this.powerSource = await this.seam.readPowerSource();
    } catch {
      // Keep last known power source
    }
    return this.powerSource;
  }

  private enqueue(step: () => Promise<void>): Promise<void> {
    const next = this.transition.then(step, step).catch(() => undefined);
    this.transition = next;
    return next;
  }

  private async reconcileAll(): Promise<void> {
    if (this.stopped) return;

    await this.refreshPowerSource();
    if (this.stopped) return;

    const leases = this.leaseStore.list();
    const effectivePolicy: PowerPolicyConfig = this.policy;
    const onAc = this.powerSource === 'ac';

    this.capExpiredWorkSignals();

    const liveWorkReasons = this.workSignals.activeReasons(this.cappedWork);
    const hasLiveWork = this.workSignals.hasActiveWork(this.cappedWork);

    const demand = evaluateKeepAwakeDemand({
      policy: effectivePolicy,
      powerSource: this.powerSource,
      hasActiveWork: hasLiveWork,
      workReasons: liveWorkReasons,
      leases,
      ownerKeepAwakeEnabled: this.ownerKeepAwakeEnabled,
      isRemoteAccessOn: this.isRemoteAccessOn,
    });

    this.blockedByBattery = demand.blockedByBattery;
    this.batteryNote = demand.batteryNote;

    // 1. Reconcile automatic work inhibitor
    const workNeedsRefresh =
      this.workHandle !== null
      && demand.shouldHoldWork
      && (
        this.workHandleMode !== effectivePolicy.inhibitMode
        || (
          (this.seam.platform === 'darwin-caffeinate' || this.workHandle.backend === 'caffeinate')
          && this.workHandleOnAc !== onAc
        )
      );
    if (workNeedsRefresh && this.workHandle) {
      const prev = this.workHandle;
      this.workHandle = null;
      this.workHandleMode = null;
      this.workHandleOnAc = null;
      this.workHeldSince = null;
      this.clearWorkCapTimer();
      await this.safeReleaseHandle(prev);
      if (this.stopped) return;
    }

    if (demand.shouldHoldWork && !this.workHandle) {
      let handle: PowerInhibitHandle | null = null;
      try {
        handle = await this.seam.inhibit({
          classes: WORK_CLASSES,
          who: 'GoodVibes work',
          why: demand.workReasons.join('; ') || 'work running',
          mode: effectivePolicy.inhibitMode,
        });
      } catch {
        handle = null;
      }
      if (handle && this.stopped) {
        await this.safeReleaseHandle(handle);
        return;
      }
      this.workHandle = handle;
      if (handle) {
        this.workHandleMode = effectivePolicy.inhibitMode;
        this.workHandleOnAc = onAc;
        this.workHeldSince = this.now();
        this.armWorkCap();
        this.watchHandleLoss(handle, 'work');
      }
    } else if (demand.shouldHoldWork && this.workHandle) {
      const expectedDeadline = this.computeWorkCapDeadlineMs();
      if (expectedDeadline !== null && (this.workCapTimer === null || this.workCapDeadlineMs !== expectedDeadline)) {
        this.armWorkCap();
      }
    } else if (!demand.shouldHoldWork) {
      this.workLossCount = 0;
      this.workLastLossAt = 0;
      if (this.workHandle) {
        const prev = this.workHandle;
        this.workHandle = null;
        this.workHandleMode = null;
        this.workHandleOnAc = null;
        this.workHeldSince = null;
        this.clearWorkCapTimer();
        await this.safeReleaseHandle(prev);
      }
    }

    if (this.stopped) return;

    // 2. Reconcile keep-awake / remote / lease inhibitor
    const keepAwakeNeedsRefresh =
      this.keepAwakeHandle !== null
      && demand.shouldHoldKeepAwake
      && (
        this.keepAwakeHandleMode !== effectivePolicy.inhibitMode
        || (
          (this.seam.platform === 'darwin-caffeinate' || this.keepAwakeHandle.backend === 'caffeinate')
          && this.keepAwakeHandleOnAc !== onAc
        )
      );
    if (keepAwakeNeedsRefresh && this.keepAwakeHandle) {
      const prev = this.keepAwakeHandle;
      this.keepAwakeHandle = null;
      this.keepAwakeHandleMode = null;
      this.keepAwakeHandleOnAc = null;
      this.keepAwakeHeldSince = null;
      await this.safeReleaseHandle(prev);
      if (this.stopped) return;
    }

    if (demand.shouldHoldKeepAwake && !this.keepAwakeHandle) {
      let handle: PowerInhibitHandle | null = null;
      try {
        handle = await this.seam.inhibit({
          classes: KEEP_AWAKE_CLASSES,
          who: 'GoodVibes keep-awake',
          why: demand.keepAwakeReasons.join('; ') || 'keep-awake active',
          mode: effectivePolicy.inhibitMode,
        });
      } catch {
        handle = null;
      }
      if (handle && this.stopped) {
        await this.safeReleaseHandle(handle);
        return;
      }
      this.keepAwakeHandle = handle;
      if (handle) {
        this.keepAwakeHandleMode = effectivePolicy.inhibitMode;
        this.keepAwakeHandleOnAc = onAc;
        this.keepAwakeHeldSince = this.now();
        this.watchHandleLoss(handle, 'keep-awake');
      }
    } else if (!demand.shouldHoldKeepAwake) {
      this.keepAwakeLossCount = 0;
      this.keepAwakeLastLossAt = 0;
      if (this.keepAwakeHandle) {
        const prev = this.keepAwakeHandle;
        this.keepAwakeHandle = null;
        this.keepAwakeHandleMode = null;
        this.keepAwakeHandleOnAc = null;
        this.keepAwakeHeldSince = null;
        await this.safeReleaseHandle(prev);
      }
    }

    this.syncPowerSourcePollTimer();
    this.emitState();
  }

  private watchHandleLoss(handle: PowerInhibitHandle, kind: 'work' | 'keep-awake'): void {
    handle.onLost?.(() => {
      void this.enqueue(async () => {
        const nowMs = this.now();
        if (kind === 'work' && this.workHandle === handle) {
          const heldDurationMs = this.workHeldSince !== null ? nowMs - this.workHeldSince : 0;
          this.workHandle = null;
          this.workHandleMode = null;
          this.workHandleOnAc = null;
          this.workHeldSince = null;
          this.clearWorkCapTimer();
          await this.safeReleaseHandle(handle);
          if (this.stopped) return;
          if (
            this.workLastLossAt === 0
            || heldDurationMs >= RAPID_HANDLE_LOSS_WINDOW_MS
            || nowMs - this.workLastLossAt >= RAPID_HANDLE_LOSS_WINDOW_MS
          ) {
            this.workLossCount = 1;
          } else {
            this.workLossCount += 1;
          }
          this.workLastLossAt = nowMs;
          if (this.workLossCount <= MAX_RAPID_HANDLE_LOSSES) {
            await this.reconcileAll();
          } else {
            this.emitState();
          }
        } else if (kind === 'keep-awake' && this.keepAwakeHandle === handle) {
          const heldDurationMs = this.keepAwakeHeldSince !== null ? nowMs - this.keepAwakeHeldSince : 0;
          this.keepAwakeHandle = null;
          this.keepAwakeHandleMode = null;
          this.keepAwakeHandleOnAc = null;
          this.keepAwakeHeldSince = null;
          await this.safeReleaseHandle(handle);
          if (this.stopped) return;
          if (
            this.keepAwakeLastLossAt === 0
            || heldDurationMs >= RAPID_HANDLE_LOSS_WINDOW_MS
            || nowMs - this.keepAwakeLastLossAt >= RAPID_HANDLE_LOSS_WINDOW_MS
          ) {
            this.keepAwakeLossCount = 1;
          } else {
            this.keepAwakeLossCount += 1;
          }
          this.keepAwakeLastLossAt = nowMs;
          if (this.keepAwakeLossCount <= MAX_RAPID_HANDLE_LOSSES) {
            await this.reconcileAll();
          } else {
            this.emitState();
          }
        }
      });
    });
  }

  private armWorkCap(): void {
    this.clearWorkCapTimer();
    const cappedHandle = this.workHandle;
    if (!cappedHandle) return;
    const capMs = this.effectiveCapMinutes() * 60_000;
    const nowMs = this.now();
    const anchor = this.workSignals.earliestUncappedStartedAt(this.cappedWork) ?? this.workHeldSince ?? nowMs;
    const deadlineMs = anchor + capMs;
    const delayMs = Math.min(MAX_TIMER_DELAY_MS, Math.max(0, deadlineMs - nowMs));
    this.workCapDeadlineMs = deadlineMs;
    this.workCapTimer = this.setTimer(() => {
      this.workCapTimer = null;
      this.workCapDeadlineMs = null;
      void this.enqueue(async () => {
        if (this.workHandle !== cappedHandle || this.stopped) return;
        const firedAt = this.now();
        const newlyCapped = this.capExpiredWorkSignals(firedAt);

        if (newlyCapped === 0) {
          this.armWorkCap();
          this.emitState();
          return;
        }

        if (this.workSignals.hasActiveWork(this.cappedWork)) {
          await this.reconcileAll();
          return;
        }

        const prev = this.workHandle;
        this.workHandle = null;
        this.workHandleMode = null;
        this.workHandleOnAc = null;
        this.workHeldSince = null;
        await this.safeReleaseHandle(prev);
        await this.reconcileAll();
      });
    }, delayMs);
    unrefTimer(this.workCapTimer);
  }

  private emitState(): void {
    this.onChanged?.();
    try {
      this.options.onStateChanged?.(this.status());
    } catch {
      // Isolate observer failures
    }
  }
}
