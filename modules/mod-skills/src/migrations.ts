import type { Database } from 'bun:sqlite';
import { MOD_SKILLS_DDL } from '@goodvibes/contracts';
import { rebuildTableSafely, runStatements, type SchemaMigrationSpec } from '@goodvibes/kernel';
import { hashOfText } from './instructions.ts';
import { formerSkillIdOf, skillIdOf } from './skill-id.ts';
import { projectOfSkillsFolder } from './skill-project.ts';

const MOD_SKILLS_V1_DDL = `
  ${MOD_SKILLS_DDL}
  CREATE TABLE IF NOT EXISTS mod_skill_bundles (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    source_url TEXT,
    installed_at INTEGER NOT NULL
  );
`;

const MOD_SKILLS_V2_PROPOSALS_DDL = `
  CREATE TABLE IF NOT EXISTS mod_skill_proposals (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    body TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'proposed',
    source_session_id TEXT NOT NULL,
    source_turn_id TEXT,
    source_exposed INTEGER NOT NULL DEFAULT 0,
    source_tainted INTEGER NOT NULL DEFAULT 0,
    requires_owner_review INTEGER NOT NULL DEFAULT 1,
    promoted_skill_id TEXT,
    reviewed_by TEXT,
    review_reason TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_skill_proposals_status
    ON mod_skill_proposals(status, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_skill_proposals_session
    ON mod_skill_proposals(source_session_id, created_at DESC);
`;

const MOD_SKILLS_V3_PROMOTE_DISK_DRAFTS_SQL = `
  UPDATE mod_skills
  SET review_state = 'approved'
  WHERE review_state = 'draft'
    AND (
      source_tier IN ('workspace', 'user', 'builtin')
      OR (
        source_tier IS NULL
        AND root_dir IS NOT NULL
        AND source_path IS NOT NULL
        AND source_path NOT LIKE 'db://%'
      )
    );
`;

const SKILL_ADDITIVE_COLS: readonly (readonly [string, string])[] = [
  ['root_dir', 'TEXT'],
  ['source_tier', 'TEXT'],
  ['enabled', 'INTEGER NOT NULL DEFAULT 1'],
  ['review_state', "TEXT NOT NULL DEFAULT 'draft'"],
  ['triggers_json', "TEXT NOT NULL DEFAULT '[]'"],
  ['tags_json', "TEXT NOT NULL DEFAULT '[]'"],
  ['requires_env_json', "TEXT NOT NULL DEFAULT '[]'"],
  ['requires_cmds_json', "TEXT NOT NULL DEFAULT '[]'"],
];

const V4_COLS = `id, name, description, body, source_path, root_dir, source_tier, updated_at, enabled, review_state,
  triggers_json, tags_json, requires_env_json, requires_cmds_json`;

const MOD_SKILLS_V4_TABLE_SQL = `
  CREATE TABLE mod_skills_by_project (
    project TEXT NOT NULL DEFAULT '',
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    body TEXT NOT NULL,
    source_path TEXT,
    root_dir TEXT,
    source_tier TEXT,
    updated_at INTEGER NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    review_state TEXT NOT NULL DEFAULT 'draft',
    triggers_json TEXT NOT NULL DEFAULT '[]',
    tags_json TEXT NOT NULL DEFAULT '[]',
    requires_env_json TEXT NOT NULL DEFAULT '[]',
    requires_cmds_json TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY (project, id)
  );
`;

const MOD_SKILLS_V4_COPY_SQL = `INSERT INTO mod_skills_by_project (${V4_COLS}) SELECT ${V4_COLS} FROM mod_skills;`;

const MOD_SKILLS_V5_CHOICES_SQL = `
  CREATE TABLE IF NOT EXISTS mod_skill_choices (
    id TEXT PRIMARY KEY,
    plugin TEXT NOT NULL,
    enabled INTEGER,
    review_state TEXT,
    is_deleted INTEGER NOT NULL DEFAULT 0
  );
`;

/** False in a new database, whose tables for the history are made afterwards. */
function hasHistory(db: Database): boolean {
  return db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mod_skill_ledger'").get() !== null;
}

