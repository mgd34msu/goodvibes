import { Database } from 'bun:sqlite';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  type Stats,
} from 'node:fs';
import { join, resolve } from 'node:path';
import {
  chmodPrivateFile,
  ensurePrivateDir,
  giveMessageIndexUp,
  isStorageError,
  realPath,
  renewMessageIndex,
  runStatements,
  syncDirectoryBestEffort,
  verifyHomeCustody,
  writeAllSync,
} from '@goodvibes/sandbox';
import { deleteAside } from './bulk-message-writes.ts';
import { putChatsTogether, type ChatsPutTogether } from './chats-after-damage.ts';
import { countPagesAnew, mendPageLinks } from './damaged-page-links.ts';
import { copyReadableRows, quoteIdent, type TableCopy } from './damaged-table-copy.ts';
import { acquireHomeSingleWriterLock, type HeldHomeLock } from './home-lock.ts';
import { CORE_MIGRATIONS, keepMigrationsKnown, runSchemaMigrations } from './migrations.ts';

export type SalvageDatabaseName = 'goodvibes.db' | 'decisions.db';

export interface SalvageOptions {
  /** Which home SQLite database to salvage (default: `'goodvibes.db'`). */
  readonly dbName?: SalvageDatabaseName | undefined;
  /** Override timestamp (ms) used for `.corrupt.<ts>` preservation and settlement timestamps. */
  readonly now?: number | undefined;
  /** Lock busy timeout in ms passed to `acquireHomeSingleWriterLock` (default: `0`, failing closed immediately if a live daemon owns `dataDir`). */
  readonly lockRetryMs?: number | undefined;
  /** Allow atomic swap even if `PRAGMA foreign_key_check` reports orphaned child rows from a corrupt parent page (default: `false`, fail closed). */
  readonly allowForeignKeyViolations?: boolean | undefined;
}

export interface SalvageTableReport extends TableCopy {
  readonly table: string;
}

export interface SalvageReport {
  readonly dataDir: string;
  readonly dbName: SalvageDatabaseName;
  readonly dbPath: string;
  readonly corruptBackupPath: string;
  readonly preservedSidecars: readonly string[];
  readonly tables: readonly SalvageTableReport[];
  readonly totalRowsCopied: number;
  /** The rows that are known to be lost. */
  readonly totalRowsFailed: number;
  /** Whether those are all of them. */
  readonly isLossKnown: boolean;
  readonly skippedVirtualOrShadowTables: readonly string[];
  readonly priorRuntimeEpoch: number;
  readonly newRuntimeEpoch: number;
  readonly restoredSequences: Readonly<Record<string, number>>;
  readonly outboxDropped: number;
  readonly outboxQuarantined: number;
  readonly outboxRequeued: number;
  readonly settledSessions: number;
  readonly settledMessages: number;
  readonly settledApprovals: number;
  readonly settledFleetNodes?: number | undefined;
  readonly rebuiltFtsTables: readonly string[];
  readonly putTogether: ChatsPutTogether;
  readonly foreignKeyViolations: number;
  readonly integrityCheck: 'ok';
  readonly warnings: readonly string[];
}

type SqliteBindValue = string | number | bigint | Uint8Array | null;

interface SqliteMasterRow {
  readonly type: string;
  readonly name: string;
  readonly tbl_name: string;
  readonly sql: string | null;
}

const VALID_DB_NAMES: ReadonlySet<string> = new Set<SalvageDatabaseName>(['goodvibes.db', 'decisions.db']);
const SQLITE_SIDECAR_SUFFIXES: readonly string[] = ['-wal', '-shm', '-journal'];
const VIRTUAL_OR_SHADOW_NAME_RE = /(?:_fts(?:_.*)?|_vec0(?:_.*)?)$/i;
const VIRTUAL_TABLE_DDL_RE = /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i;
const COPY_CHUNK_BYTES = 256 * 1024;
const OUTBOX_QUARANTINE_ERROR = 'It was held back when the database was repaired, so it is not known whether it went through.';

