import type { Database } from 'bun:sqlite';
import { MOD_CALENDAR_EVENTS_DDL } from '@goodvibes/contracts';
import { runStatements, type SchemaMigrationSpec } from '@goodvibes/kernel';
import { COPIES_FROM_FILES, keepOneOfEachCopy } from './copies-from-files.ts';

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

const MOD_CALENDAR_V2_COLUMNS: readonly (readonly [string, string])[] = [
  ['all_day', 'INTEGER DEFAULT 0'],
  ['cancelled', 'INTEGER DEFAULT 0'],
  ['series_uid', 'TEXT'],
  ['subscription_id', 'TEXT'],
];

// 4.3.0 stored an all-day event as UTC times: 00:00:00Z to 23:59:59Z, or to the next 00:00:00Z when it came from Outlook.
const MOD_CALENDAR_V2_MARK_ALL_DAY = `
  UPDATE mod_calendar_events SET all_day = 1
   WHERE untrusted_external = 1 AND time_zone IS NULL
     AND start_iso LIKE '%T00:00:00.000Z' AND end_iso LIKE '%T23:59:59.000Z';
  UPDATE mod_calendar_events
     SET all_day = 1, time_zone = NULL, end_ms = end_ms - 1000,
         end_iso = strftime('%Y-%m-%dT%H:%M:%S.000Z', end_ms / 1000 - 1, 'unixepoch')
   WHERE id LIKE 'msgraph\\_%' ESCAPE '\\' AND time_zone = 'UTC' AND end_ms > start_ms
     AND start_iso LIKE '%T00:00:00.000Z' AND end_iso LIKE '%T00:00:00.000Z';
`;

// Feeds that did not change since would answer "not modified" and keep the wrong times they were read with.
const MOD_CALENDAR_READ_FEEDS_AGAIN = 'UPDATE mod_calendar_subscriptions SET etag = NULL';

// 4.3.0 kept the events of a feed or an account that was removed. A feed's events were all in the calendar "sub_<feed>".
const MOD_CALENDAR_V2_FEED_EVENTS = `
  UPDATE mod_calendar_events
     SET subscription_id = (SELECT s.id FROM mod_calendar_subscriptions s WHERE s.calendar_id = mod_calendar_events.calendar_id)
   WHERE calendar_id LIKE 'sub\\_csub\\_%' ESCAPE '\\' AND untrusted_external = 1;
  DELETE FROM mod_calendar_events
   WHERE calendar_id LIKE 'sub\\_csub\\_%' ESCAPE '\\' AND untrusted_external = 1 AND subscription_id IS NULL;
`;
const MOD_CALENDAR_V2_ACCOUNT_EVENTS = `
  DELETE FROM mod_calendar_events
   WHERE account_id IS NOT NULL AND account_id NOT IN (SELECT id FROM mod_calendar_accounts);
`;

// The events the user deleted here that their feed or calendar still has: `dates_json` lists the deleted dates of a series, NULL is the whole event.
const MOD_CALENDAR_V4_DELETED_DDL = `
  CREATE TABLE IF NOT EXISTS mod_calendar_deleted (
    event_id TEXT PRIMARY KEY,
    calendar_id TEXT NOT NULL,
    dates_json TEXT
  );
`;

// How far each calendar of an account was read. A feed keeps that in its `etag`.
const MOD_CALENDAR_V5_SYNC_MARKS_DDL = `
  CREATE TABLE IF NOT EXISTS mod_calendar_sync_marks (
    source TEXT NOT NULL,
    calendar_id TEXT NOT NULL,
    address TEXT NOT NULL,
    mark TEXT,
    read_at INTEGER NOT NULL,
    synced_at INTEGER,
    PRIMARY KEY (source, calendar_id, address)
  );
`;

// The calendars of a Google account that were synced so far go on being synced. The others have only one that has a name of its own.
const MOD_CALENDAR_V5_KNOWN_CALENDARS = `
  INSERT OR IGNORE INTO mod_calendar_sync_marks (source, calendar_id, address, mark, read_at, synced_at)
    SELECT DISTINCT ev.account_id, ev.calendar_id, '', NULL, 0, NULL
      FROM mod_calendar_events ev JOIN mod_calendar_accounts acc ON acc.id = ev.account_id
     WHERE acc.provider = 'google-oauth';
`;

// The calendars each account has, and when its list of them was read: 0 for one that was connected before there were lists.
const MOD_CALENDAR_V6_CALENDARS_DDL = `
  CREATE TABLE IF NOT EXISTS mod_calendar_calendars (
    source TEXT NOT NULL,
    calendar_id TEXT NOT NULL,
    address TEXT NOT NULL,
    name TEXT,
    is_on INTEGER NOT NULL,
    PRIMARY KEY (source, calendar_id, address)
  );
  CREATE TABLE IF NOT EXISTS mod_calendar_lists (
    source TEXT PRIMARY KEY,
    read_at INTEGER NOT NULL
  );
`;

