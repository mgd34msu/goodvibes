import { drainOwned } from '@goodvibes/judgment/decisions';
import { inspectDaemonUpdateInstallation, resolveDaemonUpdateTargets } from '../runtime/daemon-update-installation.js';
import { assertNativeReaderCompatible, NativeDataCompatibilityError } from '../runtime/native-reader-compatibility.js';
import {
  captureUpdateFileIo,
  compareVersions,
  describeTransactionRecovery,
  normalizeVersion,
  realUpdateFileIo,
  retainDaemonNativeFiles,
  rollbackKeptPrevious,
  UpdateTransactionContendedError,
  UpdateTransactionError,
  type UpdateTransactionReceipt,
} from '../runtime/self-update.js';
import {
  configuredSuiteWebuiDirectory,
  rollbackSuiteUpdate,
  SuiteUpdatePreparationError,
  SuiteUpdateRecoveryError,
} from '../runtime/suite-update.js';
import { summarizeError } from '../utils/error-display.js';
import { flushActivityLogSync, logger } from '../utils/logger.js';
import type { AutoUpdateServiceActions } from './auto-updater.js';
import { crashLoopRollbackReceipt, decideCrashLoopRollback } from './boot-rollback.js';
import type { LifecycleHostCallbacks } from './facade-lifecycle-types.js';
import {
  recordDaemonAutoRollback,
  recordDaemonRejection,
  recordDaemonStartAttempt,
  withdrawDaemonRejection,
} from './lifecycle-marker.js';
import { receiptTimeZone } from './receipts.js';
import {
  prepareHandoverBeforeStop,
  prepareServiceHandover,
  ServiceHandoverPreflightError,
  type PreparedServiceHandover,
} from './service-handover-preflight.js';

/** A crash-loop rollback that would not return to an older, unrejected build. */
class RollbackTargetRefusedError extends Error {}

/** The rejection of the failing build could not be recorded durably, so nothing was swapped. */
class RollbackMarkerUnwritableError extends Error {}

export interface RollbackCoordinatorDeps {
  readonly host: LifecycleHostCallbacks;
  readonly buildServiceActions: (signal?: AbortSignal, assertCurrent?: () => void, allowAdoption?: boolean) => AutoUpdateServiceActions;
}

/**
 * Owns crash-loop detection on startup, restoring the kept previous cohort,
 * recording/withdrawing rejection stamps, and handing over to the restored build.
 */
export class LifecycleRollbackCoordinator {
  private lastRollbackPreflightRefusal: string | null = null;
  private rollbackHandover: Promise<void> | null = null;
  private rollbackPreparation: Promise<boolean> | null = null;
  private rollbackExitRequested = false;
  private rollbackApplied = false;
  /** The rejection written before a rollback exchange, and the one it replaced. */
  private rejectionStamp: { readonly version: string; readonly restore: string | undefined } | null = null;
  private rollbackRecovery: UpdateTransactionReceipt | null = null;
  private rollbackAbort: AbortController | null = null;

  constructor(private readonly deps: RollbackCoordinatorDeps) {}

  get applied(): boolean { return this.rollbackApplied; }
  get recovery(): UpdateTransactionReceipt | null { return this.rollbackRecovery; }
  get preparation(): Promise<boolean> | null { return this.rollbackPreparation; }
  get handover(): Promise<void> | null { return this.rollbackHandover; }

  abortIfRunning(): void {
    this.rollbackAbort?.abort();
  }