function assertRegularFileNoSymlink(filePath: string, required: boolean): boolean {
  let st: Stats;
  try {
    st = lstatSync(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (!required && code === 'ENOENT') return false;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Refused offline DB salvage: "${filePath}" must be a regular file, not a symlink`);
  }
  if (!st.isFile()) {
    throw new Error(`Refused offline DB salvage: "${filePath}" is not a regular file`);
  }
  return true;
}

function copyRegularFileNoFollow(srcPath: string, dstPath: string): void {
  assertRegularFileNoSymlink(srcPath, true);
  const readFlags = constants.O_RDONLY | (process.platform !== 'win32' && constants.O_NOFOLLOW !== undefined ? constants.O_NOFOLLOW : 0);
  const writeFlags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (process.platform !== 'win32' && constants.O_NOFOLLOW !== undefined ? constants.O_NOFOLLOW : 0);
  const srcFd = openSync(srcPath, readFlags);
  try {
    const srcStat = fstatSync(srcFd);
    if (!srcStat.isFile()) {
      throw new Error(`Refused offline DB salvage: "${srcPath}" is not a regular file`);
    }
    const dstFd = openSync(dstPath, writeFlags, 0o600);
    try {
      const buf = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
      for (;;) {
        const bytesRead = readSync(srcFd, buf, 0, buf.byteLength, null);
        if (bytesRead <= 0) break;
        writeAllSync(dstFd, buf.subarray(0, bytesRead));
      }
      try {
        fchmodSync(dstFd, 0o600);
      } catch {
        // Best-effort on filesystems without POSIX fchmod
      }
      fsyncSync(dstFd);
    } finally {
      closeSync(dstFd);
    }
  } finally {
    closeSync(srcFd);
  }
}

function fsyncRegularFile(filePath: string): void {
  const flags = constants.O_RDONLY | (process.platform !== 'win32' && constants.O_NOFOLLOW !== undefined ? constants.O_NOFOLLOW : 0);
  const fd = openSync(filePath, flags);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function isVirtualOrShadowName(name: string, virtualTableNames: ReadonlySet<string>): boolean {
  if (VIRTUAL_OR_SHADOW_NAME_RE.test(name)) return true;
  for (const vName of virtualTableNames) {
    if (name === vName || name.startsWith(`${vName}_`)) return true;
  }
  return false;
}

function triggerReferencesExcludedTable(sql: string, excludedNames: ReadonlySet<string>): boolean {
  if (/(?:_fts|_vec0)\b/i.test(sql)) return true;
  for (const name of excludedNames) {
    if (name.length > 0 && sql.includes(name)) return true;
  }
  return false;
}

const hasLoss = ({ rowsFailed, isLossKnown }: TableCopy): boolean => rowsFailed > 0 || !isLossKnown;

const tooDamaged = (path: string, cause: unknown): Error => new Error(
  `This file is damaged too badly to be repaired: ${path}. It was left as it is. If you have a backup, use it: goodvibes backup import <file> --force. Without one, give the damaged file another name, and GoodVibes makes a new one.`,
  { cause },
);

/** Brings changes that are still in a file of their own into the copy, and mends the pages of it that only lead to others. */
function mendStagedCopy(stagedSrcDb: string, hasSidecars: boolean): void {
  try {
    countPagesAnew(stagedSrcDb);
    if (hasSidecars) {
      const db = new Database(stagedSrcDb);
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      } finally {
        db.close();
      }
    }
    const isWhole = ['-wal', '-journal'].every((suffix) => (lstatSync(`${stagedSrcDb}${suffix}`, { throwIfNoEntry: false })?.size ?? 0) === 0);
    if (isWhole) mendPageLinks(stagedSrcDb);
  } catch {
    // What can be read without that is saved all the same.
  }
}

function openStagedSourceDb(
  stagingDir: string,
  dbName: SalvageDatabaseName,
  stagedSrcDb: string,
  sourceBaseDbPath: string,
  hasSidecars: boolean,
  warnings: string[],
): Database {
  const tryOpen = (pathToOpen: string): Database => {
    countPagesAnew(pathToOpen);
    const db = new Database(pathToOpen);
    db.exec('PRAGMA trusted_schema = OFF;');
    db.exec('PRAGMA query_only = ON;');
    // Probe sqlite_master readability immediately
    db.query<SqliteMasterRow, []>('SELECT type, name, tbl_name, sql FROM sqlite_master LIMIT 1').all();
    return db;
  };

  try {
    return tryOpen(stagedSrcDb);
  } catch (err) {
    if (!hasSidecars) throw tooDamaged(sourceBaseDbPath, err);
    warnings.push(`The newest changes, which are in a file of their own, can't be read and are not among what is saved (${err instanceof Error ? err.message : String(err)}).`);
    const fallbackPath = join(stagingDir, `${dbName}.base-only`);
    copyRegularFileNoFollow(sourceBaseDbPath, fallbackPath);
    try {
      return tryOpen(fallbackPath);
    } catch (fallbackErr) {
      throw tooDamaged(sourceBaseDbPath, fallbackErr);
    }
  }
}

function tableExists(db: Database, tableName: string): boolean {
  const row = db
    .query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName);
  return row !== null;
}

function tableColumnSet(db: Database, tableName: string): Set<string> {
  return new Set(
    db.query<{ name: string }, []>(`PRAGMA table_info(${quoteIdent(tableName)})`).all().map((c) => c.name),
  );
}

function ensureFts5VirtualTable(
  db: Database,
  ftsName: string,
  fallbackArgsSql: string,
  sourceFtsDdlByName: ReadonlyMap<string, string>,
): void {
  const fromSource = sourceFtsDdlByName.get(ftsName);
  if (fromSource && /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(fromSource) && /\bUSING\s+fts5\b/i.test(fromSource)) {
    db.exec(`DROP TABLE IF EXISTS ${quoteIdent(ftsName)}`);
    db.exec(fromSource);
    return;
  }
  db.exec(`DROP TABLE IF EXISTS ${quoteIdent(ftsName)}`);
  db.exec(`CREATE VIRTUAL TABLE ${quoteIdent(ftsName)} USING fts5(${fallbackArgsSql})`);
}

