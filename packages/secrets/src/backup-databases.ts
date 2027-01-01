/* What a backup does with databases: a copy made in one go, and what has to be put right in one that comes to another place. */
import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { chmodSync } from 'node:fs';
import { ASSISTANT_ELSEWHERE, CUT_OFF_REPLIES } from '@goodvibes/contracts';
import { isMessageIndexWhole, renewMessageIndex, runStatements } from '@goodvibes/sandbox';
import { assertNotSymlinkIfExists } from './backup-archive.ts';
import type { BackupProgress } from './backup-files.ts';

/** In a database that a version which was undone has left: the list of the rows that no older version has a place for. */
export const NOT_TAKEN_OVER_TABLE = 'goodvibes_not_taken_over';

const OUTBOX_EXPORT_QUARANTINE_ERROR = 'It was under way when the backup was made, so it is not known whether it went through.';
const OUTBOX_IMPORT_QUARANTINE_ERROR = 'It was under way when the backup was taken back, so it is not known whether it went through.';
/** All of a database is read, and with the usual 2 MB of memory a large part of it several times. */
const READS_ALL_OF_IT = 'PRAGMA cache_size = -64000;';
/** For a copy that is only there until it is in the backup, or that is brought to safety together with everything else that comes in. */
const NOBODY_HAS_IT_YET = `PRAGMA trusted_schema = OFF; PRAGMA journal_mode = DELETE; PRAGMA synchronous = OFF; ${READS_ALL_OF_IT}`;
const VEC0_TABLE_NAME_RE = /_vec0(?:_.*)?$/i;

/** A setting that an imported home has until its first start: the sessions whose work the backup cut off. */
export const CUT_OFF_BY_BACKUP_SETTING = 'backup.cutOffSessions';

/** What is on its way to and from the chats of channels, and to the user's devices. */
const CHAT_QUEUE_TABLES = ['daemon_channel_texts', 'mod_channel_waiting_messages', 'mod_channel_fetched_updates', 'mod_waiting_pushes'] as const;

export const CLONE_MODE_HOST_BOUND_TABLES: readonly string[] = [
  'mod_paired_devices', 'mod_pairing_codes', 'mod_pairing_authority_meta', 'mod_pairing_revocations',
  'mod_companion_tokens', 'mod_native_continuations', 'mod_relay_codes', 'mod_stepup_credentials',
  'mod_stepup_reg_offers', 'mod_vapid_keys', 'mod_push_subscriptions',
  'mod_peer_links', 'mod_share_links', 'daemon_phone_commands', 'daemon_lent_devices', 'mod_ci_continuations',
  'mod_cloudflare_tunnels', 'mod_cloudflare_state',
  'mod_cluster_nodes', 'mod_cluster_meta', 'mod_cluster_authority',
  'mod_cluster_job_leases', 'mod_cluster_job_claims', 'mod_cluster_fencing_tokens',
  'mod_cluster_config_replica', 'mod_cluster_config_held', 'group_time',
  'daemon_shared_chats', 'daemon_taken_out_messages', 'daemon_passed_messages',
  ...CHAT_QUEUE_TABLES,
];

function quoteSqlIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function sqlTableExists(db: Database, tableName: string): boolean {
  const row = db
    .query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName);
  return row !== null;
}

function sqlTableColumns(db: Database, tableName: string): Set<string> {
  return new Set(
    db.query<{ name: string }, []>(`PRAGMA table_info(${quoteSqlIdent(tableName)})`).all().map((c) => c.name),
  );
}

function verifySqliteIntegrity(db: Database, label: string): void {
  const rows = db.query<{ integrity_check: string }, []>('PRAGMA integrity_check').all();
  const ok = rows.length === 1 && (rows[0]?.integrity_check ?? '').trim().toLowerCase() === 'ok';
  if (!ok) {
    const detail = rows.map((r) => r.integrity_check).join('; ') || 'empty result';
    throw new Error(`SQLite integrity check failed for ${label}: ${detail}`);
  }
}

