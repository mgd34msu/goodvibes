/** Events as Google gives them, read into those of this calendar. */
import { isDeepStrictEqual } from 'node:util';
import { stripHtmlToText } from '@goodvibes/documents/html-text';
import { isSafeAttendeeEmail, type RsvpStatus } from './caldav.ts';
import { NO_TITLE } from './ics-parts.ts';
import type { FileEvent } from './ics-writing.ts';
import type { CalendarAttendee, CalendarEventRecord } from './index.ts';
import { isValidCalendarDate } from './timezone.ts';

const RFC3339_FLEX_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:\d{2})$/i;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

interface GoogleTime {
  readonly dateTime?: string;
  readonly date?: string;
  readonly timeZone?: string;
}

/** What is asked of an event for a calendar file. */
export const GOOGLE_FILE_FIELDS = 'id,status,iCalUID,recurringEventId,originalStartTime,recurrence,summary,location,description,organizer(email),attendees(email,displayName,responseStatus),start,end';

export interface GoogleItem {
  readonly id?: string;
  readonly status?: string;
  readonly iCalUID?: string;
  readonly recurringEventId?: string;
  /** Of a date of a series: when the series has it. */
  readonly originalStartTime?: GoogleTime;
  /** Of a series: the lines of a calendar file that say how it repeats. */
  readonly recurrence?: readonly string[];
  readonly etag?: string;
  readonly summary?: string;
  readonly location?: string;
  readonly description?: string;
  readonly organizer?: { readonly email?: string };
  readonly attendees?: ReadonlyArray<{ readonly email?: string; readonly displayName?: string; readonly responseStatus?: string }>;
  readonly start?: GoogleTime;
  readonly end?: GoogleTime;
}