// Every account goes on with the calendars that were synced so far. Each calendar of a Microsoft account was its main one, whatever it was called.
const MOD_CALENDAR_V6_MARKS = `
  INSERT OR IGNORE INTO mod_calendar_calendars (source, calendar_id, address, name, is_on)
    SELECT source, calendar_id, address, NULL, 1 FROM mod_calendar_sync_marks WHERE source LIKE '@%';
  INSERT OR IGNORE INTO mod_calendar_lists (source, read_at)
    SELECT DISTINCT source, 0 FROM mod_calendar_sync_marks WHERE source LIKE '@%';
`;
const MOD_CALENDAR_V6_ACCOUNTS = `
  DELETE FROM mod_calendar_events
   WHERE calendar_id <> 'msgraph' AND account_id IN (SELECT id FROM mod_calendar_accounts WHERE provider = 'msgraph-oauth');
  DELETE FROM mod_calendar_sync_marks
   WHERE calendar_id <> 'msgraph' AND source IN (SELECT id FROM mod_calendar_accounts WHERE provider = 'msgraph-oauth');
  INSERT OR IGNORE INTO mod_calendar_calendars (source, calendar_id, address, name, is_on)
    SELECT id, CASE provider WHEN 'google-oauth' THEN 'primary' WHEN 'msgraph-oauth' THEN 'msgraph' ELSE 'caldav' END, '', NULL, 1
      FROM mod_calendar_accounts;
  INSERT OR IGNORE INTO mod_calendar_calendars (source, calendar_id, address, name, is_on)
    SELECT m.source, m.calendar_id, m.address, NULL, 1 FROM mod_calendar_sync_marks m JOIN mod_calendar_accounts acc ON acc.id = m.source;
  INSERT OR IGNORE INTO mod_calendar_lists (source, read_at) SELECT id, 0 FROM mod_calendar_accounts;
`;

// Which times of a calendar are here. Those at Google and Microsoft are read again once: past events were left out before.
const MOD_CALENDAR_V7_KEPT = `
  ALTER TABLE mod_calendar_sync_marks ADD COLUMN kept_json TEXT;
  UPDATE mod_calendar_sync_marks SET mark = NULL WHERE source = '@google';
`;
const MOD_CALENDAR_V7_ACCOUNTS = `
  UPDATE mod_calendar_sync_marks SET mark = NULL WHERE source IN (SELECT id FROM mod_calendar_accounts WHERE provider <> 'caldav');
`;

// A stretch of time, the changed dates of a series and the events of one calendar or feed are found without reading all others.
const MOD_CALENDAR_V8_INDEXES = `
  DROP INDEX IF EXISTS idx_calendar_start;
  CREATE INDEX idx_calendar_single ON mod_calendar_events(start_ms, end_ms) WHERE rrule IS NULL AND rdates_json IS NULL;
  CREATE INDEX idx_calendar_series ON mod_calendar_events(start_ms) WHERE rrule IS NOT NULL OR rdates_json IS NOT NULL;
  CREATE INDEX idx_calendar_changed_dates ON mod_calendar_events(calendar_id, account_id, id, recurrence_id, remote_uid) WHERE recurrence_id IS NOT NULL;
  CREATE INDEX idx_calendar_source ON mod_calendar_events(account_id, calendar_id, subscription_id);
`;

// Where the main calendar of a CalDAV account was when its list was read. After a move the events of the former place go.
const MOD_CALENDAR_V9_MAIN_ADDRESS = 'ALTER TABLE mod_calendar_lists ADD COLUMN main_address TEXT';

export function hasTable(db: Database, name: string): boolean {
  return db.query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== null;
}

// The answers to invitations that the calendar an event comes from does not learn of, and what it said of the same address then.
// An event with "@" and a time is one date of a series.
const MOD_CALENDAR_V10_ANSWERS_DDL = `
  CREATE TABLE IF NOT EXISTS mod_calendar_answers (
    event_id TEXT NOT NULL,
    calendar_id TEXT NOT NULL,
    email TEXT NOT NULL,
    status TEXT NOT NULL,
    was TEXT,
    PRIMARY KEY (event_id, email)
  );
`;

// The events of calendar files are found by their UID.
const MOD_CALENDAR_V11_FILE_UIDS = `
  CREATE INDEX idx_calendar_file_uid ON mod_calendar_events(remote_uid) WHERE account_id IS NULL AND subscription_id IS NULL AND remote_href IS NULL;
`;

