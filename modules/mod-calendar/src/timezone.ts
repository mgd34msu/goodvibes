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

const MAX_FORMATTER_CACHE_SIZE = 128;
const MAX_SAFE_DATE_MS = 8_639_000_000_000_000;
const DAY_MS = 86_400_000;
// M-16: Require valid IANA zone names (reject raw numeric/colon-bearing offset strings like "+05:30"
// that would emit unquoted colons in `DTSTART;TZID=+05:30:...` and break ICS round-trips).
const SAFE_IANA_TZ_NAME_RE = /^[A-Za-z][A-Za-z0-9_+-]{0,63}(?:\/[A-Za-z0-9_+-]{1,64}){0,4}$/;

/**
 * L-4: Safe UTC epoch constructor that uses `setUTCFullYear` so years `0..99` are NEVER
 * silently shifted `+1900` by JavaScript's legacy `Date.UTC` two-digit year behavior.
 */
function safeUtcMs(year: number, monthIndex: number, day: number, hour = 0, minute = 0, second = 0): number {
  const d = new Date(0);
  d.setUTCFullYear(year, monthIndex, day);
  d.setUTCHours(hour, minute, second, 0);
  return d.getTime();
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  const trimmed = timeZone.trim();
  if (!SAFE_IANA_TZ_NAME_RE.test(trimmed)) {
    throw new RangeError(`Invalid IANA timeZone: "${timeZone}"`);
  }
  const key = trimmed.toLowerCase();
  let fmt = formatterCache.get(key);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: trimmed,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    if (formatterCache.size >= MAX_FORMATTER_CACHE_SIZE) {
      const oldestKey = formatterCache.keys().next().value;
      if (oldestKey !== undefined) formatterCache.delete(oldestKey);
    }
    formatterCache.set(key, fmt);
  }
  return fmt;
}

export function isValidIanaTimeZone(timeZone: string | undefined): boolean {
  const trimmed = timeZone?.trim();
  if (!trimmed || !SAFE_IANA_TZ_NAME_RE.test(trimmed)) return false;
  try {
    getFormatter(trimmed);
    return true;
  } catch {
    return false;
  }
}

/**
 * How far each zone's clock was from UTC at the minutes asked for. A large calendar asks for the same ones over and over, and
 * the formatter takes a hundred times as long. Since 1973 every clock has been whole minutes from UTC and changed on a minute.
 */
export const WHOLE_MINUTES_SINCE = Date.UTC(1973, 0, 1);
const MAX_KNOWN_OFFSETS = 100_000;
const knownOffsets = new Map<string, Map<number, number>>();
let knownOffsetCount = 0;

function offsetAtMinute(minute: number, timeZone: string): number {
  let ofZone = knownOffsets.get(timeZone);
  const known = ofZone?.get(minute);
  if (known !== undefined) return known;
  const utcMs = minute * 60_000;
  const wall = formatWallClock(utcMs, timeZone);
  const offsetMs = safeUtcMs(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second) - utcMs;
  if (knownOffsetCount >= MAX_KNOWN_OFFSETS) {
    knownOffsets.clear();
    knownOffsetCount = 0;
    ofZone = undefined;
  }
  if (!ofZone) {
    ofZone = new Map();
    knownOffsets.set(timeZone, ofZone);
  }
  ofZone.set(minute, offsetMs);
  knownOffsetCount += 1;
  return offsetMs;
}

export function utcToZonedWallClock(utcMs: number, timeZone: string): WallClockParts {
  if (!(utcMs >= WHOLE_MINUTES_SINCE && utcMs <= MAX_SAFE_DATE_MS)) return formatWallClock(utcMs, timeZone);
  const wall = new Date(utcMs + offsetAtMinute(Math.floor(utcMs / 60_000), timeZone));
  return {
    year: wall.getUTCFullYear(),
    month: wall.getUTCMonth() + 1,
    day: wall.getUTCDate(),
    hour: wall.getUTCHours(),
    minute: wall.getUTCMinutes(),
    second: wall.getUTCSeconds(),
  };
}

