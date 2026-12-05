/**
 * Ended-contract summary persistence, bounded LRU cache, and contract removal for ContractStore.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { removeWorkstreamSnapshots } from '../orchestration/persistence.js';
import { writeFileAtomic } from '../utils/atomic-json-store.js';
import { summarizeError } from '../utils/error-display.js';
import { logger } from '../utils/logger.js';
import { CHECKPOINT_BASE_FILE } from './checkpoint-progress.js';
import { isContractId, isTerminalContractStatus, type Contract } from './types.js';
import { loadAvailable } from './store-loader.js';
import {
  JSON_SUFFIX,
  MAX_TERMINAL_CONTRACT_FILES,
  contractCheckpointDir,
  contractEndedDir,
  contractLeasePath,
  contractPath,
  contractProgressLockPath,
  historicalContractPath,
  isEndedSummary,
  removeDirectory,
  removeFile,
  type ContractRemoval,
  type ContractWriteFailure,
  type EndedContractSummary,
} from './store-paths.js';
import { releaseWriter, type StoreWriterContext } from './store-progress-writer.js';

export interface StoreEndedContext extends StoreWriterContext {
  readonly contracts: Map<string, Contract>;
  readonly timers: Map<string, ReturnType<typeof setTimeout>>;
  readonly endedSummaries: Map<string, EndedContractSummary>;
  readonly endedRecords: Map<string, Contract>;
  readonly writeFailures: Map<string, ContractWriteFailure>;
  cancelPendingWrite(contractId: string): void;
}

/** Keeps the ended summary in step with a contract just written: written when it ended, removed when it is running again. */
export function recordEndedContract(ctx: StoreEndedContext, contract: Contract): void {
  const path = join(contractEndedDir(ctx.projectRoot), `${contract.id}${JSON_SUFFIX}`);
  try {
    if (!isTerminalContractStatus(contract.status)) {
      if (ctx.endedSummaries.delete(contract.id) || existsSync(path)) removeFile(path);
      return;
    }
    const summary: EndedContractSummary = { version: 1, id: contract.id, status: contract.status, sessionId: contract.sessionId,
      ...(contract.ownerPrincipalId === undefined ? {} : { ownerPrincipalId: contract.ownerPrincipalId }),
      createdAt: contract.createdAt, ...(contract.completedAt === undefined ? {} : { completedAt: contract.completedAt }),
      ...(contract.failureKind === undefined ? {} : { failureKind: contract.failureKind }), durable: contract.durableAdmission !== undefined };
    writeFileAtomic(path, JSON.stringify(summary));
    ctx.endedSummaries.set(contract.id, summary);
    // A record read earlier is replaced by this write (an import over an ended contract).
    if (ctx.endedRecords.get(contract.id) !== contract) ctx.endedRecords.delete(contract.id);
  } catch (error) {
    // The checkpoint itself is written; without its summary the contract is read from the checkpoint instead.
    logger.warn('contract store: the ended-contract summary was not written', { contractId: contract.id, error: summarizeError(error) });
  }
}

/** Drops an ended record from memory with what was known of its last save (a later save reads the disk back). */
export function evictEndedRecord(ctx: StoreEndedContext, contractId: string): void {
  ctx.endedRecords.delete(contractId);
  if (!ctx.contracts.has(contractId)) ctx.trackers.delete(contractId);
}

/** The summary of an ended contract, or undefined when the store has none (running, unknown, or written before summaries). */
export function readEndedSummary(ctx: StoreEndedContext, contractId: string): EndedContractSummary | undefined {
  const known = ctx.endedSummaries.get(contractId);
  if (known !== undefined) return known;
  if (!isContractId(contractId)) return undefined;
  let value: unknown;
  try { value = JSON.parse(readFileSync(join(contractEndedDir(ctx.projectRoot), `${contractId}${JSON_SUFFIX}`), 'utf8')); }
  catch { return undefined; }
  if (!isEndedSummary(value, contractId)) return undefined;
  // 3.5.0 reads the daemon's Work stopped at a failed step as failed (storedContractForm) and, after a rollback, writes
  // its ended summary. This version reads the checkpoint back at that step: the summary is not true here, and goes.
  if (value.status === 'failed' && value.durable === true) {
    const stored = loadAvailable(ctx, contractId);
    if (stored.kind === 'present' && !isTerminalContractStatus(stored.value.status)) {
      removeFile(join(contractEndedDir(ctx.projectRoot), `${contractId}${JSON_SUFFIX}`));
      return undefined;
    }
  }
  ctx.endedSummaries.set(contractId, value);
  return value;
}

/** Every ended contract's summary, from the summary directory (one listing; a file is read once per process). */
export function listEndedSummaries(ctx: StoreEndedContext): EndedContractSummary[] {
  const dir = contractEndedDir(ctx.projectRoot);
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  const presentIds = new Set<string>();
  const summaries: EndedContractSummary[] = [];
  for (const name of names) {
    if (!name.endsWith(JSON_SUFFIX)) continue;
    const id = name.slice(0, -JSON_SUFFIX.length);
    presentIds.add(id);
    const summary = readEndedSummary(ctx, id);
    if (summary !== undefined) summaries.push(summary);
  }
  // Another process removed some: forget them here too.
  for (const id of [...ctx.endedSummaries.keys()]) if (!presentIds.has(id)) { ctx.endedSummaries.delete(id); evictEndedRecord(ctx, id); }
  return summaries;
}

