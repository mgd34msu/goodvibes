import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { canBeStoredLater, resolvePathThroughSymlinks, runStatements } from '@goodvibes/sandbox';
import { COPIED_CHAT_DDL } from './chat-replica.ts';
import { areMigrationsLost, countMadeChanges, noteMigrationsLost } from './lost-migrations.ts';
import { rejoinLostBranches } from './orphaned-branches.ts';
import { noteTextsToMend } from './split-surrogate-repair.ts';

const SAFE_SQLITE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface SchemaMigrationSpec {
  readonly version: number;
  readonly name: string;
  readonly up: (db: Database) => void;
  readonly checksumSource: string;
  /**
   * When true, `runSchemaMigrations` disables `PRAGMA foreign_keys` BEFORE `BEGIN IMMEDIATE`,
   * verifies `PRAGMA foreign_key_check` before `COMMIT`, and restores the previous `foreign_keys`
   * setting in `finally`. Required by SQLite for table-rebuild migrations because
   * `PRAGMA foreign_keys` is a no-op inside an active transaction.
   */
  readonly disableForeignKeys?: boolean | undefined;
}

export interface RunSchemaMigrationsOptions {
  /**
   * When true, permits adopting a different recorded checksum for the baseline (lowest) migration
   * version when upgrading legacy databases whose baseline DDL definition evolved compatibly.
   */
  readonly allowBaselineChecksumAdoption?: boolean | undefined;
  /** Optional clock supplier for deterministic tests (defaults to `Date.now`). */
  readonly now?: (() => number) | undefined;
}

export interface AppliedSchemaMigration {
  readonly namespace: string;
  readonly version: number;
  readonly name: string;
  readonly checksum: string;
  readonly appliedAt: number;
}

export interface SchemaMigrationResult {
  readonly namespace: string;
  readonly previousVersion: number;
  readonly currentVersion: number;
  readonly appliedVersions: readonly number[];
  readonly adoptedBaseline: boolean;
}

export interface RebuildTableSafelyOptions {
  readonly tableName: string;
  readonly tempTableName: string;
  readonly createTempSql: string;
  readonly copySql: string;
  readonly dropTriggersSql?: readonly string[] | string | undefined;
  readonly recreateTriggersSql?: readonly string[] | string | undefined;
  readonly recreateIndexesSql?: readonly string[] | string | undefined;
}

export class SchemaVersionAheadError extends Error {
  readonly namespace: string;
  readonly dbVersion: number;
  readonly latestVersion: number;

  constructor(namespace: string, dbVersion: number, latestVersion: number) {
    super(
      `The data was used by a later version of GoodVibes than this one, which can't read it (${namespace} ${dbVersion}, known up to ${latestVersion})`,
    );
    this.name = 'SchemaVersionAheadError';
    this.namespace = namespace;
    this.dbVersion = dbVersion;
    this.latestVersion = latestVersion;
  }
}

export class SchemaMigrationChecksumError extends Error {
  readonly namespace: string;
  readonly version: number;
  readonly migrationName: string;
  readonly expectedChecksum: string;
  readonly actualChecksum: string;

  constructor(
    namespace: string,
    version: number,
    migrationName: string,
    expectedChecksum: string,
    actualChecksum: string,
  ) {
    super(
      `Schema migration checksum mismatch for "${namespace}" v${version} (${migrationName}): expected ${expectedChecksum}, found ${actualChecksum}`,
    );
    this.name = 'SchemaMigrationChecksumError';
    this.namespace = namespace;
    this.version = version;
    this.migrationName = migrationName;
    this.expectedChecksum = expectedChecksum;
    this.actualChecksum = actualChecksum;
  }
}

export class SchemaMigrationIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SchemaMigrationIntegrityError';
  }
}

export function computeMigrationChecksum(checksumSource: string): string {
  return createHash('sha256').update(checksumSource, 'utf8').digest('hex');
}

/** Of a change that has been made, when the repair of a damaged database found only that. The next start fills it in. */
const LOST_CHECKSUM = '';

/**
 * Which changes were made to the database also stands in an index. One whose row is lost must not be made again over what it
 * has changed already. Says how many it has found there.
 */
export function keepMigrationsKnown(damaged: Database, repaired: Database, now: number): number {
  const keep = repaired.query<unknown, [string, number, string, number]>(
    "INSERT OR IGNORE INTO schema_migrations (namespace, version, name, checksum, applied_at) VALUES (?, ?, '', ?, ?)",
  );
  let found = 0;
  try {
    const made = damaged.query<{ readonly namespace: string; readonly version: number }, []>(
      'SELECT namespace, version FROM schema_migrations INDEXED BY sqlite_autoindex_schema_migrations_1',
    );
    for (const { namespace, version } of made.iterate()) found += keep.run(namespace, version, LOST_CHECKSUM, now).changes;
  } catch (err) {
    if (canBeStoredLater(err)) throw err;
    // The index is damaged too, from there on. What was made after that is found out at the next start.
    noteMigrationsLost(repaired);
  }
  return found;
}

