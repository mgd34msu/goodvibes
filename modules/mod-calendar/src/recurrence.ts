/** The dates a repeating event falls on, worked out from its RRULE as RFC 5545 describes it (with the SKIP of RFC 7529). */
import type { CalendarEventRecord } from './index.ts';
import { isValidCalendarDate, isValidIanaTimeZone, parseIcsZonedDateTime, sameClockAgain, zonedWallClockToUtcMs, zoneOffsetMs } from './timezone.ts';

/** Longer than any rule that names nothing twice. */
export const MAX_RRULE_LENGTH = 12_000;

const DAY_SECONDS = 86_400;
const DAY_MS = DAY_SECONDS * 1000;
const MAX_DATE_MS = 8_639_000_000_000_000;
/** More than the clocks of a zone are moved by, so that a time near the start or the end of a range is looked at itself. */
const CLOCK_CHANGE_SECONDS = 2 * 3600;
const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

/** The calendar repeats itself every 400 years. A rule that gave no date for as many periods in a row has none any more. */
const PERIODS_UNTIL_REPEATED = {
  YEARLY: 400, MONTHLY: 4_800, WEEKLY: 20_871, DAILY: 146_097, HOURLY: 146_097, MINUTELY: 146_097, SECONDLY: 146_097,
};
type Frequency = keyof typeof PERIODS_UNTIL_REPEATED;
/** What repeats several times a day is worked out day by day as well. */
const SECONDS_OF: Partial<Record<Frequency, number>> = { HOURLY: 3600, MINUTELY: 60, SECONDLY: 1 };

/** What of an event says when it is. */
export type DatedEvent = Pick<CalendarEventRecord, 'startIso' | 'allDay' | 'timeZone' | 'rrule' | 'exdates' | 'rdates'>;

interface NamedWeekday {
  readonly weekday: number;
  /** Which of these weekdays in the month or year, counted from its end when negative. Without it every one. */
  readonly nth?: number | undefined;
}

interface Rule {
  readonly frequency: Frequency;
  readonly interval: number;
  readonly count: number;
  readonly until: string | undefined;
  readonly weekStart: number;
  /** What becomes of the 31st in a shorter month. */
  readonly skip: 'OMIT' | 'BACKWARD' | 'FORWARD';
  readonly months: readonly number[] | undefined;
  readonly weeks: readonly number[] | undefined;
  readonly yearDays: readonly number[] | undefined;
  readonly monthDays: readonly number[] | undefined;
  readonly weekdays: readonly NamedWeekday[] | undefined;
  readonly hours: readonly number[] | undefined;
  readonly minutes: readonly number[] | undefined;
  readonly seconds: readonly number[] | undefined;
  readonly positions: readonly number[] | undefined;
}

const modulo = (n: number, by: number): number => ((n % by) + by) % by;
const inOrder = (numbers: Iterable<number>): number[] => [...new Set(numbers)].sort((a, b) => a - b);

// Days are counted from 1970-01-01, as the clock of the event's zone shows them.
const dateOf = (day: number): Date => new Date(day * DAY_MS);
const dayOf = (year: number, month: number, day: number): number => new Date(0).setUTCFullYear(year, month - 1, day) / DAY_MS;
const weekdayOf = (day: number): number => modulo(day + 4, 7);
const daysFrom = (first: number, count: number): number[] => Array.from({ length: count }, (_, i) => first + i);

