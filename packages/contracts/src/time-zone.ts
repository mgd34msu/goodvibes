/** Whether a name is that of a time zone, such as `Europe/Berlin`. A bare offset such as `+02:00` is not. */
export function isTimeZone(name: string): boolean {
  if (!/^[A-Za-z]/.test(name)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/** The zone this computer's clock is in. */
export function computerTimeZone(): string {
  const zone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  return isTimeZone(zone) ? zone : 'UTC';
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
function clockTime(at: number, zone: string): number {
  const shown: Record<string, number> = {};
  for (const part of clockIn(zone).formatToParts(at)) shown[part.type] = Number(part.value);
  return Date.UTC(shown['year']!, shown['month']! - 1, shown['day']!, shown['hour']!, shown['minute']!, shown['second']!);
}

/** The day it is at a moment in a time zone. */
export function calendarDayIn(zone: string, at: Date): CalendarDay {
  const clock = new Date(clockTime(at.getTime(), zone));
  return { year: clock.getUTCFullYear(), month: clock.getUTCMonth() + 1, day: clock.getUTCDate() };
}

/** The first moment of a day in a time zone, in milliseconds. Where the clock skips midnight, the day begins later. */
export function startOfDayIn(zone: string, { year, month, day }: CalendarDay): number {
  const midnight = Date.UTC(year, month - 1, day);
  // The clock is off from UTC by one amount before and by another after a change, so both are tried.
  const candidates = [midnight - 24 * 3600_000, midnight + 24 * 3600_000]
    .map((at) => midnight - (clockTime(at, zone) - at))
    .sort((a, b) => a - b);
  const exact = candidates.find((at) => clockTime(at, zone) === midnight);
  return exact ?? candidates.at(-1)!;
}
