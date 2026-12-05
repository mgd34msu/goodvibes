/**
 * Housekeeping (reaping expired/over-cap terminal contracts, stale temp files,
 * quarantine files, and orphaned idempotency retry keys) for ContractStore.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { reapOwnedAtomicTempFile } from '../utils/atomic-json-store.js';
import { summarizeError } from '../utils/error-display.js';
import { fileObservationIdentity } from '../utils/file-observation.js';
import { logger } from '../utils/logger.js';
import { CHECKPOINT_BASE_FILE, CHECKPOINT_LOG_FILE } from './checkpoint-progress.js';
import { isContractId, isTerminalContractStatus, type Contract } from './types.js';
import { reapQuarantines, type StoreLoaderContext } from './store-loader.js';
import {
  CONTRACT_QUARANTINE_MAX_AGE_MS,
  JSON_SUFFIX,
  MAX_TERMINAL_CONTRACT_FILES,
  QUARANTINE_SUFFIX,
  STALE_TEMP_MAX_AGE_MS,
  TEMP_MARKER,
  TERMINAL_CONTRACT_MAX_AGE_MS,
  contractCheckpointDir,
  contractCheckpointsDir,
  contractIdempotencyDir,
  contractPath,
  contractProgressDir,
  contractsDir,
  historicalContractPath,
  logIdentityOf,
  overCap,
  removeDirectory,
  removeFile,
  storedCheckpointText,
  type ContractReapSummary,
  type DatedFile,
  type EndedContractSummary,
} from './store-paths.js';
import { readContractSnapshot } from './store-serialization.js';

export interface StoreHousekeepingContext extends StoreLoaderContext {
  readonly contracts: Map<string, Contract>;
  readonly notEnded: Map<string, string>;
  endedSummary(contractId: string): EndedContractSummary | undefined;
  recordEnded(contract: Contract): void;
  forgetEnded(contractId: string): number;
}

/**
 * Removes retry-key records whose contract is gone (ended and reaped, or
 * removed), so the directory is bounded like the contracts it points to. A
 * record younger than an hour is kept: it is written before its contract's
 * first checkpoint is published. One listing and one small read per record.
 */
function reapRetryKeys(ctx: StoreHousekeepingContext, now: number): { readonly removed: number; readonly bytes: number } {
  const dir = contractIdempotencyDir(ctx.projectRoot);
  let names: string[];
  try { names = readdirSync(dir); } catch { return { removed: 0, bytes: 0 }; }
  let removed = 0, bytes = 0;
  for (const name of names) {
    if (!name.startsWith('idem-') || !name.endsWith(JSON_SUFFIX)) continue;
    const path = join(dir, name);
    let contractId: unknown;
    // An unreadable record is left: readIdempotentStart names it to the caller that uses its key.
    try { contractId = (JSON.parse(readFileSync(path, 'utf8')) as { readonly contractId?: unknown }).contractId; } catch { continue; }
    if (typeof contractId !== 'string' || !isContractId(contractId)) continue;
    if (ctx.contracts.has(contractId) || ctx.endedSummary(contractId) !== undefined || existsSync(contractCheckpointDir(ctx.projectRoot, contractId))
      || existsSync(contractPath(ctx.projectRoot, contractId)) || existsSync(historicalContractPath(ctx.projectRoot, contractId))) continue;
    try { if (now - statSync(path).mtimeMs < STALE_TEMP_MAX_AGE_MS) continue; } catch { continue; }
    bytes += removeFile(path);
    removed += 1;
  }
  return { removed, bytes };
}

/**
 * Housekeeping: ended contracts past TERMINAL_CONTRACT_MAX_AGE_MS or beyond
 * the newest MAX_TERMINAL_CONTRACT_FILES are removed (native work is kept);
 * native quarantine pairs have a global 30-day / 20-file bound, plus temp
 * files left by a dead writer. A contract that is not terminal (on disk, or
 * held in memory) is never reaped. A reaped contract is also released from memory.
 * Safe to run from two processes at once: a file already gone is success.
 */
