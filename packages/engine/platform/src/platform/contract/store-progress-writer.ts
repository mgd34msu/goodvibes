/**
 * Incremental checkpoint progress writer, lock management, compaction, and disk rebase.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, renameSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { openRecordLog, type RecordLog } from '../state/record-log.js';
import { writeFileAtomic } from '../utils/atomic-json-store.js';
import { summarizeError } from '../utils/error-display.js';
import { fileObservationIdentity } from '../utils/file-observation.js';
import { logger } from '../utils/logger.js';
import { holdProcessLock, type HeldProcessLock } from '../utils/process-lock.js';
import {
  CHECKPOINT_BASE_FILE, CHECKPOINT_LOG_FILE, ContractProgressTracker, isCheckpointSideFileName,
  storedContractBody, writeCheckpointSideFile,
} from './checkpoint-progress.js';
import { publishInitialContractCheckpoint } from './creation-claim.js';
import { syncContractDirectory } from './durable-admission.js';
import { contractWithStoredReviewObservations } from './review-file-observations.js';
import { CURRENT_CONTRACT_SCHEMA_VERSION, type Contract } from './types.js';
import { loadAvailable, noteSupportedVersion, type StoreLoaderContext } from './store-loader.js';
import {
  ContractCheckpointStaleError,
  ContractStoreVersionError,
  ContractWriterBusyError,
  JSON_SUFFIX,
  contractCheckpointDir,
  contractPath,
  contractProgressDir,
  contractProgressLockPath,
  contractsDir,
  historicalContractPath,
  logIdentityOf,
  removeFile,
  sameLogIdentity,
} from './store-paths.js';
import { changedPaths, overlaps, serializeContract, storedContractForm, valueAt } from './store-serialization.js';

/** This store's hold on one contract's checkpoint: the lock, and the log once a save appended to it. */
export interface ProgressWriter {
  readonly dir: string;
  /** Null only where the filesystem has no file locks. */
  readonly lock: HeldProcessLock | null;
  log: RecordLog<string> | null;
  /** Dead writers' temp files and unused captured inputs were removed under this lock. */
  cleared: boolean;
}

export interface StoreWriterContext extends StoreLoaderContext {
  readonly trackedCopies: WeakSet<Contract>;
  readonly staleCopies: WeakSet<Contract>;
  readonly writers: Map<string, ProgressWriter>;
  warnedUnlocked: boolean;
}

/** One save: a new base when there is none in the directory format, the move of a version-6 file, then the difference. */
export function saveContractCheckpoint(ctx: StoreWriterContext, contract: Contract): void {
  const id = contract.id;
  const writer = acquireWriter(ctx, id);
  let tracker = currentTracker(ctx, contract);
  if (tracker.layout === 'none' || tracker.layout === 'historical'
    || (tracker.layout === 'single-file' && tracker.sourceSchemaVersion !== CURRENT_CONTRACT_SCHEMA_VERSION)) {
    publishBase(ctx, writer, contract, tracker.layout === 'single-file');
    return;
  }
  if (tracker.layout === 'single-file') tracker = moveSingleFile(ctx, id, writer.dir, tracker);
  // Once per hold, before this save can write a temp file of its own: a dead writer's temp files go.
  // Side files are not touched here: older log lines may still name them (see compact).
  if (!writer.cleared) { clearDirectory(writer.dir, tracker, false); writer.cleared = true; }
  const durable = contract.durableAdmission !== undefined;
  const at = ctx.now();
  // What is on disk is the stored form (a stop at a failed step of daemon Work reads as failed to 3.5.0).
  const stored = storedContractForm(contract);
  const change = tracker.diff(stored, at, (field, text) => writeCheckpointSideFile(writer.dir, field, text));
  const bytes = change.line === null ? 0 : Buffer.byteLength(change.line) + 1;
  if (tracker.shouldCompact(bytes)) {
    compact(ctx, writer, stored, tracker, change, at, durable);
    return;
  }
  // Nothing changed: nothing is written. The state is still kept, so a copy with the same content is compared by reference next time.
  if (change.line !== null) openLog(writer, durable).append(change.line);
  tracker.commitAppend(change, bytes);
}

