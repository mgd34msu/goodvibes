/* What a backup does with databases: a copy made in one go, and what has to be put right in one that comes to another place. */
import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { chmodSync } from 'node:fs';
import { runStatements } from '@goodvibes/sandbox';
import { assertNotSymlinkIfExists } from './backup-archive.ts';

/** In a database that a version which was undone has left: the list of the rows that no older version has a place for. */
export const NOT_TAKEN_OVER_TABLE = 'goodvibes_not_taken_over';

const OUTBOX_EXPORT_QUARANTINE_ERROR = 'It was under way when the backup was made, so it is not known whether it went through.';
const OUTBOX_IMPORT_QUARANTINE_ERROR = 'It was under way when the backup was taken back, so it is not known whether it went through.';
const VEC0_TABLE_NAME_RE = /_vec0(?:_.*)?$/i;

/** A setting that an imported home has until its first start: the sessions whose work the backup cut off. */
export const CUT_OFF_BY_BACKUP_SETTING = 'backup.cutOffSessions';

/** What is on its way to and from the chats of channels. */
const CHAT_QUEUE_TABLES = ['daemon_channel_texts', 'mod_channel_waiting_messages', 'mod_channel_fetched_updates'] as const;

export const CLONE_MODE_HOST_BOUND_TABLES: readonly string[] = [
  'mod_paired_devices', 'mod_pairing_codes', 'mod_pairing_authority_meta', 'mod_pairing_revocations',
  'mod_companion_tokens', 'mod_native_continuations', 'mod_relay_codes', 'mod_stepup_credentials',
  'mod_stepup_reg_offers', 'mod_vapid_keys', 'mod_push_subscriptions',
  'mod_peer_links', 'mod_share_links', 'daemon_phone_commands', 'mod_ci_continuations',
  'mod_cloudflare_tunnels', 'mod_cloudflare_state',
  'mod_cluster_nodes', 'mod_cluster_meta', 'mod_cluster_authority',
  'mod_cluster_job_leases', 'mod_cluster_job_claims', 'mod_cluster_fencing_tokens',
  'mod_cluster_config_replica', 'mod_cluster_config_held', 'mod_cluster_secret_revisions',
  'daemon_shared_chats',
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

/** Before `settleInFlightStateInDb`: keeps for the first start after an import which sessions were at work. */
function noteCutOffSessions(db: Database, now: number): void {
  if (!sqlTableExists(db, 'settings') || !sqlTableExists(db, 'sessions') || !sqlTableColumns(db, 'sessions').has('status')) return;
  db.query(`
    INSERT OR REPLACE INTO settings (key, value_json, updated_at)
    SELECT ?1, json_group_array(id), ?2 FROM (
      SELECT id FROM sessions WHERE status IN ('running', 'waiting_approval')
      UNION SELECT value FROM json_each((SELECT value_json FROM settings WHERE key = ?1))
    )
  `).run(CUT_OFF_BY_BACKUP_SETTING, Math.floor(now));
}

/** What a chat still waits for in this home is brought there by the installation the copy is made of. */
function forgetChatQueues(db: Database): void {
  for (const table of CHAT_QUEUE_TABLES) if (sqlTableExists(db, table)) db.exec(`DELETE FROM ${table}`);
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
      // Finished, and not yet among the texts to send.
      db.exec(`
        INSERT INTO daemon_channel_texts (channel_id, sender, session_id, turn_id, text)
        SELECT asked.channel_id, asked.sender, asked.session_id, reply.turn_id, reply.content
        FROM daemon_channel_replies asked
        JOIN messages question ON question.id = asked.message_id
        JOIN messages reply ON reply.rowid = (
          SELECT rowid FROM messages
          WHERE session_id = asked.session_id AND turn_id = question.turn_id AND role = 'assistant'
          ORDER BY created_at DESC, rowid DESC LIMIT 1
        )
        WHERE reply.delivery_state = 'sent' AND trim(reply.content) <> ''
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

function recreateFts5VirtualTable(
  db: Database,
  ftsName: string,
  fallbackArgsSql: string,
  existingDdlByName: ReadonlyMap<string, string>,
): void {
  const existing = existingDdlByName.get(ftsName);
  db.exec(`DROP TABLE IF EXISTS ${quoteSqlIdent(ftsName)}`);
  if (existing && /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(existing) && /\bUSING\s+fts5\b/i.test(existing)) {
    db.exec(existing);
    return;
  }
  db.exec(`CREATE VIRTUAL TABLE ${quoteSqlIdent(ftsName)} USING fts5(${fallbackArgsSql})`);
}

function dropVec0AndRebuildFtsForPortability(db: Database): {
  readonly droppedVec0Tables: string[];
  readonly rebuiltFtsTables: string[];
} {
  const droppedVec0Tables: string[] = [];
  const masterTables = db
    .query<{ name: string; sql: string | null }, []>("SELECT name, sql FROM sqlite_master WHERE type = 'table'")
    .all();

  const virtualVec0Names = new Set<string>();
  const existingFtsDdlByName = new Map<string, string>();
  for (const row of masterTables) {
    if (!row.sql) continue;
    if (/^\s*CREATE\s+VIRTUAL\s+TABLE\b.*\bUSING\s+vec0\b/i.test(row.sql)) {
      virtualVec0Names.add(row.name);
    } else if (/^\s*CREATE\s+VIRTUAL\s+TABLE\b.*\bUSING\s+fts5\b/i.test(row.sql)) {
      existingFtsDdlByName.set(row.name, row.sql);
    }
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

  const rebuiltFtsTables: string[] = [];
  if (sqlTableExists(db, 'messages')) {
    runStatements(db, `
      DROP TRIGGER IF EXISTS trg_messages_fts_ai;
      DROP TRIGGER IF EXISTS trg_messages_fts_au;
      DROP TRIGGER IF EXISTS trg_messages_fts_au_reset;
      DROP TRIGGER IF EXISTS trg_messages_fts_ad;
    `);
    recreateFts5VirtualTable(
      db,
      'messages_fts',
      "content, session_id UNINDEXED, message_id UNINDEXED, tokenize='unicode61'",
      existingFtsDdlByName,
    );
    runStatements(db, `
      CREATE TRIGGER trg_messages_fts_ai AFTER INSERT ON messages WHEN new.delivery_state != 'streaming' BEGIN
        INSERT OR REPLACE INTO messages_fts(rowid, content, session_id, message_id) VALUES (new.rowid, new.content, new.session_id, new.id);
      END;
      CREATE TRIGGER trg_messages_fts_au AFTER UPDATE OF content, delivery_state ON messages WHEN new.delivery_state != 'streaming' BEGIN
        DELETE FROM messages_fts WHERE rowid = old.rowid;
        INSERT OR REPLACE INTO messages_fts(rowid, content, session_id, message_id) VALUES (new.rowid, new.content, new.session_id, new.id);
      END;
      CREATE TRIGGER trg_messages_fts_au_reset AFTER UPDATE OF delivery_state ON messages WHEN old.delivery_state != 'streaming' AND new.delivery_state = 'streaming' BEGIN
        DELETE FROM messages_fts WHERE rowid = old.rowid;
      END;
      CREATE TRIGGER trg_messages_fts_ad AFTER DELETE ON messages BEGIN DELETE FROM messages_fts WHERE rowid = old.rowid; END;
      INSERT INTO messages_fts(rowid, content, session_id, message_id) SELECT rowid, content, session_id, id FROM messages WHERE delivery_state != 'streaming';
    `);
    if (sqlTableExists(db, 'runtime_meta')) {
      db.exec("DELETE FROM runtime_meta WHERE key = 'messages_fts_backfilled'");
    }
    rebuiltFtsTables.push('messages_fts');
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
  ];
  for (const spec of externalFtsSpecs) {
    if (!sqlTableExists(db, spec.baseTable)) continue;
    const colList = spec.cols.join(', ');
    const newVals = spec.cols.map((c) => `new.${c}`).join(', ');
    const oldVals = spec.cols.map((c) => `old.${c}`).join(', ');
    runStatements(db, `
      DROP TRIGGER IF EXISTS ${spec.prefix}_ai;
      DROP TRIGGER IF EXISTS ${spec.prefix}_ad;
      DROP TRIGGER IF EXISTS ${spec.prefix}_au;
    `);
    recreateFts5VirtualTable(
      db,
      spec.ftsTable,
      `${colList}, content='${spec.baseTable}', content_rowid='rowid'`,
      existingFtsDdlByName,
    );
    runStatements(db, `
      CREATE TRIGGER ${spec.prefix}_ai AFTER INSERT ON ${spec.baseTable} BEGIN INSERT INTO ${spec.ftsTable}(rowid, ${colList}) VALUES (new.rowid, ${newVals}); END;
      CREATE TRIGGER ${spec.prefix}_ad AFTER DELETE ON ${spec.baseTable} BEGIN INSERT INTO ${spec.ftsTable}(${spec.ftsTable}, rowid, ${colList}) VALUES ('delete', old.rowid, ${oldVals}); END;
      CREATE TRIGGER ${spec.prefix}_au AFTER UPDATE OF ${colList} ON ${spec.baseTable} BEGIN
        INSERT INTO ${spec.ftsTable}(${spec.ftsTable}, rowid, ${colList}) VALUES ('delete', old.rowid, ${oldVals});
        INSERT INTO ${spec.ftsTable}(rowid, ${colList}) VALUES (new.rowid, ${newVals});
      END;
      INSERT INTO ${spec.ftsTable}(${spec.ftsTable}) VALUES ('rebuild');
    `);
    rebuiltFtsTables.push(spec.ftsTable);
  }

  return { droppedVec0Tables, rebuiltFtsTables };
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
export function snapshotDatabase({ source, target, isMain, isInUse, now }: Snapshot): number {
  const from = new Database(source);
  try {
    from.exec('PRAGMA busy_timeout = 5000;');
    from.exec('PRAGMA trusted_schema = OFF;');
    from.exec(`VACUUM INTO '${target.replace(/'/g, "''")}';`);
  } finally {
    from.close();
  }
  try { chmodSync(target, 0o600); } catch { /* ignore */ }
  const db = new Database(target);
  try {
    // It is only there until it is in the backup.
    runStatements(db, 'PRAGMA trusted_schema = OFF; PRAGMA journal_mode = DELETE; PRAGMA synchronous = OFF;');
    let quarantined = 0;
    if (isMain) {
      db.transaction(() => {
        quarantined = quarantineOutboxInDb(db, OUTBOX_EXPORT_QUARANTINE_ERROR);
        noteCutOffSessions(db, now);
        settleInFlightStateInDb(db, now);
        if (isInUse) forgetChatQueues(db);
      })();
    }
    verifySqliteIntegrity(db, `the copy of "${source}"`);
    return quarantined;
  } finally {
    db.close();
  }
}