function quarantineOutboxInDb(db: Database, quarantineReason: string, withDone = true): number {
  if (!sqlTableExists(db, 'outbox')) return 0;
  const cols = sqlTableColumns(db, 'outbox');
  if (!cols.has('status')) return 0;

  if (withDone) db.query("DELETE FROM outbox WHERE status IN ('done', 'abandoned')").run();
  if (!cols.has('replay_class')) {
    db.exec("ALTER TABLE outbox ADD COLUMN replay_class TEXT NOT NULL DEFAULT 'process_bound'");
  }
  if (!cols.has('owner_epoch')) {
    db.exec('ALTER TABLE outbox ADD COLUMN owner_epoch INTEGER');
  }
  if (!cols.has('last_error')) {
    db.exec('ALTER TABLE outbox ADD COLUMN last_error TEXT');
  }
  const quarantineRes = db.query(`
    UPDATE outbox
    SET status = 'unknown',
        owner_epoch = NULL,
        last_error = ?
    WHERE status IN ('pending', 'running', 'unknown')
      AND COALESCE(replay_class, 'process_bound') != 'replay_safe'
  `).run(quarantineReason);
  db.query(`
    UPDATE outbox
    SET status = 'pending',
        owner_epoch = NULL
    WHERE status IN ('pending', 'running')
      AND replay_class = 'replay_safe'
  `).run();
  return quarantineRes.changes;
}

function settleInFlightStateInDb(db: Database, now: number): void {
  const nowInt = Math.floor(now);
  if (sqlTableExists(db, 'sessions')) {
    const cols = sqlTableColumns(db, 'sessions');
    if (cols.has('status')) {
      const sets = ["status = 'idle'"];
      if (cols.has('active_turn_id')) sets.push('active_turn_id = NULL');
      if (cols.has('updated_at')) sets.push(`updated_at = ${nowInt}`);
      db.exec(`UPDATE sessions SET ${sets.join(', ')} WHERE status IN ('running', 'waiting_approval')`);
      if (cols.has('active_turn_id')) {
        const suspendedSets = ['active_turn_id = NULL'];
        if (cols.has('updated_at')) suspendedSets.push(`updated_at = ${nowInt}`);
        db.exec(
          `UPDATE sessions SET ${suspendedSets.join(', ')} WHERE status = 'suspended' AND active_turn_id IS NOT NULL`,
        );
      }
    }
  }
  if (sqlTableExists(db, 'messages')) {
    const cols = sqlTableColumns(db, 'messages');
    if (cols.has('delivery_state')) {
      const sets = ["delivery_state = 'cancelled'"];
      if (cols.has('updated_at')) sets.push(`updated_at = ${nowInt}`);
      db.exec(`UPDATE messages SET ${sets.join(', ')} WHERE delivery_state = 'streaming'`);
    }
  }
  if (sqlTableExists(db, 'approvals')) {
    const cols = sqlTableColumns(db, 'approvals');
    if (cols.has('status')) {
      const sets = ["status = 'denied'"];
      if (cols.has('resolved_at')) sets.push(`resolved_at = COALESCE(resolved_at, ${nowInt})`);
      db.exec(`UPDATE approvals SET ${sets.join(', ')} WHERE status = 'pending'`);
    }
  }
  if (sqlTableExists(db, 'fleet_nodes')) {
    const cols = sqlTableColumns(db, 'fleet_nodes');
    if (cols.has('status')) {
      const sets = ["status = 'idle'"];
      if (cols.has('updated_at')) sets.push(`updated_at = ${nowInt}`);
      const bgFilter = cols.has('is_background_service') ? ' AND COALESCE(is_background_service, 0) = 0' : '';
      db.exec(`UPDATE fleet_nodes SET ${sets.join(', ')} WHERE status IN ('running', 'waiting_approval')${bgFilter}`);
    }
  }
}

