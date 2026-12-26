import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { redactLocalText, redactValue } from '@goodvibes/redaction';
import { assertWithinWorkspace, ensurePrivateDir, writeFileAtomic } from '@goodvibes/sandbox';
import { storedEvent } from './stored-events.ts';

export const DEFAULT_EVENT_RETENTION_MAX_EVENTS = 25_000;
export const MIN_EVENT_RETENTION_MAX_EVENTS = 1_000;
export const MAX_EVENT_RETENTION_MAX_EVENTS = 5_000_000;
export const EVENT_RETENTION_CHUNK_SIZE = 1_000;

export const RUNTIME_META_LAST_EVENT_SEQ = 'last_event_seq';
export const RUNTIME_META_ARCHIVED_THROUGH_SEQ = 'archived_through_seq';

export interface EventRetentionPolicy {
  readonly maxEvents: number;
  readonly maxAgeDays?: number | undefined;
  readonly archiveEnabled: boolean;
  readonly archiveDir?: string | undefined;
}

export interface EventRetentionPassOptions {
  readonly dataDir?: string | undefined;
  readonly nowMs?: number | undefined;
  readonly maxRows?: number | undefined;
  readonly secretValuesProvider?: (() => readonly string[]) | undefined;
  readonly secretValues?: readonly string[] | undefined;
}

export interface EventRetentionPassResult {
  readonly prunedCount: number;
  readonly archivedCount: number;
  readonly archivedThroughSeq: number;
  readonly archiveFile?: string | undefined;
  readonly skippedActiveTurnCount: number;
}

export const DEFAULT_EVENT_RETENTION_POLICY: EventRetentionPolicy = {
  maxEvents: DEFAULT_EVENT_RETENTION_MAX_EVENTS,
  archiveEnabled: false,
};

export function resolveContainedArchiveDir(dataDir: string, requestedArchiveDir?: string): string {
  const trimmedDataDir = dataDir.trim();
  if (!trimmedDataDir) {
    throw new Error('Event archive requires a non-empty dataDir');
  }
  const archivesRoot = join(trimmedDataDir, 'archives');
  if (requestedArchiveDir === undefined || requestedArchiveDir.trim() === '') {
    return archivesRoot;
  }
  return assertWithinWorkspace(archivesRoot, requestedArchiveDir.trim());
}

export function normalizeEventRetentionPolicy(
  input: Partial<EventRetentionPolicy> | undefined,
  dataDir?: string,
): EventRetentionPolicy {
  const rawMax = input?.maxEvents ?? DEFAULT_EVENT_RETENTION_MAX_EVENTS;
  if (
    typeof rawMax !== 'number'
    || !Number.isFinite(rawMax)
    || !Number.isInteger(rawMax)
    || rawMax < MIN_EVENT_RETENTION_MAX_EVENTS
    || rawMax > MAX_EVENT_RETENTION_MAX_EVENTS
  ) {
    throw new Error(
      `Invalid event retention maxEvents (${String(rawMax)}): must be an integer between ${MIN_EVENT_RETENTION_MAX_EVENTS} and ${MAX_EVENT_RETENTION_MAX_EVENTS}`,
    );
  }

  let maxAgeDays: number | undefined;
  if (input?.maxAgeDays !== undefined) {
    if (typeof input.maxAgeDays !== 'number' || !Number.isFinite(input.maxAgeDays) || input.maxAgeDays <= 0) {
      throw new Error(`Invalid event retention maxAgeDays (${String(input.maxAgeDays)}): must be a positive finite number`);
    }
    maxAgeDays = input.maxAgeDays;
  }

  const archiveEnabled = input?.archiveEnabled === true;
  let resolvedArchiveDir: string | undefined;
  if (archiveEnabled) {
    if (!dataDir) {
      throw new Error('Cannot enable event archival without a filesystem dataDir');
    }
    resolvedArchiveDir = resolveContainedArchiveDir(dataDir, input?.archiveDir);
  } else if (input?.archiveDir !== undefined && input.archiveDir.trim() !== '') {
    if (!dataDir) {
      throw new Error('Cannot configure archiveDir without a filesystem dataDir');
    }
    resolvedArchiveDir = resolveContainedArchiveDir(dataDir, input.archiveDir);
  }

  return {
    maxEvents: rawMax,
    ...(maxAgeDays !== undefined ? { maxAgeDays } : {}),
    archiveEnabled,
    ...(resolvedArchiveDir !== undefined ? { archiveDir: resolvedArchiveDir } : {}),
  };
}

/**
 * Compute monotonic current event sequence across `events`, `sqlite_sequence`,
 * and `runtime_meta.last_event_seq` so emptying `events` NEVER regresses `getCurrentSeq()` to `0`.
 */