/** Throws when a database that is about to come in is damaged. */
export function checkDatabaseIsWhole(path: string, name: string): void {
  const db = new Database(path);
  try {
    runStatements(db, 'PRAGMA trusted_schema = OFF; PRAGMA journal_mode = DELETE;');
    verifySqliteIntegrity(db, name);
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

/** Makes an imported `goodvibes.db` ready for this computer. */
export function prepareMainDatabase(path: string, isClone: boolean, now: number): PreparedMainDatabase {
  const db = new Database(path);
  try {
    runStatements(db, 'PRAGMA trusted_schema = OFF; PRAGMA journal_mode = DELETE;');
    verifySqliteIntegrity(db, 'goodvibes.db');
    const newRuntimeEpoch = bumpRuntimeEpochInDb(db, now);
    const outboxQuarantined = quarantineOutboxInDb(db, OUTBOX_IMPORT_QUARANTINE_ERROR);
    noteCutOffSessions(db, now);
    noteImport(db, isClone, now);
    settleInFlightStateInDb(db, now);
    if (isClone) forgetChatQueues(db);
    else holdChatQueues(db);
    const { droppedVec0Tables, rebuiltFtsTables } = dropVec0AndRebuildFtsForPortability(db);
    const nodeId = randomUUID();
    const { isRotated, cleared } = isClone ? forgetTheHost(db, nodeId) : { isRotated: false, cleared: [] };
    verifySqliteIntegrity(db, 'goodvibes.db post-import');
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
    runStatements(db, 'PRAGMA trusted_schema = OFF; PRAGMA journal_mode = DELETE;');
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