/** Before `settleInFlightStateInDb`: keeps for the first start after an import which sessions were at work, or were still to go on after a restart. */
function noteCutOffSessions(db: Database, now: number): void {
  if (!sqlTableExists(db, 'settings') || !sqlTableExists(db, 'sessions') || !sqlTableColumns(db, 'sessions').has('status')) return;
  db.query(`
    INSERT OR REPLACE INTO settings (key, value_json, updated_at)
    SELECT ?1, json_group_array(id), ?2 FROM (
      SELECT id FROM sessions WHERE status IN ('running', 'waiting_approval')
      UNION SELECT value FROM json_each((SELECT value_json FROM settings WHERE key = ?1))
      UNION SELECT value ->> '$.sessionId' FROM json_each((SELECT value_json FROM settings WHERE key = ?3))
    )
  `).run(CUT_OFF_BY_BACKUP_SETTING, Math.floor(now), CUT_OFF_REPLIES);
  // The machine it is brought to isn't linked with the others.
  db.query('DELETE FROM settings WHERE key IN (?, ?)').run(CUT_OFF_REPLIES, ASSISTANT_ELSEWHERE);
}

/** What came here in an earlier backup and waits for the user, by the column that says so. */
const FROM_EARLIER_BACKUP: Partial<Record<typeof CHAT_QUEUE_TABLES[number], readonly [column: string, isIt: string]>> = {
  daemon_channel_texts: ['from_backup', 'from_backup = 1'],
  mod_channel_waiting_messages: ['message_json', "message_json ->> '$.isFromBackup' IS NOT NULL"],
  mod_channel_fetched_updates: ['update_json', "update_json ->> '$.isFromBackup' IS NOT NULL"],
};

/** What a chat still waits for in this home is brought there by the installation the copy is made of. */
function forgetChatQueues(db: Database): void {
  for (const table of CHAT_QUEUE_TABLES) {
    if (!sqlTableExists(db, table)) continue;
    const [column, isIt] = FROM_EARLIER_BACKUP[table] ?? [];
    db.exec(`DELETE FROM ${table}${column !== undefined && sqlTableColumns(db, table).has(column) ? ` WHERE NOT (${isIt})` : ''}`);
  }
  if (sqlTableExists(db, 'daemon_channel_replies')) db.exec("DELETE FROM daemon_channel_replies WHERE message_id <> ''");
}

/**
 * Nobody knows whether the installation the backup comes from was started again and has brought it to the chats itself.
 * So nothing of it goes on by itself here: the user decides on each text and each message.
 */
function holdChatQueues(db: Database): void {
  const has = (table: string, ...columns: readonly string[]): boolean => {
    const there = sqlTableExists(db, table) ? sqlTableColumns(db, table) : new Set<string>();
    return columns.every((column) => there.has(column));
  };
  if (has('daemon_channel_texts', 'text')) {
    if (!has('daemon_channel_texts', 'from_backup')) db.exec('ALTER TABLE daemon_channel_texts ADD COLUMN from_backup INTEGER NOT NULL DEFAULT 0');
    if (has('daemon_channel_replies', 'message_id')) {
      // Finished, and not yet among the texts to send. The chat can have the beginning of it.
      const rest = !has('daemon_channel_replies', 'said') ? 'reply.content'
        : 'CASE WHEN substr(reply.content, 1, length(asked.said)) = asked.said THEN substr(reply.content, length(asked.said) + 1) ELSE reply.content END';
      db.exec(`
        INSERT INTO daemon_channel_texts (channel_id, sender, session_id, turn_id, text)
        SELECT asked.channel_id, asked.sender, asked.session_id, reply.turn_id, ${rest}
        FROM daemon_channel_replies asked
        JOIN messages question ON question.id = asked.message_id
        JOIN messages reply ON reply.rowid = (
          SELECT rowid FROM messages
          WHERE session_id = asked.session_id AND turn_id = question.turn_id AND role = 'assistant'
          ORDER BY created_at DESC, rowid DESC LIMIT 1
        )
        WHERE reply.delivery_state = 'sent' AND trim(${rest}) <> ''
        GROUP BY asked.session_id, asked.channel_id, reply.id
        ORDER BY reply.created_at
      `);
      // A paused reply is still said there when the user has it go on.
      db.exec(`
        DELETE FROM daemon_channel_replies WHERE message_id <> '' AND session_id NOT IN (
          SELECT value FROM json_each((SELECT value_json FROM settings WHERE key = 'fleet.pausedSessions'))
        )
      `);
    }
    db.exec('UPDATE daemon_channel_texts SET from_backup = 1');
  }
  for (const [table, message] of [['mod_channel_waiting_messages', 'message_json'], ['mod_channel_fetched_updates', 'update_json']] as const) {
    if (has(table, message)) db.exec(`UPDATE ${table} SET ${message} = json_set(${message}, '$.isFromBackup', json('true'))`);
  }
}

