/**
 * DaemonLifecycleRuntime, the daemon facade's lifecycle sidecar: the
 * clean-shutdown marker (crash detection), the persisted receipt store
 * ("updated from X to Y at 2026-11-15 03:12", "restarted after a crash at ..."),
 * and the hourly auto-updater (owner-directed default-on; update.auto
 * turns it off).
 *
 * Kept beside facade.ts so the facade only carries thin lifecycle hooks:
 * onStarted() after the server is accepting, onStopping() during an
 * orderly stop, and peekReceipts()/acknowledgeReceipts() for the /status payload.
 */
import type { RouteBindingManager } from '../channels/route-manager.js';
import type { ConfigManager } from '../config/manager.js';
import { DEFAULT_CONFIG } from '../config/schema.js';
import { FeatureAnnouncementStore, collectStartupAnnouncements, featureAnnouncementsPath } from '../runtime/feature-announcements.js';
import { parseNativeReaderCapabilities } from '../runtime/native-reader-compatibility.js';
import type { DaemonCurrentReader } from '../runtime/self-update.js';
import { summarizeError } from '../utils/error-display.js';
import { flushActivityLogSync, logger } from '../utils/logger.js';
import type { DaemonAutoUpdater } from './auto-updater.js';
import { LifecycleRollbackCoordinator } from './facade-lifecycle-rollback.js';
import {
  buildLifecycleServiceActions,
  LifecycleBootPromoter,
  LifecycleServiceWatchers,
  restartLifecycleThroughService,
  restartLifecycleToApply,
} from './facade-lifecycle-service-actions.js';
import type {
  DaemonLifecycleRuntimeOptions,
  LifecycleHostCallbacks,
  NativeHandover,
} from './facade-lifecycle-types.js';
import { buildLifecycleUpdateStatus, startLifecycleAutoUpdater } from './facade-lifecycle-updater.js';
import { writeFatalLine } from './fatal-boot-report.js';
import {
  daemonLifecycleMarkerPath,
  readLifecycleMarker,
  recordDaemonCleanShutdown,
  recordDaemonStart,
  type LifecycleMarkerIo,
  type ProcessIdentityProbe,
} from './lifecycle-marker.js';
import { deliverOwnerAlert, type OwnerAlertDelivery } from './owner-alert.js';
import { daemonReceiptStoreAt, daemonReceiptsPath, formatReceiptTime, receiptTimeZone, type DaemonReceiptStore } from './receipts.js';
import type { ServiceHandoverOutcome } from './service-handover.js';
import type { DaemonUpdateCheckStatus, DaemonUpdateStatus } from './update-status.js';
import { sweepStaleWebSocketOutboxes } from './websocket-outbox.js';

export { runDaemonSessionStoreBoot } from './daemon-session-store-boot.js';
export type {
  DaemonLifecycleRuntimeOptions,
  DaemonUpdateArtifact,
  NativeHandover,
} from './facade-lifecycle-types.js';
export type { DaemonUpdateCheckOutcome, DaemonUpdateCheckStatus, DaemonUpdateStatus } from './update-status.js';

/**
 * The daemon's owner-alert callback: put one line in front of the owner in one
 * of the owner's own conversations, or keep it as a receipt for the next
 * attached surface.
 *
 * It reuses the SAME path a failing channel uses (owner-alert.ts) rather than
 * adding a second notification mechanism. `null` for the preferred surface
 * because the subject here is not a channel, the daemon cannot update itself,
 * or has just rolled itself back to an older build, so no surface earns the
 * first try and the order is simply the owner's most recently used conversation.
 */
export function createDaemonOwnerAlerter(
  routeBindings: RouteBindingManager,
  delivery: OwnerAlertDelivery,
): (text: string) => void {
  return (text: string) => {
    void deliverOwnerAlert(routeBindings, delivery, null, text);
  };
}

/**
 * The daemon heartbeat watcher: a polling watcher that stamps an ISO
 * timestamp on the configured heartbeat interval. Registered from start()
 * only when watchers are enabled; the facade stops it on shutdown.
 */
