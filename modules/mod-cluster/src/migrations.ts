import type { Database } from 'bun:sqlite';
import { runStatements, type SchemaMigrationSpec } from '@goodvibes/kernel';
import { FORMER_WHOLES, partsOf } from './composite-settings.ts';

const MOD_CLUSTER_MESH_V1_DDL = `
  CREATE TABLE IF NOT EXISTS mod_cluster_identity (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    node_id TEXT NOT NULL,
    label TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mod_cluster_meta (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mod_cluster_authority (
    entry_key TEXT PRIMARY KEY,
    entry_json TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mod_cluster_config_replica (
    path TEXT PRIMARY KEY,
    entry_json TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mod_cluster_config_held (
    path TEXT PRIMARY KEY,
    edit_json TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mod_cluster_secret_revisions (
    secret_key TEXT PRIMARY KEY,
    revision INTEGER NOT NULL,
    origin TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS mod_cluster_fencing_tokens (
    surface_id TEXT PRIMARY KEY,
    highest_token INTEGER NOT NULL
  );
`;

const MOD_CLUSTER_MESH_V2_JOB_LEASES_DDL = `
  CREATE TABLE IF NOT EXISTS mod_cluster_job_leases (
    job_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    owner_node_id TEXT NOT NULL,
    worker_node_id TEXT NOT NULL,
    fencing_epoch INTEGER NOT NULL,
    status TEXT NOT NULL,
    lease_ttl_ms INTEGER NOT NULL,
    claimed_at INTEGER NOT NULL,
    last_heartbeat_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    control_state TEXT,
    result_json TEXT,
    error TEXT,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_mod_cluster_job_leases_status_expires
    ON mod_cluster_job_leases(status, expires_at);
  CREATE INDEX IF NOT EXISTS idx_mod_cluster_job_leases_worker
    ON mod_cluster_job_leases(worker_node_id, status);
`;

/** What a restart must not forget: who still has to hear of a Stop or a result, and which session here works for another machine. */
const JOB_LEASE_V3_COLS: readonly (readonly [string, string])[] = [
  ['stop_pending', 'INTEGER NOT NULL DEFAULT 0'],
  ['result_due', 'INTEGER NOT NULL DEFAULT 0'],
  ['worker_session_id', 'TEXT'],
];
const JOB_LEASE_V3_INDEXES = `
  CREATE INDEX IF NOT EXISTS idx_mod_cluster_job_leases_stop ON mod_cluster_job_leases(owner_node_id) WHERE stop_pending = 1;
  CREATE INDEX IF NOT EXISTS idx_mod_cluster_job_leases_result ON mod_cluster_job_leases(owner_node_id) WHERE result_due = 1;
  CREATE INDEX IF NOT EXISTS idx_mod_cluster_job_leases_session ON mod_cluster_job_leases(worker_session_id) WHERE worker_session_id IS NOT NULL;
`;

/** What an agent of another machine was started with, so that it goes on here after a restart. */
const JOB_LEASE_V4_DDL = 'ALTER TABLE mod_cluster_job_leases ADD COLUMN claim_json TEXT;';

/**
 * Up to version 4.4.0 a result of over 4 MB was given up, and one whose link broke off five times. 2 marks the ones to
 * look at: their text is still in the session here.
 */
const JOB_LEASE_V5_DML = `
  UPDATE mod_cluster_job_leases SET result_due = 2
  WHERE status = 'completed' AND result_due = 0 AND result_json IS NULL AND worker_session_id IS NOT NULL;
`;

/** The text a job begins with may be long, and SQLite writes all of a row again with every change in it. */
const JOB_CLAIMS_V6_DDL = `
  CREATE TABLE mod_cluster_job_claims (
    job_id TEXT PRIMARY KEY,
    claim TEXT NOT NULL
  );
  INSERT INTO mod_cluster_job_claims (job_id, claim) SELECT job_id, claim_json FROM mod_cluster_job_leases WHERE claim_json IS NOT NULL;
  ALTER TABLE mod_cluster_job_leases DROP COLUMN claim_json;
`;

/**
 * What all machines of the group know, and how far each has taken what another one has (see `group-rows.ts`,
 * `group-copies.ts`). `mod_cluster_marks` says which of it is in use on this machine, such as an account in the mail module.
 */
const GROUP_ROWS_V7_DDL = `
  CREATE TABLE mod_cluster_rows (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    id TEXT NOT NULL,
    rev INTEGER NOT NULL,
    origin TEXT NOT NULL,
    value TEXT,
    UNIQUE (kind, id)
  );
  CREATE TABLE mod_cluster_marks (
    kind TEXT NOT NULL,
    id TEXT NOT NULL,
    mark TEXT NOT NULL,
    PRIMARY KEY (kind, id)
  );
  CREATE TABLE mod_cluster_copied (
    source TEXT NOT NULL,
    node_id TEXT NOT NULL,
    cursor TEXT NOT NULL,
    PRIMARY KEY (source, node_id)
  );
`;

/** When each field of an entry was changed, so that the last change of each counts by itself. */
const ROWS_IN_PARTS_V9_DDL = 'ALTER TABLE mod_cluster_rows ADD COLUMN parts TEXT;';

interface FormerWhole {
  readonly path: string;
  readonly deleted: boolean;
  readonly value?: unknown;
  /** When it was changed; an edit that is still held has the other one. */
  readonly updatedAt?: number;
  readonly queuedAt?: number;
}

