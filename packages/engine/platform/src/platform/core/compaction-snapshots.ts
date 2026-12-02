/**
 * compaction-snapshots.ts
 *
 * Bounded pre-compaction conversation snapshot store.
 *
 * Right before any compaction replaces the live conversation messages, the host
 * captures a full `ConversationManager.toJSON()` payload plus session lineage
 * here so the person (or a caller) can inspect and restore pre-compaction state
 * instead of treating compaction as a one-way door.
 *
 * When a snapshot directory is configured (beside `sessions/` and `rewind-undo/`),
 * snapshots are also written atomically to `<dir>/<snapshotId>.json` (mode 0600)
 * and bounded to `MAX_COMPACTION_SNAPSHOTS` files so rollback even survives a
 * process restart without unbounded disk growth.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { logger } from '../utils/logger.js';

/** Maximum snapshots retained across the store (oldest pruned first). */
export const MAX_COMPACTION_SNAPSHOTS = 32;

const SNAPSHOT_ID_RE = /^cmp_[a-z0-9]+_[a-z0-9]+$/;

export interface CompactionSnapshotLineage {
  readonly originalTask: string | null;
  readonly entries: readonly string[];
}

export interface CompactionSnapshot {
  readonly snapshotId: string;
  readonly sessionId: string;
  readonly timestamp: number;
  readonly trigger: 'auto' | 'manual';
  readonly strategy: string;
  readonly messagesBefore: number;
  readonly messagesAfter: number;
  readonly tokensBeforeEstimate: number;
  readonly tokensAfterEstimate: number;
  /** Serialized `ConversationManager.toJSON()` captured immediately before compaction. */
  readonly before: Record<string, unknown>;
  readonly lineage?: CompactionSnapshotLineage | undefined;
}

export type NewCompactionSnapshot = Omit<CompactionSnapshot, 'snapshotId'>;

const snapshots = new Map<string, CompactionSnapshot>();
let snapshotDir: string | undefined;
let sequence = 0;

function generateSnapshotId(timestamp: number): string {
  sequence = (sequence + 1) % 1_679_616;
  const timePart = Math.max(0, Math.floor(timestamp)).toString(36).padStart(9, '0');
  const seqPart = `${sequence.toString(36).padStart(3, '0')}${Math.random().toString(36).slice(2, 6).padEnd(4, '0')}`;
  return `cmp_${timePart}_${seqPart}`;
}

function isValidSnapshot(value: unknown): value is CompactionSnapshot {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  if (typeof v.snapshotId !== 'string' || !SNAPSHOT_ID_RE.test(v.snapshotId)) return false;
  if (typeof v.sessionId !== 'string' || typeof v.timestamp !== 'number') return false;
  if (v.trigger !== 'auto' && v.trigger !== 'manual') return false;
  if (typeof v.strategy !== 'string') return false;
  if (typeof v.before !== 'object' || v.before === null) return false;
  const before = v.before as Record<string, unknown>;
  return Array.isArray(before.messages);
}

function hydrateFromDisk(): void {
  if (!snapshotDir || !existsSync(snapshotDir)) return;
  try {
    const files = readdirSync(snapshotDir)
      .filter((name) => name.endsWith('.json') && SNAPSHOT_ID_RE.test(name.slice(0, -5)))
      .sort();
    for (const file of files) {
      const id = file.slice(0, -5);
      if (snapshots.has(id)) continue;
      try {
        const parsed: unknown = JSON.parse(readFileSync(join(snapshotDir, file), 'utf8'));
        if (isValidSnapshot(parsed)) snapshots.set(parsed.snapshotId, parsed);
      } catch {
        // Ignore corrupt or partially removed snapshot files.
      }
    }
    trimMemory();
  } catch {
    // Unreadable directory: fall back to in-memory snapshots.
  }
}

function trimMemory(): void {
  while (snapshots.size > MAX_COMPACTION_SNAPSHOTS) {
    const oldest = snapshots.keys().next().value;
    if (oldest === undefined) break;
    snapshots.delete(oldest);
  }
}

