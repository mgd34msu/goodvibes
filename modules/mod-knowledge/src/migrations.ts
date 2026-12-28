import type { Database } from 'bun:sqlite';
import { MOD_KNOWLEDGE_EDGES_DDL, MOD_KNOWLEDGE_NODES_DDL } from '@goodvibes/contracts';
import { runStatements, type SchemaMigrationSpec } from '@goodvibes/kernel';
import { normalizeAlias } from './alias.ts';

const MOD_KNOWLEDGE_V1_DDL = `
  ${MOD_KNOWLEDGE_NODES_DDL}
  ${MOD_KNOWLEDGE_EDGES_DDL}
  CREATE TABLE IF NOT EXISTS mod_knowledge_vectors (
    node_id TEXT PRIMARY KEY REFERENCES mod_knowledge_nodes(id) ON DELETE CASCADE,
    embedding BLOB NOT NULL,
    space_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mod_knowledge_aliases (
    alias_norm TEXT NOT NULL,
    space TEXT NOT NULL,
    canonical_node_id TEXT NOT NULL REFERENCES mod_knowledge_nodes(id) ON DELETE CASCADE,
    alias_display TEXT NOT NULL,
    confidence REAL NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (space, alias_norm)
  );
  CREATE TABLE IF NOT EXISTS mod_knowledge_work_plan_tasks (
    space_id TEXT NOT NULL,
    work_plan_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    record_id TEXT NOT NULL UNIQUE,
    revision INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    status TEXT,
    sort_order REAL,
    written_by TEXT,
    task_json TEXT,
    PRIMARY KEY (space_id, work_plan_id, task_id)
  );
  CREATE INDEX IF NOT EXISTS idx_knowledge_edges_from ON mod_knowledge_edges(from_id);
  CREATE INDEX IF NOT EXISTS idx_knowledge_edges_to ON mod_knowledge_edges(to_id);
  CREATE INDEX IF NOT EXISTS idx_knowledge_wp_rev ON mod_knowledge_work_plan_tasks(space_id, work_plan_id, revision);
  CREATE TABLE IF NOT EXISTS mod_knowledge_work_plan_meta (
    space_id TEXT NOT NULL,
    work_plan_id TEXT NOT NULL,
    last_revision INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (space_id, work_plan_id)
  );
  CREATE TABLE IF NOT EXISTS mod_knowledge_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_knowledge_wp_sort ON mod_knowledge_work_plan_tasks(space_id, work_plan_id, sort_order);
  CREATE INDEX IF NOT EXISTS idx_knowledge_wp_status ON mod_knowledge_work_plan_tasks(space_id, work_plan_id, status, updated_at);
  CREATE VIRTUAL TABLE IF NOT EXISTS mod_knowledge_fts USING fts5(
    title,
    body,
    slug,
    content='mod_knowledge_nodes',
    content_rowid='rowid'
  );
  CREATE TRIGGER IF NOT EXISTS mod_knowledge_ai AFTER INSERT ON mod_knowledge_nodes BEGIN
    INSERT INTO mod_knowledge_fts(rowid, title, body, slug) VALUES (new.rowid, new.title, new.body, new.slug);
  END;
  CREATE TRIGGER IF NOT EXISTS mod_knowledge_ad AFTER DELETE ON mod_knowledge_nodes BEGIN
    INSERT INTO mod_knowledge_fts(mod_knowledge_fts, rowid, title, body, slug) VALUES ('delete', old.rowid, old.title, old.body, old.slug);
  END;
  CREATE TRIGGER IF NOT EXISTS mod_knowledge_au AFTER UPDATE ON mod_knowledge_nodes BEGIN
    INSERT INTO mod_knowledge_fts(mod_knowledge_fts, rowid, title, body, slug) VALUES ('delete', old.rowid, old.title, old.body, old.slug);
    INSERT INTO mod_knowledge_fts(rowid, title, body, slug) VALUES (new.rowid, new.title, new.body, new.slug);
  END;
`;

const MOD_KNOWLEDGE_V1_INDEXES = `
  CREATE INDEX IF NOT EXISTS idx_mod_knowledge_nodes_space ON mod_knowledge_nodes(space, updated_at);
  CREATE INDEX IF NOT EXISTS idx_mod_knowledge_nodes_updated_at ON mod_knowledge_nodes(updated_at);
  CREATE INDEX IF NOT EXISTS idx_mod_knowledge_aliases_node ON mod_knowledge_aliases(canonical_node_id);
`;

/** What the user saved from their own devices and machines is the user's, not outside text. */
const MOD_KNOWLEDGE_V2_OWN_DEVICE_WRITERS_SQL = `
  UPDATE mod_knowledge_nodes SET written_by = 'owner' WHERE written_by GLOB 'device:*';
  UPDATE mod_knowledge_work_plan_tasks SET written_by = 'owner' WHERE written_by GLOB 'device:*';
`;