/** Undefined when it is not a rule of RFC 5545, or one that names something this can't work out. */
function readRule(rrule: string): Rule | undefined {
  if (rrule.length > MAX_RRULE_LENGTH) return undefined;
  const parts = new Map<string, string>();
  for (const part of rrule.toUpperCase().split(';')) {
    const at = part.indexOf('=');
    if (at > 0) parts.set(part.slice(0, at).trim(), part.slice(at + 1).trim());
    else if (part.trim()) return undefined;
  }
  let isReadable = true;
  const take = (name: string): string | undefined => {
    const value = parts.get(name) || undefined;
    parts.delete(name);
    return value;
  };
  const oneOf = <T extends string>(name: string, values: readonly T[], otherwise: T): T => {
    const value = take(name);
    const known = value === undefined ? otherwise : values.find((one) => one === value);
    isReadable &&= known !== undefined;
    return known ?? otherwise;
  };
  const whole = (name: string, otherwise: number): number => {
    const value = take(name);
    if (value === undefined) return otherwise;
    isReadable &&= /^0*[1-9]\d*$/.test(value);
    return Number(value);
  };
  const numbers = (name: string, least: number, most: number, isFromEndToo = false): number[] | undefined => {
    const found = take(name)?.split(',').map((text) => {
      const n = /^[+-]?\d+$/.test(text.trim()) ? Number(text) : Number.NaN;
      isReadable &&= (n >= least && n <= most) || (isFromEndToo && -n >= least && -n <= most);
      return n;
    });
    return found && inOrder(found);
  };
  const frequency = take('FREQ');
  const rule: Rule = {
    frequency: Object.keys(PERIODS_UNTIL_REPEATED).find((one): one is Frequency => one === frequency) ?? 'DAILY',
    // An interval that ends after the last year there is, is as good as any longer one, and can still be counted with.
    interval: Math.min(whole('INTERVAL', 1), 1e11),
    count: whole('COUNT', Number.POSITIVE_INFINITY),
    until: take('UNTIL'),
    weekStart: WEEKDAYS.indexOf(oneOf('WKST', WEEKDAYS, 'MO')),
    skip: oneOf('SKIP', ['OMIT', 'BACKWARD', 'FORWARD'], 'OMIT'),
    months: numbers('BYMONTH', 1, 12),
    weeks: numbers('BYWEEKNO', 1, 53, true),
    yearDays: numbers('BYYEARDAY', 1, 366, true),
    monthDays: numbers('BYMONTHDAY', 1, 31, true),
    weekdays: take('BYDAY')?.split(',').map((text) => {
      const [, nth, name] = /^([+-]?\d+)?([A-Z]{2})$/.exec(text.trim()) ?? [];
      const weekday = WEEKDAYS.indexOf(name ?? '');
      isReadable &&= weekday >= 0 && (nth === undefined || (Number(nth) !== 0 && Math.abs(Number(nth)) <= 53));
      return { weekday, nth: nth === undefined ? undefined : Number(nth) };
    }),
    hours: numbers('BYHOUR', 0, 23),
    minutes: numbers('BYMINUTE', 0, 59),
    // A leap second counts as the second before it.
    seconds: numbers('BYSECOND', 0, 60)?.map((second) => Math.min(second, 59)),
    positions: numbers('BYSETPOS', 1, 366, true),
  };
  oneOf('RSCALE', ['GREGORIAN', 'GREGORY'], 'GREGORIAN');
  isReadable &&= frequency === rule.frequency && [...parts.keys()].every((name) => name.startsWith('X-'));
  return isReadable ? rule : undefined;
}

/** The dates and times of one period, in order: each of `times`, in seconds, on each of `days`. With `picked` only these of them. */
interface Period {
  readonly days: readonly number[];
  readonly times: readonly number[];
  readonly picked?: readonly number[] | undefined;
}

const NOTHING: Period = { days: [], times: [] };

/** A rule with the first date of its event, on the clock of the event's zone. */
class RuleDates {
  private readonly startDay: number;
  private readonly startYear: number;
  private readonly startMonth: number;
  private readonly tests: ReadonlyArray<(day: number) => boolean>;
  /** The times on each day, or for what repeats several times a day those in each hour, minute or second. */
  private readonly times: readonly number[];
  private readonly unit: number | undefined;
  private readonly timesFrom = new Map<number, readonly number[]>();

  constructor(private readonly rule: Rule, private readonly startSec: number, isAllDay: boolean) {
    this.startDay = Math.floor(startSec / DAY_SECONDS);
    this.startYear = dateOf(this.startDay).getUTCFullYear();
    this.startMonth = dateOf(this.startDay).getUTCMonth() + 1;
    this.unit = SECONDS_OF[rule.frequency];
    const startTime = modulo(startSec, DAY_SECONDS);
    const { unit = DAY_SECONDS } = this;
    // An all-day event has no time, whatever its rule says.
    const hours = unit <= 3600 || isAllDay ? [0] : rule.hours ?? [Math.floor(startTime / 3600)];
    const minutes = unit <= 60 || isAllDay ? [0] : rule.minutes ?? [Math.floor(startTime / 60) % 60];
    const seconds = unit <= 1 || isAllDay ? [0] : rule.seconds ?? [startTime % 60];
    const times = inOrder(hours.flatMap((hour) => minutes.flatMap((minute) => seconds.map((second) => hour * 3600 + minute * 60 + second))));
    this.times = this.unit ? this.pick(times.length)?.map((i) => times[i]!) ?? times : times;
    this.tests = this.testsOf();
  }