  /**
   * Record this boot as an unconfirmed start attempt, and when repeated prior
   * boots failed to reach a fully-started daemon, restore the kept previous
   * cohort instead of repeating the same failure.
   */
  evaluateStartAttempt(
    artifactVersion: string,
    execPath: string,
    completeStarting: (abandon: boolean) => boolean,
  ): boolean | Promise<boolean> {
    const { host } = this.deps;
    const threshold = Number(host.options.configManager.get('update.rollbackAfterFailedStarts') ?? 3);
    let attempt: ReturnType<typeof recordDaemonStartAttempt>;
    try {
      attempt = recordDaemonStartAttempt(host.markerPath(), { ...host.markerOptions(), version: artifactVersion });
    } catch (error) {
      logger.warn('DaemonServer: could not record the start attempt, crash-loop rollback is not armed this boot', {
        error: summarizeError(error),
      });
      return completeStarting(false);
    }
    if (attempt.foreignOwner) {
      logger.warn('DaemonServer: another running daemon owns the lifecycle marker for this home; this boot is not counted toward a crash-loop rollback', {
        ownerPid: attempt.foreignOwner.pid,
      });
      return completeStarting(false);
    }
    if (attempt.failedStarts === 0) return completeStarting(false);
    if (!Number.isFinite(threshold) || threshold < 1) {
      logger.warn('DaemonServer: previous boots did not reach a fully-started daemon; automatic rollback is off (update.rollbackAfterFailedStarts)', {
        failedStarts: attempt.failedStarts,
      });
      return completeStarting(false);
    }
    const verdict = decideCrashLoopRollback({
      failedStarts: attempt.failedStarts,
      autoRollbackAt: attempt.autoRollbackAt,
      threshold,
    });
    if (!verdict.rollback) {
      logger.warn('DaemonServer: the previous boot(s) never reached a fully-started daemon', {
        failedStarts: attempt.failedStarts,
        rollbackAfterFailedStarts: threshold,
        reason: verdict.reason,
      });
      return completeStarting(false);
    }
    // A build that has already come up on this host was not broken by an
    // update. Its failed starts are environmental (a port in use, a bad bind
    // host), and swapping the binary would leave the machine on an older build
    // that fails the same way, with the healthy release marked rejected.
    const proven = attempt.previous?.lastStartedVersion;
    if (proven !== undefined && normalizeVersion(proven) === normalizeVersion(artifactVersion)) {
      logger.warn('DaemonServer: repeated failed starts of a build that has fully started here before; not rolling back', {
        failedStarts: verdict.failedStarts,
        version: artifactVersion,
      });
      host.announceOnStderr(`goodvibes daemon: ${verdict.failedStarts} starts in a row did not finish, but v${normalizeVersion(artifactVersion)}`
        + ' has fully started on this machine before, so the failures are not caused by an update and no automatic rollback was made.'
        + ' Check the control-plane host and port settings and the daemon log for the startup error.');
      return completeStarting(false);
    }
    const rollback = this.rollBackToKeptPrevious(execPath, verdict.failedStarts);
    if (typeof rollback === 'boolean') return completeStarting(rollback);
    const completion = rollback.then(completeStarting).finally(() => {
      if (this.rollbackPreparation === completion) this.rollbackPreparation = null;
    });
    this.rollbackPreparation = completion;
    return completion;
  }

