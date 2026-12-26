/** How far each other calendar was read, so that a sync with nothing new costs one small request. */
import type { Database } from 'bun:sqlite';

/** A calendar the owner has at Google, Microsoft or a CalDAV server. */
export interface SyncedCalendar {
  /** The id of the account, or one of `FROM_ENVIRONMENT`. */
  readonly source: string;
  readonly calendarId: string;
  /** Where it is, when that is not the address of the CalDAV account itself. */
  readonly address: string;
}

export interface SyncMark {
  /** What the other side is asked with for what has changed since. */
  readonly mark: string | null;
  /** When all of it was read. */
  readonly readAt: number;
  /** When it was last seen to be in step. */
  readonly syncedAt: number | null;
}

/** The calendars that are set up through secrets or environment values instead of an account. No account can have such an id. */
export const FROM_ENVIRONMENT = { 'google-oauth': '@google', caldav: '@caldav' } as const;

/** The calendar of an account that is synced when no other is named. */
export const FIRST_CALENDAR = { 'google-oauth': 'primary', 'msgraph-oauth': 'msgraph', caldav: 'caldav' } as const;
const FIRST_IDS: ReadonlySet<string> = new Set(Object.values(FIRST_CALENDAR));

/** The first calendar of an account has the account's id, so that how it stands with it is found under that. */
export function syncKey({ source, calendarId, address }: SyncedCalendar): string {
  return address === '' && FIRST_IDS.has(calendarId) ? source : `${source}\0${calendarId}\0${address}`;
}

export class SyncMarks {
  constructor(private readonly db: Database) {}

  get({ source, calendarId, address }: SyncedCalendar): SyncMark | null {
    return this.db.query<SyncMark, [string, string, string]>(
      `SELECT mark, read_at AS readAt, synced_at AS syncedAt FROM mod_calendar_sync_marks
        WHERE source = ? AND calendar_id = ? AND address = ?`,
    ).get(source, calendarId, address);
  }

  /** The calendars of a source that were synced before. */
  calendarsOf(source: string): SyncedCalendar[] {
    return this.db.query<SyncedCalendar, [string]>(
      'SELECT source, calendar_id AS calendarId, address FROM mod_calendar_sync_marks WHERE source = ? ORDER BY calendar_id, address',
    ).all(source);
  }

  lastSyncedAt(source: string): number | undefined {
    return this.db.query<{ at: number | null }, [string]>(
      'SELECT MIN(synced_at) AS at FROM mod_calendar_sync_marks WHERE source = ?',
    ).get(source)?.at ?? undefined;
  }

  /** All of the calendar was read. An older mark can stay: with it, at most too much counts as changed. */
  wasRead(calendar: SyncedCalendar, mark = this.get(calendar)?.mark ?? null, at = Date.now()): void {
    this.db.query(
      `INSERT INTO mod_calendar_sync_marks (source, calendar_id, address, mark, read_at, synced_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (source, calendar_id, address) DO UPDATE SET mark = excluded.mark, read_at = excluded.read_at, synced_at = excluded.synced_at`,
    ).run(calendar.source, calendar.calendarId, calendar.address, mark, at, at);
  }

  /** The other side has nothing new. */
  isStillInStep({ source, calendarId, address }: SyncedCalendar, mark: string | null, at = Date.now()): void {
    this.db.query(
      'UPDATE mod_calendar_sync_marks SET mark = ?, synced_at = ? WHERE source = ? AND calendar_id = ? AND address = ?',
    ).run(mark, at, source, calendarId, address);
  }
}
