import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  chatsOf, computerTimeZone, defineModule, firstChars, hasToLookLike, HeldKeys, notEncrypted, notEntered, onlySaysWhere, PageTrail, partHasLineBreak, partsNotRead,
  placesFor, SignInNeededError, userTimeZone, whyNotRead, type GoodVibesModule, type KeyLookUp, type OutsideKey, type RpcMethodRegistration,
  type SharedListHandle, type ShareList,
} from '@goodvibes/contracts';
import type { PiecedText } from '@goodvibes/contracts/large-json';
import { ChangeNotice, runSchemaMigrations } from '@goodvibes/kernel';
import { MOD_CALENDAR_MIGRATIONS } from './migrations.ts';
import type { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import {
  assertSafeServiceBaseUrl,
  assertSafeServiceBaseUrlResolved,
  openlyOnInternet,
  readBoundedTextStream,
  readFittingJson,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import { AccountCalendars, type AccountCalendar, type ListedCalendar } from './account-calendars.ts';
import {
  assertSafeCalendarPathSegment,
  CalendarAccountRegistry,
  isSafeCalendarPathSegment,
  isSameUser,
  CONNECT_WITH_TOKENS,
  EVENTS_OF_FEED,
  NEEDS_CALENDAR_RIGHT,
  type CalendarAccountCredentials,
  type CalendarAccountProvider,
  type CalendarAccountRecord,
  type CalendarSecretStorePort,
  type CalendarSubscriptionRecord,
  type SignedRequest,
} from './accounts.ts';
import { CalendarKeeper, hasPassed, SYNC_EVERY_MS, type SyncSource } from './calendar-keeper.ts';
import { NewsOfCalendars, type CalendarNews } from './calendar-changes.ts';
import {
  assertSafeAttendeeEmail,
  assertSafeCaldavBaseUrl,
  caldavCalendarMark,
  CaldavHttpError,
  deleteCaldavEvent,
  getCaldavEtag,
  getCaldavEvent,
  isSafeAttendeeEmail,
  patchAttendeePartstatInIcs,
  putCaldavEvent,
  reportCaldavEvents,
  resolveContainedCaldavResourceUrl,
  type CaldavConfig,
  type CaldavEvent,
  type CaldavResource,
  type RsvpStatus,
} from './caldav.ts';
import { findCaldavCalendars, isSamePlace, maySignInAt } from './caldav-discovery.ts';
import { withDateOfItsOwn } from './date-of-series.ts';
import { ChangedHere } from './local-changes.ts';
import { FileEvents } from './file-events.ts';
import {
  GOOGLE_FILE_FIELDS, GoogleFileReader, MADE_BY_GOOGLE_RE, readGoogleItem, readGoogleNotes, readGoogleTime, type DoneHereOnly, type GoogleItem,
} from './google-events.ts';
import { graphDateMs, type MicrosoftGraphEvent } from './graph-events.ts';
import {
  ArrivingFiles,
  inSlices,
  NO_TITLE,
  surveyIcs,
  unfoldedLines,
  type IcsSurvey,
  type Slice,
  type WriteInSteps,
} from './ics-parts.ts';
import { createIcsTimeReader, type IcsTime, type IcsTimeReader } from './ics-times.ts';
import { CUT_RULE, exportEventsToIcs, foldIcsLine, OWN_UID_END, writeIcs, type FileEvent } from './ics-writing.ts';
import { sharedCalendars } from './shared-calendars.ts';
import { asSyncError, CALENDAR_IS_GONE, CalendarSyncError, NotWantedError, partlySynced, refusedSync, SWITCHED_OFF } from './sync-errors.ts';
import { accountOf, FIRST_CALENDAR, FROM_ENVIRONMENT, isFirstCalendar, SyncMarks, syncKey, type SyncedCalendar } from './sync-tokens.ts';
import { expandRruleOccurrences, MAX_RRULE_LENGTH, startsOfSeries, type DatedEvent } from './recurrence.ts';
import {
  EVER, KEPT_AHEAD_MS, KEPT_BACK_MS, LookedAt, partsWithout, withDayAround, withoutDayAtEnds, YEAR_MS, type NotRead, type Stretch,
} from './sync-ranges.ts';
import { clockAsUtcMs, clockToMs, isValidCalendarDate, isValidIanaTimeZone, parseIcsZonedDateTime, zonedWallClockToUtcMs } from './timezone.ts';
import { readGivenTimeZone } from './zone-names.ts';

export * from './accounts.ts';
export type { CalendarNews } from './calendar-changes.ts';
export * from './caldav.ts';
export { exportEventsToIcs, foldIcsLine } from './ics-writing.ts';
export { expandRruleOccurrences } from './recurrence.ts';
export * from './timezone.ts';

export interface CalendarAttendee {
  readonly email: string;
  readonly name?: string | undefined;
  readonly status: RsvpStatus;
}

export interface CalendarEventRecord {
  readonly id: string;
  readonly calendarId: string;
  readonly title: string;
  readonly startIso: string;
  readonly endIso: string;
  /** Lasts whole dates, the same ones in every time zone: from 00:00:00Z of the first to 23:59:59Z of the last. */
  readonly allDay?: boolean | undefined;
  /** Called off by its organizer, but still in the calendar it comes from. */
  readonly cancelled?: boolean | undefined;
  readonly timeZone?: string | undefined;
  readonly location?: string | undefined;
  readonly notes?: string | undefined;
  readonly rrule?: string | undefined;
  /** The dates of the rule can't be worked out, so only the first date is known. */
  readonly unreadRule?: boolean | undefined;
  readonly exdates?: readonly string[] | undefined;
  readonly rdates?: readonly string[] | undefined;
  readonly recurrenceId?: string | undefined;
  readonly organizer?: string | undefined;
  readonly attendees?: readonly CalendarAttendee[] | undefined;
  readonly etag?: string | undefined;
  readonly remoteHref?: string | undefined;
  readonly remoteUid?: string | undefined;
  readonly accountId?: string | undefined;
  /** The provider's id of the series this is one date of: Google and Microsoft give a series as single events. */
  readonly seriesUid?: string | undefined;
  /** The feed this event came with. */
  readonly subscriptionId?: string | undefined;
  readonly untrustedExternal?: boolean | undefined;
}

/** A row of `mod_calendar_events`. */
interface CalendarEventRow {
  readonly id: string;
  readonly calendar_id: string;
  readonly title: string;
  readonly start_ms: number;
  readonly end_ms: number;
  readonly start_iso: string;
  readonly end_iso: string;
  readonly location: string | null;
  readonly notes: string | null;
  readonly rrule: string | null;
  readonly time_zone: string | null;
  readonly exdates_json: string | null;
  readonly rdates_json: string | null;
  readonly recurrence_id: string | null;
  readonly organizer: string | null;
  readonly attendees_json: string | null;
  readonly etag: string | null;
  readonly remote_href: string | null;
  readonly remote_uid: string | null;
  readonly account_id: string | null;
  readonly untrusted_external: number | null;
  readonly all_day: number | null;
  readonly cancelled: number | null;
  readonly series_uid: string | null;
  readonly subscription_id: string | null;
}

const DAY_MS = 86_400_000;

/** The whole dates an all-day event covers. An end on the stroke of midnight means "up to that date". */
function allDaySpan(startMs: number, endMs: number): { readonly startMs: number; readonly endMs: number } {
  const lastDate = Math.floor(Math.max(startMs, endMs - 1) / DAY_MS) * DAY_MS;
  return { startMs: Math.floor(startMs / DAY_MS) * DAY_MS, endMs: lastDate + DAY_MS - 1000 };
}

const movedServer = (server: string, asked: string): string => `This calendar is at ${asked}, but its account is at ${server} now.`;

const noAddressStored = ({ label }: CalendarAccountRecord): string => `The address of the calendar "${label}" is missing. Connect it again.`;

const NO_CALDAV_SERVER = 'No CalDAV server is given. Connect the calendar, or enter its address as CALDAV_URL.';

const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

/** The rule of a series that has moved by so many days: a weekly one can name its weekdays, and they move along. */
function moveWeekdays(rrule: string, days: number): string {
  if (!rrule.includes('FREQ=WEEKLY')) return rrule;
  return rrule.replace(/BYDAY=((?:SU|MO|TU|WE|TH|FR|SA)(?:,(?:SU|MO|TU|WE|TH|FR|SA))*)/, (_, named: string) =>
    `BYDAY=${named.split(',').map((day) => WEEKDAYS[(((WEEKDAYS.indexOf(day) + days) % 7) + 7) % 7]).join(',')}`);
}

/** When an event is, in words for the agent: its dates when it is all day, else its times on the clock of `timeZone`. */
function describeWhen(ev: CalendarEventRecord, timeZone: string): string {
  if (ev.allDay) {
    const first = ev.startIso.slice(0, 10);
    const last = ev.endIso.slice(0, 10);
    return first === last ? `${first}, all day` : `${first} to ${last}, all day`;
  }
  const onClock = (iso: string): string => {
    const ms = Math.floor(Date.parse(iso) / 1000) * 1000;
    const clockMs = clockAsUtcMs(ms, timeZone);
    const offsetMin = Math.round((clockMs - ms) / 60_000);
    const pad = (n: number): string => String(n).padStart(2, '0');
    const offset = `${offsetMin < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(offsetMin) / 60))}:${pad(Math.abs(offsetMin) % 60)}`;
    return `${new Date(clockMs).toISOString().slice(0, 19)}${offset}`;
  };
  return `${onClock(ev.startIso)} → ${onClock(ev.endIso)}`;
}

/** The moment an event begins for someone in `timeZone`. */
function startMsIn(ev: CalendarEventRecord, timeZone: string): number {
  const startMs = Date.parse(ev.startIso);
  if (!ev.allDay) return startMs;
  const date = new Date(startMs);
  const localMs = zonedWallClockToUtcMs(
    { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(), hour: 0, minute: 0, second: 0 },
    timeZone,
  );
  return Number.isFinite(localMs) ? localMs : startMs;
}

const STRICT_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))$/;
const DATE_ONLY_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function safeUtcDateMs(year: number, monthIndex: number, day: number, hour = 0, minute = 0, second = 0): number {
  const d = new Date(0);
  d.setUTCFullYear(year, monthIndex, day);
  d.setUTCHours(hour, minute, second, 0);
  return d.getTime();
}

function parseStrictIso(iso: string, label: string): { readonly ms: number; readonly canonical: string } {
  const m = STRICT_ISO_RE.exec(iso.trim());
  if (!m) throw new Error(`Invalid ISO-8601 timestamp for ${label}: "${iso}"`);
  const year = Number.parseInt(m[1]!, 10);
  const month = Number.parseInt(m[2]!, 10);
  const day = Number.parseInt(m[3]!, 10);
  const checkDate = new Date(0);
  checkDate.setUTCFullYear(year, month - 1, day);
  if (
    checkDate.getUTCFullYear() !== year
    || checkDate.getUTCMonth() + 1 !== month
    || checkDate.getUTCDate() !== day
  ) {
    throw new Error(`Impossible calendar date in ${label}: "${iso}"`);
  }
  const ms = Date.parse(iso.trim());
  if (Number.isNaN(ms)) throw new Error(`Invalid ISO timestamp for ${label}: "${iso}"`);
  return { ms, canonical: new Date(ms).toISOString() };
}

function findUnquotedColon(line: string): number {
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === ':' && !inQuotes) return i;
  }
  return -1;
}

function parseIcsPropertyParams(headerLeft: string): {
  readonly name: string;
  readonly params: Record<string, string>;
  readonly quotedParams: ReadonlySet<string>;
} {
  const segments: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < headerLeft.length; i += 1) {
    const ch = headerLeft[i]!;
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
    } else if (ch === ';' && !inQuotes) {
      segments.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  segments.push(current);

  const name = segments[0]!.trim().toUpperCase();
  const params: Record<string, string> = {};
  const quotedParams = new Set<string>();
  for (let i = 1; i < segments.length; i += 1) {
    const seg = segments[i]!;
    const eq = seg.indexOf('=');
    if (eq > 0) {
      const k = seg.slice(0, eq).trim().toUpperCase();
      const rawVal = seg.slice(eq + 1).trim();
      if (rawVal.length >= 2 && rawVal.startsWith('"') && rawVal.endsWith('"')) {
        params[k] = rawVal.slice(1, -1);
        quotedParams.add(k);
      } else {
        params[k] = rawVal;
      }
    }
  }
  return { name, params, quotedParams };
}

function normalizeRsvpStatus(raw?: string): RsvpStatus {
  const upper = (raw ?? 'NEEDS-ACTION').trim().toUpperCase();
  if (upper === 'ACCEPTED' || upper === 'DECLINED' || upper === 'TENTATIVE' || upper === 'NEEDS-ACTION') {
    return upper;
  }
  return 'NEEDS-ACTION';
}

/** Parse VEVENT blocks from an RFC 5545 iCalendar (`.ics`) payload including TZID, EXDATE, RDATE, RECURRENCE-ID, ORGANIZER, and ATTENDEE. */
/** The most events the agent is given for one question. */
const MAX_AGENT_EVENTS = 500;
/** So much of the notes of all these events together, but at least the start of each. */
const AGENT_NOTES_CHARS = 8_000;
const MIN_AGENT_NOTE_CHARS = 80;
/** How many stored events are looked at in one go for whether their calendar still has them. */
const ROWS_AT_A_STRETCH = 200;
/** So much of the notes of stored events is read in one go, which takes a few milliseconds. */
const NOTE_BYTES_AT_A_STRETCH = 1024 * 1024;
/** How many events go in one go. Each is taken out of every index as well. */
const ROWS_REMOVED_AT_A_STRETCH = 20;
/** A year of a busy calendar, with every date of its series. */
const MAX_RANGE_EVENTS = 5_000;
const MAX_SAFE_DATE_MS = 8_639_000_000_000_000;
const MAX_ICAL_DURATION_MS = 1_000 * 366 * 86_400_000;

/**
 * Parse an RFC 5545 §3.3.6 DURATION (`P1D`, `PT1H30M`, `P2W`, `-PT15M`) into milliseconds.
 */
export function parseICalDuration(value: string): number {
  const trimmed = value.trim();
  const match = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(trimmed);
  if (!match || trimmed.endsWith('T') || trimmed.replace(/^[+-]/, '') === 'P') {
    throw new Error(`Unrecognised iCalendar DURATION value: ${value}`);
  }
  const [, sign, weeks, days, hours, minutes, seconds] = match;
  const ms = (((Number(weeks ?? 0) * 7 + Number(days ?? 0)) * 24 + Number(hours ?? 0)) * 60 + Number(minutes ?? 0)) * 60_000
    + Number(seconds ?? 0) * 1000;
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_ICAL_DURATION_MS) {
    throw new Error(`iCalendar DURATION exceeds maximum supported range: ${value}`);
  }
  return sign === '-' ? -ms : ms;
}

export function icsEventId(calendarId: string, uid: string, accountId?: string): string {
  const scope = createHash('sha256').update(`${accountId ?? ''}::${calendarId}`).digest('hex').slice(0, 10);
  const safePrefix = uid.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 32);
  const uidHash = createHash('sha256').update(uid).digest('hex').slice(0, 12);
  return `ics_${scope}_${safePrefix}_${uidHash}`;
}

export function gcalEventId(calendarId: string, remoteEventId: string, accountId?: string): string {
  const scope = createHash('sha256').update(`${accountId ?? ''}::${calendarId}`).digest('hex').slice(0, 10);
  return `gcal_${scope}_${remoteEventId}`;
}

/** Where a CalDAV server has an event, which can be a series with all its dates. */
const placeOf = (accountId: string | undefined, href: string): string => `${accountId ?? ''} ${href}`;

export function msgraphEventId(calendarId: string, remoteEventId: string, accountId?: string): string {
  const scope = createHash('sha256').update(`${accountId ?? ''}::${calendarId}`).digest('hex').slice(0, 10);
  return `msgraph_${scope}_${remoteEventId}`;
}

/** What tells a synced event in the store from the others of its source. */
interface SyncedRow {
  readonly row: number;
  readonly id: string;
  readonly remote_uid: string | null;
  readonly remote_href: string | null;
  readonly recurrence_id: string | null;
  readonly series_uid: string | null;
  readonly start_ms: number;
  readonly end_ms: number;
}

/** Where stored events came from: a feed, or a calendar of an account or of the environment. */
interface EventSource {
  readonly calendarId: string;
  readonly accountId?: string | undefined;
  readonly subscriptionId?: string | undefined;
}

/** The UIDs in a calendar file, also of events that could not be read. */
function icsUids(icsText: string): ReadonlySet<string> {
  return new Set([...icsText.replace(/\r?\n[ \t]/g, '').matchAll(/^UID[^:\r\n]*:(.*)$/gim)].map((m) => m[1]!.trim()));
}

/** An event the source still has, in a form that could not be read this time (without a start, for example). A date that was moved back is not. */
function isUnreadEvent(row: SyncedRow, uids: ReadonlySet<string>): boolean {
  return row.recurrence_id === null && row.remote_uid !== null && uids.has(row.remote_uid);
}

/** A date or time as it stands in the file, before its zone is worked out. */
interface RawIcsTime {
  readonly value: string;
  readonly tzid: string | undefined;
}

export interface ParsedIcsEvent {
  readonly id?: string | undefined;
  /** The ids older versions gave a moved date whose time they took for another one. */
  readonly formerIds?: readonly string[] | undefined;
  readonly calendarId: string;
  readonly title: string;
  readonly startIso: string;
  readonly endIso: string;
  readonly allDay?: boolean | undefined;
  readonly cancelled?: boolean | undefined;
  readonly timeZone?: string | undefined;
  readonly location?: string | undefined;
  readonly notes?: string | undefined;
  readonly rrule?: string | undefined;
  readonly exdates?: readonly string[] | undefined;
  readonly rdates?: readonly string[] | undefined;
  readonly recurrenceId?: string | undefined;
  readonly organizer?: string | undefined;
  readonly attendees?: readonly CalendarAttendee[] | undefined;
  readonly remoteUid?: string | undefined;
}

/** The calendar of the events of a file that is given no name. */
const FILE_CALENDAR = 'imported';

/** `localTimeZone` is the clock for times the file gives without a zone (default: this computer's). */
export function parseIcsEvents(
  icsText: string,
  calendarId = FILE_CALENDAR,
  accountId?: string,
  localTimeZone?: string,
): ParsedIcsEvent[] {
  const lines = [...unfoldedLines([icsText])];
  const read = createIcsEventReader(calendarId, accountId, createIcsTimeReader(lines, localTimeZone));
  return lines.map(read).filter((ev): ev is ParsedIcsEvent => ev !== undefined);
}

/** A rule out of a file, as it is stored. One that is damaged or longer than any real one is cut, and the sign for that keeps it from being read. */
function storedRule(rrule: string): string {
  const rule = rrule.trim();
  const [readable = ''] = rule.split(/[\r\n\0]/, 1);
  return readable === rule && rule.length <= MAX_RRULE_LENGTH ? rule : `${firstChars(readable, 1_000)}${CUT_RULE}`;
}

/** Reads the unfolded lines of a calendar one after the other. The line that ends an event gives that event, if it can be read. */
function createIcsEventReader(
  calendarId: string,
  accountId: string | undefined,
  times: IcsTimeReader,
): (rawLine: string) => ParsedIcsEvent | undefined {
  let isFromGoogle = false;
  let inEvent = false;
  let childDepth = 0;
  let uid = '';
  let summary = '';
  let dtStartRaw = '';
  let dtStartTzid: string | undefined;
  let dtEndRaw = '';
  let dtEndTzid: string | undefined;
  let durationRaw = '';
  let location = '';
  let description = '';
  let rrule = '';
  let exdatesRaw: RawIcsTime[] = [];
  let rdatesRaw: RawIcsTime[] = [];
  let recurrenceRaw: RawIcsTime | undefined;
  let organizer: string | undefined;
  let attendees: CalendarAttendee[] = [];
  let cancelled = false;

  const unescapeIcs = (s: string): string =>
    s.replace(/\\([nN,\\;])/g, (_, ch: string) => (ch === 'n' || ch === 'N' ? '\n' : ch));

  return (rawLine) => {
    const line = rawLine.trim();
    if (/^BEGIN:VEVENT$/i.test(line)) {
      inEvent = true;
      childDepth = 0;
      uid = ''; summary = ''; dtStartRaw = ''; dtStartTzid = undefined; dtEndRaw = ''; dtEndTzid = undefined; durationRaw = '';
      location = ''; description = ''; rrule = ''; exdatesRaw = []; rdatesRaw = [];
      recurrenceRaw = undefined; organizer = undefined; attendees = []; cancelled = false;
      return undefined;
    }
    if (/^END:VEVENT$/i.test(line)) {
      inEvent = false;
      childDepth = 0;
      const startParsed = times.read(dtStartRaw, dtStartTzid);
      if (startParsed) {
        const startMs = Date.parse(startParsed.iso);
        if (Number.isNaN(startMs)) return undefined;
        const endParsed = times.read(dtEndRaw, dtEndTzid ?? dtStartTzid);
        const listed = (raw: readonly RawIcsTime[]): string[] =>
          raw.map((r) => times.readListedDate(r.value, r.tzid, startParsed)?.iso).filter((iso): iso is string => iso !== undefined);
        const exdates = listed(exdatesRaw);
        const rdates = listed(rdatesRaw);
        const recurrenceId = recurrenceRaw
          ? times.readRecurrenceId(recurrenceRaw.value, recurrenceRaw.tzid, startParsed)?.iso
          : undefined;
        let durationMs: number | undefined;
        if (!endParsed && durationRaw) {
          try {
            const parsedDur = parseICalDuration(durationRaw);
            if (parsedDur >= 0) durationMs = parsedDur;
          } catch {
            // Fall back to default 1h duration if DURATION is malformed
          }
        }
        let endMs = Number.NaN;
        if (endParsed) {
          const parsedEndMs = Date.parse(endParsed.iso);
          // RFC 5545 VALUE=DATE DTEND is exclusive (next day); subtract 1 second so all-day events do not bleed into the next day
          endMs = endParsed.dateOnly && !Number.isNaN(parsedEndMs) && parsedEndMs > startMs
            ? Math.max(startMs, parsedEndMs - 1000)
            : parsedEndMs;
        } else if (durationMs !== undefined) {
          const adjusted = startParsed.dateOnly && durationMs >= 86_400_000 ? durationMs - 1000 : durationMs;
          const candidateEndMs = startMs + adjusted;
          endMs = Number.isFinite(candidateEndMs) && Math.abs(candidateEndMs) <= MAX_SAFE_DATE_MS
            ? candidateEndMs
            : startMs + (startParsed.dateOnly ? 86_400_000 - 1000 : 3_600_000);
        } else if (startParsed.dateOnly) {
          // RFC 5545 §3.6.1: DATE-only VEVENT without DTEND/DURATION lasts 1 full day (23:59:59 inclusive)
          endMs = startMs + 86_400_000 - 1000;
        } else {
          endMs = startMs + 3_600_000;
        }
        if (!Number.isFinite(endMs) || Math.abs(endMs) > MAX_SAFE_DATE_MS || endMs < startMs) return undefined;
        const endIso = new Date(endMs).toISOString();
        const baseId = uid ? icsEventId(calendarId, uid, accountId) : undefined;
        const id = baseId && recurrenceId ? `${baseId}@${Date.parse(recurrenceId)}` : baseId;
        const formerIds = baseId && recurrenceRaw
          ? times.formerRecurrenceIds(recurrenceRaw.value, recurrenceRaw.tzid, startParsed)
              .map((iso) => `${baseId}@${Date.parse(iso)}`)
              .filter((former) => former !== id)
          : [];
        const written = unescapeIcs(description);
        const notes = isFromGoogle ? readGoogleNotes(written) : written;
        return {
          ...(id ? { id } : {}),
          ...(formerIds.length > 0 ? { formerIds } : {}),
          calendarId,
          title: unescapeIcs(summary).trim() || NO_TITLE,
          startIso: startParsed.iso,
          endIso,
          ...(startParsed.dateOnly ? { allDay: true } : {}),
          ...(cancelled ? { cancelled } : {}),
          ...(startParsed.timeZone ? { timeZone: startParsed.timeZone } : {}),
          ...(location ? { location: unescapeIcs(location) } : {}),
          ...(notes ? { notes } : {}),
          ...(rrule.trim() ? { rrule: storedRule(rrule) } : {}),
          ...(exdates.length > 0 ? { exdates } : {}),
          ...(rdates.length > 0 ? { rdates } : {}),
          ...(recurrenceId ? { recurrenceId } : {}),
          ...(organizer ? { organizer } : {}),
          ...(attendees.length > 0 ? { attendees } : {}),
          ...(uid ? { remoteUid: uid } : {}),
        };
      }
      return undefined;
    }
    if (!inEvent) {
      if (/^BEGIN:VCALENDAR$/i.test(line)) isFromGoogle = false;
      else if (MADE_BY_GOOGLE_RE.test(line)) isFromGoogle = true;
      return undefined;
    }
    if (/^BEGIN:/i.test(line)) {
      childDepth += 1;
      return undefined;
    }
    if (/^END:/i.test(line) && childDepth > 0) {
      childDepth -= 1;
      return undefined;
    }
    if (childDepth > 0) return undefined;
    const colon = findUnquotedColon(line);
    if (colon <= 0) return undefined;
    const { name, params, quotedParams } = parseIcsPropertyParams(line.slice(0, colon));
    const val = line.slice(colon + 1);
    if (name === 'UID') uid = val;
    else if (name === 'SUMMARY') summary = val;
    else if (name === 'STATUS') cancelled = val.trim().toUpperCase() === 'CANCELLED';
    else if (name === 'DTSTART') { dtStartRaw = val; dtStartTzid = params['TZID']; }
    else if (name === 'DTEND') { dtEndRaw = val; dtEndTzid = params['TZID']; }
    else if (name === 'DURATION') durationRaw = val;
    else if (name === 'LOCATION') location = val;
    else if (name === 'DESCRIPTION') description = val;
    else if (name === 'RRULE') rrule = val;
    // These are read at the end of the event: what they mean depends on its DTSTART, which may come after them.
    else if (name === 'EXDATE') exdatesRaw.push(...val.split(',').map((value) => ({ value, tzid: params['TZID'] })));
    // Also a stretch of time, whose start counts.
    else if (name === 'RDATE') rdatesRaw.push(...val.split(',').map((date) => ({ value: date.split('/', 1)[0]!, tzid: params['TZID'] })));
    else if (name === 'RECURRENCE-ID') recurrenceRaw = { value: val, tzid: params['TZID'] };
    else if (name === 'ORGANIZER') {
      organizer = val.replace(/^mailto:/i, '').trim();
    } else if (name === 'ATTENDEE') {
      const email = val.replace(/^mailto:/i, '').trim();
      if (email && isSafeAttendeeEmail(email)) {
        const cnVal = params['CN'];
        attendees.push({
          email,
          ...(cnVal ? { name: quotedParams.has('CN') ? cnVal : unescapeIcs(cnVal) } : {}),
          status: normalizeRsvpStatus(params['PARTSTAT']),
        });
      }
    }
    return undefined;
  };
}

/**
 * Whether a series is certainly over at `fromMs`. That spares working out its dates: a calendar of some years holds thousands
 * of finished series. In doubt it says no.
 */