/** For everything that would go on by itself, see `importedHome` in the kernel. */
function noteImport(db: Database, isClone: boolean, now: number): void {
  if (!sqlTableExists(db, 'runtime_meta')) return;
  const newest = sqlTableExists(db, 'sessions') && sqlTableColumns(db, 'sessions').has('updated_at')
    ? db.query<{ at: number | null }, []>('SELECT MAX(updated_at) AS at FROM sessions').get()?.at ?? 0
    : 0;
  // The clock of the other computer may have been ahead.
  const at = Math.floor(Math.max(now, newest));
  const note = db.query('INSERT OR REPLACE INTO runtime_meta (key, value_int, updated_at) VALUES (?, ?, ?)');
  note.run('imported_at', at, Math.floor(now));
  if (isClone) note.run('cloned_at', at, Math.floor(now));
}

function bumpRuntimeEpochInDb(db: Database, now: number): number {
  const hasRuntimeMeta = sqlTableExists(db, 'runtime_meta');
  const priorRow = hasRuntimeMeta
    ? db.query<{ value_int: number }, []>("SELECT value_int FROM runtime_meta WHERE key = 'runtime_epoch'").get()
    : null;
  const priorEpoch = typeof priorRow?.value_int === 'number' && Number.isFinite(priorRow.value_int)
    ? Math.max(0, Math.floor(priorRow.value_int))
    : 0;
  let maxOutboxEpoch = 0;
  if (sqlTableExists(db, 'outbox') && sqlTableColumns(db, 'outbox').has('owner_epoch')) {
    const outboxRow = db.query<{ m: number | null }, []>('SELECT COALESCE(MAX(owner_epoch), 0) AS m FROM outbox').get();
    if (typeof outboxRow?.m === 'number' && Number.isFinite(outboxRow.m)) {
      maxOutboxEpoch = Math.max(0, Math.floor(outboxRow.m));
    }
  }
  const newEpoch = Math.max(maxOutboxEpoch, priorEpoch, 1) + 1;
  if (hasRuntimeMeta) {
    db.query(`
      INSERT INTO runtime_meta (key, value_int, updated_at)
      VALUES ('runtime_epoch', ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value_int = excluded.value_int,
        updated_at = excluded.updated_at
    `).run(newEpoch, now);
  }
  return newEpoch;
}