function giveOwnersTheirNotes(db: Database): void {
  // SQLite refuses to change a note that an empty search index does not know.
  const counts = db.query<{ notes: number; indexed: number }, []>(
    'SELECT (SELECT COUNT(*) FROM mod_knowledge_nodes) AS notes, (SELECT COUNT(*) FROM mod_knowledge_fts_docsize) AS indexed',
  ).get()!;
  if (counts.notes !== counts.indexed) db.exec("INSERT INTO mod_knowledge_fts(mod_knowledge_fts) VALUES ('rebuild')");
  runStatements(db, MOD_KNOWLEDGE_V2_OWN_DEVICE_WRITERS_SQL);
}

const ALIAS_ROWS_SQL = 'SELECT alias_norm, space, alias_display FROM mod_knowledge_aliases ORDER BY created_at, rowid';
const RENAME_ALIAS_SQL = 'UPDATE OR REPLACE mod_knowledge_aliases SET alias_norm = ? WHERE space = ? AND alias_norm = ?';

/** The aliases as they were typed stay; what they are found by is worked out anew. */
function findAliasesByTheirName(db: Database): void {
  const rename = db.query<undefined, [string, string, string]>(RENAME_ALIAS_SQL);
  for (const row of db.query<{ alias_norm: string; space: string; alias_display: string }, []>(ALIAS_ROWS_SQL).all()) {
    const norm = normalizeAlias(row.alias_display);
    if (norm && norm !== row.alias_norm) rename.run(norm, row.space, row.alias_norm);
  }
}

/** An entry had one vector, made from the first 2,000 characters of its text. One with several pieces gets its vectors anew. */
const MOD_KNOWLEDGE_V6_PIECES_SQL = `
  CREATE TABLE mod_knowledge_vectors_by_piece (
    node_id TEXT NOT NULL REFERENCES mod_knowledge_nodes(id) ON DELETE CASCADE,
    piece INTEGER NOT NULL,
    embedding BLOB NOT NULL,
    space_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (node_id, piece)
  );
  INSERT INTO mod_knowledge_vectors_by_piece (node_id, piece, embedding, space_id, revision, updated_at)
    SELECT v.node_id, 0, v.embedding, v.space_id, v.revision, v.updated_at
    FROM mod_knowledge_vectors v JOIN mod_knowledge_nodes k ON k.id = v.node_id
    WHERE LENGTH(CAST(k.body AS BLOB)) <= 800;
  DROP TABLE mod_knowledge_vectors;
  ALTER TABLE mod_knowledge_vectors_by_piece RENAME TO mod_knowledge_vectors;
`;

export const MOD_KNOWLEDGE_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'mod_knowledge_v1_baseline',
    checksumSource: `${MOD_KNOWLEDGE_V1_DDL}\n-- additive-v1:written_by\n${MOD_KNOWLEDGE_V1_INDEXES}`,
    up(db: Database): void {
      runStatements(db, MOD_KNOWLEDGE_V1_DDL);
      const cols = new Set(db.query<{ name: string }, []>('PRAGMA table_info(mod_knowledge_nodes)').all().map((c) => c.name));
      if (!cols.has('written_by')) {
        db.exec('ALTER TABLE mod_knowledge_nodes ADD COLUMN written_by TEXT');
      }
      const wpCols = new Set(
        db.query<{ name: string }, []>('PRAGMA table_info(mod_knowledge_work_plan_tasks)').all().map((c) => c.name),
      );
      if (!wpCols.has('written_by')) {
        db.exec('ALTER TABLE mod_knowledge_work_plan_tasks ADD COLUMN written_by TEXT');
      }
      runStatements(db, MOD_KNOWLEDGE_V1_INDEXES);
    },
  },
  {
    version: 2,
    name: 'mod_knowledge_v2_own_device_writers',
    checksumSource: MOD_KNOWLEDGE_V2_OWN_DEVICE_WRITERS_SQL,
    up: giveOwnersTheirNotes,
  },
  {
    // Up to 4.4.0 only a to z and the digits 0 to 9 of an alias counted: "Café Müller" was stored as "caf m ller".
    version: 3,
    name: 'mod_knowledge_v3_aliases_in_every_language',
    checksumSource: `alias_norm := letters and digits of any language in alias_display; newest wins\n${ALIAS_ROWS_SQL}\n${RENAME_ALIAS_SQL}`,
    up: findAliasesByTheirName,
  },
  {
    // "C++" and "C#" were stored as "c".
    version: 4,
    name: 'mod_knowledge_v4_signs_in_aliases',
    checksumSource: `alias_norm := the words of alias_display with their signs; newest wins\n${ALIAS_ROWS_SQL}\n${RENAME_ALIAS_SQL}`,
    up: findAliasesByTheirName,
  },
  {
    // 4.4.0 took the second update for done when a statement of it had failed.
    version: 5,
    name: 'mod_knowledge_v5_own_device_writers_again',
    checksumSource: MOD_KNOWLEDGE_V2_OWN_DEVICE_WRITERS_SQL,
    up: giveOwnersTheirNotes,
  },
  {
    version: 6,
    name: 'mod_knowledge_v6_vectors_of_pieces',
    checksumSource: MOD_KNOWLEDGE_V6_PIECES_SQL,
    up(db: Database): void {
      runStatements(db, MOD_KNOWLEDGE_V6_PIECES_SQL);
    },
  },
];