function isSeriesOver(row: Pick<CalendarEventRow, 'rrule' | 'rdates_json' | 'start_ms' | 'end_ms'>, fromMs: number): boolean {
  if (!row.rrule || row.rdates_json) return false;
  const lastsMs = Math.max(0, row.end_ms - row.start_ms);
  const until = /(?:^|;)UNTIL=(\d{4})(\d{2})(\d{2})(?:T(?:[01]\d|2[0-3])[0-5]\d[0-5]\dZ?)?(?:;|$)/.exec(row.rrule);
  if (until && isValidCalendarDate(Number(until[1]), Number(until[2]), Number(until[3]))) {
    // Two days: the date may be on the clock of any time zone, and the time of day comes on top.
    const untilMs = safeUtcDateMs(Number(until[1]), Number(until[2]) - 1, Number(until[3])) + 2 * DAY_MS;
    return Math.max(row.start_ms, untilMs) + lastsMs < fromMs;
  }
  const simple = /^FREQ=(DAILY|WEEKLY)(?:;(?:INTERVAL=\d+|COUNT=\d+|WKST=[A-Z]{2}))*$/.exec(row.rrule);
  const count = Number(/;COUNT=(\d+)/.exec(row.rrule)?.[1] ?? 0);
  if (!simple || count < 1) return false;
  const interval = Number(/;INTERVAL=(\d+)/.exec(row.rrule)?.[1] ?? 1);
  return row.start_ms + (count + 1) * interval * (simple[1] === 'DAILY' ? DAY_MS : 7 * DAY_MS) + 2 * DAY_MS + lastsMs < fromMs;
}

/**
 * Take one date out of the series in a remote iCalendar resource: the event that replaces it, if it was changed, goes, and
 * the series is told to skip it. `dateIso` is the date the series gives it, not the one it may have been moved to.
 */
export function removeDateFromIcs(
  icsData: string,
  dateIso: string,
  remoteUid?: string,
  localTimeZone?: string,
): { readonly kind: 'put'; readonly icsData: string } | { readonly kind: 'delete_standalone' } | { readonly kind: 'refuse' } {
  const targetMs = Date.parse(dateIso);
  if (!Number.isFinite(targetMs)) return { kind: 'refuse' };
  const unfoldedLines = icsData.replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
  const times = createIcsTimeReader(unfoldedLines, localTimeZone);

  interface VeventBlock {
    readonly startIdx: number;
    readonly endIdx: number;
    readonly uid: string;
    readonly start: RawIcsTime | undefined;
    readonly startTime: IcsTime | null;
    readonly recurrenceMs: number | null;
    readonly hasRecurrence: boolean;
    readonly existingExdateMs: Set<number>;
  }

  const blocks: VeventBlock[] = [];
  let inEvent = false;
  let blockStart = -1;
  let childDepth = 0;
  let uid = '';
  let start: RawIcsTime | undefined;
  let recurrence: RawIcsTime | undefined;
  let exdates: RawIcsTime[] = [];
  let hasRecurrence = false;

  for (let i = 0; i < unfoldedLines.length; i += 1) {
    const trimmed = unfoldedLines[i]!.trim();
    if (!inEvent) {
      if (/^BEGIN:VEVENT$/i.test(trimmed)) {
        inEvent = true;
        blockStart = i;
        childDepth = 0;
        uid = '';
        start = undefined;
        recurrence = undefined;
        exdates = [];
        hasRecurrence = false;
      }
      continue;
    }
    if (/^END:VEVENT$/i.test(trimmed)) {
      const startTime = start ? times.read(start.value, start.tzid) : null;
      const recurrenceTime = recurrence ? times.readRecurrenceId(recurrence.value, recurrence.tzid, startTime) : null;
      blocks.push({
        startIdx: blockStart,
        endIdx: i,
        uid,
        start,
        startTime,
        recurrenceMs: recurrenceTime ? Date.parse(recurrenceTime.iso) : null,
        hasRecurrence,
        existingExdateMs: new Set(exdates.map((ex) => Date.parse(times.readListedDate(ex.value, ex.tzid, startTime)?.iso ?? ''))),
      });
      inEvent = false;
      blockStart = -1;
      childDepth = 0;
      continue;
    }
    if (/^BEGIN:/i.test(trimmed)) {
      childDepth += 1;
      continue;
    }
    if (/^END:/i.test(trimmed) && childDepth > 0) {
      childDepth -= 1;
      continue;
    }
    if (childDepth > 0) continue;
    const colon = findUnquotedColon(unfoldedLines[i]!);
    if (colon <= 0) continue;
    const { name, params } = parseIcsPropertyParams(unfoldedLines[i]!.slice(0, colon));
    const val = unfoldedLines[i]!.slice(colon + 1);
    if (name === 'UID') uid = val.trim();
    else if (name === 'RRULE' || name === 'RDATE') hasRecurrence = true;
    else if (name === 'DTSTART') start = { value: val, tzid: params['TZID'] };
    else if (name === 'RECURRENCE-ID') recurrence = { value: val, tzid: params['TZID'] };
    else if (name === 'EXDATE') exdates.push(...val.split(',').map((value) => ({ value, tzid: params['TZID'] })));
  }

  if (blocks.length === 0) return { kind: 'refuse' };

  const isWanted = (blk: VeventBlock): boolean => !remoteUid || !blk.uid || blk.uid === remoteUid;
  const removedIndices = new Set<number>();
  for (let b = 0; b < blocks.length; b += 1) {
    const blk = blocks[b]!;
    if (blk.recurrenceMs === targetMs && isWanted(blk)) {
      removedIndices.add(b);
    }
  }
  const hasSeries = blocks.some((blk) => blk.recurrenceMs === null && blk.hasRecurrence && isWanted(blk));
  if (removedIndices.size === 0 && !hasSeries) return { kind: 'refuse' };
  if (removedIndices.size === blocks.length) {
    // Only safe to HTTP DELETE if the remote resource contained exclusively this standalone override VEVENT
    return blocks.length === 1 ? { kind: 'delete_standalone' } : { kind: 'refuse' };
  }

  // The skipped date has to be in the form the series start is in: a date, a time without a zone, or a moment.
  const exdateLine = (blk: VeventBlock): string => {
    const compact = (ms: number): string => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, '');
    if (blk.startTime?.dateOnly) return `EXDATE;VALUE=DATE:${compact(targetMs).slice(0, 8)}`;
    if (blk.start && !blk.start.tzid && !/Z$/i.test(blk.start.value.trim())) {
      return `EXDATE:${compact(clockAsUtcMs(targetMs, blk.startTime?.timeZone ?? 'UTC'))}`;
    }
    return `EXDATE:${compact(targetMs)}Z`;
  };
  const removeLineRanges = blocks
    .filter((_, idx) => removedIndices.has(idx))
    .map((blk) => ({ start: blk.startIdx, end: blk.endIdx }));
  const exdateInsertBefore = new Map<number, string>();
  for (let b = 0; b < blocks.length; b += 1) {
    if (removedIndices.has(b)) continue;
    const blk = blocks[b]!;
    if (blk.recurrenceMs === null && blk.hasRecurrence && isWanted(blk) && !blk.existingExdateMs.has(targetMs)) {
      exdateInsertBefore.set(blk.endIdx, exdateLine(blk));
    }
  }

  const outLines: string[] = [];
  for (let i = 0; i < unfoldedLines.length; i += 1) {
    if (removeLineRanges.some((r) => i >= r.start && i <= r.end)) continue;
    const exdate = exdateInsertBefore.get(i);
    if (exdate) outLines.push(foldIcsLine(exdate));
    // L-4: Always re-fold ICS lines at 75 UTF-8 octets per RFC 5545 before CalDAV PUT.
    outLines.push(foldIcsLine(unfoldedLines[i]!));
  }
  return { kind: 'put', icsData: outLines.join('\r\n') };
}

/** What an answer to an invitation is for. */
interface Invitation {
  /** The event that gets the answer. One date of a series may not be stored yet as the event of its own that it becomes. */
  readonly event: CalendarEventRecord;
  /** The time the series has for the date, when that is meant alone. */
  readonly dateIso?: string | undefined;
  /** The dates of a series that are events of their own and get the answer too. */
  readonly dates: readonly CalendarEventRecord[];
  /** Of a whole series at Google or Microsoft. */
  readonly seriesUid?: string | undefined;
}

const isInvited = (attendees: readonly CalendarAttendee[] = [], email: string): boolean =>
  attendees.some((one) => one.email.toLowerCase() === email.toLowerCase());

const answerIn = (attendees: readonly CalendarAttendee[] = [], email: string): RsvpStatus | null =>
  attendees.find((one) => one.email.toLowerCase() === email.toLowerCase())?.status ?? null;

const withAnswer = (attendees: readonly CalendarAttendee[] = [], email: string, status: RsvpStatus): readonly CalendarAttendee[] => (isInvited(attendees, email)
  ? attendees.map((one) => (one.email.toLowerCase() === email.toLowerCase() ? { ...one, status } : one))
  : [...attendees, { email, status }]);

interface CaldavSyncInput {
  readonly url?: string | undefined;
  readonly accountId?: string | undefined;
  readonly username?: string | undefined;
  readonly password?: string | undefined;
  readonly calendarId?: string | undefined;
  readonly fromIso?: string | undefined;
  readonly toIso?: string | undefined;
}

interface CaldavTarget {
  readonly account: CalendarAccountRecord | null;
  readonly config: CaldavConfig;
}

/** How it stands with the events of another calendar or a feed. */
interface CalendarStanding {
  readonly lastSyncedAt?: number | undefined;
  readonly problem?: string | undefined;
}

const ACCOUNT_KINDS: Readonly<Record<CalendarAccountProvider, string>> = { 'google-oauth': 'Google OAuth', 'msgraph-oauth': 'Microsoft Graph', caldav: 'CalDAV' };

/** Stands for the list of an account where a calendar would. */
const listOf = (source: string): SyncedCalendar => ({ source, calendarId: '', address: '' });

const nameOf = (calendar: AccountCalendar): string => calendar.name ?? (isFirstCalendar(calendar) ? 'Main calendar' : calendar.calendarId);
/** What the calendars are called that are set up through secrets instead of an account. */
const WITHOUT_ACCOUNT = { 'google-oauth': 'Google Calendar', caldav: 'CalDAV' } as const;

/** An account, or one of `FROM_ENVIRONMENT`. */
interface ConnectedAccount {
  readonly source: string;
  readonly provider: CalendarAccountProvider;
  readonly label: string;
}

/** Why a calendar did not give its events. Nothing is wrong when it is not wanted here any more. */
const problemOf = (work: Promise<unknown>): Promise<string | undefined> =>
  work.then(() => undefined, (err: unknown) => (err instanceof NotWantedError ? undefined : asSyncError(err).message));

/** What `work` gives, or the reason of the signal as soon as that is aborted. */
async function untilStopped<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  let stop = (): void => {};
  const stopped = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    signal.addEventListener('abort', stop, { once: true });
  });
  return Promise.race([work, stopped]).finally(() => signal.removeEventListener('abort', stop));
}

/** A time that somebody looks at, with as many events as are wanted of it. */
interface Wish {
  readonly wanted: Stretch;
  readonly limit: number;
  readonly done: () => void;
  readonly failed: (err: unknown) => void;
}

/** A calendar at Google or Microsoft with all of its events. */
interface WholeCalendar {
  /** With this the ids begin that its events are stored under. */
  readonly idPrefix: string;
  readonly events: Iterable<FileEvent>;
}

/** What counts for a reading of a connected calendar while it goes on. */
interface Reading {
  /** Throws as soon as the calendar is not wanted here any more. */
  readonly assertWanted: () => void;
  /** What was deleted or answered here since it began. */
  readonly changed: ReadonlySet<string>;
}

/** What Google listed of a time. */
interface GoogleListing {
  readonly synced: number;
  /** The time in which nothing is missing. */
  readonly complete: Stretch;
  /** Google's clock when it was asked, or a little earlier. */
  readonly mark: string | undefined;
}

export class CalendarStore {
  readonly accounts: CalendarAccountRegistry;
  private readonly feedSyncs = new Map<string, Promise<{ readonly notModified: boolean; readonly imported: number }>>();
  private readonly feedsBeingRemoved = new Set<string>();
  private readonly accountsBeingRemoved = new Set<string>();
  private readonly disposeController = new AbortController();
  private disposed = false;
  private readonly notice: ChangeNotice;
  private readonly news: NewsOfCalendars | undefined;
  private readonly marks: SyncMarks;
  readonly calendars: AccountCalendars;
  private readonly keeper: CalendarKeeper;
  /** How often the events of each calendar were taken away. A sync that was begun before that ends. */
  private readonly timesCleared = new Map<string, number>();
  /**
   * The CalDAV calendars with events that can't be read, and what the server said about the whole calendar then. While
   * that stays the same, all of it is read again only now and then.
   */
  private readonly withUnread = new Map<string, { readonly mark: string; readonly why: CalendarSyncError; readonly at: number; readonly times: number }>();
  private readonly lookedAt = new LookedAt();
  private readonly changedHere = new ChangedHere();
  /** The times that are to be read of each calendar, for somebody who looks at them. */
  private readonly wishes = new Map<string, Wish[]>();
  /** The calendars set up without an account, which are looked for now and then only. */
  private withoutAccount: { readonly at: number; readonly providers: ReadonlyArray<keyof typeof FROM_ENVIRONMENT> } | undefined;
  private readonly heldKeys = new HeldKeys((source) => this.keysOutside(source));
  /** The events of a large calendar take a moment to go. When it is switched on again meanwhile, that waits for the end of it. */
  private readonly turning = new Map<string, Promise<void>>();

  constructor(
    private readonly db: Database,
    private readonly options?: {
      readonly secretResolver?: ((key: string) => string | undefined) | undefined;
      readonly secretResolverAsync?: ((key: string) => Promise<string | undefined>) | undefined;
      readonly vaultSecretResolverAsync?: ((key: string) => Promise<string | undefined>) | undefined;
      /** What is known of a key, or of what a reference leads to, that another password manager keeps, without waiting for that one. */
      readonly outsideKey?: ((key: string) => OutsideKey | undefined) | undefined;
      readonly secretStore?: CalendarSecretStorePort | undefined;
      readonly fetchImpl?: typeof fetch | undefined;
      readonly dnsLookupFn?: DnsLookupFn | undefined;
      readonly exposure?: ExposureTracker | undefined;
      readonly taintLedger?: UntrustedContentLedger | undefined;
      readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
      readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
      readonly getTimeZone?: (() => string | undefined) | undefined;
      readonly onChanged?: (() => void) | undefined;
      readonly onNews?: ((news: readonly CalendarNews[]) => void) | undefined;
      /** Writes much bit by bit, without others waiting for the disk. */
      readonly writeInSteps?: WriteInSteps | undefined;
    },
  ) {
    runSchemaMigrations(this.db, 'mod-calendar', MOD_CALENDAR_MIGRATIONS, {
      allowBaselineChecksumAdoption: true,
    });
    const { onChanged, onNews } = this.options ?? {};
    this.news = onNews && new NewsOfCalendars(onNews, {
      isStillToCome: (ev) => (ev.rrule || ev.rdates ? !isSeriesOver({
        rrule: ev.rrule ?? null, rdates_json: ev.rdates ? JSON.stringify(ev.rdates) : null, start_ms: Date.parse(ev.startIso), end_ms: Date.parse(ev.endIso),
      }, Date.now()) : Date.parse(ev.endIso) >= Date.now()),
      wasTimeRead: (ev) => this.wasTimeRead(ev),
      seriesOf: (ev) => ev.seriesUid ?? CalendarStore.seriesIdOf(ev),
      asPlanned: (date) => {
        const series = this.seriesOf(date);
        return series ? CalendarStore.dateAt(series, Date.parse(date.recurrenceId!)) : undefined;
      },
      dateAt: (series, startIso) => CalendarStore.dateAt(series, Date.parse(startIso)),
      nextDate: (series) => this.nextDate(series),
      describe: (events) => this.listForAgent(events),
    });
    this.notice = new ChangeNotice(() => {
      onChanged?.();
      this.news?.send();
    });
    this.marks = new SyncMarks(this.db);
    this.calendars = new AccountCalendars(this.db);
    this.keeper = new CalendarKeeper(() => this.syncSources(), this.notice.changed);
    this.accounts = new CalendarAccountRegistry(
      this.db,
      this.options?.secretStore,
      this.options?.fetchImpl ?? fetch,
      this.options?.dnsLookupFn,
      this.options?.secretResolverAsync ?? this.options?.vaultSecretResolverAsync,
      this.disposeController.signal,
      {
        changed: this.notice.changed,
        connected: (id) => {
          this.notice.changed();
          this.beginAnew(id);
        },
      },
      this.options?.outsideKey,
    );
  }

  /** What was known of the calendars of an account does not count any more, now that it was connected or signed in again. */
  private beginAnew(source: string): void {
    const isOfIt = (key: string): boolean => key === source || key.startsWith(`${source}\0`);
    for (const key of [...this.withUnread.keys()].filter(isOfIt)) this.withUnread.delete(key);
    this.lookedAt.forget(isOfIt);
    void this.keeper.begin(source);
  }

  dispose(): void {
    this.disposed = true;
    this.keeper.stop();
    this.notice.end();
    this.disposeController.abort(new Error(SWITCHED_OFF));
  }

  private assertNotDisposed(): void {
    if (this.disposed || this.disposeController.signal.aborted) {
      throw new Error(SWITCHED_OFF);
    }
  }

  /** From now on the connected calendars and the feeds are synced by themselves. */
  keepInStep(): void {
    this.keeper.start();
  }

  /** How it stands with a feed, or with one calendar. */
  standingOf(id: string, lastSyncedAt: number | null | undefined): CalendarStanding {
    const problem = this.keeper.problemOf(id);
    return { ...(typeof lastSyncedAt === 'number' ? { lastSyncedAt } : {}), ...(problem === undefined ? {} : { problem }) };
  }

  /** How it stands with an account, or one of `FROM_ENVIRONMENT`, as a whole, and with each of its calendars. */
  accountStanding(source: string, provider: CalendarAccountProvider): CalendarStanding & {
    readonly calendars: ReadonlyArray<CalendarStanding & { readonly id: string; readonly address: string; readonly name: string; readonly isOn: boolean }>;
  } {
    const standing = (calendar: SyncedCalendar): CalendarStanding => this.standingOf(syncKey(calendar), this.marks.get(calendar)?.syncedAt);
    const calendars = this.calendars.of(source).map((calendar) => ({
      id: calendar.calendarId, address: calendar.address, name: nameOf(calendar), isOn: calendar.isOn, ...(calendar.isOn ? standing(calendar) : {}),
    }));
    const kept = this.keptOf(source, provider).map((calendar) => ({ name: nameOf(calendar), ...standing(calendar) }));
    const times = kept.flatMap(({ lastSyncedAt }) => lastSyncedAt ?? []);
    const failing = kept.filter((calendar) => calendar.problem !== undefined);
    // Mostly it is the same with all of them, such as a sign-in that has ended. Otherwise the reason stands beside each.
    const isSame = kept.every((calendar) => calendar.problem === kept[0]?.problem);
    const problem = this.heldKeys.awaited(source)
      ?? this.keeper.problemOf(syncKey(listOf(source)))
      ?? (isSame ? kept[0]?.problem : failing.length === 1 ? `${failing[0]!.name} is not up to date` : `${failing.length} of its calendars are not up to date`);
    return {
      calendars,
      ...(times.length > 0 && times.length === kept.length ? { lastSyncedAt: Math.min(...times) } : {}),
      ...(problem === undefined ? {} : { problem }),
    };
  }

  /** A secret was stored or deleted: a calendar that is signed in with it is tried again at once. */
  secretChanged(key: string): void {
    const provider = key === 'GOOGLE_CALENDAR_ACCESS_TOKEN' ? 'google-oauth' : key.startsWith('CALDAV_') ? 'caldav' : undefined;
    if (!provider) return;
    this.withoutAccount = undefined;
    const accounts = provider === 'caldav' ? this.accounts.listAccounts().filter((acc) => acc.provider === provider) : [];
    for (const id of [FROM_ENVIRONMENT[provider], ...accounts.map((acc) => acc.id)]) this.beginAnew(id);
  }

  /** What is known of the keys of an account, or of one of `FROM_ENVIRONMENT`, that another password manager keeps. */
  private keysOutside(source: string): readonly (OutsideKey | undefined)[] {
    const { outsideKey } = this.options ?? {};
    if (!outsideKey) return [];
    if (source === FROM_ENVIRONMENT['google-oauth']) return [outsideKey('GOOGLE_CALENDAR_ACCESS_TOKEN')];
    // A CalDAV account without a sign-in of its own takes the one of the settings.
    const isWithSettings = source === FROM_ENVIRONMENT.caldav
      || (this.accounts.getAccount(source)?.provider === 'caldav' && !this.accounts.readCredentials(source));
    if (!isWithSettings) return this.accounts.keysOutside(source);
    return ['CALDAV_PASSWORD', 'CALDAV_URL', 'CALDAV_USERNAME'].map((key) => outsideKey(key));
  }

  /** Another password manager gave a key, or said why it doesn't: the lists show that, and what could not be synced without the key is synced now. */
  outsideKeysHeard(): void {
    const changed = this.heldKeys.changed();
    for (const { id, isGiven } of changed) if (isGiven && this.keeper.hasProblem(id)) this.beginAnew(id);
    if (changed.length > 0) this.notice.changed();
  }

  /** The kinds of calendars that are set up through secrets or environment values. An account of the same kind takes their place. */
  async calendarsWithoutAccount(): Promise<ReadonlyArray<keyof typeof FROM_ENVIRONMENT>> {
    const now = Date.now();
    if (!this.withoutAccount || hasPassed(this.withoutAccount.at, SYNC_EVERY_MS, now)) {
      // One whose key can't be read is among them: syncing it gives the reason. Nothing here waits for another password manager.
      const isThere = async (key: string): Promise<boolean> =>
        this.options?.outsideKey?.(key) !== undefined || this.lookupDetailedAsync(key).then(({ present }) => present, () => true);
      const isSetUp = async (keys: readonly string[]): Promise<boolean> => (await Promise.all(keys.map(isThere))).every(Boolean);
      const [google, caldav] = await Promise.all([isSetUp(['GOOGLE_CALENDAR_ACCESS_TOKEN']), isSetUp(['CALDAV_URL', 'CALDAV_PASSWORD'])]);
      this.withoutAccount = { at: now, providers: [...(google ? ['google-oauth' as const] : []), ...(caldav ? ['caldav' as const] : [])] };
    }
    const kinds = new Set(this.accounts.listAccounts().map(({ provider }) => provider));
    return this.withoutAccount.providers.filter((provider) => !kinds.has(provider));
  }

  private async syncSources(): Promise<SyncSource[]> {
    const sourcesOf = (source: string, provider: CalendarAccountProvider): SyncSource[] => {
      const calendars = this.keptOf(source, provider).map((calendar) => ({
        id: syncKey(calendar),
        lastSyncedAt: this.marks.get(calendar)?.syncedAt ?? undefined,
        sync: () => this.keepCalendar(calendar, provider),
      }));
      const readAt = this.calendars.listReadAt(source);
      const list = { id: syncKey(listOf(source)), lastSyncedAt: readAt || undefined, sync: () => this.readCalendarList(source, provider) };
      return this.isListAwaited(source) ? [list] : [list, ...calendars];
    };
    return [
      ...this.accounts.listAccounts().filter(({ id }) => !this.accountsBeingRemoved.has(id)).flatMap(({ id, provider }) => sourcesOf(id, provider)),
      ...(await this.calendarsWithoutAccount()).flatMap((provider) => sourcesOf(FROM_ENVIRONMENT[provider], provider)),
      ...this.followedFeeds().map(({ id, lastSyncedAt }) => ({ id, lastSyncedAt, sync: () => this.syncFeedOnce(id) })),
    ];
  }

  /** The list of a new account comes first, for it says what is wanted. When it can't be read, the main calendar is synced without it. */
  private isListAwaited(source: string): boolean {
    return this.calendars.listReadAt(source) === undefined && this.keeper.problemOf(syncKey(listOf(source))) === undefined;
  }

  /** The calendars of an account that are kept up to date: those that are switched on, and its main one until its list was read. */
  private keptOf(source: string, provider: CalendarAccountProvider): AccountCalendar[] {
    const known = this.calendars.of(source);
    const isMainMissing = !this.calendars.listReadAt(source) && !known.some(isFirstCalendar);
    return [
      ...(isMainMissing ? [{ source, calendarId: FIRST_CALENDAR[provider], address: '', isOn: true }] : []),
      ...known.filter(({ isOn }) => isOn),
    ];
  }

  /** Reads which calendars an account has. One that it does not have any more goes here too, with its events. */
  private async readCalendarList(source: string, provider: CalendarAccountProvider): Promise<void> {
    const accountId = accountOf(source);
    const isCaldav = provider === 'caldav';
    const listed = await (isCaldav
      ? this.listCaldavCalendars(source)
      : provider === 'msgraph-oauth' && accountId ? this.accounts.listMicrosoftCalendars(accountId) : this.listGoogleCalendars(accountId))
      .catch((err: unknown) => {
        throw asSyncError(err, `The list of its calendars could not be read. ${err instanceof Error ? err.message : String(err)}`);
      });
    this.assertNotDisposed();
    if (accountId) this.assertAccountStillThere(accountId);
    for (const calendar of this.calendars.goneFrom(source, listed, isCaldav)) await this.removeEventsOf(calendar);
    if (accountId) this.assertAccountStillThere(accountId);
    const isNew = this.db.transaction(() => {
      const list = this.calendars.takeList(source, listed, isCaldav);
      for (const calendar of list.gone) this.clearCalendar(calendar);
      return list.isNew;
    })();
    if (isNew) this.notice.changed();
  }

  /**
   * The calendars at a CalDAV server. Where the account has the address of one of them, only that one was asked for, and it is
   * the main one. With the address of the server all of them are wanted, and there is no main one.
   */
  private async listCaldavCalendars(source: string): Promise<ListedCalendar[]> {
    const { config } = await this.caldavTarget({ accountId: accountOf(source) });
    const found = await findCaldavCalendars(config);
    const isOneAsked = found.some(({ isAsked }) => isAsked);
    const known = this.calendars.of(source);
    return found.map(({ url, name, isAsked }) => ({
      name,
      isOnAtFirst: isAsked || !isOneAsked,
      ...(isAsked && isSamePlace(url, config.baseUrl)
        ? { calendarId: FIRST_CALENDAR.caldav, address: '', at: url.endsWith('/') ? url : `${url}/` }
        : { calendarId: known.find(({ address }) => address === url)?.calendarId ?? url, address: url }),
    }));
  }