  /** BYSETPOS names a place that no hour, minute or second has. */
  get isWithoutTime(): boolean {
    return this.times.length === 0;
  }

  /** The first day of a period, counted from the one the event starts in. Not a number after the last year there is. */
  firstDay(period: number): number {
    const { startDay, startYear, startMonth, rule } = this;
    const steps = period * rule.interval;
    switch (rule.frequency) {
      case 'YEARLY': return dayOf(startYear + steps, 1, 1);
      case 'MONTHLY': return dayOf(startYear, startMonth + steps, 1);
      case 'WEEKLY': return startDay - modulo(weekdayOf(startDay) - rule.weekStart, 7) + 7 * steps;
      case 'DAILY': return startDay + steps;
      default: return startDay + period;
    }
  }

  /** The last period that has begun when a day comes. */
  periodAt(day: number): number {
    const { startDay, startYear, startMonth, rule } = this;
    const date = dateOf(day);
    switch (rule.frequency) {
      case 'YEARLY': return Math.floor((date.getUTCFullYear() - startYear) / rule.interval);
      case 'MONTHLY': return Math.floor(((date.getUTCFullYear() - startYear) * 12 + date.getUTCMonth() + 1 - startMonth) / rule.interval);
      case 'WEEKLY': return Math.floor((day - this.firstDay(0)) / (7 * rule.interval));
      case 'DAILY': return Math.floor((day - startDay) / rule.interval);
      default: return day - startDay;
    }
  }

  period(period: number): Period {
    const first = this.firstDay(period);
    const days = this.daysIn(first).filter((day) => this.tests.every((passes) => passes(day)));
    if (days.length === 0) return NOTHING;
    if (this.unit) return { days, times: this.timesOn(first, this.unit) };
    return { days, times: this.times, picked: this.pick(days.length * this.times.length) };
  }

  /** The places BYSETPOS names among so many dates. */
  private pick(count: number): number[] | undefined {
    const { positions } = this.rule;
    return positions && inOrder(positions.map((nth) => (nth > 0 ? nth - 1 : count + nth))).filter((i) => i >= 0 && i < count);
  }

  /** The days the rule can mean in a period that begins on `first`, before the tests. */
  private daysIn(first: number): number[] {
    const { rule, startYear, startDay } = this;
    if (rule.frequency === 'WEEKLY') return daysFrom(first, 7);
    if (rule.frequency !== 'MONTHLY' && rule.frequency !== 'YEARLY') return [first];
    const date = dateOf(first);
    const year = date.getUTCFullYear();
    if (rule.frequency === 'YEARLY') {
      const length = dayOf(year + 1, 1, 1) - first;
      if (rule.yearDays) return inOrder(rule.yearDays.map((day) => (day > 0 ? day : length + 1 + day)).filter((day) => day >= 1 && day <= length)).map((day) => first + day - 1);
      if (rule.weeks) {
        const firstWeek = this.firstWeekOf(year);
        const weeks = (this.firstWeekOf(year + 1) - firstWeek) / 7;
        return inOrder(rule.weeks.map((week) => (week > 0 ? week : weeks + 1 + week)).filter((week) => week >= 1 && week <= weeks))
          .flatMap((week) => daysFrom(firstWeek + 7 * (week - 1), 7));
      }
      if (!rule.monthDays && rule.weekdays && !rule.months) return daysFrom(first, length);
    }
    const isByDay = rule.monthDays || !rule.weekdays;
    const months = rule.frequency === 'MONTHLY' ? [date.getUTCMonth() + 1]
      : rule.months ?? (rule.monthDays ? daysFrom(1, 12) : [this.startMonth]);
    const monthDays = rule.monthDays ?? [startDay - dayOf(startYear, this.startMonth, 1) + 1];
    return inOrder(months.flatMap((month) => {
      const firstOfMonth = dayOf(year, month, 1);
      const length = dayOf(year, month + 1, 1) - firstOfMonth;
      if (!isByDay) return daysFrom(firstOfMonth, length);
      return monthDays.flatMap((day) => {
        const inMonth = day > 0 ? day : length + 1 + day;
        if (inMonth >= 1 && inMonth <= length) return [firstOfMonth + inMonth - 1];
        if (inMonth < 1 || rule.skip === 'OMIT') return [];
        return [firstOfMonth + length - (rule.skip === 'BACKWARD' ? 1 : 0)];
      });
    }));
  }