  /**
   * Restore each installed file from its kept `<path>.previous` copy, leave a
   * receipt, and hand over to the restored binary. Returns false, this boot
   * continues on the current build, when there is nothing on disk to restore:
   * a rollback that did not happen must never be reported as one.
   */
  private rollBackToKeptPrevious(execPath: string, failedStarts: number, admitted?: PreparedServiceHandover): boolean | Promise<boolean> {
    const { host, buildServiceActions } = this.deps;
    const { options } = host;
    let handover = admitted;
    try { handover ??= prepareServiceHandover(buildServiceActions()); }
    catch (error) { this.reportRollbackPreflightRefusal(error); return false; }
    if (handover?.reservationRequired && !admitted) return this.reserveRollbackHandover(execPath, failedStarts, handover);
    const io = captureUpdateFileIo(options.rollbackIo ?? realUpdateFileIo);
    const nativeTargets = resolveDaemonUpdateTargets(execPath, process.platform, process.arch);
    if (!nativeTargets) return false;
    const targets = nativeTargets.map(({ label, path }) => ({ label, path }));
    let result: ReturnType<typeof rollbackKeptPrevious>;
    try {
      const installed = inspectDaemonUpdateInstallation(execPath, process.platform, process.arch, '', io, { integrity: false });
      if (!installed || installed.version !== options.updateArtifact?.version) throw new Error('The running daemon does not own the current native installation version');
      if (options.updateArtifact?.suite) {
        let previous: ReturnType<typeof inspectDaemonUpdateInstallation> = null;
        try { previous = inspectDaemonUpdateInstallation(execPath, process.platform, process.arch, '.previous', io); }
        catch { /* The suite transaction performs its own complete previous-cohort checks. */ }
        if (previous) this.assertRollbackTarget(previous.version, installed.version);
        const restored = rollbackSuiteUpdate({
          execPath,
          platform: process.platform,
          arch: process.arch,
          currentVersion: options.updateArtifact.version,
          beforeCommit: () => { handover?.assertCurrent(); this.stampRejectionBeforeExchange(); },
          webuiDirectory: configuredSuiteWebuiDirectory(options.configManager),
          io,
          assertCurrent: () => {
            if (host.isStopping() || this.rollbackRecovery || this.rollbackApplied) throw new Error('Suite rollback no longer belongs to the current lifecycle');
          },
        });
        result = { restored: [...restored.files], skipped: [] };
      } else {
        const previousInstallation = inspectDaemonUpdateInstallation(execPath, process.platform, process.arch, '.previous', io);
        if (!previousInstallation) throw new Error('No complete verified previous native daemon installation is available');
        this.assertRollbackTarget(previousInstallation.version, installed.version);
        const current = retainDaemonNativeFiles(nativeTargets, io);
        result = rollbackKeptPrevious(targets, io, () => {
          handover?.assertCurrent();
          if (host.isStopping() || this.rollbackRecovery || this.rollbackApplied) throw new Error('Native rollback no longer belongs to the current lifecycle');
          this.stampRejectionBeforeExchange();
          current();
          const previous = inspectDaemonUpdateInstallation(execPath, process.platform, process.arch, '.previous', io);
          if (!previous) throw new Error('Previous native reader is unavailable');
          assertNativeReaderCompatible(execPath, previous.version, io, previous.readers);
        }, {
          requireComplete: true,
          native: true,
          assertCurrent: () => {
            if (host.isStopping() || this.rollbackRecovery || this.rollbackApplied) throw new Error('Native rollback no longer belongs to the current lifecycle');
          },
        });
      }
    } catch (failure) {
      const committedFailure = failure instanceof SuiteUpdateRecoveryError ? failure.committed
        : failure instanceof UpdateTransactionError && failure.receipt.committed;
      if (!committedFailure) this.withdrawRejectionStamp();
      if (failure instanceof RollbackTargetRefusedError) {
        try { host.receiptStore().record(failure.message); } catch { /* The synchronous owner notice still reports the refusal. */ }
        host.alertOwner(failure.message);
        host.announceOnStderr(failure.message);
        return false;
      }
      const error = failure instanceof SuiteUpdateRecoveryError
        ? new UpdateTransactionError({
          operation: 'rollback',
          phase: 'cleanup',
          committed: failure.committed,
          recoveryRequired: true,
          targets: [...targets.map((target) => target.path), ...failure.paths],
          recoveryPaths: [...failure.paths],
          recoveryErrors: failure.problems.map((problem) => summarizeError(problem)),
        }, failure)
        : failure;
      if (error instanceof UpdateTransactionError && (error.receipt.committed || error.receipt.recoveryRequired)) {
        this.rollbackRecovery = {
          ...error.receipt,
          targets: [...error.receipt.targets],
          recoveryPaths: [...error.receipt.recoveryPaths],
          recoveryErrors: [...error.receipt.recoveryErrors],
        };
        this.rollbackApplied = error.receipt.committed;
        host.beginStopping();
        const detail = `automatic rollback requires filesystem recovery after ${error.receipt.phase}`
          + (error.receipt.committed ? '; the complete rollback is installed on disk.' : '; the complete rollback was not installed.')
          + ' This boot is paused and no service handover was requested. ' + describeTransactionRecovery(error.receipt);
        host.setUpdateLoopOffReason(detail);
        try { host.receiptStore().record(detail); } catch (receiptError) {
          logger.warn('DaemonServer: could not persist rollback recovery receipt', { error: summarizeError(receiptError) });
        }
        host.alertOwner(detail);
        host.announceOnStderr(detail);
        flushActivityLogSync();
        return true;
      }
      const preparation = error instanceof SuiteUpdatePreparationError ? error : undefined;
      const admission = preparation && (preparation.cause instanceof ServiceHandoverPreflightError
        || (preparation.cause instanceof UpdateTransactionError && !preparation.cause.receipt.committed && !preparation.cause.receipt.recoveryRequired))
        ? preparation.cause : error;
      const compatibility = admission instanceof UpdateTransactionError ? admission.cause : admission;
      if (compatibility instanceof ServiceHandoverPreflightError) {
        this.reportRollbackPreflightRefusal(compatibility, preparation?.preservedPaths);
        return false;
      }
      if (compatibility instanceof RollbackMarkerUnwritableError) {
        const detail = `Automatic rollback refused: ${compatibility.message} The installed files were not changed; continuing the current build.`;
        try { host.receiptStore().record(detail); } catch { /* The synchronous owner notice still reports the refusal. */ }
        host.alertOwner(detail);
        host.announceOnStderr(detail);
        return false;
      }
      if (compatibility instanceof UpdateTransactionContendedError) {
        const detail = `goodvibes daemon: ${failedStarts} starts in a row did not finish, but ${compatibility.message} No automatic rollback was made this boot.`;
        logger.warn('DaemonServer: automatic rollback deferred, another update holds the installation', { failedStarts });
        host.announceOnStderr(detail);
        return false;
      }
      if (compatibility instanceof NativeDataCompatibilityError) {
        const detail = `Automatic rollback refused: ${compatibility.message} Continuing the current build without a rollback.`;
        try { host.receiptStore().record(detail); } catch { /* The synchronous owner notice still reports the refusal. */ }
        host.alertOwner(detail);
        host.announceOnStderr(detail);
        return false;
      }
      logger.error('DaemonServer: automatic rollback failed; continuing the boot on the current build', {
        failedStarts,
        error: summarizeError(error),
      });
      host.announceOnStderr(`goodvibes daemon: ${failedStarts} starts in a row did not finish, but no kept previous version is on disk as a complete verified native cohort; continuing this build without a rollback`);
      return false;
    }
    if (result.restored.length === 0) {
      logger.error('DaemonServer: repeated failed starts, but no kept previous version is on disk to roll back to; continuing the boot on the current build', {
        failedStarts,
        checked: targets.map((target) => target.path),
      });
      host.announceOnStderr(
        `goodvibes daemon: ${failedStarts} starts in a row did not finish, and no kept previous version is on disk to roll back to, starting this build again`,
      );
      return false;
    }

    // Set before any receipt/marker I/O: a failed record must never swap back
    // over the successful disk restoration on a duplicate start in this process.
    this.rollbackApplied = true;
    host.setUpdateLoopOffReason('this process rolled back to the kept previous version and is handing over to it; updates resume in the restored daemon');
    const at = (options.now ?? Date.now)();
    try {
      host.receiptStore().record(crashLoopRollbackReceipt({ failedStarts, restored: result.restored, at, timeZone: receiptTimeZone(options.configManager) }));
    } catch (error) {
      logger.warn('DaemonServer: could not persist completed disk rollback receipt', { error: summarizeError(error) });
    }
    const rejectedVersion = options.updateArtifact?.version;
    try {
      // The rejection itself was already written before the exchange; this
      // stamps when the rollback fired, so a second one is refused until a
      // fully-started boot re-arms it.
      recordDaemonAutoRollback(host.markerPath(), {
        ...host.markerOptions(),
        ...(rejectedVersion !== undefined ? { rejectedVersion } : {}),
      });
    } catch (error) {
      logger.warn('DaemonServer: could not stamp the automatic rollback in the lifecycle marker', {
        error: summarizeError(error),
      });
    }
    // A rollback is rare, consequential, and changes which version the machine
    // is running without anyone asking. It goes to the owner directly rather
    // than waiting for a surface to happen to poll for receipts, the receipt
    // for the rollback that stranded this machine overnight was still sitting
    // undelivered the next morning.
    host.alertOwner(
      `the daemon rolled itself back${rejectedVersion !== undefined ? ` from v${rejectedVersion}` : ''}`
      + ` after ${failedStarts} starts in a row did not finish.`
      + ` The previously installed version has been restored (${result.restored.map((target) => target.label).join(', ')})`
      + ' and automatic updates will skip that release until a newer one ships',
    );
    logger.error('DaemonServer: rolled back to the kept previous version after repeated failed starts; handing over to it', {
      failedStarts,
      restored: result.restored.map((target) => target.path),
      skipped: result.skipped.map((target) => target.path),
    });
    host.announceOnStderr(
      `goodvibes daemon: ${failedStarts} starts in a row did not finish, rolled back to the kept previous version`
      + ` (${result.restored.map((target) => target.path).join(', ')}) and handing over to it`,
    );
    this.rollbackHandover = this.handOverAfterRollback(handover).catch((error: unknown) => {
      host.reportIncompleteHandover('rollback', { status: 'failed', detail: summarizeError(error) });
    });
    return true;
  }

