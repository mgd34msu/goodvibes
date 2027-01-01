/** Which calendars each connected account has, and which of them are taken over and kept up to date here. */
import type { Database } from 'bun:sqlite';
import { isFirstCalendar, syncKey, type SyncedCalendar } from './sync-tokens.ts';

/** A calendar as the list of its account gives it. */
export interface ListedCalendar extends Omit<SyncedCalendar, 'source'> {
  readonly name: string;
  /** Of the main calendar: the id it has there. It can have been asked for by that as well. */
  readonly ownId?: string | undefined;
  /** Of the main calendar of a CalDAV account: where it is, with a slash at the end. */
  readonly at?: string | undefined;
  /** Whether it is taken over when it is new here. */
  readonly isOnAtFirst: boolean;
}

export interface AccountCalendar extends SyncedCalendar {
  /** Missing for as long as the list of the account does not name it. */
  readonly name?: string | undefined;
  readonly isOn: boolean;
}

/** For an account that was connected before its calendars were listed. */
const NOT_LISTED_YET = 0;

export class AccountCalendars {
  constructor(private readonly db: Database) {}

  /** The main calendar comes first, the others by their names. */
  of(source: string): AccountCalendar[] {
    return this.db.query<{ calendarId: string; address: string; name: string | null; isOn: number }, [string]>(
      `SELECT calendar_id AS calendarId, address, name, is_on AS isOn FROM mod_calendar_calendars
        WHERE source = ? ORDER BY name COLLATE NOCASE, calendar_id, address`,
    ).all(source)
      .map(({ name, isOn, ...calendar }) => ({ source, ...calendar, ...(name === null ? {} : { name }), isOn: isOn === 1 }))
      .sort((a, b) => Number(isFirstCalendar(b)) - Number(isFirstCalendar(a)));
  }

  get(calendar: SyncedCalendar): AccountCalendar | undefined {
    return this.of(calendar.source).find((known) => syncKey(known) === syncKey(calendar));
  }

  /** When the list of an account was read. Nothing for one that is new; 0 for one that was connected before there were lists. */
  listReadAt(source: string): number | undefined {
    return this.db.query<{ at: number }, [string]>('SELECT read_at AS at FROM mod_calendar_lists WHERE source = ?').get(source)?.at;
  }

  /** The calendars that the list of an account does not name any more. One that it never named was asked for by its id, and stays. */
  goneFrom(source: string, listed: readonly ListedCalendar[], canLackMain: boolean): AccountCalendar[] {
    const named = new Set(listed.map(({ calendarId, address }) => syncKey({ source, calendarId, address })));
    return [
      ...this.of(source).filter((calendar) => !named.has(syncKey(calendar)) && (calendar.name !== undefined
        || (canLackMain && isFirstCalendar(calendar))
        || listed.some(({ ownId }) => ownId === calendar.calendarId))),
      ...this.leftBehind(source, listed),
    ];
  }

  /** What was the main calendar of an account before the account got another address. */
  private leftBehind(source: string, listed: readonly ListedCalendar[]): AccountCalendar[] {
    const main = listed.find(({ at }) => at !== undefined);
    const before = this.db.query<{ address: string | null }, [string]>('SELECT main_address AS address FROM mod_calendar_lists WHERE source = ?').get(source)?.address;
    if (!main?.at || !before || main.at.startsWith(before) || before.startsWith(main.at)) return [];
    return [{ source, calendarId: main.calendarId, address: before, isOn: false }];
  }

  /**
   * Takes over the list of an account. `gone` are those it does not name any more. An account that was connected before there
   * were lists goes on with what it had: the others begin switched off. With `canLackMain` the main calendar is only the
   * address of the account, and there is none where the list does not name it.
   */
  takeList(source: string, listed: readonly ListedCalendar[], canLackMain: boolean): { readonly gone: readonly AccountCalendar[]; readonly isNew: boolean } {
    const areNewOnesWanted = canLackMain || this.listReadAt(source) !== NOT_LISTED_YET;
    const gone = this.goneFrom(source, listed, canLackMain);
    const before = new Map(this.of(source).map((calendar) => [syncKey(calendar), calendar]));
    let isNew = false;
    for (const { calendarId, address, name, isOnAtFirst } of listed) {
      const known = before.get(syncKey({ source, calendarId, address }));
      if (known?.name === name) continue;
      isNew = true;
      this.store({ source, calendarId, address, name, isOn: known?.isOn ?? (isOnAtFirst && areNewOnesWanted) });
    }
    for (const calendar of gone) this.forget(calendar);
    this.db.query(
      `INSERT INTO mod_calendar_lists (source, read_at, main_address) VALUES (?, ?, ?)
        ON CONFLICT (source) DO UPDATE SET read_at = excluded.read_at, main_address = excluded.main_address`,
    ).run(source, Date.now(), listed.find(({ at }) => at !== undefined)?.at ?? null);
    return { gone, isNew: isNew || gone.length > 0 };
  }

  store({ source, calendarId, address, name, isOn }: AccountCalendar): void {
    this.db.query(
      `INSERT INTO mod_calendar_calendars (source, calendar_id, address, name, is_on) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (source, calendar_id, address) DO UPDATE SET name = excluded.name, is_on = excluded.is_on`,
    ).run(source, calendarId, address, name ?? null, isOn ? 1 : 0);
  }

  private forget({ source, calendarId, address }: SyncedCalendar): void {
    this.db.query('DELETE FROM mod_calendar_calendars WHERE source = ? AND calendar_id = ? AND address = ?').run(source, calendarId, address);
  }
}
