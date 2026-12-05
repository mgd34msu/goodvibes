export { verifiedUpdateStageMembers } from './verified-update-stage.js';
export type { VerifiedUpdateStage, VerifiedUpdateMember } from './verified-update-stage.js';
export { applySuiteUpdate, assertSuiteUpdateCurrent, rollbackSuiteUpdate, configuredSuiteWebuiDirectory, retainSuiteUpdateConfiguration, installedSuiteNeedsRepair, suiteUpdateRequiresRecovery, SuiteUpdateRecoveryError, SuiteUpdatePreparationError } from './suite-update.js';
export type { SuiteUpdateOptions, SuiteUpdateResult, SuiteRollbackOptions, SuiteUpdateConfigurationSource } from './suite-update.js';
export { resolveSuiteUpdatePlan } from './suite-update-plan.js';
export type { SuiteUpdatePlan, SuiteProgram } from './suite-update-plan.js';
export { createInstalledReaderCohort } from './native-reader-cohort.js';
export { isCompiledBunModuleUrl } from '../utils/bun-module.js';
export { parseClientReaderArtifact, clientReaderAsset, clientReaderPayloadPaths, clientReaderMemberPath, clientReaderMemberAsset, assertClientReaderPayload } from './client-reader-artifact.js';
export { RELEASE_EVIDENCE_PRODUCT_IDS, TUI_RELEASE_EVIDENCE_ID, AGENT_RELEASE_EVIDENCE_ID, DAEMON_RELEASE_EVIDENCE_ID } from './native-cohort-table.js';
export type { ReleaseEvidenceProductId } from './native-cohort-table.js';
export { resolveDarwinDaemonTargets, inspectDarwinDaemonInstallation } from './darwin-daemon-installation.js';
export type { DarwinDaemonInstallation, DarwinDaemonSqliteOwner } from './darwin-daemon-installation.js';
export { resolveDaemonUpdateTargets, inspectDaemonUpdateInstallation } from './daemon-update-installation.js';
export type { ClientReaderArtifact, ClientReaderPackage, ClientReaderTarget } from './client-reader-artifact.js';
export { assertStagedClientReaderCompatible } from './client-reader-update.js';
export { admitInstalledClientDataWriter, installedReaderCommand, InstallReaderUsageError, INSTALL_READER_CHECK_RESULT } from './installed-client-data-writer.js';
export type { InstalledClientDataOptions } from './installed-client-data-writer.js';
export { captureUpdateFileIo, realUpdateFileIo, releaseAbandonedUpdateClaim, retainNativeUpdateDirectory, UPDATE_TRANSACTION_SUFFIXES, type NativeUpdateDirectoryOwner, type UpdateFileIo } from './update-file-io.js';
export { DAEMON_NATIVE_TARGETS, DAEMON_INSTALLATION_RECEIPT, assertDaemonNativePayloadBytes, assertDaemonNativePayloadPins, inspectDaemonNativeInstallation,
  parseDaemonCiArtifact, parseDaemonInstallationReceipt, resolveDaemonInstallationReaders, resolveDaemonNativePayloads, resolveDaemonNativeTargets, retainDaemonNativeFiles,
  type DaemonNativeTarget, type DaemonNativePayload, type DaemonArtifactSource, type DaemonCiArtifact, type DaemonInstallationReceipt, type DaemonPreviousReader } from './daemon-native-cohort.js';
export { createNativeDataWriteOwner, assertNativeReaderCompatible, nativeReaderCapabilities, parseNativeReaderCapabilities, NativeDataCompatibilityError, NATIVE_READER_REQUIREMENT_FILE } from './native-reader-compatibility.js';
export type { NativeDataFormat, NativeDataWriteOwner, AdmittedNativeDataPublisher, NativeReaderCapabilities } from './native-reader-compatibility.js';

/**
 * The cadence half of the same mechanism, re-exported here so every consumer
 * reaches "when to look" and "what to do when something is found" through one
 * module instead of two competing update stories. See update-schedule.ts.
 */
export {
  BOOT_SETTLE_CHECK_DELAY_MS,
  DEFAULT_UPDATE_BUSY_RETRY_MS,
  DEFAULT_UPDATE_CHECK_INTERVAL_MS,
  PeriodicUpdateLoop,
  type PeriodicCheckOutcome,
  type PeriodicUpdateLoopOptions,
} from './update-schedule.js';

export {
  applyVerifiedUpdate,
  CHECKSUM_MANIFEST_NAME,
  compareVersions,
  DEFAULT_CUSTOM_SELF_UPDATE_TIMEOUT_MS,
  describeTransactionRecovery,
  normalizeVersion,
  parseChecksumFile,
  parseReleaseTagFromLocation,
  PREVIOUS_FILE_SUFFIX,
  requireChecksum,
  resolveArtifactNames,
  resolveCustomSelfUpdateCommand,
  resolveLatestReleaseTag,
  resolveSqliteVecAsset,
  rollbackKeptPrevious,
  SELF_UPDATE_COMMAND_ENV,
  sha256,
  swapFileAtomically,
  tryRunCustomSelfUpdateCommandAsync,
  UpdateTransactionContendedError,
  UpdateTransactionError,
  verifyChecksum,
  withUpdateCancellation,
  type ApplyVerifiedUpdateOptions,
  type CustomSelfUpdateAsyncOutcome,
  type CustomSelfUpdateCommandResult,
  type CustomSelfUpdateCommandRunner,
  type DaemonCurrentReader,
  type DownloadedUpdateFile,
  type ReleaseArtifactNames,
  type RollbackResult,
  type RollbackTarget,
  type RunCustomSelfUpdateCommandAsyncOptions,
  type SqliteVecAsset,
  type UpdateFetchLike,
  type UpdateRequestOptions,
  type UpdateTarget,
  type UpdateTransactionReceipt,
} from './self-update-core.js';