function persistSnapshot(snapshot: CompactionSnapshot): void {
  if (!snapshotDir) return;
  try {
    mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });
    const targetPath = join(snapshotDir, `${snapshot.snapshotId}.json`);
    const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmpPath, JSON.stringify(snapshot), { mode: 0o600 });
    renameSync(tmpPath, targetPath);

    // Prune oldest snapshot files past MAX_COMPACTION_SNAPSHOTS (ids sort chronologically).
    const files = readdirSync(snapshotDir)
      .filter((name) => name.endsWith('.json') && SNAPSHOT_ID_RE.test(name.slice(0, -5)))
      .sort();
    while (files.length > MAX_COMPACTION_SNAPSHOTS) {
      const oldest = files.shift();
      if (!oldest) break;
      try { unlinkSync(join(snapshotDir, oldest)); } catch { /* best-effort prune */ }
    }
  } catch (err: unknown) {
    logger.warn('Failed to persist pre-compaction snapshot', {
      snapshotId: snapshot.snapshotId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Configure the directory where pre-compaction snapshots are persisted on disk.
 * Pass `undefined` to keep snapshots in memory only.
 */
export function configureCompactionSnapshotDir(dir: string | undefined): void {
  snapshotDir = dir;
}

/**
 * Record a pre-compaction conversation snapshot and return the stored record
 * with its generated `snapshotId`.
 */
export function recordCompactionSnapshot(input: NewCompactionSnapshot): CompactionSnapshot {
  const snapshotId = generateSnapshotId(input.timestamp);
  const snapshot: CompactionSnapshot = {
    snapshotId,
    sessionId: input.sessionId,
    timestamp: input.timestamp,
    trigger: input.trigger,
    strategy: input.strategy,
    messagesBefore: input.messagesBefore,
    messagesAfter: input.messagesAfter,
    tokensBeforeEstimate: input.tokensBeforeEstimate,
    tokensAfterEstimate: input.tokensAfterEstimate,
    before: structuredClone(input.before),
    ...(input.lineage ? {
      lineage: {
        originalTask: input.lineage.originalTask,
        entries: [...input.lineage.entries],
      },
    } : {}),
  };
  snapshots.set(snapshotId, snapshot);
  trimMemory();
  persistSnapshot(snapshot);
  return snapshot;
}

/**
 * List available pre-compaction snapshots, oldest first.
 * When `sessionId` is supplied, only snapshots for that session are returned.
 */
export function listCompactionSnapshots(sessionId?: string): CompactionSnapshot[] {
  hydrateFromDisk();
  const list = Array.from(snapshots.values())
    .filter((snap) => sessionId === undefined || snap.sessionId === sessionId)
    .sort((a, b) => a.timestamp - b.timestamp || a.snapshotId.localeCompare(b.snapshotId));
  return list;
}

/**
 * Look up a pre-compaction snapshot by exact `snapshotId`, by `'latest'`,
 * or by 1-based compaction number (`"1"`, `"#1"`, etc., oldest-first matching
 * `/session compactions`).
 */
export function getCompactionSnapshot(idOrRef: string, sessionId?: string): CompactionSnapshot | null {
  const ref = idOrRef.trim();
  if (!ref) return null;
  hydrateFromDisk();

  if (SNAPSHOT_ID_RE.test(ref)) {
    const direct = snapshots.get(ref);
    if (direct && (sessionId === undefined || direct.sessionId === sessionId)) return direct;
    return null;
  }

  const list = listCompactionSnapshots(sessionId);
  if (list.length === 0) return null;

  if (ref.toLowerCase() === 'latest') {
    return list[list.length - 1] ?? null;
  }

  const numericStr = ref.startsWith('#') ? ref.slice(1) : ref;
  if (/^\d+$/.test(numericStr)) {
    const index = Number.parseInt(numericStr, 10) - 1;
    if (index >= 0 && index < list.length) return list[index] ?? null;
  }

  // Fallback: match unique prefix of a snapshotId
  const prefixMatches = list.filter((snap) => snap.snapshotId.startsWith(ref));
  if (prefixMatches.length === 1) return prefixMatches[0] ?? null;

  return null;
}

/** Delete all snapshots associated with a session from memory and disk. */
export function deleteSessionCompactionSnapshots(sessionId: string): number {
  hydrateFromDisk();
  let removed = 0;
  for (const [id, snap] of snapshots) {
    if (snap.sessionId !== sessionId) continue;
    snapshots.delete(id);
    removed++;
    if (snapshotDir) {
      try { unlinkSync(join(snapshotDir, `${id}.json`)); } catch { /* already gone */ }
    }
  }
  return removed;
}

/** Clear all in-memory snapshots and detach any configured directory (for unit tests). */
export function resetCompactionSnapshotsForTests(): void {
  snapshots.clear();
  snapshotDir = undefined;
  sequence = 0;
}
