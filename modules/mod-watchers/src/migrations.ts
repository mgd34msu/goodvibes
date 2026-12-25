import type { Database } from 'bun:sqlite';
import { MOD_WATCHERS_DDL } from '@goodvibes/contracts';
import type { SchemaMigrationSpec } from '@goodvibes/kernel';

const WATCHER_ADDITIVE_COLS: readonly (readonly [string, string])[] = [
  ['kind', "TEXT NOT NULL DEFAULT 'file'"],
  ['glob_pattern', 'TEXT'],
  ['recursive', 'INTEGER NOT NULL DEFAULT 1'],
  ['debounce_ms', 'INTEGER NOT NULL DEFAULT 100'],
  ['state', "TEXT NOT NULL DEFAULT 'running'"],
  ['last_event_at', 'INTEGER'],
  ['last_error', 'TEXT'],
];

export const MOD_WATCHERS_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'mod_watchers_v1_baseline',
    checksumSource: `${MOD_WATCHERS_DDL}\n-- additive-v1:${WATCHER_ADDITIVE_COLS.map(([c]) => c).join(',')}`,
    up(db: Database): void {
      db.exec(MOD_WATCHERS_DDL);
      const cols = new Set(db.query<{ name: string }, []>('PRAGMA table_info(mod_watchers)').all().map((c) => c.name));
      for (const [col, def] of WATCHER_ADDITIVE_COLS) {
        if (!cols.has(col)) db.exec(`ALTER TABLE mod_watchers ADD COLUMN ${col} ${def}`);
      }
    },
  },
  {
    version: 2,
    name: 'mod_watchers_v2_project',
    checksumSource: 'ALTER TABLE mod_watchers ADD COLUMN project_id TEXT;',
    up(db: Database): void {
      const cols = new Set(db.query<{ name: string }, []>('PRAGMA table_info(mod_watchers)').all().map((c) => c.name));
      if (!cols.has('project_id')) db.exec('ALTER TABLE mod_watchers ADD COLUMN project_id TEXT');
    },
  },
];