  private testsOf(): Array<(day: number) => boolean> {
    const { rule, startDay } = this;
    const { frequency, months, weeks, yearDays, monthDays, weekdays } = rule;
    const isYearly = frequency === 'YEARLY';
    const tests: Array<(day: number) => boolean> = [];
    if (months && (!isYearly || yearDays || weeks)) tests.push((day) => months.includes(dateOf(day).getUTCMonth() + 1));
    if (yearDays && !isYearly) {
      tests.push((day) => {
        const [inYear, length] = this.placeInYear(day);
        return yearDays.includes(inYear) || yearDays.includes(inYear - length - 1);
      });
    }
    if (weeks && (!isYearly || yearDays)) {
      tests.push((day) => {
        const year = dateOf(day).getUTCFullYear();
        const ofYear = [year + 1, year, year - 1].find((one) => this.firstWeekOf(one) <= day)!;
        const firstWeek = this.firstWeekOf(ofYear);
        const week = Math.floor((day - firstWeek) / 7) + 1;
        return weeks.includes(week) || weeks.includes(week - (this.firstWeekOf(ofYear + 1) - firstWeek) / 7 - 1);
      });
    }
    if (monthDays && ((frequency !== 'MONTHLY' && !isYearly) || (isYearly && (yearDays || weeks)))) {
      tests.push((day) => {
        const [inMonth, length] = this.placeInMonth(day);
        return monthDays.includes(inMonth) || monthDays.includes(inMonth - length - 1);
      });
    }
    if (weekdays) {
      // Only a month or a year has a first and a last Monday.
      const placeIn = frequency === 'MONTHLY' || (isYearly && months && !weeks) ? this.placeInMonth : isYearly && !weeks ? this.placeInYear : undefined;
      tests.push((day) => weekdays.some(({ weekday, nth }) => {
        if (weekdayOf(day) !== weekday) return false;
        if (nth === undefined || !placeIn) return true;
        const [place, length] = placeIn(day);
        return nth === (nth > 0 ? Math.ceil(place / 7) : -Math.ceil((length + 1 - place) / 7));
      }));
    } else if (frequency === 'WEEKLY' || (isYearly && weeks && !yearDays && !monthDays)) {
      tests.push((day) => weekdayOf(day) === weekdayOf(startDay));
    }
    return tests;
  }

  /** The place of a day in its month, and how many days that month has. */
  private readonly placeInMonth = (day: number): readonly [number, number] => {
    const date = dateOf(day);
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth() + 1;
    return [date.getUTCDate(), dayOf(year, month + 1, 1) - dayOf(year, month, 1)];
  };

  private readonly placeInYear = (day: number): readonly [number, number] => {
    const year = dateOf(day).getUTCFullYear();
    const first = dayOf(year, 1, 1);
    return [day - first + 1, dayOf(year + 1, 1, 1) - first];
  };

  /** The day the first week of a year begins: the first one with at least four days in that year. */
  private firstWeekOf(year: number): number {
    const fourth = dayOf(year, 1, 4);
    return fourth - modulo(weekdayOf(fourth) - this.rule.weekStart, 7);
  }

  /** The times on a day of what repeats every so many hours, minutes or seconds since the event began. */
  private timesOn(day: number, unit: number): readonly number[] {
    const { rule, times: inUnit } = this;
    const unitsPerDay = DAY_SECONDS / unit;
    const first = modulo(Math.floor(this.startSec / unit) - day * unitsPerDay, rule.interval);
    if (first >= unitsPerDay) return NOTHING.times;
    let times = this.timesFrom.get(first);
    if (!times) {
      const found: number[] = [];
      for (let at = first; at < unitsPerDay; at += rule.interval) {
        const time = at * unit;
        if (rule.hours && !rule.hours.includes(Math.floor(time / 3600))) continue;
        if (unit < 3600 && rule.minutes && !rule.minutes.includes(Math.floor(time / 60) % 60)) continue;
        if (unit === 1 && rule.seconds && !rule.seconds.includes(time % 60)) continue;
        for (const more of inUnit) found.push(time + more);
      }
      times = found;
      this.timesFrom.set(first, times);
    }
    return times;
  }
}

