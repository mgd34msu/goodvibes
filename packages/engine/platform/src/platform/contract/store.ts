/**
 * ContractStore: the contract tree in memory and on disk
 * (docs/design/contract-runner.md section 7.1).
 *
 * A checkpoint is a directory, `.goodvibes/contracts/checkpoints-v7/<id>/`: a
 * base written once, a progress log with one line per save holding only what
 * that save changed, and captured inputs set after the base in their own files
 * (checkpoint-progress.ts). A save costs the size of what changed, whatever
 * the contract holds. Version-6 single files in `checkpoints-v6/` are read as
 * before and moved into a directory, unchanged, by one rename on their first
 * save; the original flat directory remains a read fallback for schema1–5 and
 * is never modified. One writer per contract: a save takes a kernel-released
 * lock on the contract, and a process whose copy is older than the disk writes
 * nothing. A native work contract's saves are synced before they return,
 * because its launch claim and semantic decisions must survive a crash. Its
 * admission is not part of the checkpoint: it was written once in its receipt
 * file (durable-admission.ts) and the checkpoint names it by payload revision.
 * The record is validated when it is loaded, not on every save. Unsupported
 * future versions remain where they are and refuse replacement; malformed
 * known versions are quarantined. A last progress line without its newline is
 * a save that never finished: it is ignored, never a reason to quarantine.
 *
 * Ended contracts: when a checkpoint is written with a terminal status, a small
 * summary (id, status, session, dates) is written to `ended/<id>.json`. Start-up
 * and listing read those summaries, not the checkpoints; an ended contract is
 * not held in memory and its full record is loaded on first read and cached up
 * to the retention cap. Ended contracts are kept for TERMINAL_CONTRACT_MAX_AGE_MS
 * and at most MAX_TERMINAL_CONTRACT_FILES, and `remove` deletes one on request.
 * Native work contracts (with a durable admission) belong to their native
 * execution and are neither reaped nor removed here. Quarantine and abandoned
 * temporary files have bounded housekeeping.
 *
 * Modeled on orchestration/persistence.ts.
 */
import { existsSync, readdirSync, unlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Observed } from '@goodvibes/engine/errors';
import { assertSynchronousJudgmentGuard } from '@goodvibes/judgment/decisions';
import type { ContractEvent } from '../../events/contract.js';
import { retainOwnedJson } from '../gate/judgment-input.js';
import { summarizeError } from '../utils/error-display.js';
import { logger } from '../utils/logger.js';
import { CHECKPOINT_BASE_FILE, ContractProgressTracker } from './checkpoint-progress.js';
import { contractCreationPathAbsent, publishInitialContractCheckpoint } from './creation-claim.js';
import { DurableContractAdmissions } from './durable-admission.js';
import { isContractId, isOpaqueContractId, isTerminalContractStatus, type Contract } from './types.js';
import {
  forgetEndedContract,
  listEndedSummaries,
  noteEndedContract,
  readEndedContract,
  readEndedSummary,
  recordEndedContract,
  removeEndedContract,
  type StoreEndedContext,
} from './store-ended.js';
import { reapStoreFiles } from './store-housekeeping.js';
import { assertStoredVersion, loadAvailable, noteSupportedVersion } from './store-loader.js';
import {
  ContractCheckpointStaleError,
  ContractStoreVersionError,
  ContractWriterBusyError,
  DEBOUNCE_MS,
  JSON_SUFFIX,
  QUARANTINE_SUFFIX,
  SWEEP_INTERVAL_MS,
  checkpointDirectoryOccupied,
  contractCheckpointDir,
  contractCheckpointsDir,
  contractIdempotencyDir,
  contractPath,
  contractProgressDir,
  contractsDir,
  historicalContractPath,
  idempotencyFileId,
  readIdempotentStartRecord,
  type ContractCreationReservation,
  type ContractReapSummary,
  type ContractRemoval,
  type ContractStoreOptions,
  type ContractWriteFailure,
  type EndedContractSummary,
  type IdempotentStartRecord,
} from './store-paths.js';
import { releaseWriter, saveContractCheckpoint, type ProgressWriter } from './store-progress-writer.js';
import { readContractSnapshot, serializeContract } from './store-serialization.js';

