import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync,
  rmdirSync, rmSync, type Stats,
} from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import type { CredentialScopeClass } from '@goodvibes/policy';
import {
  commitHomeReplacement,
  dropHomeReplacement,
  finishHomeReplacement,
  HOME_REPLACEMENT_NAMES,
  prepareHomeReplacement,
} from '@goodvibes/sandbox';
import {
  assertNotSymlinkIfExists,
  copyFileNoFollow,
  DEFAULT_BACKUP_SCRYPT_KEY_LEN,
  DEFAULT_BACKUP_SCRYPT_MAXMEM,
  DEFAULT_BACKUP_SCRYPT_N,
  DEFAULT_BACKUP_SCRYPT_P,
  DEFAULT_BACKUP_SCRYPT_R,
  ensurePrivateDirectory,
  GVBACKUP_FORMAT_VERSION,
  GVBACKUP_MAGIC,
  MAX_BACKUP_DECOMPRESSED_BYTES,
  MAX_BACKUP_ENTRIES,
  MAX_BACKUP_HEADER_BYTES,
  readRegularFileNoFollow,
  sealEncryptedBackupArchive,
  unsealEncryptedBackupArchive,
  validateKdfN,
  writeFileAtomicPrivateNoFollow,
  roomForEntry,
  type ParsedTarEntry,
  type TarEntryInput,
} from './backup-archive.ts';
import {
  collectPluginHomes, makePluginHomeLinks, pluginHomesIn, PluginHomesInManifestSchema, type MissingPluginHome,
} from './backup-plugin-homes.ts';
import { EncryptedSecretsStore, resolveKeyStorageMode, type EncryptedSecretsStoreAsyncOptions, type MasterKeyStorageMode } from './index.ts';
import {
  createPlatformAsyncOsKeychainBackend,
  zeroBuffer,
} from './os-keychain.ts';

export {
  DEFAULT_BACKUP_SCRYPT_KEY_LEN,
  DEFAULT_BACKUP_SCRYPT_MAXMEM,
  DEFAULT_BACKUP_SCRYPT_N,
  DEFAULT_BACKUP_SCRYPT_P,
  DEFAULT_BACKUP_SCRYPT_R,
  GVBACKUP_FORMAT_VERSION,
  GVBACKUP_MAGIC,
  MAX_BACKUP_DECOMPRESSED_BYTES,
  MAX_BACKUP_ENTRIES,
  MAX_BACKUP_HEADER_BYTES,
};
export type { MissingPluginHome };

/** The usage history. It holds what the programs used and have since deleted from their own records. */
const USAGE_DATABASE = 'usage.db';

export const DURABLE_HOME_FILES: readonly string[] = [
  'providers.json', 'mcp-tool-pins.json', 'calibration.json', 'gate-calibration.json',
  'context-window-overrides.json', 'plugin-trust.json', 'plugin-skill-bundles.json',
  'headless-intake-journal.json', 'bookmarks.json', 'cli-history.json', 'worktree-folds.json', 'keybindings.json',
];

export const DURABLE_HOME_DIRS: readonly string[] = [
  'compaction-snapshots', 'ecosystem', 'skills', 'saved-blocks', 'themes',
];

export const CLONE_MODE_HOST_BOUND_TABLES: readonly string[] = [
  'mod_paired_devices', 'mod_pairing_codes', 'mod_pairing_authority_meta', 'mod_pairing_revocations',
  'mod_companion_tokens', 'mod_native_continuations', 'mod_relay_codes', 'mod_stepup_credentials',
  'mod_stepup_reg_offers', 'mod_vapid_keys', 'mod_push_subscriptions',
  'mod_peer_links', 'mod_share_links', 'daemon_phone_commands', 'mod_ci_continuations',
  'mod_cloudflare_tunnels', 'mod_cloudflare_state',
  'mod_cluster_nodes', 'mod_cluster_meta', 'mod_cluster_authority',
  'mod_cluster_job_leases', 'mod_cluster_fencing_tokens',
  'mod_cluster_config_replica', 'mod_cluster_config_held', 'mod_cluster_secret_revisions',
];

/** Exact vault keys representing host-bound cryptographic identities or connector tokens excluded in `clone` mode. */
export const CLONE_MODE_EXCLUDED_VAULT_KEYS: ReadonlySet<string> = new Set([
  'goodvibes_relay_identity',
  'goodvibes_cluster_group_material',
  'goodvibes_cloudflare_tunnel_token',
  'goodvibes_cloudflare_operational_token',
  'goodvibes_cloudflare_access_service_token',
  'goodvibes_cloudflare_worker_token',
  'goodvibes_cloudflare_operator_token',
  'goodvibes_daemon_token',
  'goodvibes_control_token',
  'push.vapid.keypair',
]);