/**
 * Reads what the clock of a zone shows, in seconds, as a moment. With it comes the second moment when the clock shows it twice:
 * older versions could take a changed date for that one.
 */
function clockReader(zone: string): (sec: number) => readonly number[] {
  let day = Number.NaN;
  let before = 0;
  let after = 0;
  return (sec) => {
    const itsDay = Math.floor(sec / DAY_SECONDS);
    if (itsDay !== day) {
      day = itsDay;
      before = zoneOffsetMs((day - 1) * DAY_MS, zone);
      after = zoneOffsetMs((day + 2) * DAY_MS, zone);
    }
    if (before === after) return [sec * 1000 - before];
    // The clock is changed on one of these days.
    const date = new Date(sec * 1000);
    const ms = zonedWallClockToUtcMs({
      year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(),
      hour: date.getUTCHours(), minute: date.getUTCMinutes(), second: date.getUTCSeconds(),
    }, zone);
    const again = sameClockAgain(ms, zone);
    return again === undefined ? [ms] : [ms, again];
  };
}

/** The zone whose clock an event goes by. */
function zoneOf({ allDay, timeZone }: DatedEvent): string {
  return !allDay && timeZone && isValidIanaTimeZone(timeZone) ? timeZone.trim() : 'UTC';
}

/** The dates a rule gives from `fromMs` to `toMs`, at most `most` of them. After `mostEmpty` periods in a row without one it ends. */
function datesOfRule(
  rule: Rule,
  event: DatedEvent,
  fromMs: number,
  toMs: number,
  most: number,
  excluded?: ReadonlySet<number>,
  mostEmpty = PERIODS_UNTIL_REPEATED[rule.frequency],
): number[] {
  const zone = zoneOf(event);
  const startMs = Date.parse(event.startIso);
  const lastMs = Math.min(toMs, untilMs(rule.until, zone));
  const firstMs = Math.max(fromMs, startMs);
  if (!(firstMs <= lastMs)) return [];
  const clockSeconds = (ms: number): number => Math.floor((ms + zoneOffsetMs(ms, zone)) / 1000);
  const startSec = clockSeconds(startMs);
  const fromSec = clockSeconds(firstMs) - CLOCK_CHANGE_SECONDS;
  const toSec = clockSeconds(Math.min(lastMs, MAX_DATE_MS)) + CLOCK_CHANGE_SECONDS;
  const toDay = Math.floor(toSec / DAY_SECONDS);
  const read = clockReader(zone);
  const dates = new RuleDates(rule, startSec, event.allDay === true);
  if (dates.isWithoutTime) return [];
  const found = new Set<number>();
  let counted = 0;
  let empty = 0;
  // One period back: the first week of a year can begin in the year before, and what is moved out of February falls into March.
  let period = Number.isFinite(rule.count) ? 0 : Math.max(0, dates.periodAt(Math.floor(fromSec / DAY_SECONDS)) - 1);
  for (; empty < mostEmpty && counted < rule.count; period += 1) {
    if (!(dates.firstDay(period) - 7 <= toDay)) break;
    const { days, times, picked } = dates.period(period);
    const length = picked?.length ?? days.length * times.length;
    empty = length === 0 ? empty + 1 : 0;
    const at = (i: number): number => {
      const place = picked ? picked[i]! : i;
      return days[Math.floor(place / times.length)]! * DAY_SECONDS + times[place % times.length]!;
    };
    const firstFrom = (sec: number): number => {
      let low = 0;
      let high = length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (at(middle) < sec) low = middle + 1;
        else high = middle;
      }
      return low;
    };
    // What the rule gives before the event starts does not count.
    const begin = firstFrom(startSec);
    const end = Math.min(length, begin + rule.count - counted);
    counted += end - begin;
    for (let i = Math.max(begin, firstFrom(fromSec)); i < end; i += 1) {
      const sec = at(i);
      if (sec > toSec) return [...found];
      const moments = sec === startSec ? [startMs] : read(sec).map((ms) => ms + modulo(startMs, 1000));
      const [ms = Number.NaN] = moments;
      if (!(ms >= firstMs && ms <= lastMs) || (excluded && moments.some((one) => excluded.has(one)))) continue;
      found.add(ms);
      if (found.size >= most) return [...found];
    }
  }
  return [...found];
}