export {
  CONTRACT_QUARANTINE_MAX_AGE_MS,
  ContractCheckpointStaleError,
  ContractStoreVersionError,
  ContractWriterBusyError,
  MAX_CONTRACT_QUARANTINE_FILES,
  MAX_TERMINAL_CONTRACT_FILES,
  TERMINAL_CONTRACT_MAX_AGE_MS,
  contractCheckpointDir,
  contractCheckpointsDir,
  contractEndedDir,
  contractIdempotencyDir,
  contractIdempotencyLockPath,
  contractLeasePath,
  contractPath,
  contractProgressDir,
  contractProgressLockPath,
  contractsDir,
  idempotencyFileId,
  readIdempotentStartRecord,
  storedCheckpointText,
  type ContractCreationReservation,
  type ContractReapSummary,
  type ContractRemoval,
  type ContractSnapshot,
  type ContractSnapshotRejection,
  type ContractStoreOptions,
  type ContractWriteFailure,
  type EndedContractSummary,
  type IdempotentStartRecord,
} from './store-paths.js';
export {
  HELD_AT_FAILED_STEP_FIELD,
  deserializeContract,
  deserializeOwnedContractCheckpoint,
  readContractSnapshot,
  serializeContract,
  storedContractForm,
} from './store-serialization.js';

interface CreationState {
  readonly reservation: ContractCreationReservation;
  contract?: Contract;
  candidate?: Contract;
}

export class ContractStore {
  readonly projectRoot: string;
  private readonly contracts = new Map<string, Contract>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** One parsed version per actual physical path image, never checkpoint text. */
  private readonly supportedStoredVersions = new Map<string, string>();
  private readonly now: () => number;
  private readonly debounceMs: number;
  private readonly sweepIntervalMs: number;
  private readonly beforeWrite: ((contract?: Contract) => void) | undefined;
  private readonly beforeCreate: ((contractId: string) => void) | undefined;
  private readonly creations = new Map<string, CreationState>();
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  /** Summaries of ended contracts read so far, by id; checked against the directory on each listing. */
  private readonly endedSummaries = new Map<string, EndedContractSummary>();
  /** Checkpoints without a summary that housekeeping read as not ended, by path, with the file identity it read. */
  private readonly notEnded = new Map<string, string>();
  /** Full records of ended contracts read on demand, newest use last; at most MAX_TERMINAL_CONTRACT_FILES. */
  private readonly endedRecords = new Map<string, Contract>();
  private readonly writeFailures = new Map<string, ContractWriteFailure>();
  private readonly onWriteFailure: ContractStoreOptions['onWriteFailure'];
  /** What this store last wrote of each contract it saves: a save writes the difference. */
  private readonly trackers = new Map<string, ContractProgressTracker>();
  /** What each loaded record was on disk when it was read, until that record is saved. */
  private readonly loadedTrackers = new WeakMap<Contract, ContractProgressTracker>();
  /** Live copies this store has read or written: one of these is never compared with a disk image it was not derived from. */
  private readonly trackedCopies = new WeakSet<Contract>();
  /** Copies refused because another writer changed the same parts of their checkpoint; they are never written. */
  private readonly staleCopies = new WeakSet<Contract>();
  private readonly writers = new Map<string, ProgressWriter>();
  private readonly io: StoreEndedContext;
  /** After disposal a save releases its contract's lock at once, so a rebuilt store can take it. */
  private disposed = false;

  constructor(options: ContractStoreOptions) {
    this.onWriteFailure = options.onWriteFailure;
    this.projectRoot = options.projectRoot;
    this.now = options.now ?? Date.now;
    this.debounceMs = options.debounceMs ?? DEBOUNCE_MS;
    this.sweepIntervalMs = options.sweepIntervalMs ?? SWEEP_INTERVAL_MS;
    this.beforeWrite = options.beforeWrite?.bind(options);
    this.beforeCreate = options.beforeCreate?.bind(options);
    this.io = {
      projectRoot: this.projectRoot,
      now: this.now,
      supportedStoredVersions: this.supportedStoredVersions,
      trackers: this.trackers,
      loadedTrackers: this.loadedTrackers,
      trackedCopies: this.trackedCopies,
      staleCopies: this.staleCopies,
      writers: this.writers,
      warnedUnlocked: false,
      contracts: this.contracts,
      timers: this.timers,
      endedSummaries: this.endedSummaries,
      endedRecords: this.endedRecords,
      writeFailures: this.writeFailures,
      cancelPendingWrite: (id) => this.cancelPendingWrite(id),
    };
  }