/** Deletes the texts that no entry needs. Of a skill file only those before and after its last change are kept. */
export const FORGET_SKILL_TEXTS_SQL = `
  WITH needed AS (
    SELECT prev_sha256, next_sha256 FROM mod_skill_ledger
    WHERE COALESCE(source_tier, 'db') = 'db'
      OR seq IN (SELECT MAX(seq) FROM mod_skill_ledger WHERE COALESCE(source_tier, 'db') != 'db' GROUP BY skill_id, source_path)
  )
  DELETE FROM mod_skill_blobs WHERE sha256 NOT IN (
    SELECT prev_sha256 FROM needed WHERE prev_sha256 IS NOT NULL
    UNION SELECT next_sha256 FROM needed WHERE next_sha256 IS NOT NULL
  );
`;

/**
 * The skill was deleted with its last entry of this kind. What came after it belongs to another one with the same name, as does
 * what stands there about a skill file of a project.
 */
const MOD_SKILLS_V6_DELETED_SQL = `
  DELETE FROM mod_skill_ledger WHERE COALESCE(source_tier, 'db') != 'workspace' AND seq <= (
    SELECT MAX(gone.seq) FROM mod_skill_ledger AS gone
    WHERE gone.skill_id = mod_skill_ledger.skill_id AND gone.next_sha256 IS NULL AND COALESCE(gone.source_tier, 'db') = 'db'
  );
`;

/** An earlier text of a plugin's skill that the user went back to, and the hash of the plugin's text at that time. */
const MOD_SKILLS_V7_EARLIER_SQL = `
  ALTER TABLE mod_skill_choices ADD COLUMN earlier_body TEXT;
  ALTER TABLE mod_skill_choices ADD COLUMN instead_of TEXT;
`;

/** What was taken or turned down isn't proposed again, and its text isn't kept. */
const MOD_SKILLS_V9_PROPOSED_ONCE_SQL = `
  ALTER TABLE mod_skill_proposals ADD COLUMN text_hash TEXT;
  ALTER TABLE mod_skill_proposals DROP COLUMN review_reason;
  CREATE INDEX idx_skill_proposals_text ON mod_skill_proposals(text_hash);
  CREATE TABLE mod_skill_settled_texts (text_hash TEXT PRIMARY KEY);
`;
const MOD_SKILLS_V9_SETTLE_SQL = `
  INSERT OR IGNORE INTO mod_skill_settled_texts SELECT text_hash FROM mod_skill_proposals WHERE status != 'proposed';
  UPDATE mod_skill_proposals SET body = '' WHERE status != 'proposed';
  DELETE FROM mod_skill_proposals WHERE status = 'proposed' AND (
    text_hash IN (SELECT text_hash FROM mod_skill_settled_texts)
    OR EXISTS (
      SELECT 1 FROM mod_skill_proposals AS newer
      WHERE newer.text_hash = mod_skill_proposals.text_hash AND newer.status = 'proposed' AND newer.rowid > mod_skill_proposals.rowid
    )
  );
`;

