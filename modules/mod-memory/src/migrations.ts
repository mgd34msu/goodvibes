import type { Database } from 'bun:sqlite';
import { MOD_MEMORIES_DDL } from '@goodvibes/contracts';
import { runStatements, type SchemaMigrationSpec } from '@goodvibes/kernel';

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

/**
 * What the user saved from their own devices and machines is the user's, not outside text: the
 * writer becomes the owner and the device entries leave the provenance list.
 */
const MOD_MEMORY_V4_OWN_DEVICE_WRITERS_SQL = `
  UPDATE mod_memories SET written_by = 'owner' WHERE written_by GLOB 'device:*';
  UPDATE mod_memories SET provenance_json = (
      SELECT json_group_array(entry.value) FROM json_each(mod_memories.provenance_json) AS entry
      WHERE entry.value NOT GLOB 'device:*'
    )
    WHERE json_valid(provenance_json) AND provenance_json LIKE '%"device:%';
`;

/**
 * What the consolidation has already compared by meaning, so that each run goes on where the one before ended: the memories
 * compared with all those like them, and every pair the decision model has judged. Both count for the text as it was then.
 */
const MOD_MEMORY_V6_COMPARED_DDL = `
  CREATE TABLE IF NOT EXISTS mod_memory_compared (
    record_id TEXT PRIMARY KEY,
    revision TEXT NOT NULL,
    space_id TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mod_memory_compared_pairs (
    first_id TEXT NOT NULL,
    second_id TEXT NOT NULL,
    first_revision TEXT NOT NULL,
    second_revision TEXT NOT NULL,
    PRIMARY KEY (first_id, second_id)
  );
  ALTER TABLE mod_memory_consolidation_runs ADD COLUMN compared INTEGER;
  ALTER TABLE mod_memory_consolidation_runs ADD COLUMN to_compare INTEGER;
  ALTER TABLE mod_memory_consolidation_runs ADD COLUMN problem TEXT;
`;

/** A memory had one vector, made from the first 2,000 characters of its text. One with several pieces gets its vectors anew. */
const MOD_MEMORY_V7_PIECES_SQL = `
  CREATE TABLE mod_memory_vectors_by_piece (
    record_id TEXT NOT NULL REFERENCES mod_memories(id) ON DELETE CASCADE,
    piece INTEGER NOT NULL,
    embedding BLOB NOT NULL,
    space_id TEXT NOT NULL,
    source_revision TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (record_id, piece)
  );
  INSERT INTO mod_memory_vectors_by_piece (record_id, piece, embedding, space_id, source_revision, updated_at)
    SELECT v.record_id, 0, v.embedding, v.space_id, v.source_revision, v.updated_at
    FROM mod_memory_vectors v JOIN mod_memories m ON m.id = v.record_id
    WHERE LENGTH(CAST(m.content AS BLOB)) <= 800;
  DROP TABLE mod_memory_vectors;
  ALTER TABLE mod_memory_vectors_by_piece RENAME TO mod_memory_vectors;
`;

/** Why a memory is marked as out of date that the answers have never used. */
export const NEVER_USED = 'Never referenced across 5+ assessed turns';

/**
 * Memories counted as unused also when nobody could tell it, as with those in Chinese. They come back, and whether they
 * are used is found out anew. One that is suggested for its age is suggested again by the next run.
 */
const MOD_MEMORY_V8_UNUSED_SQL = `
  DELETE FROM mod_memory_consolidation_proposals
    WHERE status = 'pending' AND kind = 'stale' AND primary_id IN (SELECT id FROM mod_memories WHERE referenced_count = 0 AND assessed_count > 0);
  UPDATE mod_memories SET review_state = 'fresh', stale_reason = NULL
    WHERE review_state = 'stale' AND stale_reason = '${NEVER_USED}';
  UPDATE mod_memories SET assessed_count = 0 WHERE referenced_count = 0 AND assessed_count > 0;
`;

/**
 * A suggestion holds for the memories as they were when it was made, so it goes when one of them has another text or another
 * place, or is gone, and one about an old memory also when the user has looked at it. The next run suggests what still holds.
 */
