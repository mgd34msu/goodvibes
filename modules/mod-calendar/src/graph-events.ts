/** Events as Microsoft Graph gives them, read into those of this calendar. */
import { stripHtmlToText } from '@goodvibes/documents/html-text';
import { isSafeAttendeeEmail, type RsvpStatus } from './caldav.ts';
import { NO_TITLE } from './ics-parts.ts';
import type { FileEvent } from './ics-writing.ts';
import type { CalendarEventRecord } from './index.ts';
import { CalendarSyncError } from './sync-errors.ts';
import { clockAsUtcMs, isValidCalendarDate, utcToZonedWallClock, zonedWallClockToUtcMs } from './timezone.ts';
import { resolveTimeZoneName } from './zone-names.ts';

const DAY_MS = 86_400_000;

interface GraphTime {
  readonly dateTime?: string;
  readonly timeZone?: string;
}

/** How often a series comes back. */
interface GraphPattern {
  readonly type?: string;
  readonly interval?: number;
  readonly month?: number;
  readonly dayOfMonth?: number;
  readonly daysOfWeek?: readonly string[];
  readonly firstDayOfWeek?: string;
  /** Which of the days it is. */
  readonly index?: string;
}

interface GraphRange {
  readonly type?: string;
  readonly endDate?: string;
  readonly numberOfOccurrences?: number;
  readonly recurrenceTimeZone?: string;
}

export interface GraphEventPayload {
  readonly id?: string;
  readonly type?: string;
  readonly seriesMasterId?: string | null;
  readonly '@odata.etag'?: string;
  readonly iCalUId?: string;
  readonly subject?: string;
  readonly start?: GraphTime;
  readonly end?: GraphTime;
  /** The zone in which the event was made. */
  readonly originalStartTimeZone?: string;
  /** Of a date of a series: when the series has it, in UTC. */
  readonly originalStart?: string;
  readonly isAllDay?: boolean;
  readonly isCancelled?: boolean;
  readonly recurrence?: { readonly pattern?: GraphPattern; readonly range?: GraphRange } | null;
  readonly location?: { readonly displayName?: string };
  readonly body?: { readonly contentType?: string; readonly content?: string } | null;
  readonly organizer?: { readonly emailAddress?: { readonly address?: string } };
  readonly attendees?: ReadonlyArray<{
    readonly emailAddress?: { readonly address?: string; readonly name?: string };
    readonly status?: { readonly response?: string };
  }>;
}

/** A series with what is different on single dates. Microsoft only gives that for one series at a time. */
export interface GraphSeriesPayload extends GraphEventPayload {
  /** The dates that were deleted, each at the end of an id: `OID.….2027-01-04`. */
  readonly cancelledOccurrences?: readonly string[] | null;
  readonly exceptionOccurrences?: readonly GraphEventPayload[] | null;
  readonly 'exceptionOccurrences@odata.nextLink'?: string;
}

export interface MicrosoftGraphEvent {
  readonly id: string;
  readonly title: string;
  readonly startIso: string;
  readonly endIso: string;
  readonly allDay?: boolean | undefined;
  readonly cancelled?: boolean | undefined;
  readonly timeZone?: string | undefined;
  readonly location?: string | undefined;
  readonly notes?: string | undefined;
  readonly organizer?: string | undefined;
  readonly attendees?: ReadonlyArray<{ readonly email: string; readonly name?: string | undefined; readonly status: RsvpStatus }> | undefined;
  readonly etag?: string | undefined;
  readonly seriesUid?: string | undefined;
}

const GRAPH_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:\d{2})?$/i;