/** This store's lock on the contract's checkpoint, taken on its first save. */
function acquireWriter(ctx: StoreWriterContext, id: string): ProgressWriter {
  const held = ctx.writers.get(id);
  if (held !== undefined) return held;
  let lock: HeldProcessLock | null = null;
  try {
    lock = holdProcessLock(contractProgressLockPath(ctx.projectRoot, id));
    if (lock === null) throw new ContractWriterBusyError(id);
  } catch (error) {
    if (error instanceof ContractWriterBusyError) throw error;
    // As with the run claim: a lock that cannot be taken at all (no file locks
    // on this filesystem) must not stop saving; it only cannot exclude a second writer.
    if (!ctx.warnedUnlocked) logger.warn('contract store: the checkpoint lock could not be taken; saving without it', { error: summarizeError(error) });
    ctx.warnedUnlocked = true;
  }
  const writer: ProgressWriter = { dir: contractCheckpointDir(ctx.projectRoot, id), lock, log: null, cleared: false };
  ctx.writers.set(id, writer);
  return writer;
}

/** Gives up the contract's lock and closes its log (syncing what it appended). */
export function releaseWriter(ctx: StoreWriterContext, id: string): void {
  const writer = ctx.writers.get(id);
  if (writer === undefined) return;
  ctx.writers.delete(id);
  try {
    if (writer.log !== null) {
      writer.log.close();
      const tracker = ctx.trackers.get(id);
      if (tracker !== undefined) tracker.log = logIdentityOf(join(writer.dir, CHECKPOINT_LOG_FILE));
    }
  } catch (error) {
    logger.warn('contract store: closing a contract progress log failed', { contractId: id, error: summarizeError(error) });
    // The log's identity is unknown now: the next save reads the disk again and takes in what differs (rebaseOnDisk).
    const tracker = ctx.trackers.get(id);
    if (tracker !== undefined) tracker.log = null;
  } finally {
    writer.lock?.release();
  }
}

/**
 * What this store last wrote or read of the contract, checked against the
 * disk under the lock. A copy older than the disk is never written over it.
 */
function currentTracker(ctx: StoreWriterContext, contract: Contract): ContractProgressTracker {
  const id = contract.id;
  // A copy refused once stays refused: it is never diffed against a disk image it was not read from.
  if (ctx.staleCopies.has(contract)) throw new ContractCheckpointStaleError(id);
  const known = ctx.trackers.get(id), loaded = ctx.loadedTrackers.get(contract);
  for (const tracker of [known, loaded]) {
    if (tracker !== undefined && matchesDisk(ctx, id, tracker)) {
      ctx.trackers.set(id, tracker);
      return tracker;
    }
  }
  const base = known ?? loaded;
  if (base !== undefined || ctx.trackedCopies.has(contract)) {
    ctx.trackers.delete(id);
    // Another writer saved after this store's last read or write. Its changes are taken into this copy once,
    // when they touch nothing this copy changed; otherwise this copy is refused for good. A newer build's save
    // is reported as such (and not retried on every event).
    const rebased = base === undefined ? null : rebaseOnDisk(ctx, contract, base);
    if (rebased !== null) {
      ctx.trackers.set(id, rebased);
      return rebased;
    }
    ctx.staleCopies.add(contract);
    throw new ContractCheckpointStaleError(id);
  }
  // Not read or written by this store yet: what is on disk now, read under the lock.
  // A refused checkpoint was quarantined by the read, so nothing is at the path: the first save writes it new.
  const stored = loadAvailable(ctx, id);
  const tracker = stored.kind !== 'present' ? ContractProgressTracker.of(storedContractForm(contract), 'none') : ctx.loadedTrackers.get(stored.value);
  if (tracker === undefined) throw new Error('The stored checkpoint could not be read back for comparison');
  ctx.trackers.set(id, tracker);
  ctx.trackedCopies.add(contract);
  return tracker;
}

/**
 * The checkpoint on disk moved past `base` (what this store last read or wrote). Reads it again and takes the
 * other writer's changes into `contract` in place, so the next save appends only this copy's own changes on top
 * of the newer image. Returns the newer image's tracker, or null when the two writers changed the same thing,
 * the other writer replaced something this copy holds as an object, moved a status the runner drives, or the
 * contract is gone: then this copy must not be written at all. Runs only on that conflict path; one read.
 */