export function reapStoreFiles(ctx: StoreHousekeepingContext): ContractReapSummary {
  const empty: ContractReapSummary = {
    terminalExpired: 0, terminalOverCap: 0, quarantineExpired: 0, quarantineOverCap: 0,
    staleTempRemoved: 0, retryKeysRemoved: 0, bytesReclaimed: 0, total: 0, reapedIds: [],
  };
  const entries: { dir: string; entry: string }[] = [];
  for (const dir of [contractCheckpointsDir(ctx.projectRoot), contractsDir(ctx.projectRoot)]) {
    if (!existsSync(dir)) continue;
    try { for (const entry of readdirSync(dir)) entries.push({ dir, entry }); }
    catch (error) { logger.warn('contract store: failed to list the contract directory for housekeeping', { dir, error: summarizeError(error) }); }
  }
  const progressRoot = contractProgressDir(ctx.projectRoot);
  let progressNames: string[] = [];
  try { progressNames = readdirSync(progressRoot).filter(isContractId); } catch { /* no directory checkpoints yet */ }
  const now = ctx.now();
  if (entries.length === 0 && progressNames.length === 0) {
    const keys = reapRetryKeys(ctx, now);
    return { ...empty, retryKeysRemoved: keys.removed, bytesReclaimed: keys.bytes, total: keys.removed };
  }
  const terminal: DatedFile[] = [];
  let staleTempRemoved = 0;
  let bytesReclaimed = 0;
  let progressQuarantineExpired = 0;

  /** Ended-ness and dates come from the small summary; a checkpoint without one is read once and its summary written then. */
  const consider = (id: string, path: string, observe: () => string, readText: () => string): void => {
    const held = ctx.contracts.get(id);
    if (held && !isTerminalContractStatus(held.status)) return;
    let summary = ctx.endedSummary(id);
    if (summary === undefined) {
      // A checkpoint already read as not ended is read again only once it changed.
      let observed: string;
      try { observed = observe(); } catch { return; }
      if (ctx.notEnded.get(path) === observed) return;
      let text: string;
      try { text = readText(); } catch { return; }
      const read = readContractSnapshot(text);
      // A checkpoint that is refused is left for load() to quarantine with its disclosure, not deleted here.
      if ('rejected' in read || !isTerminalContractStatus(read.snapshot.contract.status)) { ctx.notEnded.set(path, observed); return; }
      ctx.notEnded.delete(path);
      ctx.recordEnded(read.snapshot.contract);
      summary = ctx.endedSummary(id);
      if (summary === undefined) return;
    }
    if (summary.durable) return;
    terminal.push({ path, at: summary.completedAt ?? summary.createdAt, id });
  };

  const inDirectory = new Set<string>();
  for (const id of progressNames) {
    const dir = join(progressRoot, id), base = join(dir, CHECKPOINT_BASE_FILE);
    if (!existsSync(base)) {
      // No base: a quarantined one (its archive and log kept for inspection) or a first save that never finished.
      let names: string[], age: number;
      try { names = readdirSync(dir); age = now - statSync(dir).mtimeMs; } catch { continue; }
      const quarantined = names.some(name => name.includes('.corrupt-'));
      if (age <= (quarantined ? CONTRACT_QUARANTINE_MAX_AGE_MS : STALE_TEMP_MAX_AGE_MS)) continue;
      bytesReclaimed += removeDirectory(dir);
      if (quarantined) progressQuarantineExpired += 1; else staleTempRemoved += 1;
      continue;
    }
    inDirectory.add(id);
    const log = join(dir, CHECKPOINT_LOG_FILE);
    consider(id, dir,
      () => `${fileObservationIdentity(base)}|${JSON.stringify(logIdentityOf(log))}`,
      () => storedCheckpointText(ctx.projectRoot, id) ?? '');
  }

  for (const { dir, entry } of entries) {
    const path = join(dir, entry);
    if (entry.includes(TEMP_MARKER)) {
      const marker = entry.indexOf(TEMP_MARKER);
      const id = marker < 0 ? '' : entry.slice(0, marker);
      if (!isContractId(id)) continue;
      const target = `${id}${JSON_SUFFIX}`;
      try {
        const removed = reapOwnedAtomicTempFile(join(dir, target), entry, { now, minimumAgeMs: STALE_TEMP_MAX_AGE_MS });
        if (removed !== undefined) { bytesReclaimed += removed; staleTempRemoved += 1; }
      } catch { /* No proven original directory/writer ownership: preserve it. */ }
      continue;
    }
    // Historical .unrecognized paths have no original-file receipt. Preserve
    // them; a matching suffix and mtime cannot authorize deletion.
    if (entry.endsWith(QUARANTINE_SUFFIX)) continue;
    if (!entry.endsWith(JSON_SUFFIX)) continue;
    const id = entry.slice(0, -JSON_SUFFIX.length);
    // A contract already in its directory is considered once, there.
    if (!isContractId(id) || inDirectory.has(id)) continue;
    consider(id, path, () => fileObservationIdentity(path), () => readFileSync(path, 'utf-8'));
  }

  const reapedIds: string[] = [];
  const reapFile = (file: DatedFile): void => {
    if (file.id === undefined) { bytesReclaimed += removeFile(file.path); return; }
    bytesReclaimed += ctx.forgetEnded(file.id);
    reapedIds.push(file.id);
  };

  const terminalWithinAge = terminal.filter((file) => now - file.at <= TERMINAL_CONTRACT_MAX_AGE_MS);
  const terminalExpired = terminal.length - terminalWithinAge.length;
  terminal.filter((file) => now - file.at > TERMINAL_CONTRACT_MAX_AGE_MS).forEach(reapFile);
  const terminalExcess = overCap(terminalWithinAge, MAX_TERMINAL_CONTRACT_FILES);
  terminalExcess.forEach(reapFile);

  const quarantine = reapQuarantines(ctx, now);
  const quarantineExpired = quarantine.expired + progressQuarantineExpired;
  bytesReclaimed += quarantine.bytesReclaimed;
  // After the terminal pass, so the keys of contracts removed just now go in this pass too.
  const keys = reapRetryKeys(ctx, now);
  bytesReclaimed += keys.bytes;
  const total = terminalExpired + terminalExcess.length + quarantine.reaped + progressQuarantineExpired + staleTempRemoved + keys.removed;
  const summary: ContractReapSummary = {
    terminalExpired,
    terminalOverCap: terminalExcess.length,
    quarantineExpired,
    quarantineOverCap: quarantine.overCap,
    staleTempRemoved,
    retryKeysRemoved: keys.removed,
    bytesReclaimed,
    total,
    reapedIds,
  };
  if (total > 0) {
    const { reapedIds: _ids, ...counts } = summary;
    logger.info('contract store: reclaimed contract files', { directory: contractsDir(ctx.projectRoot), ...counts });
  }
  return summary;
}