export function registerDaemonHeartbeatWatcher(
  watcherRegistry: {
    registerPollingWatcher(input: {
      id: string;
      label: string;
      source: { id: string; kind: 'watcher'; label: string; enabled: boolean; createdAt: number; updatedAt: number; metadata: Record<string, never> };
      intervalMs: number;
      run: () => string;
    }): void;
    startWatcher(id: string): void;
  },
  configManager: ConfigManager,
  onBeat?: () => void,
): void {
  watcherRegistry.registerPollingWatcher({
    id: 'daemon-heartbeat',
    label: 'Daemon heartbeat',
    source: {
      id: 'source:daemon-heartbeat',
      kind: 'watcher',
      label: 'Daemon heartbeat',
      enabled: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      metadata: {},
    },
    intervalMs: Number(configManager.get('watchers.heartbeatIntervalMs') ?? DEFAULT_CONFIG.watchers.heartbeatIntervalMs),
    run: () => {
      // The reachability heartbeat is also when schedule drift is reconciled:
      // a host that slept while the daemon kept running catches its missed
      // occurrences here, not only at boot. Never let a beat throw.
      if (onBeat) {
        try {
          onBeat();
        } catch (error) {
          logger.warn('Daemon heartbeat reconcile hook failed', { error: summarizeError(error) });
        }
      }
      return new Date().toISOString();
    },
  });
  watcherRegistry.startWatcher('daemon-heartbeat');
}

export class DaemonLifecycleRuntime {
  private autoUpdater: DaemonAutoUpdater | null = null;
  private appliedUpdater: DaemonAutoUpdater | null = null;
  private store: DaemonReceiptStore | null = null;
  /**
   * Announcements a reader acknowledged that are not yet removed from the
   * shared store (another process held its lock). They are hidden from every
   * later read and written at the next read or acknowledgement, so an
   * acknowledged line is never offered again.
   */
  private readonly acknowledgedAnnouncements = new Set<string>();
  /** Why the self-update loop is not running. Empty once it is. */
  private updateLoopOffReason = 'the daemon has not finished starting';
  /**
   * Whether THIS process has ever reached a fully-started daemon.
   *
   * A control-plane binding change now rebinds only the listener, but an
   * embedder may still stop() and start() the same facade in-process. Each
   * such re-entry used to record another "start attempt", and a long-running,
   * perfectly healthy daemon accumulated a failed-start streak from its own
   * restart cycles and rolled ITSELF back to the kept previous binary.
   *
   * A failed START means the process never came up. A process that came up
   * cannot retroactively become one, so once this is set the crash-loop guard
   * takes no further part in this process's life.
   */
  private reachedFullyStarted = false;
  /** The update.releasesUrl subscription: a loop left off for want of an address starts when one is set. */
  private releasesUrlWatch: (() => void) | null = null;
  private installationStartRefused = false;
  private stopping = false;

  private readonly assertArtifactCurrent: (() => void) | undefined;
  private readonly assertArtifactStarting: (() => void) | undefined;
  private readonly currentReader: DaemonCurrentReader | undefined;
  private readonly host: LifecycleHostCallbacks;
  private readonly rollback: LifecycleRollbackCoordinator;
  private readonly promoter: LifecycleBootPromoter;
  private readonly watchers: LifecycleServiceWatchers;

  constructor(private readonly options: DaemonLifecycleRuntimeOptions) {
    const artifact = options.updateArtifact;
    this.assertArtifactCurrent = artifact?.assertCurrent?.bind(artifact);
    this.assertArtifactStarting = artifact?.assertStarting?.bind(artifact) ?? this.assertArtifactCurrent;
    if (artifact?.currentReader) {
      const reader = artifact.currentReader;
      const readers = reader.readers;
      const guard = reader.assertCurrent;
      const execPath = artifact.execPath;
      const version = artifact.version;
      this.currentReader = Object.freeze({
        readers: parseNativeReaderCapabilities(readers),
        assertCurrent: () => {
          if (options.updateArtifact !== artifact || artifact.currentReader !== reader || reader.readers !== readers || reader.assertCurrent !== guard
            || artifact.execPath !== execPath || artifact.version !== version) throw new Error('Running native reader ownership changed');
          return guard.call(reader);
        },
      });
    }
    this.host = {
      options,
      receiptStore: () => this.receiptStore(),
      markerPath: () => this.markerPath(),
      markerOptions: () => this.markerOptions(),
      rejectedUpdateVersion: () => this.rejectedUpdateVersion(),
      alertOwner: (text) => this.alertOwner(text),
      announceOnStderr: (line) => this.announceOnStderr(line),
      reportIncompleteHandover: (context, outcome) => this.reportIncompleteHandover(context, outcome),
      exitAfterIncompleteHandover: (context) => this.exitAfterIncompleteHandover(context),
      hasTransactionRecovery: () => this.hasTransactionRecovery(),
      isStopping: () => this.stopping,
      beginStopping: (forHandover = false) => this.beginStopping(forHandover),
      setUpdateLoopOffReason: (reason) => { this.updateLoopOffReason = reason; },
      assertArtifactCurrent: this.assertArtifactCurrent,
    };
    this.rollback = new LifecycleRollbackCoordinator({
      host: this.host,
      buildServiceActions: (signal, assertCurrent, allowAdoption) => buildLifecycleServiceActions(this.host, signal, assertCurrent, allowAdoption),
    });
    this.promoter = new LifecycleBootPromoter(this.host);
    this.watchers = new LifecycleServiceWatchers(this.host, this.promoter);
  }

