import { clockFormat, DATE_LANGUAGE, type ClockFormat } from './date-language.ts';

/** Their months are the Gregorian ones, also where they count the years in another way. */
const SAME_MONTHS: ReadonlySet<string> = new Set(['gregory', 'iso8601', 'buddhist', 'japanese', 'roc']);

/** Names the months that the calendar here has. The dates of some languages are in a calendar whose months begin on other days, such as the Persian and the Islamic one. */
export function monthFormat(options: Intl.DateTimeFormatOptions): ClockFormat {
  const { calendar } = new Intl.DateTimeFormat(DATE_LANGUAGE, options).resolvedOptions();
  const withMonths: Intl.DateTimeFormatOptions = SAME_MONTHS.has(calendar) ? options : { ...options, calendar: 'gregory' };
  return options.timeZone === undefined ? clockFormat(withMonths) : new Intl.DateTimeFormat(DATE_LANGUAGE, withMonths);
}
