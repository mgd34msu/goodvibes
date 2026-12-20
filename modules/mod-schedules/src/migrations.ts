import type { Database } from 'bun:sqlite';
import { MOD_SCHEDULES_DDL } from '@goodvibes/contracts';
import type { SchemaMigrationSpec } from '@goodvibes/kernel';

const MOD_SCHEDULES_V1_DDL = `
  ${MOD_SCHEDULES_DDL}
  CREATE TABLE IF NOT EXISTS mod_schedule_runs (
    id TEXT PRIMARY KEY,
    schedule_id TEXT NOT NULL,
    ran_at INTEGER NOT NULL,
    status TEXT NOT NULL,
    note TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_schedule_runs_sched ON mod_schedule_runs(schedule_id, ran_at DESC);
`;

const SCHEDULE_ADDITIVE_COLS: readonly (readonly [string, string])[] = [
  ['project_id', 'TEXT'],
  ['kind', "TEXT NOT NULL DEFAULT 'cron'"],
  ['run_at', 'INTEGER'],
  ['interval_ms', 'INTEGER'],
  ['anchor_at', 'INTEGER'],
  ['timezone', 'TEXT'],
  ['overlap_policy', "TEXT NOT NULL DEFAULT 'skip'"],
  ['last_fired_utc_ms', 'INTEGER'],
  ['last_fired_slot_key', 'TEXT'],
];

export const MOD_SCHEDULES_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'mod_schedules_v1_baseline',
    checksumSource: `${MOD_SCHEDULES_V1_DDL}\n-- additive-v1:${SCHEDULE_ADDITIVE_COLS.map(([c]) => c).join(',')}`,
    up(db: Database): void {
      db.exec(MOD_SCHEDULES_V1_DDL);
      const existingCols = new Set(
        db.query<{ name: string }, []>('PRAGMA table_info(mod_schedules)').all().map((c) => c.name),
      );
      for (const [col, def] of SCHEDULE_ADDITIVE_COLS) {
        if (!existingCols.has(col)) db.exec(`ALTER TABLE mod_schedules ADD COLUMN ${col} ${def}`);
      }
    },
  },
];
