/**
 * Store path conventions, constants, error types, snapshot types, and filesystem helpers.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { summarizeError } from '../utils/error-display.js';
import { logger } from '../utils/logger.js';
import { assembleCheckpoint, CHECKPOINT_BASE_FILE, readCheckpointLog, type LogIdentity } from './checkpoint-progress.js';
import { isContractId, isTerminalContractStatus, type Contract } from './types.js';

export const DEBOUNCE_MS = 250;
/** Ended contracts kept per project; the oldest beyond this are removed. */
export const MAX_TERMINAL_CONTRACT_FILES = 100;
/** Age past which an ended contract is removed, from its completion (or last write): thirty days. */
export const TERMINAL_CONTRACT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** Quarantine files are forensic, so they outlive terminal contracts: a month. */
export const CONTRACT_QUARANTINE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** A crash loop can mint one quarantine file per start, so the age bound alone is not a bound. Newest are kept. */
export const MAX_CONTRACT_QUARANTINE_FILES = 20;
/** A temp file older than this is litter from a dead writer, not a write in flight. */
export const STALE_TEMP_MAX_AGE_MS = 60 * 60 * 1000;
/** Periodic housekeeping while a writer is attached: reaping must not be startup-only for a long-lived daemon. */
export const SWEEP_INTERVAL_MS = 60 * 60 * 1000;

export const QUARANTINE_SUFFIX = '.unrecognized';
export const JSON_SUFFIX = '.json';
export const TEMP_MARKER = '.json.tmp-';

/** The on-disk envelope. */
export interface ContractSnapshot {
  readonly schemaVersion: number;
  readonly writtenAt: number;
  readonly contract: Contract;
}

/** A newer checkpoint remains at its original path and must never look absent. */
export class ContractStoreVersionError extends Error {
  override readonly name = 'ContractStoreVersionError';
  constructor(readonly contractId: string) {
    super(`Contract ${contractId} uses a newer checkpoint format. Run a compatible GoodVibes build before loading or replacing it.`);
  }
}

/** Another writer holds this contract's checkpoint. */
export class ContractWriterBusyError extends Error {
  override readonly name = 'ContractWriterBusyError';
  constructor(readonly contractId: string) {
    super(`Contract ${contractId} is being saved by another GoodVibes process (or another contract store in this one); this one wrote nothing, so that writer's checkpoint stands. Let that process finish the contract, or stop it and resume the contract here.`);
  }
}

/** The checkpoint changed on disk after this process read it, in parts this process also changed (or it is gone). */
export class ContractCheckpointStaleError extends Error {
  override readonly name = 'ContractCheckpointStaleError';
  constructor(readonly contractId: string) {
    super(`Contract ${contractId} was saved by another process after this one read it, changing what this one changed too; this one wrote nothing and writes nothing more, so that save stands. Restart this process to read the contract again before continuing it here.`);
  }
}

/** What listing and start-up need of an ended contract, without its checkpoint. */
export interface EndedContractSummary {
  readonly version: 1;
  readonly id: string;
  readonly status: Contract['status'];
  readonly sessionId: string;
  /** The contract's owning principal, so the operator surface filters a listing without reading the checkpoint. */
  readonly ownerPrincipalId?: string | undefined;
  readonly createdAt: number;
  readonly completedAt?: number | undefined;
  readonly failureKind?: Contract['failureKind'] | undefined;
  /** A native work contract: kept for its native execution, never reaped or removed here. */
  readonly durable: boolean;
}

/** Why `remove` did not remove a contract. */
export type ContractRemoval = 'removed' | 'not-found' | 'not-ended' | 'native';

/** What a retry key started: the contract, and the canonical request it was sent with. */
export interface IdempotentStartRecord {
  readonly contractId: string;
  /** Canonical form of the start request (sorted keys), so a retry with its fields in another order matches. */
  readonly fingerprint: string;
}

export type ContractSnapshotRejection = 'unparseable' | 'not-an-envelope' | 'future-version' | 'invalid-contract';

/** What one housekeeping pass reclaimed. Counts and bytes only; contract contents are never logged. */
export interface ContractReapSummary {
  readonly terminalExpired: number;
  readonly terminalOverCap: number;
  readonly quarantineExpired: number;
  readonly quarantineOverCap: number;
  readonly staleTempRemoved: number;
  /** Retry-key records (contracts.start Idempotency-Key) whose contract no longer exists. */
  readonly retryKeysRemoved: number;
  readonly bytesReclaimed: number;
  readonly total: number;
  /** Ids of the terminal contracts whose files were removed. */
  readonly reapedIds: readonly string[];
}