/** Records that a held contract ended and is written: it leaves memory, and is read back from disk when asked for. */
export function noteEndedContract(ctx: StoreEndedContext, contract: Contract): void {
  if (!isTerminalContractStatus(contract.status)) return;
  if (readEndedSummary(ctx, contract.id) === undefined) recordEndedContract(ctx, contract);
  if (ctx.contracts.get(contract.id) !== contract || ctx.timers.has(contract.id)) return;
  ctx.contracts.delete(contract.id);
  // Its lock goes; what was written stays known while the record is kept, so a late event saves only its difference.
  releaseWriter(ctx, contract.id);
  // Kept among the recently read ended records, so a read right after the end needs no disk read.
  if (ctx.endedRecords.size >= MAX_TERMINAL_CONTRACT_FILES) evictEndedRecord(ctx, ctx.endedRecords.keys().next().value!);
  ctx.endedRecords.set(contract.id, contract);
}

/** An ended contract's full record, read from its checkpoint on first use; not held with the live contracts. */
export function readEndedContract(ctx: StoreEndedContext, contractId: string): Contract | null {
  const cached = ctx.endedRecords.get(contractId);
  if (cached !== undefined) { ctx.endedRecords.delete(contractId); ctx.endedRecords.set(contractId, cached); return cached; }
  let contract: Contract | null;
  try {
    const read = loadAvailable(ctx, contractId);
    contract = read.kind === 'present' ? read.value : null;
  } catch { return null; }
  if (contract === null || !isTerminalContractStatus(contract.status)) return null;
  if (ctx.endedRecords.size >= MAX_TERMINAL_CONTRACT_FILES) evictEndedRecord(ctx, ctx.endedRecords.keys().next().value!);
  ctx.endedRecords.set(contractId, contract);
  return contract;
}

/** Removes every file and memory of one ended contract. Returns the bytes freed. */
export function forgetEndedContract(ctx: StoreEndedContext, contractId: string): number {
  ctx.cancelPendingWrite(contractId);
  releaseWriter(ctx, contractId);
  ctx.trackers.delete(contractId);
  let freed = removeDirectory(contractCheckpointDir(ctx.projectRoot, contractId))
    + removeFile(contractPath(ctx.projectRoot, contractId)) + removeFile(historicalContractPath(ctx.projectRoot, contractId))
    + removeFile(join(contractEndedDir(ctx.projectRoot), `${contractId}${JSON_SUFFIX}`));
  for (const lease of [contractLeasePath(ctx.projectRoot, contractId), contractProgressLockPath(ctx.projectRoot, contractId)]) {
    for (const path of [lease, `${lease}-journal`, `${lease}-wal`, `${lease}-shm`]) freed += removeFile(path);
  }
  // The contract's workstream snapshots (one per group) go with it.
  freed += removeWorkstreamSnapshots({ root: ctx.projectRoot, namespace: contractId });
  ctx.contracts.delete(contractId); ctx.endedRecords.delete(contractId); ctx.endedSummaries.delete(contractId);
  ctx.writeFailures.delete(contractId);
  ctx.supportedStoredVersions.delete(contractPath(ctx.projectRoot, contractId));
  ctx.supportedStoredVersions.delete(historicalContractPath(ctx.projectRoot, contractId));
  ctx.supportedStoredVersions.delete(join(contractCheckpointDir(ctx.projectRoot, contractId), CHECKPOINT_BASE_FILE));
  return freed;
}

/**
 * Deletes an ended contract: its checkpoint (current and older layout), its
 * summary and its run claim. A running contract is refused (`not-ended`), and
 * so is native work (`native`), which its native execution owns.
 */
export function removeEndedContract(ctx: StoreEndedContext, contractId: string): ContractRemoval {
  if (!isContractId(contractId)) return 'not-found';
  const held = ctx.contracts.get(contractId);
  if (held !== undefined && !isTerminalContractStatus(held.status)) return 'not-ended';
  const contract = held ?? readEndedContract(ctx, contractId);
  if (contract === null) {
    if (readEndedSummary(ctx, contractId) === undefined) {
      // `ended` answers null for a checkpoint that has not ended too (one another
      // process runs, or one waiting for the owner): that is refused by name, not
      // reported as missing.
      let read: ReturnType<typeof loadAvailable> | undefined;
      try { read = loadAvailable(ctx, contractId); } catch { /* unreadable: left for load() to report */ }
      return read?.kind === 'present' ? 'not-ended' : 'not-found';
    }
  } else {
    if (!isTerminalContractStatus(contract.status)) return 'not-ended';
    if (contract.durableAdmission !== undefined) return 'native';
  }
  forgetEndedContract(ctx, contractId);
  return 'removed';
}
