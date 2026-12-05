import type { ConfigManager } from '../config/manager.js';
import type { DaemonCurrentReader, UpdateFileIo } from '../runtime/self-update.js';
import type { reserveLaunchdHandover } from './launchd-handover.js';
import type { LifecycleMarkerIo, ProcessIdentityProbe } from './lifecycle-marker.js';
import type { DaemonReceiptStore } from './receipts.js';
import type { ServiceCommandRunner, ServiceHandoverOutcome } from './service-handover.js';
import type { PlatformServiceManager } from './service-manager.js';
import type { DaemonWorkAdmission } from './work-admission.js';

/**
 * Identity of the RUNNING artifact for the auto-update loop. The daemon
 * facade must never assume the platform package is the shipped artifact: an
 * embedding host names its own version (what release tags are compared
 * against) and, optionally, the executable the swap replaces. Absent, the
 * embedded default, means the HOST manages updates: the loop stays off,
 * because comparing the platform's package version against a host's release tags
 * is meaningless and the swap would target the wrong binary.
 */
export interface DaemonUpdateArtifact {
  /** The running artifact's own version, compared against release tags. */
  readonly version: string;
  /** This actual installed executable is part of the monorepo suite. */
  readonly suite?: true;
  /** The executable the verified swap replaces. Defaults to process.execPath. */
  readonly execPath?: string | undefined;
  /** Retained healthy installation; required before normal startup or promotion. */
  readonly assertCurrent?: (() => void) | undefined;
  /** Allows only the initial crash-loop decision to inspect a damaged current build. */
  readonly assertStarting?: (() => void) | undefined;
  /** Original healthy program's compiled readers. Its guard retains that
   * cohort while the canonical updater separately owns transaction slots. */
  readonly currentReader?: DaemonCurrentReader;
  /** True on non-binary installs opting into `GOODVIBES_SELF_UPDATE_COMMAND` (no binary rollback or boot service promotion). */
  readonly customUpdateCommandOnly?: true | undefined;
  /** Optional environment checked for `GOODVIBES_SELF_UPDATE_COMMAND` when starting the auto-updater. */
  readonly env?: NodeJS.ProcessEnv | undefined;
}