export const MOD_CALENDAR_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'mod_calendar_v1_baseline',
    checksumSource: `${MOD_CALENDAR_V1_DDL}\n-- additive-v1:${MOD_CALENDAR_ADDITIVE_COLUMNS.map(([c]) => c).join(',')}`,
    up(db: Database): void {
      runStatements(db, MOD_CALENDAR_V1_DDL);
      const cols = new Set(
        db.query<{ name: string }, []>('PRAGMA table_info(mod_calendar_events)').all().map((c) => c.name),
      );
      for (const [col, def] of MOD_CALENDAR_ADDITIVE_COLUMNS) {
        if (!cols.has(col)) db.exec(`ALTER TABLE mod_calendar_events ADD COLUMN ${col} ${def}`);
      }
    },
  },
  {
    version: 2,
    name: 'mod_calendar_v2_dates_and_sources',
    checksumSource: `additive-v2:${MOD_CALENDAR_V2_COLUMNS.map(([c]) => c).join(',')}\n${MOD_CALENDAR_V2_MARK_ALL_DAY}\n${MOD_CALENDAR_READ_FEEDS_AGAIN}\n${MOD_CALENDAR_V2_FEED_EVENTS}\n${MOD_CALENDAR_V2_ACCOUNT_EVENTS}`,
    up(db: Database): void {
      const cols = new Set(
        db.query<{ name: string }, []>('PRAGMA table_info(mod_calendar_events)').all().map((c) => c.name),
      );
      for (const [col, def] of MOD_CALENDAR_V2_COLUMNS) {
        if (!cols.has(col)) db.exec(`ALTER TABLE mod_calendar_events ADD COLUMN ${col} ${def}`);
      }
      runStatements(db, MOD_CALENDAR_V2_MARK_ALL_DAY);
      if (hasTable(db, 'mod_calendar_subscriptions')) {
        runStatements(db, MOD_CALENDAR_READ_FEEDS_AGAIN);
        runStatements(db, MOD_CALENDAR_V2_FEED_EVENTS);
      }
      if (hasTable(db, 'mod_calendar_accounts')) runStatements(db, MOD_CALENDAR_V2_ACCOUNT_EVENTS);
    },
  },
  {
    // 4.4.0 did not read the time zone a calendar names for itself.
    version: 3,
    name: 'mod_calendar_v3_read_feeds_again',
    checksumSource: MOD_CALENDAR_READ_FEEDS_AGAIN,
    up(db: Database): void {
      if (hasTable(db, 'mod_calendar_subscriptions')) runStatements(db, MOD_CALENDAR_READ_FEEDS_AGAIN);
    },
  },
  {
    version: 4,
    name: 'mod_calendar_v4_deleted_feed_events',
    checksumSource: MOD_CALENDAR_V4_DELETED_DDL,
    up(db: Database): void {
      db.exec(MOD_CALENDAR_V4_DELETED_DDL);
    },
  },
  {
    version: 5,
    name: 'mod_calendar_v5_sync_marks',
    checksumSource: `${MOD_CALENDAR_V5_SYNC_MARKS_DDL}\n${MOD_CALENDAR_V5_KNOWN_CALENDARS}`,
    up(db: Database): void {
      runStatements(db, MOD_CALENDAR_V5_SYNC_MARKS_DDL);
      if (hasTable(db, 'mod_calendar_accounts')) runStatements(db, MOD_CALENDAR_V5_KNOWN_CALENDARS);
    },
  },
  {
    version: 6,
    name: 'mod_calendar_v6_calendars_of_accounts',
    checksumSource: `${MOD_CALENDAR_V6_CALENDARS_DDL}\n${MOD_CALENDAR_V6_MARKS}\n${MOD_CALENDAR_V6_ACCOUNTS}`,
    up(db: Database): void {
      runStatements(db, `${MOD_CALENDAR_V6_CALENDARS_DDL}\n${MOD_CALENDAR_V6_MARKS}`);
      if (hasTable(db, 'mod_calendar_accounts')) runStatements(db, MOD_CALENDAR_V6_ACCOUNTS);
    },
  },
  {
    version: 7,
    name: 'mod_calendar_v7_times_that_are_kept',
    checksumSource: `${MOD_CALENDAR_V7_KEPT}\n${MOD_CALENDAR_V7_ACCOUNTS}`,
    up(db: Database): void {
      runStatements(db, MOD_CALENDAR_V7_KEPT);
      if (hasTable(db, 'mod_calendar_accounts')) runStatements(db, MOD_CALENDAR_V7_ACCOUNTS);
    },
  },
  {
    version: 8,
    name: 'mod_calendar_v8_indexes_for_large_calendars',
    checksumSource: MOD_CALENDAR_V8_INDEXES,
    up(db: Database): void {
      runStatements(db, MOD_CALENDAR_V8_INDEXES);
    },
  },
  {
    version: 9,
    name: 'mod_calendar_v9_address_of_the_main_calendar',
    checksumSource: MOD_CALENDAR_V9_MAIN_ADDRESS,
    up(db: Database): void {
      db.exec(MOD_CALENDAR_V9_MAIN_ADDRESS);
    },
  },
  {
    version: 10,
    name: 'mod_calendar_v10_answers_kept_here',
    checksumSource: MOD_CALENDAR_V10_ANSWERS_DDL,
    up(db: Database): void {
      runStatements(db, MOD_CALENDAR_V10_ANSWERS_DDL);
    },
  },
  {
    version: 11,
    name: 'mod_calendar_v11_events_of_files',
    checksumSource: MOD_CALENDAR_V11_FILE_UIDS,
    up(db: Database): void {
      runStatements(db, MOD_CALENDAR_V11_FILE_UIDS);
    },
  },
  {
    version: 12,
    name: 'mod_calendar_v12_one_of_each_copy_from_a_file',
    checksumSource: COPIES_FROM_FILES,
    up(db: Database): void {
      keepOneOfEachCopy(db);
    },
  },
];