const MOD_MEMORY_V9_SUGGESTIONS_SQL = `
  DELETE FROM mod_memory_consolidation_proposals
    WHERE status = 'pending' AND (
      primary_id NOT IN (SELECT id FROM mod_memories)
      OR (secondary_id IS NOT NULL AND secondary_id NOT IN (SELECT id FROM mod_memories))
      OR (
        EXISTS (
          SELECT 1 FROM mod_memories m
          WHERE m.id IN (primary_id, secondary_id) AND m.updated_at > mod_memory_consolidation_proposals.created_at
        )
        -- What the decision model said of two texts is not asked again, so it goes only when one of them is another
        AND NOT EXISTS (
          SELECT 1 FROM mod_memory_compared_pairs p
          JOIN mod_memories a ON a.id = p.first_id AND a.revision = p.first_revision
          JOIN mod_memories b ON b.id = p.second_id AND b.revision = p.second_revision
          WHERE (p.first_id = primary_id AND p.second_id = secondary_id) OR (p.first_id = secondary_id AND p.second_id = primary_id)
        )
      )
    );
  CREATE TRIGGER mod_memories_changed AFTER UPDATE OF title, content, scope, scope_id, updated_at ON mod_memories BEGIN
    DELETE FROM mod_memory_consolidation_proposals
      WHERE status = 'pending' AND (
        (kind = 'stale' AND primary_id = new.id AND new.updated_at != old.updated_at)
        OR (
          new.id IN (primary_id, secondary_id)
          AND (new.title, new.content, new.scope, new.scope_id) IS NOT (old.title, old.content, old.scope, old.scope_id)
        )
      );
  END;
  -- Its text can become the one from before again, and in another place there are others to compare it with
  CREATE TRIGGER mod_memories_to_compare AFTER UPDATE OF title, content, scope, scope_id ON mod_memories
    WHEN (new.title, new.content, new.scope, new.scope_id) IS NOT (old.title, old.content, old.scope, old.scope_id) BEGIN
    DELETE FROM mod_memory_compared WHERE record_id = new.id;
    DELETE FROM mod_memory_compared_pairs WHERE new.id IN (first_id, second_id);
  END;
  CREATE TRIGGER mod_memories_gone AFTER DELETE ON mod_memories BEGIN
    DELETE FROM mod_memory_consolidation_proposals WHERE status = 'pending' AND old.id IN (primary_id, secondary_id);
  END;
`;

/** A run never merged or archived a memory. What it counted as archived are those it marked as out of date. */
const MOD_MEMORY_V10_RUNS_SQL = `
  ALTER TABLE mod_memory_consolidation_runs DROP COLUMN merged;
  ALTER TABLE mod_memory_consolidation_runs RENAME COLUMN archived TO out_of_date;
`;

/** What was kept to send memories to other machines, which was never done. A mark stayed of every memory that was deleted. */
const MOD_MEMORY_V11_NOT_SENT_SQL = `
  DROP TABLE IF EXISTS mod_memory_tombstones;
  DROP INDEX IF EXISTS idx_mod_memories_lamport_rev;
  ALTER TABLE mod_memories DROP COLUMN origin_node_id;
  ALTER TABLE mod_memories DROP COLUMN lamport_rev;
  DELETE FROM mod_memory_meta WHERE key = 'replication_lamport_clock';
`;