  /** Lazily-created persisted store for update/crash receipts. */
  receiptStore(): DaemonReceiptStore {
    this.store ??= daemonReceiptStoreAt(daemonReceiptsPath(this.options.configManager));
    return this.store;
  }

  private markerPath(): string {
    return daemonLifecycleMarkerPath(this.options.configManager.getControlPlaneConfigDir());
  }

  /**
   * Undelivered receipts and announcements, left undelivered. A reader that
   * loses the response can ask again; it names what it showed through
   * {@link acknowledgeReceipts}. `owner`: the reader is owner-class, so owner
   * alerts kept as receipts are included.
   */
  peekReceipts(owner: boolean): readonly { id: string; text: string; at: number }[] {
    const receipts = this.receiptStore().peekUndelivered(owner).map(({ id, text, at }) => ({ id, text, at }));
    this.writeAcknowledgedAnnouncements();
    const acknowledged = this.acknowledgedAnnouncements;
    const announcements = this.announcementStore().peekPending().filter(({ id }) => !acknowledged.has(id)).map(({ id, text, at }) => ({
      id: `announcement-${id}`,
      text,
      at,
    }));
    return [...receipts, ...announcements];
  }

  /** Marks the receipts and announcements a reader says it received (ids as {@link peekReceipts} returned them). */
  acknowledgeReceipts(ids: readonly string[], owner: boolean): void {
    const receiptIds = new Set<string>();
    const announcementIds = new Set<string>();
    for (const id of ids) {
      if (id.startsWith('announcement-')) announcementIds.add(id.slice('announcement-'.length));
      else receiptIds.add(id);
    }
    if (receiptIds.size > 0) this.receiptStore().markDelivered(receiptIds, owner);
    for (const id of announcementIds) this.acknowledgedAnnouncements.add(id);
    this.writeAcknowledgedAnnouncements();
  }

  private writeAcknowledgedAnnouncements(): void {
    if (this.acknowledgedAnnouncements.size === 0) return;
    if (this.announcementStore().acknowledge(this.acknowledgedAnnouncements)) this.acknowledgedAnnouncements.clear();
  }

  /** The shared announce-once store (same file the runtime's announcers write). */
  private announcementStore(): FeatureAnnouncementStore {
    return new FeatureAnnouncementStore(featureAnnouncementsPath(this.options.configManager));
  }

  /** Says it on stderr as well as in the log (see daemon/fatal-boot-report.ts). */
  private announceOnStderr(line: string): void {
    try {
      if (this.options.stderr) this.options.stderr.write(`${line}\n`);
      else writeFatalLine(line);
    } catch {
      // A closed/unwritable stderr must never turn a rollback into a crash.
    }
  }

  /** Put a line in front of the owner AND state it at ERROR. Never throws. */
  private alertOwner(text: string): void {
    logger.error(`DaemonServer: ${text}`);
    try {
      this.options.alertOwner?.(text);
    } catch (error) {
      logger.error('DaemonServer: the owner alert could not be sent', { error: summarizeError(error) });
    }
  }