function dropVectorTables(db: Database): readonly string[] {
  const droppedVec0Tables: string[] = [];
  const masterTables = db
    .query<{ name: string; sql: string | null }, []>("SELECT name, sql FROM sqlite_master WHERE type = 'table'")
    .all();

  const virtualVec0Names = new Set<string>();
  for (const row of masterTables) {
    if (row.sql && /^\s*CREATE\s+VIRTUAL\s+TABLE\b.*\bUSING\s+vec0\b/i.test(row.sql)) virtualVec0Names.add(row.name);
  }

  const toDrop: string[] = [...virtualVec0Names];
  for (const row of masterTables) {
    if (row.name.startsWith('sqlite_') || virtualVec0Names.has(row.name)) continue;
    if (VEC0_TABLE_NAME_RE.test(row.name)) toDrop.push(row.name);
  }
  for (const tbl of toDrop) {
    if (!sqlTableExists(db, tbl)) continue;
    try {
      db.exec(`DROP TABLE IF EXISTS ${quoteSqlIdent(tbl)}`);
      droppedVec0Tables.push(tbl);
    } catch {
      try {
        db.exec('PRAGMA writable_schema = ON;');
        db.query('DELETE FROM sqlite_master WHERE name = ? OR name LIKE ?').run(tbl, `${tbl}_%`);
        db.exec('PRAGMA writable_schema = OFF;');
        droppedVec0Tables.push(tbl);
      } catch {
        // Ignore
      }
    }
  }

  return droppedVec0Tables;
}

/** An index of the words in the columns of a table, which three triggers keep up. */
interface WordIndex {
  readonly baseTable: string;
  readonly ftsTable: string;
  /** What the names of the triggers begin with. */
  readonly prefix: string;
  readonly cols: readonly string[];
}

const WORD_INDEXES: readonly WordIndex[] = [
  { baseTable: 'mod_memories', ftsTable: 'mod_memories_fts', prefix: 'mod_memories', cols: ['title', 'content', 'tags_json'] },
  { baseTable: 'mod_knowledge_nodes', ftsTable: 'mod_knowledge_fts', prefix: 'mod_knowledge', cols: ['title', 'body', 'slug'] },
  { baseTable: 'mod_emails', ftsTable: 'mod_emails_fts', prefix: 'mod_emails', cols: ['body'] },
  { baseTable: 'mod_email_text_pieces', ftsTable: 'mod_email_text_pieces_fts', prefix: 'mod_email_text_pieces', cols: ['text'] },
];

/** Whether an index can stay as it came: it is kept up, and has the rows of its table under the same numbers. See `isMessageIndexWhole`. */
function isIndexWhole(db: Database, { baseTable, ftsTable, prefix }: WordIndex): boolean {
  const { there } = db.query<{ there: number }, string[]>('SELECT COUNT(*) AS there FROM sqlite_master WHERE name IN (?, ?, ?, ?, ?)')
    .get(ftsTable, `${ftsTable}_docsize`, `${prefix}_ai`, `${prefix}_ad`, `${prefix}_au`)!;
  return there === 5 && db.query(`
    SELECT 1 FROM (SELECT id FROM ${ftsTable}_docsize EXCEPT SELECT rowid FROM ${baseTable})
    UNION ALL SELECT 1 FROM (SELECT rowid FROM ${baseTable} EXCEPT SELECT id FROM ${ftsTable}_docsize) LIMIT 1
  `).get() === null;
}

function renewIndex(db: Database, { baseTable, ftsTable, prefix, cols }: WordIndex): void {
  const colList = cols.join(', ');
  const newVals = cols.map((c) => `new.${c}`).join(', ');
  const oldVals = cols.map((c) => `old.${c}`).join(', ');
  const former = db.query<{ sql: string | null }, [string]>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(ftsTable)?.sql ?? '';
  runStatements(db, `
    DROP TRIGGER IF EXISTS ${prefix}_ai;
    DROP TRIGGER IF EXISTS ${prefix}_ad;
    DROP TRIGGER IF EXISTS ${prefix}_au;
    DROP TABLE IF EXISTS ${ftsTable};
  `);
  db.exec(/^\s*CREATE\s+VIRTUAL\s+TABLE\b.*\bUSING\s+fts5\b/is.test(former)
    ? former
    : `CREATE VIRTUAL TABLE ${ftsTable} USING fts5(${colList}, content='${baseTable}', content_rowid='rowid')`);
  runStatements(db, `
    CREATE TRIGGER ${prefix}_ai AFTER INSERT ON ${baseTable} BEGIN INSERT INTO ${ftsTable}(rowid, ${colList}) VALUES (new.rowid, ${newVals}); END;
    CREATE TRIGGER ${prefix}_ad AFTER DELETE ON ${baseTable} BEGIN INSERT INTO ${ftsTable}(${ftsTable}, rowid, ${colList}) VALUES ('delete', old.rowid, ${oldVals}); END;
    CREATE TRIGGER ${prefix}_au AFTER UPDATE OF ${colList} ON ${baseTable} BEGIN
      INSERT INTO ${ftsTable}(${ftsTable}, rowid, ${colList}) VALUES ('delete', old.rowid, ${oldVals});
      INSERT INTO ${ftsTable}(rowid, ${colList}) VALUES (new.rowid, ${newVals});
    END;
    INSERT INTO ${ftsTable}(${ftsTable}) VALUES ('rebuild');
  `);
}

