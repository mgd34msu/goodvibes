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
];