function enforceGoodVibesDurabilityInvariants(
  srcDb: Database,
  targetDb: Database,
  sourceFtsDdlByName: ReadonlyMap<string, string>,
  now: number,
  warnings: string[],
): {
  readonly priorRuntimeEpoch: number;
  readonly newRuntimeEpoch: number;
  readonly restoredSequences: Record<string, number>;
  readonly outboxDropped: number;
  readonly outboxQuarantined: number;
  readonly outboxRequeued: number;
  readonly settledSessions: number;
  readonly settledMessages: number;
  readonly settledApprovals: number;
  readonly settledFleetNodes: number;
  readonly rebuiltFtsTables: string[];
} {
  // 1. Preserve/bump runtime_meta.runtime_epoch strictly > MAX(COALESCE(MAX(outbox.owner_epoch), 0), priorEpoch, 1)
  if (!tableExists(targetDb, 'runtime_meta')) {
    runSchemaMigrations(targetDb, 'core', CORE_MIGRATIONS);
  }
  const priorEpochRow = targetDb
    .query<{ value_int: number }, []>("SELECT value_int FROM runtime_meta WHERE key = 'runtime_epoch'")
    .get();
  const priorRuntimeEpoch = typeof priorEpochRow?.value_int === 'number' && Number.isFinite(priorEpochRow.value_int)
    ? Math.max(0, Math.floor(priorEpochRow.value_int))
    : 0;

  let maxOutboxEpoch = 0;
  if (tableExists(targetDb, 'outbox')) {
    const outboxCols = tableColumnSet(targetDb, 'outbox');
    if (outboxCols.has('owner_epoch')) {
      const epochRow = targetDb
        .query<{ m: number | null }, []>('SELECT COALESCE(MAX(owner_epoch), 0) AS m FROM outbox')
        .get();
      if (typeof epochRow?.m === 'number' && Number.isFinite(epochRow.m)) {
        maxOutboxEpoch = Math.max(0, Math.floor(epochRow.m));
      }
    }
  }
  const newRuntimeEpoch = Math.max(maxOutboxEpoch, priorRuntimeEpoch, 1) + 1;
  targetDb.query(`
    INSERT INTO runtime_meta (key, value_int, updated_at)
    VALUES ('runtime_epoch', ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value_int = excluded.value_int,
      updated_at = excluded.updated_at
  `).run(newRuntimeEpoch, now);

  // 2. Restore sqlite_sequence (`events`, `outbox`, plus any readable source sequences) >= MAX(seq),
  //    respecting `runtime_meta.last_event_seq` & `archived_through_seq` even when `events` has 0 rows.
  const restoredSequences: Record<string, number> = {};
  const srcSequences = new Map<string, number>();
  try {
    if (tableExists(srcDb, 'sqlite_sequence')) {
      for (const row of srcDb.query<{ name: string; seq: number }, []>('SELECT name, seq FROM sqlite_sequence').all()) {
        if (typeof row.name === 'string' && typeof row.seq === 'number' && Number.isFinite(row.seq)) {
          srcSequences.set(row.name, Math.max(0, Math.floor(row.seq)));
        }
      }
    }
  } catch (err) {
    warnings.push(`Could not read source sqlite_sequence (${err instanceof Error ? err.message : String(err)}); deriving sequences from salvaged rows.`);
  }

  let runtimeMetaLastEventSeq = 0;
  let runtimeMetaArchivedThroughSeq = 0;
  if (tableExists(targetDb, 'runtime_meta')) {
    const metaRows = targetDb
      .query<{ key: string; value_int: number | null }, []>(
        "SELECT key, value_int FROM runtime_meta WHERE key IN ('last_event_seq', 'archived_through_seq')",
      )
      .all();
    for (const r of metaRows) {
      if (typeof r.value_int === 'number' && Number.isFinite(r.value_int)) {
        const val = Math.max(0, Math.floor(r.value_int));
        if (r.key === 'last_event_seq') runtimeMetaLastEventSeq = Math.max(runtimeMetaLastEventSeq, val);
        if (r.key === 'archived_through_seq') runtimeMetaArchivedThroughSeq = Math.max(runtimeMetaArchivedThroughSeq, val);
      }
    }
  }

  const ensureSqliteSequenceTable = (): boolean => {
    if (tableExists(targetDb, 'sqlite_sequence')) return true;
    if (tableExists(targetDb, 'events')) {
      const sentinelId = `__gv_seq_init_${randomBytes(6).toString('hex')}`;
      targetDb.transaction(() => {
        targetDb.query(
          'INSERT INTO events (event_id, ts, session_id, type, payload_json) VALUES (?, ?, NULL, ?, ?)',
        ).run(sentinelId, now, '__init__', '{}');
        targetDb.query('DELETE FROM events WHERE event_id = ?').run(sentinelId);
      })();
      return tableExists(targetDb, 'sqlite_sequence');
    }
    return false;
  };

  const setSequenceAtLeast = (tbl: string, desired: number): void => {
    if (desired <= 0 || !ensureSqliteSequenceTable()) return;
    const existing = targetDb
      .query<{ seq: number }, [string]>('SELECT seq FROM sqlite_sequence WHERE name = ?')
      .get(tbl);
    if (existing) {
      targetDb.query('UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = ?').run(desired, tbl);
    } else {
      targetDb.query('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)').run(tbl, desired);
    }
    const finalRow = targetDb
      .query<{ seq: number }, [string]>('SELECT seq FROM sqlite_sequence WHERE name = ?')
      .get(tbl);
    restoredSequences[tbl] = finalRow?.seq ?? desired;
  };

  const sequenceTargets: Array<readonly [string, string]> = [
    ['events', 'seq'],
    ['outbox', 'id'],
  ];
  for (const [tbl, pkCol] of sequenceTargets) {
    if (!tableExists(targetDb, tbl)) continue;
    const cols = tableColumnSet(targetDb, tbl);
    let maxTarget = 0;
    if (cols.has(pkCol)) {
      const row = targetDb
        .query<{ m: number | null }, []>(`SELECT COALESCE(MAX(${quoteIdent(pkCol)}), 0) AS m FROM ${quoteIdent(tbl)}`)
        .get();
      if (typeof row?.m === 'number' && Number.isFinite(row.m)) {
        maxTarget = Math.max(0, Math.floor(row.m));
      }
    }
    const desired = tbl === 'events'
      ? Math.max(maxTarget, srcSequences.get(tbl) ?? 0, runtimeMetaLastEventSeq, runtimeMetaArchivedThroughSeq)
      : Math.max(maxTarget, srcSequences.get(tbl) ?? 0);
    if (desired > 0) {
      setSequenceAtLeast(tbl, desired);
      if (tbl === 'events' && tableExists(targetDb, 'runtime_meta')) {
        targetDb.query(`
          INSERT INTO runtime_meta (key, value_int, updated_at)
          VALUES ('last_event_seq', ?, ?)
          ON CONFLICT(key) DO UPDATE SET
            value_int = MAX(COALESCE(runtime_meta.value_int, 0), excluded.value_int),
            updated_at = excluded.updated_at
        `).run(desired, now);
      }
    }
  }
  // Also restore any additional AUTOINCREMENT sequences captured from source
  for (const [tbl, srcSeq] of srcSequences.entries()) {
    if (tbl in restoredSequences || !tableExists(targetDb, tbl) || srcSeq <= 0) continue;
    setSequenceAtLeast(tbl, srcSeq);
  }

  // 3. Outbox process_bound quarantine
  let outboxDropped = 0;
  let outboxQuarantined = 0;
  let outboxRequeued = 0;
  if (tableExists(targetDb, 'outbox')) {
    const outboxCols = tableColumnSet(targetDb, 'outbox');
    if (outboxCols.has('status')) {
      const dropRes = targetDb.query("DELETE FROM outbox WHERE status IN ('done', 'abandoned')").run();
      outboxDropped = dropRes.changes;

      if (!outboxCols.has('replay_class')) {
        targetDb.exec("ALTER TABLE outbox ADD COLUMN replay_class TEXT NOT NULL DEFAULT 'process_bound'");
      }
      if (!outboxCols.has('owner_epoch')) {
        targetDb.exec('ALTER TABLE outbox ADD COLUMN owner_epoch INTEGER');
      }
      if (!outboxCols.has('last_error')) {
        targetDb.exec('ALTER TABLE outbox ADD COLUMN last_error TEXT');
      }

      const quarantineRes = targetDb.query(`
        UPDATE outbox
        SET status = 'unknown',
            owner_epoch = NULL,
            last_error = ?
        WHERE status IN ('pending', 'running', 'unknown')
          AND COALESCE(replay_class, 'process_bound') != 'replay_safe'
      `).run(OUTBOX_QUARANTINE_ERROR);
      outboxQuarantined = quarantineRes.changes;

      const requeueRes = targetDb.query(`
        UPDATE outbox
        SET status = 'pending',
            owner_epoch = NULL
        WHERE status IN ('pending', 'running')
          AND replay_class = 'replay_safe'
      `).run();
      outboxRequeued = requeueRes.changes;
    }
  }

  // 4. Settle stuck sessions, streaming messages, pending approvals, and non-background fleet nodes
  let settledSessions = 0;
  if (tableExists(targetDb, 'sessions')) {
    const sessCols = tableColumnSet(targetDb, 'sessions');
    if (sessCols.has('status')) {
      const setClauses = ["status = 'idle'"];
      const params: SqliteBindValue[] = [];
      if (sessCols.has('active_turn_id')) setClauses.push('active_turn_id = NULL');
      if (sessCols.has('updated_at')) {
        setClauses.push('updated_at = ?');
        params.push(now);
      }
      const res = targetDb
        .query(`UPDATE sessions SET ${setClauses.join(', ')} WHERE status IN ('running', 'waiting_approval')`)
        .run(...params);
      settledSessions = res.changes;

      if (sessCols.has('active_turn_id')) {
        const suspParams: SqliteBindValue[] = [];
        const suspClauses = ['active_turn_id = NULL'];
        if (sessCols.has('updated_at')) {
          suspClauses.push('updated_at = ?');
          suspParams.push(now);
        }
        const suspRes = targetDb
          .query(`UPDATE sessions SET ${suspClauses.join(', ')} WHERE status = 'suspended' AND active_turn_id IS NOT NULL`)
          .run(...suspParams);
        settledSessions += suspRes.changes;
      }
    }
  }

  let settledMessages = 0;
  if (tableExists(targetDb, 'messages')) {
    // The notes that lead to them may be among what is lost.
    deleteAside(targetDb, 'main');
    const msgCols = tableColumnSet(targetDb, 'messages');
    if (msgCols.has('delivery_state')) {
      const setClauses = ["delivery_state = 'cancelled'"];
      const params: SqliteBindValue[] = [];
      if (msgCols.has('updated_at')) {
        setClauses.push('updated_at = ?');
        params.push(now);
      }
      const res = targetDb
        .query(`UPDATE messages SET ${setClauses.join(', ')} WHERE delivery_state = 'streaming'`)
        .run(...params);
      settledMessages = res.changes;
    }
  }

  let settledApprovals = 0;
  if (tableExists(targetDb, 'approvals')) {
    const appCols = tableColumnSet(targetDb, 'approvals');
    if (appCols.has('status')) {
      const setClauses = ["status = 'denied'"];
      const params: SqliteBindValue[] = [];
      if (appCols.has('decision_reason')) {
        setClauses.push("decision_reason = COALESCE(decision_reason, 'The database was repaired before you answered')");
      }
      if (appCols.has('resolved_at')) {
        setClauses.push('resolved_at = COALESCE(resolved_at, ?)');
        params.push(now);
      }
      const res = targetDb
        .query(`UPDATE approvals SET ${setClauses.join(', ')} WHERE status = 'pending'`)
        .run(...params);
      settledApprovals = res.changes;
    }
  }

  let settledFleetNodes = 0;
  if (tableExists(targetDb, 'fleet_nodes')) {
    const fleetCols = tableColumnSet(targetDb, 'fleet_nodes');
    if (fleetCols.has('status')) {
      const setClauses = ["status = 'idle'"];
      const params: SqliteBindValue[] = [];
      if (fleetCols.has('updated_at')) {
        setClauses.push('updated_at = ?');
        params.push(now);
      }
      const bgFilter = fleetCols.has('is_background_service') ? ' AND COALESCE(is_background_service, 0) = 0' : '';
      const res = targetDb
        .query(`UPDATE fleet_nodes SET ${setClauses.join(', ')} WHERE status = 'running'${bgFilter}`)
        .run(...params);
      settledFleetNodes = res.changes;
    }
  }

  // 5. Rebuild FTS5 indexes AFTER base table row inserts and record completion marker
  const rebuiltFtsTables: string[] = [];
  if (tableExists(targetDb, 'messages')) {
    try {
      renewMessageIndex(targetDb);
      rebuiltFtsTables.push('messages_fts');
    } catch (err) {
      try {
        giveMessageIndexUp(targetDb);
      } catch {
        // ignore secondary cleanup error
      }
      warnings.push(`Failed to rebuild messages_fts (${err instanceof Error ? err.message : String(err)}).`);
    }
  }

  const externalFtsSpecs: ReadonlyArray<{
    readonly baseTable: string;
    readonly ftsTable: string;
    readonly prefix: string;
    readonly cols: readonly string[];
  }> = [
    { baseTable: 'mod_memories', ftsTable: 'mod_memories_fts', prefix: 'mod_memories', cols: ['title', 'content', 'tags_json'] },
    { baseTable: 'mod_knowledge_nodes', ftsTable: 'mod_knowledge_fts', prefix: 'mod_knowledge', cols: ['title', 'body', 'slug'] },
    { baseTable: 'mod_emails', ftsTable: 'mod_emails_fts', prefix: 'mod_emails', cols: ['body'] },
    { baseTable: 'mod_email_text_pieces', ftsTable: 'mod_email_text_pieces_fts', prefix: 'mod_email_text_pieces', cols: ['text'] },
  ];
  for (const spec of externalFtsSpecs) {
    if (!tableExists(targetDb, spec.baseTable)) continue;
    try {
      const colList = spec.cols.join(', ');
      const newVals = spec.cols.map((c) => `new.${c}`).join(', ');
      const oldVals = spec.cols.map((c) => `old.${c}`).join(', ');
      ensureFts5VirtualTable(
        targetDb,
        spec.ftsTable,
        `${colList}, content='${spec.baseTable}', content_rowid='rowid'`,
        sourceFtsDdlByName,
      );
      runStatements(targetDb, `
        DROP TRIGGER IF EXISTS ${spec.prefix}_ai;
        DROP TRIGGER IF EXISTS ${spec.prefix}_ad;
        DROP TRIGGER IF EXISTS ${spec.prefix}_au;
        CREATE TRIGGER ${spec.prefix}_ai AFTER INSERT ON ${spec.baseTable} BEGIN
          INSERT INTO ${spec.ftsTable}(rowid, ${colList}) VALUES (new.rowid, ${newVals});
        END;
        CREATE TRIGGER ${spec.prefix}_ad AFTER DELETE ON ${spec.baseTable} BEGIN
          INSERT INTO ${spec.ftsTable}(${spec.ftsTable}, rowid, ${colList}) VALUES ('delete', old.rowid, ${oldVals});
        END;
        CREATE TRIGGER ${spec.prefix}_au AFTER UPDATE OF ${colList} ON ${spec.baseTable} BEGIN
          INSERT INTO ${spec.ftsTable}(${spec.ftsTable}, rowid, ${colList}) VALUES ('delete', old.rowid, ${oldVals});
          INSERT INTO ${spec.ftsTable}(rowid, ${colList}) VALUES (new.rowid, ${newVals});
        END;
        INSERT INTO ${spec.ftsTable}(${spec.ftsTable}) VALUES ('rebuild');
      `);
      rebuiltFtsTables.push(spec.ftsTable);
    } catch (err) {
      warnings.push(`Failed to rebuild ${spec.ftsTable} (${err instanceof Error ? err.message : String(err)}).`);
    }
  }

  return {
    priorRuntimeEpoch,
    newRuntimeEpoch,
    restoredSequences,
    outboxDropped,
    outboxQuarantined,
    outboxRequeued,
    settledSessions,
    settledMessages,
    settledApprovals,
    settledFleetNodes,
    rebuiltFtsTables,
  };
}

