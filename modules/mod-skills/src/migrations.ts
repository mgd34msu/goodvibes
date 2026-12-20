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
];
