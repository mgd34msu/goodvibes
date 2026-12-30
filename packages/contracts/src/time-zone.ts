/** Whether times can go by it: the name of a time zone, such as `Europe/Berlin`, or how far one is from UTC, such as `+02:00`. */
export function isTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** The zone this computer's clock is in, always by its name. */
export function computerTimeZone(): string {
  const zone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  return /^[A-Za-z]/.test(zone) && isTimeZone(zone) ? zone : 'UTC';
}

/** The user's time zone: the one in their profile, else that of this computer. */
export function userTimeZone(profileZone: string | undefined): string {
  const zone = profileZone?.trim();
  return zone && isTimeZone(zone) ? zone : computerTimeZone();
}

export interface CalendarDay {
  readonly year: number;
  /** 1 to 12. */
  readonly month: number;
  readonly day: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function clockIn(zone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      calendar: 'gregory',
      numberingSystem: 'latn',
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(zone, formatter);
  }
  return formatter;
}

/** What the clock shows in a time zone, as if it were UTC. */
export function clockTime(at: number, zone: string): number {
  const shown: Record<string, number> = {};
  for (const part of clockIn(zone).formatToParts(at)) shown[part.type] = Number(part.value);
  return Date.UTC(shown['year']!, shown['month']! - 1, shown['day']!, shown['hour']!, shown['minute']!, shown['second']!);
}

/** `2027-01-01 09:30`, as the clock shows it in a time zone. */
export const clockText = (at: number, zone: string): string => new Date(clockTime(at, zone)).toISOString().slice(0, 16).replace('T', ' ');

/** The day it is at a moment in a time zone. */
export function calendarDayIn(zone: string, at: Date): CalendarDay {
  const clock = new Date(clockTime(at.getTime(), zone));
  return { year: clock.getUTCFullYear(), month: clock.getUTCMonth() + 1, day: clock.getUTCDate() };
}

/**
 * The moment at which the clock in a time zone shows a time, which is given as if it were UTC. A time the clock shows
 * twice is the first one. One that it skips is as much later as the clock goes forward.
 */
export function momentIn(zone: string, clock: number): number {
  // The clock is off from UTC by one amount before and by another after a change, so both are tried.
  const candidates = [clock - 24 * 3600_000, clock + 24 * 3600_000]
    .map((at) => clock - (clockTime(at, zone) - at))
    .sort((a, b) => a - b);
  const exact = candidates.find((at) => clockTime(at, zone) === clock);
  return exact ?? candidates.at(-1)!;
}

/** The first moment of a day in a time zone, in milliseconds. Where the clock skips midnight, the day begins later. */
export function startOfDayIn(zone: string, { year, month, day }: CalendarDay): number {
  return momentIn(zone, Date.UTC(year, month - 1, day));
}

const SAYS_ITS_ZONE = /z$|\b(?:utc?|gmt|[ecmp][sd]t)\b|:\d\d(?:\.\d+)?\s*[+-]\d\d/i;

/** `Date.parse` takes the 30th of February for the 2nd of March, and with a time behind it the year 0065 for 1965. */
function isRealDay(day: string): boolean {
  const at = Date.parse(day);
  return !Number.isNaN(at) && !day.startsWith('00') && new Date(at).toISOString().startsWith(day);
}

/** The moment a written date and time mean, or NaN. Without an offset they are those on the clock in `zone`. */
export function momentOfText(text: string, zone: string): number {
  const written = text.trim();
  const day = /^\d{4}-\d\d-\d\d/.exec(written)?.[0];
  if (day && !isRealDay(day)) return Number.NaN;
  if (SAYS_ITS_ZONE.test(written)) return Date.parse(written);
  const clock = [`${written}Z`, `${written} UTC`].map(Date.parse).find((ms) => !Number.isNaN(ms));
  return clock === undefined ? Number.NaN : momentIn(zone, clock);
}