  /**
   * Connects an account. The calendars of a CalDAV server are looked for before, so that a wrong address or sign-in is told
   * while the person can still correct it. A server that does not answer now is asked again by itself.
   */
  async connectAccount(input: Parameters<CalendarAccountRegistry['registerAccount']>[0]): Promise<CalendarAccountRecord> {
    this.assertNotDisposed();
    const { provider, caldavUrl, credentials } = input;
    const id = input.id?.trim();
    const before = id ? this.accounts.getAccount(id) : null;
    if (provider === 'caldav' && caldavUrl?.trim()) {
      const url = assertSafeCaldavBaseUrl(caldavUrl);
      const openHost = await openlyOnInternet(url, 'the address of the CalDAV server', this.options?.dnsLookupFn);
      if (openHost !== undefined) throw new Error(notEncrypted('CALDAV_PASSWORD', openHost));
      const saved = before && isSameUser(before, input) ? before : undefined;
      // At a new address the saved sign-in is tried as well. One that can't be read now is told about later, beside the calendar.
      const password = credentials?.password || (saved && saved.caldavUrl !== url ? (await this.accounts.readCredentialsAsync(saved.id))?.password : undefined);
      if (password) {
        const username = credentials?.username || (saved && await this.accounts.userNameOf(saved.id)) || input.emailOrUser.trim();
        await this.discoverCalDav({ url, username, password }).catch((err: unknown) => {
          if (asSyncError(err).kind === 'refused') throw err;
        });
      }
      this.assertNotDisposed();
    }
    if (id && before && before.provider !== provider && credentials) {
      // It becomes another kind of calendar, which does not have the events of the former one.
      this.marks.forgetAllOf(id);
      await this.notice.after(() => this.removeAll('account_id = ? AND untrusted_external = 1', [id]));
    }
    return this.accounts.registerAccount(input);
  }

  /** Switches a calendar of an account on, which gets its events, or off, which takes them away. */
  turnCalendar(calendar: SyncedCalendar, isOn: boolean): Promise<void> {
    const key = syncKey(calendar);
    const turned = (this.turning.get(key) ?? Promise.resolve()).then(() => this.turnCalendarNow(calendar, isOn));
    this.turning.set(key, turned.catch(() => {}));
    return turned;
  }

  private async turnCalendarNow(calendar: SyncedCalendar, isOn: boolean): Promise<void> {
    const known = this.calendars.get(calendar);
    if (!known) throw new Error('The account does not have this calendar any more.');
    if (known.isOn === isOn) return;
    if (!isOn) await this.removeEventsOf(known);
    this.db.transaction(() => {
      this.calendars.store({ ...known, isOn });
      if (!isOn) this.clearCalendar(known);
    })();
    this.notice.changed();
    if (isOn) void this.keeper.beginOne(syncKey(known));
  }

  /** Takes away what came from a calendar. `removeEventsOf` does most of it before, bit by bit. */
  private clearCalendar(calendar: SyncedCalendar): void {
    this.forgetSync(calendar);
    const { where, values } = this.eventsFrom(calendar);
    this.db.query<unknown, Array<string | number | null>>(`DELETE FROM mod_calendar_events WHERE ${where}`).run(...values);
  }

  /** Removes the events that came from a calendar, before the calendar itself goes. Should the service stop halfway, the next start brings them back. */
  private removeEventsOf(calendar: SyncedCalendar): Promise<void> {
    this.forgetSync(calendar);
    const { where, values } = this.eventsFrom(calendar);
    return this.removeAll(where, values);
  }

  /** A sync of this calendar that is under way ends, and the next one reads all of it. */
  private forgetSync(calendar: SyncedCalendar): void {
    const key = syncKey(calendar);
    this.timesCleared.set(key, (this.timesCleared.get(key) ?? 0) + 1);
    this.withUnread.delete(key);
    this.marks.forget(calendar);
    this.lookedAt.forget((known) => known === key);
  }

  /** The stored events that came from a calendar. One of an account can also have been made here, and one without an account can come from a file. */
  private eventsFrom({ source, calendarId, address }: SyncedCalendar): { readonly where: string; readonly values: Array<string | number | null> } {
    const accountId = accountOf(source);
    const provider = accountId === undefined
      ? (source === FROM_ENVIRONMENT.caldav ? 'caldav' : 'google-oauth')
      : this.accounts.getAccount(accountId)?.provider;
    const start = provider === 'caldav' ? address : (provider === 'msgraph-oauth' ? msgraphEventId : gcalEventId)(calendarId, '', accountId);
    return {
      where: `untrusted_external = 1 AND account_id IS ? AND calendar_id = ? AND substr(${provider === 'caldav' ? 'remote_href' : 'id'}, 1, ?) = ?`,
      values: [accountId ?? null, calendarId, start.length, start],
    };
  }

  /** Removes an account with its events and its sign-in. Until all events are gone it can be removed again. */
  async removeAccount(id: string): Promise<boolean> {
    this.assertNotDisposed();
    this.accountsBeingRemoved.add(id);
    try {
      // Should the service stop halfway, the next start brings them back.
      this.marks.forgetAllOf(id);
      return await this.notice.after(async () => {
        await this.removeAll('account_id = ?', [id]);
        return this.accounts.removeAccount(id);
      });
    } finally {
      this.accountsBeingRemoved.delete(id);
    }
  }

  /** A calendar that gave its events is kept up to date from now on, also one that was asked for by its id and is not in the list of its account. */
  private keep(calendar: SyncedCalendar): void {
    const known = this.calendars.get(calendar);
    if (!known?.isOn) this.calendars.store({ ...calendar, name: known?.name, isOn: true });
  }

  /** For a sync that begins now: throws as soon as its calendar is not wanted here any more. */
  private assertWantedSince(calendar: SyncedCalendar): () => void {
    const key = syncKey(calendar);
    const accountId = accountOf(calendar.source);
    const times = this.timesCleared.get(key);
    return () => {
      this.assertNotDisposed();
      if (accountId) this.assertAccountStillThere(accountId);
      if (this.timesCleared.get(key) !== times) throw new NotWantedError('This calendar was switched off, or its account does not have it any more.');
    };
  }

  /** Gets the list of an account and the events of all its calendars that are switched on. How many events there are. */
  async syncAccount(provider: CalendarAccountProvider, accountId?: string): Promise<{ readonly synced: number }> {
    this.assertNotDisposed();
    if (accountId) this.accountAt(accountId, provider);
    const source = accountId ?? (provider === 'caldav' ? FROM_ENVIRONMENT.caldav : FROM_ENVIRONMENT['google-oauth']);
    await this.keeper.run(syncKey(listOf(source)), () => this.readCalendarList(source, provider)).catch((err: unknown) => {
      // The calendars that are known are synced without it. Why it did not come stands beside the account.
      if (asSyncError(err).kind === 'unreachable') throw err;
    });
    const kept = this.keptOf(source, provider);
    let synced = 0;
    const failed: Array<{ readonly calendar: AccountCalendar; readonly err: CalendarSyncError }> = [];
    await Promise.all(kept.map(async (calendar) => {
      try {
        const result = await this.syncCalendar(calendar, provider);
        synced += result.synced;
      } catch (err) {
        if (!(err instanceof NotWantedError)) failed.push({ calendar, err: asSyncError(err) });
      }
    }));
    const [first] = failed;
    if (!first) return { synced };
    const isAll = failed.length === kept.length && failed.every(({ err }) => err.message === first.err.message);
    throw isAll ? first.err : new CalendarSyncError(first.err.kind, failed.map(({ calendar, err }) => `${nameOf(calendar)}: ${err.message}`).join('\n'));
  }

  private syncCalendar(calendar: SyncedCalendar, provider: CalendarAccountProvider): Promise<{ readonly synced: number }> {
    const { source, calendarId, address } = calendar;
    const accountId = accountOf(source);
    if (provider === 'caldav') return this.syncCalDav({ accountId, calendarId, ...(address ? { url: address } : {}) });
    return this.keeper.run(syncKey(calendar), () => (provider === 'msgraph-oauth' && accountId
      ? this.readMicrosoftGraph(accountId, calendarId, this.assertWantedSince(calendar))
      : this.syncGoogle(calendar, this.assertWantedSince(calendar), true)));
  }

  private accountAt(accountId: string, provider: CalendarAccountProvider): CalendarAccountRecord {
    const account = this.accounts.getAccount(accountId);
    if (!account) throw new Error('This calendar is not connected.');
    if (account.provider !== provider) throw new Error(`This calendar is a ${ACCOUNT_KINDS[account.provider]} account, not a ${ACCOUNT_KINDS[provider]} account.`);
    return account;
  }

  /** Reads a calendar again when the other side says that something in it has changed, and once a day at any rate: the time that is read moves on. */
  private async keepCalendar(calendar: SyncedCalendar, provider: CalendarAccountProvider): Promise<void> {
    if (!this.isKept(calendar, provider)) return;
    const assertWanted = this.assertWantedSince(calendar);
    const accountId = accountOf(calendar.source);
    const known = this.marks.get(calendar);
    const isRecent = known !== null && !hasPassed(known.readAt, DAY_MS, Date.now());
    if (provider === 'google-oauth') {
      await this.syncGoogle(calendar, assertWanted);
    } else if (provider === 'caldav') {
      const target = await this.caldavTarget({ accountId, url: calendar.address || undefined });
      const mark = await caldavCalendarMark(target.config);
      const unread = this.withUnread.get(syncKey(calendar));
      if (unread?.mark === mark && !hasPassed(unread.at, Math.min(DAY_MS, SYNC_EVERY_MS * 2 ** unread.times), Date.now())) throw unread.why;
      if (isRecent && mark !== null && mark === known.mark) this.marks.isStillInStep(calendar, mark);
      else await this.readCaldav(target, { calendarId: calendar.calendarId }, { calendar, mark, assertWanted });
    } else if (accountId) {
      // Asking Microsoft for changes the first time goes through all events, so the events of a new account come first.
      const news = known && await this.accounts.microsoftGraphNews(accountId, known.mark, calendar.calendarId).catch((err: unknown) => {
        const { kind } = asSyncError(err);
        // Microsoft only promises the changes of the main calendar. Another one is read whole where it refuses them.
        if (kind === 'unreachable' || (kind === 'refused' && isFirstCalendar(calendar))) throw err;
        return null;
      });
      if (isRecent && news && !news.isNew) this.marks.isStillInStep(calendar, news.mark);
      else await this.readMicrosoftGraph(accountId, calendar.calendarId, assertWanted, undefined, news?.mark ?? null);
    }
  }

  /** It can have been switched off while others were synced before it. */
  private isKept(calendar: SyncedCalendar, provider: CalendarAccountProvider): boolean {
    return this.keptOf(calendar.source, provider).some((kept) => syncKey(kept) === syncKey(calendar));
  }

  /** The time a range covers, with its last moment. */
  static stretchOf(fromIso: string, toIso: string): Stretch {
    const stretch = { fromMs: parseStrictIso(fromIso, 'fromIso').ms, toMs: parseStrictIso(toIso, 'toIso').ms + 1 };
    if (stretch.toMs <= stretch.fromMs) throw new Error('Calendar range toIso cannot precede fromIso');
    return stretch;
  }

  /** The accounts, and what is set up through secrets instead of one. */
  private async connected(): Promise<ConnectedAccount[]> {
    const withoutAccount = await this.calendarsWithoutAccount();
    return [
      ...this.accounts.listAccounts().filter(({ id }) => !this.accountsBeingRemoved.has(id)).map(({ id, provider, label }) => ({ source: id, provider, label })),
      ...withoutAccount.map((provider) => ({ source: FROM_ENVIRONMENT[provider], provider, label: WITHOUT_ACCOUNT[provider] })),
    ];
  }

  private followedFeeds(): CalendarSubscriptionRecord[] {
    return this.accounts.listSubscriptions().filter(({ id }) => !this.feedsBeingRemoved.has(id));
  }

  /** Which calendars an account has is only known once its list was read. */
  private async awaitList(source: string, provider: CalendarAccountProvider): Promise<void> {
    if (!this.isListAwaited(source)) return;
    await this.keeper.run(syncKey(listOf(source)), async () => {
      if (this.isListAwaited(source)) await this.readCalendarList(source, provider);
    }).catch(() => {});
  }

  /** Names those of these calendars that had a problem, or their account when all of them had the same. `hereUntil`: see `since`. */
  private namesOfUnread(
    { source, label }: ConnectedAccount, asked: readonly AccountCalendar[], problems: ReadonlyArray<string | undefined>,
    hereUntil?: (calendar: AccountCalendar) => number | undefined,
  ): NotRead[] {
    if (accountOf(source) !== undefined && !this.accounts.getAccount(source)) return [];
    const isSame = problems.every((problem) => problem === problems[0]);
    return asked.flatMap((calendar, at) => {
      const problem = problems[at];
      if (problem === undefined || (isSame && at > 0)) return [];
      const named = isSame ? asked : [calendar];
      const until = named.flatMap((one) => hereUntil?.(one) ?? []);
      return [{
        calendar: isSame || isFirstCalendar(calendar) ? label : `${label} (${nameOf(calendar)})`,
        problem,
        ...(until.length === named.length ? { since: Math.min(...until) } : {}),
      }];
    });
  }

  /** What of this time a calendar has not given yet, or so long ago that it can be different by now. */
  private missingOf(calendar: SyncedCalendar, wanted: Stretch): Stretch[] {
    return partsWithout(wanted, [...(this.marks.get(calendar)?.kept ?? []), ...this.lookedAt.of(syncKey(calendar))]);
  }

  /**
   * Whether a connected calendar or a feed can have events in this time that are not here, also because it could not be read
   * when it was last asked. `readTime` gets them, or says why not.
   */
  async isTimeMissing(wanted: Stretch): Promise<boolean> {
    return (await this.connected()).some(({ source, provider }) => this.isListAwaited(source)
      || this.keptOf(source, provider).some((calendar) => this.keeper.problemOf(syncKey(calendar)) !== undefined || this.missingOf(calendar, wanted).length > 0))
      || this.followedFeeds().some(({ id, lastSyncedAt }) => lastSyncedAt === undefined || this.keeper.problemOf(id) !== undefined);
  }

  /**
   * Gets from the connected calendars and the feeds what they have in this time and did not give yet, or as much of it as
   * holds the first `limit` events. Says which of them could not give it, and what may be older than what they have now. One
   * that has a problem already is not asked, nor one whose key another password manager has not given yet: that is tried again
   * by itself.
   */
  async readTime(wanted: Stretch, limit: number): Promise<NotRead[]> {
    const ofAccounts = (await this.connected()).map(async (account) => {
      const { source, provider } = account;
      const awaited = this.heldKeys.awaited(source);
      if (awaited === undefined) await this.awaitList(source, provider);
      const asked = this.keptOf(source, provider);
      const problems = await Promise.all(asked.map((calendar) => {
        const known = this.keeper.problemOf(syncKey(calendar));
        return this.missingOf(calendar, wanted).length === 0 ? known : awaited ?? known ?? problemOf(this.lookAt(calendar, provider, { wanted, limit }));
      }));
      return this.namesOfUnread(account, asked, problems, (calendar) => (
        this.missingOf(calendar, wanted).length === 0 ? this.marks.get(calendar)?.syncedAt ?? undefined : undefined));
    });
    const ofFeeds = this.followedFeeds().map(async ({ id, label, lastSyncedAt: since }): Promise<NotRead[]> => {
      const problem = this.keeper.problemOf(id) ?? (since === undefined ? await problemOf(this.syncSubscription(id)) : undefined);
      return problem !== undefined && this.accounts.hasSubscription(id) ? [{ calendar: label, problem, ...(since === undefined ? {} : { since }) }] : [];
    });
    return (await Promise.all([...ofAccounts, ...ofFeeds])).flat();
  }

  /** Reads a time of a calendar once nothing else is under way with it. */
  private lookAt(calendar: SyncedCalendar, provider: CalendarAccountProvider, time: Pick<Wish, 'wanted' | 'limit'>): Promise<void> {
    const key = syncKey(calendar);
    return new Promise((done, failed) => {
      const wish: Wish = { ...time, done, failed };
      const waiting = this.wishes.get(key);
      if (waiting) {
        waiting.push(wish);
        return;
      }
      const wishes = [wish];
      this.wishes.set(key, wishes);
      this.keeper.run(key, () => this.readWishes(calendar, provider, wishes)).catch((err: unknown) => {
        for (const unread of wishes) unread.failed(err);
      });
    });
  }

  /** What was asked for last comes first: it is what somebody looks at now, who has gone on from the times before. */
  private async readWishes(calendar: SyncedCalendar, provider: CalendarAccountProvider, wishes: Wish[]): Promise<void> {
    try {
      for (let wish = wishes.at(-1); wish; wish = wishes.at(-1)) {
        await this.readMissing(calendar, provider, wish);
        wish.done();
        wishes.splice(wishes.indexOf(wish), 1);
      }
    } finally {
      this.wishes.delete(syncKey(calendar));
    }
  }

  private async readMissing(calendar: SyncedCalendar, provider: CalendarAccountProvider, { wanted, limit }: Wish): Promise<void> {
    if (!this.isKept(calendar, provider)) return;
    const assertWanted = this.assertWantedSince(calendar);
    if (!this.marks.get(calendar)?.kept.length) await this.keepCalendar(calendar, provider);
    // Only Google and Microsoft are asked for one time after the other. A CalDAV calendar gives all of its events at once.
    if (provider === 'caldav') return;
    // An all-day event can stand a day before or after where its calendar counts it.
    const isEnough = (untilMs: number): boolean => this.countEvents({ fromMs: wanted.fromMs, toMs: untilMs - DAY_MS }, limit) >= limit;
    for (const part of this.missingOf(calendar, wanted)) {
      let { fromMs } = part;
      while (fromMs < part.toMs) {
        if (isEnough(fromMs)) return;
        const read = provider === 'msgraph-oauth'
          ? await this.readMicrosoftStretch(calendar, { fromMs, toMs: Math.min(part.toMs, fromMs + YEAR_MS) }, assertWanted)
          : (await this.changedHere.during((changed) => (
              this.takeGoogleEvents(calendar, { fromMs, toMs: part.toMs }, isEnough, { assertWanted, changed })))).complete;
        this.lookedAt.add(syncKey(calendar), read);
        fromMs = read.toMs;
      }
    }
  }

  /** The number of single events in this time, up to `limit`. */
  private countEvents({ fromMs, toMs }: Stretch, limit: number): number {
    if (toMs <= fromMs) return 0;
    return this.db.query<{ count: number }, [number, number, number]>(
      `SELECT COUNT(*) AS count FROM (
        SELECT 1 FROM mod_calendar_events WHERE rrule IS NULL AND rdates_json IS NULL AND end_ms >= ? AND start_ms < ? LIMIT ?)`,
    ).get(fromMs, toMs, limit)?.count ?? 0;
  }