function formatWallClock(utcMs: number, timeZone: string): WallClockParts {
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

/** How far the clock of a zone is ahead of UTC at a moment. The years before the first are told apart by no clock and count as UTC. */
export function zoneOffsetMs(utcMs: number, timeZone: string): number {
  if (timeZone === 'UTC') return 0;
  if (utcMs >= WHOLE_MINUTES_SINCE && utcMs <= MAX_SAFE_DATE_MS) return offsetAtMinute(Math.floor(utcMs / 60_000), timeZone);
  const wall = formatWallClock(utcMs, timeZone);
  const offsetMs = safeUtcMs(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second) - Math.floor(utcMs / 1000) * 1000;
  return Math.abs(offsetMs) <= 2 * DAY_MS ? offsetMs : 0;
}

/** What the clock in `timeZone` shows at a moment, written as if it were UTC: the form the dates of all-day events are in. */
export function clockAsUtcMs(ms: number, timeZone: string): number {
  return Math.floor(ms / 1000) * 1000 + zoneOffsetMs(ms, timeZone);
}

/** The moment the clock in `timeZone` shows what `clockAsUtcMs` made of it. */
export function clockToMs(clockMs: number, timeZone: string): number {
  const clock = new Date(clockMs);
  return zonedWallClockToUtcMs({
    year: clock.getUTCFullYear(), month: clock.getUTCMonth() + 1, day: clock.getUTCDate(),
    hour: clock.getUTCHours(), minute: clock.getUTCMinutes(), second: clock.getUTCSeconds(),
  }, timeZone);
}

/** The second time a clock shows what it shows at `utcMs`, when it is set back within a day after it. */
export function sameClockAgain(utcMs: number, timeZone: string): number | undefined {
  const before = zoneOffsetMs(utcMs, timeZone);
  const after = zoneOffsetMs((Math.floor(utcMs / DAY_MS) + 2) * DAY_MS, timeZone);
  const again = utcMs + before - after;
  return before > after && zoneOffsetMs(again, timeZone) === after ? again : undefined;
}

/**
 * Convert a local wall-clock date/time in an IANA `timeZone` to exact UTC epoch milliseconds.
 * Iteratively refines offset so DST transition days resolve accurately without third-party tzlibs.
 */
export function zonedWallClockToUtcMs(parts: WallClockParts, timeZone: string): number {
  const targetUtcGuess = safeUtcMs(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  if (!Number.isFinite(targetUtcGuess) || Math.abs(targetUtcGuess) > MAX_SAFE_DATE_MS) {
    return Number.NaN;
  }
  let guess = targetUtcGuess;
  const seen = new Set<number>();
  for (let i = 0; i < 4; i++) {
    if (!Number.isFinite(guess) || Math.abs(guess) > MAX_SAFE_DATE_MS) {
      return Number.NaN;
    }
    seen.add(guess);
    const observed = utcToZonedWallClock(guess, timeZone);
    const observedAsUtc = safeUtcMs(
      observed.year,
      observed.month - 1,
      observed.day,
      observed.hour,
      observed.minute,
      observed.second,
    );
    if (!Number.isFinite(observedAsUtc)) return Number.NaN;
    const diff = targetUtcGuess - observedAsUtc;
    if (diff === 0) {
      // A time the clock shows twice is the first of the two.
      const earlier = targetUtcGuess - zoneOffsetMs((Math.floor(guess / DAY_MS) - 1) * DAY_MS, timeZone);
      return earlier < guess && earlier + zoneOffsetMs(earlier, timeZone) === targetUtcGuess ? earlier : guess;
    }
    const next = guess + diff;
    if (!Number.isFinite(next) || Math.abs(next) > MAX_SAFE_DATE_MS) {
      return Number.NaN;
    }
    if (seen.has(next)) {
      // Non-existent DST spring-forward wall time oscillates between pre-gap (earlier) and post-gap (later).
      // Pick the later UTC instant so wall times consistently shift forward across the gap in both UTC- and UTC+ zones.
      return Math.max(guess, next);
    }
    guess = next;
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
export function parseIcsZonedDateTime(raw: string, tzid?: string): { readonly iso: string; readonly timeZone?: string | undefined; readonly dateOnly?: boolean | undefined } | null {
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
    return { iso: `${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}T00:00:00Z`, dateOnly: true };
  }
  return null;
}
