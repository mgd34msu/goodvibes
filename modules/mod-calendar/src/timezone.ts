/**
 * Pure `Intl.DateTimeFormat` IANA timezone & DST wall-clock arithmetic lifted from v3
 * `platform/calendar/timezone.ts`. Guarantees recurring events keep the exact local wall-clock
 * hour across DST spring-forward and fall-back transitions (e.g., 09:00 America/New_York stays 09:00).
 */

export interface WallClockParts {
  readonly year: number;
  readonly month: number; // 1..12
  readonly day: number; // 1..31
  readonly hour: number; // 0..23
  readonly minute: number; // 0..59
  readonly second: number; // 0..59
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatterCache.set(timeZone, fmt);
  }
  return fmt;
}

export function isValidIanaTimeZone(timeZone: string | undefined): boolean {
  if (!timeZone?.trim()) return false;
  try {
    getFormatter(timeZone.trim());
    return true;
  } catch {
    return false;
  }
}

export function utcToZonedWallClock(utcMs: number, timeZone: string): WallClockParts {
  const parts = getFormatter(timeZone).formatToParts(new Date(utcMs));
  const num = (type: string): number => Number.parseInt(parts.find((p) => p.type === type)?.value ?? '0', 10);
  const rawHour = num('hour');
  return {
    year: num('year'),
    month: num('month'),
    day: num('day'),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: num('minute'),
    second: num('second'),
  };
}

/**
 * Convert a local wall-clock date/time in an IANA `timeZone` to exact UTC epoch milliseconds.
 * Iteratively refines offset so DST transition days resolve accurately without third-party tzlibs.
 */
export function zonedWallClockToUtcMs(parts: WallClockParts, timeZone: string): number {
  const targetUtcGuess = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  let guess = targetUtcGuess;
  for (let i = 0; i < 3; i++) {
    const observed = utcToZonedWallClock(guess, timeZone);
    const observedAsUtc = Date.UTC(
      observed.year,
      observed.month - 1,
      observed.day,
      observed.hour,
      observed.minute,
      observed.second,
    );
    const diff = targetUtcGuess - observedAsUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

export function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  return probe.getUTCFullYear() === year
    && probe.getUTCMonth() + 1 === month
    && probe.getUTCDate() === day;
}

/**
 * Parse an RFC 5545 datetime value with optional `TZID` parameter (`20260308T090000`, `TZID=America/New_York`).
 */
export function parseIcsZonedDateTime(raw: string, tzid?: string): { readonly iso: string; readonly timeZone?: string | undefined } | null {
  const clean = raw.trim();
  const dt = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(clean);
  if (dt) {
    const year = Number.parseInt(dt[1]!, 10);
    const month = Number.parseInt(dt[2]!, 10);
    const day = Number.parseInt(dt[3]!, 10);
    const hour = Number.parseInt(dt[4]!, 10);
    const minute = Number.parseInt(dt[5]!, 10);
    const second = Number.parseInt(dt[6]!, 10);
    if (!isValidCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59) {
      return null;
    }
    const isUtc = dt[7] === 'Z';
    if (!isUtc && tzid && isValidIanaTimeZone(tzid)) {
      const utcMs = zonedWallClockToUtcMs({ year, month, day, hour, minute, second }, tzid.trim());
      if (!Number.isFinite(utcMs)) return null;
      return { iso: new Date(utcMs).toISOString(), timeZone: tzid.trim() };
    }
    return {
      iso: `${dt[1]}-${dt[2]}-${dt[3]}T${dt[4]}:${dt[5]}:${dt[6]}Z`,
      ...(tzid && isValidIanaTimeZone(tzid) ? { timeZone: tzid.trim() } : {}),
    };
  }
  const dateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(clean);
  if (dateOnly) {
    const year = Number.parseInt(dateOnly[1]!, 10);
    const month = Number.parseInt(dateOnly[2]!, 10);
    const day = Number.parseInt(dateOnly[3]!, 10);
    if (!isValidCalendarDate(year, month, day)) return null;
    return { iso: `${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}T00:00:00Z` };
  }
  return null;
}

/**
 * Advance a wall-clock date by days/months/years while keeping local hour/minute/second fixed in `timeZone`.
 */
export function stepZonedWallClock(
  base: WallClockParts,
  unit: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY',
  delta: number,
  timeZone: string,
): number {
  let targetYear = base.year;
  let targetMonth = base.month;
  let targetDay = base.day;

  if (unit === 'DAILY' || unit === 'WEEKLY') {
    const probe = new Date(Date.UTC(base.year, base.month - 1, base.day, 12, 0, 0));
    probe.setUTCDate(probe.getUTCDate() + (unit === 'WEEKLY' ? delta * 7 : delta));
    targetYear = probe.getUTCFullYear();
    targetMonth = probe.getUTCMonth() + 1;
    targetDay = probe.getUTCDate();
  } else if (unit === 'MONTHLY' || unit === 'YEARLY') {
    const totalMonths = (base.year * 12 + (base.month - 1)) + (unit === 'YEARLY' ? delta * 12 : delta);
    targetYear = Math.floor(totalMonths / 12);
    targetMonth = ((totalMonths % 12) + 12) % 12 + 1;
    // Clamp month-end days safely (e.g. Jan 31 + 1 month -> Feb 28/29, never March 3)
    const daysInTargetMonth = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
    targetDay = Math.min(base.day, daysInTargetMonth);
  }

  return zonedWallClockToUtcMs(
    {
      year: targetYear,
      month: targetMonth,
      day: targetDay,
      hour: base.hour,
      minute: base.minute,
      second: base.second,
    },
    timeZone,
  );
}