  /** Marker call options honoring the injected filesystem/clock seams. */
  private markerOptions(): { io?: LifecycleMarkerIo; now?: () => number; processIdentity?: ProcessIdentityProbe } {
    return {
      ...(this.options.markerIo ? { io: this.options.markerIo } : {}),
      ...(this.options.markerProcessIdentity ? { processIdentity: this.options.markerProcessIdentity } : {}),
      ...(this.options.now ? { now: this.options.now } : {}),
    };
  }

  /**
   * The FIRST thing daemon start() does, before anything that can fail: record
   * this boot as an unconfirmed start attempt, and, when the boots before it
   * kept failing to reach a fully-started daemon, restore the kept previous
   * binary instead of repeating the same failure again.
   */
  onStarting(): boolean | Promise<boolean> {
    if (this.rollback.preparation) return this.rollback.preparation;
    if (this.rollback.recovery) return true;
    const artifact = this.options.updateArtifact;
    if (!artifact || artifact.customUpdateCommandOnly) return false;
    if (this.rollback.applied || this.appliedUpdater) return true;
    // An in-process restart cycle (a control-plane binding change re-enters
    // start()) is not a boot. See `reachedFullyStarted`.
    if (this.reachedFullyStarted) {
      try { this.assertArtifactCurrent?.(); }
      catch (error) { this.installationStartRefused = true; throw error; }
      return false;
    }
    try { this.assertArtifactStarting?.(); }
    catch (error) { this.installationStartRefused = true; throw error; }
    const completeStarting = (abandon: boolean): boolean => {
      if (!abandon) {
        try { this.assertArtifactCurrent?.(); }
        catch (error) { this.installationStartRefused = true; throw error; }
      }
      return abandon;
    };
    return this.rollback.evaluateStartAttempt(
      artifact.version,
      artifact.execPath ?? process.execPath,
      completeStarting,
    );
  }

  /**
   * After the server is accepting: stamp the lifecycle marker (a previous
   * marker still saying "running" means the last daemon died without an
   * orderly stop, one honest crash receipt; reaching here also clears the
   * failed-start streak and re-arms the automatic rollback), then start the
   * update loop unless its composing host still owns later startup phases.
   */
  onStarted(deferNativeActivation = false): void {
    if (this.rollback.recovery) return;
    // A native committed handover owns its replacement; it never reuses the old boot admission.
    if (!this.appliedUpdater && !this.rollback.applied) {
      try { this.assertArtifactCurrent?.(); }
      catch (error) { this.installationStartRefused = true; throw error; }
    }
    this.stopping = false;
    // Only the FIRST fully-started moment in a process can discover that the
    // process before it died.
    const firstStartInThisProcess = !this.reachedFullyStarted;
    if (firstStartInThisProcess) sweepStaleWebSocketOutboxes();
    // Set before anything that can throw: this process HAS come up, and the
    // crash-loop guard must not accuse it for the rest of its life.
    this.reachedFullyStarted = true;
    try {
      const startResult = recordDaemonStart(this.markerPath(), {
        ...this.markerOptions(),
        ...(this.options.updateArtifact ? { version: this.options.updateArtifact.version } : {}),
      });
      if (startResult.foreignOwner && firstStartInThisProcess) {
        logger.warn('DaemonServer: another running daemon owns the lifecycle marker for this home; this daemon does not record crash or shutdown state', {
          ownerPid: startResult.foreignOwner.pid,
        });
      } else if (startResult.crashed && firstStartInThisProcess) {
        this.receiptStore().record(`restarted after a crash at ${formatReceiptTime((this.options.now ?? Date.now)(), receiptTimeZone(this.options.configManager))}`);
      } else if (startResult.previousStopHadCleanupErrors && firstStartInThisProcess) {
        this.receiptStore().record(`restarted after the previous daemon stopped with cleanup errors (it shut down in order, not by a crash) at ${formatReceiptTime((this.options.now ?? Date.now)(), receiptTimeZone(this.options.configManager))}`);
      }
    } catch (error) {
      logger.warn('DaemonServer: could not record the lifecycle marker', { error: summarizeError(error) });
    }
    // Announce-once lines due at daemon start (e.g. the web surface URL):
    // recorded here for EVERY daemon construction path (CLI, boot factory,
    // embedded).
    try {
      for (const announcement of collectStartupAnnouncements({
        configManager: this.options.configManager,
        store: this.announcementStore(),
      })) {
        logger.info(announcement.text, { announcement: announcement.id });
      }
    } catch (error) {
      logger.warn('DaemonServer: startup announcements could not be collected', { error: summarizeError(error) });
    }
    if (!deferNativeActivation) this.activateNativeLifecycle();
  }