export interface DaemonLifecycleRuntimeOptions {
  readonly configManager: ConfigManager;
  readonly platformServiceManager: PlatformServiceManager;
  /** The daemon's real activity signal: true only when NO work is in flight. */
  readonly isIdle: () => boolean;
  /** Ids of the work in flight, so a waiting update can say what holds it. */
  readonly describeActiveWork?: (() => readonly string[]) | undefined;
  /** The daemon's work admission, which the auto-updater closes for its restart. */
  readonly workAdmission?: DaemonWorkAdmission | undefined;
  /** Absent = host-managed updates (the safe embedded default): no auto-update loop AND no boot promotion. */
  readonly updateArtifact?: DaemonUpdateArtifact | undefined;
  /** Injectable process exit (boot promotion hands over by exiting); tests observe instead of dying. */
  readonly exitProcess?: ((code: number) => void) | undefined;
  /**
   * The daemon's own orderly stop, run before an update or crash-loop-rollback
   * restart or boot service promotion hands over, so shutdown hooks fire instead of
   * being skipped by a bare exit. Absent = nothing to wind down. Reentrant
   * lifecycle stops use the explicit forHandover=true path to avoid self-wait.
   */
  readonly stopGracefully?: (() => Promise<void> | void) | undefined;
  /** Injectable marker filesystem; tests drive the crash-loop counter in memory. */
  readonly markerIo?: LifecycleMarkerIo | undefined;
  /** Seam for telling a live marker owner from a dead one; tests inject it, the real process table otherwise. */
  readonly markerProcessIdentity?: ProcessIdentityProbe | undefined;
  /** Injectable swap/rename filesystem for the crash-loop rollback. */
  readonly rollbackIo?: UpdateFileIo | undefined;
  /** Injectable clock for receipts and marker stamps. */
  readonly now?: (() => number) | undefined;
  /** Injectable stderr; the crash-loop rollback says what it did before the process hands over. */
  readonly stderr?: { write(chunk: string): unknown } | undefined;
  /** Boot-promotion idle recheck cadence. Default 60s; floored at 1s. */
  readonly promotionRetryMs?: number | undefined;
  /**
   * True when this process was told to run out of a home that is NOT the
   * machine's default, `--daemon-home`, `GOODVIBES_DAEMON_HOME`, a test
   * harness's temp tree.
   *
   * Such a daemon must NEVER adopt the machine's service unit. It happened:
   * a daemon started from a scratchpad directory found the owner's unit not
   * running, wrote its own scratchpad `ExecStart` into
   * `~/.config/systemd/user/goodvibes.service`, and exited. systemd then
   * supervised the throwaway daemon as the machine's daemon, which is how it
   * came to be reading the owner's real credentials and long-polling their
   * real Telegram bot, producing the 409 that killed inbound messages.
   *
   * Promotion means "this process should be the machine's daemon forever".
   * A process running from a directory that may not exist tomorrow cannot
   * honestly claim that, so the claim is refused rather than merely discouraged.
   */
  readonly hasOverriddenHome?: boolean | undefined;
  /**
   * Whether this process is a compiled single-file binary. Only a compiled
   * binary self-promotes to a supervised service, a source/dev run would write
   * a unit whose ExecStart is a dev command line that fails on the next boot.
   * Injectable for tests; defaults to the real process-signal check.
   */
  readonly isCompiledBinary?: (() => boolean) | undefined;
  /**
   * Put one line in front of the owner over a channel that still works. The
   * facade supplies the existing owner-alert path; absent (embedded daemons,
   * tests) means the ERROR log line is the whole record.
   */
  readonly alertOwner?: ((text: string) => void) | undefined;
  /** Observed, bounded service-manager commands; injectable without touching a real service. */
  readonly serviceCommandRunner?: ServiceCommandRunner | undefined;
  readonly serviceCommandTimeoutMs?: number | undefined;
  readonly servicePlatform?: NodeJS.Platform | undefined;
  /** Trusted host/test seam; ordinary Darwin launches use the native helper owner. */
  readonly reserveLaunchdHandover?: typeof reserveLaunchdHandover | undefined;
  /**
   * Called once when an update, rollback or promotion handover did not
   * complete AFTER this process had already stopped its runtime. Such a
   * process serves nothing and no supervisor restarts it while it stays
   * alive, so the host that owns the process ends it with a failure status.
   * Absent (embedders, tests): the incomplete handover is only reported.
   */
  readonly onIncompleteHandover?: (() => void) | undefined;
}

/**
 * A native handover the composing host must wait for before it continues.
 * `resumed` is true when the handover ended WITHOUT stopping the runtime
 * (its preparation was refused), so the host keeps serving instead of ending.
 */
export interface NativeHandover {
  readonly state: 'handover';
  readonly drain: Promise<void>;
  readonly cancel: () => void;
  readonly resumed?: (() => boolean) | undefined;
}

/** Internal shared host callbacks passed from DaemonLifecycleRuntime to its sibling helpers. */
export interface LifecycleHostCallbacks {
  readonly options: DaemonLifecycleRuntimeOptions;
  readonly receiptStore: () => DaemonReceiptStore;
  readonly markerPath: () => string;
  readonly markerOptions: () => { io?: LifecycleMarkerIo; now?: () => number; processIdentity?: ProcessIdentityProbe };
  readonly rejectedUpdateVersion: () => string | null;
  readonly alertOwner: (text: string) => void;
  readonly announceOnStderr: (line: string) => void;
  readonly reportIncompleteHandover: (context: string, outcome: ServiceHandoverOutcome) => void;
  readonly exitAfterIncompleteHandover: (context: string) => void;
  readonly hasTransactionRecovery: () => boolean;
  readonly isStopping: () => boolean;
  readonly beginStopping: (forHandover?: boolean) => void;
  readonly setUpdateLoopOffReason: (reason: string) => void;
  readonly assertArtifactCurrent: (() => void) | undefined;
}