/**
 * Makes the indexes for searches anew, all of them or those that can't stay as they came. That takes many times as long as
 * everything else. Gives their names.
 */
function renewIndexes(db: Database, which: 'all' | 'incomplete', onProgress: BackupProgress | undefined): readonly string[] {
  const renewed: string[] = [];
  const step = 'Making the index for searches';
  if (sqlTableExists(db, 'messages') && (which === 'all' || !isMessageIndexWhole(db))) {
    renewMessageIndex(db, (done, all) => onProgress?.(step, done, all, 'messages'));
    renewed.push('messages_fts');
  }
  for (const index of WORD_INDEXES) {
    if (!sqlTableExists(db, index.baseTable) || (which === 'incomplete' && isIndexWhole(db, index))) continue;
    onProgress?.(step);
    renewIndex(db, index);
    renewed.push(index.ftsTable);
  }
  return renewed;
}

export interface Snapshot {
  readonly source: string;
  readonly target: string;
  /** Whether it is `goodvibes.db`, with what was going on at the moment. */
  readonly isMain: boolean;
  /** Whether the service makes the copy of its own database and goes on with everything itself. */
  readonly isInUse: boolean;
  readonly now: number;
}

/** How large a copy of a database becomes, without the room it has free inside. */
export function sizeOfSnapshot(source: string): number {
  const st = assertNotSymlinkIfExists(source);
  if (!st?.isFile()) throw new Error(`Expected regular SQLite database file at "${source}"`);
  const db = new Database(source);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const { page_count: pages } = db.query<{ page_count: number }, []>('PRAGMA page_count').get()!;
    const { freelist_count: free } = db.query<{ freelist_count: number }, []>('PRAGMA freelist_count').get()!;
    const { page_size: size } = db.query<{ page_size: number }, []>('PRAGMA page_size').get()!;
    return (pages - free) * size;
  } finally {
    db.close();
  }
}

/** Copies a database in one go, also while it is in use, and settles in the copy what was going on. Gives what was put on hold. */
export function snapshotDatabase({ source, target, isMain, isInUse, now }: Snapshot, onProgress?: BackupProgress): number {
  const from = new Database(source);
  try {
    from.exec('PRAGMA busy_timeout = 5000;');
    from.exec(`PRAGMA trusted_schema = OFF; ${READS_ALL_OF_IT}`);
    from.exec(`VACUUM INTO '${target.replace(/'/g, "''")}';`);
  } finally {
    from.close();
  }
  try { chmodSync(target, 0o600); } catch { /* ignore */ }
  const db = new Database(target);
  try {
    runStatements(db, NOBODY_HAS_IT_YET);
    let quarantined = 0;
    const settle = db.transaction(() => {
      quarantined = quarantineOutboxInDb(db, OUTBOX_EXPORT_QUARANTINE_ERROR);
      noteCutOffSessions(db, now);
      settleInFlightStateInDb(db, now);
      if (isInUse) forgetChatQueues(db);
    });
    const settleAndVerify = (): void => {
      if (isMain) settle();
      verifySqliteIntegrity(db, `the copy of "${source}"`);
    };
    try {
      settleAndVerify();
    } catch (err) {
      if (!isMain) throw err;
      // All the data may be there and only an index for searches be damaged. The copy gets new ones then.
      try { renewIndexes(db, 'all', onProgress); } catch { throw err; }
      settleAndVerify();
    }
    return quarantined;
  } finally {
    db.close();
  }
}