  private hasSessionsTable(): boolean {
    try {
      const row = this.db.query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions' LIMIT 1",
      ).get();
      return row !== null;
    } catch {
      return false;
    }
  }

  isVerifiedSession(sessionId: string): boolean {
    if (this.options?.isKnownSession) return this.options.isKnownSession(sessionId);
    if (this.hasSessionsTable()) {
      try {
        const row = this.db.query<{ status: string }, [string]>(
          'SELECT status FROM sessions WHERE id = ?',
        ).get(sessionId);
        return row !== null && row.status !== 'closed';
      } catch {
        return false;
      }
    }
    return true;
  }

  private static readonly EXTERNAL_SECRET_REF_RE = /^(?:(?!https?:\/\/)[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;
  private static readonly UNRESOLVED_SECRET_REF_RE = /(?:^|[\s=,;:'"])(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;
  private static readonly DISALLOWED_INTERNAL_OR_LOCAL_REF_RE = /(?:^|[\s=,;:'"])(?:(?:secret|goodvibes):\/\/|(?:env|file):)/i;
  private static readonly ALLOWED_OP_REF_RE = /^op:\/\//i;
  private static readonly URL_CONFIG_KEYS = new Set(['CALDAV_URL']);

  private static failClosedSecretValue(raw: string | undefined, isUrlKey = false): string | undefined {
    const trimmed = raw?.trim();
    if (!trimmed || /[\r\n\0]/.test(trimmed)) return undefined;
    if (isUrlKey) {
      if (CalendarStore.EXTERNAL_SECRET_REF_RE.test(trimmed)) return undefined;
      return trimmed;
    }
    if (CalendarStore.UNRESOLVED_SECRET_REF_RE.test(trimmed)) return undefined;
    return trimmed;
  }

  private async resolveExternalRefAsync(raw: string | undefined, isUrlKey = false): Promise<string | undefined> {
    const trimmed = raw?.trim();
    if (!trimmed) return undefined;
    if (CalendarStore.DISALLOWED_INTERNAL_OR_LOCAL_REF_RE.test(trimmed)) {
      return undefined;
    }
    if (CalendarStore.ALLOWED_OP_REF_RE.test(trimmed)) {
      const resolver = this.options?.secretResolverAsync ?? this.options?.vaultSecretResolverAsync;
      // Whoever asked for it says what is missing, and why it was refused.
      const resolved = (await resolver?.(trimmed).catch(() => undefined))?.trim();
      return CalendarStore.failClosedSecretValue(resolved, isUrlKey);
    }
    return CalendarStore.failClosedSecretValue(trimmed, isUrlKey);
  }

  private async resolveExplicitCredentialAsync(raw: string, label: string): Promise<string> {
    if (/[\r\n\0]/.test(raw)) {
      throw new Error(partHasLineBreak(label));
    }
    const trimmed = raw.trim();
    if (!trimmed) return raw;
    if (!CalendarStore.EXTERNAL_SECRET_REF_RE.test(trimmed) && !CalendarStore.UNRESOLVED_SECRET_REF_RE.test(trimmed)) return raw;
    if (!CalendarStore.ALLOWED_OP_REF_RE.test(trimmed)) throw new Error(onlySaysWhere(label));
    const found = await this.resolveExternalRefAsync(trimmed);
    if (!found) throw new Error(partsNotRead('the calendar', [label], [this.options?.outsideKey?.(trimmed)]));
    return found;
  }

  private async lookupSavedAsync(key: string): ReturnType<KeyLookUp> {
    const isUrlKey = CalendarStore.URL_CONFIG_KEYS.has(key);
    if (this.options?.vaultSecretResolverAsync) {
      const raw = (await this.options.vaultSecretResolverAsync(key))?.trim();
      if (raw) {
        const resolved = await this.resolveExternalRefAsync(raw, isUrlKey);
        return { present: true, value: resolved };
      }
    }
    if (this.options?.secretStore?.getAsync) {
      const raw = (await this.options.secretStore.getAsync(key))?.trim();
      if (raw) {
        const resolved = await this.resolveExternalRefAsync(raw, isUrlKey);
        return { present: true, value: resolved };
      }
    }
    const rawSync = this.options?.secretResolver?.(key)?.trim() || this.options?.secretStore?.get(key)?.trim();
    if (rawSync) {
      const resolved = await this.resolveExternalRefAsync(rawSync, isUrlKey);
      return { present: true, value: resolved };
    }
    if (!this.options?.vaultSecretResolverAsync && this.options?.secretResolverAsync) {
      const raw = (await this.options.secretResolverAsync(key))?.trim();
      if (raw) return { present: true, value: await this.resolveExternalRefAsync(raw, isUrlKey) };
    }
    // What is saved only says where the value is kept, and it can't be read from there.
    return { present: this.options?.secretStore?.has?.(key) ?? false, value: undefined };
  }

  private async lookupEnvDetailedAsync(key: string): ReturnType<KeyLookUp> {
    const raw = process.env[key]?.trim();
    if (!raw) return { present: false, value: undefined };
    return { present: true, value: await this.resolveExternalRefAsync(raw, CalendarStore.URL_CONFIG_KEYS.has(key)) };
  }

  private unreadable(key: string): Error {
    return new Error(whyNotRead(key, this.options?.outsideKey?.(key)));
  }

  private async lookupDetailedAsync(key: string): ReturnType<KeyLookUp> {
    const saved = await this.lookupSavedAsync(key);
    return saved.present ? saved : this.lookupEnvDetailedAsync(key);
  }

  /**
   * The owner's time zone: the one in their profile, else that of this computer. Always one with a name, because a
   * calendar file names the zone of its events: a mere `+02:00` there is none that other calendars know.
   */
  localTimeZone(): string {
    const zone = userTimeZone(this.options?.getTimeZone?.());
    return isValidIanaTimeZone(zone) ? zone : computerTimeZone();
  }

  private mapRow(r: CalendarEventRow): CalendarEventRecord {
    const parseJson = <T>(raw: string | null | undefined): T | undefined => {
      if (!raw) return undefined;
      try { return JSON.parse(raw) as T; } catch { return undefined; }
    };
    const exdates = parseJson<string[]>(r.exdates_json);
    const rdates = parseJson<string[]>(r.rdates_json);
    const attendees = parseJson<CalendarAttendee[]>(r.attendees_json);
    return {
      id: r.id,
      calendarId: r.calendar_id,
      title: r.title,
      startIso: r.start_iso,
      endIso: r.end_iso,
      ...(r.all_day ? { allDay: true } : {}),
      ...(r.cancelled ? { cancelled: true } : {}),
      ...(r.time_zone ? { timeZone: r.time_zone } : {}),
      ...(r.location !== null ? { location: r.location } : {}),
      ...(r.notes !== null ? { notes: r.notes } : {}),
      ...(r.rrule !== null ? { rrule: r.rrule } : {}),
      ...(exdates && exdates.length > 0 ? { exdates } : {}),
      ...(rdates && rdates.length > 0 ? { rdates } : {}),
      ...(r.recurrence_id ? { recurrenceId: r.recurrence_id } : {}),
      ...(r.organizer ? { organizer: r.organizer } : {}),
      ...(attendees && attendees.length > 0 ? { attendees } : {}),
      ...(r.etag ? { etag: r.etag } : {}),
      ...(r.remote_href ? { remoteHref: r.remote_href } : {}),
      ...(r.remote_uid ? { remoteUid: r.remote_uid } : {}),
      ...(r.account_id ? { accountId: r.account_id } : {}),
      ...(r.series_uid ? { seriesUid: r.series_uid } : {}),
      ...(r.subscription_id ? { subscriptionId: r.subscription_id } : {}),
      ...(r.untrusted_external ? { untrustedExternal: true } : {}),
    };
  }

  private recordReadExposure(ev: CalendarEventRecord, sessionId?: string): void {
    const cleanSessionId = sessionId?.trim();
    if (!cleanSessionId || !this.isVerifiedSession(cleanSessionId)) return;
    if (ev.untrustedExternal || ev.organizer) {
      const origin = ev.organizer ? `calendar:${ev.organizer}` : `calendar:${ev.calendarId}`;
      this.options?.exposure?.record(cleanSessionId, 'calendar', origin);
      const taintText = [
        ev.title,
        ev.location,
        ev.notes,
        ev.organizer,
        ...(ev.attendees ?? []).flatMap((a) => [a.name, a.email]),
      ].filter(Boolean).join('\n');
      this.options?.taintLedger?.recordRead(cleanSessionId, 'calendar', origin, taintText);
    }
  }

  upsert(input: {
    readonly id?: string | undefined;
    readonly calendarId?: string | undefined;
    readonly title: string;
    readonly startIso: string;
    readonly endIso: string;
    readonly allDay?: boolean | undefined;
    readonly cancelled?: boolean | undefined;
    readonly timeZone?: string | undefined;
    readonly location?: string | undefined;
    readonly notes?: string | undefined;
    readonly rrule?: string | undefined;
    readonly exdates?: readonly string[] | undefined;
    readonly rdates?: readonly string[] | undefined;
    readonly recurrenceId?: string | undefined;
    readonly organizer?: string | undefined;
    readonly attendees?: readonly CalendarAttendee[] | undefined;
    readonly etag?: string | undefined;
    readonly remoteHref?: string | undefined;
    readonly remoteUid?: string | undefined;
    readonly accountId?: string | undefined;
    readonly seriesUid?: string | undefined;
    readonly subscriptionId?: string | undefined;
    readonly untrustedExternal?: boolean | undefined;
    /** Whether it is as its calendar or a file has it now, without the answers that were only noted here. */
    readonly isJustRead?: boolean | undefined;
  }): CalendarEventRecord {
    let start = parseStrictIso(input.startIso, 'startIso');
    let end = parseStrictIso(input.endIso, 'endIso');
    if (end.ms < start.ms) throw new Error('Calendar event endIso cannot precede startIso');
    if (input.allDay) {
      const span = allDaySpan(start.ms, end.ms);
      start = { ms: span.startMs, canonical: new Date(span.startMs).toISOString() };
      end = { ms: span.endMs, canonical: new Date(span.endMs).toISOString() };
    }
    const id = input.id?.trim() || `cal_${randomUUID().slice(0, 10)}`;
    if (/[\r\n\0]/.test(id)) throw new Error('Calendar event id cannot contain control characters');
    const calendarId = input.calendarId?.trim() || 'primary';
    const title = input.title.trim();
    if (!title) throw new Error('Calendar event title cannot be empty');
    const location = input.location?.trim();
    const notes = input.notes;
    const rawRrule = input.rrule !== undefined && input.rrule.trim() ? input.rrule.trim().toUpperCase() : undefined;
    if (rawRrule && /[\r\n\0]/.test(rawRrule)) throw new Error('Calendar event rrule cannot contain control characters');
    if (rawRrule && rawRrule.length > MAX_RRULE_LENGTH) {
      throw new Error(`Calendar event rrule exceeds maximum allowed length (${MAX_RRULE_LENGTH} chars)`);
    }
    const timeZone = !input.allDay && input.timeZone && isValidIanaTimeZone(input.timeZone) ? input.timeZone.trim() : undefined;
    const exdates = input.exdates && input.exdates.length > 0
      ? input.exdates.map((ex, i) => parseStrictIso(ex, `exdates[${i}]`).canonical)
      : undefined;
    const rdates = input.rdates && input.rdates.length > 0
      ? input.rdates.map((rd, i) => parseStrictIso(rd, `rdates[${i}]`).canonical)
      : undefined;
    const recurrenceId = input.recurrenceId !== undefined
      ? parseStrictIso(input.recurrenceId, 'recurrenceId').canonical
      : undefined;
    const invited = input.isJustRead && CalendarStore.isAnsweredHereOnly({ ...input, id })
      ? this.withAnswersHere({ ...input, id, calendarId }, true)
      : input.attendees;
    const attendees = invited && invited.length > 0
      ? invited.map((att) => ({
          ...att,
          email: assertSafeAttendeeEmail(att.email),
          ...(att.name !== undefined ? { name: att.name.trim() } : {}),
        }))
      : undefined;

    const existingRow = this.db.query<CalendarEventRow, [string]>('SELECT * FROM mod_calendar_events WHERE id = ?').get(id);
    const incomingAccountId = input.accountId ?? null;
    if (existingRow) {
      if (existingRow.calendar_id !== calendarId) {
        throw new Error(
          `Refused overwriting calendar event "${id}" owned by calendar "${existingRow.calendar_id}" from calendar "${calendarId}".`,
        );
      }
      if (existingRow.account_id !== null && existingRow.account_id !== incomingAccountId) {
        throw new Error(
          `Refused overwriting calendar event "${id}" owned by account "${existingRow.account_id}" from account "${incomingAccountId ?? '(local)'}".`,
        );
      }
      if (existingRow.account_id === null && incomingAccountId !== null) {
        throw new Error(
          `Refused overwriting local calendar event "${id}" from external account "${incomingAccountId}".`,
        );
      }
    }

    // A sync brings most events as they are stored already: those are not written again.
    const { changes } = this.db.query(`
      INSERT INTO mod_calendar_events
        (id, calendar_id, title, start_ms, end_ms, start_iso, end_iso, location, notes, rrule, time_zone, exdates_json, rdates_json, recurrence_id, organizer, attendees_json, etag, remote_href, remote_uid, account_id, untrusted_external, all_day, cancelled, series_uid, subscription_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        calendar_id = excluded.calendar_id,
        title = excluded.title,
        start_ms = excluded.start_ms,
        end_ms = excluded.end_ms,
        start_iso = excluded.start_iso,
        end_iso = excluded.end_iso,
        location = excluded.location,
        notes = excluded.notes,
        rrule = excluded.rrule,
        time_zone = excluded.time_zone,
        exdates_json = excluded.exdates_json,
        rdates_json = excluded.rdates_json,
        recurrence_id = excluded.recurrence_id,
        organizer = excluded.organizer,
        attendees_json = excluded.attendees_json,
        etag = excluded.etag,
        remote_href = excluded.remote_href,
        remote_uid = excluded.remote_uid,
        account_id = excluded.account_id,
        untrusted_external = CASE WHEN mod_calendar_events.untrusted_external = 1 THEN 1 ELSE excluded.untrusted_external END,
        all_day = excluded.all_day,
        cancelled = excluded.cancelled,
        series_uid = excluded.series_uid,
        subscription_id = excluded.subscription_id
      WHERE (title, start_ms, end_ms, start_iso, end_iso, location, notes, rrule, time_zone, exdates_json, rdates_json,
          recurrence_id, organizer, attendees_json, etag, remote_href, remote_uid, account_id, all_day, cancelled, series_uid, subscription_id)
        IS NOT (excluded.title, excluded.start_ms, excluded.end_ms, excluded.start_iso, excluded.end_iso, excluded.location, excluded.notes,
          excluded.rrule, excluded.time_zone, excluded.exdates_json, excluded.rdates_json, excluded.recurrence_id, excluded.organizer,
          excluded.attendees_json, excluded.etag, excluded.remote_href, excluded.remote_uid, excluded.account_id, excluded.all_day,
          excluded.cancelled, excluded.series_uid, excluded.subscription_id)
        OR excluded.untrusted_external > mod_calendar_events.untrusted_external
    `).run(
      id,
      calendarId,
      title,
      start.ms,
      end.ms,
      start.canonical,
      end.canonical,
      location ?? null,
      notes ?? null,
      rawRrule ?? null,
      timeZone ?? null,
      exdates ? JSON.stringify(exdates) : null,
      rdates ? JSON.stringify(rdates) : null,
      recurrenceId ?? null,
      input.organizer?.trim() || null,
      attendees ? JSON.stringify(attendees) : null,
      input.etag ?? null,
      input.remoteHref ?? null,
      input.remoteUid ?? null,
      input.accountId ?? null,
      input.untrustedExternal ? 1 : 0,
      input.allDay ? 1 : 0,
      input.cancelled ? 1 : 0,
      input.seriesUid ?? null,
      input.subscriptionId ?? null,
    );
    const stored = this.get(id)!;
    if (changes > 0) {
      this.notice.changed();
      if (this.sourceOf(stored) !== undefined) this.news?.stored(stored, existingRow ? this.mapRow(existingRow) : undefined);
    }
    return stored;
  }

  /** The feed, the account or the settings an event comes from. Undefined for one that is kept here. */
  private sourceOf(ev: CalendarEventRecord): string | undefined {
    return ev.subscriptionId ?? ev.accountId
      ?? (CalendarStore.isFromEnvironment(ev) ? FROM_ENVIRONMENT[ev.id.startsWith('gcal_') ? 'google-oauth' : 'caldav'] : undefined);
  }

  /** Whether the calendar of an event was read before, in the time the event is in. */
  private wasTimeRead(ev: CalendarEventRecord): boolean {
    const source = this.sourceOf(ev);
    if (source === undefined) return false;
    return ev.subscriptionId !== undefined
      ? this.accounts.listSubscriptions().some(({ id, lastSyncedAt }) => id === source && lastSyncedAt !== undefined)
      : this.marks.isKept(source, ev.calendarId, Date.parse(ev.startIso));
  }

  get(id: string, sessionId?: string): CalendarEventRecord | null {
    const r = this.db.query<CalendarEventRow, [string]>('SELECT * FROM mod_calendar_events WHERE id = ?').get(id);
    if (!r) return null;
    const ev = this.mapRow(r);
    this.recordReadExposure(ev, sessionId);
    return ev;
  }

  /** `timeZone` is the reader's: it decides which dates the range covers, and so which all-day events (default: the owner's). */
  range(fromIso: string, toIso: string, calendarId?: string, limit = 500, sessionId?: string, timeZone?: string): CalendarEventRecord[] {
    const from = parseStrictIso(fromIso, 'fromIso');
    const to = parseStrictIso(toIso, 'toIso');
    if (to.ms < from.ms) throw new Error('Calendar range toIso cannot precede fromIso');
    const clampedLimit = Math.max(1, Math.min(MAX_RANGE_EVENTS, Math.floor(Number.isFinite(limit) ? limit : 500)));
    // All-day events are compared by date: a day ends at midnight on the reader's clock, not at midnight UTC.
    const zone = timeZone && isValidIanaTimeZone(timeZone) ? timeZone : this.localTimeZone();
    const fromDateMs = clockAsUtcMs(from.ms, zone);
    const toDateMs = Math.max(fromDateMs, clockAsUtcMs(to.ms, zone) - 1);
    const earliestMs = Math.min(from.ms, fromDateMs);
    const latestStartMs = Math.max(to.ms, toDateMs);

    const nonRecurringRows = this.db.query<CalendarEventRow, [number, number, number, number, number, number, string | null, string | null, number]>(
      `SELECT * FROM mod_calendar_events
        WHERE rrule IS NULL AND rdates_json IS NULL AND end_ms >= ? AND start_ms <= ?
          AND CASE WHEN all_day = 1 THEN end_ms >= ? AND start_ms <= ? ELSE end_ms >= ? AND start_ms <= ? END
          AND (? IS NULL OR calendar_id = ?)
        ORDER BY start_ms ASC LIMIT ?`,
    ).all(
      earliestMs, latestStartMs, fromDateMs, toDateMs, from.ms, to.ms,
      calendarId ?? null, calendarId ?? null, clampedLimit,
    );

    const recurringRows = this.db.query<CalendarEventRow, [number, string | null, string | null]>(
      `SELECT * FROM mod_calendar_events
        WHERE (rrule IS NOT NULL OR rdates_json IS NOT NULL) AND (start_ms <= ? OR rdates_json IS NOT NULL) AND (? IS NULL OR calendar_id = ?)
        ORDER BY start_ms ASC`,
    ).all(latestStartMs, calendarId ?? null, calendarId ?? null).filter((row) => !isSeriesOver(row, earliestMs));

    // Also fetch RECURRENCE-ID overrides whose rescheduled time moved outside [from, to] so we never emit ghost original slots
    const overrideRows = this.db.query<
      { id: string; calendar_id: string; account_id: string | null; recurrence_id: string; remote_uid: string | null },
      [string | null, string | null]
    >(
      'SELECT id, calendar_id, account_id, recurrence_id, remote_uid FROM mod_calendar_events WHERE recurrence_id IS NOT NULL AND (? IS NULL OR calendar_id = ?)',
    ).all(calendarId ?? null, calendarId ?? null);
    const overridesByBase = new Map<string, Set<number>>();
    const addOverrideKey = (key: string, ms: number): void => {
      const set = overridesByBase.get(key) ?? new Set<number>();
      set.add(ms);
      overridesByBase.set(key, set);
    };
    for (const ov of overrideRows) {
      const ms = Date.parse(ov.recurrence_id);
      if (Number.isNaN(ms)) continue;
      const atIdx = ov.id.lastIndexOf('@');
      const base = atIdx > 0 ? ov.id.slice(0, atIdx) : ov.id;
      const acctScope = ov.account_id ?? '';
      addOverrideKey(`${ov.calendar_id}\0${acctScope}\0id\0${base}`, ms);
      if (ov.remote_uid) {
        addOverrideKey(`${ov.calendar_id}\0${acctScope}\0uid\0${ov.remote_uid}`, ms);
      }
    }

    // With as many single events as asked for, a date after the last of them is not in the answer. Two days for the time zones.
    const lastStartMs = nonRecurringRows.length === clampedLimit
      ? nonRecurringRows[clampedLimit - 1]!.start_ms + 2 * DAY_MS
      : Number.POSITIVE_INFINITY;
    const out: CalendarEventRecord[] = nonRecurringRows.map((r) => this.mapRow(r));
    for (const row of recurringRows) {
      if (row.start_ms > lastStartMs && !row.rdates_json) continue;
      const rec = this.mapRow(row);
      if (rec.rrule || (rec.rdates && rec.rdates.length > 0)) {
        const acctScope = rec.accountId ?? '';
        const byId = overridesByBase.get(`${rec.calendarId}\0${acctScope}\0id\0${rec.id}`);
        const byRemoteUid = rec.remoteUid ? overridesByBase.get(`${rec.calendarId}\0${acctScope}\0uid\0${rec.remoteUid}`) : undefined;
        let mergedOverrides: ReadonlySet<number> | undefined;
        if (byId && byRemoteUid) {
          mergedOverrides = new Set<number>([...byId, ...byRemoteUid]);
        } else {
          mergedOverrides = byId ?? byRemoteUid;
        }
        try {
          out.push(...expandRruleOccurrences(
            rec,
            rec.allDay ? fromDateMs : from.ms,
            Math.min(rec.allDay ? toDateMs : to.ms, lastStartMs),
            clampedLimit,
            mergedOverrides,
          ));
        } catch {
          // Isolate malformed recurrence rows so one corrupted event can never DoS range() queries
        }
      } else if (Date.parse(rec.endIso) >= from.ms && Date.parse(rec.startIso) <= to.ms) {
        out.push(rec);
      }
    }
    const sorted = out
      .map((ev) => ({ ev, startMs: startMsIn(ev, zone) }))
      .sort((a, b) => a.startMs - b.startMs || a.ev.id.localeCompare(b.ev.id))
      .slice(0, clampedLimit)
      .map(({ ev }) => ev);
    if (sessionId) {
      for (const ev of sorted) this.recordReadExposure(ev, sessionId);
    }
    return sorted;
  }

  /**
   * What is meant by an answer. Of a repeating event `scope` says it: one date, or the whole series. Without it, the id of a
   * date stands for that date, and any other id for the whole event.
   */
  private invitationOf(id: string, scope: 'date' | 'series' | undefined): Invitation {
    const found = this.locate(id);
    if (!found) throw new Error('This event is not in the calendar.');
    const { stored } = found;
    const withDates = (event: CalendarEventRecord): Invitation => ({ event, dates: this.changedDatesOf(event).filter((date) => date.id !== event.id) });
    if (stored.seriesUid) {
      return scope === 'series' ? { event: stored, seriesUid: stored.seriesUid, dates: this.datesWithSeriesUid(stored) } : { event: stored, dates: [] };
    }
    if (stored.recurrenceId) {
      return scope === 'series' ? withDates(this.seriesOf(stored) ?? stored) : { event: stored, dateIso: stored.recurrenceId, dates: [] };
    }
    const dateMs = found.dateMs ?? Date.parse(stored.startIso);
    const isOneDate = CalendarStore.isSeries(stored) && (scope === 'date' || (scope === undefined && found.dateMs !== undefined));
    // Of a rule that can't be read only the first date is known, which stands for all of them.
    if (!isOneDate || startsOfSeries(stored, dateMs, dateMs, 1).isRuleUnread) return withDates(stored);
    const event = CalendarStore.ownDate(stored, dateMs);
    return { event, dateIso: event.recurrenceId, dates: [] };
  }

  /** The stored dates of a Google or Microsoft series besides this one. */
  private datesWithSeriesUid({ id, seriesUid, calendarId, accountId }: CalendarEventRecord): CalendarEventRecord[] {
    return this.db.query<CalendarEventRow, [string, string, string | null, string]>(
      'SELECT * FROM mod_calendar_events WHERE series_uid = ? AND calendar_id = ? AND account_id IS ? AND id <> ?',
    ).all(seriesUid!, calendarId, accountId ?? null, id).map((row) => this.mapRow(row));
  }

  /** Notes an answer here only. */
  rsvp(eventId: string, attendeeEmail: string, status: RsvpStatus, scope?: 'date' | 'series'): CalendarEventRecord {
    const email = assertSafeAttendeeEmail(attendeeEmail);
    const { event, dates, seriesUid } = this.invitationOf(eventId, scope);
    const answerTo = (id: string): { readonly was: string | null } | null => this.db.query<{ was: string | null }, [string, string]>(
      'SELECT was FROM mod_calendar_answers WHERE event_id = ? AND email = ?',
    ).get(id, email.toLowerCase());
    const remember = (answered: CalendarEventRecord, id = answered.id): void => {
      if (!CalendarStore.isAnsweredHereOnly(answered)) return;
      // Of a date that its calendar doesn't have as an event of its own, it says what it says of the series
      const before = answerTo(answered.id) ?? (this.get(answered.id) ? null : answerTo(CalendarStore.seriesIdOf(answered)));
      this.db.query('INSERT OR REPLACE INTO mod_calendar_answers (event_id, calendar_id, email, status, was) VALUES (?, ?, ?, ?, ?)')
        .run(id, answered.calendarId, email.toLowerCase(), status, before ? before.was : answerIn(answered.attendees, email));
    };
    const store = (answered: CalendarEventRecord): CalendarEventRecord => {
      remember(answered);
      return this.upsert({ ...answered, attendees: withAnswer(answered.attendees, email, status) });
    };
    return this.db.transaction(() => {
      // Of a Google series, later dates come in time as events of their own.
      if (seriesUid) remember(event, CalendarStore.wholeId(event, seriesUid));
      for (const date of dates) {
        if (isInvited(date.attendees, email)) store(date);
      }
      return store(event);
    })();
  }

  /**
   * Those invited, with the answers that were only noted here: the calendar the event comes from doesn't have them. Once it says
   * something else of an address than it did then, that counts. With `isJustRead` it is also kept what the calendar says now, so
   * that the next answer can be told from it.
   */
  private withAnswersHere(
    ev: Pick<CalendarEventRecord, 'id' | 'calendarId' | 'seriesUid' | 'attendees'>, isJustRead = false,
  ): readonly CalendarAttendee[] | undefined {
    const answers = this.db.query<{ email: string; status: RsvpStatus; was: string | null; isOfSeries: number }, [string, string]>(
      `SELECT email, status, was, event_id <> ?1 AS isOfSeries FROM mod_calendar_answers
        WHERE event_id = ?1 OR (event_id = ?2 AND email NOT IN (SELECT email FROM mod_calendar_answers WHERE event_id = ?1))`,
    ).all(ev.id, ev.seriesUid ? CalendarStore.wholeId(ev, ev.seriesUid) : ev.id);
    let { attendees } = ev;
    for (const { email, status, was, isOfSeries } of answers) {
      const isSaidAsThen = answerIn(ev.attendees, email) === was;
      if (isSaidAsThen) attendees = withAnswer(attendees, email, status);
      if (!isJustRead) continue;
      if (isSaidAsThen && isOfSeries) {
        this.db.query('INSERT INTO mod_calendar_answers (event_id, calendar_id, email, status, was) VALUES (?, ?, ?, ?, ?)')
          .run(ev.id, ev.calendarId, email, status, was);
      } else if (!isSaidAsThen && !isOfSeries) {
        this.db.query('DELETE FROM mod_calendar_answers WHERE event_id = ? AND email = ?').run(ev.id, email);
      }
    }
    return attendees;
  }

  /**
   * After a calendar that doesn't learn of the answers was read: each date of a series that was answered alone stays an event of
   * its own, which that calendar doesn't have.
   */
  private keepAnsweredDates(calendarId: string, storedIds: Set<string>): void {
    const answers = this.db.query<{ event_id: string; email: string; status: RsvpStatus }, [string]>(
      "SELECT event_id, email, status FROM mod_calendar_answers WHERE calendar_id = ? AND event_id LIKE '%@%'",
    ).all(calendarId);
    const kept = new Map<string, CalendarEventRecord>();
    for (const { event_id: id, email, status } of answers) {
      const mark = id.lastIndexOf('@');
      if (storedIds.has(id) || !storedIds.has(id.slice(0, mark))) continue;
      const series = this.get(id.slice(0, mark));
      const dateMs = Number(id.slice(mark + 1));
      if (!series || startsOfSeries(series, dateMs, dateMs, 1).starts.length === 0) continue;
      const date = kept.get(id) ?? CalendarStore.ownDate(series, dateMs);
      kept.set(id, { ...date, attendees: withAnswer(date.attendees, email, status) });
    }
    for (const date of kept.values()) storedIds.add(this.upsert(date).id);
  }

  /** A part of the CalDAV server in the settings. */
  private async ofSettings(key: 'CALDAV_URL' | 'CALDAV_USERNAME' | 'CALDAV_PASSWORD'): Promise<string | undefined> {
    for (const place of await placesFor('CALDAV_PASSWORD', (name) => this.lookupSavedAsync(name), (name) => this.lookupEnvDetailedAsync(name))) {
      const { present, value } = await place(key);
      if (value) return value;
      if (present) throw this.unreadable(key);
    }
    return undefined;
  }

  /** The sign-in of the settings, for an account at this server that has none of its own. */
  private async signInOfSettings(origin: string): Promise<{ readonly username: string; readonly password: string } | undefined> {
    const url = await this.ofSettings('CALDAV_URL');
    if (url && new URL(assertSafeServiceBaseUrl(url, 'CALDAV_URL', { preserveTrailingSlash: true })).origin !== origin) return undefined;
    return { username: await this.ofSettings('CALDAV_USERNAME') ?? '', password: await this.ofSettings('CALDAV_PASSWORD') ?? '' };
  }

  /** The calendars listed at a former server of an account stay in the list until they are listed again. */
  private assertStillThere(server: string, asked: string, source: string): void {
    const isListed = this.calendars.of(source).some(({ address }) => address === asked);
    if (isListed && !maySignInAt(new URL(server), new URL(asked))) throw new Error(movedServer(new URL(server).origin, new URL(asked).origin));
  }

  /** The calendar an event of the account is in, and the sign-in for it. */
  private async resolveAccountCaldavConfigAsync(acc: CalendarAccountRecord, event: CalendarEventRecord): Promise<{
    readonly baseUrl: string;
    readonly username: string;
    readonly password: string;
    readonly fetchImpl: typeof fetch | undefined;
    readonly dnsLookupFn: DnsLookupFn | undefined;
    readonly signal: AbortSignal;
  }> {
    if (acc.provider !== 'caldav') throw new Error('This calendar is not a CalDAV account.');
    if (!acc.caldavUrl?.trim()) throw new Error(noAddressStored(acc));
    const safeBaseUrl = assertSafeServiceBaseUrl(acc.caldavUrl, 'the address of the CalDAV server', { preserveTrailingSlash: true });
    const { credentials: creds, unresolvedFields } = await this.accounts.readCredentialsStrictAsync(acc.id);
    if (unresolvedFields.length > 0) throw new Error(partsNotRead(`the calendar "${acc.label}"`, unresolvedFields, this.accounts.keysOutside(acc.id)));
    const { username = '', password = '' } = creds ?? await this.signInOfSettings(new URL(safeBaseUrl).origin) ?? {};
    const address = this.calendars.of(acc.id)
      .find((calendar) => calendar.address && calendar.calendarId === event.calendarId && event.remoteHref?.startsWith(calendar.address))?.address;
    if (address) this.assertStillThere(safeBaseUrl, address, acc.id);
    return {
      baseUrl: address ?? safeBaseUrl,
      username,
      password,
      fetchImpl: this.options?.fetchImpl,
      dnsLookupFn: this.options?.dnsLookupFn,
      signal: this.disposeController.signal,
    };
  }

  private static extractGoogleRemoteEventId(ev: CalendarEventRecord): string {
    return ev.remoteUid ?? ev.id.replace(/^gcal_(?:[0-9a-f]{10}_)?/, '');
  }

  private static extractMsGraphRemoteEventId(ev: CalendarEventRecord): string {
    return ev.remoteUid ?? ev.id.replace(/^msgraph_(?:[0-9a-f]{10}_)?/, '');
  }

  private syncSiblingEtagsForRemoteHref(accountId: string, remoteHref: string, etag: string | null): void {
    this.db.query(
      'UPDATE mod_calendar_events SET etag = ? WHERE account_id = ? AND remote_href = ?',
    ).run(etag, accountId, remoteHref);
  }

  /** Answers an invitation at the account its event comes from, and here. `isSent` is false when it has none: nobody else learns of the answer then. */
  async rsvpWithSync(
    eventId: string, attendeeEmail: string, status: RsvpStatus, scope?: 'date' | 'series',
  ): Promise<CalendarEventRecord & { readonly isSent: boolean }> {
    this.assertNotDisposed();
    const safeEmail = assertSafeAttendeeEmail(attendeeEmail);
    const { event: existing, dateIso, seriesUid } = this.invitationOf(eventId, scope);
    let isSent = false;
    let updatedEtag = existing.etag;
    let caldavEtagUpdated = false;
    let caldavAccountId: string | undefined;
    if (existing.accountId) {
      const acc = this.accounts.getAccount(existing.accountId);
      if (acc?.provider === 'google-oauth' && existing.id.startsWith('gcal_')) {
        await this.accounts.rsvpGoogleEvent(
          acc.id,
          seriesUid ?? CalendarStore.extractGoogleRemoteEventId(existing),
          safeEmail,
          status,
          existing.calendarId || 'primary',
        );
        isSent = true;
      } else if (acc?.provider === 'msgraph-oauth' && existing.id.startsWith('msgraph_')) {
        await this.accounts.rsvpMicrosoftGraphEvent(
          acc.id, seriesUid ?? CalendarStore.extractMsGraphRemoteEventId(existing), status, existing.calendarId,
        );
        isSent = true;
      } else if (acc?.provider === 'caldav' && existing.remoteHref) {
        caldavAccountId = acc.id;
        const caldavCfg = await this.resolveAccountCaldavConfigAsync(acc, existing);
        this.assertNotDisposed();
        const remote = await getCaldavEvent(caldavCfg, existing.remoteHref);
        this.assertNotDisposed();
        const localTimeZone = this.localTimeZone();
        const asItIs = /BEGIN:VEVENT/i.test(remote.icsData) ? remote.icsData : exportEventsToIcs([existing]);
        const baseIcs = dateIso === undefined ? asItIs : withDateOfItsOwn(asItIs, dateIso, existing.remoteUid, localTimeZone);
        if (baseIcs === undefined) {
          throw new Error(`Could not find this date of "${existing.title}" in the calendar on the server, so nothing was answered. Sync the calendar and try again.`);
        }
        const ics = patchAttendeePartstatInIcs(baseIcs, safeEmail, status, {
          ...(dateIso !== undefined ? { recurrenceId: dateIso } : {}),
          ...(existing.remoteUid !== undefined ? { remoteUid: existing.remoteUid } : {}),
          localTimeZone,
          fold: true,
        });
        const putRes = await putCaldavEvent(
          caldavCfg,
          existing.remoteHref,
          remote.withFiles(ics),
          remote.etag ?? existing.etag,
        );
        this.assertNotDisposed();
        let nextEtag: string | undefined = putRes.etag;
        if (!nextEtag) {
          // RFC 4791 §5.3.2.1: PUT often responds 204 without an ETag; never keep the stale pre-PUT ETag.
          nextEtag = await getCaldavEtag(caldavCfg, existing.remoteHref).catch(() => undefined);
          this.assertNotDisposed();
        }
        updatedEtag = nextEtag;
        caldavEtagUpdated = true;
        isSent = true;
      }
    }
    this.assertNotDisposed();
    this.noteChanged(existing, seriesUid);
    // By now a sync can have brought the date as an event of its own.
    const updated = this.rsvp(this.get(existing.id) ? existing.id : eventId, safeEmail, status, scope);
    let finalRecord = updated;
    if (caldavEtagUpdated || updatedEtag !== updated.etag) {
      const { etag: _prevEtag, ...baseUpdated } = updated;
      finalRecord = this.upsert({
        ...baseUpdated,
        ...(updatedEtag ? { etag: updatedEtag } : {}),
      });
    }
    // M-17 / M-11: Propagate fresh CalDAV ETag (or clear stale pre-PUT ETag to NULL) across ALL sibling rows
    // sharing the same remote_href so subsequent deletes/updates never fail with HTTP 412.
    if (caldavAccountId && existing.remoteHref && caldavEtagUpdated) {
      this.syncSiblingEtagsForRemoteHref(caldavAccountId, existing.remoteHref, updatedEtag ?? null);
    }
    return { ...finalRecord, isSent };
  }

  /**
   * Store the events of a file. Those that came from a file before are brought up to date, also when their calendar is given
   * another name now. `timeZone` is the clock for times it gives without a zone (default: the owner's). `leftOut` is the number
   * of events in it that can't be read.
   */
  async importIcs(
    ics: string | readonly string[],
    calendarName?: string,
    untrustedExternal = false,
    timeZone?: string,
  ): Promise<{ readonly imported: number; readonly leftOut: number; readonly isCutOff: boolean }> {
    const pieces = typeof ics === 'string' ? [ics] : ics;
    const survey = await surveyIcs(pieces);
    if (!survey.isCalendar) throw new Error('This is not a calendar file, so nothing was imported. Calendar programs save one with the ending .ics.');
    const given = calendarName?.trim() || undefined;
    const { imported } = await this.notice.after(() => this.storeIcs(pieces, survey, {
      calendarId: given ?? FILE_CALENDAR, untrustedExternal, timeZone, known: (ev) => this.asKnownHere(ev, given),
    }));
    return { imported, leftOut: survey.events - imported, isCutOff: survey.isCutOff };
  }

  /** An event of a file as the one it is here already, in the calendar that is given now or else the one it is in. */
  private asKnownHere(inFile: ParsedIcsEvent, calendarId: string | undefined): ParsedIcsEvent {
    // An event without a UID is known by what it says.
    const ev = { ...inFile, id: inFile.id ?? icsEventId(FILE_CALENDAR, JSON.stringify({ ...inFile, calendarId: FILE_CALENDAR })) };
    const ownId = CalendarStore.seriesIdOf(ev);
    const known = this.fromFileBefore(ownId, ev.remoteUid);
    if (!known) return ev;
    const knownId = CalendarStore.seriesIdOf(known);
    if (calendarId !== undefined && calendarId !== known.calendarId) {
      // All its dates: what begins with the id and "@".
      this.db.query("UPDATE mod_calendar_events SET calendar_id = ?1 WHERE id = ?2 OR (id > ?2 || '@' AND id < ?2 || 'A')").run(calendarId, knownId);
      this.notice.changed();
    }
    const asKnown = (id: string): string => `${knownId}${id.slice(ownId.length)}`;
    return {
      ...ev,
      id: asKnown(ev.id),
      ...(ev.formerIds ? { formerIds: ev.formerIds.map(asKnown) } : {}),
      calendarId: calendarId ?? known.calendarId,
    };
  }

  /** The event a file has brought already: by its UID, or, for one that was saved here, by the id in it. */
  private fromFileBefore(id: string, uid: string | undefined): CalendarEventRecord | null {
    const row = uid === undefined ? null : this.db.query<CalendarEventRow, [string, string]>(
      `SELECT * FROM mod_calendar_events
        WHERE account_id IS NULL AND subscription_id IS NULL AND remote_href IS NULL AND remote_uid = ?1 AND id NOT GLOB 'gcal_*'
        ORDER BY substr(id, 1, length(?2)) = ?2 DESC LIMIT 1`,
    ).get(uid, id);
    if (row) return this.mapRow(row);
    const saved = this.get(uid?.endsWith(OWN_UID_END) ? uid.slice(0, -OWN_UID_END.length) : id);
    return saved && this.sourceOf(saved) === undefined ? saved : null;
  }

  /**
   * Store the events of a file or a feed, some milliseconds at a time. Each stretch is stored for good before others get their
   * turn, so a calendar that breaks off in between has some of its events up to date and has lost none.
   */
  private async storeIcs(pieces: readonly string[], survey: IcsSurvey, into: {
    readonly calendarId: string;
    readonly untrustedExternal: boolean;
    readonly timeZone?: string | undefined;
    readonly subscriptionId?: string | undefined;
    /** An event of it as it is to be stored. Undefined when the person doesn't want it here. */
    readonly known: (inFile: ParsedIcsEvent) => ParsedIcsEvent | undefined;
  }): Promise<{ readonly imported: number; readonly storedIds: Set<string> }> {
    const { calendarId, untrustedExternal, subscriptionId, known } = into;
    const times = createIcsTimeReader(survey.zoneLines, into.timeZone ?? this.localTimeZone());
    const read = createIcsEventReader(calendarId, undefined, times);
    const lines = unfoldedLines(pieces);
    const storedIds = new Set<string>();
    const formerIds = new Set<string>();
    let imported = 0;
    await inSlices(() => {
      const next = lines.next();
      if (next.done) {
        // The same moved dates as an older version stored them, for a time it did not work out: without this they would show twice.
        for (const id of formerIds) {
          formerIds.delete(id);
          if (storedIds.has(id)) continue;
          this.remove(id, 'AND untrusted_external = 1');
          return true;
        }
        return false;
      }
      const inFile = read(next.value);
      const ev = inFile && known(inFile);
      if (!ev) return true;
      if (ev.id) storedIds.add(ev.id);
      try {
        storedIds.add(this.upsert({ ...ev, untrustedExternal, isJustRead: true, ...(subscriptionId ? { subscriptionId } : {}) }).id);
        for (const formerId of ev.formerIds ?? []) formerIds.add(formerId);
        imported += 1;
      } catch {
        // Isolate malformed VEVENT (e.g. control characters/ownership collision)
        // so a single poison VEVENT never aborts importing the rest of the ICS feed.
      }
      return true;
    }, this.storing(subscriptionId));
    return { imported, storedIds };
  }

  /** The id of the series a changed date belongs to; any other event has its own. */
  private static seriesIdOf(ev: { readonly id: string; readonly recurrenceId?: string | undefined }): string {
    const mark = ev.recurrenceId ? ev.id.lastIndexOf('@') : -1;
    return mark > 0 ? ev.id.slice(0, mark) : ev.id;
  }

  /** Whether an event comes from Google or a CalDAV server without an account here: with the values in the environment. */
  private static isFromEnvironment(ev: Pick<CalendarEventRecord, 'id' | 'accountId' | 'subscriptionId' | 'remoteHref'>): boolean {
    return !ev.accountId && !ev.subscriptionId && (Boolean(ev.remoteHref) || ev.id.startsWith('gcal_'));
  }

  /** Whether an event comes from a calendar that is read again and again, but doesn't learn of what is changed here. */
  private static isReadAgain(ev: Parameters<typeof CalendarStore.isFromEnvironment>[0]): boolean {
    return Boolean(ev.subscriptionId) || CalendarStore.isFromEnvironment(ev);
  }

  /** Whether an event comes from such a calendar or from a file, which has no answers that are given here when it is imported again. */
  private static isAnsweredHereOnly(ev: Parameters<typeof CalendarStore.isFromEnvironment>[0] & { readonly remoteUid?: string | undefined }): boolean {
    return CalendarStore.isReadAgain(ev) || (!ev.accountId && Boolean(ev.remoteUid));
  }

  /** The id that stands for an event with all its dates. Those of a Google series are events of their own; `seriesUid` stands for all of them. */
  private static wholeId(ev: Pick<CalendarEventRecord, 'id' | 'calendarId' | 'recurrenceId'>, seriesUid?: string): string {
    return seriesUid ? gcalEventId(ev.calendarId, seriesUid) : CalendarStore.seriesIdOf(ev);
  }

  /** Remember that the user deleted an event, or with `dateIso` one date of it, that was only deleted here: its calendar still has it. */
  private rememberDeleted(ev: CalendarEventRecord, what: { readonly dateIso?: string; readonly seriesUid?: string | undefined } = {}): void {
    if (!CalendarStore.isReadAgain(ev)) return;
    this.db.query(
      `INSERT INTO mod_calendar_deleted (event_id, calendar_id, dates_json) VALUES (?1, ?2, CASE WHEN ?3 IS NULL THEN NULL ELSE json_array(?3) END)
       ON CONFLICT(event_id) DO UPDATE SET
         dates_json = CASE WHEN ?3 IS NULL OR dates_json IS NULL THEN NULL ELSE json_insert(dates_json, '$[#]', ?3) END`,
    ).run(CalendarStore.wholeId(ev, what.seriesUid), ev.calendarId, what.dateIso ?? null);
  }

  /**
   * The calendar an event comes from has taken a change to it, or with `seriesUid` to all dates of a Google or Microsoft series.
   * It says then that something is new, and is read again. One without an account does not learn of the change.
   */
  private noteChanged({ id, calendarId, accountId, remoteHref }: CalendarEventRecord, seriesUid?: string): void {
    if (!accountId) return;
    this.changedHere.note([
      id,
      remoteHref && placeOf(accountId, remoteHref),
      seriesUid && (id.startsWith('msgraph_') ? msgraphEventId : gcalEventId)(calendarId, seriesUid, accountId),
    ]);
  }

  /** What the user deleted of an event: `dates_json` lists the dates of a series, without it the whole event. */
  private deletedOf(id: string): { readonly dates_json: string | null } | null {
    return this.db.query<{ dates_json: string | null }, [string]>('SELECT dates_json FROM mod_calendar_deleted WHERE event_id = ?').get(id);
  }

  /** An event of a feed or a CalDAV calendar without what the user deleted of it. Undefined when nothing is left. */
  private withoutDeleted(inFile: ParsedIcsEvent): ParsedIcsEvent | undefined {
    // An event without a UID is known by what it says, so that it can be told apart at the next sync.
    const ev = { ...inFile, id: inFile.id ?? icsEventId(inFile.calendarId, JSON.stringify(inFile)) };
    const deleted = this.deletedOf(CalendarStore.seriesIdOf(ev));
    if (!deleted) return ev;
    if (deleted.dates_json === null) return undefined;
    const dates = JSON.parse(deleted.dates_json) as string[];
    if (!ev.recurrenceId && (ev.rrule || ev.rdates)) return { ...ev, exdates: [...(ev.exdates ?? []), ...dates] };
    const dateMs = Date.parse(ev.recurrenceId ?? ev.startIso);
    return dates.some((iso) => Date.parse(iso) === dateMs) ? undefined : ev;
  }

  /**
   * For long work with the stored events: writes a stretch of it, all of that or nothing, when what was to be written before is
   * done. It breaks off when `assertWanted` throws by then.
   */
  private writing(assertWanted: () => void): Slice {
    const { writeInSteps } = this.options ?? {};
    return (run) => {
      const write = (): void => {
        assertWanted();
        run();
      };
      if (!writeInSteps) return this.db.transaction(write)();
      return writeInSteps({
        next: () => {
          write();
          return { done: true, value: undefined };
        },
      });
    };
  }

  /** For a file, and for a feed as long as it is followed. */
  private storing(subscriptionId?: string): Slice {
    return this.writing(() => {
      this.assertNotDisposed();
      if (subscriptionId && (this.feedsBeingRemoved.has(subscriptionId) || !this.accounts.hasSubscription(subscriptionId))) {
        throw new Error('This calendar is not followed any more.');
      }
    });
  }

  /**
   * After a sync that got the whole list: goes through the stored events of a source and removes those it no longer has. Says
   * how many went. An event made here is never among them: only synced ones are marked as external.
   */
  private async removeGone({ calendarId, accountId, subscriptionId }: EventSource, isStillThere: (row: SyncedRow) => boolean, slice: Slice): Promise<number> {
    const next = this.db.query<SyncedRow, [string | null, string, string | null, number, number]>(
      `SELECT rowid AS row, id, remote_uid, remote_href, recurrence_id, series_uid, start_ms, end_ms FROM mod_calendar_events
        WHERE account_id IS ? AND calendar_id = ? AND subscription_id IS ? AND rowid > ? AND untrusted_external = 1 ORDER BY rowid LIMIT ?`,
    );
    let lastRow = 0;
    let removed = 0;
    await inSlices(() => {
      const rows = next.all(accountId ?? null, calendarId, subscriptionId ?? null, lastRow, ROWS_AT_A_STRETCH);
      for (const row of rows) {
        if (isStillThere(row)) continue;
        const gone = this.news && this.get(row.id);
        if (gone) this.news?.gone(gone);
        this.remove(row.id, 'AND untrusted_external = 1');
        removed += 1;
      }
      lastRow = rows.at(-1)?.row ?? lastRow;
      return rows.length === ROWS_AT_A_STRETCH;
    }, slice);
    return removed;
  }

  /** Deletes the stored events that `where` finds, however many there are. */
  private async removeAll(where: string, values: Array<string | number | null>): Promise<void> {
    const some = this.db.query<unknown, Array<string | number | null>>(
      `DELETE FROM mod_calendar_events WHERE rowid IN (SELECT rowid FROM mod_calendar_events WHERE ${where} LIMIT ${ROWS_REMOVED_AT_A_STRETCH})`,
    );
    await this.notice.after(() => inSlices(() => {
      const { changes } = some.run(...values);
      if (changes > 0) this.notice.changed();
      return changes > 0;
    }, this.writing(() => this.assertNotDisposed())));
  }

  /** Every single event that goes does so here. */
  private remove(id: string, onlyWhen: 'AND untrusted_external = 1' | '' = ''): void {
    if (this.db.query(`DELETE FROM mod_calendar_events WHERE id = ? ${onlyWhen}`).run(id).changes > 0) this.notice.changed();
  }

  private assertAccountStillThere(accountId: string): void {
    if (this.accountsBeingRemoved.has(accountId) || !this.accounts.getAccount(accountId)) {
      throw new Error('This calendar is not connected any more.');
    }
  }

  /**
   * The events of a time as a calendar file, a series as one event with its rule. What Google and Microsoft have is read from
   * there first: only a part of it is kept here. `notRead` names the calendars that did not give it, of which the file has what
   * is stored.
   */
  async exportIcs(
    fromIso: string, toIso: string, calendarId?: string, sessionId?: string, signal?: AbortSignal,
  ): Promise<{ readonly ics: string | PiecedText; readonly notRead: readonly NotRead[] }> {
    const from = parseStrictIso(fromIso, 'fromIso');
    const to = parseStrictIso(toIso, 'toIso');
    if (to.ms < from.ms) throw new Error('Calendar range toIso cannot precede fromIso');
    const { whole, notRead } = await untilStopped(this.readWholeCalendars(calendarId, signal), signal);
    this.assertNotDisposed();
    const found = new FileEvents(from.ms, to.ms);
    const events = this.eventsOfFile(whole, calendarId);
    const eachSlice = (run: () => void): void => {
      signal?.throwIfAborted();
      this.assertNotDisposed();
      run();
    };
    await inSlices(() => {
      const next = events.next();
      if (!next.done) found.add(next.value);
      return !next.done;
    }, eachSlice);
    const inFile = found.all();
    if (sessionId) {
      const read = inFile.values();
      await inSlices(() => {
        const next = read.next();
        if (!next.done) this.recordReadExposure(next.value, sessionId);
        return !next.done;
      }, eachSlice);
    }
    return { ics: await writeIcs(inFile, eachSlice), notRead };
  }

  /** The events of the calendars that were read whole, and the stored ones of all others. */
  private *eventsOfFile(whole: readonly WholeCalendar[], calendarId: string | undefined): Generator<FileEvent, void, undefined> {
    for (const { events } of whole) yield* events;
    const idPrefixes = new Set(whole.map(({ idPrefix }) => idPrefix));
    for (const row of this.storedRows(calendarId ?? null)) {
      const isRead = row.untrusted_external === 1 && idPrefixes.has(/^(?:gcal|msgraph)_[0-9a-f]+_/.exec(row.id)?.[0] ?? '');
      if (!isRead) yield this.mapRow(row);
    }
  }

  /** All that are stored, so many at a time as are read in a moment: the notes of one event can be as long as a book. */
  private *storedRows(calendarId: string | null): Generator<CalendarEventRow, void, undefined> {
    const sizes = this.db.query<{ readonly position: number; readonly bytes: number }, [number, string | null, number]>(
      `SELECT rowid AS position, IFNULL(OCTET_LENGTH(notes), 0) AS bytes FROM mod_calendar_events
        WHERE rowid > ?1 AND (?2 IS NULL OR calendar_id = ?2) ORDER BY rowid LIMIT ?3`,
    );
    const stretch = this.db.query<CalendarEventRow, [number, number, string | null]>(
      'SELECT * FROM mod_calendar_events WHERE rowid > ?1 AND rowid <= ?2 AND (?3 IS NULL OR calendar_id = ?3) ORDER BY rowid',
    );
    let last = 0;
    for (;;) {
      const next = sizes.all(last, calendarId, ROWS_AT_A_STRETCH);
      let bytes = 0;
      let to = last;
      for (const { position, bytes: more } of next) {
        if (bytes > 0 && bytes + more > NOTE_BYTES_AT_A_STRETCH) {
          yield* stretch.all(last, to, calendarId);
          last = to;
          bytes = 0;
        }
        bytes += more;
        to = position;
      }
      yield* stretch.all(last, to, calendarId);
      last = to;
      if (next.length < ROWS_AT_A_STRETCH) return;
    }
  }

  /** Reads all events of the calendars at Google and Microsoft, and sees to it that those of every other kind are up to date. */
  private async readWholeCalendars(
    calendarId: string | undefined, signal: AbortSignal | undefined,
  ): Promise<{ readonly whole: readonly WholeCalendar[]; readonly notRead: readonly NotRead[] }> {
    const isAsked = (calendar: { readonly calendarId: string }): boolean => calendarId === undefined || calendar.calendarId === calendarId;
    const isInStep = (id: string, syncedAt: number | null | undefined): boolean =>
      this.keeper.problemOf(id) === undefined && typeof syncedAt === 'number' && !hasPassed(syncedAt, SYNC_EVERY_MS, Date.now());
    const localZone = this.localTimeZone();
    const ofAccounts = (await this.connected()).map(async (account) => {
      const { source, provider } = account;
      await this.awaitList(source, provider);
      const asked = this.keptOf(source, provider).filter(isAsked);
      const whole: WholeCalendar[] = [];
      const problems = await Promise.all(asked.map((calendar, at) => {
        if (provider === 'caldav') {
          return isInStep(syncKey(calendar), this.marks.get(calendar)?.syncedAt)
            ? undefined
            : problemOf(this.keeper.run(syncKey(calendar), () => this.keepCalendar(calendar, provider)));
        }
        const accountId = accountOf(source);
        const assertWanted = this.assertWantedSince(calendar);
        const isAtMicrosoft = provider === 'msgraph-oauth' && accountId !== undefined;
        const reading = isAtMicrosoft
          ? this.accounts.wholeMicrosoftCalendar(accountId, calendar.calendarId, localZone, signal)
          : this.wholeGoogleCalendar(calendar, signal);
        return problemOf(reading.then((events) => {
          assertWanted();
          whole[at] = { idPrefix: (isAtMicrosoft ? msgraphEventId : gcalEventId)(calendar.calendarId, '', accountId), events };
        }));
      }));
      return { whole, notRead: this.namesOfUnread(account, asked, problems) };
    });
    const ofFeeds = this.followedFeeds().filter(isAsked).map(async ({ id, label, lastSyncedAt }): Promise<NotRead[]> => {
      const problem = isInStep(id, lastSyncedAt) ? undefined : await problemOf(this.syncSubscription(id));
      return problem !== undefined && this.accounts.hasSubscription(id) ? [{ calendar: label, problem }] : [];
    });
    const [accounts, feeds] = await Promise.all([Promise.all(ofAccounts), Promise.all(ofFeeds)]);
    return {
      whole: accounts.flatMap(({ whole }) => whole.filter(Boolean)),
      notRead: [...accounts.flatMap(({ notRead }) => notRead), ...feeds.flat()],
    };
  }

  /** Sync a feed. Asked again while it is at it, it gives the outcome of that same sync. */
  syncSubscription(subscriptionId: string): Promise<{ readonly notModified: boolean; readonly imported: number }> {
    return this.feedSyncs.get(subscriptionId) ?? this.keeper.run(subscriptionId, () => this.syncFeedOnce(subscriptionId));
  }

  private syncFeedOnce(subscriptionId: string): Promise<{ readonly notModified: boolean; readonly imported: number }> {
    const running = this.feedSyncs.get(subscriptionId);
    if (running) return running;
    const sync = this.syncFeed(subscriptionId).finally(() => this.feedSyncs.delete(subscriptionId));
    this.feedSyncs.set(subscriptionId, sync);
    return sync;
  }

  private async syncFeed(subscriptionId: string): Promise<{ readonly notModified: boolean; readonly imported: number }> {
    this.assertNotDisposed();
    const res = await this.accounts.fetchSubscriptionIcs(subscriptionId, { deferCommit: true });
    this.assertNotDisposed();
    if (res.notModified) return { notModified: true, imported: 0 };
    const pieces = res.icsPieces ?? [];
    const survey = await surveyIcs(pieces);
    if (!survey.isCalendar) {
      throw new CalendarSyncError('refused', 'What the server of this feed gives is not a calendar. Open the address in a browser to see what it is, or follow the feed again with its new address.');
    }
    return this.notice.after(async () => {
      const { imported, storedIds } = await this.storeIcs(pieces, survey, {
        calendarId: res.calendarId,
        untrustedExternal: true,
        subscriptionId,
        known: (ev) => this.withoutDeleted(ev),
      });
      const slice = this.storing(subscriptionId);
      await slice(() => this.keepAnsweredDates(res.calendarId, storedIds));
      if (!survey.whole) {
        await slice(() => this.accounts.commitPartOfFeed(subscriptionId, res.movedTo));
        throw new CalendarSyncError('other', 'What the server of this feed gives is not a whole calendar, so some of its events can be missing.');
      }
      const removed = await this.removeGone(
        { calendarId: res.calendarId, subscriptionId }, (row) => storedIds.has(row.id) || isUnreadEvent(row, survey.uids), slice,
      );
      if (removed > 0) this.accounts.readSharedFeedsAgain(subscriptionId);
      await slice(() => this.accounts.commitSubscriptionSync(subscriptionId, res.etag, res.movedTo));
      return { notModified: false, imported };
    });
  }

  /** Remove a feed with its events, some milliseconds at a time. The feed itself goes last: until then it can be removed again. */
  async removeSubscription(subscriptionId: string): Promise<boolean> {
    this.assertNotDisposed();
    this.feedsBeingRemoved.add(subscriptionId);
    try {
      // Should the service stop halfway, the next start brings the events back.
      this.accounts.readFeedAnew(subscriptionId);
      return await this.notice.after(async () => {
        await this.removeAll(EVENTS_OF_FEED, [subscriptionId, subscriptionId]);
        return this.accounts.removeSubscription(subscriptionId);
      });
    } finally {
      this.feedsBeingRemoved.delete(subscriptionId);
    }
  }

  /** `href` is the path at that server, `url` the whole address: the calendars can be at another server of the same owner. */
  async discoverCalDav(input: {
    readonly url: string;
    readonly username: string;
    readonly password: string;
  }): Promise<Array<{ readonly href: string; readonly url: string; readonly displayName: string }>> {
    this.assertNotDisposed();
    const resolvedUser = await this.resolveExplicitCredentialAsync(input.username, 'username');
    const resolvedPass = await this.resolveExplicitCredentialAsync(input.password, 'password');
    this.assertNotDisposed();
    const found = await findCaldavCalendars({
      baseUrl: input.url,
      username: resolvedUser,
      password: resolvedPass,
      fetchImpl: this.options?.fetchImpl,
      dnsLookupFn: this.options?.dnsLookupFn,
      signal: this.disposeController.signal,
    });
    return found.map(({ url, name }) => ({ href: new URL(url).pathname, url, displayName: name }));
  }

  /** Reads the events of a CalDAV calendar. */
  async syncCalDav(input: CaldavSyncInput): Promise<{ readonly synced: number }> {
    const target = await this.caldavTarget(input);
    // With a sign-in, or a time, of its own it is read this once. Otherwise it is kept in step from now on.
    if ([input.username, input.password, input.fromIso, input.toIso].some((value) => value !== undefined)) {
      const result = await this.readCaldav(target, input);
      // An address that is no calendar has no events either. This refuses it.
      if (result.synced === 0) await caldavCalendarMark(target.config);
      return result;
    }
    const { baseUrl } = target.config;
    const isElsewhere = input.url !== undefined && baseUrl !== (await this.caldavTarget({ accountId: input.accountId })).config.baseUrl;
    const source = target.account?.id ?? FROM_ENVIRONMENT.caldav;
    const address = isElsewhere ? baseUrl : '';
    const calendarId = input.calendarId ?? this.calendars.of(source).find((known) => known.address === address)?.calendarId ?? FIRST_CALENDAR.caldav;
    const calendar: SyncedCalendar = { source, calendarId, address };
    return this.keeper.run(syncKey(calendar), async () => {
      const assertWanted = this.assertWantedSince(calendar);
      this.withUnread.delete(syncKey(calendar));
      return this.readCaldav(target, { calendarId }, { calendar, mark: await caldavCalendarMark(target.config), assertWanted });
    });
  }

  /** Where the events are read, and with which sign-in. */
  private async caldavTarget(input: CaldavSyncInput): Promise<CaldavTarget> {
    const source = input.accountId ?? FROM_ENVIRONMENT.caldav;
    const fetchImpl = this.options?.fetchImpl ?? fetch;
    const validateCaldavUrl = async (raw: string, label: string): Promise<string> => {
      // One that is kept in a password manager or set where GoodVibes was started was not looked at when it was entered.
      if (!URL.canParse(raw.trim())) throw new SignInNeededError(hasToLookLike('CALDAV_URL'));
      return fetchImpl === fetch || this.options?.dnsLookupFn
        ? assertSafeServiceBaseUrlResolved(raw, label, {
            preserveTrailingSlash: true,
            ...(this.options?.dnsLookupFn ? { dnsLookupFn: this.options.dnsLookupFn } : {}),
            signal: this.disposeController.signal,
          })
        : assertSafeServiceBaseUrl(raw, label, { preserveTrailingSlash: true });
    };

    const explicitUser = input.username !== undefined
      ? await this.resolveExplicitCredentialAsync(input.username, 'username')
      : undefined;
    const explicitPass = input.password !== undefined
      ? await this.resolveExplicitCredentialAsync(input.password, 'password')
      : undefined;

    let acc: CalendarAccountRecord | null = null;
    let safeUrl: string;
    let user: string;
    let pass: string;

    if (input.accountId) {
      acc = this.accountAt(input.accountId, 'caldav');
      if (!acc.caldavUrl?.trim()) throw new Error(noAddressStored(acc));
      const accountUrl = assertSafeServiceBaseUrl(acc.caldavUrl, 'the address of the CalDAV server', { preserveTrailingSlash: true });
      safeUrl = await validateCaldavUrl(input.url ?? accountUrl, 'the address of the CalDAV server');
      this.assertStillThere(accountUrl, safeUrl, source);
      const { credentials: creds, unresolvedFields } = await this.accounts.readCredentialsStrictAsync(acc.id);
      if (
        (explicitUser === undefined && unresolvedFields.includes('username'))
        || (explicitPass === undefined && unresolvedFields.includes('password'))
      ) {
        throw new Error(partsNotRead(`the calendar "${acc.label}"`, unresolvedFields, this.accounts.keysOutside(acc.id)));
      }
      const { username = '', password = '' } = creds ?? await this.signInOfSettings(new URL(accountUrl).origin) ?? {};
      user = explicitUser ?? username;
      pass = explicitPass ?? password;
    } else {
      const isAllGiven = input.url !== undefined && explicitUser !== undefined && explicitPass !== undefined;
      const settingsUrl = isAllGiven ? undefined : await this.ofSettings('CALDAV_URL');
      const rawUrl = input.url ?? settingsUrl;
      if (!rawUrl) throw new Error(NO_CALDAV_SERVER);
      safeUrl = await validateCaldavUrl(rawUrl, 'the address of the CalDAV server');
      if (settingsUrl) this.assertStillThere(assertSafeServiceBaseUrl(settingsUrl, 'CALDAV_URL', { preserveTrailingSlash: true }), safeUrl, source);
      user = explicitUser ?? await this.ofSettings('CALDAV_USERNAME') ?? '';
      pass = explicitPass ?? await this.ofSettings('CALDAV_PASSWORD') ?? '';
    }

    this.assertNotDisposed();
    return {
      account: acc,
      config: {
        baseUrl: safeUrl,
        username: user,
        password: pass,
        fetchImpl,
        dnsLookupFn: this.options?.dnsLookupFn,
        signal: this.disposeController.signal,
      },
    };
  }

  /** Reads all events of the calendar, or those of a time, and drops the stored ones that are gone. */
  private async readCaldav(
    { account: acc, config }: CaldavTarget,
    input: Pick<CaldavSyncInput, 'calendarId' | 'fromIso' | 'toIso'>,
    kept?: { readonly calendar: SyncedCalendar; readonly mark: string | null; readonly assertWanted: () => void },
  ): Promise<{ readonly synced: number }> {
    const { calendar, mark = null } = kept ?? {};
    const safeUrl = config.baseUrl;
    const assertStillWanted = kept?.assertWanted ?? ((): void => {
      this.assertNotDisposed();
      if (acc) this.assertAccountStillThere(acc.id);
    });
    const slice = this.writing(assertStillWanted);
    const localZone = this.localTimeZone();
    const calendarId = input.calendarId ?? 'caldav';
    // M-18: One malformed/uncontained resource href never aborts syncing the rest of the batch.
    const resolveHref = (href: string): string | null => {
      try {
        return resolveContainedCaldavResourceUrl(safeUrl, href).toString();
      } catch {
        return null;
      }
    };
    const storedIds = new Set<string>();
    const uidsByHref = new Map<string, ReadonlySet<string>>();
    let synced = 0;
    const store = (res: CaldavResource, changed: ReadonlySet<string>): void => {
      const resolvedHref = resolveHref(res.href);
      if (resolvedHref === null || changed.has(placeOf(acc?.id, resolvedHref))) return;
      uidsByHref.set(resolvedHref, icsUids(res.icsData));
      const parsed = parseIcsEvents(res.icsData, calendarId, acc?.id, localZone);
      for (const inFile of parsed) {
        const ev = acc ? inFile : this.withoutDeleted(inFile);
        if (!ev) continue;
        if (ev.id) storedIds.add(ev.id);
        try {
          storedIds.add(this.upsert({
            ...ev,
            ...(res.etag ? { etag: res.etag } : {}),
            remoteHref: resolvedHref,
            ...(acc ? { accountId: acc.id } : {}),
            untrustedExternal: true,
            isJustRead: true,
          }).id);
          synced += 1;
        } catch {
          // Isolate malformed VEVENT so remaining events in the CalDAV batch still sync cleanly
        }
      }
    };
    const { listedHrefs, complete, leftOut } = await this.changedHere.during((changed) => this.notice.after(() => reportCaldavEvents(
      config,
      // Stored as they come: what has arrived stays when the rest does not.
      (events) => {
        const next = events.values();
        return inSlices(() => {
          const { value: event } = next.next();
          if (event) store(event, changed);
          return event !== undefined;
        }, slice);
      },
      { fromIso: input.fromIso, toIso: input.toIso },
    )));
    assertStillWanted();
    if (!acc) await slice(() => this.keepAnsweredDates(calendarId, storedIds));
    const isWhole = complete && !input.fromIso && !input.toIso;
    if (isWhole) {
      const folderOf = (href: string): string => href.slice(0, href.lastIndexOf('/') + 1);
      const listed = new Set<string>();
      // The server listed the calendar's own folder. Events in a folder below it can belong to another calendar.
      const folders = new Set([safeUrl.endsWith('/') ? safeUrl : `${safeUrl}/`]);
      const hrefs = listedHrefs.values();
      await inSlices(() => {
        const next = hrefs.next();
        const href = next.done ? null : resolveHref(next.value);
        if (href !== null) {
          listed.add(href);
          folders.add(folderOf(href));
        }
        return !next.done;
      });
      await this.notice.after(() => this.removeGone({ accountId: acc?.id, calendarId }, (row) => {
        if (row.remote_href === null || !folders.has(folderOf(row.remote_href)) || storedIds.has(row.id)) return true;
        if (!listed.has(row.remote_href)) return false;
        const uids = uidsByHref.get(row.remote_href);
        return uids === undefined || isUnreadEvent(row, uids);
      }, slice));
    }
    if (calendar) {
      await slice(() => {
        this.keep(calendar);
        if (isWhole && leftOut.length === 0) this.wasRead(calendar, [EVER], mark);
      });
    }
    const [first] = leftOut;
    if (first) {
      const why = new CalendarSyncError('other', `${leftOut.length === 1 ? 'One event' : `${leftOut.length} events`} of this calendar could not be read. ${first.message}`);
      if (calendar && complete && mark !== null) {
        const before = this.withUnread.get(syncKey(calendar));
        this.withUnread.set(syncKey(calendar), { mark, why, at: Date.now(), times: before?.mark === mark ? before.times + 1 : 1 });
      }
      throw why;
    }
    if (calendar) this.withUnread.delete(syncKey(calendar));
    if (!complete) throw partlySynced('The CalDAV server');
    return { synced };
  }

  /** Sync the events of a registered `msgraph-oauth` account from Microsoft Graph: all of them, or with `limit` that many. */
  async syncMicrosoftGraphCalendar(accountId: string, calendarId: string = FIRST_CALENDAR['msgraph-oauth'], limit?: number): Promise<{ readonly synced: number }> {
    this.assertNotDisposed();
    this.accountAt(accountId, 'msgraph-oauth');
    const calendar: SyncedCalendar = { source: accountId, calendarId, address: '' };
    return this.keeper.run(syncKey(calendar), () => this.readMicrosoftGraph(accountId, calendarId, this.assertWantedSince(calendar), limit));
  }

  /** `mark` as null leaves the one there is. */
  private async readMicrosoftGraph(
    accountId: string, calendarId: string, assertWanted: () => void, limit?: number, mark: string | null = null,
  ): Promise<{ readonly synced: number }> {
    const calendar: SyncedCalendar = { source: accountId, calendarId, address: '' };
    const { listing, synced } = await this.changedHere.during(async (changed) => {
      const read = await this.accounts.fetchMicrosoftGraphEvents(accountId, limit, calendarId);
      return { listing: read, synced: await this.storeMicrosoftEvents(calendar, read.events, { assertWanted, changed }) };
    });
    const isWhole = limit === undefined && listing.completeBetween !== undefined && listing.completeOtherwise;
    if (listing.completeBetween) {
      const { fromMs, toMs } = withoutDayAtEnds(listing.completeBetween);
      await this.removeUnlisted(calendar, listing.completeOtherwise ? EVER : { fromMs, toMs }, (row) => {
        if (row.remote_uid !== null && listing.listedIds.has(row.remote_uid)) return true;
        // Before and after that time a series is listed without its dates: they stay for as long as the series does.
        const isListedByDate = row.end_ms > fromMs && row.start_ms < toMs;
        return !isListedByDate && row.series_uid !== null && listing.seriesIds.has(row.series_uid);
      }, assertWanted);
    }
    await this.writing(assertWanted)(() => {
      this.keep(calendar);
      // 4.3.0 stored a series once, as an event on its first date. Its dates are stored one by one now.
      for (const seriesId of listing.seriesIds) this.remove(msgraphEventId(calendarId, seriesId, accountId));
      if (isWhole) this.wasRead(calendar, listing.completeAt, mark ?? undefined);
    });
    if (limit === undefined && !isWhole) throw partlySynced('Microsoft');
    return { synced };
  }

  /** Reads what a calendar at Microsoft has in a time besides the one that is kept up to date. */
  private async readMicrosoftStretch(calendar: SyncedCalendar, wanted: Stretch, assertWanted: () => void): Promise<Stretch> {
    const listedIds = await this.changedHere.during(async (changed) => {
      const read = await this.accounts.fetchMicrosoftGraphStretch(calendar.source, calendar.calendarId, withDayAround(wanted));
      await this.storeMicrosoftEvents(calendar, read.events, { assertWanted, changed });
      return read.listedIds;
    });
    await this.removeNotIn(listedIds, calendar, wanted, assertWanted);
    return wanted;
  }

  /** Deletes what a calendar at Google or Microsoft does not have any more, among its events in a time. Says how many went. */
  private removeUnlisted(calendar: SyncedCalendar, { fromMs, toMs }: Stretch, isStillThere: (row: SyncedRow) => boolean, assertWanted: () => void): Promise<number> {
    const { source, calendarId } = calendar;
    const accountId = accountOf(source);
    const isAtMicrosoft = accountId !== undefined && this.accounts.getAccount(accountId)?.provider === 'msgraph-oauth';
    const idStart = (isAtMicrosoft ? msgraphEventId : gcalEventId)(calendarId, '', accountId);
    return this.notice.after(() => this.removeGone(
      { accountId, calendarId },
      (row) => !row.id.startsWith(idStart) || row.end_ms <= fromMs || row.start_ms >= toMs || isStillThere(row),
      this.writing(assertWanted),
    ));
  }

  /** The same with the list of all it has in that time. What is not in it can stand in a time now that was read before. */
  private async removeNotIn(listedIds: ReadonlySet<string>, calendar: SyncedCalendar, time: Stretch, assertWanted: () => void): Promise<void> {
    const removed = await this.removeUnlisted(calendar, time, (row) => row.remote_uid !== null && listedIds.has(row.remote_uid), assertWanted);
    if (removed > 0) this.lookedAt.forget((key) => key === syncKey(calendar));
  }

  /** All that is kept up to date was read. What was read besides is from before the change. */
  private wasRead(calendar: SyncedCalendar, kept: readonly Stretch[], mark?: string | null): void {
    this.marks.wasRead(calendar, kept, mark);
    this.lookedAt.forget((key) => key === syncKey(calendar));
  }

  /** How many could be stored. */
  private async storeMicrosoftEvents(
    { source: accountId, calendarId }: SyncedCalendar, listed: readonly MicrosoftGraphEvent[], { assertWanted, changed }: Reading,
  ): Promise<number> {
    assertWanted();
    const localZone = this.localTimeZone();
    const toDateIso = (iso: string): string => new Date(graphDateMs(iso, [localZone])).toISOString();
    let synced = 0;
    const events = listed.values();
    const storeNext = (): boolean => {
      const next = events.next();
      if (next.done) return false;
      const ev = next.value;
      const id = msgraphEventId(calendarId, ev.id, accountId);
      if (changed.has(id) || (ev.seriesUid && changed.has(msgraphEventId(calendarId, ev.seriesUid, accountId)))) return true;
      try {
        this.upsert({
          id,
          calendarId,
          title: ev.title,
          startIso: ev.allDay ? toDateIso(ev.startIso) : ev.startIso,
          endIso: ev.allDay ? toDateIso(ev.endIso) : ev.endIso,
          ...(ev.allDay ? { allDay: true } : {}),
          ...(ev.cancelled ? { cancelled: true } : {}),
          ...(ev.timeZone ? { timeZone: ev.timeZone } : {}),
          ...(ev.location ? { location: ev.location } : {}),
          ...(ev.notes ? { notes: ev.notes } : {}),
          ...(ev.organizer ? { organizer: ev.organizer } : {}),
          ...(ev.attendees ? { attendees: ev.attendees } : {}),
          ...(ev.etag ? { etag: ev.etag } : {}),
          ...(ev.seriesUid ? { seriesUid: ev.seriesUid } : {}),
          remoteUid: ev.id,
          accountId,
          untrustedExternal: true,
        });
        synced += 1;
      } catch {
        // Isolate individual malformed remote events
      }
      return true;
    };
    await this.notice.after(() => inSlices(storeNext, this.writing(assertWanted)));
    assertWanted();
    return synced;
  }

  /** Sync upcoming events from Google Calendar REST API using `GOOGLE_CALENDAR_ACCESS_TOKEN` or a registered `google-oauth` account. */
  async syncGoogleCalendar(calendarId: string = FIRST_CALENDAR['google-oauth'], accountId?: string): Promise<{ readonly synced: number }> {
    this.assertNotDisposed();
    const safeCalendarId = assertSafeCalendarPathSegment(calendarId.trim() || FIRST_CALENDAR['google-oauth'], 'Google Calendar calendarId');
    if (accountId) this.accountAt(accountId, 'google-oauth');
    return this.syncCalendar({ source: accountId ?? FROM_ENVIRONMENT['google-oauth'], calendarId: safeCalendarId, address: '' }, 'google-oauth');
  }

  /** The calendars of a Google account, with those it hides. */
  private async listGoogleCalendars(accountId: string | undefined): Promise<ListedCalendar[]> {
    const listed = new Map<string, { readonly id?: string; readonly summary?: string; readonly summaryOverride?: string; readonly primary?: boolean; readonly selected?: boolean }>();
    const fields = encodeURIComponent('items(id,summary,summaryOverride,primary,selected),nextPageToken');
    const trail = new PageTrail();
    let pageToken: string | undefined;
    do {
      const before = listed.size;
      const answer = await this.askGoogle<{ items?: Array<{ id?: string; summary?: string; summaryOverride?: string; primary?: boolean; selected?: boolean }>; nextPageToken?: string }>(
        '/calendar/v3/users/me/calendarList', accountId,
        `maxResults=250&showHidden=true&fields=${fields}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`, NEEDS_CALENDAR_RIGHT['google-oauth'],
      );
      for (const item of answer?.data.items ?? []) if (item.id && isSafeCalendarPathSegment(item.id)) listed.set(item.id, item);
      pageToken = answer?.data.nextPageToken;
      if (pageToken && !trail.goesOnTo(pageToken, listed.size - before)) break;
    } while (pageToken);
    const calendars = [...listed.values()];
    // Every account has a main one.
    if (pageToken || !calendars.some(({ primary }) => primary)) throw new CalendarSyncError('other', 'Google did not give the whole list.');
    const isOneShown = calendars.some(({ selected }) => selected);
    return calendars.map(({ id = '', summary, summaryOverride, primary = false, selected = false }) => ({
      ...(primary ? { calendarId: FIRST_CALENDAR['google-oauth'], ownId: id } : { calendarId: id }),
      address: '',
      name: summaryOverride?.trim() || summary?.trim() || id,
      isOnAtFirst: selected || (primary && !isOneShown),
    }));
  }

  /** Asks Google with the token set up without an account. Nothing is known to renew it with. */
  private async withConfiguredToken(): Promise<SignedRequest> {
    const { present, value: token } = await this.lookupDetailedAsync('GOOGLE_CALENDAR_ACCESS_TOKEN');
    if (!token) throw present ? this.unreadable('GOOGLE_CALENDAR_ACCESS_TOKEN') : new Error(notEntered('GOOGLE_CALENDAR_ACCESS_TOKEN'));
    return async (url, init) => {
      const resp = await this.accounts.askUntilSilent('Google', url, { ...init, headers: { ...init.headers, authorization: `Bearer ${token}` } });
      if (resp.status !== 401) return resp;
      await resp.body?.cancel().catch(() => {});
      throw new CalendarSyncError('refused', 'The access token of Google stored as GOOGLE_CALENDAR_ACCESS_TOKEN has run out. Connect the calendar as an account with a refresh token and its client ID: they keep it signed in.');
    };
  }

  private static googleEventsPath(calendarId: string): string {
    const path = `/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`;
    if (new URL(path, 'https://www.googleapis.com').pathname !== path) {
      throw new Error('Invalid Google Calendar calendarId: resolved URL pathname escaped events endpoint');
    }
    return path;
  }

  /**
   * One answer of Google to a question about calendars. `null`: what was asked is too long ago for Google. `whatNow` says
   * what the person can do when it refuses.
   */
  private async askGoogle<T>(
    path: string, accountId: string | undefined, query: string, whatNow: string = CONNECT_WITH_TOKENS,
  ): Promise<{ readonly data: T; readonly at: number | undefined } | null> {
    this.assertNotDisposed();
    const request = accountId ? await this.accounts.signedIn(accountId, 'google-oauth') : await this.withConfiguredToken();
    this.assertNotDisposed();
    const url = `https://www.googleapis.com${path}?${query}`;
    const resp = await request(url, { headers: { accept: 'application/json' } });
    if (resp.status === 410) {
      await resp.body?.cancel().catch(() => {});
      return null;
    }
    if (!resp.ok) {
      const { text } = await readBoundedTextStream(resp, 64 * 1024);
      if (resp.status === 403 && /rateLimitExceeded|quotaExceeded/i.test(text)) throw refusedSync('Google', 429, whatNow);
      throw refusedSync('Google', resp.status, whatNow, CALENDAR_IS_GONE);
    }
    const at = Date.parse(resp.headers.get('date') ?? '');
    const data = await readFittingJson(resp, 'Google') as T;
    this.assertNotDisposed();
    return { data, at: Number.isNaN(at) ? undefined : at };
  }

  /** Reads a Google calendar again when something in it has changed, or it was read yesterday, or, with `isAsked`, in any case. */
  private async syncGoogle(calendar: SyncedCalendar, assertWanted: () => void, isAsked = false): Promise<{ readonly synced: number }> {
    const known = this.marks.get(calendar);
    const mark = known?.mark ?? null;
    const isNew = mark === null || await this.takeGoogleNews(calendar, mark, assertWanted);
    if (known && mark !== null && !isNew && !isAsked && !hasPassed(known.readAt, DAY_MS, Date.now())) {
      this.marks.isStillInStep(calendar, mark);
      return { synced: 0 };
    }
    // Google lists by start, and a series without an end goes on for years: a year ahead is enough, and 500 events at least.
    const now = Date.now();
    const isEnough = (untilMs: number, upcoming: number): boolean => upcoming >= 500 && untilMs > now + KEPT_AHEAD_MS;
    const listing = await this.changedHere.during((changed) => (
      this.takeGoogleEvents(calendar, { fromMs: now - KEPT_BACK_MS, toMs: EVER.toMs }, isEnough, { assertWanted, changed })));
    assertWanted();
    this.wasRead(calendar, [listing.complete], listing.mark);
    return { synced: listing.synced };
  }

  /**
   * Whether an event was added, changed or deleted since `mark`, an RFC 3339 time of Google's clock. What was deleted goes
   * here, whenever it was: most of the time is not listed again.
   */
  private async takeGoogleNews(calendar: SyncedCalendar, mark: string, assertWanted: () => void): Promise<boolean> {
    const accountId = accountOf(calendar.source);
    const query = `maxResults=250&fields=${encodeURIComponent('items(id,status),nextPageToken')}&updatedMin=${encodeURIComponent(mark)}`;
    const listed = new Set<string | undefined>();
    const deleted = new Set<string | null>();
    const trail = new PageTrail();
    let isNew = false;
    let before = 0;
    let pageToken: string | undefined;
    do {
      before = listed.size;
      const answer = await this.askGoogle<{ items?: Array<{ id?: string; status?: string }>; nextPageToken?: string }>(
        CalendarStore.googleEventsPath(calendar.calendarId), accountId, `${query}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`,
      );
      if (!answer || !Array.isArray(answer.data.items)) return true;
      for (const { id, status } of answer.data.items) {
        isNew = true;
        listed.add(id);
        if (id && status === 'cancelled') deleted.add(id);
      }
      pageToken = answer.data.nextPageToken;
    } while (pageToken && trail.goesOnTo(pageToken, listed.size - before));
    assertWanted();
    if (deleted.size > 0) {
      await this.removeUnlisted(calendar, EVER, (row) => !deleted.has(row.remote_uid) && !deleted.has(row.series_uid), assertWanted);
    }
    return isNew || pageToken !== undefined;
  }

  /**
   * Takes over what a Google calendar has in a time, by the start of the events, until there is no more or it `isEnough`:
   * that is asked with the end of the time that is known by then, and with how many events are still to come.
   */
  private async takeGoogleEvents(
    calendar: SyncedCalendar, wanted: Stretch, isEnough: (untilMs: number, upcoming: number) => boolean, { assertWanted, changed }: Reading,
  ): Promise<GoogleListing> {
    const { calendarId: safeCalendarId } = calendar;
    const accountId = accountOf(calendar.source);
    const asked = withDayAround(wanted);
    const between = `timeMin=${encodeURIComponent(new Date(asked.fromMs).toISOString())}${wanted.toMs === EVER.toMs ? '' : `&timeMax=${encodeURIComponent(new Date(asked.toMs).toISOString())}`}`;
    let pageToken: string | undefined;
    let synced = 0;
    let mark: string | undefined;
    const nowMs = Date.now();
    const listedIds = new Set<string>();
    let lastStartMs = Number.NEGATIVE_INFINITY;
    let upcoming = 0;
    let ended = false;
    const trail = new PageTrail();
    const slice = this.writing(assertWanted);
    // An all-day event is stored by its date, which can be up to a day off the time Google counts with.
    const listedUntil = (): number => lastStartMs - DAY_MS;
    while (!ended) {
      if (isEnough(listedUntil(), upcoming)) break;
      const listedBefore = listedIds.size;
      const answer = await this.askGoogle<{ nextPageToken?: string; items?: GoogleItem[] }>(
        CalendarStore.googleEventsPath(safeCalendarId), accountId,
        `maxResults=250&singleEvents=true&orderBy=startTime&${between}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`,
      );
      // Not a list of events: what it does not name is not gone.
      if (!answer || !Array.isArray(answer.data.items)) throw partlySynced('Google');
      const { data, at } = answer;
      // A little earlier than Google's clock says, or than the own one when it doesn't, so that no change falls in between.
      mark ??= new Date(at === undefined ? nowMs - 5 * 60_000 : at - 60_000).toISOString();
      assertWanted();
      const items = answer.data.items;
      const storeItem = (item: GoogleItem): void => {
        try {
          if (item.id !== undefined && !isSafeCalendarPathSegment(item.id)) return;
          const cleanItemId = item.id?.trim();
          if (cleanItemId) listedIds.add(cleanItemId);
          const startMs = readGoogleTime(item.start);
          if (startMs > lastStartMs) lastStartMs = startMs;
          if (startMs >= nowMs) upcoming += 1;
          const event = readGoogleItem(item);
          if (!event) return;
          const id = cleanItemId ? gcalEventId(safeCalendarId, cleanItemId, accountId) : undefined;
          const ids = [id, item.recurringEventId && gcalEventId(safeCalendarId, item.recurringEventId, accountId)];
          if (ids.some((known) => known && (changed.has(known) || (!accountId && this.deletedOf(known))))) return;
          this.upsert({
            ...event,
            ...(id && cleanItemId ? { id, remoteUid: cleanItemId } : {}),
            calendarId: safeCalendarId,
            ...(accountId ? { accountId } : {}),
            ...(item.recurringEventId && isSafeCalendarPathSegment(item.recurringEventId) ? { seriesUid: item.recurringEventId } : {}),
            isJustRead: true,
          });
          synced += 1;
        } catch {
          // Isolate malformed remote Google Calendar event so remaining events still sync cleanly
        }
      };
      const next = items.values();
      await slice(() => this.keep(calendar));
      await this.notice.after(() => inSlices(() => {
        const { value: item } = next.next();
        if (item) storeItem(item);
        return item !== undefined;
      }, slice));
      pageToken = data.nextPageToken;
      ended = !pageToken;
      if (pageToken && !trail.goesOnTo(pageToken, listedIds.size - listedBefore)) throw partlySynced('Google');
    }
    // Where Google was not asked further, only the time up to the last event it listed is known.
    const complete = { fromMs: wanted.fromMs, toMs: ended ? wanted.toMs : Math.min(wanted.toMs, listedUntil()) };
    await this.removeNotIn(listedIds, calendar, complete, assertWanted);
    return { synced, complete, mark };
  }

  /** All events of a Google calendar for a calendar file. */
  private async wholeGoogleCalendar({ source, calendarId }: SyncedCalendar, signal: AbortSignal | undefined): Promise<Iterable<FileEvent>> {
    const accountId = accountOf(source);
    const query = `maxResults=500&fields=${encodeURIComponent(`items(${GOOGLE_FILE_FIELDS}),nextPageToken`)}`;
    const reader = new GoogleFileReader({ calendarId, accountId }, accountId ? undefined : this.unknownToGoogle(calendarId));
    const listed = new Set<string>();
    const trail = new PageTrail();
    let pageToken: string | undefined;
    do {
      signal?.throwIfAborted();
      const before = listed.size;
      const answer = await this.askGoogle<{ items?: GoogleItem[]; nextPageToken?: string }>(
        CalendarStore.googleEventsPath(calendarId), accountId, `${query}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`,
      );
      if (!answer || !Array.isArray(answer.data.items)) throw partlySynced('Google');
      for (const item of answer.data.items) {
        if (!item.id) continue;
        listed.add(item.id);
        reader.take(item.id, item);
      }
      pageToken = answer.data.nextPageToken;
      if (pageToken && !trail.goesOnTo(pageToken, listed.size - before)) throw partlySynced('Google');
    } while (pageToken);
    return reader.all();
  }

  /** What was deleted or answered in a Google calendar that is only read, with the token in the settings. */
  private unknownToGoogle(calendarId: string): DoneHereOnly {
    const prefix = gcalEventId(calendarId, '');
    const deleted = this.db.query<{ event_id: string }, [number, string]>('SELECT event_id FROM mod_calendar_deleted WHERE substr(event_id, 1, ?) = ?')
      .all(prefix.length, prefix).map(({ event_id: id }) => id.slice(prefix.length));
    const answeredDates = this.db.query<{ id: string; seriesId: string }, [number, string]>(
      `SELECT DISTINCT e.id, e.series_uid AS seriesId FROM mod_calendar_answers a JOIN mod_calendar_events e ON e.id = a.event_id
        WHERE substr(e.id, 1, ?) = ? AND e.series_uid IS NOT NULL`,
    ).all(prefix.length, prefix).map(({ id, seriesId }) => [id.slice(prefix.length), seriesId] as const);
    return {
      deleted: new Set(deleted),
      answeredDates: new Map(answeredDates),
      withAnswers: (attendees, id, seriesUid) => this.withAnswersHere({ id: gcalEventId(calendarId, id), calendarId, seriesUid, attendees }),
    };
  }

  /** The stored event an id out of `range()` stands for, and for a date of a series the start the series gives that date. */
  private locate(id: string): { readonly stored: CalendarEventRecord; readonly dateMs?: number | undefined } | null {
    const stored = this.get(id);
    if (stored) return { stored };
    const mark = id.lastIndexOf('#');
    if (mark <= 0 || !/^-?\d+$/.test(id.slice(mark + 1))) return null;
    const dateMs = Number(id.slice(mark + 1));
    const series = this.get(id.slice(0, mark));
    if (!series) return null;
    const changed = new Set(this.changedDatesOf(series).map((ev) => Date.parse(ev.recurrenceId!)));
    return startsOfSeries(series, dateMs, dateMs, 1, changed).starts.length > 0 ? { stored: series, dateMs } : null;
  }

  private static isSeries(ev: CalendarEventRecord): boolean {
    return Boolean(ev.rrule) || (ev.rdates?.length ?? 0) > 0;
  }

  /** One date of a series, as an event of its own. Undefined when the series has none then. */
  private static dateAt(series: CalendarEventRecord, startMs: number): CalendarEventRecord | undefined {
    if (!CalendarStore.isSeries(series) || startsOfSeries(series, startMs, startMs, 1).starts.length === 0) return undefined;
    const firstMs = Date.parse(series.startIso);
    return {
      ...series,
      id: startMs === firstMs ? series.id : `${series.id}#${startMs}`,
      startIso: new Date(startMs).toISOString(),
      endIso: new Date(startMs + Date.parse(series.endIso) - firstMs).toISOString(),
      rrule: undefined, rdates: undefined, exdates: undefined,
    };
  }

  /** One date of a series as the event that is stored next to the series when the date has something for itself. */
  private static ownDate({ rrule: _rrule, rdates: _rdates, exdates: _exdates, ...series }: CalendarEventRecord, dateMs: number): CalendarEventRecord {
    const dateIso = new Date(dateMs).toISOString();
    return {
      ...series,
      id: `${series.id}@${dateMs}`,
      startIso: dateIso,
      endIso: new Date(dateMs + Date.parse(series.endIso) - Date.parse(series.startIso)).toISOString(),
      recurrenceId: dateIso,
    };
  }

  /** The next date of a series that isn't over yet: one that was changed only when no other is left. */
  private nextDate(series: CalendarEventRecord): CalendarEventRecord | undefined {
    const now = Date.now();
    const changed = this.changedDatesOf(series);
    const { starts: [next], isRuleUnread } = startsOfSeries(
      series, now - (Date.parse(series.endIso) - Date.parse(series.startIso)), MAX_SAFE_DATE_MS, 1, new Set(changed.map((ev) => Date.parse(ev.recurrenceId!))),
    );
    if (isRuleUnread) return { ...series, unreadRule: true };
    return next === undefined
      ? changed.filter((ev) => !ev.cancelled && Date.parse(ev.endIso) >= now).sort((a, b) => a.startIso.localeCompare(b.startIso))[0]
      : CalendarStore.dateAt(series, next);
  }

  /** The dates of a series that were changed: each is stored as an event of its own, next to the series. */
  private changedDatesOf(series: CalendarEventRecord): CalendarEventRecord[] {
    return this.db.query<CalendarEventRow, [string, string | null, string, string | null, string | null]>(
      `SELECT * FROM mod_calendar_events INDEXED BY idx_calendar_changed_dates
        WHERE recurrence_id IS NOT NULL AND calendar_id = ? AND account_id IS ?
          AND (id LIKE ? ESCAPE '\\' OR remote_href = ? OR remote_uid = ?)`,
    ).all(
      series.calendarId,
      series.accountId ?? null,
      `${series.id.replace(/[\\%_]/g, '\\$&')}@%`,
      series.remoteHref ?? null,
      series.remoteUid ?? null,
    ).map((row) => this.mapRow(row));
  }

  /** The series a changed date belongs to, when it is stored here. */
  private seriesOf(changed: CalendarEventRecord): CalendarEventRecord | null {
    const mark = changed.id.lastIndexOf('@');
    const byId = mark > 0 ? this.get(changed.id.slice(0, mark)) : null;
    if (byId && !byId.recurrenceId && byId.calendarId === changed.calendarId && byId.accountId === changed.accountId) return byId;
    const row = this.db.query<CalendarEventRow, [string, string | null, string | null, string | null]>(
      `SELECT * FROM mod_calendar_events
        WHERE recurrence_id IS NULL AND calendar_id = ? AND account_id IS ? AND (remote_href = ? OR remote_uid = ?)
        LIMIT 1`,
    ).get(changed.calendarId, changed.accountId ?? null, changed.remoteHref ?? null, changed.remoteUid ?? null);
    return row ? this.mapRow(row) : null;
  }

  /** Whether a series still has a date when the one at `dateMs` is gone. */
  private hasDateBesides(series: CalendarEventRecord, dateMs: number): boolean {
    const changed = this.changedDatesOf(series).map((ev) => Date.parse(ev.recurrenceId!)).filter((ms) => ms !== dateMs);
    if (changed.length > 0) return true;
    const { starts, isRuleUnread } = startsOfSeries(series, Date.parse(series.startIso), MAX_SAFE_DATE_MS, 1, new Set([dateMs]));
    // The calendar it comes from can know more dates of a rule that can't be read here.
    return starts.length > 0 || (isRuleUnread && series.accountId !== undefined);
  }

  /** Delete an event here only; a series goes with its changed dates. */
  delete(id: string): boolean {
    const stored = this.get(id);
    if (!stored) return false;
    this.db.transaction(() => {
      this.remove(id);
      if (stored.recurrenceId) return;
      for (const changed of this.changedDatesOf(stored)) this.remove(changed.id);
    })();
    return true;
  }

  /**
   * Delete an event here and at the calendar it comes from (CalDAV, Google, Microsoft). For a repeating event `scope` says
   * how much: one date, or the whole series. Without it, the id of a date deletes that date, and any other id the whole event.
   */
  async deleteWithSync(id: string, scope?: 'date' | 'series'): Promise<boolean> {
    this.assertNotDisposed();
    const found = this.locate(id);
    if (!found) return false;
    const { stored } = found;
    if (stored.recurrenceId) {
      const series = this.seriesOf(stored);
      return scope === 'series'
        ? this.deleteWhole(series ?? stored, true)
        : this.deleteDate(series, stored, Date.parse(stored.recurrenceId));
    }
    const oneDate = scope === 'date' || (scope === undefined && found.dateMs !== undefined);
    return oneDate && CalendarStore.isSeries(stored)
      ? this.deleteDate(stored, null, found.dateMs ?? Date.parse(stored.startIso))
      : this.deleteWhole(stored, scope === 'series');
  }

  /** Delete one date of a series: `dateMs` is the start the series gives it, `changed` the event that replaces it, if any. */
  private async deleteDate(series: CalendarEventRecord | null, changed: CalendarEventRecord | null, dateMs: number): Promise<boolean> {
    const stored = series ?? changed!;
    const dateIso = new Date(dateMs).toISOString();
    const acc = stored.accountId ? this.accounts.getAccount(stored.accountId) : null;
    if (acc?.provider === 'caldav' && stored.remoteHref) {
      // A server refuses a series without a date, so with its last date the series goes.
      if (series && !this.hasDateBesides(series, dateMs)) return this.deleteWhole(series, true);
      const caldavCfg = await this.resolveAccountCaldavConfigAsync(acc, stored);
      this.assertNotDisposed();
      let remote: CaldavEvent | null = null;
      try {
        remote = await getCaldavEvent(caldavCfg, stored.remoteHref);
      } catch (err) {
        // Already deleted on the server (404/410): only what is stored here is left to delete.
        if (!(err instanceof CaldavHttpError && (err.status === 404 || err.status === 410))) throw err;
      }
      this.assertNotDisposed();
      if (remote !== null) {
        const patch = removeDateFromIcs(remote.icsData, dateIso, stored.remoteUid, this.localTimeZone());
        if (patch.kind === 'put') {
          const putRes = await putCaldavEvent(caldavCfg, stored.remoteHref, remote.withFiles(patch.icsData), remote.etag ?? stored.etag);
          this.assertNotDisposed();
          let nextEtag: string | undefined = putRes.etag;
          if (!nextEtag) {
            // RFC 4791 §5.3.2.1: PUT returning 204 without ETag invalidates the pre-PUT ETag.
            nextEtag = await getCaldavEtag(caldavCfg, stored.remoteHref).catch(() => undefined);
            this.assertNotDisposed();
          }
          // M-17 / M-11: Update ETag (or clear stale pre-PUT ETag to NULL) across ALL sibling rows sharing this remote_href
          this.syncSiblingEtagsForRemoteHref(acc.id, stored.remoteHref, nextEtag ?? null);
        } else if (patch.kind === 'delete_standalone') {
          await deleteCaldavEvent(caldavCfg, stored.remoteHref, remote.etag ?? stored.etag);
          this.assertNotDisposed();
        } else {
          throw new Error(
            `Could not find this date of "${stored.title}" in the calendar on the server, so nothing was deleted. Sync the calendar and try again.`,
          );
        }
      }
    }
    this.noteChanged(stored);
    this.db.transaction(() => {
      this.rememberDeleted(stored, { dateIso });
      if (changed) this.remove(changed.id);
      const current = series ? this.get(series.id) : null;
      if (!current) return;
      if (!current.accountId && !this.hasDateBesides(current, dateMs)) {
        this.remove(current.id);
        return;
      }
      const skipped = current.exdates ?? [];
      if (!skipped.some((ex) => Date.parse(ex) === dateMs)) this.upsert({ ...current, exdates: [...skipped, dateIso] });
    })();
    return true;
  }

  /**
   * Delete a stored event with every date it has, at the calendar it comes from and here. `withItsSeries` also takes what
   * belongs with it: the other dates of a Google or Microsoft series, or the other changed dates when their series is not here.
   */
  private async deleteWhole(stored: CalendarEventRecord, withItsSeries: boolean): Promise<boolean> {
    const seriesUid = withItsSeries ? stored.seriesUid : undefined;
    const acc = stored.accountId ? this.accounts.getAccount(stored.accountId) : null;
    if (acc?.provider === 'caldav' && stored.remoteHref) {
      const caldavCfg = await this.resolveAccountCaldavConfigAsync(acc, stored);
      this.assertNotDisposed();
      await deleteCaldavEvent(caldavCfg, stored.remoteHref, stored.etag);
    } else if (acc?.provider === 'msgraph-oauth' && stored.id.startsWith('msgraph_')) {
      await this.accounts.deleteMicrosoftGraphEvent(acc.id, seriesUid ?? CalendarStore.extractMsGraphRemoteEventId(stored), stored.calendarId);
    } else if (acc?.provider === 'google-oauth' && stored.id.startsWith('gcal_')) {
      await this.accounts.deleteGoogleEvent(acc.id, seriesUid ?? CalendarStore.extractGoogleRemoteEventId(stored), stored.calendarId || 'primary');
    }
    this.assertNotDisposed();
    this.noteChanged(stored, seriesUid);
    return this.db.transaction(() => {
      this.rememberDeleted(stored, { seriesUid });
      if (seriesUid) {
        this.db.query('DELETE FROM mod_calendar_events WHERE series_uid = ? AND calendar_id = ? AND account_id IS ?')
          .run(seriesUid, stored.calendarId, stored.accountId ?? null);
        this.notice.changed();
      }
      if (withItsSeries) {
        for (const changed of this.changedDatesOf(stored)) this.remove(changed.id);
      }
      return this.delete(stored.id) || seriesUid !== undefined;
    })();
  }

  /** The other calendar an event is kept in, when it is not kept here: only there can it be changed. */
  private keptElsewhere(ev: CalendarEventRecord): string | undefined {
    if (ev.accountId) {
      const label = this.accounts.getAccount(ev.accountId)?.label ?? ev.accountId;
      const calendar = this.calendars.of(ev.accountId).find(({ calendarId }) => calendarId === ev.calendarId);
      return calendar && !isFirstCalendar(calendar) ? `${label} (${nameOf(calendar)})` : label;
    }
    if (ev.subscriptionId) return this.accounts.listSubscriptions().find((sub) => sub.id === ev.subscriptionId)?.label ?? ev.subscriptionId;
    if (ev.id.startsWith('gcal_')) return WITHOUT_ACCOUNT['google-oauth'];
    return ev.remoteHref ? WITHOUT_ACCOUNT.caldav : undefined;
  }

  /** `keptElsewhere` for many events: each calendar is looked up once. */
  private keepers(): (ev: CalendarEventRecord) => string | undefined {
    const known = new Map<string, string | undefined>();
    return (ev) => {
      const source = `${ev.accountId ?? ''}\0${ev.accountId ? ev.calendarId : ''}\0${ev.subscriptionId ?? ''}\0${ev.remoteHref ? 1 : 0}\0${ev.id.startsWith('gcal_') ? 1 : 0}`;
      if (!known.has(source)) known.set(source, this.keptElsewhere(ev));
      return known.get(source);
    };
  }

  /** The events of `range()` for a screen, each with the other calendar it is kept in, if any: only there can it be changed. */
  withKeeper(events: readonly CalendarEventRecord[]): Array<CalendarEventRecord & { readonly keptIn?: string }> {
    const keeperOf = this.keepers();
    return events.map((ev) => {
      const keptIn = keeperOf(ev);
      return keptIn === undefined ? ev : { ...ev, keptIn };
    });
  }

  /** The events of `range()` as the agent reads them: one line each, with the id to change it by, or the calendar it is kept in. */
  listForAgent(events: readonly CalendarEventRecord[]): string {
    const zone = this.localTimeZone();
    const lines = [`Times are in ${zone}.`];
    const seriesIds = new Set<string>();
    const keeperOf = this.keepers();
    const notesOf = (ev: CalendarEventRecord): string => ev.notes?.replace(/\s+/g, ' ').trim() ?? '';
    const withNotes = events.filter(notesOf).length;
    const areNotesWhole = withNotes === 1 || events.reduce((sum, ev) => sum + notesOf(ev).length, 0) <= AGENT_NOTES_CHARS;
    const notesRoom = areNotesWhole ? Number.POSITIVE_INFINITY : Math.max(MIN_AGENT_NOTE_CHARS, Math.floor(AGENT_NOTES_CHARS / withNotes));
    let isNoteCut = false;
    for (const ev of events) {
      const keptIn = keeperOf(ev);
      let id = ev.id;
      if (!keptIn && CalendarStore.isSeries(ev)) {
        // The first date of a series has the plain id of the series. Here every date gets an id of its own.
        const mark = `#${Date.parse(ev.startIso)}`;
        const seriesId = ev.id.endsWith(mark) ? ev.id.slice(0, -mark.length) : ev.id;
        seriesIds.add(seriesId);
        id = `${seriesId}${mark}`;
      }
      const place = ev.location ? ` (${ev.location})` : '';
      const notes = notesOf(ev);
      const shownNotes = notes.length > notesRoom ? `${firstChars(notes, notesRoom).trimEnd()}…` : notes;
      isNoteCut ||= shownNotes !== notes;
      const unread = ev.unreadRule ? ` It repeats, but its other dates can't be worked out from its rule: ${ev.rrule}.` : '';
      lines.push(`- ${describeWhen(ev, zone)}: ${ev.cancelled ? 'CANCELLED: ' : ''}${ev.title}${place} [${keptIn ? `in "${keptIn}"` : `id ${id}`}]${unread}${notes && ` Notes: ${shownNotes}`}`);
    }
    if (isNoteCut) lines.push('Notes that end with "…" go on. Ask for the time of that one event to read them whole.');
    for (const seriesId of seriesIds) {
      const series = this.get(seriesId);
      if (series) lines.push(`Series ${seriesId}: "${series.title}", ${series.rrule ?? 'listed dates'}, first date ${describeWhen(series, zone)}`);
    }
    return lines.join('\n');
  }

  /**
   * Change an event that is kept here: one event, one date of a series (by the id of that date), or a whole series, whose
   * start and end are those of its first date. What `changes` leaves out stays as it is; an empty text removes it.
   */
  changeEvent(
    id: string, changes: EventChanges, ownDate?: ChangedDate,
  ): { readonly before: CalendarEventRecord; readonly after: CalendarEventRecord } {
    const found = this.locate(id);
    if (!found) throw new CalendarChangeError('This event is no longer in the calendar.', `The id was "${id}". List the calendar again for its present id.`);
    const { stored, dateMs } = found;
    const keptIn = this.keptElsewhere(stored);
    if (keptIn) throw new CalendarChangeError(`This event is kept in "${keptIn}" and can only be changed there.`, 'Do not add a second one here; tell the person.');
    if (changes.rrule !== undefined && (dateMs !== undefined || stored.recurrenceId)) {
      throw new Error('This id stands for one date of a series. To change how the series repeats, use the id of the series.');
    }
    const newZone = readGivenTimeZone(changes.timeZone);

    const durationMs = Date.parse(stored.endIso) - Date.parse(stored.startIso);
    const before: CalendarEventRecord = dateMs === undefined
      ? stored
      : { ...stored, startIso: new Date(dateMs).toISOString(), endIso: new Date(dateMs + durationMs).toISOString() };
    const startMs = changes.start?.ms ?? Date.parse(before.startIso);
    const allDay = changes.start?.isDate ?? changes.end?.isDate ?? before.allDay ?? false;
    const wasAllDay = before.allDay ?? false;
    if ((changes.end && changes.end.isDate !== allDay) || (allDay !== wasAllDay && !changes.start)) throw new Error(MIXED_TIMES);
    const keptDurationMs = allDay === wasAllDay ? durationMs : allDay ? 0 : 3_600_000;
    const endMs = changes.end?.ms ?? (changes.start ? startMs + keptDurationMs : Date.parse(before.endIso));

    const hasText = (text: string | undefined): text is string => text !== undefined && text.trim() !== '';
    const { location: oldLocation, notes: oldNotes, rrule: oldRrule, allDay: _allDay, timeZone: oldZone, ...rest } = before;
    const location = changes.location ?? oldLocation;
    const notes = changes.notes ?? oldNotes;
    const rrule = changes.rrule ?? oldRrule;
    const timeZone = newZone ?? oldZone ?? (changes.rrule ? this.localTimeZone() : undefined);
    const next = {
      ...rest,
      title: changes.title ?? before.title,
      startIso: new Date(startMs).toISOString(),
      endIso: new Date(endMs).toISOString(),
      ...(allDay ? { allDay } : {}),
      ...(timeZone && !allDay ? { timeZone } : {}),
      ...(hasText(location) ? { location } : {}),
      ...(hasText(notes) ? { notes } : {}),
      ...(hasText(rrule) ? { rrule } : {}),
    };
    if (changes.rrule !== undefined) assertGivesDates(next);

    if (dateMs !== undefined) {
      const { rrule: _rrule, exdates: _exdates, rdates: _rdates, etag: _etag, ...date } = next;
      return { before, after: this.upsert({ ...date, id: `${stored.id}@${dateMs}`, recurrenceId: new Date(dateMs).toISOString() }) };
    }
    if (!CalendarStore.isSeries(stored)) return { before, after: this.upsert(next) };
    return { before, after: this.changeSeries(stored, next, ownDate) };
  }

  /**
   * Change an event the way somebody sees it in a calendar: `id` is that of the date they look at, and the times are those of
   * this date, also when `scope` is the whole series. The series then moves by as much as the date did, on the clock.
   */
  changeShownEvent(id: string, scope: 'date' | 'series' | undefined, changes: EventChanges): CalendarEventRecord {
    const found = this.locate(id);
    if (!found) return this.changeEvent(id, changes).after;
    const series = found.stored.recurrenceId ? this.seriesOf(found.stored) : found.stored;
    if (!series || !CalendarStore.isSeries(series)) return this.changeEvent(id, changes).after;
    const firstMs = Date.parse(series.startIso);
    if (scope !== 'series') return this.changeEvent(found.stored.recurrenceId ? id : `${series.id}#${found.dateMs ?? firstMs}`, changes).after;
    const shown = found.stored;
    const ownDate = shown.recurrenceId ? { id: shown.id, changes } : undefined;
    const { start, end } = changes;
    if (!start || !end) return this.changeEvent(series.id, changes, ownDate).after;

    const wasDate = shown.allDay ?? false;
    const isNewKind = start.isDate !== wasDate;
    // A date that was changed alone can last all day when its series doesn't, and the other way round. That alone changes nothing for the series.
    const isDate = isNewKind ? start.isDate : series.allDay ?? false;
    const zone = series.timeZone ?? (series.allDay ? this.localTimeZone() : 'UTC');
    const dayOf = (clockMs: number): number => Math.floor(clockMs / DAY_MS) * DAY_MS;
    const onClock = (ms: number, isDay = false): number => {
      const clockMs = isDay ? ms : clockAsUtcMs(ms, zone);
      return isDate ? dayOf(clockMs) : clockMs;
    };
    const firstWasMs = onClock(firstMs, series.allDay);
    const firstClockMs = (isNewKind ? dayOf(firstWasMs) : firstWasMs)
      + onClock(start.ms, start.isDate) - onClock(found.dateMs ?? Date.parse(shown.startIso), wasDate);
    const newFirstMs = isDate ? firstClockMs : clockToMs(firstClockMs, zone);

    const lengthOf = (ev: CalendarEventRecord): number => Date.parse(ev.endIso) - Date.parse(ev.startIso);
    const typedMs = end.ms - start.ms;
    const longerMs = wasDate === (series.allDay ?? false) ? typedMs - lengthOf(shown) : 0;
    const lengthMs = lengthOf(series) + longerMs;
    const isNothingLeft = longerMs < 0 && (isDate ? lengthMs < 0 : lengthMs <= 0);
    return this.changeEvent(series.id, {
      ...changes,
      start: { ms: newFirstMs, isDate },
      end: { ms: newFirstMs + (isNewKind || isNothingLeft ? typedMs : lengthMs), isDate },
      ...(series.allDay && !isDate ? { timeZone: zone } : {}),
    }, ownDate).after;
  }

  /**
   * Store a changed series. The dates it leaves out, adds or has changed move along with its start, on the clock of its zone.
   * `ownDate` is the changed date the person was looking at, with what they typed there.
   */
  private changeSeries(stored: CalendarEventRecord, next: CalendarEventRecord, ownDate?: ChangedDate): CalendarEventRecord {
    const zoneOf = (ev: { readonly allDay?: boolean | undefined; readonly timeZone?: string | undefined }): string =>
      (ev.allDay ? 'UTC' : ev.timeZone ?? 'UTC');
    const movedByMs = clockAsUtcMs(Date.parse(next.startIso), zoneOf(next)) - clockAsUtcMs(Date.parse(stored.startIso), zoneOf(stored));
    const moveAlong = (iso: string): string =>
      new Date(clockToMs(clockAsUtcMs(Date.parse(iso), zoneOf(stored)) + movedByMs, zoneOf(next))).toISOString();
    const lastMoment = next.rrule === stored.rrule ? /UNTIL=(\d{8}T\d{6}Z?)/i.exec(next.rrule ?? '') : null;
    const lastIso = lastMoment ? parseIcsZonedDateTime(lastMoment[1]!, stored.timeZone)?.iso : undefined;
    let rrule = lastMoment && lastIso
      ? next.rrule!.replace(lastMoment[0], `UNTIL=${moveAlong(lastIso).replace(/[-:]|\.\d{3}/g, '')}`)
      : next.rrule;
    if (rrule && next.rrule === stored.rrule) {
      const dayOf = (ev: CalendarEventRecord): number => Math.floor(clockAsUtcMs(Date.parse(ev.startIso), zoneOf(ev)) / DAY_MS);
      rrule = moveWeekdays(rrule, dayOf(next) - dayOf(stored));
    }
    const { exdates, rdates } = stored;
    const moved: CalendarEventRecord = {
      ...next,
      ...(rrule ? { rrule } : {}),
      ...(exdates ? { exdates: exdates.map(moveAlong) } : {}),
      ...(rdates ? { rdates: rdates.map(moveAlong) } : {}),
    };
    const hasDateAt = (ms: number): boolean => startsOfSeries({ ...moved, exdates: [] }, ms, ms, 1).starts.length > 0;
    if (moved.rrule && (movedByMs !== 0 || moved.rrule !== stored.rrule) && !hasDateAt(Date.parse(moved.startIso))) {
      throw new CalendarChangeError(`The series repeats by the rule ${moved.rrule}, which has no date on its new first day.`, 'Pass the rrule that goes with it as well.');
    }

    const changedDates = this.changedDatesOf(stored);
    return this.db.transaction(() => {
      for (const changed of changedDates) this.remove(changed.id);
      const after = this.upsert(moved);
      for (const changed of changedDates) {
        const recurrenceId = moveAlong(changed.recurrenceId!);
        // A date the series no longer has goes, and with it what was changed about it.
        if (!hasDateAt(Date.parse(recurrenceId))) continue;
        const { id } = this.upsert({ ...this.followSeries(changed, stored, after, recurrenceId), id: `${stored.id}@${Date.parse(recurrenceId)}`, recurrenceId });
        if (changed.id === ownDate?.id) this.changeEvent(id, ownDate.changes);
      }
      return after;
    })();
  }

  /** A changed date after its series changed: what it has in common with the series follows it, the rest stays its own. */
  private followSeries(changed: CalendarEventRecord, was: CalendarEventRecord, now: CalendarEventRecord, dateIso: string): CalendarEventRecord {
    const durationOf = (ev: CalendarEventRecord): number => Date.parse(ev.endIso) - Date.parse(ev.startIso);
    const { location, notes, allDay, timeZone, ...own } = changed;
    const place = location === was.location ? now.location : location;
    const text = notes === was.notes ? now.notes : notes;
    const atItsTime = Date.parse(changed.startIso) === Date.parse(changed.recurrenceId!)
      && durationOf(changed) === durationOf(was) && (allDay ?? false) === (was.allDay ?? false);
    const when = atItsTime ? now : changed;
    return {
      ...own,
      title: changed.title === was.title ? now.title : changed.title,
      startIso: atItsTime ? dateIso : changed.startIso,
      endIso: atItsTime ? new Date(Date.parse(dateIso) + durationOf(now)).toISOString() : changed.endIso,
      ...(when.allDay ? { allDay: true } : {}),
      ...(when.timeZone ? { timeZone: when.timeZone } : {}),
      ...(place ? { location: place } : {}),
      ...(text ? { notes: text } : {}),
    };
  }
}

/** A time that is given: a moment, or for an all-day event a date (in the form those are stored in). */
interface GivenTime {
  readonly ms: number;
  readonly isDate: boolean;
}

interface EventChanges {
  readonly title?: string | undefined;
  readonly start?: GivenTime | undefined;
  readonly end?: GivenTime | undefined;
  readonly timeZone?: string | undefined;
  readonly location?: string | undefined;
  readonly notes?: string | undefined;
  readonly rrule?: string | undefined;
}

/** A date of a series that was changed alone before, and what is changed of it now. */
interface ChangedDate {
  readonly id: string;
  readonly changes: EventChanges;
}

/** Why an event cannot be changed, and what the agent can do about it. */
class CalendarChangeError extends Error {
  constructor(message: string, readonly advice: string) {
    super(message);
  }
}

/** Refuses a rule written here that gives no dates. One from another calendar is kept, and its event shown on its first date. */
function assertGivesDates(event: DatedEvent): void {
  const startMs = Date.parse(event.startIso);
  if (!event.rrule || !startsOfSeries(event, startMs, startMs, 1).isRuleUnread) return;
  throw new Error(`The rule "${event.rrule}" gives no dates. Write it the way calendars do, such as FREQ=WEEKLY;BYDAY=MO,WE.`);
}

const MIXED_TIMES = 'Give the start and the end both as dates (all day) or both as times.';

function readAgentTime(raw: string, label: 'startIso' | 'endIso'): GivenTime {
  const trimmed = raw.trim();
  const isDate = DATE_ONLY_ISO_RE.test(trimmed);
  const { ms } = parseStrictIso(isDate ? `${trimmed}T00:00:00Z` : trimmed, label);
  return { ms: isDate && label === 'endIso' ? ms + DAY_MS - 1000 : ms, isDate };
}

function changeForAgent(store: CalendarStore, id: string, changes: EventChanges): ReturnType<CalendarStore['changeEvent']> {
  try {
    return store.changeEvent(id, changes);
  } catch (err) {
    throw err instanceof CalendarChangeError ? new Error(`${err.message} ${err.advice}`) : err;
  }
}

/** A stretch of time as a page shows it, in the time zone of its reader. */
const StretchSchema = z.object({ fromIso: z.string().min(1), toIso: z.string().min(1), timeZone: z.string().optional() });

export function createCalendarModule(
  db: Database,
  options?: {
    readonly secretResolver?: ((key: string) => string | undefined) | undefined;
    readonly secretResolverAsync?: ((key: string) => Promise<string | undefined>) | undefined;
    readonly vaultSecretResolverAsync?: ((key: string) => Promise<string | undefined>) | undefined;
    readonly outsideKey?: ((key: string) => OutsideKey | undefined) | undefined;
    /** Calls `listener` when `outsideKey` can say something else than before, until what it returns is called. */
    readonly onOutsideKeys?: ((listener: () => void) => () => void) | undefined;
    readonly secretStore?: CalendarSecretStorePort | undefined;
    readonly fetchImpl?: typeof fetch | undefined;
    readonly dnsLookupFn?: DnsLookupFn | undefined;
    readonly exposure?: ExposureTracker | undefined;
    readonly taintLedger?: UntrustedContentLedger | undefined;
    readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
    readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
    readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
    /** The owner's time zone, when their profile names one. */
    readonly getTimeZone?: (() => string | undefined) | undefined;
    /** Called after events, connected calendars or feeds changed, once for all that happens in one go. */
    readonly onChanged?: (() => void) | undefined;
    /** Gets what has come, changed or gone in the connected calendars and the feeds since they were first read. */
    readonly onNews?: ((news: readonly CalendarNews[]) => void) | undefined;
    /** Resolves when the start is over. From then on calendars and feeds are synced by themselves; without it only when asked. */
    readonly whenStarted?: (() => Promise<void>) | undefined;
    /** Calls `listener` with the name of each secret that is stored or deleted, until what it returns is called. */
    readonly onSecretChanged?: ((listener: (key: string) => void) => () => void) | undefined;
    readonly writeInSteps?: WriteInSteps | undefined;
    /** For what the other machines of the group are to have too. */
    readonly shareList?: ShareList | undefined;
  },
): GoodVibesModule {
  let store: CalendarStore | null = null;
  let shared: readonly SharedListHandle[] = [];
  let stopListening: (() => void) | undefined;
  const arrivingFiles = new ArrivingFiles();
  let disposed = true;
  let generation = 0;
  const getStore = (expectedGen?: number): CalendarStore => {
    if (disposed || (expectedGen !== undefined && expectedGen !== generation)) {
      throw new Error(SWITCHED_OFF);
    }
    store ??= new CalendarStore(db, {
      ...options,
      onChanged: () => {
        options?.onChanged?.();
        for (const list of shared) list.changed();
      },
    });
    return store;
  };
  return defineModule({
    manifest: {
      id: 'mod-calendar',
      name: 'Calendar (CalDAV / Google / ICS)',
      version: '4.7.2',
      kind: 'tool-pack',
      description: 'Multi-account calendar (Google OAuth / Graph / CalDAV), DST-accurate TZID RRULE recurrences, attendee RSVP, ICS subscriptions, and read-time exposure tainting',
      capabilities: [
        'calendar.upsert', 'calendar.change', 'calendar.range', 'calendar.rsvp', 'calendar.importIcs', 'calendar.exportIcs',
        'calendar.syncCalDav', 'calendar.caldav.discover', 'calendar.syncGoogle', 'calendar.syncMicrosoftGraph',
        'calendar.accounts.register', 'calendar.accounts.list', 'calendar.accounts.setCalendar', 'calendar.accounts.remove',
        'calendar.subscriptions.add', 'calendar.subscriptions.list', 'calendar.subscriptions.sync', 'calendar.subscriptions.remove',
        'calendar.delete',
      ],
    },
    setup(ctx) {
      const storageNs = ctx.getStorageNamespace?.();
      storageNs?.registerOwnedTables([
        'mod_calendar_events',
        'mod_calendar_accounts',
        'mod_calendar_subscriptions',
        'mod_calendar_deleted',
        'mod_calendar_answers',
        'mod_calendar_sync_marks',
        'mod_calendar_calendars',
        'mod_calendar_lists',
      ]);
      disposed = false;
      generation += 1;
      const gen = generation;
      const requireStore = (): CalendarStore => getStore(gen);
      const opened = requireStore();
      void options?.whenStarted?.().then(() => opened.keepInStep(), () => {});
      const listening = [options?.onSecretChanged?.((key) => opened.secretChanged(key)), options?.onOutsideKeys?.(() => opened.outsideKeysHeard())];
      stopListening = () => { for (const stop of listening) stop?.(); };
      const { shareList } = options ?? {};
      shared = shareList ? sharedCalendars(requireStore).map((list) => shareList(list)) : [];
      const chats = chatsOf({ ...options, isKnownSession: (id) => requireStore().isVerifiedSession(id) }, 'your calendar');
      const listAccounts = async () => {
        const active = requireStore();
        const withoutAccount = await active.calendarsWithoutAccount();
        return {
          accounts: active.accounts.listAccounts().map((account) => ({ ...account, ...active.accountStanding(account.id, account.provider) })),
          withoutAccount: withoutAccount.map((provider) => {
            const id = FROM_ENVIRONMENT[provider];
            return { id, provider, ...active.accountStanding(id, provider) };
          }),
        };
      };
      const listFeeds = () => {
        const active = requireStore();
        return { subscriptions: active.accounts.listSubscriptions().map((feed) => ({ ...feed, ...active.standingOf(feed.id, feed.lastSyncedAt) })) };
      };
      const eventsIn = async (
        { fromIso, toIso, timeZone, calendarId }: z.infer<typeof StretchSchema> & { readonly calendarId?: string | undefined }, limit: number, sessionId?: string,
      ) => {
        const active = requireStore();
        const isPartial = await active.isTimeMissing(CalendarStore.stretchOf(fromIso, toIso));
        const events = active.withKeeper(active.range(fromIso, toIso, calendarId, limit, sessionId, timeZone));
        return { events, ...(isPartial ? { isPartial } : {}) };
      };
      /** What a page of the calendar shows. Without the events when there are more than one answer gives. */
      const pageOf = async (stretch: z.infer<typeof StretchSchema>) => {
        const [shown, accounts] = await Promise.all([eventsIn(stretch, MAX_RANGE_EVENTS), listAccounts()]);
        return { ...(shown.events.length < MAX_RANGE_EVENTS ? shown : {}), ...accounts, ...listFeeds() };
      };
      /** For all that changes something. A page that read again what it shows after it would ask for the passkey a second time. */
      const changes = {
        registerRpc: <TInput, TOutput extends object>(change: RpcMethodRegistration<TInput, TOutput>): void => ctx.registerRpc({
          ...change,
          description: `${change.description}. With \`shown\`, a stretch of time, the answer also holds its events and the connected calendars and feeds as they are after that`,
          inputSchema: change.inputSchema.and(z.object({ shown: StretchSchema.optional() })),
          handler: async (input, call) => {
            // Refused before anything is changed when it is no stretch of time
            if (input.shown) CalendarStore.stretchOf(input.shown.fromIso, input.shown.toIso);
            const answer = await change.handler({ ...input, shown: undefined }, call);
            if (!input.shown || 'waitingForMore' in answer) return answer;
            // The notice of this change goes out first, so that one after the answer always means something newer.
            await new Promise((goOn) => setImmediate(goOn));
            return { ...answer, shown: await pageOf(input.shown) };
          },
        }),
      };
      changes.registerRpc({
        method: 'calendar.upsert',
        riskClass: 'admin',
        description: 'Create or update a calendar event (supports IANA timeZone, RRULE, EXDATE, RDATE, and attendees)',
        inputSchema: z.object({
          id: z.string().trim().min(1).optional(),
          calendarId: z.string().trim().min(1).optional(),
          title: z.string().trim().min(1),
          startIso: z.string().min(1),
          endIso: z.string().min(1),
          allDay: z.boolean().optional(),
          timeZone: z.string().optional(),
          location: z.string().optional(),
          notes: z.string().optional(),
          rrule: z.string().max(MAX_RRULE_LENGTH).optional(),
          exdates: z.array(z.string()).optional(),
          rdates: z.array(z.string()).optional(),
          organizer: z.string().optional(),
          attendees: z.array(z.object({
            email: z.string().min(1),
            name: z.string().optional(),
            status: z.enum(['ACCEPTED', 'DECLINED', 'TENTATIVE', 'NEEDS-ACTION']).default('NEEDS-ACTION'),
          })).optional(),
        }),
        handler: async (p) => {
          chats.ofCall();
          assertGivesDates(p);
          const { attendees, timeZone, ...rest } = p;
          return requireStore().upsert({
            ...rest,
            timeZone: p.allDay ? undefined : readGivenTimeZone(timeZone),
            ...(attendees ? {
              attendees: attendees.map((a) => ({
                email: a.email,
                ...(a.name ? { name: a.name } : {}),
                status: a.status ?? 'NEEDS-ACTION',
              })),
            } : {}),
          });
        },
      });
      changes.registerRpc({
        method: 'calendar.change',
        riskClass: 'admin',
        description: 'Change an event that is kept here. What is left out stays as it is, and an empty location or notes removes it. The id and the times are those of the date that is shown; for a repeating event `scope` says whether this date changes (the default) or the whole series',
        inputSchema: z.object({
          id: z.string().min(1),
          scope: z.enum(['date', 'series']).optional(),
          title: z.string().trim().min(1).optional(),
          startIso: z.string().min(1).optional(),
          endIso: z.string().min(1).optional(),
          allDay: z.boolean().optional(),
          location: z.string().optional(),
          notes: z.string().optional(),
        }).refine((p) => (p.startIso === undefined) === (p.endIso === undefined), 'Give the start and the end together'),
        handler: async ({ id, scope, title, startIso, endIso, allDay = false, location, notes }) => {
          chats.ofCall();
          const times = startIso !== undefined && endIso !== undefined
            ? { start: { ms: parseStrictIso(startIso, 'startIso').ms, isDate: allDay }, end: { ms: parseStrictIso(endIso, 'endIso').ms, isDate: allDay } }
            : {};
          return { event: requireStore().changeShownEvent(id, scope, { title, location, notes, ...times }) };
        },
      });
      ctx.registerRpc({
        method: 'calendar.range',
        riskClass: 'admin',
        description: 'Query calendar events overlapping a time range (DST-aware RRULE expansion + read-time exposure tainting). `isPartial` says that a connected calendar or a feed has not given what it has in that time now. Asked again with `isWhole`, the answer comes when that is here, and `notRead` names those that could not give it; what one of them had until `since` is among the events',
        inputSchema: z.object({
          fromIso: z.string().min(1),
          toIso: z.string().min(1),
          calendarId: z.string().optional(),
          limit: z.number().int().positive().max(MAX_RANGE_EVENTS).optional(),
          sessionId: z.string().optional(),
          timeZone: z.string().optional(),
          isWhole: z.boolean().optional(),
        }),
        handler: async ({ limit = 500, sessionId, isWhole = false, ...stretch }) => {
          const cleanSessionId = chats.ofCall(sessionId);
          if (!isWhole) return eventsIn(stretch, limit, cleanSessionId);
          const notRead = await requireStore().readTime(CalendarStore.stretchOf(stretch.fromIso, stretch.toIso), limit);
          const { events } = await eventsIn(stretch, limit, cleanSessionId);
          return { events, ...(notRead.length > 0 ? { notRead } : {}) };
        },
      });
      changes.registerRpc({
        method: 'calendar.rsvp',
        riskClass: 'admin',
        description: 'Update an attendee RSVP status (`ACCEPTED`, `DECLINED`, `TENTATIVE`, `NEEDS-ACTION`) and propagate remotely when account-linked; for a repeating event `scope` says whether the answer is for one date or the whole series. Without it, the id of a date is answered for that date alone',
        inputSchema: z.object({
          eventId: z.string().min(1),
          attendeeEmail: z.string().min(1),
          status: z.enum(['ACCEPTED', 'DECLINED', 'TENTATIVE', 'NEEDS-ACTION']),
          scope: z.enum(['date', 'series']).optional(),
        }),
        handler: async (p) => {
          chats.ofCall();
          return requireStore().rsvpWithSync(p.eventId, p.attendeeEmail, p.status, p.scope);
        },
      });
      changes.registerRpc({
        method: 'calendar.importIcs',
        riskClass: 'admin',
        description: 'Import RFC 5545 iCalendar (.ics) events into the local store (always marks untrustedExternal=true for prompt-injection defense). Text that is no calendar is refused; `leftOut` is the number of events that could not be read, and `isCutOff` says that the file breaks off. `calendarId` is the name of the calendar these events are shown in here; events that an earlier file brought are brought up to date and go to that calendar',
        inputSchema: z.object({
          ics: z.string(),
          calendarId: z.string().optional(),
          timeZone: z.string().optional(),
          // A file that is too large for one call comes in parts, in their order. It is imported when the last one is there.
          part: z.object({
            id: z.string().min(1).max(64),
            index: z.number().int().min(0),
            count: z.number().int().positive(),
          }).optional(),
        }),
        handler: async (p) => {
          chats.ofCall();
          const file = p.part ? arrivingFiles.take(p.part, p.ics) : p.ics;
          if (file === undefined) return { imported: 0, waitingForMore: true };
          return requireStore().importIcs(file, p.calendarId, true, p.timeZone);
        },
      });
      ctx.registerRpc({
        method: 'calendar.exportIcs',
        riskClass: 'admin',
        description: 'Export calendar events in a date range as RFC 5545 iCalendar (.ics). Connected Google and Microsoft calendars are read whole for it. `notRead` names the calendars that could not be read now: the file has only those of their events that are stored',
        inputSchema: z.object({
          fromIso: z.string().min(1),
          toIso: z.string().min(1),
          calendarId: z.string().optional(),
          sessionId: z.string().optional(),
        }),
        handler: async (p, call) => {
          const cleanSessionId = chats.ofCall(p.sessionId);
          const { ics, notRead } = await requireStore().exportIcs(p.fromIso, p.toIso, p.calendarId, cleanSessionId, call?.signal);
          return { ics, ...(notRead.length > 0 ? { notRead } : {}) };
        },
      });
      changes.registerRpc({
        method: 'calendar.syncCalDav',
        riskClass: 'admin',
        description: 'Sync calendar events from a CalDAV server endpoint, or a registered CalDAV account with every calendar of it that is switched on',
        inputSchema: z.object({
          url: z.string().url().optional(),
          accountId: z.string().min(1).optional(),
          username: z.string().optional(),
          password: z.string().optional(),
          calendarId: z.string().optional(),
          fromIso: z.string().optional(),
          toIso: z.string().optional(),
        }),
        handler: async (p) => {
          chats.ofCall();
          const { accountId, ...named } = p;
          return Object.values(named).some((value) => value !== undefined) ? requireStore().syncCalDav(p) : requireStore().syncAccount('caldav', accountId);
        },
      });
      ctx.registerRpc({
        method: 'calendar.caldav.discover',
        riskClass: 'admin',
        description: 'Find the calendars of a user at a CalDAV server, from the address of the server, of the user there or of one calendar. `url` is the address of each',
        inputSchema: z.object({ url: z.string().url(), username: z.string(), password: z.string() }),
        handler: async (p) => {
          chats.ofCall();
          return {
            calendars: await requireStore().discoverCalDav({
              url: p.url,
              username: p.username,
              password: p.password,
            }),
          };
        },
      });
      changes.registerRpc({
        method: 'calendar.syncGoogle',
        riskClass: 'admin',
        description: 'Sync events from Google Calendar (a registered account, or the token set up without one): of the calendar with `calendarId`, which is switched on by it, or of every calendar that is switched on',
        inputSchema: z.object({ calendarId: z.string().optional(), accountId: z.string().optional() }).optional(),
        handler: async (p) => {
          chats.ofCall();
          return p?.calendarId === undefined
            ? requireStore().syncAccount('google-oauth', p?.accountId)
            : requireStore().syncGoogleCalendar(p.calendarId, p.accountId);
        },
      });
      changes.registerRpc({
        method: 'calendar.syncMicrosoftGraph',
        riskClass: 'admin',
        description: 'Sync the events of a registered msgraph-oauth account from Microsoft Graph: of the calendar with `calendarId`, which is switched on by it, or of every calendar that is switched on. With `limit` only that many, of one calendar',
        inputSchema: z.object({
          accountId: z.string().min(1),
          calendarId: z.string().optional(),
          limit: z.number().int().min(1).max(100).optional(),
        }),
        handler: async (p) => {
          chats.ofCall();
          return p.calendarId === undefined && p.limit === undefined
            ? requireStore().syncAccount('msgraph-oauth', p.accountId)
            : requireStore().syncMicrosoftGraphCalendar(p.accountId, p.calendarId, p.limit);
        },
      });
      changes.registerRpc({
        method: 'calendar.accounts.register',
        riskClass: 'admin',
        description: 'Register a Google OAuth, Microsoft Graph OAuth, or CalDAV calendar account. `caldavUrl` is the address of the server or of one calendar there; an address without a calendar and a wrong password are refused',
        inputSchema: z.object({
          id: z.string().optional(),
          label: z.string().min(1),
          provider: z.enum(['google-oauth', 'msgraph-oauth', 'caldav']),
          emailOrUser: z.string().min(1),
          caldavUrl: z.string().optional(),
          tokenEndpoint: z.string().optional(),
          tenantId: z.string().optional(),
          credentials: z.object({
            username: z.string().optional(),
            password: z.string().optional(),
            accessToken: z.string().optional(),
            refreshToken: z.string().optional(),
            clientId: z.string().optional(),
            clientSecret: z.string().optional(),
            expiresAt: z.number().optional(),
          }).optional(),
        }),
        handler: async (p) => {
          chats.ofCall();
          return requireStore().connectAccount({
            ...p,
            provider: p.provider as CalendarAccountProvider,
            ...(p.credentials ? { credentials: p.credentials as CalendarAccountCredentials } : {}),
          });
        },
      });
      ctx.registerRpc({
        method: 'calendar.accounts.list',
        riskClass: 'admin',
        description: 'List the connected accounts, and under `withoutAccount` those set up through secrets or environment values, each with its calendars. `problem` says why the last sync of one failed',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          chats.ofCall();
          return listAccounts();
        },
      });
      changes.registerRpc({
        method: 'calendar.accounts.setCalendar',
        riskClass: 'admin',
        description: 'Switch one calendar of an account on, which takes over its events, or off, which removes them here. `id`, `calendarId` and `address` are as `calendar.accounts.list` gives them',
        inputSchema: z.object({ id: z.string().min(1), calendarId: z.string().min(1), address: z.string().optional(), isOn: z.boolean() }),
        handler: async ({ id, calendarId, address = '', isOn }) => {
          chats.ofCall();
          await requireStore().turnCalendar({ source: id, calendarId, address }, isOn);
          return { isOn };
        },
      });
      changes.registerRpc({
        method: 'calendar.accounts.remove',
        riskClass: 'admin',
        description: 'Remove a calendar account and its encrypted credentials',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => {
          chats.ofCall();
          return { removed: await requireStore().removeAccount(p.id) };
        },
      });
      changes.registerRpc({
        method: 'calendar.subscriptions.add',
        riskClass: 'admin',
        description: 'Subscribe to an external ICS feed (URL secret stored encrypted; only masked URL stored in SQLite)',
        inputSchema: z.object({ label: z.string().min(1), url: z.string().min(1), calendarId: z.string().optional() }),
        handler: async (p) => {
          chats.ofCall();
          await requireStore().accounts.checkFeedAddress(p.url);
          return requireStore().accounts.addSubscription(p);
        },
      });
      ctx.registerRpc({
        method: 'calendar.subscriptions.list',
        riskClass: 'admin',
        description: 'List subscribed ICS feeds (masked URLs). `problem` says why the last sync of one failed',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          chats.ofCall();
          return listFeeds();
        },
      });
      changes.registerRpc({
        method: 'calendar.subscriptions.sync',
        riskClass: 'admin',
        description: 'Sync an ICS subscription using ETag / If-None-Match conditional GET',
        inputSchema: z.object({ subscriptionId: z.string().min(1) }),
        handler: async (p) => {
          chats.ofCall();
          return requireStore().syncSubscription(p.subscriptionId);
        },
      });
      changes.registerRpc({
        method: 'calendar.subscriptions.remove',
        riskClass: 'admin',
        description: 'Remove a calendar ICS subscription and its stored URL secret',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => {
          chats.ofCall();
          return { removed: await requireStore().removeSubscription(p.id) };
        },
      });
      changes.registerRpc({
        method: 'calendar.delete',
        riskClass: 'admin',
        description: 'Delete a calendar event locally and at the calendar it comes from; for a repeating event `scope` says whether one date goes or the whole series',
        inputSchema: z.object({ id: z.string().min(1), scope: z.enum(['date', 'series']).optional() }),
        handler: async (p) => {
          chats.ofCall();
          return { deleted: await requireStore().deleteWithSync(p.id, p.scope) };
        },
      });
      ctx.registerTool?.({
        name: 'calendar_range',
        description: 'List calendar events in a date/time ISO range (including DST-aware recurring events; external invites taint the reading session).',
        riskClass: 'read',
        inputSchema: z.object({ fromIso: z.string().min(1), toIso: z.string().min(1) }),
        activityLabel: (input) => `Checking calendar ${(input as { fromIso?: string }).fromIso ?? ''}`,
        execute: async (input, toolCtx) => {
          const active = requireStore();
          const from = chats.ofTool(toolCtx?.sessionId);
          if (from.refusal !== undefined) return { output: from.refusal, isError: true };
          const p = input as { fromIso: string; toIso: string };
          const notRead = await active.readTime(CalendarStore.stretchOf(p.fromIso, p.toIso), MAX_AGENT_EVENTS);
          const evs = active.range(p.fromIso, p.toIso, undefined, MAX_AGENT_EVENTS, from.sessionId);
          const cutOff = evs.length === MAX_AGENT_EVENTS ? `\nOnly the first ${MAX_AGENT_EVENTS} events are listed. The next ones: fromIso ${evs.at(-1)!.startIso}.` : '';
          const gaps = notRead.map(({ calendar, problem, since }) => (since === undefined
            ? `\nEvents of "${calendar}" can be missing, for it could not be read: ${problem}`
            : `\nWhat has changed in "${calendar}" since ${new Date(since).toISOString()} is missing, for it could not be read again: ${problem}`)).join('');
          return {
            output: `${evs.length === 0 ? '(no events)' : `${active.listForAgent(evs)}${cutOff}`}${gaps}`,
            detail: `${evs.length} events`,
          };
        },
      });
      ctx.registerTool?.({
        name: 'calendar_upsert',
        description: [
          'Create a calendar event, or change or move an existing one (supports IANA timeZone and RFC 5545 rrule).',
          'To change or move an event, pass its id from calendar_range: without an id a second event is added.',
          'The id of one date changes only that date; the id of a series changes the whole series, and startIso and endIso are then those of its first date.',
          'What you leave out of a change stays as it is; an empty location, notes or rrule removes it.',
          'For an all-day event give startIso and endIso as dates (YYYY-MM-DD), endIso being the last day.',
        ].join(' '),
        riskClass: 'write',
        inputSchema: z.object({
          id: z.string().optional().describe('The event, date or series to change. Leave out for a new event.'),
          title: z.string().min(1),
          startIso: z.string().min(1).optional().describe('Required for a new event.'),
          endIso: z.string().min(1).optional().describe('Required for a new event.'),
          timeZone: z.string().optional(),
          location: z.string().optional(),
          notes: z.string().optional(),
          rrule: z.string().max(MAX_RRULE_LENGTH).optional(),
        }),
        activityLabel: (input) => {
          const { id, title } = input as { id?: string; title?: string };
          return `${id?.trim() ? 'Changing' : 'Scheduling'} ${title ?? 'event'}`;
        },
        execute: async (input, toolCtx) => {
          const active = requireStore();
          const { refusal } = chats.ofTool(toolCtx?.sessionId);
          if (refusal !== undefined) return { output: refusal, isError: true };
          const p = input as { id?: string; title: string; startIso?: string; endIso?: string; timeZone?: string; location?: string; notes?: string; rrule?: string };
          const zone = active.localTimeZone();
          const start = p.startIso === undefined ? undefined : readAgentTime(p.startIso, 'startIso');
          const end = p.endIso === undefined ? undefined : readAgentTime(p.endIso, 'endIso');
          if (start && end && start.isDate !== end.isDate) throw new Error(MIXED_TIMES);
          const changedId = p.id?.trim();
          if (changedId) {
            const { before, after } = changeForAgent(active, changedId, { ...p, start, end });
            const was = describeWhen(before, zone);
            const now = describeWhen(after, zone);
            const when = was === now ? now : `was ${was}; now ${now}`;
            return { output: `Changed ${after.id}: ${after.title} (${when})`, detail: after.id };
          }
          if (!start || !end) throw new Error('A new event needs startIso and endIso. To change an existing one, pass its id.');
          // A repeating event stays at its time on the clock, also when the clocks change.
          const timeZone = start.isDate ? undefined : readGivenTimeZone(p.timeZone) ?? (p.rrule ? zone : undefined);
          const event = {
            title: p.title,
            startIso: new Date(start.ms).toISOString(),
            endIso: new Date(end.ms).toISOString(),
            ...(start.isDate ? { allDay: true } : {}),
            ...(timeZone !== undefined ? { timeZone } : {}),
            ...(p.location !== undefined ? { location: p.location } : {}),
            ...(p.notes !== undefined ? { notes: p.notes } : {}),
            ...(p.rrule !== undefined ? { rrule: p.rrule } : {}),
          };
          assertGivesDates(event);
          const ev = active.upsert(event);
          return { output: `Scheduled ${ev.id}: ${ev.title} (${describeWhen(ev, zone)})`, detail: ev.id };
        },
      });
    },
    dispose() {
      disposed = true;
      generation += 1;
      arrivingFiles.clear();
      stopListening?.();
      stopListening = undefined;
      for (const list of shared) list.stop();
      shared = [];
      store?.dispose();
      store = null;
    },
  });
}