function rebaseOnDisk(ctx: StoreWriterContext, contract: Contract, base: ContractProgressTracker): ContractProgressTracker | null {
  let fresh: Contract;
  try {
    const read = loadAvailable(ctx, contract.id);
    if (read.kind !== 'present') return null;
    fresh = read.value;
  } catch (error) { if (error instanceof ContractStoreVersionError) throw error; return null; }
  const freshTracker = ctx.loadedTrackers.get(fresh);
  if (freshTracker === undefined || freshTracker.layout !== 'progress') return null;
  const ours = changedPaths(base, contract), theirs = changedPaths(base, fresh);
  if (ours === null || theirs === null) return null;
  const live = contract as unknown as Record<string, unknown>, disk = fresh as unknown as Record<string, unknown>;
  const absorb: { readonly parent: Record<string | number, unknown>; readonly key: string | number; readonly value: unknown }[] = [];
  for (const path of theirs) {
    // Side tables (file labels, baseline origins) live beside the contract object: not merged.
    if (path[0] !== 'contract' || path.length < 2) return null;
    const inner = path.slice(1);
    const mine = valueAt(live, inner), theirsValue = valueAt(disk, inner);
    if (JSON.stringify(mine) === JSON.stringify(theirsValue)) continue;
    if (ours.some(own => overlaps(own.slice(1), inner))) return null;
    if (inner[inner.length - 1] === 'status') return null;
    if (mine !== null && typeof mine === 'object') return null;
    const parent = valueAt(live, inner.slice(0, -1));
    if (parent === null || typeof parent !== 'object') return null;
    absorb.push({ parent: parent as Record<string | number, unknown>, key: inner[inner.length - 1]!, value: theirsValue });
  }
  for (const { parent, key, value } of absorb) {
    if (value === undefined && !Array.isArray(parent)) delete parent[key];
    else parent[key] = value;
  }
  logger.info('contract store: the checkpoint was saved by another process; its changes were taken in before this save', { contractId: contract.id, taken: absorb.length });
  ctx.loadedTrackers.set(contract, freshTracker);
  return freshTracker;
}

function matchesDisk(ctx: StoreWriterContext, id: string, tracker: ContractProgressTracker): boolean {
  // The log this store holds open is written by nobody else.
  if (ctx.writers.get(id)?.log != null && ctx.trackers.get(id) === tracker) return true;
  const dir = contractCheckpointDir(ctx.projectRoot, id);
  const hasBase = existsSync(join(dir, CHECKPOINT_BASE_FILE));
  switch (tracker.layout) {
    case 'progress': return hasBase && sameLogIdentity(tracker.log, logIdentityOf(join(dir, CHECKPOINT_LOG_FILE)));
    case 'single-file': {
      if (hasBase) return false;
      try { return fileObservationIdentity(contractPath(ctx.projectRoot, id)) === tracker.sourceIdentity; } catch { return false; }
    }
    case 'historical': return !hasBase && !existsSync(contractPath(ctx.projectRoot, id));
    case 'none': return !hasBase && !existsSync(contractPath(ctx.projectRoot, id)) && !existsSync(historicalContractPath(ctx.projectRoot, id));
  }
}

/** A whole new base, for a contract with none in the directory format. A log left beside a quarantined base is kept aside. */
function publishBase(ctx: StoreWriterContext, writer: ProgressWriter, contract: Contract, replacesSingleFile: boolean): void {
  const text = serializeContract(contract, ctx.now());
  if (text === null) throw new Error('the contract could not be serialized');
  setAsideLog(ctx, writer, 'orphaned');
  publishInitialContractCheckpoint(writer.dir, basename(CHECKPOINT_BASE_FILE, JSON_SUFFIX), text, () => {});
  // The old single file holds an older schema; the new base holds all of it.
  if (replacesSingleFile) removeFile(contractPath(ctx.projectRoot, contract.id));
  ctx.trackers.set(contract.id, ContractProgressTracker.of(storedContractForm(contract), 'progress'));
  ctx.trackedCopies.add(contract);
  noteSupportedVersion(ctx, join(writer.dir, CHECKPOINT_BASE_FILE));
}

