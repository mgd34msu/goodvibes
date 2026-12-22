import type { Database } from 'bun:sqlite';
import { MOD_SKILLS_DDL } from '@goodvibes/contracts';
import type { SchemaMigrationSpec } from '@goodvibes/kernel';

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

export const MOD_SKILLS_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'mod_skills_v1_baseline',
    checksumSource: `${MOD_SKILLS_V1_DDL}\n-- additive-v1:${SKILL_ADDITIVE_COLS.map(([c]) => c).join(',')}`,
    up(db: Database): void {
      db.exec(MOD_SKILLS_V1_DDL);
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
      db.exec(MOD_SKILLS_V2_PROPOSALS_DDL);
    },
  },
  {
    version: 3,
    name: 'mod_skills_v3_promote_disk_drafts',
    checksumSource: MOD_SKILLS_V3_PROMOTE_DISK_DRAFTS_SQL,
    up(db: Database): void {
      db.exec(MOD_SKILLS_V3_PROMOTE_DISK_DRAFTS_SQL);
    },
  },
];
