/**
 * Core platform power, sleep-inhibition, sleep-edge, work-signal, and
 * remote keep-awake policy types for `@goodvibes/mod-power`.
 */

/** OS inhibitor classes the platform can request. */
export type PowerInhibitClass = 'idle' | 'sleep' | 'handle-lid-switch';

/** Logind inhibitor lock mode. */
export type PowerInhibitMode = 'block' | 'delay';

/** Concrete OS inhibitor backend currently holding or backing sleep inhibition. */
export type PowerInhibitBackend = 'systemd-inhibit' | 'caffeinate' | 'none';

/** Host power supply classification. */
export type PowerSourceKind = 'ac' | 'battery' | 'ups' | 'unknown';

/** Remote & automatic keep-awake policy modes. */
export type KeepAwakePolicyMode = 'off' | 'while-active' | 'always-while-remote-enabled' | 'manual';

/** What the keep-awake hold is actually doing on the OS. */
export type KeepAwakeCondition = 'off' | 'held' | 'held-partial' | 'paused' | 'refused';

/** Reference-counted work-signal categories tracked by the power manager. */
export type WorkSignalKind =
  | 'activeTurns'
  | 'activeRemoteSessions'
  | 'activeClusterWork'
  | 'activeSchedules';

/** One sleep/wake lifecycle event recorded by the sleep-edge coordinator. */
export interface PowerSleepEdgeEvent {
  readonly kind: 'before-sleep' | 'wake';
  readonly timestamp: number;
  readonly source: 'dbus' | 'log-stream' | 'clock-jump' | 'manual';
  readonly jumpMs?: number | undefined;
}

/** Sleep-edge lifecycle hooks registered by daemon/cluster/relay subsystems. */
export interface PowerSleepEdgeHooks {
  /** Fired right before host suspend (e.g. logind PrepareForSleep(true)). */
  readonly onBeforeSleep?: ((event: PowerSleepEdgeEvent) => void | Promise<void>) | undefined;
  /** Fired on host resume (D-Bus PrepareForSleep(false), macOS log stream, or clock-jump). */
  readonly onWake?: ((event: PowerSleepEdgeEvent) => void | Promise<void>) | undefined;
}

/** Input passed to a platform seam when requesting an OS inhibitor lock. */
export interface PowerInhibitRequest {
  readonly classes: readonly PowerInhibitClass[];
  readonly who: string;
  readonly why: string;
  readonly mode?: PowerInhibitMode | undefined;
  readonly preventDisplaySleep?: boolean | undefined;
}

/** One held OS inhibitor with honest per-class grant/deny reporting. */
export interface PowerInhibitHandle {
  readonly backend: PowerInhibitBackend;
  readonly grantedClasses: readonly PowerInhibitClass[];
  readonly deniedClasses: readonly PowerInhibitClass[];
  release(): Promise<void>;
  /** Synchronous best-effort teardown for process `'exit'` handlers. */
  releaseNow?(): void;
  /**
   * Fires at most once if the OS hold ends on its own (inhibitor killed,
   * system bus restarted). Never fires after `release()` or `releaseNow()`.
   */
  onLost?(callback: () => void): void;
}

/** Platform-neutral OS power seam (Linux logind, macOS caffeinate, or unavailable). */
export interface PowerPlatformSeam {
  /** Human-readable platform label (`linux-logind`, `darwin-caffeinate`, `unavailable (...)`). */
  readonly platform: string;
  /** True when this host can hold OS sleep inhibitors. */
  isAvailable(): Promise<boolean>;
  /**
   * Acquire an inhibitor covering as many of the requested classes as the OS
   * grants. Partial grants return a handle with an honest `deniedClasses` list;
   * total refusal returns `null`.
   */
  inhibit(input: PowerInhibitRequest): Promise<PowerInhibitHandle | null>;
  /**
   * Subscribe to OS sleep-edge transitions (`true` = preparing for sleep, `false` = wake).
   * `onWatcherOff` fires once if the OS watcher stops permanently.
   * Returns a stop/unsubscribe function (which may return a Promise for graceful teardown).
   */
  onPrepareForSleep?(
    callback: (sleeping: boolean, source?: 'dbus' | 'log-stream') => void,
    onWatcherOff?: (reason: string) => void,
  ): () => void | Promise<void>;
  /**
   * Reap stamped orphan inhibitor/watcher children left behind by a crashed
   * previous owner process. Returns the number of reaped children.
   */
  reapOrphans?(): Promise<number>;
  /** Inspect current host AC/battery power source when supported. */
  readPowerSource?(): Promise<PowerSourceKind>;
}