export const MOD_SKILLS_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'mod_skills_v1_baseline',
    checksumSource: `${MOD_SKILLS_V1_DDL}\n-- additive-v1:${SKILL_ADDITIVE_COLS.map(([c]) => c).join(',')}`,
    up(db: Database): void {
      runStatements(db, MOD_SKILLS_V1_DDL);
      const cols = new Set(db.query<{ name: string }, []>('PRAGMA table_info(mod_skills)').all().map((c) => c.name));
      for (const [col, def] of SKILL_ADDITIVE_COLS) {
        if (!cols.has(col)) db.exec(`ALTER TABLE mod_skills ADD COLUMN ${col} ${def}`);
      }
    },
  },
  {
    version: 2,
    name: 'mod_skills_v2_skill_proposals',
    checksumSource: MOD_SKILLS_V2_PROPOSALS_DDL,
    up(db: Database): void {
      runStatements(db, MOD_SKILLS_V2_PROPOSALS_DDL);
    },
  },
  {
    version: 3,
    name: 'mod_skills_v3_promote_disk_drafts',
    checksumSource: MOD_SKILLS_V3_PROMOTE_DISK_DRAFTS_SQL,
    up(db: Database): void {
      runStatements(db, MOD_SKILLS_V3_PROMOTE_DISK_DRAFTS_SQL);
    },
  },
  {
    version: 4,
    name: 'mod_skills_v4_by_project',
    checksumSource: `${MOD_SKILLS_V4_TABLE_SQL}\n${MOD_SKILLS_V4_COPY_SQL}`,
    up(db: Database): void {
      const cols = db.query<{ name: string }, []>('PRAGMA table_info(mod_skills)').all().map((c) => c.name);
      if (cols.includes('project')) return;
      rebuildTableSafely(db, {
        tableName: 'mod_skills',
        tempTableName: 'mod_skills_by_project',
        createTempSql: MOD_SKILLS_V4_TABLE_SQL,
        copySql: MOD_SKILLS_V4_COPY_SQL,
      });
      const rows = db.query<{ id: string; root_dir: string }, []>(
        "SELECT id, root_dir FROM mod_skills WHERE root_dir IS NOT NULL AND COALESCE(source_tier, 'workspace') = 'workspace'",
      ).all();
      const hasProjects = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'projects'").get() !== null;
      const projects = hasProjects
        ? db.query<{ path: string }, []>('SELECT path FROM projects').all().map((p) => p.path)
        : [];
      const give = db.query<unknown, [string, string]>('UPDATE mod_skills SET project = ? WHERE id = ?');
      for (const row of rows) give.run(projectOfSkillsFolder(row.root_dir, projects) ?? '', row.id);
    },
  },
  {
    version: 5,
    name: 'mod_skills_v5_choices',
    checksumSource: MOD_SKILLS_V5_CHOICES_SQL,
    up(db: Database): void {
      runStatements(db, MOD_SKILLS_V5_CHOICES_SQL);
    },
  },
  {
    version: 6,
    name: 'mod_skills_v6_deleted_for_good',
    checksumSource: MOD_SKILLS_V6_DELETED_SQL,
    up(db: Database): void {
      if (!hasHistory(db)) return;
      db.exec(MOD_SKILLS_V6_DELETED_SQL);
      db.exec(FORGET_SKILL_TEXTS_SQL);
    },
  },
  {
    version: 7,
    name: 'mod_skills_v7_earlier_texts',
    checksumSource: MOD_SKILLS_V7_EARLIER_SQL,
    up(db: Database): void {
      runStatements(db, MOD_SKILLS_V7_EARLIER_SQL);
    },
  },
  {
    version: 8,
    name: 'mod_skills_v8_ids_in_every_script',
    checksumSource: '-- ids of kept skills with the letters and digits of every script, from their names',
    // A skill file gets its ID at the next look into its folder
    up(db: Database): void {
      const rows = db.query<{ id: string; name: string }, []>("SELECT id, name FROM mod_skills WHERE project = '' AND source_tier = 'db'").all();
      const ids = new Set(db.query<{ id: string }, []>("SELECT id FROM mod_skills WHERE project = ''").all().map(({ id }) => id));
      for (const { id, name } of rows) {
        const newId = skillIdOf(name);
        if (id !== formerSkillIdOf(name) || ids.has(newId)) continue;
        ids.add(newId);
        const [path, newPath] = [`db://mod_skills/${id}`, `db://mod_skills/${newId}`];
        db.query('UPDATE mod_skills SET id = ?, source_path = ? WHERE project = ? AND id = ?').run(newId, newPath, '', id);
        if (hasHistory(db)) db.query('UPDATE mod_skill_ledger SET skill_id = ?, source_path = ? WHERE skill_id = ? AND source_path = ?').run(newId, newPath, id, path);
      }
    },
  },
  {
    version: 9,
    name: 'mod_skills_v9_proposed_once',
    checksumSource: `${MOD_SKILLS_V9_PROPOSED_ONCE_SQL}\n${MOD_SKILLS_V9_SETTLE_SQL}`,
    up(db: Database): void {
      runStatements(db, MOD_SKILLS_V9_PROPOSED_ONCE_SQL);
      const write = db.query<unknown, [string, string]>('UPDATE mod_skill_proposals SET text_hash = ? WHERE id = ?');
      // A reply without a heading got one from the name of the proposal
      for (const { id, body } of db.query<{ id: string; body: string }, []>('SELECT id, body FROM mod_skill_proposals').all()) {
        write.run(hashOfText(body.replace(/^# [a-z0-9-]+\n\n/, '')), id);
      }
      runStatements(db, MOD_SKILLS_V9_SETTLE_SQL);
    },
  },
];