  /** Native activation waits for the composing host's complete boot, not merely
   * its first listener. An admitted promotion owns one retained handover drain. */
  activateNativeLifecycle(): void | NativeHandover {
    if (this.promoter.handover) return this.promoter.handover;
    if (!this.reachedFullyStarted || this.stopping || this.rollback.recovery || this.rollback.applied || this.appliedUpdater) return;
    this.startAutoUpdater();
    this.watchReleasesUrl();
    this.promoter.promoteAtBoot(this.appliedUpdater !== null || this.rollback.applied);
    this.watchers.watchAutostart();
    this.watchers.watchServiceDefinition();
    return this.promoter.handover;
  }

  /**
   * update.releasesUrl is followed while the daemon runs: the running loop
   * reads the setting before every check, and a loop left off because the
   * setting was empty starts once it is set.
   */
  private watchReleasesUrl(): void {
    if (this.releasesUrlWatch) return;
    this.releasesUrlWatch = this.options.configManager.subscribe('update.releasesUrl', () => {
      if (this.stopping || this.autoUpdater || this.promoter.activeTask) return;
      this.startAutoUpdater();
    });
  }

  /** Restart this daemon through its service manager, see facade-lifecycle-service-actions.ts. */
  restartThroughService(): { readonly outcome: 'restarting' | 'by-hand' | 'failed'; readonly detail?: string | undefined; readonly begin?: (() => void) | undefined } {
    return restartLifecycleThroughService(this.host);
  }

  /** Restart the daemon through its service after a start-only setting changed. */
  restartToApply(label: string): 'restarting' | 'by-hand' | 'failed' {
    return restartLifecycleToApply(this.host, label);
  }

  /** Fence handovers before the facade awaits any shutdown hooks. Never self-drains. */
  beginStopping(forHandover = false): void {
    this.stopping = true;
    this.watchers.stop();
    this.releasesUrlWatch?.();
    this.releasesUrlWatch = null;
    if (!forHandover) {
      this.promoter.abortIfRunning();
      this.rollback.abortIfRunning();
    }
    this.autoUpdater?.stop(forHandover);
    this.appliedUpdater?.stop(forHandover);
  }

  /** A repeated facade close still owns the existing handover; own stops never self-wait. */
  drainHandovers(forHandover = false): Promise<void> {
    return Promise.all([
      forHandover ? null : this.promoter.activeTask,
      forHandover ? null : this.rollback.handover,
      forHandover ? null : this.rollback.preparation,
      (this.autoUpdater ?? this.appliedUpdater)?.drainHandover(forHandover),
    ]).then(() => {});
  }

  /**
   * During stop(): halt the update loop; on a real shutdown stamp the
   * clean-shutdown marker so the next start does not record a crash receipt.
   */
  onStopping(restarting: boolean, forHandover = false, completed = true): Promise<void> {
    this.beginStopping(forHandover);
    const updater = this.autoUpdater;
    if (updater && (updater.snapshot().appliedVersion != null || updater.snapshot().recoveryRequired === true)) this.appliedUpdater = updater;
    // Retain the old loop while a transaction settles. It can still acquire
    // a completed-disk or recovery latch, and a new loop must not race it.
    const drained = this.drainHandovers(forHandover).then(() => {
      if (updater && (updater.snapshot().appliedVersion != null || updater.snapshot().recoveryRequired === true)) this.appliedUpdater = updater;
      if (this.autoUpdater === updater) this.autoUpdater = null;
      this.promoter.resetUnexitedAfterStop(forHandover);
      // A stopped loop is not "on with no reason": status read after a stop
      // must say why nothing is checking.
      if (!this.autoUpdater && !this.appliedUpdater && !this.rollback.recovery && !this.rollback.applied) {
        this.updateLoopOffReason = 'the daemon is stopped or stopping';
      }
    });
    this.promoter.clearTimer();
    return drained.then(() => {
      // Publish clean state only after every admitted handover really drained.
      // A refusal or rollback learned during that wait must preserve its evidence.
      if (!this.reachedFullyStarted || restarting || this.rollback.recovery || this.installationStartRefused) return;
      try {
        // An orderly stop with a failed cleanup is recorded as such: leaving
        // `running` would make the next boot report a crash that never happened.
        recordDaemonCleanShutdown(this.markerPath(), {
          ...this.markerOptions(),
          ...(completed ? {} : { cleanupErrors: true }),
          ...(this.options.updateArtifact ? { version: this.options.updateArtifact.version } : {}),
        });
      } catch (error) {
        logger.warn('DaemonServer: could not record the clean-shutdown marker', { error: summarizeError(error) });
      }
    });
  }

