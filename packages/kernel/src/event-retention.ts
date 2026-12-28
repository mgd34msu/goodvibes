import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { redactLocalText, redactValue } from '@goodvibes/redaction';
import { assertWithinOwnFolder, doInSteps, ensurePrivateDir, writeFileAside } from '@goodvibes/sandbox';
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
  /** Reads the lines of `archiveLines` in another thread. Without it, or when it fails, they are read here in small steps. */
  readonly readLines?: ((seqs: readonly number[], secretValues: readonly string[]) => Promise<string>) | undefined;
  /** Whether the database was closed while the archive was being written, or is about to be. */
  readonly isClosed?: (() => boolean) | undefined;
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
  return assertWithinOwnFolder(archivesRoot, requestedArchiveDir.trim());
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

const collectSecretValues = (opts?: EventRetentionPassOptions): readonly string[] =>
  [...new Set([...opts?.secretValuesProvider?.() ?? [], ...opts?.secretValues ?? []])].filter((value) => value.length > 0);

function formatRedactedArchiveLine(db: Database, row: EventArchiveRow, secretValues: readonly string[]): string {
  const redactionCtx = secretValues.length > 0 ? { secretValues } : {};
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

/** What the archive holds of these events, a line for each, cleaned. An event is a step. */
export function* archiveLines(db: Database, seqs: readonly number[], secretValues: readonly string[]): Generator<void, string> {
  const statement = db.prepare<EventArchiveRow, [number]>('SELECT seq, event_id, ts, session_id, type, payload_json FROM events WHERE seq = ?');
  let lines = '';
  try {
    for (const seq of seqs) {
      const row = statement.get(seq);
      if (row) lines += `${formatRedactedArchiveLine(db, row, secretValues)}\n`;
      yield;
    }
  } finally {
    statement.finalize();
  }
  return lines;
}

/** So many events are read in one go. The thread does it in some 20 ms, and a search that waits for it goes on after them. */
const EVENTS_READ_AT_ONCE = 100;

/** Writes the archive of these events. It is on the disk when this ends, and everything else goes on meanwhile. */
async function writeArchive(db: Database, seqs: readonly number[], policy: EventRetentionPolicy, opts: EventRetentionPassOptions | undefined, nowMs: number): Promise<string> {
  if (!opts?.dataDir) {
    throw new Error('Cannot archive events without a filesystem dataDir');
  }
  const targetDir = resolveContainedArchiveDir(opts.dataDir, policy.archiveDir);
  ensurePrivateDir(targetDir);
  const secretValues = collectSecretValues(opts);
  const read = async (some: readonly number[]): Promise<string> => {
    try {
      if (opts.readLines) return await opts.readLines(some, secretValues);
    } catch (err) {
      if (opts.isClosed?.()) throw err;
    }
    return doInSteps(archiveLines(db, some, secretValues));
  };
  const parts = async function* (): AsyncGenerator<string> {
    for (let at = 0; at < seqs.length; at += EVENTS_READ_AT_ONCE) yield await read(seqs.slice(at, at + EVENTS_READ_AT_ONCE));
  };
  const gzip = createGzip();
  const [packed] = await Promise.all([buffer(gzip), pipeline(parts, gzip)]);
  const filename = `events-${seqs[0]}-${seqs.at(-1)}-${nowMs}-${randomUUID().slice(0, 8)}.jsonl.gz`;
  const file = assertWithinOwnFolder(targetDir, join(targetDir, filename));
  await writeFileAside(file, packed);
  return file;
}

const ACTIVE_SESSION_SQL_PREDICATE = `(
  session_id IN (SELECT id FROM sessions WHERE active_turn_id IS NOT NULL)
  OR session_id IN (SELECT DISTINCT session_id FROM messages WHERE delivery_state = 'streaming')
)`;

/** The oldest event of all chats that are answering now. */
const oldestActiveSeq = (db: Database): number | null => db.query<{ min_seq: number | null }, []>(
  `SELECT MIN(seq) AS min_seq FROM events WHERE session_id IS NOT NULL AND ${ACTIVE_SESSION_SQL_PREDICATE}`,
).get()?.min_seq ?? null;

/**
 * Execute one bounded chunked retention pass (at most 1,000 rows per pass).
 *
 * Safety invariants:
 * - NEVER prunes or archives events belonging to any session with an active turn
 *   (`sessions.active_turn_id IS NOT NULL`) or a streaming message (`messages.delivery_state = 'streaming'`).
 * - When archival is enabled, redacts with `redactLocalText` + `redactValue` and writes a `0600` `.jsonl.gz`
 *   inside `0700` `dataDir/archives/`. Rows are deleted from SQLite only once that file is on the disk, so
 *   nothing is lost whenever the power goes. Everybody else goes on while it is written, and a chat that begins
 *   to answer meanwhile keeps its events: the archive is dropped then, and a later pass writes it anew.
 *   Without archival all is done when this returns its promise.
 * - Persists `last_event_seq` and `archived_through_seq` in `runtime_meta` in the same deletion
 *   transaction so cursor monotonicity and gap detection remain exact even when `events` becomes empty.
 */
export async function runEventRetentionPass(
  db: Database,
  policy: EventRetentionPolicy,
  opts?: EventRetentionPassOptions,
): Promise<EventRetentionPassResult> {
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
  const minActiveSeq = oldestActiveSeq(db);

  const activeBarrierWhere = minActiveSeq !== null ? ' AND seq < ?' : '';
  const candidateParams = minActiveSeq !== null
    ? [...cutoffParams, minActiveSeq, maxRows]
    : [...cutoffParams, maxRows];

  const seqs = db.query<{ seq: number }, number[]>(
    `SELECT seq
     FROM events
     WHERE ${cutoffWhere}${activeBarrierWhere}
       AND (session_id IS NULL OR NOT ${ACTIVE_SESSION_SQL_PREDICATE})
     ORDER BY seq ASC
     LIMIT ?`,
  ).all(...candidateParams).map(({ seq }) => seq);

  const maxDeletedSeq = seqs.at(-1);
  const nothingPruned: EventRetentionPassResult = {
    prunedCount: 0,
    archivedCount: 0,
    archivedThroughSeq: currentArchivedThrough,
    skippedActiveTurnCount,
  };
  if (maxDeletedSeq === undefined) return nothingPruned;

  let archiveFile: string | undefined;
  if (policy.archiveEnabled) {
    archiveFile = await writeArchive(db, seqs, policy, opts, nowMs);
    if (opts?.isClosed?.() || (oldestActiveSeq(db) ?? Infinity) <= maxDeletedSeq) {
      await rm(archiveFile, { force: true });
      return nothingPruned;
    }
  }

  const nextArchivedThrough = db.transaction(() => {
    const deleteStmt = db.query('DELETE FROM events WHERE seq = ?');
    for (const seq of seqs) {
      deleteStmt.run(seq);
    }
    persistLastEventSeqInTx(db, Math.max(currentSeq, maxDeletedSeq), nowMs);
    persistArchivedThroughSeqInTx(db, maxDeletedSeq, nowMs);
    return Math.max(currentArchivedThrough, maxDeletedSeq);
  })();

  return {
    prunedCount: seqs.length,
    archivedCount: policy.archiveEnabled ? seqs.length : 0,
    archivedThroughSeq: nextArchivedThrough,
    ...(archiveFile !== undefined ? { archiveFile } : {}),
    skippedActiveTurnCount,
  };
}