/**
 * The features that are on, the never-run rules and the like were each one value for the group, of which only the last one
 * was left. Each thing in them has a path of its own now. It comes out the same on every machine of the group.
 */
function settingsIntoParts(db: Database, table: string, column: string): void {
  const wholes = [...FORMER_WHOLES].flatMap(([path, setting]) => {
    const row = db.query<{ json: string }, [string]>(`SELECT ${column} AS json FROM ${table} WHERE path = ?`).get(path);
    return row ? [{ setting, entry: JSON.parse(row.json) as FormerWhole }] : [];
  });
  const changedAt = ({ updatedAt, queuedAt }: FormerWhole): number => updatedAt ?? queuedAt ?? 0;
  // The never-run rules had two names, and the list written last counted.
  for (const { setting, entry } of wholes.sort((a, b) => changedAt(a.entry) - changedAt(b.entry))) {
    db.query(`DELETE FROM ${table} WHERE path = ?`).run(entry.path);
    if (entry.deleted) continue;
    for (const [path, value] of partsOf(setting, entry.value)) {
      db.query(`INSERT OR REPLACE INTO ${table} (path, ${column}) VALUES (?, ?)`).run(path, JSON.stringify({ ...entry, path, value }));
    }
  }
}

/** A key goes to the machine that asks for it, so nothing counts any more which ones were sent with the settings. */
const NO_KEYS_WITH_SETTINGS_V10_DDL = 'DROP TABLE IF EXISTS mod_cluster_secret_revisions;';

export const MOD_CLUSTER_MESH_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'mod_cluster_mesh_v1_baseline',
    checksumSource: `${MOD_CLUSTER_MESH_V1_DDL}\n-- additive-v1:origin`,
    up(db: Database): void {
      runStatements(db, MOD_CLUSTER_MESH_V1_DDL);
      const secretRevCols = db.query<{ name: string }, []>('PRAGMA table_info(mod_cluster_secret_revisions)').all();
      if (!secretRevCols.some((c) => c.name === 'origin')) {
        db.exec("ALTER TABLE mod_cluster_secret_revisions ADD COLUMN origin TEXT NOT NULL DEFAULT ''");
      }
    },
  },
  {
    version: 2,
    name: 'mod_cluster_mesh_v2_job_leases',
    checksumSource: MOD_CLUSTER_MESH_V2_JOB_LEASES_DDL,
    up(db: Database): void {
      runStatements(db, MOD_CLUSTER_MESH_V2_JOB_LEASES_DDL);
    },
  },
  {
    version: 3,
    name: 'mod_cluster_mesh_v3_jobs_after_a_break',
    checksumSource: JOB_LEASE_V3_COLS.map(([col, def]) => `ALTER TABLE mod_cluster_job_leases ADD COLUMN ${col} ${def};`).join('\n') + JOB_LEASE_V3_INDEXES,
    up(db: Database): void {
      const known = new Set(
        db.query<{ name: string }, []>('PRAGMA table_info(mod_cluster_job_leases)').all().map((c) => c.name),
      );
      for (const [col, def] of JOB_LEASE_V3_COLS) {
        if (!known.has(col)) db.exec(`ALTER TABLE mod_cluster_job_leases ADD COLUMN ${col} ${def}`);
      }
      runStatements(db, JOB_LEASE_V3_INDEXES);
    },
  },
  {
    version: 4,
    name: 'mod_cluster_mesh_v4_agents_after_a_restart',
    checksumSource: JOB_LEASE_V4_DDL,
    up(db: Database): void {
      db.exec(JOB_LEASE_V4_DDL);
    },
  },
  {
    version: 5,
    name: 'mod_cluster_mesh_v5_results_given_up',
    checksumSource: JOB_LEASE_V5_DML,
    up(db: Database): void {
      runStatements(db, JOB_LEASE_V5_DML);
    },
  },
  {
    version: 6,
    name: 'mod_cluster_mesh_v6_claims_apart',
    checksumSource: JOB_CLAIMS_V6_DDL,
    up(db: Database): void {
      runStatements(db, JOB_CLAIMS_V6_DDL);
    },
  },
  {
    version: 7,
    name: 'mod_cluster_mesh_v7_what_the_group_knows',
    checksumSource: GROUP_ROWS_V7_DDL,
    up(db: Database): void {
      runStatements(db, GROUP_ROWS_V7_DDL);
    },
  },
  {
    version: 8,
    name: 'mod_cluster_mesh_v8_settings_in_parts',
    checksumSource: 'settings-in-parts: modules.enabled, drivers.providers, routing.tierModels, permissions.neverRun',
    up(db: Database): void {
      settingsIntoParts(db, 'mod_cluster_config_replica', 'entry_json');
      settingsIntoParts(db, 'mod_cluster_config_held', 'edit_json');
    },
  },
  {
    version: 9,
    name: 'mod_cluster_mesh_v9_rows_in_parts',
    checksumSource: ROWS_IN_PARTS_V9_DDL,
    up(db: Database): void {
      runStatements(db, ROWS_IN_PARTS_V9_DDL);
    },
  },
  {
    version: 10,
    name: 'mod_cluster_mesh_v10_no_keys_with_settings',
    checksumSource: NO_KEYS_WITH_SETTINGS_V10_DDL,
    up(db: Database): void {
      runStatements(db, NO_KEYS_WITH_SETTINGS_V10_DDL);
    },
  },
];
