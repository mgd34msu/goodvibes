import { noteListChanged } from '../runtime/list-changes.js';
import {
  resolveCustomSelfUpdateCommand,
  type DaemonCurrentReader,
  type UpdateTransactionReceipt,
} from '../runtime/self-update.js';
import { logger } from '../utils/logger.js';
import { DaemonAutoUpdater, type AutoUpdateServiceActions } from './auto-updater.js';
import { currentProcessSignals, isCompiledBinaryInvocation } from './daemon-exec-invocation.js';
import type { LifecycleHostCallbacks } from './facade-lifecycle-types.js';
import { receiptTimeZone } from './receipts.js';
import type { DaemonUpdateStatus } from './update-status.js';

/**
 * Create and arm the self-update loop if every gate passes; otherwise report
 * the exact off-reason through `host.setUpdateLoopOffReason` and log why.
 */
export function startLifecycleAutoUpdater(deps: {
  readonly host: LifecycleHostCallbacks;
  readonly currentReader: DaemonCurrentReader | undefined;
  readonly buildServiceActions: (signal?: AbortSignal, assertCurrent?: () => void, allowAdoption?: boolean) => AutoUpdateServiceActions;
  readonly onCreated: (updater: DaemonAutoUpdater) => void;
}): DaemonAutoUpdater | null {
  const { host, currentReader, buildServiceActions, onCreated } = deps;
  const { options } = host;
  const { configManager } = options;
  const auto = configManager.get('update.auto');
  if (auto !== true) {
    host.setUpdateLoopOffReason('update.auto is not true, so this daemon will not update itself');
    logger.info('DaemonServer: auto-update loop off, update.auto is not true; this daemon will not update itself', {
      'update.auto': auto,
    });
    return null;
  }
  const artifact = options.updateArtifact;
  if (!artifact) {
    // No artifact identity was provided (the embedded default): the host
    // manages its own updates. Never fall back to the platform package version,
    // comparing it against the host's release tags would be meaningless and
    // the swap would replace the wrong executable. Logged so an operator
    // who set update.auto sees why no loop is running.
    host.setUpdateLoopOffReason('this host manages its own updates: no artifact identity was provided, and the platform package version is never assumed to be the shipped one');
    logger.info('DaemonServer: auto-update loop off, no update artifact identity provided (host-managed updates)');
    return null;
  }
  if (artifact.customUpdateCommandOnly) {
    const updaterEnv = artifact.env ?? process.env;
    let hasCustomCommand = false;
    try {
      hasCustomCommand = resolveCustomSelfUpdateCommand(updaterEnv) !== null;
    } catch {
      hasCustomCommand = true;
    }
    if (!hasCustomCommand) {
      host.setUpdateLoopOffReason('GOODVIBES_SELF_UPDATE_COMMAND is not set on this non-binary installation, so automatic updates are off');
      logger.info('DaemonServer: auto-update loop off, GOODVIBES_SELF_UPDATE_COMMAND is not set on non-binary installation');
      return null;
    }
  }
  const releasesUrl = String(configManager.get('update.releasesUrl') ?? '').trim();
  if (!releasesUrl) {
    host.setUpdateLoopOffReason('update.releasesUrl is empty, so there is nowhere to resolve release tags from');
    logger.info('DaemonServer: auto-update loop off, update.releasesUrl is empty, so there is nowhere to resolve release tags from');
    return null;
  }
  const intervalMinutes = Number(configManager.get('update.intervalMinutes') ?? 60);
  const firstCheckSeconds = Number(configManager.get('update.firstCheckSeconds') ?? 30);
  const alertAfter = Number(configManager.get('update.alertAfterFailedChecks') ?? 3);
  const isCompiled = options.isCompiledBinary ?? (() => isCompiledBinaryInvocation(currentProcessSignals()));
  const allowAdoption = !artifact.customUpdateCommandOnly && isCompiled();
  const updater = new DaemonAutoUpdater({
    currentVersion: artifact.version,
    ...(artifact.suite ? { suite: { configManager } } : {}),
    ...(currentReader ? { currentReader } : {}),
    ...(artifact.env ? { env: artifact.env } : {}),
    execPath: artifact.execPath ?? process.execPath,
    platform: process.platform,
    arch: process.arch,
    releasesLatestUrl: releasesUrl,
    // Read before every check, so a changed update.releasesUrl is followed without a restart.
    releasesUrlNow: () => String(configManager.get('update.releasesUrl') ?? '').trim(),
    checkIntervalMs: Math.max(5, intervalMinutes) * 60 * 1000,
    firstCheckDelayMs: Math.max(0, Number.isFinite(firstCheckSeconds) ? firstCheckSeconds : 30) * 1000,
    isIdle: options.isIdle,
    ...(options.describeActiveWork ? { describeActiveWork: options.describeActiveWork } : {}),
    ...(options.workAdmission ? { workAdmission: options.workAdmission } : {}),
    receipts: host.receiptStore(),
    receiptTimeZone: () => receiptTimeZone(options.configManager),
    serviceActions: buildServiceActions(undefined, undefined, allowAdoption),
    // Read from disk on every check, not captured once: the rejection this
    // has to honor was written by the boot BEFORE the one running now.
    rejectedVersion: () => host.rejectedUpdateVersion(),
    alertOwner: (text) => host.alertOwner(text),
    ...(Number.isFinite(alertAfter) ? { alertAfterFailedChecks: alertAfter } : {}),
    ...(options.stopGracefully ? { stopGracefully: options.stopGracefully } : {}),
    ...(options.exitProcess ? { exitProcess: options.exitProcess } : {}),
    ...(options.stderr ? { stderr: options.stderr } : {}),
    ...(options.onIncompleteHandover ? { onIncompleteHandover: options.onIncompleteHandover } : {}),
    // Every screen showing the update state (the System place's Updates tab, the web view) reads it again.
    onStateChange: () => { noteListChanged({ list: 'system-updates', change: 'changed' }); },
  });
  onCreated(updater);
  host.setUpdateLoopOffReason('');
  updater.start();
  // The positive case is logged too: "no update happened" should be
  // readable as either "the loop never ran" or "the loop ran and found
  // nothing", never a guess between them.
  logger.info('DaemonServer: auto-update loop armed', {
    currentVersion: artifact.version,
    releasesUrl,
    firstCheckInMs: updater.firstCheckDelayMs,
    thenEveryMs: updater.checkIntervalMs,
  });
  return updater;
}