/** Vault key prefixes representing host-bound push/cluster/peer/relay/cloudflare material excluded in `clone` mode. */
export const CLONE_MODE_EXCLUDED_VAULT_PREFIXES: readonly string[] = [
  'goodvibes_cloudflare_',
  'goodvibes_relay_',
  'goodvibes_cluster_',
  'push.apns.',
  'push.fcm.',
  'cluster.worker.',
  'peer.',
  'peers.',
  'peer_link.',
  'remote.relay.',
];

export function isCloneModeExcludedVaultKey(key: string): boolean {
  const lower = key.trim().toLowerCase();
  if (!lower) return false;
  if (CLONE_MODE_EXCLUDED_VAULT_KEYS.has(lower)) return true;
  return CLONE_MODE_EXCLUDED_VAULT_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/** What an import replaces as a whole: the old one goes even when the backup has none. Other files stay unless the backup has them. */
const REPLACED_HOME_FILES: readonly string[] = [
  'goodvibes.db', 'decisions.db', 'secrets.enc', 'secrets.key', 'secrets.key.meta', 'secrets.key.dpapi',
];

/** Only there are they GoodVibes' own. A plugin or a skill can have folders of these names that it needs. */
const FOLDERS_AT_THE_TOP: ReadonlySet<string> = new Set(['locks', 'cache', 'worktrees', 'backups']);

const FORBIDDEN_TOP_LEVEL_NAMES: ReadonlySet<string> = new Set([
  'secrets.enc', 'secrets.key', 'secrets.key.meta', 'secrets.key.dpapi',
  'secrets.lock.sqlite', 'secrets.init.lock.sqlite', 'daemon.json', 'lifecycle.json',
  ...FOLDERS_AT_THE_TOP, ...HOME_REPLACEMENT_NAMES,
]);

const OUTBOX_EXPORT_QUARANTINE_ERROR = 'Quarantined during backup export (outcome unknown)';
const OUTBOX_IMPORT_QUARANTINE_ERROR = 'Quarantined during backup import (outcome unknown)';
const VEC0_TABLE_NAME_RE = /_vec0(?:_.*)?$/i;

const PortableVaultSchema = z.object({
  version: z.literal(1),
  entries: z.array(
    z.object({
      key: z.string().min(1),
      value: z.string(),
      scope: z.enum(['daemon-needed', 'surface-local']),
      updatedAt: z.number().nonnegative(),
    }),
  ),
});

interface PortableVaultEntry {
  readonly key: string;
  readonly value: string;
  readonly scope: CredentialScopeClass;
  readonly updatedAt: number;
}

export interface BackupDbSnapshots {
  readonly goodvibesDb?: string | undefined;
  readonly decisionsDb?: string | undefined;
}

export interface ExportEncryptedHomeBackupOptions {
  readonly dataDir: string;
  readonly outFile: string;
  readonly passphrase: string;
  readonly dbSnapshots?: BackupDbSnapshots | undefined;
  readonly includeCodeIndexes?: boolean | undefined;
  readonly allowWithoutLock?: boolean | undefined;
  readonly secretsStoreOptions?: EncryptedSecretsStoreAsyncOptions | undefined;
  /** Override scrypt N parameter (for fast unit tests only; production default is 32768). */
  readonly kdfN?: number | undefined;
}

export interface ExportEncryptedHomeBackupResult {
  readonly outFile: string;
  readonly bytesWritten: number;
  readonly entryCount: number;
  readonly secretsExported: number;
  readonly includedDatabases: readonly string[];
  readonly includedFiles: readonly string[];
  /** The plugins and hook packs whose home folder the backup doesn't hold. */
  readonly missingPluginHomes: readonly MissingPluginHome[];
  readonly outboxQuarantined: number;
  readonly createdAt: number;
}

export type BackupImportMode = 'migrate' | 'clone';

export interface ImportEncryptedHomeBackupOptions {
  readonly inFile: string;
  readonly targetDir: string;
  readonly passphrase: string;
  readonly mode: BackupImportMode;
  readonly force?: boolean | undefined;
  readonly keyStorage?: MasterKeyStorageMode | undefined;
  readonly secretsStoreOptions?: Omit<EncryptedSecretsStoreAsyncOptions, 'keyStorage'> | undefined;
  /** Throws when this GoodVibes could not work with the backup's `goodvibes.db`. Called before anything is replaced. */
  readonly checkDatabase?: ((dbPath: string) => void | Promise<void>) | undefined;
}

export interface ImportEncryptedHomeBackupResult {
  readonly targetDir: string;
  readonly mode: BackupImportMode;
  readonly secretsImported: number;
  readonly strippedHostBoundVaultKeys: readonly string[];
  readonly restoredDatabases: readonly string[];
  readonly restoredFiles: readonly string[];
  readonly newRuntimeEpoch: number;
  readonly outboxQuarantined: number;
  readonly droppedVec0Tables: readonly string[];
  readonly rebuiltFtsTables: readonly string[];
  readonly rotatedClusterNodeId?: string | undefined;
  readonly clearedHostBoundTables: readonly string[];
  /** The plugins and hook packs whose home folder was not in the backup. */
  readonly missingPluginHomes: readonly MissingPluginHome[];
}

function isForbiddenHomePath(relPosixPath: string): boolean {
  const firstSeg = relPosixPath.split('/')[0] ?? '';
  const lowerFirst = firstSeg.toLowerCase();
  if (FORBIDDEN_TOP_LEVEL_NAMES.has(lowerFirst)) return true;
  if (lowerFirst.startsWith('secrets.key')) return true;
  if (lowerFirst.startsWith('owner.')) return true;
  if (/\.gvbackup$/i.test(relPosixPath)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// SQLite Snapshot, Quarantine & Cross-OS Portability Helpers
// ---------------------------------------------------------------------------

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

function quarantineOutboxInDb(db: Database, quarantineReason: string): number {
  if (!sqlTableExists(db, 'outbox')) return 0;
  const cols = sqlTableColumns(db, 'outbox');
  if (!cols.has('status')) return 0;

  db.query("DELETE FROM outbox WHERE status IN ('done', 'abandoned')").run();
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
    db.exec(`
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
    db.exec(`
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
    db.exec(`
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
    db.exec(`
      CREATE TRIGGER ${spec.prefix}_ai AFTER INSERT ON ${spec.baseTable} BEGIN INSERT INTO ${spec.ftsTable}(rowid, ${colList}) VALUES (new.rowid, ${newVals}); END;
      CREATE TRIGGER ${spec.prefix}_ad AFTER DELETE ON ${spec.baseTable} BEGIN INSERT INTO ${spec.ftsTable}(${spec.ftsTable}, rowid, ${colList}) VALUES ('delete', old.rowid, ${oldVals}); END;
      CREATE TRIGGER ${spec.prefix}_au AFTER UPDATE ON ${spec.baseTable} BEGIN
        INSERT INTO ${spec.ftsTable}(${spec.ftsTable}, rowid, ${colList}) VALUES ('delete', old.rowid, ${oldVals});
        INSERT INTO ${spec.ftsTable}(rowid, ${colList}) VALUES (new.rowid, ${newVals});
      END;
      INSERT INTO ${spec.ftsTable}(${spec.ftsTable}) VALUES ('rebuild');
    `);
    rebuiltFtsTables.push(spec.ftsTable);
  }

  return { droppedVec0Tables, rebuiltFtsTables };
}

function snapshotSqliteViaVacuumInto(srcPath: string, stagedDstPath: string): void {
  const st = assertNotSymlinkIfExists(srcPath);
  if (!st || !st.isFile()) {
    throw new Error(`Expected regular SQLite database file at "${srcPath}"`);
  }
  const srcDb = new Database(srcPath);
  try {
    srcDb.exec('PRAGMA busy_timeout = 5000;');
    srcDb.exec('PRAGMA trusted_schema = OFF;');
    const escapedDst = stagedDstPath.replace(/'/g, "''");
    srcDb.exec(`VACUUM INTO '${escapedDst}';`);
  } finally {
    srcDb.close();
  }
  try { chmodSync(stagedDstPath, 0o600); } catch { /* ignore */ }
}

function acquireOfflineWriterGuard(dataDir: string): () => void {
  const lockPath = join(dataDir, 'owner.writer.sqlite');
  assertNotSymlinkIfExists(lockPath);
  const db = new Database(lockPath);
  try {
    db.exec('PRAGMA busy_timeout = 0;');
    db.exec('PRAGMA journal_mode = MEMORY;');
    db.exec('BEGIN IMMEDIATE;');
  } catch (err) {
    try { db.close(); } catch { /* ignore */ }
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Refusing offline backup export: "${dataDir}" is locked by an active writer (${msg}). Pass pre-captured dbSnapshots with allowWithoutLock: true for online backup.`,
    );
  }
  return () => {
    try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
    try { db.close(); } catch { /* ignore */ }
  };
}

function collectDirectoryFiles(
  rootDir: string,
  relDirPosix: string,
  entries: TarEntryInput[],
  includedFiles: string[],
  mtimeSec: number,
  bytesBudget: { total: number },
): void {
  const fullDir = join(rootDir, ...relDirPosix.split('/'));
  const st = assertNotSymlinkIfExists(fullDir);
  if (!st || !st.isDirectory()) return;

  const walk = (absDir: string, relPosix: string): void => {
    for (const name of readdirSync(absDir).sort()) {
      const childAbs = join(absDir, name);
      const childRel = `${relPosix}/${name}`;
      if (isForbiddenHomePath(childRel) || (isForbiddenHomePath(name) && !FOLDERS_AT_THE_TOP.has(name.toLowerCase()))) continue;

      let childSt: Stats;
      try { childSt = lstatSync(childAbs); } catch { continue; }
      if (childSt.isSymbolicLink()) continue;
      if (childSt.isDirectory()) {
        walk(childAbs, childRel);
      } else if (childSt.isFile()) {
        if (entries.length >= MAX_BACKUP_ENTRIES) {
          throw new Error(`Home directory exceeds maximum backup entry count (${MAX_BACKUP_ENTRIES})`);
        }
        const remaining = MAX_BACKUP_DECOMPRESSED_BYTES - bytesBudget.total;
        const data = readRegularFileNoFollow(childAbs, Math.max(0, remaining));
        bytesBudget.total += data.byteLength;
        entries.push({ path: `home/${childRel}`, data, mode: (childSt.mode & 0o100) !== 0 ? 0o700 : 0o600, mtimeSec });
        includedFiles.push(childRel);
      }
    }
  };

  walk(fullDir, relDirPosix);
}

/**
 * Export a portable, AEAD-encrypted full-home backup (`.gvbackup`) from a GoodVibes v4 home directory.
 */
export async function exportEncryptedHomeBackup(
  opts: ExportEncryptedHomeBackupOptions,
): Promise<ExportEncryptedHomeBackupResult> {
  if (typeof opts.passphrase !== 'string' || opts.passphrase.length === 0) {
    throw new Error('Backup passphrase must be a non-empty string');
  }
  const kdfN = validateKdfN(opts.kdfN ?? DEFAULT_BACKUP_SCRYPT_N);
  const resolvedDataDir = resolve(opts.dataDir);
  const dataDirSt = assertNotSymlinkIfExists(resolvedDataDir);
  if (!dataDirSt || !dataDirSt.isDirectory()) {
    throw new Error(`Backup source home directory does not exist or is not a directory: "${resolvedDataDir}"`);
  }
  const canonicalDataDir = realpathSync(resolvedDataDir);
  const resolvedOutFile = resolve(opts.outFile);
  assertNotSymlinkIfExists(resolvedOutFile);

  let releaseLock: (() => void) | null = null;
  if (opts.allowWithoutLock !== true) {
    releaseLock = acquireOfflineWriterGuard(canonicalDataDir);
  }

  const createdAt = Date.now();
  const mtimeSec = Math.floor(createdAt / 1000);
  const stagingDir = mkdtempSync(join(tmpdir(), 'gvbackup-export-'));
  try { chmodSync(stagingDir, 0o700); } catch { /* ignore */ }

  let portableVaultBuf: Buffer | null = null;

  try {
    if (releaseLock) finishHomeReplacement(canonicalDataDir);
    const entries: TarEntryInput[] = [];
    const includedDatabases: string[] = [];
    const includedFiles: string[] = [];
    const bytesBudget = { total: 0 };
    let outboxQuarantined = 0;

    // 1. Export portable secrets vault (in-memory decrypt, NEVER copying secrets.key*)
    const vaultEntries: PortableVaultEntry[] = [];
    if (existsSync(join(canonicalDataDir, 'secrets.enc'))) {
      const store = await EncryptedSecretsStore.open(canonicalDataDir, { ...opts.secretsStoreOptions, leaveKeyInPlace: true });
      try {
        for (const meta of store.list()) {
          const val = store.get(meta.key);
          if (val !== undefined) {
            vaultEntries.push({ key: meta.key, value: val, scope: meta.scope, updatedAt: meta.updatedAt });
          }
        }
      } finally {
        store.dispose();
      }
    }

    portableVaultBuf = Buffer.from(JSON.stringify({ version: 1, entries: vaultEntries }), 'utf8');
    bytesBudget.total += portableVaultBuf.byteLength;
    entries.push({ path: 'vault/secrets.portable.json', data: portableVaultBuf, mode: 0o600, mtimeSec });

    // 2. Capture consistent SQLite DB snapshots
    const dbSpecs: ReadonlyArray<readonly [string, string | undefined]> = [
      ['goodvibes.db', opts.dbSnapshots?.goodvibesDb],
      ['decisions.db', opts.dbSnapshots?.decisionsDb],
      [USAGE_DATABASE, undefined],
    ];
    for (const [dbName, preCaptured] of dbSpecs) {
      const livePath = join(canonicalDataDir, dbName);
      const stagedPath = join(stagingDir, dbName);
      if (preCaptured !== undefined) {
        copyFileNoFollow(resolve(preCaptured), stagedPath);
      } else if (existsSync(livePath)) {
        snapshotSqliteViaVacuumInto(livePath, stagedPath);
      } else {
        continue;
      }

      const snapDb = new Database(stagedPath);
      try {
        snapDb.exec('PRAGMA trusted_schema = OFF;');
        snapDb.exec('PRAGMA journal_mode = DELETE;');
        if (dbName === 'goodvibes.db') {
          outboxQuarantined = quarantineOutboxInDb(snapDb, OUTBOX_EXPORT_QUARANTINE_ERROR);
          settleInFlightStateInDb(snapDb, createdAt);
        }
        verifySqliteIntegrity(snapDb, `${dbName} export snapshot`);
      } finally {
        snapDb.close();
      }

      const dbBytes = readRegularFileNoFollow(stagedPath, Math.max(0, MAX_BACKUP_DECOMPRESSED_BYTES - bytesBudget.total));
      bytesBudget.total += dbBytes.byteLength;
      entries.push({ path: `home/${dbName}`, data: dbBytes, mode: 0o600, mtimeSec });
      includedDatabases.push(dbName);
    }

    // 3. Collect durable home files & directories
    for (const relFile of DURABLE_HOME_FILES) {
      const fullPath = join(canonicalDataDir, relFile);
      const st = assertNotSymlinkIfExists(fullPath);
      if (!st || !st.isFile()) continue;
      const data = readRegularFileNoFollow(fullPath, Math.max(0, MAX_BACKUP_DECOMPRESSED_BYTES - bytesBudget.total));
      bytesBudget.total += data.byteLength;
      entries.push({ path: `home/${relFile}`, data, mode: 0o600, mtimeSec });
      includedFiles.push(relFile);
    }

    const dirsToInclude = opts.includeCodeIndexes === true
      ? [...DURABLE_HOME_DIRS, 'code-indexes']
      : DURABLE_HOME_DIRS;
    for (const relDir of dirsToInclude) {
      collectDirectoryFiles(canonicalDataDir, relDir, entries, includedFiles, mtimeSec, bytesBudget);
    }

    // Incompressible files make the archive a little larger than they are themselves: 1 MiB is more than enough for that.
    const pluginHomes = await collectPluginHomes(canonicalDataDir, {
      entries: MAX_BACKUP_ENTRIES - entries.length - 1,
      bytes: MAX_BACKUP_DECOMPRESSED_BYTES - 1024 * 1024 - entries.reduce((sum, { path, data }) => sum + roomForEntry(path, data.byteLength), 0),
    }, mtimeSec);
    entries.push(...pluginHomes.entries);
    includedFiles.push(...pluginHomes.entries.map(({ path }) => path.slice('home/'.length)));

    // 4. Add archive manifest & seal AEAD archive
    const manifestBuf = Buffer.from(
      JSON.stringify({
        version: GVBACKUP_FORMAT_VERSION,
        createdAt,
        secretsExported: vaultEntries.length,
        includedDatabases,
        includedFiles,
        includeCodeIndexes: opts.includeCodeIndexes === true,
        pluginHomeLinks: pluginHomes.links,
        missingPluginHomes: pluginHomes.missing,
      }),
      'utf8',
    );
    entries.unshift({ path: 'manifest.json', data: manifestBuf, mode: 0o600, mtimeSec });

    const archiveBytes = await sealEncryptedBackupArchive(entries, opts.passphrase, kdfN, createdAt);
    writeFileAtomicPrivateNoFollow(resolvedOutFile, archiveBytes, 0o600);

    return {
      outFile: resolvedOutFile,
      bytesWritten: archiveBytes.byteLength,
      entryCount: entries.length,
      secretsExported: vaultEntries.length,
      includedDatabases,
      includedFiles,
      missingPluginHomes: pluginHomes.missing,
      outboxQuarantined,
      createdAt,
    };
  } finally {
    zeroBuffer(portableVaultBuf);
    try { rmSync(stagingDir, { recursive: true, force: true }); } catch { /* ignore */ }
    if (releaseLock) releaseLock();
  }
}

function pluginHomesInManifest(entries: readonly ParsedTarEntry[]): z.infer<typeof PluginHomesInManifestSchema> {
  const manifest = entries.find(({ path }) => path === 'manifest.json');
  if (!manifest) return PluginHomesInManifestSchema.parse({});
  try {
    return PluginHomesInManifestSchema.parse(JSON.parse(manifest.data.toString('utf8')));
  } catch (err) {
    throw new Error(`Invalid manifest inside backup archive: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Opens a backup file and says which home folders of plugins it was made without. */
export function readMissingPluginHomes(inFile: string, passphrase: string): readonly MissingPluginHome[] {
  const raw = readRegularFileNoFollow(resolve(inFile), MAX_BACKUP_DECOMPRESSED_BYTES + MAX_BACKUP_HEADER_BYTES + 1024);
  return pluginHomesInManifest(unsealEncryptedBackupArchive(raw, passphrase)).missingPluginHomes;
}

/**
 * Import a portable AEAD-encrypted GoodVibes v4 backup (`.gvbackup`) into `targetDir`.
 */
export async function importEncryptedHomeBackup(
  opts: ImportEncryptedHomeBackupOptions,
): Promise<ImportEncryptedHomeBackupResult> {
  if (typeof opts.passphrase !== 'string' || opts.passphrase.length === 0) {
    throw new Error('Backup passphrase must be a non-empty string');
  }
  if (opts.mode !== 'migrate' && opts.mode !== 'clone') {
    throw new Error(`Invalid backup import mode "${String(opts.mode)}" (expected "migrate" or "clone")`);
  }

  const resolvedInFile = resolve(opts.inFile);
  const resolvedTargetDir = resolve(opts.targetDir);

  const targetSt = assertNotSymlinkIfExists(resolvedTargetDir);
  if (targetSt) {
    if (!targetSt.isDirectory()) {
      throw new Error(`Backup import target "${resolvedTargetDir}" exists and is not a directory`);
    }
    finishHomeReplacement(resolvedTargetDir);
    if (readdirSync(resolvedTargetDir).length > 0 && opts.force !== true) {
      throw new Error(
        `Refusing to import backup into non-empty target directory "${resolvedTargetDir}" without force: true`,
      );
    }
  }

  const sOpts = opts.secretsStoreOptions;
  const keychain = sOpts?.asyncKeychain ?? sOpts?.keychain ?? createPlatformAsyncOsKeychainBackend({
    dataDir: resolvedTargetDir,
    runner: sOpts?.asyncKeychainRunner ?? sOpts?.keychainRunner,
    ...(sOpts?.platform !== undefined ? { platform: sOpts.platform } : {}),
    ...(sOpts?.env !== undefined ? { env: sOpts.env } : {}),
  });
  if (
    opts.force === true
    && !(sOpts?.asyncKeychain || sOpts?.keychain || sOpts?.asyncKeychainRunner || sOpts?.keychainRunner)
    && opts.keyStorage !== 'file'
    && existsSync(join(resolvedTargetDir, 'secrets.key.meta'))
  ) {
    throw new Error(
      `Cannot force-overwrite keychain-backed vault in "${resolvedTargetDir}" without an OS keychain backend or runner (provide secretsStoreOptions.keychainRunner/asyncKeychainRunner, or set keyStorage: "file" explicitly).`,
    );
  }
  const isKeychainEnforced = resolveKeyStorageMode({ keyStorage: opts.keyStorage, env: sOpts?.env }) === 'keychain';
  if (isKeychainEnforced && !(await keychain?.isAvailable())) {
    throw new Error('OS keychain is unavailable while keyStorage="keychain" is enforced. Nothing has been changed.');
  }

  const raw = readRegularFileNoFollow(resolvedInFile, MAX_BACKUP_DECOMPRESSED_BYTES + MAX_BACKUP_HEADER_BYTES + 1024);
  let isPreparing = false;
  const buffersToZero: Buffer[] = [];

  try {
    // 1. Authenticate AEAD tag BEFORE gunzip & tar extraction
    const parsedEntries = unsealEncryptedBackupArchive(raw, opts.passphrase);

    let portableVaultEntries: PortableVaultEntry[] = [];
    const homeEntries: Array<{ readonly relPosix: string; readonly entry: ParsedTarEntry }> = [];
    const { pluginHomeLinks, missingPluginHomes } = pluginHomesInManifest(parsedEntries);

    for (const entry of parsedEntries) {
      if (entry.path === 'manifest.json') continue;
      if (entry.path === 'vault/secrets.portable.json') {
        buffersToZero.push(entry.data);
        let parsedVault: unknown;
        try {
          parsedVault = JSON.parse(entry.data.toString('utf8'));
        } catch {
          throw new Error('Invalid portable vault JSON inside backup archive');
        }
        const vaultCheck = PortableVaultSchema.safeParse(parsedVault);
        if (!vaultCheck.success) {
          throw new Error(`Invalid portable vault payload: ${vaultCheck.error.message}`);
        }
        portableVaultEntries = vaultCheck.data.entries;
        continue;
      }
      if (entry.path.startsWith('home/')) {
        const relPosix = entry.path.slice('home/'.length);
        if (relPosix.length === 0 || isForbiddenHomePath(relPosix)) {
          throw new Error(`Refused forbidden home file in backup archive: "${entry.path}"`);
        }
        homeEntries.push({ relPosix, entry });
        continue;
      }
      throw new Error(`Refused unexpected top-level entry in backup archive: "${entry.path}"`);
    }

    // 2. Write the new files into a private folder inside targetDir. Until step 5 nothing of the old data is touched.
    ensurePrivateDirectory(resolvedTargetDir);
    isPreparing = true;
    const stagedHomeDir = prepareHomeReplacement(resolvedTargetDir);

    const restoredDatabases: string[] = [];
    const restoredFiles: string[] = [];

    const filesToWrite: { readonly path: string; readonly entry: ParsedTarEntry }[] = [];
    for (const { relPosix, entry } of homeEntries) {
      const destPath = join(stagedHomeDir, ...relPosix.split('/'));
      const destDir = dirname(destPath);
      if (!existsSync(destDir)) {
        mkdirSync(destDir, { recursive: true, mode: 0o700 });
      }
      if (entry.type === 'directory') {
        ensurePrivateDirectory(destPath);
        continue;
      }
      filesToWrite.push({ path: destPath, entry });
      if (relPosix === 'goodvibes.db' || relPosix === 'decisions.db' || relPosix === USAGE_DATABASE) {
        restoredDatabases.push(relPosix);
      } else {
        restoredFiles.push(relPosix);
      }
    }
    // Many at once: a disk takes about as long to bring one file to safety as it takes for all that wait for it.
    for (let i = 0; i < filesToWrite.length; i += 64) {
      await Promise.all(filesToWrite.slice(i, i + 64).map(async ({ path, entry }) => {
        await writeFile(path, entry.data, { mode: entry.mode, flag: 'wx', flush: true });
      }));
    }
    makePluginHomeLinks(stagedHomeDir, pluginHomeLinks);

    // 3. Verify & sanitize SQLite DBs in staging before touching targetDir
    const now = Date.now();
    let newRuntimeEpoch = 0;
    let outboxQuarantined = 0;
    let droppedVec0Tables: string[] = [];
    let rebuiltFtsTables: string[] = [];
    let rotatedClusterNodeId: string | undefined;
    const clearedHostBoundTables: string[] = [];

    for (const name of ['decisions.db', USAGE_DATABASE]) {
      const stagedDb = join(stagedHomeDir, name);
      if (!existsSync(stagedDb)) continue;
      const db = new Database(stagedDb);
      try {
        db.exec('PRAGMA trusted_schema = OFF;');
        db.exec('PRAGMA journal_mode = DELETE;');
        verifySqliteIntegrity(db, name);
      } finally {
        db.close();
      }
    }

    const stagedGoodvibesDb = join(stagedHomeDir, 'goodvibes.db');
    if (existsSync(stagedGoodvibesDb)) {
      await opts.checkDatabase?.(stagedGoodvibesDb);
      const gdb = new Database(stagedGoodvibesDb);
      try {
        gdb.exec('PRAGMA trusted_schema = OFF;');
        gdb.exec('PRAGMA journal_mode = DELETE;');
        verifySqliteIntegrity(gdb, 'goodvibes.db');

        newRuntimeEpoch = bumpRuntimeEpochInDb(gdb, now);
        outboxQuarantined = quarantineOutboxInDb(gdb, OUTBOX_IMPORT_QUARANTINE_ERROR);
        settleInFlightStateInDb(gdb, now);

        const portableRes = dropVec0AndRebuildFtsForPortability(gdb);
        droppedVec0Tables = portableRes.droppedVec0Tables;
        rebuiltFtsTables = portableRes.rebuiltFtsTables;

        if (opts.mode === 'clone') {
          if (sqlTableExists(gdb, 'mod_cluster_identity') && sqlTableColumns(gdb, 'mod_cluster_identity').has('node_id')) {
            const freshNodeId = randomUUID();
            gdb.query('UPDATE mod_cluster_identity SET node_id = ?').run(freshNodeId);
            rotatedClusterNodeId = freshNodeId;
          }
          for (const tbl of CLONE_MODE_HOST_BOUND_TABLES) {
            if (sqlTableExists(gdb, tbl)) {
              gdb.exec(`DELETE FROM ${quoteSqlIdent(tbl)}`);
              clearedHostBoundTables.push(tbl);
            }
          }
        }

        verifySqliteIntegrity(gdb, 'goodvibes.db post-import');
      } finally {
        gdb.close();
      }
    }

    // 4. Filter host-bound cryptographic identities in clone mode, then mint a fresh local
    //    32-byte master key & re-encrypt all imported secrets beside the other new files.
    const strippedHostBoundVaultKeys: string[] = [];
    const entriesToImport: PortableVaultEntry[] = [];
    for (const entry of portableVaultEntries) {
      if (opts.mode === 'clone' && isCloneModeExcludedVaultKey(entry.key)) {
        strippedHostBoundVaultKeys.push(entry.key);
        continue;
      }
      entriesToImport.push(entry);
    }

    if (entriesToImport.length > 0) {
      // The key goes into `secrets.key`, where every service can read it. One that has an OS keychain moves it there itself.
      const newVault = new EncryptedSecretsStore(stagedHomeDir, { keyStorage: 'file' });
      try {
        for (const entry of entriesToImport) {
          newVault.set(entry.key, entry.value, entry.scope);
        }
      } finally {
        newVault.dispose();
      }
      rmSync(join(stagedHomeDir, 'secrets.lock.sqlite'), { force: true });
    }

    // 5. Everything is there and has been checked: replace the old data in one step
    const superseded = REPLACED_HOME_FILES.filter((name) => !existsSync(join(stagedHomeDir, name)));
    commitHomeReplacement(resolvedTargetDir, superseded.flatMap(
      (name) => (name.endsWith('.db') ? [name, `${name}-wal`, `${name}-shm`, `${name}-journal`] : [name]),
    ), pluginHomesIn(stagedHomeDir));

    if (opts.force === true) {
      // The key of the vault that was replaced is of no more use in the OS keychain.
      try {
        if (await keychain?.isAvailable()) await keychain?.deleteMasterKey();
      } catch {
        // Best-effort: the vault does not refer to it any more
      }
    }
    if (isKeychainEnforced && entriesToImport.length > 0) {
      (await EncryptedSecretsStore.open(resolvedTargetDir, { ...sOpts, keyStorage: 'keychain' })).dispose();
    }

    return {
      targetDir: resolvedTargetDir,
      mode: opts.mode,
      secretsImported: entriesToImport.length,
      strippedHostBoundVaultKeys,
      restoredDatabases,
      restoredFiles,
      newRuntimeEpoch,
      outboxQuarantined,
      droppedVec0Tables,
      rebuiltFtsTables,
      ...(rotatedClusterNodeId !== undefined ? { rotatedClusterNodeId } : {}),
      clearedHostBoundTables,
      missingPluginHomes,
    };
  } finally {
    for (const buf of buffersToZero) {
      zeroBuffer(buf);
    }
    if (isPreparing) {
      try {
        dropHomeReplacement(resolvedTargetDir);
        if (!targetSt && readdirSync(resolvedTargetDir).length === 0) rmdirSync(resolvedTargetDir);
      } catch { /* the next one to claim the folder drops it */ }
    }
  }
}