export function ensureSchemaMigrationsTable(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      namespace TEXT NOT NULL,
      version INTEGER NOT NULL,
      name TEXT NOT NULL,
      checksum TEXT NOT NULL,
      applied_at INTEGER NOT NULL,
      PRIMARY KEY (namespace, version)
    );
  `);
}

export function getSchemaVersion(db: Database, namespace: string): number {
  const exists = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
  ).get();
  if (!exists) return 0;
  const row = db.query<{ version: number | null }, [string]>(
    'SELECT MAX(version) AS version FROM schema_migrations WHERE namespace = ?',
  ).get(namespace);
  return row?.version ?? 0;
}

export function listAppliedMigrations(db: Database, namespace?: string): AppliedSchemaMigration[] {
  const exists = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
  ).get();
  if (!exists) return [];
  type RawRow = {
    namespace: string;
    version: number;
    name: string;
    checksum: string;
    applied_at: number;
  };
  const rows = namespace !== undefined
    ? db.query<RawRow, [string]>(
        'SELECT namespace, version, name, checksum, applied_at FROM schema_migrations WHERE namespace = ? ORDER BY version ASC',
      ).all(namespace)
    : db.query<RawRow, []>(
        'SELECT namespace, version, name, checksum, applied_at FROM schema_migrations ORDER BY namespace ASC, version ASC',
      ).all();
  return rows.map((r) => ({
    namespace: r.namespace,
    version: r.version,
    name: r.name,
    checksum: r.checksum,
    appliedAt: r.applied_at,
  }));
}

function validateNamespace(namespace: string): string {
  const trimmed = namespace.trim();
  if (!trimmed) {
    throw new SchemaMigrationIntegrityError('Migration namespace must be a non-empty string');
  }
  return trimmed;
}

function validateMigrationSpecs(migrations: readonly SchemaMigrationSpec[]): readonly SchemaMigrationSpec[] {
  const seenVersions = new Set<number>();
  let prevVersion = 0;
  for (const spec of migrations) {
    if (!Number.isSafeInteger(spec.version) || spec.version <= 0) {
      throw new SchemaMigrationIntegrityError(
        `Invalid migration version ${String(spec.version)} for "${spec.name}": must be a positive integer`,
      );
    }
    if (!spec.name.trim()) {
      throw new SchemaMigrationIntegrityError(`Migration v${spec.version} must have a non-empty name`);
    }
    if (seenVersions.has(spec.version)) {
      throw new SchemaMigrationIntegrityError(`Duplicate migration version ${spec.version}`);
    }
    if (spec.version <= prevVersion) {
      throw new SchemaMigrationIntegrityError(
        `Migrations must be ordered by strictly ascending version (found v${spec.version} after v${prevVersion})`,
      );
    }
    seenVersions.add(spec.version);
    prevVersion = spec.version;
  }
  return migrations;
}

function execSqlStatements(db: Database, sqlOrList: readonly string[] | string = []): void {
  for (const sql of typeof sqlOrList === 'string' ? [sqlOrList] : sqlOrList) runStatements(db, sql);
}

function assertForeignKeysIntact(db: Database): void {
  const violations = db.query<
    { table: string; rowid: number; parent: string; fkid: number },
    []
  >('PRAGMA foreign_key_check').all();
  if (violations.length > 0) {
    const first = violations[0]!;
    throw new SchemaMigrationIntegrityError(
      `Foreign key check failed after table rebuild (${violations.length} violation(s); first: table="${first.table}" rowid=${first.rowid} parent="${first.parent}")`,
    );
  }
}

function assertSafeIdentifier(name: string, label: string): void {
  if (!SAFE_SQLITE_IDENT_RE.test(name)) {
    throw new SchemaMigrationIntegrityError(`Unsafe SQLite identifier for ${label}: "${name}"`);
  }
}

/**
 * Rebuild a SQLite table safely (create temp table -> copy rows -> drop old table -> rename temp
 * -> recreate indexes & triggers -> verify `PRAGMA foreign_key_check`).
 *
 * When invoked outside a transaction, temporarily disables `PRAGMA foreign_keys` BEFORE starting
 * `BEGIN IMMEDIATE` and restores it in `finally`. When invoked inside an existing transaction
 * (e.g., from a migration with `disableForeignKeys: true`), runs inside a `SAVEPOINT` so any
 * failure rolls back cleanly without corrupting outer transaction state.
 */
export function rebuildTableSafely(db: Database, opts: RebuildTableSafelyOptions): void {
  assertSafeIdentifier(opts.tableName, 'tableName');
  assertSafeIdentifier(opts.tempTableName, 'tempTableName');
  if (opts.tableName.toLowerCase() === opts.tempTableName.toLowerCase()) {
    throw new SchemaMigrationIntegrityError('tempTableName must differ from tableName');
  }

  const runSteps = (): void => {
    execSqlStatements(db, opts.dropTriggersSql);
    db.exec(`DROP TABLE IF EXISTS "${opts.tempTableName}"`);
    runStatements(db, opts.createTempSql);
    runStatements(db, opts.copySql);
    db.exec(`DROP TABLE "${opts.tableName}"`);
    db.exec(`ALTER TABLE "${opts.tempTableName}" RENAME TO "${opts.tableName}"`);
    execSqlStatements(db, opts.recreateIndexesSql);
    execSqlStatements(db, opts.recreateTriggersSql);
    assertForeignKeysIntact(db);
  };

  if (db.inTransaction) {
    const savepoint = `sp_rebuild_${opts.tableName}`;
    db.exec(`SAVEPOINT "${savepoint}"`);
    try {
      runSteps();
      db.exec(`RELEASE SAVEPOINT "${savepoint}"`);
    } catch (err) {
      try {
        db.exec(`ROLLBACK TO SAVEPOINT "${savepoint}"`);
        db.exec(`RELEASE SAVEPOINT "${savepoint}"`);
      } catch {
        // outer tx will handle rollback
      }
      throw err;
    }
    return;
  }

  const prevFk = db.query<{ foreign_keys: number }, []>('PRAGMA foreign_keys').get()?.foreign_keys === 1;
  if (prevFk) {
    db.exec('PRAGMA foreign_keys = OFF;');
  }
  try {
    db.exec('BEGIN IMMEDIATE;');
    try {
      runSteps();
      db.exec('COMMIT;');
    } catch (err) {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  } finally {
    if (prevFk) {
      db.exec('PRAGMA foreign_keys = ON;');
    }
  }
}

function extractCreatedTableNames(ddl: string): string[] {
  const names = new Set<string>();
  const re =
    /\bCREATE\s+(?:TEMP(?:ORARY)?\s+)?(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:["'`\[]?[A-Za-z_][A-Za-z0-9_]*["'`\]]?\s*\.\s*)?["'`\[]?([A-Za-z_][A-Za-z0-9_]*)["'`\]]?/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(ddl)) !== null) {
    const raw = match[1];
    if (raw && !raw.toLowerCase().startsWith('sqlite_') && raw.toLowerCase() !== 'schema_migrations') {
      names.add(raw);
    }
  }
  return [...names];
}

/** What `runSchemaMigrations` was called with, and what came of it. */
export interface SchemaMigrated {
  readonly migrations: readonly SchemaMigrationSpec[];
  readonly options: RunSchemaMigrationsOptions | undefined;
  readonly result: SchemaMigrationResult;
}

const migratedListeners = new WeakMap<Database, (migrated: SchemaMigrated) => void>();

/** Has `listener` run each time a namespace has its tables up to date, before whoever owns them reads them. */
export function onSchemaMigrated(db: Database, listener: (migrated: SchemaMigrated) => void): void {
  migratedListeners.set(db, listener);
}

/** Its error, which says itself that it came from this update. */
function failedUpdate(namespace: string, spec: SchemaMigrationSpec, err: unknown): unknown {
  if (err instanceof Error) err.message = `The database update ${namespace} ${spec.version} (${spec.name}) failed: ${err.message}`;
  return err;
}

/** Puts back into the list what was made to a repaired database, as far as its tables tell. */
function findLostMigrations(db: Database, namespace: string, migrations: readonly SchemaMigrationSpec[], now: number): void {
  const empty = new Database(':memory:');
  try {
    if (namespace !== 'core') runSchemaMigrations(empty, 'core', CORE_MIGRATIONS);
    const made = countMadeChanges(db, empty, migrations.map((_, at) => () => {
      runSchemaMigrations(empty, namespace, migrations.slice(0, at + 1));
    }));
    const keep = db.query('INSERT OR IGNORE INTO schema_migrations (namespace, version, name, checksum, applied_at) VALUES (?, ?, ?, ?, ?)');
    const known = getSchemaVersion(db, namespace);
    const lost = migrations.filter(({ version }, at) => at < made || version < known);
    for (const { version, name, checksumSource } of lost) keep.run(namespace, version, name, computeMigrationChecksum(checksumSource), now);
  } finally {
    empty.close();
  }
}

export function runSchemaMigrations(
  db: Database,
  rawNamespace: string,
  migrations: readonly SchemaMigrationSpec[],
  opts?: RunSchemaMigrationsOptions,
): SchemaMigrationResult {
  const namespace = validateNamespace(rawNamespace);
  validateMigrationSpecs(migrations);
  // The SQLite of macOS leaves the old name of a table in triggers and views otherwise, when the table gets a new one.
  db.exec('PRAGMA legacy_alter_table = OFF;');
  ensureSchemaMigrationsTable(db);

  const nowFn = opts?.now ?? Date.now;
  if (areMigrationsLost(db, namespace)) findLostMigrations(db, namespace, migrations, nowFn());
  const existingRows = db.query<
    { version: number; name: string; checksum: string; applied_at: number },
    [string]
  >(
    'SELECT version, name, checksum, applied_at FROM schema_migrations WHERE namespace = ? ORDER BY version ASC',
  ).all(namespace);

  const latestVersion = migrations.length > 0 ? migrations[migrations.length - 1]!.version : 0;
  const previousVersion = existingRows.length > 0 ? existingRows[existingRows.length - 1]!.version : 0;

  // Fail-closed forward-version guard: refuse to open a DB whose schema is newer than this binary.
  if (previousVersion > latestVersion) {
    throw new SchemaVersionAheadError(namespace, previousVersion, latestVersion);
  }

  const specByVersion = new Map<number, SchemaMigrationSpec>(migrations.map((m) => [m.version, m]));
  const baselineVersion = migrations[0]?.version;
  let adoptedBaseline = false;

  // Detect pre-existing unversioned DBs adopting baseline for the first time, scoped strictly to this namespace's tables.
  if (existingRows.length === 0 && migrations.length > 0) {
    const expectedTables =
      namespace === 'core'
        ? ['events', 'sessions', 'messages', 'projects', 'outbox']
        : extractCreatedTableNames(migrations[0]!.checksumSource);
    if (expectedTables.length > 0) {
      const placeholders = expectedTables.map(() => '?').join(', ');
      const existingNsTables = db.query<{ cnt: number }, string[]>(
        `SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name IN (${placeholders})`,
      ).get(...expectedTables)?.cnt ?? 0;
      if (existingNsTables > 0) {
        adoptedBaseline = true;
      }
    }
  }

  // Verify checksums of every already-applied migration.
  for (const row of existingRows) {
    const spec = specByVersion.get(row.version);
    if (!spec) {
      throw new SchemaMigrationIntegrityError(
        `Applied migration v${row.version} (${row.name}) in namespace "${namespace}" is missing from migration registry`,
      );
    }
    const expectedChecksum = computeMigrationChecksum(spec.checksumSource);
    if (row.checksum === LOST_CHECKSUM) {
      db.query('UPDATE schema_migrations SET name = ?, checksum = ? WHERE namespace = ? AND version = ?').run(spec.name, expectedChecksum, namespace, row.version);
      continue;
    }
    if (row.checksum !== expectedChecksum) {
      if (opts?.allowBaselineChecksumAdoption === true && row.version === baselineVersion) {
        if (db.inTransaction) {
          db.query(
            'UPDATE schema_migrations SET name = ?, checksum = ?, applied_at = ? WHERE namespace = ? AND version = ?',
          ).run(spec.name, expectedChecksum, nowFn(), namespace, row.version);
          adoptedBaseline = true;
        } else {
          db.exec('BEGIN IMMEDIATE;');
          try {
            db.query(
              'UPDATE schema_migrations SET name = ?, checksum = ?, applied_at = ? WHERE namespace = ? AND version = ?',
            ).run(spec.name, expectedChecksum, nowFn(), namespace, row.version);
            db.exec('COMMIT;');
            adoptedBaseline = true;
          } catch (err) {
            try {
              db.exec('ROLLBACK;');
            } catch {
              // ignore rollback error
            }
            throw err;
          }
        }
      } else {
        throw new SchemaMigrationChecksumError(
          namespace,
          row.version,
          spec.name,
          expectedChecksum,
          row.checksum,
        );
      }
    }
  }

  const applied = new Set(existingRows.map(({ version }) => version));
  const appliedVersions: number[] = [];
  for (const spec of migrations) {
    // A later one may have run already before this one came into the list.
    if (applied.has(spec.version)) continue;
    const checksum = computeMigrationChecksum(spec.checksumSource);
    if (db.inTransaction) {
      if (spec.disableForeignKeys === true) {
        throw new SchemaMigrationIntegrityError(
          `Migration v${spec.version} (${spec.name}) in namespace "${namespace}" requires disableForeignKeys=true and cannot run inside an active transaction`,
        );
      }
      const savepoint = `gv_mig_${namespace.replace(/[^A-Za-z0-9_]/g, '_')}_v${spec.version}`;
      db.exec(`SAVEPOINT "${savepoint}";`);
      try {
        spec.up(db);
        db.query(
          'INSERT INTO schema_migrations (namespace, version, name, checksum, applied_at) VALUES (?, ?, ?, ?, ?)',
        ).run(namespace, spec.version, spec.name, checksum, nowFn());
        db.exec(`RELEASE SAVEPOINT "${savepoint}";`);
        appliedVersions.push(spec.version);
      } catch (err) {
        try {
          db.exec(`ROLLBACK TO SAVEPOINT "${savepoint}";`);
          db.exec(`RELEASE SAVEPOINT "${savepoint}";`);
        } catch {
          // outer tx will handle rollback
        }
        throw failedUpdate(namespace, spec, err);
      }
      continue;
    }

    const shouldToggleFk = spec.disableForeignKeys === true;
    const prevFk = shouldToggleFk
      ? db.query<{ foreign_keys: number }, []>('PRAGMA foreign_keys').get()?.foreign_keys === 1
      : false;
    if (shouldToggleFk && prevFk) {
      db.exec('PRAGMA foreign_keys = OFF;');
    }
    try {
      try {
        db.exec('BEGIN IMMEDIATE;');
        spec.up(db);
        if (shouldToggleFk) {
          assertForeignKeysIntact(db);
        }
        db.query(
          'INSERT INTO schema_migrations (namespace, version, name, checksum, applied_at) VALUES (?, ?, ?, ?, ?)',
        ).run(namespace, spec.version, spec.name, checksum, nowFn());
        db.exec('COMMIT;');
        appliedVersions.push(spec.version);
      } catch (err) {
        try {
          db.exec('ROLLBACK;');
        } catch {
          // SQLite may have ended it by itself.
        }
        throw failedUpdate(namespace, spec, err);
      }
    } finally {
      if (shouldToggleFk && prevFk) {
        db.exec('PRAGMA foreign_keys = ON;');
      }
    }
  }

  const result = {
    namespace,
    previousVersion,
    currentVersion: Math.max(previousVersion, appliedVersions.at(-1) ?? 0),
    appliedVersions,
    adoptedBaseline,
  };
  migratedListeners.get(db)?.({ migrations, options: opts, result });
  return result;
}

// ---------------------------------------------------------------------------
// Core EventSink Versioned Migrations (`namespace = 'core'`)
// ---------------------------------------------------------------------------

const CORE_V1_DDL = `
  CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL UNIQUE,
    ts INTEGER NOT NULL,
    session_id TEXT,
    type TEXT NOT NULL,
    payload_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_events_session_seq ON events(session_id, seq);

  CREATE TABLE IF NOT EXISTS runtime_meta (
    key TEXT PRIMARY KEY,
    value_int INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    session_id TEXT,
    replay_class TEXT NOT NULL DEFAULT 'process_bound',
    owner_epoch INTEGER,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 3,
    last_error TEXT,
    dead_lettered_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_outbox_status ON outbox(status, id);

  CREATE TABLE IF NOT EXISTS idempotency (
    key TEXT NOT NULL,
    method TEXT NOT NULL,
    response_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (key, method)
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    path TEXT NOT NULL UNIQUE,
    default_branch TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    parent_session_id TEXT,
    title TEXT NOT NULL,
    driver_id TEXT NOT NULL,
    model TEXT,
    worktree_path TEXT,
    branch_name TEXT,
    status TEXT NOT NULL,
    active_turn_id TEXT,
    last_usage_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    turn_id TEXT,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    thinking TEXT,
    driver_id TEXT,
    delivery_state TEXT NOT NULL,
    tools_json TEXT,
    attachments_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_messages_streaming ON messages(id) WHERE delivery_state = 'streaming';

  CREATE TABLE IF NOT EXISTS queued_messages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    content TEXT NOT NULL,
    attachments_json TEXT,
    position INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_queued_session ON queued_messages(session_id, position, created_at);

  CREATE TABLE IF NOT EXISTS approvals (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    call_id TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    risk_class TEXT NOT NULL,
    summary TEXT NOT NULL,
    detail TEXT,
    status TEXT NOT NULL,
    decision_reason TEXT,
    created_at INTEGER NOT NULL,
    resolved_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS checkpoints (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    turn_id TEXT,
    ref_name TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    label TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS fleet_nodes (
    id TEXT PRIMARY KEY,
    parent_id TEXT,
    session_id TEXT,
    kind TEXT NOT NULL,
    driver_id TEXT,
    label TEXT NOT NULL,
    status TEXT NOT NULL,
    is_background_service INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS permission_rules (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    session_id TEXT,
    workspace_root TEXT,
    tool_name TEXT NOT NULL,
    command_prefix TEXT,
    path_prefix TEXT,
    action TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS session_exposure (
    session_id TEXT NOT NULL,
    surface TEXT NOT NULL,
    origin TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (session_id, surface, origin)
  );
  CREATE INDEX IF NOT EXISTS idx_session_exposure_session ON session_exposure(session_id);
`;

const hasColumn = (db: Database, table: string, column: string): boolean =>
  db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().some(({ name }) => name === column);

function ensureColumn(db: Database, table: string, column: string, columnDef: string): void {
  if (!hasColumn(db, table, column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${columnDef}`);
}

function dropColumn(db: Database, table: string, column: string): void {
  if (hasColumn(db, table, column)) db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
}

function applyCoreV1Baseline(db: Database): void {
  runStatements(db, CORE_V1_DDL);
  // Idempotent additive column upgrades for legacy v4 and import-v3 populated databases.
  ensureColumn(db, 'permission_rules', 'command_prefix', 'TEXT');
  ensureColumn(db, 'permission_rules', 'path_prefix', 'TEXT');
  ensureColumn(db, 'sessions', 'parent_session_id', 'TEXT');
  ensureColumn(db, 'sessions', 'last_usage_json', 'TEXT');
  ensureColumn(db, 'messages', 'attachments_json', 'TEXT');
  ensureColumn(db, 'messages', 'thinking', 'TEXT');
  ensureColumn(db, 'outbox', 'next_attempt_at', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'outbox', 'max_attempts', 'INTEGER NOT NULL DEFAULT 3');
  ensureColumn(db, 'outbox', 'last_error', 'TEXT');
  ensureColumn(db, 'outbox', 'dead_lettered_at', 'INTEGER');
  ensureColumn(db, 'outbox', 'session_id', 'TEXT');
  ensureColumn(db, 'outbox', 'replay_class', "TEXT NOT NULL DEFAULT 'process_bound'");
  ensureColumn(db, 'outbox', 'owner_epoch', 'INTEGER');
  db.exec('CREATE INDEX IF NOT EXISTS idx_outbox_session_id ON outbox(session_id)');
  ensureColumn(db, 'queued_messages', 'attachments_json', 'TEXT');
}

const CORE_V2_EXECUTION_DEPTH_DDL = `
  CREATE TABLE IF NOT EXISTS session_workspaces (
    session_id TEXT NOT NULL,
    path TEXT NOT NULL,
    project_id TEXT,
    role TEXT NOT NULL DEFAULT 'attached',
    worktree_path TEXT,
    branch_name TEXT,
    read_only INTEGER NOT NULL DEFAULT 0,
    attached_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, path)
  );
  CREATE INDEX IF NOT EXISTS idx_session_workspaces_session ON session_workspaces(session_id);

  CREATE TABLE IF NOT EXISTS turn_suspensions (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    turn_id TEXT,
    reason TEXT NOT NULL,
    wake_at INTEGER,
    signal_name TEXT,
    payload_json TEXT,
    status TEXT NOT NULL DEFAULT 'suspended',
    created_at INTEGER NOT NULL,
    resumed_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_turn_suspensions_session_status ON turn_suspensions(session_id, status);
  CREATE INDEX IF NOT EXISTS idx_turn_suspensions_due ON turn_suspensions(status, wake_at);

  CREATE TABLE IF NOT EXISTS turn_signals (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    signal_name TEXT NOT NULL,
    idempotency_key TEXT,
    payload_json TEXT NOT NULL,
    delivered_at INTEGER,
    created_at INTEGER NOT NULL,
    UNIQUE(session_id, idempotency_key)
  );
  CREATE INDEX IF NOT EXISTS idx_turn_signals_session_name ON turn_signals(session_id, signal_name, delivered_at);

  CREATE TABLE IF NOT EXISTS codemode_runs (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    turn_id TEXT,
    script_hash TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'running',
    created_at INTEGER NOT NULL,
    completed_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_codemode_runs_session ON codemode_runs(session_id);

  CREATE TABLE IF NOT EXISTS codemode_journal (
    run_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    tool_name TEXT NOT NULL,
    args_hash TEXT NOT NULL,
    result_json TEXT NOT NULL,
    exposure_flags_json TEXT,
    taint_entries_json TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (run_id, seq)
  );

  CREATE TABLE IF NOT EXISTS branch_summaries (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    branch_id TEXT NOT NULL,
    leaf_message_id TEXT NOT NULL,
    summary TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_branch_summaries_session ON branch_summaries(session_id, created_at);

  CREATE TABLE IF NOT EXISTS acp_agents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    command TEXT NOT NULL,
    args_json TEXT NOT NULL DEFAULT '[]',
    source_url TEXT,
    sha256 TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL
  );
`;

function applyCoreV2ExecutionDepth(db: Database): void {
  runStatements(db, CORE_V2_EXECUTION_DEPTH_DDL);
  ensureColumn(db, 'checkpoints', 'group_id', 'TEXT');
  ensureColumn(db, 'checkpoints', 'repo_path', 'TEXT');
  ensureColumn(db, 'checkpoints', 'project_id', 'TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_checkpoints_group ON checkpoints(session_id, group_id)');
  ensureColumn(db, 'messages', 'parent_id', 'TEXT');
  ensureColumn(db, 'messages', 'branch_id', 'TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_messages_parent ON messages(session_id, parent_id)');
  ensureColumn(db, 'sessions', 'active_leaf_id', 'TEXT');
}

function applyCoreV3ClusterPersistence(db: Database): void {
  ensureColumn(db, 'fleet_nodes', 'host_node_id', 'TEXT');
  ensureColumn(db, 'fleet_nodes', 'remote_session_id', 'TEXT');
  ensureColumn(db, 'fleet_nodes', 'fencing_token', 'INTEGER');
  ensureColumn(db, 'sessions', 'origin_node_id', 'TEXT');
  ensureColumn(db, 'sessions', 'lease_fencing_token', 'INTEGER');
}

const CORE_V4_EXTERNAL_PROTOCOL_RUNS_DDL = `
  CREATE TABLE IF NOT EXISTS external_protocol_runs (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    session_id TEXT NOT NULL,
    principal_key TEXT NOT NULL,
    model TEXT,
    turn_id TEXT,
    status TEXT NOT NULL,
    output TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_external_protocol_runs_updated ON external_protocol_runs(updated_at);
  CREATE INDEX IF NOT EXISTS idx_external_protocol_runs_session ON external_protocol_runs(session_id);
  CREATE INDEX IF NOT EXISTS idx_external_protocol_runs_status ON external_protocol_runs(status);
`;

function applyCoreV4ExternalProtocolRuns(db: Database): void {
  runStatements(db, CORE_V4_EXTERNAL_PROTOCOL_RUNS_DDL);
}

const CORE_V5_PLUGIN_KV_STORAGE_DDL = `
  CREATE TABLE IF NOT EXISTS plugin_kv_storage (
    plugin_id TEXT NOT NULL,
    key TEXT NOT NULL,
    value_json TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (plugin_id, key)
  );
  CREATE INDEX IF NOT EXISTS idx_plugin_kv_storage_plugin ON plugin_kv_storage(plugin_id, key);
`;

function applyCoreV5PluginKvStorage(db: Database): void {
  runStatements(db, CORE_V5_PLUGIN_KV_STORAGE_DDL);
}

const CORE_V6_TRUSTED_WORKSPACES_DDL = `
  CREATE TABLE IF NOT EXISTS trusted_workspaces (
    path TEXT PRIMARY KEY,
    trusted INTEGER NOT NULL DEFAULT 1,
    decided_at INTEGER NOT NULL
  );
  INSERT OR IGNORE INTO trusted_workspaces (path, trusted, decided_at)
  SELECT path, 1, updated_at FROM projects;
`;

function applyCoreV6TrustedWorkspaces(db: Database): void {
  runStatements(db, CORE_V6_TRUSTED_WORKSPACES_DDL);
}

/** What tool calls gave back (zstd-compressed text), apart from the messages so those stay small. */
const CORE_V7_TOOL_OUTPUTS_DDL = `
  CREATE TABLE IF NOT EXISTS tool_outputs (
    session_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    call_id TEXT NOT NULL,
    body BLOB NOT NULL,
    PRIMARY KEY (session_id, turn_id, call_id)
  );
`;

function applyCoreV7ToolOutputs(db: Database): void {
  db.exec(CORE_V7_TOOL_OUTPUTS_DDL);
}

/** What was shown between messages. How each reply went is kept with the reply. */
const CORE_V8_TRANSCRIPT_DDL = `
  CREATE TABLE IF NOT EXISTS session_notes (
    session_id TEXT NOT NULL,
    id TEXT NOT NULL,
    after_message_id TEXT,
    tone TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, id)
  );
`;

function applyCoreV8Transcript(db: Database): void {
  db.exec(CORE_V8_TRANSCRIPT_DDL);
  ensureColumn(db, 'messages', 'parts_json', 'TEXT');
  ensureColumn(db, 'messages', 'usage_json', 'TEXT');
  ensureColumn(db, 'messages', 'model', 'TEXT');
  ensureColumn(db, 'messages', 'error', 'TEXT');
}

/** The mark a session got when it had read from more than 16 places; it names no source. */
const CORE_V9_SOURCE_LIMIT_MARK_SQL = `
  DELETE FROM session_exposure WHERE surface = '__overflow__' AND origin = 'truncated';
`;

/** Which sessions belong to agents. Until now only the events said so, and old ones are deleted. */
const CORE_V17_AGENT_SESSIONS_SQL = `
  UPDATE sessions SET is_agent = 1 WHERE id IN (
    SELECT session_id FROM events WHERE type = 'session.created' AND json_extract(payload_json, '$.agent') = 1
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_agents ON sessions(parent_session_id) WHERE is_agent = 1;
`;

/** The sessions that were deleted, for apps that keep something of one and were closed then. The events only say so for a while. */
const CORE_V21_DELETED_SESSIONS_SQL = `
  CREATE TABLE IF NOT EXISTS deleted_sessions (id TEXT PRIMARY KEY);
  INSERT OR IGNORE INTO deleted_sessions SELECT session_id FROM events WHERE type = 'session.deleted' AND session_id IS NOT NULL;
`;

const CORE_V25_ROWS_OF_REPLIES_SQL = `
  DELETE FROM fleet_nodes WHERE kind = 'external-harness' AND id GLOB 'turn_*';
`;

/**
 * The summaries of a chat, and what left the chat for each (zstd-compressed JSON). Both belong to a chat that is there: when
 * something takes that away without them, it fails instead of taking the only copy of these messages along.
 */
const CORE_V22_CHAT_SUMMARIES_DDL = `
  CREATE TABLE IF NOT EXISTS chat_summaries (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) DEFERRABLE INITIALLY DEFERRED,
    created_at INTEGER NOT NULL,
    about_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_chat_summaries_session ON chat_summaries(session_id, created_at);
  CREATE TABLE IF NOT EXISTS chat_summary_pieces (
    summary_id TEXT NOT NULL REFERENCES chat_summaries(id) DEFERRABLE INITIALLY DEFERRED,
    seq INTEGER NOT NULL,
    body BLOB NOT NULL,
    PRIMARY KEY (summary_id, seq)
  );
`;

/** Plugins can keep large values. Such a one is stored in pieces, and its row only says which. */
const CORE_V23_LARGE_PLUGIN_VALUES_DDL = `
  CREATE TABLE IF NOT EXISTS plugin_kv_pieces (
    value_id INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    body BLOB NOT NULL,
    PRIMARY KEY (value_id, seq)
  );
  CREATE INDEX IF NOT EXISTS idx_plugin_kv_storage_value ON plugin_kv_storage(value_id) WHERE value_id IS NOT NULL;
`;

/** What the tools keep for a chat between their calls. What can be large of it is in pieces, and only read when it is needed. */
const CORE_V27_TOOL_MEMORY_DDL = `
  CREATE TABLE IF NOT EXISTS tool_memory (
    session_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (session_id, kind, name)
  );
  CREATE TABLE IF NOT EXISTS tool_memory_pieces (
    session_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    seq INTEGER NOT NULL,
    body BLOB NOT NULL,
    PRIMARY KEY (session_id, kind, name, seq)
  );
`;

/** What the model of GoodVibes' own agent was given (zstd-compressed JSON), and the messages left out of it. */
const CORE_V13_MODEL_CONVERSATION_DDL = `
  CREATE TABLE IF NOT EXISTS conversation_parts (
    session_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    summary_id TEXT,
    body BLOB NOT NULL,
    PRIMARY KEY (session_id, turn_id, seq)
  );
  CREATE TABLE IF NOT EXISTS context_edits (
    session_id TEXT NOT NULL,
    edit_id TEXT NOT NULL,
    target_message_id TEXT,
    body TEXT NOT NULL,
    PRIMARY KEY (session_id, edit_id)
  );
`;

/**
 * A message sent into a running reply was stored without its place in the conversation, so a session
 * with branches did not show it. It goes after the message of its turn that was there before it.
 */
function placeMessagesOnTheirBranch(db: Database): void {
  const later = '(created_at > ?3 OR (created_at = ?3 AND rowid > ?4))';
  const before = db.query<{ id: string; branch_id: string | null }, [string, string, number, number]>(
    `SELECT id, branch_id FROM messages WHERE session_id = ?1 AND turn_id = ?2 AND rowid <> ?4 AND NOT ${later} ORDER BY created_at DESC, rowid DESC LIMIT 1`,
  );
  const moveNext = db.query<unknown, [string, string, number, number, string]>(
    `UPDATE messages SET parent_id = ?5 WHERE session_id = ?1 AND parent_id = ?2 AND ${later}`,
  );
  const lost = db.query<{ id: string; session_id: string; turn_id: string; created_at: number; rid: number }, []>(`
    SELECT m.id, m.session_id, m.turn_id, m.created_at, m.rowid AS rid FROM messages m JOIN sessions s ON s.id = m.session_id
    WHERE s.active_leaf_id IS NOT NULL AND m.parent_id IS NULL AND m.turn_id IS NOT NULL
    ORDER BY m.session_id, m.created_at, m.rowid
  `).all();
  for (const { id, session_id: sessionId, turn_id: turnId, created_at: at, rid } of lost) {
    const after = before.get(sessionId, turnId, at, rid);
    if (!after) continue;
    moveNext.run(sessionId, after.id, at, rid, id);
    db.query('UPDATE messages SET parent_id = ?, branch_id = ? WHERE id = ?').run(after.id, after.branch_id, id);
    db.query('UPDATE sessions SET active_leaf_id = ? WHERE id = ? AND active_leaf_id = ?').run(id, sessionId, after.id);
  }
}

export const CORE_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'core_v4_baseline',
    checksumSource: `${CORE_V1_DDL}\n-- additive-v1:permission_rules,sessions,messages,outbox,queued_messages,idx_outbox_session_id`,
    up: applyCoreV1Baseline,
  },
  {
    version: 2,
    name: 'core_v4_execution_depth',
    checksumSource: `${CORE_V2_EXECUTION_DEPTH_DDL}\n-- additive-v2:checkpoints(group_id,repo_path,project_id),messages(parent_id,branch_id),sessions(active_leaf_id)`,
    up: applyCoreV2ExecutionDepth,
  },
  {
    version: 3,
    name: 'core_v4_cluster_persistence',
    checksumSource: '-- additive-v3:fleet_nodes(host_node_id,remote_session_id,fencing_token),sessions(origin_node_id,lease_fencing_token)',
    up: applyCoreV3ClusterPersistence,
  },
  {
    version: 4,
    name: 'core_v4_external_protocol_runs',
    checksumSource: CORE_V4_EXTERNAL_PROTOCOL_RUNS_DDL,
    up: applyCoreV4ExternalProtocolRuns,
  },
  {
    version: 5,
    name: 'core_v4_plugin_kv_storage',
    checksumSource: CORE_V5_PLUGIN_KV_STORAGE_DDL,
    up: applyCoreV5PluginKvStorage,
  },
  {
    version: 6,
    name: 'core_v4_trusted_workspaces',
    checksumSource: CORE_V6_TRUSTED_WORKSPACES_DDL,
    up: applyCoreV6TrustedWorkspaces,
  },
  {
    version: 7,
    name: 'core_v4_tool_outputs',
    checksumSource: CORE_V7_TOOL_OUTPUTS_DDL,
    up: applyCoreV7ToolOutputs,
  },
  {
    version: 8,
    name: 'core_v4_transcript',
    checksumSource: `${CORE_V8_TRANSCRIPT_DDL}\n-- additive-v8:messages(parts_json,usage_json,model,error)`,
    up: applyCoreV8Transcript,
  },
  {
    version: 9,
    name: 'core_v4_source_limit_mark',
    checksumSource: CORE_V9_SOURCE_LIMIT_MARK_SQL,
    up: (db) => runStatements(db, CORE_V9_SOURCE_LIMIT_MARK_SQL),
  },
  {
    version: 10,
    name: 'core_v4_approval_fields',
    checksumSource: '-- additive-v10:approvals(extra_json)',
    up(db) {
      ensureColumn(db, 'approvals', 'extra_json', 'TEXT');
    },
  },
  {
    version: 11,
    name: 'core_v4_kept_answers',
    checksumSource: '-- additive-v11:permission_rules(match_key,covers)',
    up(db) {
      ensureColumn(db, 'permission_rules', 'match_key', 'TEXT');
      ensureColumn(db, 'permission_rules', 'covers', 'TEXT');
    },
  },
  {
    version: 12,
    name: 'core_v4_model_options',
    checksumSource: '-- additive:sessions(options_json),queued_messages(written_with_json)',
    up(db) {
      ensureColumn(db, 'sessions', 'options_json', 'TEXT');
      ensureColumn(db, 'queued_messages', 'written_with_json', 'TEXT');
    },
  },
  {
    version: 13,
    name: 'core_v4_model_conversation',
    checksumSource: `${CORE_V13_MODEL_CONVERSATION_DDL}\n-- additive:messages(is_steered)\n-- data:messages(parent_id,branch_id),sessions(active_leaf_id)`,
    up(db) {
      runStatements(db, CORE_V13_MODEL_CONVERSATION_DDL);
      ensureColumn(db, 'messages', 'is_steered', 'INTEGER');
      placeMessagesOnTheirBranch(db);
    },
  },
  {
    version: 14,
    name: 'core_v4_own_turns',
    checksumSource: '-- additive:messages(own_turn_json),queued_messages(own_turn_json)',
    up(db) {
      ensureColumn(db, 'messages', 'own_turn_json', 'TEXT');
      ensureColumn(db, 'queued_messages', 'own_turn_json', 'TEXT');
    },
  },
  {
    version: 15,
    name: 'core_v4_session_account',
    checksumSource: '-- additive:sessions(account_id)',
    up(db) {
      ensureColumn(db, 'sessions', 'account_id', 'TEXT');
    },
  },
  {
    version: 16,
    name: 'core_v4_one_account',
    checksumSource: '-- dropped:sessions(account_id)',
    up: (db) => dropColumn(db, 'sessions', 'account_id'),
  },
  {
    version: 17,
    name: 'core_v4_agent_sessions',
    checksumSource: `-- additive:sessions(is_agent)\n${CORE_V17_AGENT_SESSIONS_SQL}`,
    up(db) {
      ensureColumn(db, 'sessions', 'is_agent', 'INTEGER');
      runStatements(db, CORE_V17_AGENT_SESSIONS_SQL);
    },
  },
  {
    version: 18,
    name: 'core_v4_lost_branches',
    checksumSource: '-- data:sessions(parent_session_id)',
    up: rejoinLostBranches,
  },
  {
    version: 19,
    name: 'core_v4_whole_texts',
    checksumSource: '-- data:every text column,messages(parts_json)',
    up: noteTextsToMend,
  },
  {
    version: 20,
    name: 'core_v4_kept_real_paths',
    checksumSource: '-- data:permission_rules(path_prefix)',
    up: keepRealPaths,
  },
  {
    version: 21,
    name: 'core_v4_deleted_sessions',
    checksumSource: CORE_V21_DELETED_SESSIONS_SQL,
    up: (db) => runStatements(db, CORE_V21_DELETED_SESSIONS_SQL),
  },
  {
    version: 22,
    name: 'core_v4_chat_summaries',
    checksumSource: CORE_V22_CHAT_SUMMARIES_DDL,
    up: (db) => runStatements(db, CORE_V22_CHAT_SUMMARIES_DDL),
  },
  {
    version: 23,
    name: 'core_v4_large_plugin_values',
    checksumSource: `-- additive:plugin_kv_storage(value_id)\n${CORE_V23_LARGE_PLUGIN_VALUES_DDL}`,
    up(db) {
      ensureColumn(db, 'plugin_kv_storage', 'value_id', 'INTEGER');
      runStatements(db, CORE_V23_LARGE_PLUGIN_VALUES_DDL);
    },
  },
  {
    version: 24,
    name: 'core_v4_pinned_and_archived',
    checksumSource: '-- additive:sessions(pinned,archived)',
    up(db) {
      ensureColumn(db, 'sessions', 'pinned', 'INTEGER');
      ensureColumn(db, 'sessions', 'archived', 'INTEGER');
    },
  },
  {
    // Up to version 4.4.0 every reply of an outside program left a row behind, beside that of its chat.
    version: 25,
    name: 'core_v4_rows_of_replies',
    checksumSource: CORE_V25_ROWS_OF_REPLIES_SQL,
    up: (db) => runStatements(db, CORE_V25_ROWS_OF_REPLIES_SQL),
  },
  {
    version: 26,
    name: 'core_v4_summaries_in_chats',
    checksumSource: '-- additive:messages(is_summary)',
    up(db) {
      ensureColumn(db, 'messages', 'is_summary', 'INTEGER');
    },
  },
  {
    version: 27,
    name: 'core_v4_tool_memory',
    checksumSource: CORE_V27_TOOL_MEMORY_DDL,
    up: (db) => runStatements(db, CORE_V27_TOOL_MEMORY_DDL),
  },
  {
    version: 28,
    name: 'core_v4_answers_in_advance',
    checksumSource: '-- additive:permission_rules(in_advance)',
    up(db) {
      ensureColumn(db, 'permission_rules', 'in_advance', 'INTEGER');
    },
  },
  {
    version: 29,
    name: 'core_v4_messages_from_elsewhere',
    checksumSource: '-- additive:messages(is_from_elsewhere)',
    up(db) {
      ensureColumn(db, 'messages', 'is_from_elsewhere', 'INTEGER');
    },
  },
  {
    version: 30,
    name: 'core_v4_answers_for_one_host',
    checksumSource: '-- additive:permission_rules(host)',
    up(db) {
      ensureColumn(db, 'permission_rules', 'host', 'TEXT');
    },
  },
  {
    version: 31,
    name: 'core_v4_gone_checkpoints',
    checksumSource: '-- additive:checkpoints(gone)',
    up(db) {
      ensureColumn(db, 'checkpoints', 'gone', 'TEXT');
    },
  },
  {
    version: 32,
    name: 'core_v4_checkpoints_made_elsewhere',
    checksumSource: '-- additive:sessions(checkpoints_elsewhere)',
    up(db) {
      ensureColumn(db, 'sessions', 'checkpoints_elsewhere', 'INTEGER');
    },
  },
  {
    version: 33,
    name: 'core_v4_assistant',
    checksumSource: '-- additive:projects(assistant),sessions(assistant),messages(happened_json,unasked_json),queued_messages(happened_json)',
    up(db) {
      ensureColumn(db, 'projects', 'assistant', 'INTEGER');
      ensureColumn(db, 'sessions', 'assistant', 'INTEGER');
      ensureColumn(db, 'messages', 'happened_json', 'TEXT');
      ensureColumn(db, 'messages', 'unasked_json', 'TEXT');
      ensureColumn(db, 'queued_messages', 'happened_json', 'TEXT');
    },
  },
  {
    version: 34,
    name: 'core_v4_copied_chat',
    checksumSource: COPIED_CHAT_DDL,
    up: (db) => runStatements(db, COPIED_CHAT_DDL),
  },
  {
    version: 35,
    name: 'core_v4_messages_that_begin_a_branch',
    checksumSource: '-- additive:queued_messages(begins_branch_json)',
    up(db) {
      ensureColumn(db, 'queued_messages', 'begins_branch_json', 'TEXT');
    },
  },
  {
    version: 36,
    name: 'core_v4_replies_cut_off',
    checksumSource: '-- additive:messages(is_cut_off)',
    up(db) {
      ensureColumn(db, 'messages', 'is_cut_off', 'INTEGER');
    },
  },
  {
    version: 37,
    name: 'core_v4_checkpoints_within_replies',
    checksumSource: '-- additive:checkpoints(message_id)',
    up(db) {
      ensureColumn(db, 'checkpoints', 'message_id', 'TEXT');
    },
  },
  {
    version: 38,
    name: 'core_v4_scripts_that_go_on',
    checksumSource: '-- additive:codemode_runs(code)',
    up(db) {
      ensureColumn(db, 'codemode_runs', 'code', 'TEXT');
    },
  },
  {
    version: 39,
    name: 'core_v4_projects_without_branch',
    checksumSource: '-- dropped:projects(default_branch)',
    up: (db) => dropColumn(db, 'projects', 'default_branch'),
  },
  {
    version: 40,
    name: 'core_v4_runs_that_wait_for_their_chat',
    checksumSource: '-- additive:external_protocol_runs(next_json)',
    up(db) {
      ensureColumn(db, 'external_protocol_runs', 'next_json', 'TEXT');
    },
  },
  {
    version: 41,
    name: 'core_v4_projects_off_the_list',
    checksumSource: '-- additive:projects(unlisted)',
    up(db) {
      ensureColumn(db, 'projects', 'unlisted', 'INTEGER');
    },
  },
];

/**
 * An answer the user kept is for the file with the real path it had then, and doesn't count for a link that takes its
 * place later. Version 4.4.0 followed such a link, so what it has allowed this way until now goes on being allowed.
 */
function keepRealPaths(db: Database): void {
  const rows = db.query<{ readonly id: string; readonly path: string }, []>(
    'SELECT id, path_prefix AS path FROM permission_rules WHERE covers IS NOT NULL AND path_prefix IS NOT NULL',
  ).all();
  for (const { id, path } of rows) {
    try {
      db.query('UPDATE permission_rules SET path_prefix = ? WHERE id = ?').run(resolvePathThroughSymlinks(path), id);
    } catch { /* a circle of links has no real path */ }
  }
}
