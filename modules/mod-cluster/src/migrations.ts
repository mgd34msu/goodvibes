import type { Database } from 'bun:sqlite';
import type { SchemaMigrationSpec } from '@goodvibes/kernel';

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

export const MOD_CLUSTER_MESH_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'mod_cluster_mesh_v1_baseline',
    checksumSource: `${MOD_CLUSTER_MESH_V1_DDL}\n-- additive-v1:origin`,
    up(db: Database): void {
      db.exec(MOD_CLUSTER_MESH_V1_DDL);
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
      db.exec(MOD_CLUSTER_MESH_V2_JOB_LEASES_DDL);
    },
  },
];
