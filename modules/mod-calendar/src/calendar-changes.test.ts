import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { CalendarStore } from './index.ts';

const START = Date.UTC(2041, 0, 7, 17);
const HOUR = 3_600_000;
const WEEK = 168 * HOUR;
const stamp = (at: number): string => new Date(at).toISOString().replaceAll(/[-:]|\.\d{3}/g, '');
const event = (title: string, at: number, ...more: string[]): string =>
  ['BEGIN:VEVENT', `UID:${title}`, `SUMMARY:${title}`, `DTSTART:${stamp(at)}`, `DTEND:${stamp(at + HOUR)}`, ...more, 'END:VEVENT'].join('\r\n');
const choir = (...more: string[]): string => event('Choir', START, 'RRULE:FREQ=WEEKLY;COUNT=20', ...more);
/** The date of the choir `weeks` after its first one, held `hours` later than planned. */
const choirOn = (weeks: number, hours: number, ...more: string[]): string =>
  event('Choir', START + weeks * WEEK + hours * HOUR, `RECURRENCE-ID:${stamp(START + weeks * WEEK)}`, ...more);
const without = (...weeks: number[]): string => `EXDATE:${weeks.map((week) => stamp(START + week * WEEK)).join(',')}`;

test('what changes in a followed calendar is told with how it was, for one date of a series as well', async () => {
  let events: readonly string[] = [];
  const secrets = new Map<string, string>();
  const told: string[][] = [];
  const store = new CalendarStore(new Database(':memory:'), {
    secretStore: { get: (key) => secrets.get(key), set: (key, value) => { secrets.set(key, value); }, delete: (key) => secrets.delete(key) },
    fetchImpl: (async () => new Response(['BEGIN:VCALENDAR', 'VERSION:2.0', ...events, 'END:VCALENDAR'].join('\r\n'))) as unknown as typeof fetch,
    getTimeZone: () => 'UTC',
    onNews: (news) => { told.push(news.map(({ text }) => text)); },
  });
  const { id } = store.accounts.addSubscription({ label: 'Club', url: 'https://club.example.test/events.ics' });
  /** What is told when these are the events now, short: without the zone, the year and the end of each event. */
  const now = async (...next: string[]): Promise<string[]> => {
    events = next;
    told.length = 0;
    await store.syncSubscription(id);
    // A change is announced once all of a reading is stored.
    await new Promise((announced) => { setImmediate(announced); });
    return told.flat().map((text) => text.replaceAll('Times are in UTC.\n', '')
      .replaceAll(/2041-(\d\d-\d\d)T(\d\d):00:00(?:\.000)?(?:Z|\+00:00) → [^:]*:00:00(?:\.000)?(?:Z|\+00:00)/g, '$1 $2h').replaceAll(' [in "Club"]', ''));
  };

  const lunch = event('Lunch', START);
  expect(await now(lunch, choir())).toEqual([]);
  expect(await now(event('Lunch', START + HOUR), choir())).toEqual(['This was changed in a connected calendar.\n- 01-07 18h: Lunch\nBefore:\n- 01-07 17h: Lunch']);
  expect(await now(choir())).toEqual(['This is gone from a connected calendar.\n- 01-07 18h: Lunch']);

  // A date that is moved, cancelled, moved back, or left out
  expect(await now(choir(), choirOn(1, 2), choirOn(2, 2))).toEqual([
    'This was changed in a connected calendar.\n- 01-14 19h: Choir\nBefore:\n- 01-14 17h: Choir\n1 more of its dates was changed as well.',
  ]);
  expect(await now(choir(), choirOn(1, 2), choirOn(2, 2), choirOn(3, 0, 'STATUS:CANCELLED'))).toEqual([
    'This was changed in a connected calendar.\n- 01-28 17h: CANCELLED: Choir\nBefore:\n- 01-28 17h: Choir',
  ]);
  expect(await now(choir(), choirOn(2, 2), choirOn(3, 0, 'STATUS:CANCELLED'))).toEqual([
    'This was changed in a connected calendar.\n- 01-14 17h: Choir\nBefore:\n- 01-14 19h: Choir',
  ]);
  expect(await now(choir(without(2)), choirOn(3, 0, 'STATUS:CANCELLED'))).toEqual(['This is gone from a connected calendar.\n- 01-21 19h: Choir']);
  expect(await now(choir(without(2, 4)), choirOn(3, 0, 'STATUS:CANCELLED'))).toEqual([
    'This was changed in a connected calendar.\n- 01-07 17h: Choir\nIt is no longer on:\n- 02-04 17h: Choir',
  ]);

  // The whole series: how often it is, and that a date it had left out isn't one it has now
  expect(await now(event('Choir', START, 'RRULE:FREQ=WEEKLY;COUNT=2'))).toEqual([[
    'This was changed in a connected calendar.', '- 01-07 17h: Choir', 'It repeats by the rule FREQ=WEEKLY;COUNT=2.',
    'Before:', '- 01-07 17h: Choir', 'It repeats by the rule FREQ=WEEKLY;COUNT=20.',
  ].join('\n')]);
  expect(await now(event('Choir', START, 'RRULE:FREQ=WEEKLY;COUNT=2'), choirOn(1, 1))).toHaveLength(1);
  expect(await now()).toEqual(['This is gone from a connected calendar.\n- 01-07 17h: Choir\nIt repeats by the rule FREQ=WEEKLY;COUNT=2.']);
});