  /**
   * Name the failing build as rejected BEFORE the files are exchanged. Written
   * after the exchange, a failed write would leave the restored build free to
   * download and install the very release that just crash looped. Written
   * here, a failure refuses the rollback while nothing has changed, and a
   * rollback that then fails leaves only a rejection of the build still
   * running, which its own next fully-started boot clears. The rollback's own
   * `autoRollbackAt` stays after the exchange: stamping it early would block a
   * later, legitimate rollback.
   */
  private stampRejectionBeforeExchange(): void {
    const { host } = this.deps;
    const version = host.options.updateArtifact?.version;
    if (version === undefined) return;
    try {
      this.rejectionStamp = {
        version,
        restore: recordDaemonRejection(host.markerPath(), { ...host.markerOptions(), rejectedVersion: version }),
      };
    } catch (error) {
      throw new RollbackMarkerUnwritableError(`the lifecycle marker at ${host.markerPath()} could not record that v${normalizeVersion(version)} failed to start (${summarizeError(error)}).`
        + ' Without that record the restored build would reinstall this release.');
    }
  }

  /** The exchange did not happen: the build that is still running is not a rejected release. */
  private withdrawRejectionStamp(): void {
    const { host } = this.deps;
    const stamp = this.rejectionStamp;
    this.rejectionStamp = null;
    if (!stamp) return;
    try {
      withdrawDaemonRejection(host.markerPath(), { ...host.markerOptions(), rejectedVersion: stamp.version, restore: stamp.restore });
    } catch (error) {
      logger.warn('DaemonServer: could not withdraw the rejection recorded for a rollback that did not happen', { error: summarizeError(error) });
    }
  }