/** With more digits than milliseconds have, but no date that does not exist. */
function readDateTime(raw: string): number {
  const m = RFC3339_FLEX_RE.exec(raw.trim());
  if (!m) return Number.NaN;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map((part = '0') => Number(part)) as [number, number, number, number, number, number];
  if (!isValidCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59) return Number.NaN;
  const fraction = m[7] ? `.${m[7].slice(0, 3).padEnd(3, '0')}` : '';
  return Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] ?? '00'}${fraction}${m[8]!.toUpperCase()}`);
}

function readDate(raw: string): number {
  const m = DATE_RE.exec(raw.trim());
  return m && isValidCalendarDate(Number(m[1]), Number(m[2]), Number(m[3])) ? Date.parse(`${m[0]}T00:00:00Z`) : Number.NaN;
}

/** `NaN` when it can't be read. */
export const readGoogleTime = ({ dateTime, date }: GoogleTime = {}): number =>
  (dateTime ? readDateTime(dateTime) : date ? readDate(date) : Number.NaN);

const statusOf = (said?: string): RsvpStatus =>
  said === 'accepted' ? 'ACCEPTED' : said === 'declined' ? 'DECLINED' : said === 'tentative' ? 'TENTATIVE' : 'NEEDS-ACTION';

/** `<` and `&` where they begin neither a tag nor an entity, as in `<https://shop.example>`, `a < b` and `?id=1&region=2`. */
const PLAIN_SIGN = /<(?!\/?[a-z][a-z\d-]*(?:\s[^<>]*|\/)?>|!--)|&(?!(?:[a-z][a-z\d]*|#\d+|#x[\da-f]+);)/gi;

/** The line in which a calendar file names Google as its maker. */
export const MADE_BY_GOOGLE_RE = /^PRODID(?:;[^:]*)?:.*\bGoogle\b/i;

/** What was written for an event. Google keeps text and HTML in the same place, and doesn't say which one it is. */
export const readGoogleNotes = (description: string): string =>
  stripHtmlToText(description.replace(PLAIN_SIGN, (sign) => (sign === '<' ? '&lt;' : '&amp;')), { keepsLines: true });

/** Undefined when it has no time that can be read. */
export function readGoogleItem(item: GoogleItem): Omit<CalendarEventRecord, 'id' | 'calendarId'> | undefined {
  const { start, end } = item;
  const startMs = readGoogleTime(start);
  // The end of an all-day event is the day after it.
  const endMs = end?.dateTime ? readGoogleTime(end) : Math.max(startMs, readGoogleTime(end) - 1000);
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs < startMs) return undefined;
  const attendees = (item.attendees ?? []).flatMap(({ email, displayName, responseStatus }): CalendarAttendee[] => (
    typeof email === 'string' && isSafeAttendeeEmail(email)
      ? [{ email: email.trim(), ...(displayName ? { name: displayName } : {}), status: statusOf(responseStatus) }]
      : []));
  const notes = readGoogleNotes(item.description ?? '');
  return {
    title: item.summary?.trim() || NO_TITLE,
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(endMs).toISOString(),
    ...(start?.dateTime ? {} : { allDay: true }),
    ...(start?.timeZone ? { timeZone: start.timeZone } : {}),
    ...(item.location ? { location: item.location } : {}),
    ...(notes ? { notes } : {}),
    ...(item.organizer?.email ? { organizer: item.organizer.email } : {}),
    ...(attendees.length > 0 ? { attendees } : {}),
    ...(item.etag ? { etag: item.etag } : {}),
    untrustedExternal: true,
  };
}

/** The moment that the id of a date of a series ends with, after the id of the series: `…_20270104T090000Z` or `…_20270104`. */
function dateInId(id: string, seriesId: string): string | undefined {
  const m = id.startsWith(`${seriesId}_`) ? /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z)?$/.exec(id.slice(seriesId.length + 1)) : null;
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4] ?? '00'}:${m[5] ?? '00'}:${m[6] ?? '00'}.000Z` : undefined;
}

/** What the person did here only, and Google doesn't know of. The ids are those at Google. */
export interface DoneHereOnly {
  /** Events, series and dates of a series. */
  readonly deleted: ReadonlySet<string>;
  /** The dates of a series that have an answer, each with the id of its series. */
  readonly answeredDates: ReadonlyMap<string, string>;
  /** Those invited to an event, a series or a date of one, with the answers given here. */
  readonly withAnswers: (invited: FileEvent['attendees'], id: string, seriesId?: string) => FileEvent['attendees'];
}

const NOTHING: DoneHereOnly = { deleted: new Set(), answeredDates: new Map(), withAnswers: (invited) => invited };

/**
 * Turns what Google gives into events for a calendar file: a series is one event with its rule, a date of it that was changed
 * is one more, and one that was deleted is left out by the series.
 */
export class GoogleFileReader {
  /** Single events and series. */
  private readonly events = new Map<string, FileEvent>();
  /** Single dates of a series that were changed or deleted. They can come before their series. */
  private readonly changed = new Map<string, GoogleItem>();

  constructor(
    private readonly own: Pick<CalendarEventRecord, 'calendarId' | 'accountId'>,
    private readonly here: DoneHereOnly = NOTHING,
  ) {}

  take(id: string, item: GoogleItem): void {
    if (item.recurringEventId) {
      this.changed.set(id, item);
      return;
    }
    const event = item.status === 'cancelled' || this.here.deleted.has(id) ? undefined : readGoogleItem(item);
    if (!event) return;
    const ruleLines = (item.recurrence ?? []).filter((line) => /^(?:RRULE|EXRULE|RDATE|EXDATE)[;:][^\r\n\0]*$/.test(line));
    this.events.set(id, { ...event, ...this.own, id, remoteUid: item.iCalUID?.trim() || `${id}@google.com`, ...(ruleLines.length > 0 ? { ruleLines } : {}) });
  }

  /** All of them, once the last one is there. */
  *all(): Generator<FileEvent, void, undefined> {
    const deletedDates = new Map<string, Set<string>>();
    const leaveOut = (seriesId: string, date: string | undefined): void => {
      if (date) deletedDates.set(seriesId, (deletedDates.get(seriesId) ?? new Set()).add(date));
    };
    const { deleted, answeredDates, withAnswers } = this.here;
    for (const id of deleted) {
      const seriesId = id.slice(0, Math.max(0, id.lastIndexOf('_')));
      leaveOut(seriesId, dateInId(id, seriesId));
    }
    for (const [id, item] of this.changed) {
      const seriesId = item.recurringEventId!;
      const originalMs = readGoogleTime(item.originalStartTime);
      const original = Number.isNaN(originalMs) ? undefined : new Date(originalMs).toISOString();
      if (item.status === 'cancelled' || deleted.has(id)) {
        leaveOut(seriesId, original);
        continue;
      }
      const read = readGoogleItem(item);
      if (!read || deleted.has(seriesId)) continue;
      const event = { ...read, attendees: withAnswers(read.attendees, id, seriesId) };
      const series = this.events.get(seriesId);
      // Without its series, somebody was invited to these dates only: each is an event of its own.
      yield series && original !== undefined
        ? { ...event, ...this.own, id: `${seriesId}@${originalMs}`, remoteUid: series.remoteUid, recurrenceId: original }
        : { ...event, ...this.own, id, remoteUid: `${id}@google.com` };
    }
    for (const [id, seriesId] of answeredDates) {
      const series = this.events.get(seriesId);
      const date = dateInId(id, seriesId);
      if (!series || date === undefined || this.changed.has(id) || deleted.has(id)) continue;
      const attendees = withAnswers(series.attendees, id, seriesId);
      if (isDeepStrictEqual(attendees, withAnswers(series.attendees, seriesId))) continue;
      const { ruleLines: _, ...event } = series;
      const startMs = Date.parse(date);
      const endIso = new Date(startMs + Date.parse(series.endIso) - Date.parse(series.startIso)).toISOString();
      yield { ...event, attendees, id: `${seriesId}@${startMs}`, startIso: date, endIso, recurrenceId: date };
    }
    for (const [id, event] of this.events) {
      const dates = deletedDates.get(id);
      yield { ...event, attendees: withAnswers(event.attendees, id), ...(dates ? { exdates: [...dates] } : {}) };
    }
  }
}