export const MOD_MEMORY_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'mod_memory_v1_baseline',
    checksumSource: `${MOD_MEMORY_V1_DDL}\n-- additive-v1:mod_memories,mod_memory_consolidation_proposals\n${MOD_MEMORY_V1_INDEXES}`,
    up(db: Database): void {
      runStatements(db, MOD_MEMORY_V1_DDL);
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
      runStatements(db, MOD_MEMORY_V1_INDEXES);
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
      runStatements(db, MOD_MEMORY_V2_REPLICATION_DDL);
    },
  },
  {
    version: 3,
    name: 'mod_memory_v3_lamport_backfill',
    checksumSource: 'RECREATE mod_memories_au ON (title, content, tags_json) AND BACKFILL mod_memories.lamport_rev > 0 FOR scope IN (global, project) AND sync mod_memory_meta.replication_lamport_clock',
    up(db: Database): void {
      // Narrow the FTS5 update trigger to indexed text columns so metadata/lamport_rev
      // updates never touch an out-of-sync external-content FTS5 index on upgraded DBs.
      runStatements(db, `
        DROP TRIGGER IF EXISTS mod_memories_au;
        CREATE TRIGGER IF NOT EXISTS mod_memories_au AFTER UPDATE OF title, content, tags_json ON mod_memories BEGIN
          INSERT INTO mod_memories_fts(mod_memories_fts, rowid, title, content, tags_json) VALUES ('delete', old.rowid, old.title, old.content, old.tags_json);
          INSERT INTO mod_memories_fts(rowid, title, content, tags_json) VALUES (new.rowid, new.title, new.content, new.tags_json);
        END;
      `);
      const metaRow = db
        .query<{ value: string }, []>("SELECT value FROM mod_memory_meta WHERE key = 'replication_lamport_clock'")
        .get();
      const metaClock = metaRow ? Number(metaRow.value) : 0;
      const maxMem = db.query<{ m: number | null }, []>('SELECT MAX(lamport_rev) AS m FROM mod_memories').get()?.m ?? 0;
      const maxTomb = db
        .query<{ m: number | null }, []>('SELECT MAX(lamport_rev) AS m FROM mod_memory_tombstones')
        .get()?.m ?? 0;
      let clock = Math.max(
        Number.isSafeInteger(metaClock) && metaClock >= 0 ? metaClock : 0,
        Number.isSafeInteger(maxMem) && maxMem >= 0 ? maxMem : 0,
        Number.isSafeInteger(maxTomb) && maxTomb >= 0 ? maxTomb : 0,
      );

      const legacyRows = db
        .query<{ id: string }, []>(
          "SELECT id FROM mod_memories WHERE scope IN ('global', 'project') AND lamport_rev = 0 ORDER BY updated_at ASC, id ASC",
        )
        .all();
      if (legacyRows.length > 0) {
        const updateStmt = db.query('UPDATE mod_memories SET lamport_rev = ? WHERE id = ?');
        for (const row of legacyRows) {
          clock += 1;
          updateStmt.run(clock, row.id);
        }
        db.query(
          `INSERT INTO mod_memory_meta (key, value) VALUES ('replication_lamport_clock', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        ).run(String(clock));
      }
    },
  },
  {
    version: 4,
    name: 'mod_memory_v4_own_device_writers',
    checksumSource: MOD_MEMORY_V4_OWN_DEVICE_WRITERS_SQL,
    up(db: Database): void {
      runStatements(db, MOD_MEMORY_V4_OWN_DEVICE_WRITERS_SQL);
    },
  },
  {
    // 4.4.0 took the fourth update for done when a statement of it had failed.
    version: 5,
    name: 'mod_memory_v5_own_device_writers_again',
    checksumSource: MOD_MEMORY_V4_OWN_DEVICE_WRITERS_SQL,
    up(db: Database): void {
      runStatements(db, MOD_MEMORY_V4_OWN_DEVICE_WRITERS_SQL);
    },
  },
  {
    version: 6,
    name: 'mod_memory_v6_compared',
    checksumSource: MOD_MEMORY_V6_COMPARED_DDL,
    up(db: Database): void {
      runStatements(db, MOD_MEMORY_V6_COMPARED_DDL);
    },
  },
  {
    version: 7,
    name: 'mod_memory_v7_vectors_of_pieces',
    checksumSource: MOD_MEMORY_V7_PIECES_SQL,
    up(db: Database): void {
      runStatements(db, MOD_MEMORY_V7_PIECES_SQL);
    },
  },
  {
    version: 8,
    name: 'mod_memory_v8_unused',
    checksumSource: MOD_MEMORY_V8_UNUSED_SQL,
    up(db: Database): void {
      runStatements(db, MOD_MEMORY_V8_UNUSED_SQL);
    },
  },
  {
    version: 9,
    name: 'mod_memory_v9_suggestions_that_hold',
    checksumSource: MOD_MEMORY_V9_SUGGESTIONS_SQL,
    up(db: Database): void {
      runStatements(db, MOD_MEMORY_V9_SUGGESTIONS_SQL);
    },
  },
  {
    version: 10,
    name: 'mod_memory_v10_runs_as_they_are',
    checksumSource: MOD_MEMORY_V10_RUNS_SQL,
    up(db: Database): void {
      runStatements(db, MOD_MEMORY_V10_RUNS_SQL);
    },
  },
  {
    version: 11,
    name: 'mod_memory_v11_not_sent',
    checksumSource: MOD_MEMORY_V11_NOT_SENT_SQL,
    up(db: Database): void {
      runStatements(db, MOD_MEMORY_V11_NOT_SENT_SQL);
    },
  },
];
