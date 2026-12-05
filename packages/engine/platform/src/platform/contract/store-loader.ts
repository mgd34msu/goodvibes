/**
 * Checkpoint loading, schema version assertions, and corrupt-file quarantine for ContractStore.
 */
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { absent, failedRead, present, refusal, type Observed } from '@goodvibes/engine/errors';
import { captureQuarantineSource, QuarantineEncodingError, quarantineCorruptFile, reapOwnedQuarantineDirectories, type QuarantineSource } from '../utils/atomic-json-store.js';
import { fileObservationIdentity, readFileObservation } from '../utils/file-observation.js';
import { logger } from '../utils/logger.js';
import {
  assembleCheckpoint, CHECKPOINT_BASE_FILE, CheckpointFormatError, ContractProgressTracker,
  readCheckpointLog, type AssembledCheckpoint, type LogIdentity,
} from './checkpoint-progress.js';
import { DurableContractAdmissions } from './durable-admission.js';
import { ownedContractCheckpointText, readOwnedAssembledCheckpoint, readOwnedContractCheckpoint, type OwnedContractCheckpointRead } from './owned-checkpoint-read.js';
import { CURRENT_CONTRACT_SCHEMA_VERSION, isContractId, type Contract } from './types.js';
import {
  CONTRACT_QUARANTINE_MAX_AGE_MS,
  ContractStoreVersionError,
  JSON_SUFFIX,
  MAX_CONTRACT_QUARANTINE_FILES,
  contractCheckpointDir,
  contractCheckpointsDir,
  contractPath,
  contractsDir,
  historicalContractPath,
  isRecord,
  type ContractSnapshotRejection,
} from './store-paths.js';
import { parseContractSnapshot, storedContractForm, unreadableAdmission } from './store-serialization.js';

export interface StoreLoaderContext {
  readonly projectRoot: string;
  readonly now: () => number;
  readonly supportedStoredVersions: Map<string, string>;
  readonly trackers: Map<string, ContractProgressTracker>;
  readonly loadedTrackers: WeakMap<Contract, ContractProgressTracker>;
}

/** The base just written or moved by this store is the current schema: its version is not read back. */
export function noteSupportedVersion(ctx: StoreLoaderContext, path: string): void {
  try { ctx.supportedStoredVersions.set(path, fileObservationIdentity(path)); } catch { /* the next version check reads it */ }
}

export function assertStoredVersion(ctx: StoreLoaderContext, contractId: string): void {
  assertCheckpointVersion(ctx, contractId, join(contractCheckpointDir(ctx.projectRoot, contractId), CHECKPOINT_BASE_FILE), CURRENT_CONTRACT_SCHEMA_VERSION);
  // Once a contract is saved in its directory, the single files are no longer its checkpoint.
  if (ctx.trackers.get(contractId)?.layout === 'progress') return;
  assertCheckpointVersion(ctx, contractId, contractPath(ctx.projectRoot, contractId), CURRENT_CONTRACT_SCHEMA_VERSION);
  assertCheckpointVersion(ctx, contractId, historicalContractPath(ctx.projectRoot, contractId), 5);
}

