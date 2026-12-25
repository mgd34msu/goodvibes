import type { Database } from 'bun:sqlite';
import { isTimeZone, MOD_SCHEDULES_DDL } from '@goodvibes/contracts';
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

/** The project a person worked in last at a given moment. Sessions that automation opened do not count. */
const PROJECT_IN_USE_SQL = `
  SELECT project_id FROM (
    SELECT s.project_id AS project_id,
           (SELECT MAX(m.created_at) FROM messages m WHERE m.session_id = s.id AND m.created_at <= ?1) AS used_at
    FROM sessions s JOIN projects p ON p.id = s.project_id
    WHERE s.title NOT GLOB 'Schedule: *' AND s.title NOT GLOB 'Trigger: *' AND s.title NOT GLOB 'Watcher: *'
      AND s.title NOT GLOB 'Workflow: *' AND s.title NOT GLOB 'Workflow tool: *' AND s.title NOT GLOB 'CI failure: *'
  ) WHERE used_at IS NOT NULL ORDER BY used_at DESC LIMIT 1
`;

/** Before the first message anywhere, it is the project that was opened last. */
const PROJECT_OPENED_LAST_SQL = 'SELECT id FROM projects WHERE created_at <= ?1 ORDER BY created_at DESC, rowid DESC LIMIT 1';

const PROFILE_ZONE_SQL = 'SELECT timezone FROM mod_owner_profile WHERE id = 1';

/**
 * Up to 4.4.0 a cron schedule without a time zone went by UTC when the profile had none, and one that had not run yet
 * did not say so. Its times are taken as run up to when it was made.
 */
const SINCE_IN_UTC_SQL = `
  UPDATE mod_schedules
  SET last_fired_slot_key = strftime('%Y-%m-%dT%H:%M', COALESCE(last_fired_utc_ms, last_run_at, created_at - 60000) / 1000, 'unixepoch') || '@UTC'
  WHERE kind = 'cron' AND COALESCE(timezone, '') = '' AND COALESCE(last_fired_slot_key, '') = ''
`;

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
  {
    version: 2,
    name: 'mod_schedules_v2_project',
    checksumSource: `${PROJECT_IN_USE_SQL}\n${PROJECT_OPENED_LAST_SQL}`,
    up(db: Database): void {
      const known = new Set(
        db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name),
      );
      if (!known.has('projects') || !known.has('sessions') || !known.has('messages')) return;
      const projects = db.query<{ id: string }, []>('SELECT id FROM projects LIMIT 2').all();
      const inUse = db.query<{ project_id: string }, [number]>(PROJECT_IN_USE_SQL);
      const opened = db.query<{ id: string }, [number]>(PROJECT_OPENED_LAST_SQL);
      const give = db.query<unknown, [string, string]>('UPDATE mod_schedules SET project_id = ? WHERE id = ?');
      const without = db.query<{ id: string; created_at: number }, []>(
        "SELECT id, created_at FROM mod_schedules WHERE project_id IS NULL OR project_id = ''",
      ).all();
      for (const schedule of without) {
        const projectId = projects.length === 1
          ? projects[0]?.id
          : inUse.get(schedule.created_at)?.project_id ?? opened.get(schedule.created_at)?.id;
        if (projectId) give.run(projectId, schedule.id);
      }
    },
  },
  {
    version: 3,
    name: 'mod_schedules_v3_former_clock',
    checksumSource: `${PROFILE_ZONE_SQL}\n${SINCE_IN_UTC_SQL}`,
    up(db: Database): void {
      const hasProfile = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mod_owner_profile'").get() !== null;
      const zone = hasProfile ? db.query<{ timezone: string | null }, []>(PROFILE_ZONE_SQL).get()?.timezone?.trim() : undefined;
      if (!zone || !isTimeZone(zone)) db.query(SINCE_IN_UTC_SQL).run();
    },
  },
];