  /** The live contract, which the runner mutates in place; for an ended contract, its record (read from disk on first use). */
  get(contractId: string): Contract | null {
    const live = this.contracts.get(contractId);
    if (live !== undefined) return live;
    if (!this.endedRecords.has(contractId) && !this.endedSummaries.has(contractId)) return null;
    return this.ended(contractId);
  }

  /** The failure of this contract's most recent checkpoint write, or null when it last succeeded (or never failed). */
  writeFailure(contractId: string): ContractWriteFailure | null {
    return this.writeFailures.get(contractId) ?? null;
  }

  list(): Contract[] {
    return [...this.contracts.values()];
  }

  /** Also used by the runner's first atomic durable-admission checkpoint. */
  prepareCheckpointWrite(contract?: Contract): void {
    const creation = contract ? this.creations.get(contract.id) : undefined;
    if (creation && creation.candidate !== contract) throw new Error('Contract creation belongs to another original');
    assertSynchronousJudgmentGuard(() => this.beforeWrite?.(contract), () => new Error('Contract checkpoint publication requires a synchronous native owner'));
  }

  /**
   * Holds an unused identity in this store before placement awaits or owner
   * spawn hooks. A new id is a fresh 128-bit random number, so no other
   * process can be creating it: the hold is in memory, and whether the name
   * is free on disk is read once here (the checkpoint, an older-layout copy, a
   * quarantine leaf, the admission index). The exclusive link at publication
   * is what keeps an existing checkpoint from ever being replaced.
   */
  reserveCreation(id: string): ContractCreationReservation {
    if (!isContractId(id) || this.creations.has(id) || this.contracts.has(id)) throw new Error('Contract identity is already held');
    assertSynchronousJudgmentGuard(() => this.beforeCreate?.(id), () => new Error('Contract creation requires a synchronous native owner'));
    // Only actual earlier8hex producers could leave unindexed receipts; a caller-named older id is looked up.
    if (!isOpaqueContractId(id) && new DurableContractAdmissions(this.projectRoot).findByContractId(id) !== null) throw new Error('Contract identity is already admitted');
    const occupied = [contractPath(this.projectRoot, id), historicalContractPath(this.projectRoot, id)].some(path => !contractCreationPathAbsent(path) || !contractCreationPathAbsent(path + QUARANTINE_SUFFIX))
      || checkpointDirectoryOccupied(contractCheckpointDir(this.projectRoot, id))
      || !contractCreationPathAbsent(join(contractsDir(this.projectRoot), 'admissions', '.by-contract', `${id}.json`));
    if (occupied) throw new Error('Contract identity became occupied');
    const reservation: ContractCreationReservation = Object.freeze({ id,
      // In memory only: this store still holds the reservation and, once published, the same contract.
      assertCurrent: () => {
        const state = this.creations.get(id);
        if (!state || state.reservation !== reservation) throw new Error('Contract creation reservation has retired');
        if (state.contract && this.contracts.get(id) !== state.contract) throw new Error('Original contract creation owner changed');
      },
      owns: (contract: Contract) => state.contract === contract,
      release: () => {
        if (this.creations.get(id) === state) this.creations.delete(id);
      },
    });
    const state: CreationState = { reservation };
    this.creations.set(id, state);
    return reservation;
  }