/** Injectable timer seam for deterministic tests without real clock waits. */
export interface PowerTimerApi {
  readonly setTimeout: typeof setTimeout;
  readonly clearTimeout: typeof clearTimeout;
  readonly setInterval?: typeof setInterval | undefined;
  readonly clearInterval?: typeof clearInterval | undefined;
}

/** Bounded-TTL manual or remote keep-awake lease. */
export interface KeepAwakeLease {
  readonly id: string;
  readonly reason: string;
  readonly source: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly expiresAt: number;
  readonly ttlMs: number;
}

/** Configurable keep-awake and battery policy. */
export interface PowerPolicyConfig {
  readonly mode: KeepAwakePolicyMode;
  readonly allowOnBattery: boolean;
  readonly inhibitWhileWorking: boolean;
  readonly workInhibitMaxMinutes: number;
  readonly defaultLeaseTtlMs: number;
  readonly maxLeaseTtlMs: number;
  readonly inhibitMode: PowerInhibitMode;
  /** Remote access counts as on also where GoodVibes can't see that it is, such as behind a VPN. */
  readonly remoteEnabled: boolean;
}

/** Partial update shape compatible with `exactOptionalPropertyTypes: true`. */
export interface PowerPolicyPatch {
  readonly mode?: KeepAwakePolicyMode | undefined;
  readonly allowOnBattery?: boolean | undefined;
  readonly inhibitWhileWorking?: boolean | undefined;
  readonly workInhibitMaxMinutes?: number | undefined;
  readonly defaultLeaseTtlMs?: number | undefined;
  readonly maxLeaseTtlMs?: number | undefined;
  readonly inhibitMode?: PowerInhibitMode | undefined;
  readonly remoteEnabled?: boolean | undefined;
}

/** Reference-counted work signals snapshot. */
export interface WorkSignalsSnapshot {
  readonly activeTurns: number;
  readonly activeRemoteSessions: number;
  readonly activeClusterWork: number;
  readonly activeSchedules: number;
  readonly namedHolds: ReadonlyArray<{ readonly id: string; readonly reason: string }>;
  readonly totalActive: number;
}

/** View of one held or unheld inhibitor slot. */
export interface PowerInhibitorView {
  readonly held: boolean;
  readonly grantedClasses: readonly PowerInhibitClass[];
  readonly deniedClasses: readonly PowerInhibitClass[];
}

/** Unified sleep-ownership, work-signal, keep-awake lease, and sleep-edge status surface. */
export interface PowerInhibitStatus {
  readonly active: boolean;
  /** Only while the mode goes by it. */
  readonly isRemoteAccessOn?: boolean | undefined;
  /** What was changed last could not be stored, and the note says so. */
  readonly isUnsaved?: true | undefined;
  readonly reason?: string | undefined;
  readonly backend: PowerInhibitBackend;
  readonly acquiredAt?: number | undefined;
  readonly platform: string;
  readonly powerSource: PowerSourceKind;
  readonly blockedByBattery: boolean;
  readonly policy: PowerPolicyConfig;
  readonly workSignals: WorkSignalsSnapshot;
  readonly leases: readonly KeepAwakeLease[];
  readonly work: PowerInhibitorView & {
    readonly reasons: readonly string[];
    readonly heldSince: number | null;
    readonly capMinutes: number;
    readonly capExpiresAt: number | null;
    readonly capExpired: boolean;
  };
  readonly keepAwake: PowerInhibitorView & {
    readonly enabled: boolean;
    readonly state: KeepAwakeCondition;
    readonly note: string | null;
  };
  readonly sleepEdge: {
    readonly watching: boolean;
    readonly osWatcherActive: boolean;
    readonly clockJumpActive: boolean;
    readonly note: string | null;
    readonly lastSleepAt: number | null;
    readonly lastWakeAt: number | null;
  };
}

/** Honest no-op seam for platforms or containers without OS sleep inhibition. */
export function createUnavailablePowerSeam(reason: string): PowerPlatformSeam {
  return {
    platform: `unavailable (${reason})`,
    isAvailable: async () => false,
    inhibit: async () => null,
    readPowerSource: async () => 'unknown',
  };
}
