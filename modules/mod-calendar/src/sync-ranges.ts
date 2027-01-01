/**
 * Which times of a calendar at Google or Microsoft were read. The time around today is kept up to date by itself; any
 * other is read when somebody looks at it. What was read once stays stored.
 */
import { hasPassed, SYNC_EVERY_MS } from './calendar-keeper.ts';

const DAY_MS = 86_400_000;
/** What is kept up to date: this month and the one before, whatever day it is, and a year and a month ahead. */
export const KEPT_BACK_MS = 64 * DAY_MS;
export const KEPT_AHEAD_MS = 400 * DAY_MS;
const FIRST_MS = Date.parse('0001-01-01T00:00:00Z');
const LAST_MS = Date.parse('9999-12-31T00:00:00Z');
export const YEAR_MS = 366 * DAY_MS;

/** A time from its first moment up to its end, which is not in it. */
export interface Stretch {
  readonly fromMs: number;
  readonly toMs: number;
}

/** All the time a date can stand for. */
export const EVER: Stretch = { fromMs: -8_640_000_000_000_000, toMs: 8_640_000_000_000_000 };

/** A calendar that did not give a time, and why. */
export interface NotRead {
  readonly calendar: string;
  readonly problem: string;
  /** What it had in that time until then is here. */
  readonly since?: number | undefined;
}

/** A calendar stores an all-day event by its date, which begins up to a day off the time the other side counts with. */
export const withDayAround = ({ fromMs, toMs }: Stretch): Stretch => ({
  fromMs: Math.max(FIRST_MS, fromMs - DAY_MS), toMs: Math.min(LAST_MS, toMs + DAY_MS),
});
export const withoutDayAtEnds = ({ fromMs, toMs }: Stretch): Stretch => ({ fromMs: fromMs + DAY_MS, toMs: toMs - DAY_MS });

/** The parts of `wanted` that are in none of `known`, in their order. */
export function partsWithout(wanted: Stretch, known: readonly Stretch[]): Stretch[] {
  const parts: Stretch[] = [];
  let { fromMs } = wanted;
  for (const next of [...known].sort((a, b) => a.fromMs - b.fromMs)) {
    if (next.fromMs >= wanted.toMs) break;
    if (next.fromMs > fromMs) parts.push({ fromMs, toMs: next.fromMs });
    fromMs = Math.max(fromMs, next.toMs);
  }
  return fromMs < wanted.toMs ? [...parts, { fromMs, toMs: wanted.toMs }] : parts;
}

/**
 * The time in which `kept` leaves nothing out, when every single event is known and only dates of series can lie outside it.
 * Those begin with the first series and end with the last one; a date that was moved away from its series is looked for a
 * year before and after.
 */
export function completeWithSeries(kept: Stretch, series: Stretch | undefined): Stretch[] {
  if (!series) return [EVER];
  return [
    { fromMs: EVER.fromMs, toMs: Math.min(series.fromMs - YEAR_MS, kept.fromMs) },
    kept,
    { fromMs: Math.max(series.toMs + YEAR_MS, kept.toMs), toMs: EVER.toMs },
  ].filter(({ fromMs, toMs }) => fromMs < toMs);
}

/** A time that was read, and when that was. */
interface ReadStretch extends Stretch {
  readonly at: number;
}

/** Times that were read because somebody looked at them. They count for as long as the calendar goes without being asked for news. */
export class LookedAt {
  private readonly byCalendar = new Map<string, readonly ReadStretch[]>();

  /** Those of a calendar that need not be read again yet. */
  of(key: string, now = Date.now()): readonly ReadStretch[] {
    const recent = (this.byCalendar.get(key) ?? []).filter(({ at }) => !hasPassed(at, SYNC_EVERY_MS, now));
    if (recent.length > 0) this.byCalendar.set(key, recent);
    else this.byCalendar.delete(key);
    return recent;
  }

  add(key: string, { fromMs, toMs }: Stretch, at = Date.now()): void {
    this.byCalendar.set(key, [...this.of(key, at), { fromMs, toMs, at }]);
  }

  /** Something has changed in these calendars, or they are not here any more. */
  forget(isMeant: (key: string) => boolean): void {
    for (const key of [...this.byCalendar.keys()].filter(isMeant)) this.byCalendar.delete(key);
  }
}