/** Build the `/status` update report from the current updater and rollback state. */
export function buildLifecycleUpdateStatus(input: {
  readonly updater: DaemonAutoUpdater | null;
  readonly updateLoopOffReason: string;
  readonly rollbackRecovery: UpdateTransactionReceipt | null;
  readonly rejectedVersion: string | null;
  readonly currentArtifactVersion: string | null;
  readonly configuredReleasesUrl: string;
}): DaemonUpdateStatus {
  const { updater, updateLoopOffReason, rollbackRecovery, rejectedVersion, currentArtifactVersion, configuredReleasesUrl } = input;
  if (!updater) {
    return {
      armed: false,
      offReason: updateLoopOffReason,
      currentVersion: currentArtifactVersion,
      releasesUrl: configuredReleasesUrl,
      checkIntervalMs: null,
      firstCheckDelayMs: null,
      failedCheckCount: rollbackRecovery ? 1 : 0,
      lastCheckFailure: rollbackRecovery ? updateLoopOffReason : null,
      pendingVersion: null,
      installing: null,
      pendingSince: null,
      pendingBlockedBy: [],
      rejectedVersion,
      ...(rollbackRecovery ? {
        recoveryRequired: true,
        transactionRecovery: {
          ...rollbackRecovery,
          targets: [...rollbackRecovery.targets],
          recoveryPaths: [...rollbackRecovery.recoveryPaths],
          recoveryErrors: [...rollbackRecovery.recoveryErrors],
        },
      } : {}),
    };
  }
  const snapshot = updater.snapshot();
  return {
    armed: snapshot.appliedVersion == null && snapshot.recoveryRequired !== true,
    offReason: snapshot.recoveryRequired
      ? (snapshot.lastCheckFailure ?? 'automatic updates are paused pending filesystem recovery; inspect retained transaction files before retrying')
      : snapshot.appliedVersion == null ? '' : `v${snapshot.appliedVersion} is installed on disk; service handover ${snapshot.handover?.status ?? 'pending'}; replacement health is unknown`,
    currentVersion: snapshot.currentVersion,
    releasesUrl: snapshot.releasesUrl,
    checkIntervalMs: snapshot.checkIntervalMs,
    firstCheckDelayMs: snapshot.firstCheckDelayMs,
    failedCheckCount: snapshot.failedCheckCount,
    lastCheckFailure: snapshot.lastCheckFailure,
    pendingVersion: snapshot.pendingVersion,
    installing: snapshot.installing ?? null,
    pendingSince: snapshot.pendingSince ?? null,
    pendingBlockedBy: [...(snapshot.pendingBlockedBy ?? [])],
    rejectedVersion,
    ...(snapshot.recoveryRequired ? { recoveryRequired: true, transactionRecovery: snapshot.transactionRecovery ?? null } : {}),
  };
}
