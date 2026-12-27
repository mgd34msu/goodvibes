/**
 * What a calendar file says of the time zones it names (VTIMEZONE of RFC 5545). A program that does not know a zone by its
 * name puts its events at the right time with that, and an old one still knows when the clocks change.
 */
import { WHOLE_MINUTES_SINCE, zoneOffsetMs } from './timezone.ts';

const DAY_MS = 86_400_000;
/** No clock was changed for a shorter time than this. */
const LOOK_EVERY_MS = 10 * DAY_MS;
/** Before that hardly any place had a time that its zone shared. */
const FIRST_CHANGE_MS = Date.UTC(1880, 0, 1);
/** For so long the changes are looked up one by one. Those that go on after it do so by their rule. */
const AHEAD_MS = 10 * 366 * DAY_MS;
const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const LAST = -1;

/** The clocks of a zone are changed. */
interface Change {
  readonly ms: number;
  /** How far they are from UTC before and after it. */
  readonly before: number;
  readonly after: number;
}

/** A change that comes back every year. */
interface YearlyChange {
  readonly first: Change;
  last: Change;
  /** On which of its weekdays in the month it is, by all of its dates so far. */
  places: readonly number[];
}

/** What the clock shows at a change, before it is changed. */
const clockAt = ({ ms, before }: Change): Date => new Date(ms + before);
const compact = (date: Date): string => date.toISOString().replace(/\.\d{3}Z$/, '').replace(/[-:]/g, '');

function offsetText(ms: number): string {
  const seconds = Math.round(Math.abs(ms) / 1000);
  const parts = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, ...(seconds % 60 ? [seconds % 60] : [])];
  return `${ms < 0 ? '-' : '+'}${parts.map((part) => String(part).padStart(2, '0')).join('')}`;
}

function changesBetween(zone: string, fromMs: number, toMs: number): Change[] {
  const changes: Change[] = [];
  let at = fromMs;
  let before = zoneOffsetMs(at, zone);
  while (at < toMs) {
    let next = at + LOOK_EVERY_MS;
    if (zoneOffsetMs(next, zone) === before) {
      at = next;
      continue;
    }
    const exactMs = at < WHOLE_MINUTES_SINCE ? 1000 : 60_000;
    for (let same = at; next - same > exactMs;) {
      const middle = Math.floor((same + next) / (2 * exactMs)) * exactMs;
      if (zoneOffsetMs(middle, zone) === before) same = middle;
      else next = middle;
    }
    const after = zoneOffsetMs(next, zone);
    changes.push({ ms: next, before, after });
    [at, before] = [next, after];
  }
  return changes;
}

/** Such as the second Sunday, or the last one, which can be the fourth or the fifth. */
function placesOf(change: Change): readonly number[] {
  const date = clockAt(change);
  const day = date.getUTCDate();
  const isLast = new Date(date.getTime() + 7 * DAY_MS).getUTCMonth() !== date.getUTCMonth();
  return [...(isLast ? [LAST] : []), Math.ceil(day / 7)];
}

function isYearLater(before: Change, change: Change): boolean {
  const [old, now] = [clockAt(before), clockAt(change)];
  return change.before === before.before && change.after === before.after
    && now.getUTCFullYear() === old.getUTCFullYear() + 1 && now.getUTCMonth() === old.getUTCMonth()
    && now.getUTCDay() === old.getUTCDay() && now.getTime() % DAY_MS === old.getTime() % DAY_MS;
}

function byYear(changes: readonly Change[]): YearlyChange[] {
  const yearly: YearlyChange[] = [];
  for (const change of changes) {
    const places = placesOf(change);
    const same = yearly.find(({ last, places: before }) => isYearLater(last, change) && before.some((place) => places.includes(place)));
    if (same) {
      same.last = change;
      same.places = same.places.filter((place) => places.includes(place));
    } else {
      yearly.push({ first: change, last: change, places });
    }
  }
  return yearly;
}

/** The lines that say how the clocks of `zone` go from `fromMs` on. */
export function timeZoneLines(zone: string, fromMs: number, now = Date.now()): string[] {
  const beginMs = Math.floor((fromMs - DAY_MS) / 60_000) * 60_000;
  const toMs = now + AHEAD_MS;
  const changes = changesBetween(zone, Math.max(beginMs, FIRST_CHANGE_MS), toMs);
  const [first] = changes;
  const firstOffset = first?.before ?? zoneOffsetMs(beginMs, zone);
  const part = (kind: 'STANDARD' | 'DAYLIGHT', begin: Date, before: number, after: number, rule?: string): string[] => [
    `BEGIN:${kind}`, `DTSTART:${compact(begin)}`, `TZOFFSETFROM:${offsetText(before)}`, `TZOFFSETTO:${offsetText(after)}`, ...(rule ? [rule] : []), `END:${kind}`,
  ];
  return [
    'BEGIN:VTIMEZONE',
    `TZID:${zone}`,
    ...part(first && first.after < first.before ? 'DAYLIGHT' : 'STANDARD', new Date(beginMs + firstOffset), firstOffset, firstOffset),
    ...byYear(changes).flatMap(({ first: change, last, places }) => {
      const date = clockAt(change);
      const goesOn = last.ms > toMs - 366 * DAY_MS;
      const rule = last === change
        ? undefined
        : `RRULE:FREQ=YEARLY;BYMONTH=${date.getUTCMonth() + 1};BYDAY=${places[0]}${WEEKDAYS[date.getUTCDay()]}${goesOn ? '' : `;UNTIL=${compact(new Date(last.ms))}Z`}`;
      return part(change.after > change.before ? 'DAYLIGHT' : 'STANDARD', date, change.before, change.after, rule);
    }),
    'END:VTIMEZONE',
  ];
}
