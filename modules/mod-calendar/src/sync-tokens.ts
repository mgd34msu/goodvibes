/** How far each other calendar was read, so that a sync with nothing new costs one small request. */
import type { Database } from 'bun:sqlite';
import type { Stretch } from './sync-ranges.ts';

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
  /** When it was read. */
  readonly readAt: number;
  /** When it was last seen to be in step. */
  readonly syncedAt: number | null;
  /** The times in which everything it has is here and kept up to date. */
  readonly kept: readonly Stretch[];
}

/** The calendars that are set up through secrets or environment values instead of an account. No account can have such an id. */
export const FROM_ENVIRONMENT = { 'google-oauth': '@google', caldav: '@caldav' } as const;

/** The account a source stands for, if it is one. */
export const accountOf = (source: string): string | undefined => (source.startsWith('@') ? undefined : source);

/** The main calendar of an account, which is synced when no other is named. Here it has this id whatever its own one is. */
export const FIRST_CALENDAR = { 'google-oauth': 'primary', 'msgraph-oauth': 'msgraph', caldav: 'caldav' } as const;
const FIRST_IDS: ReadonlySet<string> = new Set(Object.values(FIRST_CALENDAR));

export const isFirstCalendar = ({ calendarId, address }: Omit<SyncedCalendar, 'source'>): boolean => address === '' && FIRST_IDS.has(calendarId);

/** The first calendar of an account has the account's id, so that how it stands with it is found under that. */
export function syncKey(calendar: SyncedCalendar): string {
  return isFirstCalendar(calendar) ? calendar.source : `${calendar.source}\0${calendar.calendarId}\0${calendar.address}`;
}

export class SyncMarks {
  constructor(private readonly db: Database) {}

  get({ source, calendarId, address }: SyncedCalendar): SyncMark | null {
    const row = this.db.query<Omit<SyncMark, 'kept'> & { readonly keptJson: string | null }, [string, string, string]>(
      `SELECT mark, read_at AS readAt, synced_at AS syncedAt, kept_json AS keptJson FROM mod_calendar_sync_marks
        WHERE source = ? AND calendar_id = ? AND address = ?`,
    ).get(source, calendarId, address);
    if (!row) return null;
    const { keptJson, ...mark } = row;
    return { ...mark, kept: (JSON.parse(keptJson ?? '[]') as Array<[number, number]>).map(([fromMs, toMs]) => ({ fromMs, toMs })) };
  }

  /** The calendar was read, in the times that are `kept`. An older mark can stay: with it, at most too much counts as changed. */
  wasRead(calendar: SyncedCalendar, kept: readonly Stretch[], mark = this.get(calendar)?.mark ?? null, at = Date.now()): void {
    this.db.query(
      `INSERT INTO mod_calendar_sync_marks (source, calendar_id, address, mark, read_at, synced_at, kept_json) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (source, calendar_id, address)
        DO UPDATE SET mark = excluded.mark, read_at = excluded.read_at, synced_at = excluded.synced_at, kept_json = excluded.kept_json`,
    ).run(calendar.source, calendar.calendarId, calendar.address, mark, at, at, JSON.stringify(kept.map(({ fromMs, toMs }) => [fromMs, toMs])));
  }

  /** Whether this moment of a calendar was read before and is kept up to date. */
  isKept(source: string, calendarId: string, atMs: number): boolean {
    return this.db.query<{ keptJson: string | null }, [string, string]>(
      'SELECT kept_json AS keptJson FROM mod_calendar_sync_marks WHERE source = ? AND calendar_id = ?',
    ).all(source, calendarId).some(({ keptJson }) => (
      (JSON.parse(keptJson ?? '[]') as Array<[number, number]>).some(([fromMs, toMs]) => fromMs <= atMs && atMs < toMs)));
  }

  /** The other side has nothing new. */
  isStillInStep({ source, calendarId, address }: SyncedCalendar, mark: string | null, at = Date.now()): void {
    this.db.query(
      'UPDATE mod_calendar_sync_marks SET mark = ?, synced_at = ? WHERE source = ? AND calendar_id = ? AND address = ?',
    ).run(mark, at, source, calendarId, address);
  }

  /** The events of the calendar are not here any more. */
  forget({ source, calendarId, address }: SyncedCalendar): void {
    this.db.query('DELETE FROM mod_calendar_sync_marks WHERE source = ? AND calendar_id = ? AND address = ?').run(source, calendarId, address);
  }

  /** The same for all calendars of an account. */
  forgetAllOf(source: string): void {
    this.db.query('DELETE FROM mod_calendar_sync_marks WHERE source = ?').run(source);
  }
}