/** A time on the clock of its zone, which is mostly UTC because it was asked for so. `NaN` when it can't be read. */
export function readGraphTime({ dateTime, timeZone }: GraphTime = {}): number {
  const m = GRAPH_TIME_RE.exec(dateTime?.trim() ?? '');
  if (!m) return Number.NaN;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map((part = '0') => Number(part)) as [number, number, number, number, number, number];
  if (!isValidCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59) return Number.NaN;
  const fraction = m[7]?.slice(0, 3).padEnd(3, '0') ?? '000';
  const zone = resolveTimeZoneName(timeZone);
  if (!m[8] && zone && !/^(?:etc\/)?utc$/i.test(zone)) return zonedWallClockToUtcMs({ year, month, day, hour, minute, second }, zone) + Number(fraction);
  return Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] ?? '00'}.${fraction}${m[8]?.toUpperCase() ?? 'Z'}`);
}

function statusOf(said = ''): RsvpStatus {
  switch (said.toLowerCase()) {
    case 'accepted':
    case 'organizer': return 'ACCEPTED';
    case 'declined': return 'DECLINED';
    case 'tentativelyaccepted':
    case 'tentative': return 'TENTATIVE';
    default: return 'NEEDS-ACTION';
  }
}

/** All that was written for an event. It is asked for as text, and Outlook has it as HTML. */
function notesOf({ body }: GraphEventPayload): string {
  const { contentType = '', content = '' } = body ?? {};
  return (contentType.toLowerCase() === 'html' ? stripHtmlToText(content) : content).replace(/\r\n?/g, '\n').trim();
}

/** Undefined when it has no time that can be read. */
export function readGraphEvent(ev: GraphEventPayload): Omit<MicrosoftGraphEvent, 'id' | 'seriesUid'> | undefined {
  const startMs = readGraphTime(ev.start);
  const endMs = readGraphTime(ev.end);
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs < startMs) return undefined;
  const timeZone = resolveTimeZoneName(ev.start?.timeZone);
  const notes = notesOf(ev);
  const attendees = (ev.attendees ?? []).flatMap(({ emailAddress: { address, name } = {}, status }) => (
    typeof address === 'string' && isSafeAttendeeEmail(address)
      ? [{ email: address.trim(), ...(name ? { name } : {}), status: statusOf(status?.response) }]
      : []));
  return {
    title: ev.subject?.trim() || NO_TITLE,
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(endMs).toISOString(),
    ...(ev.isAllDay === true ? { allDay: true } : {}),
    ...(ev.isCancelled === true ? { cancelled: true } : {}),
    ...(timeZone ? { timeZone } : {}),
    ...(ev.location?.displayName ? { location: ev.location.displayName } : {}),
    ...(notes ? { notes } : {}),
    ...(ev.organizer?.emailAddress?.address ? { organizer: ev.organizer.emailAddress.address } : {}),
    ...(attendees.length > 0 ? { attendees } : {}),
    ...(ev['@odata.etag'] ? { etag: ev['@odata.etag'] } : {}),
  };
}

/**
 * The date of an all-day event. Microsoft gives it as midnight in the zone of the calendar, turned into UTC: `zones` are
 * those it can have been.
 */
export function graphDateMs(iso: string, zones: readonly string[]): number {
  const ms = Date.parse(iso);
  if (ms % DAY_MS === 0) return ms;
  return zones.map((zone) => clockAsUtcMs(ms, zone)).find((clockMs) => clockMs % DAY_MS === 0) ?? Math.round(ms / DAY_MS) * DAY_MS;
}

const inCalendarFile = (day: string): string => day.slice(0, 2).toUpperCase();
const PLACES: Readonly<Record<string, number>> = { first: 1, second: 2, third: 3, fourth: 4, last: -1 };

const lastDayOf = (year: number, month: number): number => new Date(Date.UTC(year, month, 0)).getUTCDate();

/** For so long the short Februaries of a series are named one by one. */
const NAMED_YEARS = 100;

/**
 * Of a series on the 29th or 30th of each month: the Februaries without this day. Outlook takes their last day, and every
 * other program leaves such a month out. `count` is how many dates the series has, and `last` the last one of so many.
 */
function shortFebruaries(first: Date, day: number, interval: number, { count, lastDate = '9999-12-31' }: { readonly count?: number | undefined; readonly lastDate?: string | undefined }): {
  readonly dates: readonly string[];
  readonly last: string | undefined;
} {
  const dates: string[] = [];
  const endYear = count === undefined ? Math.min(9999, first.getUTCFullYear() + NAMED_YEARS) : 9999;
  let last: string | undefined;
  for (let n = 0; n < (count ?? Number.POSITIVE_INFINITY); n += 1) {
    const month = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + n * interval, 1));
    if (!(month.getUTCFullYear() <= endYear)) break;
    const days = lastDayOf(month.getUTCFullYear(), month.getUTCMonth() + 1);
    const date = `${month.toISOString().slice(0, 8)}${Math.min(day, days)}`;
    if (date > lastDate) break;
    if (days < day) dates.push(date);
    if (n + 1 === count) last = date;
  }
  return { dates, last };
}

/** Outlook takes the last day of a month that does not have this one. */
const dayInMonth = (day: number, month: number): number => (day > 28 && (month === 2 || day > lastDayOf(2000, month)) ? -1 : day);

function weekdayRule({ daysOfWeek = [], index = 'first' }: GraphPattern): string | undefined {
  const place = PLACES[index.toLowerCase()];
  if (place === undefined || daysOfWeek.length === 0) return undefined;
  const days = daysOfWeek.map(inCalendarFile);
  return days.length === 1 ? `BYDAY=${place}${days[0]}` : `BYDAY=${days.join(',')};BYSETPOS=${place}`;
}

/** Undefined when it is none of the ways in which an event can come back at Microsoft. */
function repeatingRule(pattern: GraphPattern): string | undefined {
  const { type = '', interval = 1, month, dayOfMonth, daysOfWeek = [], firstDayOfWeek = 'sunday' } = pattern;
  const every = (frequency: string, ...parts: ReadonlyArray<string | undefined>): string | undefined => (
    parts.includes(undefined) ? undefined : [`FREQ=${frequency}`, `INTERVAL=${interval}`, ...parts].join(';'));
  const inMonth = month ? `BYMONTH=${month}` : undefined;
  switch (type.toLowerCase()) {
    case 'daily': return every('DAILY');
    case 'weekly': return every('WEEKLY', daysOfWeek.length > 0 ? `BYDAY=${daysOfWeek.map(inCalendarFile).join(',')}` : undefined, `WKST=${inCalendarFile(firstDayOfWeek)}`);
    case 'absolutemonthly': return every('MONTHLY', dayOfMonth ? `BYMONTHDAY=${dayOfMonth > 30 ? -1 : dayOfMonth}` : undefined);
    case 'relativemonthly': return every('MONTHLY', weekdayRule(pattern));
    case 'absoluteyearly': return every('YEARLY', inMonth, dayOfMonth && month ? `BYMONTHDAY=${dayInMonth(dayOfMonth, month)}` : undefined);
    case 'relativeyearly': return every('YEARLY', inMonth, weekdayRule(pattern));
    default: return undefined;
  }
}

/** Turns what Microsoft gives into events for a calendar file, as a program reads them that knows nothing of Outlook. */
export class GraphFileReader {
  constructor(
    private readonly own: Pick<CalendarEventRecord, 'calendarId' | 'accountId'>,
    private readonly localZone: string,
  ) {}

  /** The zone in which an event was made, and which its series goes by. Outlook also has zones of its own making, without a name. */
  private zoneOf({ recurrence, originalStartTimeZone }: GraphEventPayload): string {
    return resolveTimeZoneName(recurrence?.range?.recurrenceTimeZone) ?? resolveTimeZoneName(originalStartTimeZone) ?? this.localZone;
  }

  event(ev: GraphEventPayload, zone = this.zoneOf(ev)): FileEvent | undefined {
    const read = readGraphEvent(ev);
    if (!read || !ev.id) return undefined;
    const event = { ...read, ...this.own, id: ev.id, remoteUid: ev.iCalUId?.trim() || ev.id, untrustedExternal: true };
    if (!read.allDay) return { ...event, timeZone: zone };
    const startMs = graphDateMs(read.startIso, [zone, this.localZone]);
    const endMs = Math.max(startMs + DAY_MS, graphDateMs(read.endIso, [zone, this.localZone])) - 1000;
    return { ...event, startIso: new Date(startMs).toISOString(), endIso: new Date(endMs).toISOString() };
  }

  /** A series with the dates of it that were changed, and without those that were deleted. */
  series(master: GraphEventPayload, { exceptionOccurrences, cancelledOccurrences }: GraphSeriesPayload): FileEvent[] {
    const zone = this.zoneOf(master);
    const series = this.event(master, zone);
    if (!series) return [];
    const { pattern = {}, range = {} } = master.recurrence ?? {};
    const rule = repeatingRule(pattern);
    if (!rule) throw new CalendarSyncError('other', `It could not be read how "${series.title}" repeats.`);
    const clock = utcToZonedWallClock(Date.parse(series.startIso), zone);
    /** When a date of the series begins, or another time of that day. */
    const on = (date: string, time: Partial<typeof clock> = {}): string => {
      if (series.allDay) return `${date}T00:00:00.000Z`;
      const [year = 0, month = 0, day = 0] = date.split('-').map(Number);
      return new Date(zonedWallClockToUtcMs({ ...clock, ...time, year, month, day }, zone)).toISOString();
    };
    const compact = (iso: string): string => (series.allDay ? iso.slice(0, 10) : iso.replace(/\.\d{3}Z$/, 'Z')).replace(/[-:]/g, '');
    const count = range.type === 'numbered' ? range.numberOfOccurrences : undefined;
    const lastDate = range.type === 'endDate' ? /^\d{4}-\d{2}-\d{2}/.exec(range.endDate ?? '')?.[0] : undefined;
    const { type = '', dayOfMonth = 0, interval = 1 } = pattern;
    const februaries = type.toLowerCase() === 'absolutemonthly' && (dayOfMonth === 29 || dayOfMonth === 30) && interval > 0
      ? shortFebruaries(new Date(clockAsUtcMs(Date.parse(series.startIso), series.allDay ? 'UTC' : zone)), dayOfMonth, interval, { count, lastDate })
      : undefined;
    const last = lastDate ?? februaries?.last;
    const until = last ? `;UNTIL=${compact(on(last, { hour: 23, minute: 59, second: 59 }))}` : count ? `;COUNT=${count}` : '';
    const deleted = new Set((cancelledOccurrences ?? []).flatMap((id) => /\.(\d{4}-\d{2}-\d{2})$/.exec(id)?.[1] ?? []));
    const named = februaries?.dates ?? [];
    // Some programs lose a deleted date after one that the rule does not have.
    const exdates = [...deleted].filter((date) => !named.includes(date)).map((date) => on(date));
    const rdates = named.filter((date) => !deleted.has(date)).map((date) => on(date));
    const changed = (exceptionOccurrences ?? []).flatMap((ev): FileEvent[] => {
      const event = this.event(ev, zone);
      const originalMs = Date.parse(ev.originalStart ?? '');
      if (!event || Number.isNaN(originalMs)) return [];
      const recurrenceMs = series.allDay ? graphDateMs(new Date(originalMs).toISOString(), [zone, this.localZone]) : originalMs;
      return [{ ...event, id: `${series.id}@${recurrenceMs}`, remoteUid: series.remoteUid, recurrenceId: new Date(recurrenceMs).toISOString() }];
    });
    return [{ ...series, rrule: `${rule}${until}`, ...(exdates.length > 0 ? { exdates } : {}), ...(rdates.length > 0 ? { rdates } : {}) }, ...changed];
  }
}