  /** Native manager admission is owned before any synchronous rollback effect. */
  private reserveRollbackHandover(execPath: string, failedStarts: number, prepared: PreparedServiceHandover): Promise<boolean> {
    const { host } = this.deps;
    const abort = new AbortController();
    this.rollbackAbort = abort;
    const work = Promise.resolve().then(async () => {
      try {
        await prepared.reserve(abort.signal);
        abort.signal.throwIfAborted();
        prepared.assertCurrent();
        if (host.isStopping()) return false;
        const rolledBack = await this.rollBackToKeptPrevious(execPath, failedStarts, prepared);
        if (rolledBack && this.rollbackHandover) await this.rollbackHandover;
        if (rolledBack && !this.rollbackExitRequested && !abort.signal.aborted) {
          throw new Error('The manager-owned rollback handover did not complete.');
        }
        return rolledBack;
      } catch (error) {
        if (this.rollbackApplied || this.rollbackRecovery) {
          host.reportIncompleteHandover('rollback', { status: 'failed', detail: 'The manager-owned rollback handover did not complete; the restored files remain on disk.' });
          throw new Error('Native rollback handover did not complete.');
        }
        if (!abort.signal.aborted) this.reportRollbackPreflightRefusal(error);
        return false;
      } finally {
        if (!this.rollbackExitRequested || abort.signal.aborted) await prepared.cancel();
        if (this.rollbackAbort === abort) this.rollbackAbort = null;
      }
    });
    this.rollbackPreparation = work;
    return work;
  }