/**
 * Offline, non-destructive SQLite salvage engine for GoodVibes v4 home databases (`goodvibes.db` / `decisions.db`).
 *
 * - Acquires the home single-writer lock (`retryMs: 0`) so live daemons fail closed with `HomeLockBusyError`.
 * - Verifies home directory custody and rejects symlinked database or sidecar files (`lstatSync` + `O_NOFOLLOW`).
 * - Copies source DB + sidecars into a private `0700` staging directory, leaving the original untouched until
 *   preserved non-destructively as `<name>.corrupt.<timestamp>`.
 * - Dynamically introspects `sqlite_master` to salvage all regular tables (core + `daemon_*` + `mcp_servers` +
 *   `schema_migrations` + all `mod_*` tables), excluding FTS5/vec0 virtual & shadow tables.
 * - Enforces all `goodvibes.db` durability invariants (epoch bump, `sqlite_sequence` monotonicity, `process_bound`
 *   outbox quarantine, settling stuck turns/messages/approvals, rebuilding FTS5 indexes) and verifies
 *   `PRAGMA foreign_key_check` & `PRAGMA integrity_check === 'ok'` before atomic swap into `dataDir` (`0600`).
 */
export async function salvageGoodVibesHomeDatabase(
  dataDir: string,
  opts?: SalvageOptions,
): Promise<SalvageReport> {
  const dbName: SalvageDatabaseName = opts?.dbName ?? 'goodvibes.db';
  if (!VALID_DB_NAMES.has(dbName)) {
    throw new Error(`Unsupported database name for salvage: "${String(dbName)}" (expected "goodvibes.db" or "decisions.db")`);
  }

  const now = opts?.now ?? Date.now();
  const resolvedDir = resolve(dataDir);
  const preCustody = verifyHomeCustody(resolvedDir);
  if (preCustody !== null) {
    throw new Error(preCustody);
  }

  const lock: HeldHomeLock = acquireHomeSingleWriterLock(resolvedDir, {
    retryMs: opts?.lockRetryMs ?? 0,
  });

  const warnings: string[] = [];
  let stagingDir: string | null = null;
  let srcDb: Database | null = null;
  let targetDb: Database | null = null;

  try {
    const postCustody = verifyHomeCustody(resolvedDir);
    if (postCustody !== null) {
      throw new Error(postCustody);
    }
    const canonicalDir = realPath(resolvedDir);
    const dbPath = join(canonicalDir, dbName);

    // Strictly reject symlinked / non-regular target DB and sidecars BEFORE touching anything
    assertRegularFileNoSymlink(dbPath, true);
    const presentSidecarSuffixes: string[] = [];
    for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
      if (assertRegularFileNoSymlink(`${dbPath}${suffix}`, false)) {
        presentSidecarSuffixes.push(suffix);
      }
    }

    // Create private 0700 staging directory inside canonicalDir (same filesystem for atomic swap)
    stagingDir = join(canonicalDir, `.salvage-staging-${process.pid}-${randomBytes(6).toString('hex')}`);
    ensurePrivateDir(stagingDir);

    const stagedSrcDb = join(stagingDir, dbName);
    copyRegularFileNoFollow(dbPath, stagedSrcDb);
    for (const suffix of presentSidecarSuffixes) {
      copyRegularFileNoFollow(`${dbPath}${suffix}`, `${stagedSrcDb}${suffix}`);
    }

    mendStagedCopy(stagedSrcDb, presentSidecarSuffixes.length > 0);

    // Open staged copy with trusted_schema OFF & query_only ON
    srcDb = openStagedSourceDb(
      stagingDir,
      dbName,
      stagedSrcDb,
      dbPath,
      presentSidecarSuffixes.length > 0,
      warnings,
    );

    const masterRows = srcDb
      .query<SqliteMasterRow, []>('SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL')
      .all();

    const virtualTableNames = new Set<string>();
    const sourceFtsDdlByName = new Map<string, string>();
    for (const row of masterRows) {
      if (row.type === 'table' && row.sql && VIRTUAL_TABLE_DDL_RE.test(row.sql)) {
        virtualTableNames.add(row.name);
        if (/\bUSING\s+fts5\b/i.test(row.sql)) {
          sourceFtsDdlByName.set(row.name, row.sql);
        }
      }
    }

    const skippedVirtualOrShadowTables: string[] = [];
    const regularTables: SqliteMasterRow[] = [];
    const excludedTableNames = new Set<string>(virtualTableNames);

    for (const row of masterRows) {
      if (row.type !== 'table') continue;
      if (row.name.startsWith('sqlite_')) continue;
      if (isVirtualOrShadowName(row.name, virtualTableNames)) {
        skippedVirtualOrShadowTables.push(row.name);
        excludedTableNames.add(row.name);
        continue;
      }
      regularTables.push(row);
    }

    const regularTableNames = new Set(regularTables.map((t) => t.name));

    // Create fresh target SQLite database in staging dir
    const stagedTargetDb = join(stagingDir, `${dbName}.salvaged`);
    targetDb = new Database(stagedTargetDb);
    chmodPrivateFile(stagedTargetDb);
    targetDb.exec('PRAGMA auto_vacuum = INCREMENTAL;');
    targetDb.exec('PRAGMA trusted_schema = OFF;');
    targetDb.exec('PRAGMA foreign_keys = OFF;');
    targetDb.exec('PRAGMA journal_mode = DELETE;');
    targetDb.exec('PRAGMA synchronous = FULL;');

    const tableReports: SalvageTableReport[] = [];
    let totalRowsCopied = 0;
    let totalRowsFailed = 0;

    for (const tbl of regularTables) {
      if (!tbl.sql) continue;
      try {
        targetDb.exec(tbl.sql);
      } catch (err) {
        warnings.push(`Skipped table "${tbl.name}": DDL failed (${err instanceof Error ? err.message : String(err)}).`);
        continue;
      }
      let report = { table: tbl.name, ...copyReadableRows(srcDb, targetDb, tbl.name, tbl.sql) };
      if (tbl.name === 'schema_migrations' && hasLoss(report)) {
        const kept = keepMigrationsKnown(srcDb, targetDb, now);
        report = { ...report, rowsCopied: report.rowsCopied + kept, rowsFailed: Math.max(0, report.rowsFailed - kept) };
      }
      tableReports.push(report);
      totalRowsCopied += report.rowsCopied;
      totalRowsFailed += report.rowsFailed;
    }

    // Recreate indexes on regular tables
    for (const row of masterRows) {
      if (row.type !== 'index' || !row.sql) continue;
      if (!regularTableNames.has(row.tbl_name)) continue;
      try {
        targetDb.exec(row.sql);
      } catch (err) {
        warnings.push(`Skipped index "${row.name}" on "${row.tbl_name}" (${err instanceof Error ? err.message : String(err)}).`);
      }
    }

    // Recreate non-FTS / non-vec0 triggers & views
    for (const row of masterRows) {
      if (row.type !== 'trigger' || !row.sql) continue;
      if (!regularTableNames.has(row.tbl_name)) continue;
      if (triggerReferencesExcludedTable(row.sql, excludedTableNames)) continue;
      try {
        targetDb.exec(row.sql);
      } catch (err) {
        warnings.push(`Skipped trigger "${row.name}" (${err instanceof Error ? err.message : String(err)}).`);
      }
    }
    for (const row of masterRows) {
      if (row.type !== 'view' || !row.sql) continue;
      if (triggerReferencesExcludedTable(row.sql, excludedTableNames)) continue;
      try {
        targetDb.exec(row.sql);
      } catch (err) {
        warnings.push(`Skipped view "${row.name}" (${err instanceof Error ? err.message : String(err)}).`);
      }
    }

    // Apply goodvibes.db durability & safety invariants
    let priorRuntimeEpoch = 0;
    let newRuntimeEpoch = 0;
    let restoredSequences: Record<string, number> = {};
    let outboxDropped = 0;
    let outboxQuarantined = 0;
    let outboxRequeued = 0;
    let settledSessions = 0;
    let settledMessages = 0;
    let settledApprovals = 0;
    let settledFleetNodes = 0;
    let rebuiltFtsTables: string[] = [];
    let putTogether: ChatsPutTogether = { projectsBack: 0, projectsWithoutFolder: 0, chatsBack: 0, chatsInLastProject: 0, messagesJoined: 0 };

    if (dbName === 'goodvibes.db') {
      const inv = enforceGoodVibesDurabilityInvariants(srcDb, targetDb, sourceFtsDdlByName, now, warnings);
      priorRuntimeEpoch = inv.priorRuntimeEpoch;
      newRuntimeEpoch = inv.newRuntimeEpoch;
      restoredSequences = inv.restoredSequences;
      outboxDropped = inv.outboxDropped;
      outboxQuarantined = inv.outboxQuarantined;
      outboxRequeued = inv.outboxRequeued;
      settledSessions = inv.settledSessions;
      settledMessages = inv.settledMessages;
      settledApprovals = inv.settledApprovals;
      settledFleetNodes = inv.settledFleetNodes;
      rebuiltFtsTables = inv.rebuiltFtsTables;
      const isHit = (name: string): boolean => tableReports.some((report) => report.table === name && hasLoss(report));
      try {
        putTogether = putChatsTogether(targetDb, canonicalDir, { projects: isHit('projects'), sessions: isHit('sessions'), messages: isHit('messages') });
      } catch (err) {
        if (isStorageError(err)) throw err;
        warnings.push(`Some chats or messages that were saved may not be shown (${err instanceof Error ? err.message : String(err)}).`);
      }
    }

    // Verify PRAGMA foreign_key_check & PRAGMA integrity_check === 'ok' BEFORE atomic swap
    const fkRows = targetDb
      .query<{ table: string; rowid: number | null; parent: string; fkid: number }, []>('PRAGMA foreign_key_check')
      .all();
    const foreignKeyViolations = fkRows.length;
    if (foreignKeyViolations > 0 && opts?.allowForeignKeyViolations !== true) {
      const where = [...new Set(fkRows.map(({ table, parent }) => `${table} (to ${parent})`))].join(', ');
      throw new Error(`${dbName} was not repaired, and nothing was changed: ${foreignKeyViolations} of the entries that can be saved belong to lost ones, in ${where}. To repair it all the same and keep them: goodvibes db salvage${dbName === 'decisions.db' ? ' --db decisions' : ''} --allow-foreign-key-violations`);
    }

    const integrityRows = targetDb
      .query<{ integrity_check: string }, []>('PRAGMA integrity_check')
      .all();
    const integrityOk =
      integrityRows.length === 1
      && (integrityRows[0]?.integrity_check ?? '').trim().toLowerCase() === 'ok';
    if (!integrityOk) {
      const summary = integrityRows.map((r) => r.integrity_check).join('; ') || 'empty result';
      throw new Error(`Salvaged database failed PRAGMA integrity_check: ${summary}`);
    }

    // Close DB handles before atomic filesystem swap
    targetDb.close();
    targetDb = null;
    srcDb.close();
    srcDb = null;

    chmodPrivateFile(stagedTargetDb);
    fsyncRegularFile(stagedTargetDb);

    // Choose non-colliding backup path for the original corrupt file(s)
    let corruptBackupPath = join(canonicalDir, `${dbName}.corrupt.${now}`);
    if (existsSync(corruptBackupPath)) {
      corruptBackupPath = join(canonicalDir, `${dbName}.corrupt.${now}.${randomBytes(4).toString('hex')}`);
    }

    // Re-verify non-symlink custody immediately before rename
    assertRegularFileNoSymlink(dbPath, true);
    for (const suffix of presentSidecarSuffixes) {
      assertRegularFileNoSymlink(`${dbPath}${suffix}`, false);
    }

    const preservedSidecars: string[] = [];
    const renamedOriginals: Array<readonly [string, string]> = [];
    try {
      renameSync(dbPath, corruptBackupPath);
      renamedOriginals.push([dbPath, corruptBackupPath]);
      chmodPrivateFile(corruptBackupPath);

      for (const suffix of presentSidecarSuffixes) {
        const origSidecar = `${dbPath}${suffix}`;
        const backupSidecar = `${corruptBackupPath}${suffix}`;
        if (existsSync(origSidecar)) {
          renameSync(origSidecar, backupSidecar);
          renamedOriginals.push([origSidecar, backupSidecar]);
          chmodPrivateFile(backupSidecar);
          preservedSidecars.push(backupSidecar);
        }
      }

      renameSync(stagedTargetDb, dbPath);
      chmodPrivateFile(dbPath);
      syncDirectoryBestEffort(canonicalDir);
    } catch (swapErr) {
      // Best-effort rollback if atomic swap failed midway
      for (const [origPath, backupPath] of renamedOriginals.reverse()) {
        try {
          if (existsSync(backupPath) && !existsSync(origPath)) {
            renameSync(backupPath, origPath);
          }
        } catch {
          // Ignore secondary rollback errors
        }
      }
      throw swapErr;
    }

    return {
      dataDir: canonicalDir,
      dbName,
      dbPath,
      corruptBackupPath,
      preservedSidecars,
      tables: tableReports,
      totalRowsCopied,
      totalRowsFailed,
      isLossKnown: tableReports.every((table) => table.isLossKnown),
      skippedVirtualOrShadowTables,
      priorRuntimeEpoch,
      newRuntimeEpoch,
      restoredSequences,
      outboxDropped,
      outboxQuarantined,
      outboxRequeued,
      settledSessions,
      settledMessages,
      settledApprovals,
      settledFleetNodes,
      rebuiltFtsTables,
      putTogether,
      foreignKeyViolations,
      integrityCheck: 'ok',
      warnings,
    };
  } finally {
    if (targetDb) {
      try { targetDb.close(); } catch { /* ignore */ }
    }
    if (srcDb) {
      try { srcDb.close(); } catch { /* ignore */ }
    }
    if (stagingDir) {
      try { rmSync(stagingDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    lock.release();
  }
}