export interface ContractStoreOptions {
  readonly projectRoot: string;
  /** Actual installed native owner; declare its reader floor before writes. */
  readonly beforeWrite?: ((contract?: Contract) => void) | undefined;
  /** Original native constructor declares new ID readers before creation effects. */
  readonly beforeCreate?: ((contractId: string) => void) | undefined;
  /** Clock seam for tests. */
  readonly now?: (() => number) | undefined;
  /** Debounce for event-triggered writes; defaults to 250 ms. */
  readonly debounceMs?: number | undefined;
  /** Housekeeping interval while attached; 0 turns the timer off. Defaults to an hour. */
  readonly sweepIntervalMs?: number | undefined;
  /**
   * Called when a checkpoint write fails, with the contract and a plain
   * statement of why. The write has no caller to throw to when it runs from the
   * debounce timer or a flush, so this is where a failure becomes visible.
   */
  readonly onWriteFailure?: ((contractId: string, failure: ContractWriteFailure) => void) | undefined;
}

/** The last checkpoint write that failed for a contract, until a write succeeds. */
export interface ContractWriteFailure {
  readonly at: number;
  readonly message: string;
  /** The file was written by a newer build; writes stop until that file changes. */
  readonly newerFormat: boolean;
}

export interface ContractCreationReservation {
  readonly id: string;
  assertCurrent(): void;
  owns(contract: Contract): boolean;
  release(): void;
}