  /** First complete checkpoint is exclusive and durable before run registration.
   * Replays/updates keep their separate existing immutable admission boundary. */
  publishCreation(reservation: ContractCreationReservation, contract: Contract): void {
    const state = this.creations.get(contract.id);
    if (!state || state.reservation !== reservation || reservation.id !== contract.id || state.contract) throw new Error('Original contract creation reservation is unavailable');
    reservation.assertCurrent(); state.candidate = contract;
    const original = retainOwnedJson(contract);
    const text = serializeContract(contract, this.now()); if (text === null) throw new Error('Initial contract checkpoint could not be serialized');
    original.assertCurrent(); this.prepareCheckpointWrite(contract); original.assertCurrent(); reservation.assertCurrent();
    // A caller-named admission key keeps its own exclusive index link.
    if (contract.durableAdmission) new DurableContractAdmissions(this.projectRoot).write(contract.durableAdmission, text);
    const dir = contractCheckpointDir(this.projectRoot, contract.id);
    publishInitialContractCheckpoint(dir, basename(CHECKPOINT_BASE_FILE, JSON_SUFFIX), text, reservation.assertCurrent);
    original.assertCurrent();
    this.trackers.set(contract.id, ContractProgressTracker.of(contract, 'progress'));
    this.trackedCopies.add(contract);
    noteSupportedVersion(this.io, join(dir, CHECKPOINT_BASE_FILE));
    state.contract = contract; this.contracts.set(contract.id, contract);
  }

  /** The contract a retry key already started, or undefined. One file read; it survives a restart. */
  readIdempotentStart(scope: string): IdempotentStartRecord | undefined {
    return readIdempotentStartRecord(this.projectRoot, scope);
  }

  /** Records what a retry key started; the name is published exclusively, so the first record stands. */
  recordIdempotentStart(scope: string, record: IdempotentStartRecord): void {
    publishInitialContractCheckpoint(contractIdempotencyDir(this.projectRoot), idempotencyFileId(scope), JSON.stringify(record), () => {});
  }

