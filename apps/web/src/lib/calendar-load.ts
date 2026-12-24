import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { deviceTimeZone, type EventDates } from './calendar-dates.ts';

/** A large calendar is loaded in many requests. */
export const CALENDAR_SYNC_TIMEOUT_MS = 180_000;

const EVENTS_PER_CALL = 2_000;
const MOST_EVENTS_PER_CALL = 5_000;
/** One call can carry 2 MB, and a character can take three bytes. */
const CHARS_PER_CALL = 500_000;

/** Every event in a stretch of time, in the order of their starts. The calendar gives so many of them at a time. */
export async function loadCalendarEvents<T extends EventDates & { readonly id: string }>(
  client: GoodVibesClient,
  fromIso: string,
  toIso: string,
): Promise<T[]> {
  const events = new Map<string, T>();
  let from = fromIso;
  let limit = EVENTS_PER_CALL;
  for (;;) {
    const res = await client.call<{ events?: T[] }>('calendar.range', { fromIso: from, toIso, timeZone: deviceTimeZone(), limit });
    const got = res.events ?? [];
    const known = events.size;
    for (const ev of got) events.set(ev.id, ev);
    const last = got.at(-1);
    if (!last || got.length < limit) break;
    if (events.size === known) {
      // More events at one time than a call gives. The calendar gives no more than this at once.
      if (limit === MOST_EVENTS_PER_CALL) break;
      limit = MOST_EVENTS_PER_CALL;
      continue;
    }
    // Go on where the last one starts. An all-day event has a date there, which begins up to a day earlier on this clock.
    from = new Date(Date.parse(last.startIso) - (last.allDay ? 86_400_000 : 0)).toISOString();
  }
  return [...events.values()];
}

/** Import the text of a calendar file, in several calls when it is too large for one. */
export async function importIcs(client: GoodVibesClient, ics: string, calendarId: string | undefined): Promise<number> {
  const send = async (text: string, part?: object): Promise<number> => {
    const res = await client.call<{ imported?: number }>('calendar.importIcs', {
      ics: text,
      ...(calendarId ? { calendarId } : {}),
      // The file may give times without a zone: they are on the clock of the person reading this page.
      timeZone: deviceTimeZone(),
      ...(part ? { part } : {}),
    }, { timeoutMs: CALENDAR_SYNC_TIMEOUT_MS });
    return res.imported ?? 0;
  };
  if (ics.length <= CHARS_PER_CALL) return send(ics);
  const file = {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
    count: Math.ceil(ics.length / CHARS_PER_CALL),
    totalBytes: new Blob([ics]).size,
  };
  let imported = 0;
  for (let index = 0; index < file.count; index += 1) {
    imported = await send(ics.slice(index * CHARS_PER_CALL, (index + 1) * CHARS_PER_CALL), { ...file, index });
  }
  return imported;
}