  private startAutoUpdater(): void {
    if (this.autoUpdater) return;
    // A completed update or unresolved filesystem transaction is terminal in
    // this process, including after an in-process start/stop cycle.
    if (this.appliedUpdater || this.rollback.recovery) return;
    startLifecycleAutoUpdater({
      host: this.host,
      currentReader: this.currentReader,
      buildServiceActions: (signal, assertCurrent, allowAdoption) => buildLifecycleServiceActions(this.host, signal, assertCurrent, allowAdoption),
      onCreated: (updater) => { this.autoUpdater = updater; },
    });
  }

  /**
   * The version an automatic rollback rejected and no successful boot has
   * cleared, or null. Read from the marker on disk each time it is asked for,
   * because the rollback that recorded it happened in a PREVIOUS process.
   */
  private rejectedUpdateVersion(): string | null {
    const marker = readLifecycleMarker(this.markerPath(), this.options.markerIo);
    return marker?.rejectedVersion ?? null;
  }

  /** What this daemon can say about updating itself, from the state the loop already keeps. */
  updateStatus(): DaemonUpdateStatus {
    return buildLifecycleUpdateStatus({
      updater: this.autoUpdater ?? this.appliedUpdater,
      updateLoopOffReason: this.updateLoopOffReason,
      rollbackRecovery: this.rollback.recovery,
      rejectedVersion: this.rejectedUpdateVersion(),
      currentArtifactVersion: this.options.updateArtifact?.version ?? null,
      configuredReleasesUrl: String(this.options.configManager.get('update.releasesUrl') ?? '').trim(),
    });
  }

  /** Run one check now rather than waiting for the next interval, and report what the loop knows afterwards. */
  async checkForUpdatesNow(): Promise<DaemonUpdateCheckStatus> {
    const outcome = this.autoUpdater ? await this.autoUpdater.checkNow() : 'stopped';
    return { ...this.updateStatus(), check: outcome === 'stopped' ? 'loop-off' : outcome };
  }

  private hasTransactionRecovery(): boolean {
    return this.rollback.recovery !== null || (this.autoUpdater ?? this.appliedUpdater)?.snapshot().recoveryRequired === true;
  }

  private reportIncompleteHandover(context: string, outcome: ServiceHandoverOutcome): void {
    const disk = context === 'rollback' ? ' The kept previous files were restored on disk; no further rollback was attempted.' : '';
    const text = `${context} handover incomplete (${outcome.status}): ${outcome.detail ?? 'no completion evidence'}.${disk} Replacement health is unknown; this process did not exit for a successful handover.`;
    try { this.receiptStore().record(text); } catch (error) {
      logger.warn('DaemonServer: could not record incomplete handover receipt', { error: summarizeError(error) });
    }
    this.alertOwner(text);
    this.announceOnStderr(text);
  }

  /**
   * The runtime was already stopped for a handover that did not complete. A
   * process left alive here holds no listener and no supervisor will restart
   * it, so the host that owns the process ends it with a failure status and
   * the service manager (when there is one) starts whatever is installed.
   */
  private exitAfterIncompleteHandover(context: string): void {
    const end = this.options.onIncompleteHandover;
    if (!end) return;
    this.announceOnStderr(`goodvibes daemon: the ${context} handover did not complete after the runtime had stopped;`
      + ' ending this process with status 1 so the service manager can start the installed build');
    flushActivityLogSync();
    try { end(); }
    catch (error) { logger.error('DaemonServer: the process could not be ended after an incomplete handover', { error: summarizeError(error) }); }
  }
}