/**
 * Converts a version-6 single file in one step: the file is renamed, byte for
 * byte, to the base of the contract's directory. A crash before the rename
 * leaves the single file; after it, the base. Nothing is left behind.
 */
function moveSingleFile(ctx: StoreWriterContext, id: string, dir: string, tracker: ContractProgressTracker): ContractProgressTracker {
  const single = contractPath(ctx.projectRoot, id), base = join(dir, CHECKPOINT_BASE_FILE);
  const root = contractProgressDir(ctx.projectRoot), rootExisted = existsSync(root);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const writer = ctx.writers.get(id);
  if (writer !== undefined) setAsideLog(ctx, writer, 'orphaned');
  let identity: string | null = null;
  try { identity = fileObservationIdentity(single); } catch { /* gone: another writer moved it */ }
  if (identity === null || identity !== tracker.sourceIdentity) throw new ContractCheckpointStaleError(id);
  renameSync(single, base);
  // The base must be found after a crash before any line is appended beside it.
  for (const path of [dir, root, dirname(single), ...(rootExisted ? [] : [contractsDir(ctx.projectRoot)])]) syncContractDirectory(path);
  ctx.supportedStoredVersions.delete(single);
  noteSupportedVersion(ctx, base);
  const moved = tracker.moved();
  ctx.trackers.set(id, moved);
  return moved;
}

/** A log that does not belong to the base now in the directory is kept beside it under another name, never appended to. */
function setAsideLog(ctx: StoreWriterContext, writer: ProgressWriter, why: 'orphaned' | 'damaged'): void {
  writer.log?.close();
  writer.log = null;
  const path = join(writer.dir, CHECKPOINT_LOG_FILE);
  if (existsSync(path)) renameSync(path, `${path}.${why}-${ctx.now()}`);
}

/** The log, opened on the first append after the lock was taken. */
function openLog(writer: ProgressWriter, durable: boolean): RecordLog<string> {
  if (writer.log !== null) return writer.log;
  const path = join(writer.dir, CHECKPOINT_LOG_FILE);
  const created = !existsSync(path);
  writer.log = openRecordLog<string>(path, { fsync: durable ? 'each' : 'batch', encode: line => line, decode: line => line });
  if (created && durable) syncContractDirectory(writer.dir);
  return writer.log;
}

/**
 * Under the lock no other writer is live: any temp file here is a dead
 * writer's. With `sideFiles`, a side file the state does not name is unused
 * and goes too; that is only true right after a compaction rewrote the log,
 * because until then earlier lines of the log still name the files they
 * replaced, and a replay reads every line.
 */
function clearDirectory(dir: string, tracker: ContractProgressTracker, sideFiles: boolean): void {
  let names: string[];
  try { names = readdirSync(dir); } catch { return; }
  const referenced = tracker.referencedFiles(), unused: string[] = [];
  for (const name of names) {
    if (name.includes('.tmp-')) removeFile(join(dir, name));
    else if (sideFiles && isCheckpointSideFileName(name) && !referenced.has(name)) unused.push(name);
  }
  if (unused.length === 0) return;
  // The lines that stopped naming these files must be on disk before the files go.
  const log = join(dir, CHECKPOINT_LOG_FILE);
  if (existsSync(log)) { const fd = openSync(log, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); } }
  syncContractDirectory(dir);
  for (const name of unused) removeFile(join(dir, name));
}

/** Rewrites the log as one snapshot of what changes (captured inputs are named, not copied): one temp file and one rename. */
function compact(ctx: StoreWriterContext, writer: ProgressWriter, contract: Contract, tracker: ContractProgressTracker, change: ReturnType<ContractProgressTracker['diff']>, at: number, durable: boolean): void {
  const line = tracker.snapshot(contract, change, at, value => storedContractBody(value, contractWithStoredReviewObservations));
  const path = join(writer.dir, CHECKPOINT_LOG_FILE);
  if (tracker.damaged) setAsideLog(ctx, writer, 'damaged');
  else { writer.log?.close(); writer.log = null; }
  writeFileAtomic(path, `${line}\n`, { durable });
  tracker.commitSnapshot(change, Buffer.byteLength(line) + 1);
  tracker.log = logIdentityOf(path);
  // The log is now one snapshot naming only the files the state holds: what no line names can go.
  clearDirectory(writer.dir, tracker, true);
}