export function readCurrentSeqFromDb(db: Database): number {
  const maxEventsStmt = db.query<{ seq: number | null }, []>('SELECT MAX(seq) AS seq FROM events');
  let maxInEvents = 0;
  try {
    maxInEvents = maxEventsStmt.get()?.seq ?? 0;
  } finally {
    maxEventsStmt.finalize();
  }

  let sqliteSeq = 0;
  try {
    const seqStmt = db.query<{ seq: number | null }, []>(
      "SELECT seq FROM sqlite_sequence WHERE name = 'events'",
    );
    try {
      sqliteSeq = seqStmt.get()?.seq ?? 0;
    } finally {
      seqStmt.finalize();
    }
  } catch {
    // `sqlite_sequence` does not exist before the first AUTOINCREMENT insert.
  }

  let metaSeq = 0;
  try {
    const metaStmt = db.query<{ value_int: number | null }, [string]>(
      'SELECT value_int FROM runtime_meta WHERE key = ?',
    );
    try {
      metaSeq = metaStmt.get(RUNTIME_META_LAST_EVENT_SEQ)?.value_int ?? 0;
    } finally {
      metaStmt.finalize();
    }
  } catch {
    // Ignore if runtime_meta is not initialized yet.
  }

  return Math.max(maxInEvents, sqliteSeq, metaSeq);
}

export function readArchivedThroughSeqFromDb(db: Database): number {
  try {
    const stmt = db.query<{ value_int: number | null }, [string]>(
      'SELECT value_int FROM runtime_meta WHERE key = ?',
    );
    try {
      return stmt.get(RUNTIME_META_ARCHIVED_THROUGH_SEQ)?.value_int ?? 0;
    } finally {
      stmt.finalize();
    }
  } catch {
    return 0;
  }
}

export function persistLastEventSeqInTx(db: Database, seq: number, now: number): void {
  if (!Number.isSafeInteger(seq) || seq <= 0) return;
  db.query(`
    INSERT INTO runtime_meta (key, value_int, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value_int = MAX(runtime_meta.value_int, excluded.value_int),
      updated_at = excluded.updated_at
  `).run(RUNTIME_META_LAST_EVENT_SEQ, seq, now);
}

export function persistArchivedThroughSeqInTx(db: Database, seq: number, now: number): void {
  if (!Number.isSafeInteger(seq) || seq <= 0) return;
  db.query(`
    INSERT INTO runtime_meta (key, value_int, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value_int = MAX(runtime_meta.value_int, excluded.value_int),
      updated_at = excluded.updated_at
  `).run(RUNTIME_META_ARCHIVED_THROUGH_SEQ, seq, now);
}

interface EventArchiveRow {
  readonly seq: number;
  readonly event_id: string;
  readonly ts: number;
  readonly session_id: string | null;
  readonly type: string;
  readonly payload_json: string;
}

function collectSecretValues(opts?: EventRetentionPassOptions): readonly string[] | undefined {
  const fromProvider = opts?.secretValuesProvider?.() ?? [];
  const fromOpts = opts?.secretValues ?? [];
  if (fromProvider.length === 0 && fromOpts.length === 0) return undefined;
  const deduped = new Set<string>();
  for (const val of fromProvider) {
    if (val.length > 0) deduped.add(val);
  }
  for (const val of fromOpts) {
    if (val.length > 0) deduped.add(val);
  }
  return deduped.size > 0 ? [...deduped] : undefined;
}

function formatRedactedArchiveLine(db: Database, row: EventArchiveRow, secretValues?: readonly string[]): string {
  const redactionCtx = secretValues && secretValues.length > 0 ? { secretValues } : {};
  let parsedEvent: unknown;
  try {
    parsedEvent = redactValue(storedEvent(db, row.payload_json), 'local', redactionCtx);
  } catch {
    parsedEvent = redactLocalText(row.payload_json, secretValues);
  }
  const record: Record<string, unknown> = {
    seq: row.seq,
    eventId: redactLocalText(row.event_id, secretValues),
    ts: row.ts,
    ...(row.session_id !== null ? { sessionId: redactLocalText(row.session_id, secretValues) } : {}),
    type: redactLocalText(row.type, secretValues),
    event: parsedEvent,
  };
  return JSON.stringify(record);
}

const ACTIVE_SESSION_SQL_PREDICATE = `(
  session_id IN (SELECT id FROM sessions WHERE active_turn_id IS NOT NULL)
  OR session_id IN (SELECT DISTINCT session_id FROM messages WHERE delivery_state = 'streaming')
)`;

/**
 * Execute one bounded chunked retention pass (at most 1,000 rows per pass).
 *
 * Safety invariants:
 * - NEVER prunes or archives events belonging to any session with an active turn
 *   (`sessions.active_turn_id IS NOT NULL`) or a streaming message (`messages.delivery_state = 'streaming'`).
 * - When archival is enabled, redacts with `redactLocalText` + `redactValue`, compresses via
 *   `Bun.gzipSync`, and atomically writes `0600` `.jsonl.gz` inside `0700` `dataDir/archives/`
 *   BEFORE deleting rows from SQLite.
 * - Persists `last_event_seq` and `archived_through_seq` in `runtime_meta` in the same deletion
 *   transaction so cursor monotonicity and gap detection remain exact even when `events` becomes empty.
 */