export interface PreparedMainDatabase {
  readonly newRuntimeEpoch: number;
  readonly outboxQuarantined: number;
  readonly droppedVec0Tables: readonly string[];
  readonly rebuiltFtsTables: readonly string[];
  readonly rotatedClusterNodeId?: string | undefined;
  readonly clearedHostBoundTables: readonly string[];
}

/** Takes out what belongs to the computer the backup comes from. */
function forgetTheHost(db: Database, nodeId: string): { readonly isRotated: boolean; readonly cleared: readonly string[] } {
  const isRotated = sqlTableExists(db, 'mod_cluster_identity') && sqlTableColumns(db, 'mod_cluster_identity').has('node_id');
  if (isRotated) db.query('UPDATE mod_cluster_identity SET node_id = ?').run(nodeId);
  const cleared = CLONE_MODE_HOST_BOUND_TABLES.filter((table) => sqlTableExists(db, table));
  for (const table of cleared) db.exec(`DELETE FROM ${quoteSqlIdent(table)}`);
  return { isRotated, cleared };
}

/**
 * Makes an imported `goodvibes.db` ready for this computer. It is not checked: `snapshotDatabase` has checked it all when it went
 * into the backup, nothing in a backup changes unnoticed, and with a large one that would take longer than everything else here.
 */
export function prepareMainDatabase(path: string, isClone: boolean, now: number, onProgress?: BackupProgress): PreparedMainDatabase {
  const db = new Database(path);
  try {
    runStatements(db, NOBODY_HAS_IT_YET);
    const newRuntimeEpoch = bumpRuntimeEpochInDb(db, now);
    const outboxQuarantined = quarantineOutboxInDb(db, OUTBOX_IMPORT_QUARANTINE_ERROR);
    noteCutOffSessions(db, now);
    noteImport(db, isClone, now);
    settleInFlightStateInDb(db, now);
    if (isClone) forgetChatQueues(db);
    else holdChatQueues(db);
    const droppedVec0Tables = dropVectorTables(db);
    const rebuiltFtsTables = renewIndexes(db, 'incomplete', onProgress);
    const nodeId = randomUUID();
    const { isRotated, cleared } = isClone ? forgetTheHost(db, nodeId) : { isRotated: false, cleared: [] };
    return {
      newRuntimeEpoch, outboxQuarantined, droppedVec0Tables, rebuiltFtsTables,
      ...(isRotated ? { rotatedClusterNodeId: nodeId } : {}),
      clearedHostBoundTables: cleared,
    };
  } finally {
    db.close();
  }
}

/** The same for a main database that a version which was undone has left: a later version takes over from it what is listed. */
export function prepareKeptMainDatabase(path: string, isClone: boolean, now: number): void {
  const db = new Database(path);
  try {
    runStatements(db, NOBODY_HAS_IT_YET);
    // Every row that is listed has to stay.
    quarantineOutboxInDb(db, OUTBOX_IMPORT_QUARANTINE_ERROR, false);
    settleInFlightStateInDb(db, now);
    if (!isClone) return holdChatQueues(db);
    const { cleared } = forgetTheHost(db, randomUUID());
    if (!sqlTableExists(db, NOT_TAKEN_OVER_TABLE)) return;
    const forget = db.query(`DELETE FROM ${NOT_TAKEN_OVER_TABLE} WHERE table_name = ?`);
    for (const table of [...cleared, 'mod_cluster_identity']) forget.run(table);
  } finally {
    db.close();
  }
}