function assertCheckpointVersion(ctx: StoreLoaderContext, contractId: string, path: string, maximumVersion: number): void {
  let observed: string;
  try { observed = fileObservationIdentity(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') { ctx.supportedStoredVersions.delete(path); return; } throw error; }
  if (ctx.supportedStoredVersions.get(path) === observed) return;
  const file = readFileObservation(path);
  if (file.physical !== observed) throw new Error('Contract checkpoint changed during its version check');
  let value: unknown;
  try { value = JSON.parse(file.bytes.toString('utf8')); } catch { ctx.supportedStoredVersions.set(path, observed); return; }
  if (isRecord(value) && typeof value['schemaVersion'] === 'number' && value['schemaVersion'] > maximumVersion) {
    throw new ContractStoreVersionError(contractId);
  }
  ctx.supportedStoredVersions.set(path, observed);
}

export function reapQuarantines(ctx: StoreLoaderContext, now: number, currentName?: string) {
  return reapOwnedQuarantineDirectories(
    [contractCheckpointsDir(ctx.projectRoot), contractsDir(ctx.projectRoot)],
    name => name.endsWith(JSON_SUFFIX) && isContractId(name.slice(0, -JSON_SUFFIX.length)),
    { maxFiles: MAX_CONTRACT_QUARANTINE_FILES, maximumAgeMs: CONTRACT_QUARANTINE_MAX_AGE_MS, now, currentName },
  );
}

function quarantine(ctx: StoreLoaderContext, path: string, reason: ContractSnapshotRejection, source: QuarantineSource): string {
  // Static rejection vocabulary only: parser excerpts can contain private asks.
  // The shared helper checks the exact original read before exclusive archive
  // publication; a replacement source and earlier forensic files stay intact.
  const outcome = quarantineCorruptFile(path, {
    source, label: 'contract store', reason,
    recovery: 'Inspect the preserved checkpoint before recreating this contract.',
    now: ctx.now(), maxFiles: MAX_CONTRACT_QUARANTINE_FILES,
    maximumAgeMs: CONTRACT_QUARANTINE_MAX_AGE_MS,
  });
  logger.warn('contract store: quarantined an unrecognized contract file', { path, quarantinePath: outcome.quarantinePath, reason });
  // Different IDs share the same forensic budget, including historical and
  // current checkpoint namespaces. Keep the just-published original visible.
  reapQuarantines(ctx, ctx.now(), basename(outcome.quarantinePath));
  return outcome.quarantinePath;
}

/** Quarantines a refused checkpoint and answers the failed read naming where it went. */
function refuseCheckpoint(ctx: StoreLoaderContext, contractId: string, path: string, reason: ContractSnapshotRejection, source: QuarantineSource): Observed<never> {
  const quarantinePath = quarantine(ctx, path, reason, source);
  return failedRead(refusal({
    code: 'CONTRACT_CHECKPOINT_REFUSED',
    state: `the checkpoint of contract ${contractId} was refused (${reason}) and moved to ${quarantinePath}`,
    reason: `Contract ${contractId}'s checkpoint could not be read (${reason}), so it is not resumed and not started again from its admission.`,
    next: [`Inspect the quarantined file at ${quarantinePath}.`, `Or cancel the contract: goodvibes-contract cancel ${contractId}.`],
    retryable: false,
  }));
}

/** Reads a checkpoint directory: the base with the progress log applied, through the same parse and quarantine as a single file. */
function loadProgress(ctx: StoreLoaderContext, contractId: string, dir: string, basePath: string): Observed<Contract> {
  const source = captureQuarantineSource(basePath);
  if (!source) return absent;
  try {
    const read: { assembled?: AssembledCheckpoint; log?: LogIdentity | null } = {};
    let receipt: OwnedContractCheckpointRead;
    try {
      receipt = readOwnedAssembledCheckpoint(basePath, source, base => {
        const log = readCheckpointLog(dir);
        read.log = log?.identity ?? null;
        read.assembled = assembleCheckpoint(dir, base, log?.bytes ?? null);
        return read.assembled.text;
      });
    } catch (error) {
      if (error instanceof QuarantineEncodingError) { return refuseCheckpoint(ctx, contractId, basePath, 'unparseable', source); }
      if (error instanceof CheckpointFormatError) throw new ContractStoreVersionError(contractId);
      throw error;
    }
    const parsed = parseContractSnapshot(ownedContractCheckpointText(receipt), receipt);
    source.assertCurrent();
    // A torn last line was ignored above; only a base or a record set that does not make a contract is quarantined.
    if ('rejected' in parsed) {
      if (parsed.rejected === 'future-version') throw new ContractStoreVersionError(contractId);
      return refuseCheckpoint(ctx, contractId, basePath, parsed.rejected, source);
    }
    const contract = parsed.snapshot.contract;
    if (contract.id !== contractId) {
      return refuseCheckpoint(ctx, contractId, basePath, 'invalid-contract', source);
    }
    let hasAdmission: boolean;
    try { hasAdmission = contract.durableAdmission === undefined && new DurableContractAdmissions(ctx.projectRoot).findByContractId(contractId) !== null; }
    catch (error) { return failedRead(unreadableAdmission(contractId, error)); }
    source.assertCurrent();
    if (hasAdmission) {
      return refuseCheckpoint(ctx, contractId, basePath, 'invalid-contract', source);
    }
    const assembled = read.assembled!;
    ctx.loadedTrackers.set(contract, ContractProgressTracker.of(storedContractForm(contract), 'progress', {
      sources: assembled.sources, log: read.log ?? null, snapshotBytes: assembled.snapshotBytes, appendedBytes: assembled.appendedBytes, damaged: assembled.damaged,
    }));
    noteSupportedVersion(ctx, basePath);
    return present(contract);
  } finally { source.close(); }
}

export function loadAvailable(ctx: StoreLoaderContext, contractId: string): Observed<Contract> {
  const dir = contractCheckpointDir(ctx.projectRoot, contractId), basePath = join(dir, CHECKPOINT_BASE_FILE);
  if (existsSync(basePath)) return loadProgress(ctx, contractId, dir, basePath);
  const currentPath = contractPath(ctx.projectRoot, contractId);
  const path = existsSync(currentPath) ? currentPath : historicalContractPath(ctx.projectRoot, contractId);
  if (!existsSync(path)) return absent;
  const source = captureQuarantineSource(path);
  if (!source) return absent;
  try {
    let receipt: OwnedContractCheckpointRead;
    try { receipt = readOwnedContractCheckpoint(path, 'contract', source); }
    catch (error) {
      if (error instanceof QuarantineEncodingError) { return refuseCheckpoint(ctx, contractId, path, 'unparseable', source); }
      throw error;
    }
    const read = parseContractSnapshot(ownedContractCheckpointText(receipt), receipt, path === currentPath ? CURRENT_CONTRACT_SCHEMA_VERSION : 5);
    source.assertCurrent();
    if ('rejected' in read) {
      if (read.rejected === 'future-version') throw new ContractStoreVersionError(contractId);
      return refuseCheckpoint(ctx, contractId, path, read.rejected, source);
    }
    if (read.snapshot.contract.id !== contractId) {
      return refuseCheckpoint(ctx, contractId, path, 'invalid-contract', source);
    }
    let hasAdmission: boolean;
    try { hasAdmission = read.snapshot.contract.durableAdmission === undefined && new DurableContractAdmissions(ctx.projectRoot).findByContractId(contractId) !== null; }
    catch (error) { return failedRead(unreadableAdmission(contractId, error)); } // Corrupt authority metadata is not evidence that an unbound alias is safe.
    source.assertCurrent();
    if (read.snapshot.contract.durableAdmission === undefined && hasAdmission) {
      return refuseCheckpoint(ctx, contractId, path, 'invalid-contract', source);
    }
    const contract = read.snapshot.contract;
    const tracker = ContractProgressTracker.of(storedContractForm(contract), path === currentPath ? 'single-file' : 'historical');
    try { tracker.sourceIdentity = fileObservationIdentity(path); } catch { /* gone since: its first save finds it changed */ }
    tracker.sourceSchemaVersion = read.snapshot.schemaVersion;
    ctx.loadedTrackers.set(contract, tracker);
    return present(contract);
  } finally { source.close(); }
}