/** Whether a rule gives any date, unlike the 30th of every February. A 29th of February on one day of the week comes within 40 years. */
function givesDates(rule: Rule, event: DatedEvent): boolean {
  return datesOfRule(rule, event, Date.parse(event.startIso), MAX_DATE_MS, 1, undefined, 40 * 366).length > 0;
}

/** The last moment of an UNTIL. A date counts to its end; one that doesn't exist is no end. */
function untilMs(until: string | undefined, zone: string): number {
  if (until === undefined) return Number.POSITIVE_INFINITY;
  const [, year, month, day] = (/^(\d{4})(\d{2})(\d{2})$/.exec(until) ?? []).map(Number);
  const ms = year === undefined || month === undefined || day === undefined
    ? Date.parse(parseIcsZonedDateTime(until, zone)?.iso ?? '')
    : isValidCalendarDate(year, month, day) ? zonedWallClockToUtcMs({ year, month, day, hour: 23, minute: 59, second: 59 }, zone) + 999 : Number.NaN;
  return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY;
}

/**
 * When a repeating event starts from `fromMs` to `toMs`, at most `most` times, in order. A rule that can't be read or that gives
 * no date at all leaves the first date, so that the event is not lost.
 */
export function startsOfSeries(
  event: DatedEvent,
  fromMs: number,
  toMs: number,
  most: number,
  excluded?: ReadonlySet<number>,
): { readonly starts: readonly number[]; readonly isRuleUnread: boolean } {
  const startMs = Date.parse(event.startIso);
  if (!Number.isFinite(startMs) || most < 1) return { starts: [], isRuleUnread: false };
  const without = new Set([...(event.exdates ?? []).map((iso) => Date.parse(iso)), ...(excluded ?? [])]);
  const isIn = (ms: number): boolean => ms >= fromMs && ms <= toMs && !without.has(ms);
  const starts: number[] = [];
  let isRuleUnread = false;
  const rule = event.rrule ? readRule(event.rrule) : undefined;
  // A rule that ends before the event starts leaves the one date.
  if (!event.rrule || (rule && untilMs(rule.until, zoneOf(event)) < startMs)) {
    starts.push(startMs);
  } else if (rule && !(event.allDay && SECONDS_OF[rule.frequency])) {
    starts.push(...datesOfRule(rule, event, fromMs, toMs, most, without));
    isRuleUnread = starts.length === 0 && startMs >= fromMs && startMs <= toMs && !givesDates(rule, event);
  } else {
    isRuleUnread = true;
  }
  if (isRuleUnread) starts.push(startMs);
  starts.push(...(event.rdates ?? []).map((iso) => Date.parse(iso)));
  return { starts: inOrder(starts.filter(isIn)).slice(0, most), isRuleUnread };
}

/**
 * The dates of a repeating event that touch the time from `fromMs` to `toMs`, each as an event of its own. `overrideEpochs` are
 * the dates that were changed, which are events of their own already.
 */
export function expandRruleOccurrences(
  event: CalendarEventRecord,
  fromMs: number,
  toMs: number,
  maxOccurrences = 200,
  overrideEpochs?: ReadonlySet<number>,
): CalendarEventRecord[] {
  if (!event.rrule && !event.rdates?.length) return [];
  const startMs = Date.parse(event.startIso);
  const lastsMs = Math.max(0, Date.parse(event.endIso) - startMs);
  if (!Number.isFinite(lastsMs)) return [];
  const most = Number.isFinite(maxOccurrences) ? Math.floor(maxOccurrences) : 200;
  const { starts, isRuleUnread } = startsOfSeries(event, fromMs - lastsMs, Math.min(toMs, MAX_DATE_MS - lastsMs), most, overrideEpochs);
  return starts.map((ms) => ({
    ...event,
    ...(isRuleUnread ? { unreadRule: true } : {}),
    id: ms === startMs ? event.id : `${event.id}#${ms}`,
    startIso: new Date(ms).toISOString(),
    endIso: new Date(ms + lastsMs).toISOString(),
  }));
}