  /** Drops a retry-key record whose contract no longer exists, so the key can start a new one. */
  forgetIdempotentStart(scope: string): void {
    try { unlinkSync(join(contractIdempotencyDir(this.projectRoot), `${idempotencyFileId(scope)}.json`)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }

  /** Holds a contract in memory and schedules its write. */
  put(contract: Contract): void {
    assertStoredVersion(this.io, contract.id);
    this.endedRecords.delete(contract.id);
    // The newer-format file is gone or replaced: writing may resume.
    if (this.writeFailures.get(contract.id)?.newerFormat) this.writeFailures.delete(contract.id);
    this.contracts.set(contract.id, contract);
    this.scheduleWrite(contract.id);
  }

  /** Holds a contract read from its own file in memory, without writing it back (resume, design 7.2). */
  hold(contract: Contract): void {
    assertStoredVersion(this.io, contract.id);
    this.endedRecords.delete(contract.id);
    this.contracts.set(contract.id, contract);
  }

  /** The envelope for a held contract, for export; null when it is not held. */
  serialize(contractId: string): string | null {
    const contract = this.contracts.get(contractId);
    return contract ? serializeContract(contract, this.now()) : null;
  }

  /**
   * Saves a held contract now: appends what changed since the last save (one
   * write, synced before returning for a native contract). Returns false when
   * it is not held or the save failed; a failed save leaves the checkpoint as
   * it was, and the next save writes the whole difference again.
   */
  write(contractId: string): boolean {
    this.cancelPendingWrite(contractId);
    const contract = this.contracts.get(contractId);
    if (!contract) return false;
    const path = contractCheckpointDir(this.projectRoot, contract.id);
    try {
      // While this store holds the contract's lock and its directory, nothing else can replace what is there.
      if (!this.writers.has(contract.id) || this.trackers.get(contract.id)?.layout !== 'progress') assertStoredVersion(this.io, contract.id);
      this.prepareCheckpointWrite(contract);
      saveContractCheckpoint(this.io, contract);
      this.writeFailures.delete(contract.id);
      recordEndedContract(this.io, contract);
      return true;
    } catch (error) {
      if (error instanceof ContractWriterBusyError || error instanceof ContractCheckpointStaleError) releaseWriter(this.io, contract.id);
      logger.error('contract store: write failed', { path, error: summarizeError(error) });
      const failure: ContractWriteFailure = {
        at: this.now(),
        message: error instanceof ContractStoreVersionError ? error.message : `The checkpoint could not be written: ${summarizeError(error)}`,
        newerFormat: error instanceof ContractStoreVersionError,
      };
      this.writeFailures.set(contract.id, failure);
      try { this.onWriteFailure?.(contract.id, failure); }
      catch (callbackError) { logger.warn('contract store: write-failure listener threw', { error: summarizeError(callbackError) }); }
      return false;
    } finally {
      if (this.disposed) releaseWriter(this.io, contractId);
    }
  }

  /** The summary of an ended contract, or undefined when the store has none (running, unknown, or written before summaries). */
  endedSummary(contractId: string): EndedContractSummary | undefined {
    return readEndedSummary(this.io, contractId);
  }

  /** Every ended contract's summary, from the summary directory (one listing; a file is read once per process). */
  listEnded(): EndedContractSummary[] {
    return listEndedSummaries(this.io);
  }

  /** Records that a held contract ended and is written: it leaves memory, and is read back from disk when asked for. */
  noteEnded(contract: Contract): void {
    noteEndedContract(this.io, contract);
  }

  /** An ended contract's full record, read from its checkpoint on first use; not held with the live contracts. */
  ended(contractId: string): Contract | null {
    return readEndedContract(this.io, contractId);
  }

  /**
   * Deletes an ended contract: its checkpoint (current and older layout), its
   * summary and its run claim. A running contract is refused (`not-ended`), and
   * so is native work (`native`), which its native execution owns.
   */
  remove(contractId: string): ContractRemoval {
    return removeEndedContract(this.io, contractId);
  }

  /** Writes the contract after the debounce; a later call for the same contract restarts the wait. */
  scheduleWrite(contractId: string): void {
    this.cancelPendingWrite(contractId);
    // A newer build's file is never overwritten; retrying on every event only repeats the refusal.
    if (this.writeFailures.get(contractId)?.newerFormat) return;
    // Likewise a copy refused as stale: its failure is recorded once and it is never written.
    const live = this.contracts.get(contractId);
    if (live !== undefined && this.staleCopies.has(live)) return;
    const timer = setTimeout(() => {
      this.timers.delete(contractId);
      this.write(contractId);
    }, this.debounceMs);
    timer.unref?.();
    this.timers.set(contractId, timer);
  }

  /** Writes every contract with a pending write now. */
  flush(): void {
    for (const contractId of [...this.timers.keys()]) this.write(contractId);
  }

  /**
   * Reads a contract's file, as an observed read: `present` with the contract,
   * `absent` when no file is there, `failed` when the file was refused
   * (unparseable, not an envelope, malformed, another id, or unbound authority
   * metadata), naming the quarantine path. A refused file is never "no
   * contract": a resume must not start it again from its admission. A newer
   * schema throws and stays at its original path. Does not hold the contract.
   */
  load(contractId: string): Observed<Contract> {
    // A checkpoint name appears only once its bytes are complete (staged file, exclusive link).
    return loadAvailable(this.io, contractId);
  }

  /** Ids with a contract file on disk, after a housekeeping pass, so a reaped id is never handed back. */
  listStoredIds(): string[] {
    this.reap();
    const ids = new Set<string>();
    for (const dir of [contractProgressDir(this.projectRoot), contractCheckpointsDir(this.projectRoot), contractsDir(this.projectRoot)]) {
      if (!existsSync(dir)) continue;
      try {
        for (const entry of readdirSync(dir)) {
          // A checkpoint directory is named by its id; a single file by its id and `.json`.
          const id = entry.endsWith(JSON_SUFFIX) ? entry.slice(0, -JSON_SUFFIX.length) : entry;
          if (isContractId(id)) ids.add(id);
        }
      } catch (error) {
        logger.warn('contract store: failed to list the contract directory', { dir, error: summarizeError(error) });
      }
    }
    return [...ids];
  }

  /**
   * Imports a serialized contract. Refuses (returns false) when the snapshot
   * is refused, or when the contract it would replace, held or on disk, is not
   * terminal, unless `force`. Otherwise the contract is held and written at
   * once, before anything else (a zombie check, a reap) can look for it, so a
   * consumer resolving it from an event finds it.
   */
  importContract(snapshotJson: string, force = false): boolean {
    const read = readContractSnapshot(snapshotJson);
    if ('rejected' in read) {
      logger.warn('contract store: import refused, snapshot not accepted', { reason: read.rejected });
      return false;
    }
    const contract = read.snapshot.contract;
    try { assertStoredVersion(this.io, contract.id); } catch { return false; }
    try { if (new DurableContractAdmissions(this.projectRoot).findByContractId(contract.id) !== null) return false; }
    catch { return false; }
    const held = this.contracts.get(contract.id);
    const stored = held === undefined ? this.load(contract.id) : undefined;
    // A refused checkpoint was already quarantined, preserved for inspection: the import replaces nothing.
    const existing = held ?? (stored?.kind === 'present' ? stored.value : null);
    // An imported snapshot must never create/replace a native admission or strip its restart guard.
    if (contract.durableAdmission !== undefined || existing?.durableAdmission !== undefined) return false;
    if (existing && !isTerminalContractStatus(existing.status) && !force) {
      logger.warn('contract store: import refused, the existing contract is not terminal; pass force to overwrite', {
        contractId: contract.id,
        existingStatus: existing.status,
      });
      return false;
    }
    this.contracts.set(contract.id, contract);
    if (!this.write(contract.id)) {
      if (existing) {
        this.contracts.set(contract.id, existing);
        this.scheduleWrite(contract.id);
      } else this.contracts.delete(contract.id);
      return false;
    }
    logger.info('contract store: contract imported', {
      contractId: contract.id,
      status: contract.status,
      overwroteExisting: existing !== null,
    });
    return true;
  }

  /**
   * Housekeeping: ended contracts past TERMINAL_CONTRACT_MAX_AGE_MS or beyond
   * the newest MAX_TERMINAL_CONTRACT_FILES are removed (native work is kept);
   * native quarantine pairs have a global 30-day / 20-file bound, plus temp
   * files left by a dead writer. A contract that is not terminal (on disk, or
   * held in memory) is never reaped. A reaped contract is also released from memory.
   * Safe to run from two processes at once: a file already gone is success.
   */
  reap(): ContractReapSummary {
    return reapStoreFiles({
      ...this.io,
      contracts: this.contracts,
      notEnded: this.notEnded,
      endedSummary: (id) => readEndedSummary(this.io, id),
      recordEnded: (contract) => recordEndedContract(this.io, contract),
      forgetEnded: (id) => forgetEndedContract(this.io, id),
    });
  }

  /**
   * Writes a contract 250 ms after each of its events (debounced per
   * contract) and runs housekeeping on an unref'd interval. Returns a detach
   * function that stops both and writes anything still pending.
   */
  attach(subscribe: (listener: (event: ContractEvent) => void) => () => void): () => void {
    this.disposed = false;
    const unsubscribe = subscribe((event) => {
      if (event.contractId === undefined) return;
      // A late event of an ended contract (its result published as it ended) is written like any other.
      const ended = this.endedRecords.get(event.contractId);
      if (ended !== undefined && !this.contracts.has(event.contractId)) { this.endedRecords.delete(event.contractId); this.contracts.set(event.contractId, ended); }
      if (this.contracts.has(event.contractId)) this.scheduleWrite(event.contractId);
    });
    if (this.sweepIntervalMs > 0 && this.sweepTimer === null) {
      this.sweepTimer = setInterval(() => this.reap(), this.sweepIntervalMs);
      this.sweepTimer.unref?.();
    }
    return () => {
      unsubscribe();
      this.dispose();
    };
  }

  /** Writes anything pending, closes the progress logs, gives up the contracts' locks and stops the housekeeping timer. */
  dispose(): void {
    this.flush();
    for (const id of [...this.writers.keys()]) releaseWriter(this.io, id);
    this.disposed = true;
    if (this.sweepTimer !== null) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  private cancelPendingWrite(contractId: string): void {
    const timer = this.timers.get(contractId);
    if (timer !== undefined) clearTimeout(timer);
    this.timers.delete(contractId);
  }
}