  /** The same handover the update swap uses: orderly stop first, then restart onto the restored binary. */
  private async handOverAfterRollback(prepared?: PreparedServiceHandover): Promise<void> {
    const { host, buildServiceActions } = this.deps;
    const { options } = host;
    const inheritedAbort = prepared?.reservationRequired ? this.rollbackAbort : null;
    const abort = inheritedAbort ?? new AbortController();
    this.rollbackAbort = abort;
    try {
      // A manager-owned reservation reports through its own admission owner,
      // whose failure fails startup; only the unreserved handover exits here.
      const exitWhenIncomplete = () => { if (!inheritedAbort && !abort.signal.aborted) host.exitAfterIncompleteHandover('rollback'); };
      const ready = await prepareHandoverBeforeStop(prepared, abort.signal);
      if (!abort.signal.aborted && ready.status !== 'accepted') {
        // Nothing has stopped and this boot is abandoned: the restored files wait
        // on disk for the next start, and the process ends so it is not left idle.
        host.reportIncompleteHandover('rollback', ready);
        exitWhenIncomplete();
        return;
      }
      try {
        await options.stopGracefully?.();
      } catch (error) {
        drainOwned(error);
        host.reportIncompleteHandover('rollback', { status: 'failed', detail: 'owned runtime cleanup did not complete; no service handover was requested' });
        exitWhenIncomplete();
        return;
      }
      if (abort.signal.aborted) {
        host.reportIncompleteHandover('rollback', { status: 'unknown', detail: 'handover cancelled during orderly stop' });
        return;
      }
      const actions = buildServiceActions(abort.signal);
      const supervised = prepared?.supervised ?? actions.isSupervised();
      let outcome = await (prepared ? prepared.request(abort.signal) : supervised ? actions.restartService() : actions.adoptIntoService());
      if (abort.signal.aborted) {
        // A supervised restart was asked for and this process is now being
        // stopped: the manager's stop is that restart, not a cancellation.
        if (supervised && !prepared?.exitRequired) {
          logger.info('DaemonServer: the service manager is carrying out the rollback restart');
          return;
        }
        outcome = { status: 'unknown', detail: 'handover cancelled' };
      }
      if (outcome?.status !== 'accepted') {
        host.reportIncompleteHandover('rollback', outcome ?? { status: 'unknown', detail: 'no outcome returned' });
        exitWhenIncomplete();
        return;
      }
      // An accepted handover ends this process now, supervised or not, as the
      // update handover does: the runtime has stopped and its listener is
      // closed, and a supervised restart runs as a start once the unit has
      // exited. Left waiting for the manager's stop, the process would idle
      // under the entry module's pending top-level await with nothing
      // referenced, which holds a full core on Bun 1.3.14.
      flushActivityLogSync();
      this.rollbackExitRequested = true;
      try { (options.exitProcess ?? ((code: number) => process.exit(code)))(0); }
      catch { this.rollbackExitRequested = false; throw new Error('The original process could not exit after rollback handover.'); }
    } finally {
      if (!inheritedAbort && this.rollbackAbort === abort) this.rollbackAbort = null;
    }
  }

  /**
   * Refuse a crash-loop rollback whose kept previous copy is not an older,
   * unrejected build. The exchange keeps the failing build as the previous
   * copy, so a later crash loop of the restored build would otherwise roll
   * "back" onto the release that was rejected, and mark the restored one
   * rejected instead.
   */
  private assertRollbackTarget(previousVersion: string, currentVersion: string): void {
    const { host } = this.deps;
    const previous = normalizeVersion(previousVersion);
    const current = normalizeVersion(currentVersion);
    const rejected = host.rejectedUpdateVersion();
    let reason: string | null = null;
    if (rejected !== null && normalizeVersion(rejected) === previous) {
      reason = 'which is the release an earlier automatic rollback rejected after it failed to start';
    } else {
      let order: number | null = null;
      try { order = compareVersions(previous, current); } catch { /* Unparseable versions keep the existing cohort checks. */ }
      if (order !== null && order >= 0) reason = `which is not older than the running v${current}`;
    }
    if (reason === null) return;
    throw new RollbackTargetRefusedError(`Automatic rollback refused: the kept previous copy is v${previous}, ${reason},`
      + ` so restoring it would not return to a known-good build. Continuing v${current} without a rollback;`
      + ' if it keeps failing to start, install a known-good release by hand.');
  }

  private reportRollbackPreflightRefusal(error: unknown, preservedPaths: readonly string[] = []): void {
    const { host } = this.deps;
    const detail = error instanceof ServiceHandoverPreflightError ? error.message : 'Service handover support could not be confirmed.';
    const text = `Automatic rollback refused before publication: ${detail}`
      + ' The installed files and current runtime were left unchanged. Inspect the service manager and restore or restart the daemon manually.'
      + (preservedPaths.length ? ` Discarded staging was preserved at: ${preservedPaths.join(', ')}` : '');
    if (this.lastRollbackPreflightRefusal === text) return;
    this.lastRollbackPreflightRefusal = text;
    try { host.receiptStore().record(text); } catch { /* The owner notice remains available. */ }
    host.alertOwner(text);
    host.announceOnStderr(text);
  }
}