export function runEventRetentionPass(
  db: Database,
  policy: EventRetentionPolicy,
  opts?: EventRetentionPassOptions,
): EventRetentionPassResult {
  const nowMs = opts?.nowMs ?? Date.now();
  const maxRows = Math.max(
    1,
    Math.min(EVENT_RETENTION_CHUNK_SIZE, Math.floor(opts?.maxRows ?? EVENT_RETENTION_CHUNK_SIZE)),
  );
  const currentSeq = readCurrentSeqFromDb(db);
  const currentArchivedThrough = readArchivedThroughSeqFromDb(db);

  const maxSeqCutoff = currentSeq > policy.maxEvents ? currentSeq - policy.maxEvents : 0;
  const ageCutoffMs = policy.maxAgeDays !== undefined
    ? nowMs - Math.floor(policy.maxAgeDays * 24 * 60 * 60 * 1000)
    : null;

  if (maxSeqCutoff <= 0 && ageCutoffMs === null) {
    return {
      prunedCount: 0,
      archivedCount: 0,
      archivedThroughSeq: currentArchivedThrough,
      skippedActiveTurnCount: 0,
    };
  }

  let cutoffWhere: string;
  let cutoffParams: number[];
  if (maxSeqCutoff > 0 && ageCutoffMs !== null) {
    cutoffWhere = '(seq <= ? OR ts < ?)';
    cutoffParams = [maxSeqCutoff, ageCutoffMs];
  } else if (maxSeqCutoff > 0) {
    cutoffWhere = 'seq <= ?';
    cutoffParams = [maxSeqCutoff];
  } else {
    cutoffWhere = 'ts < ?';
    cutoffParams = [ageCutoffMs!];
  }

  const skippedActiveTurnCount = db.query<{ cnt: number }, number[]>(
    `SELECT COUNT(*) AS cnt FROM events WHERE ${cutoffWhere} AND session_id IS NOT NULL AND ${ACTIVE_SESSION_SQL_PREDICATE}`,
  ).get(...cutoffParams)?.cnt ?? 0;

  // Preserve a strictly contiguous archived prefix: never prune/archive events at or past
  // the oldest active-turn event so `archived_through_seq` never overtakes live-turn rows.
  const minActiveRow = db.query<{ min_seq: number | null }, []>(
    `SELECT MIN(seq) AS min_seq FROM events WHERE session_id IS NOT NULL AND ${ACTIVE_SESSION_SQL_PREDICATE}`,
  ).get();
  const minActiveSeq = minActiveRow?.min_seq ?? null;

  const activeBarrierWhere = minActiveSeq !== null ? ' AND seq < ?' : '';
  const candidateParams = minActiveSeq !== null
    ? [...cutoffParams, minActiveSeq, maxRows]
    : [...cutoffParams, maxRows];

  const candidates = db.query<EventArchiveRow, number[]>(
    `SELECT seq, event_id, ts, session_id, type, payload_json
     FROM events
     WHERE ${cutoffWhere}${activeBarrierWhere}
       AND (session_id IS NULL OR NOT ${ACTIVE_SESSION_SQL_PREDICATE})
     ORDER BY seq ASC
     LIMIT ?`,
  ).all(...candidateParams);

  if (candidates.length === 0) {
    return {
      prunedCount: 0,
      archivedCount: 0,
      archivedThroughSeq: currentArchivedThrough,
      skippedActiveTurnCount,
    };
  }

  const minSeq = candidates[0]!.seq;
  const maxDeletedSeq = candidates[candidates.length - 1]!.seq;
  let archiveFile: string | undefined;

  if (policy.archiveEnabled) {
    if (!opts?.dataDir) {
      throw new Error('Cannot archive events without a filesystem dataDir');
    }
    const targetDir = resolveContainedArchiveDir(opts.dataDir, policy.archiveDir);
    ensurePrivateDir(targetDir);
    const secretValues = collectSecretValues(opts);
    const jsonl = `${candidates.map((row) => formatRedactedArchiveLine(db, row, secretValues)).join('\n')}\n`;
    const compressed = Bun.gzipSync(Buffer.from(jsonl, 'utf8'));
    const filename = `events-${minSeq}-${maxDeletedSeq}-${nowMs}-${randomUUID().slice(0, 8)}.jsonl.gz`;
    archiveFile = assertWithinWorkspace(targetDir, join(targetDir, filename));
    writeFileAtomic(archiveFile, compressed, { mode: 0o600, ensurePrivateParent: true });
  }

  const nextArchivedThrough = db.transaction(() => {
    const deleteStmt = db.query('DELETE FROM events WHERE seq = ?');
    for (const row of candidates) {
      deleteStmt.run(row.seq);
    }
    persistLastEventSeqInTx(db, Math.max(currentSeq, maxDeletedSeq), nowMs);
    persistArchivedThroughSeqInTx(db, maxDeletedSeq, nowMs);
    return Math.max(currentArchivedThrough, maxDeletedSeq);
  })();

  return {
    prunedCount: candidates.length,
    archivedCount: policy.archiveEnabled ? candidates.length : 0,
    archivedThroughSeq: nextArchivedThrough,
    ...(archiveFile !== undefined ? { archiveFile } : {}),
    skippedActiveTurnCount,
  };
}