export interface DatedFile {
  readonly path: string;
  readonly at: number;
  readonly id?: string | undefined;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isEndedSummary(value: unknown, id: string): value is EndedContractSummary {
  if (!isRecord(value)) return false;
  return value['version'] === 1 && value['id'] === id && typeof value['status'] === 'string' && isTerminalContractStatus(value['status'] as Contract['status'])
    && typeof value['sessionId'] === 'string' && typeof value['createdAt'] === 'number' && typeof value['durable'] === 'boolean'
    && (value['completedAt'] === undefined || typeof value['completedAt'] === 'number')
    && (value['ownerPrincipalId'] === undefined || typeof value['ownerPrincipalId'] === 'string');
}

/** Original contract authority root. Durable admission keys and leases never move. */
export function contractsDir(projectRoot: string): string {
  return join(projectRoot, '.goodvibes', 'contracts');
}

/** Where the summary of each ended contract lives: one small file per contract. */
export function contractEndedDir(projectRoot: string): string {
  return join(contractsDir(projectRoot), 'ended');
}

/** Where the run claim for one contract lives (contract/lease.ts). Outside the checkpoint files, so no contract listing sees it. */
export function contractLeasePath(projectRoot: string, contractId: string): string {
  return join(contractsDir(projectRoot), '.leases', `${contractId}.writer.sqlite`);
}

/** Where contracts.start records a caller's retry key, one small file per (principal, key). */
export function contractIdempotencyDir(projectRoot: string): string {
  return join(contractsDir(projectRoot), 'idempotency');
}

/** The file name for a retry scope: a digest, so a caller's key never becomes a path. */
export function idempotencyFileId(scope: string): string {
  return `idem-${createHash('sha256').update(scope).digest('hex')}`;
}

/**
 * The contract a retry key already started in `projectRoot`, or undefined: one
 * file read, kept across restarts. Read by the store under the key's lock, and
 * by the dispatch adapter before it creates a session for a keyed dispatch.
 */
export function readIdempotentStartRecord(projectRoot: string, scope: string): IdempotentStartRecord | undefined {
  const path = join(contractIdempotencyDir(projectRoot), `${idempotencyFileId(scope)}.json`);
  let text: string;
  try { text = readFileSync(path, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  const parsed = JSON.parse(text) as Partial<IdempotentStartRecord>;
  if (typeof parsed.contractId !== 'string' || typeof parsed.fingerprint !== 'string') throw new Error(`The retry-key record ${path} is not readable; remove it to start a new contract with that key.`);
  return { contractId: parsed.contractId, fingerprint: parsed.fingerprint };
}

/**
 * The kernel-released lock a start holds on its retry key, from reading the key's record until the started
 * contract's first checkpoint is published: a second process with the same key waits and then finds that contract.
 * Keys share 256 lock files by the first byte of their digest, so the lock files stay bounded (a lock file is never
 * removed); two different keys wait on each other only when they share that byte.
 */
export function contractIdempotencyLockPath(projectRoot: string, scope: string): string {
  return join(contractsDir(projectRoot), '.leases', `${idempotencyFileId(scope).slice(0, 'idem-'.length + 2)}.start.sqlite`);
}

/** The current writer namespace, isolated from schema1–5 readers' flat scans. */
export function contractCheckpointsDir(projectRoot: string): string {
  return join(contractsDir(projectRoot), 'checkpoints-v6');
}

/** Where this build keeps checkpoints: one directory per contract. Builds that read only single files never look here. */
export function contractProgressDir(projectRoot: string): string {
  return join(contractsDir(projectRoot), 'checkpoints-v7');
}

/** A contract's checkpoint directory (base, progress log, captured inputs). Accepts only a contract id. */
export function contractCheckpointDir(projectRoot: string, contractId: string): string {
  if (!isContractId(contractId)) throw new Error(`Not a contract id: ${JSON.stringify(contractId)}`);
  return join(contractProgressDir(projectRoot), contractId);
}

/** The kernel-released lock a store holds while it writes a contract's checkpoint, so two writers never append to one log. */
export function contractProgressLockPath(projectRoot: string, contractId: string): string {
  return join(contractsDir(projectRoot), '.leases', `${contractId}.progress.sqlite`);
}

/** The version-6 single-file checkpoint path: read, and moved into the contract's directory on its first save. Accepts only an actual current or historical contract ID, so no id can name a path outside the directory. */
export function contractPath(projectRoot: string, contractId: string): string {
  if (!isContractId(contractId)) throw new Error(`Not a contract id: ${JSON.stringify(contractId)}`);
  return join(contractCheckpointsDir(projectRoot), `${contractId}${JSON_SUFFIX}`);
}

/** Compatibility lookup only. New writers never modify these checkpoints. */
export function historicalContractPath(projectRoot: string, contractId: string): string {
  if (!isContractId(contractId)) throw new Error(`Not a contract id: ${JSON.stringify(contractId)}`);
  return join(contractsDir(projectRoot), `${contractId}${JSON_SUFFIX}`);
}

/**
 * A contract's saved checkpoint as one version-6 envelope text (in the
 * directory format, the base with its progress applied), or null when none is
 * saved. For export and inspection: it carries no native provenance.
 */
export function storedCheckpointText(projectRoot: string, contractId: string): string | null {
  const dir = contractCheckpointDir(projectRoot, contractId), base = join(dir, CHECKPOINT_BASE_FILE);
  for (const path of [base, contractPath(projectRoot, contractId), historicalContractPath(projectRoot, contractId)]) {
    let text: string;
    try { text = readFileSync(path, 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    return path === base ? assembleCheckpoint(dir, text, readCheckpointLog(dir)?.bytes ?? null).text : text;
  }
  return null;
}

/** Removes a file, treating a file already gone as success. Returns the bytes freed. */
export function removeFile(path: string): number {
  let size = 0;
  try {
    size = statSync(path).size;
  } catch {
    return 0;
  }
  try {
    unlinkSync(path);
    return size;
  } catch (error) {
    if ((error as { code?: string }).code !== 'ENOENT') {
      logger.warn('contract store: failed to remove a file during housekeeping', { path, error: summarizeError(error) });
    }
    return 0;
  }
}

/** A checkpoint directory holding anything (a base, a log, a quarantined base) names a contract; an empty one left by a failed first save does not. */
export function checkpointDirectoryOccupied(dir: string): boolean {
  try { return readdirSync(dir).length > 0; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}

/** Removes a directory and everything in it. Returns the bytes freed. */
export function removeDirectory(path: string): number {
  let size = 0;
  try { for (const name of readdirSync(path)) { try { size += statSync(join(path, name)).size; } catch { /* already gone */ } } }
  catch { return 0; }
  try { rmSync(path, { recursive: true, force: true }); return size; }
  catch (error) {
    logger.warn('contract store: failed to remove a directory during housekeeping', { path, error: summarizeError(error) });
    return 0;
  }
}

export function logIdentityOf(path: string): LogIdentity | null {
  try { const stat = statSync(path); return { ino: stat.ino, size: stat.size }; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}

export function sameLogIdentity(left: LogIdentity | null, right: LogIdentity | null): boolean {
  return left === null || right === null ? left === right : left.ino === right.ino && left.size === right.size;
}

/** Keeps the newest `cap` files; returns the rest, oldest first. */
export function overCap(files: readonly DatedFile[], cap: number): DatedFile[] {
  if (files.length <= cap) return [];
  return [...files].sort((a, b) => a.at - b.at).slice(0, files.length - cap);
}
