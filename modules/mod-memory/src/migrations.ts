import type { Database } from 'bun:sqlite';
import { MOD_MEMORIES_DDL } from '@goodvibes/contracts';
import type { SchemaMigrationSpec } from '@goodvibes/kernel';

const MOD_MEMORY_V1_DDL = `
  ${MOD_MEMORIES_DDL}
  CREATE TABLE IF NOT EXISTS mod_memory_consolidation_runs (
    id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    scope TEXT NOT NULL,
    scanned INTEGER NOT NULL,
    merged INTEGER NOT NULL,
    archived INTEGER NOT NULL,
    proposals_created INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_memory_consolidation_runs_created ON mod_memory_consolidation_runs(created_at DESC);
  CREATE TABLE IF NOT EXISTS mod_memory_consolidation_proposals (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    primary_id TEXT NOT NULL,
    secondary_id TEXT,
    summary TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    decided_at INTEGER,
    kept_fingerprint TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_memory_consolidation_proposals_status_created
    ON mod_memory_consolidation_proposals(status, created_at DESC);
  CREATE TABLE IF NOT EXISTS mod_memory_vectors (
    record_id TEXT PRIMARY KEY REFERENCES mod_memories(id) ON DELETE CASCADE,
    embedding BLOB NOT NULL,
    space_id TEXT NOT NULL,
    source_revision TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mod_memory_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS mod_memories_fts USING fts5(
    title,
    content,
    tags_json,
    content='mod_memories',
    content_rowid='rowid'
  );
  CREATE TRIGGER IF NOT EXISTS mod_memories_ai AFTER INSERT ON mod_memories BEGIN
    INSERT INTO mod_memories_fts(rowid, title, content, tags_json) VALUES (new.rowid, new.title, new.content, new.tags_json);
  END;
  CREATE TRIGGER IF NOT EXISTS mod_memories_ad AFTER DELETE ON mod_memories BEGIN
    INSERT INTO mod_memories_fts(mod_memories_fts, rowid, title, content, tags_json) VALUES ('delete', old.rowid, old.title, old.content, old.tags_json);
  END;
  CREATE TRIGGER IF NOT EXISTS mod_memories_au AFTER UPDATE ON mod_memories BEGIN
    INSERT INTO mod_memories_fts(mod_memories_fts, rowid, title, content, tags_json) VALUES ('delete', old.rowid, old.title, old.content, old.tags_json);
    INSERT INTO mod_memories_fts(rowid, title, content, tags_json) VALUES (new.rowid, new.title, new.content, new.tags_json);
  END;
`;

const MOD_MEMORY_V1_INDEXES = `
  CREATE INDEX IF NOT EXISTS idx_mod_memories_scope ON mod_memories(scope, scope_id);
  CREATE INDEX IF NOT EXISTS idx_mod_memories_updated_at ON mod_memories(updated_at);
  CREATE INDEX IF NOT EXISTS idx_mod_memories_valid_until ON mod_memories(valid_until);
  CREATE INDEX IF NOT EXISTS idx_mod_memory_proposals_status ON mod_memory_consolidation_proposals(status, created_at);
`;

const MEMORY_ADDITIVE_COLS: readonly (readonly [string, string])[] = [
  ['cls', "TEXT NOT NULL DEFAULT 'fact'"],
  ['confidence', 'INTEGER NOT NULL DEFAULT 80'],
  ['review_state', "TEXT NOT NULL DEFAULT 'fresh'"],
  ['stale_reason', 'TEXT'],
  ['provenance_json', "TEXT NOT NULL DEFAULT '[]'"],
  ['written_by', 'TEXT'],
  ['valid_from', 'INTEGER'],
  ['valid_until', 'INTEGER'],
  ['injected_count', 'INTEGER NOT NULL DEFAULT 0'],
  ['assessed_count', 'INTEGER NOT NULL DEFAULT 0'],
  ['referenced_count', 'INTEGER NOT NULL DEFAULT 0'],
  ['last_injected_at', 'INTEGER'],
  ['last_referenced_at', 'INTEGER'],
  ['revision', "TEXT NOT NULL DEFAULT ''"],
];

const PROPOSAL_ADDITIVE_COLS: readonly (readonly [string, string])[] = [
  ['decided_at', 'INTEGER'],
  ['kept_fingerprint', 'TEXT'],
];

const MOD_MEMORY_V2_REPLICATION_DDL = `
  CREATE TABLE IF NOT EXISTS mod_memory_tombstones (
    memory_id TEXT PRIMARY KEY,
    origin_node_id TEXT NOT NULL,
    lamport_rev INTEGER NOT NULL,
    deleted_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_mod_memories_lamport_rev ON mod_memories(lamport_rev);
  CREATE INDEX IF NOT EXISTS idx_mod_memory_tombstones_lamport_rev ON mod_memory_tombstones(lamport_rev);
`;

export const MOD_MEMORY_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'mod_memory_v1_baseline',
    checksumSource: `${MOD_MEMORY_V1_DDL}\n-- additive-v1:mod_memories,mod_memory_consolidation_proposals\n${MOD_MEMORY_V1_INDEXES}`,
    up(db: Database): void {
      db.exec(MOD_MEMORY_V1_DDL);
      const cols = new Set(db.query<{ name: string }, []>('PRAGMA table_info(mod_memories)').all().map((c) => c.name));
      for (const [col, def] of MEMORY_ADDITIVE_COLS) {
        if (!cols.has(col)) db.exec(`ALTER TABLE mod_memories ADD COLUMN ${col} ${def}`);
      }
      const propCols = new Set(
        db.query<{ name: string }, []>('PRAGMA table_info(mod_memory_consolidation_proposals)').all().map((c) => c.name),
      );
      for (const [col, def] of PROPOSAL_ADDITIVE_COLS) {
        if (!propCols.has(col)) db.exec(`ALTER TABLE mod_memory_consolidation_proposals ADD COLUMN ${col} ${def}`);
      }
      db.exec(MOD_MEMORY_V1_INDEXES);
    },
  },
  {
    version: 2,
    name: 'mod_memory_v2_replication',
    checksumSource: `${MOD_MEMORY_V2_REPLICATION_DDL}\n-- additive-v2:origin_node_id,lamport_rev`,
    up(db: Database): void {
      const cols = new Set(db.query<{ name: string }, []>('PRAGMA table_info(mod_memories)').all().map((c) => c.name));
      if (!cols.has('origin_node_id')) {
        db.exec('ALTER TABLE mod_memories ADD COLUMN origin_node_id TEXT');
      }
      if (!cols.has('lamport_rev')) {
        db.exec('ALTER TABLE mod_memories ADD COLUMN lamport_rev INTEGER NOT NULL DEFAULT 0');
      }
      db.exec(MOD_MEMORY_V2_REPLICATION_DDL);
    },
  },
];
