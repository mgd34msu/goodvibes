import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';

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
      `Schema version for namespace "${namespace}" is ahead of this binary (db=${dbVersion}, supported=${latestVersion}); refusing to open fail-closed`,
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

function execSqlStatements(db: Database, sqlOrList: readonly string[] | string | undefined): void {
  if (sqlOrList === undefined) return;
  if (typeof sqlOrList === 'string') {
    const trimmed = sqlOrList.trim();
    if (trimmed.length > 0) db.exec(trimmed);
    return;
  }
  for (const stmt of sqlOrList) {
    const trimmed = stmt.trim();
    if (trimmed.length > 0) db.exec(trimmed);
  }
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
    db.exec(opts.createTempSql);
    db.exec(opts.copySql);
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

export function runSchemaMigrations(
  db: Database,
  rawNamespace: string,
  migrations: readonly SchemaMigrationSpec[],
  opts?: RunSchemaMigrationsOptions,
): SchemaMigrationResult {
  const namespace = validateNamespace(rawNamespace);
  validateMigrationSpecs(migrations);
  ensureSchemaMigrationsTable(db);

  const nowFn = opts?.now ?? Date.now;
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

  // Detect pre-existing unversioned DBs (e.g., legacy v4 or import-v3 DBs) adopting baseline for the first time.
  if (existingRows.length === 0 && migrations.length > 0) {
    const existingUserTables = db.query<{ cnt: number }, []>(
      "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'schema_migrations'",
    ).get()?.cnt ?? 0;
    if (existingUserTables > 0) {
      adoptedBaseline = true;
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
    if (row.checksum !== expectedChecksum) {
      if (opts?.allowBaselineChecksumAdoption === true && row.version === baselineVersion) {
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

  const appliedVersions: number[] = [];
  for (const spec of migrations) {
    if (spec.version <= previousVersion) continue;
    const checksum = computeMigrationChecksum(spec.checksumSource);
    const shouldToggleFk = spec.disableForeignKeys === true && !db.inTransaction;
    const prevFk = shouldToggleFk
      ? db.query<{ foreign_keys: number }, []>('PRAGMA foreign_keys').get()?.foreign_keys === 1
      : false;
    if (shouldToggleFk && prevFk) {
      db.exec('PRAGMA foreign_keys = OFF;');
    }
    try {
      db.exec('BEGIN IMMEDIATE;');
      try {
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
          // ignore rollback error
        }
        throw err;
      }
    } finally {
      if (shouldToggleFk && prevFk) {
        db.exec('PRAGMA foreign_keys = ON;');
      }
    }
  }

  return {
    namespace,
    previousVersion,
    currentVersion: appliedVersions.length > 0 ? appliedVersions[appliedVersions.length - 1]! : previousVersion,
    appliedVersions,
    adoptedBaseline,
  };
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

function ensureColumn(db: Database, table: string, column: string, columnDef: string): void {
  const cols = new Set(
    db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map((c) => c.name),
  );
  if (!cols.has(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${columnDef}`);
  }
}

function applyCoreV1Baseline(db: Database): void {
  db.exec(CORE_V1_DDL);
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

export const CORE_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'core_v4_baseline',
    checksumSource: `${CORE_V1_DDL}\n-- additive-v1:permission_rules,sessions,messages,outbox,queued_messages,idx_outbox_session_id`,
    up: applyCoreV1Baseline,
  },
];
