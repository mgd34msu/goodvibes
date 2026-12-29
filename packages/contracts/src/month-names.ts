import { DATE_LANGUAGE } from './date-language.ts';

/** Their months are the Gregorian ones, also where they count the years in another way. */
const SAME_MONTHS: ReadonlySet<string> = new Set(['gregory', 'iso8601', 'buddhist', 'japanese', 'roc']);

/** Names the months that the calendar here has. The dates of some languages are in a calendar whose months begin on other days, such as the Persian and the Islamic one. */
export function monthFormat(options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const format = new Intl.DateTimeFormat(DATE_LANGUAGE, options);
  return SAME_MONTHS.has(format.resolvedOptions().calendar) ? format : new Intl.DateTimeFormat(DATE_LANGUAGE, { ...options, calendar: 'gregory' });
}
