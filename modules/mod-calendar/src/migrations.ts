import type { Database } from 'bun:sqlite';
import { MOD_CALENDAR_EVENTS_DDL } from '@goodvibes/contracts';
import type { SchemaMigrationSpec } from '@goodvibes/kernel';

const MOD_CALENDAR_V1_DDL = `
  ${MOD_CALENDAR_EVENTS_DDL}
  CREATE INDEX IF NOT EXISTS idx_calendar_start ON mod_calendar_events(start_ms);
`;

const MOD_CALENDAR_ADDITIVE_COLUMNS: readonly (readonly [string, string])[] = [
  ['rrule', 'TEXT'],
  ['time_zone', 'TEXT'],
  ['exdates_json', 'TEXT'],
  ['rdates_json', 'TEXT'],
  ['recurrence_id', 'TEXT'],
  ['organizer', 'TEXT'],
  ['attendees_json', 'TEXT'],
  ['etag', 'TEXT'],
  ['remote_href', 'TEXT'],
  ['remote_uid', 'TEXT'],
  ['account_id', 'TEXT'],
  ['untrusted_external', 'INTEGER DEFAULT 0'],
];

export const MOD_CALENDAR_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'mod_calendar_v1_baseline',
    checksumSource: `${MOD_CALENDAR_V1_DDL}\n-- additive-v1:${MOD_CALENDAR_ADDITIVE_COLUMNS.map(([c]) => c).join(',')}`,
    up(db: Database): void {
      db.exec(MOD_CALENDAR_V1_DDL);
      const cols = new Set(
        db.query<{ name: string }, []>('PRAGMA table_info(mod_calendar_events)').all().map((c) => c.name),
      );
      for (const [col, def] of MOD_CALENDAR_ADDITIVE_COLUMNS) {
        if (!cols.has(col)) db.exec(`ALTER TABLE mod_calendar_events ADD COLUMN ${col} ${def}`);
      }
    },
  },
];
