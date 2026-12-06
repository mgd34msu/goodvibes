/**
 * google-calendar-api.ts, the Google Calendar API v3 client over an access token
 * and the injected HttpFetch. Lists calendars (calendarList.list), lists events
 * (events.list with timeMin/timeMax paging and singleEvents=true so instances are
 * already expanded), and creates events (events.insert). Every event is normalized
 * into the merged model; every failure is a named degraded state via CalendarApiError.
 */

import { authedRequest, authedWrite, CalendarApiError } from './calendar-api-shared.js';
import { encodeSafePathSegment } from '../utils/path-segment.js';
import { normalizeGoogleEvent } from './merged-calendar-model.js';
import { resolveNewEventTimes, type ZonedWallTime } from './new-event-times.js';
import type { CalendarCreateResult, CalendarRequestOptions, HttpFetch, MergedCalendarEvent, NewCalendarEvent, ProviderCalendar } from './oauth-types.js';

const BASE = 'https://www.googleapis.com/calendar/v3';
/** A calendar with more pages than this is not being paged, it is looping. */
const MAX_PAGES = 100;

function nextGooglePageToken(
  rawNextPageToken: unknown,
  pagesFetched: number,
  seenPageTokens: Set<string>,
): string | undefined {
  if (typeof rawNextPageToken !== 'string' || rawNextPageToken.length === 0) return undefined;
  if (seenPageTokens.has(rawNextPageToken)) {
    throw new CalendarApiError({
      kind: 'provider-error',
      status: 200,
      detail: 'Google Calendar returned a duplicate nextPageToken; stopped to avoid a paging loop.',
    });
  }
  if (pagesFetched >= MAX_PAGES) {
    throw new CalendarApiError({
      kind: 'provider-error',
      status: 200,
      detail: `Google Calendar kept returning nextPageToken after ${String(MAX_PAGES)} pages; stopped.`,
    });
  }
  seenPageTokens.add(rawNextPageToken);
  return rawNextPageToken;
}

/** List the user's calendars. Write access is inferred from accessRole. */
export async function listGoogleCalendars(fetchImpl: HttpFetch, token: string, options: CalendarRequestOptions = {}): Promise<ProviderCalendar[]> {
  const out: ProviderCalendar[] = [];
  const seenPageTokens = new Set<string>();
  let pageToken: string | undefined;
  let pages = 0;
  do {
    pages += 1;
    const url = new URL(`${BASE}/users/me/calendarList`);
    url.searchParams.set('maxResults', '250');
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    const body = (await authedRequest(fetchImpl, 'google', { url: url.toString(), method: 'GET', token, operation: 'list-calendars' }, options)) as {
      items?: unknown[];
      nextPageToken?: unknown;
    };
    for (const raw of body.items ?? []) {
      const item = (raw ?? {}) as { id?: unknown; summary?: unknown; primary?: unknown; accessRole?: unknown };
      if (typeof item.id !== 'string') continue;
      const accessRole = typeof item.accessRole === 'string' ? item.accessRole : 'reader';
      out.push({
        id: item.id,
        name: typeof item.summary === 'string' ? item.summary : item.id,
        provider: 'google',
        ...(item.primary === true ? { primary: true } : {}),
        canWrite: accessRole === 'owner' || accessRole === 'writer',
      });
    }
    pageToken = nextGooglePageToken(body.nextPageToken, pages, seenPageTokens);
  } while (pageToken);
  return out;
}

export interface GoogleEventsQuery {
  readonly calendarId: string;
  readonly calendarLabel: string;
  /** RFC3339 lower bound (inclusive), e.g. '2026-07-01T00:00:00Z'. */
  readonly timeMin: string;
  /** RFC3339 upper bound (exclusive). */
  readonly timeMax: string;
  /** Page size cap per request; the client pages until exhausted. */
  readonly pageSize?: number;
}

/** List events in a window, paging through every page. Instances are pre-expanded. */
export async function listGoogleEvents(
  fetchImpl: HttpFetch,
  token: string,
  query: GoogleEventsQuery,
  options: CalendarRequestOptions = {},
): Promise<MergedCalendarEvent[]> {
  const out: MergedCalendarEvent[] = [];
  const seenPageTokens = new Set<string>();
  let pageToken: string | undefined;
  let pages = 0;
  do {
    pages += 1;
    const url = new URL(`${BASE}/calendars/${encodeSafePathSegment(query.calendarId, 'Google calendar id')}/events`);
    url.searchParams.set('timeMin', query.timeMin);
    url.searchParams.set('timeMax', query.timeMax);
    url.searchParams.set('singleEvents', 'true');
    url.searchParams.set('orderBy', 'startTime');
    url.searchParams.set('maxResults', String(query.pageSize ?? 250));
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    const body = (await authedRequest(fetchImpl, 'google', { url: url.toString(), method: 'GET', token, operation: 'list-events' }, options)) as {
      items?: unknown[];
      nextPageToken?: unknown;
    };
    for (const raw of body.items ?? []) {
      const status = (raw as { status?: unknown }).status;
      if (status === 'cancelled') continue;
      const event = normalizeGoogleEvent(raw, query.calendarId, query.calendarLabel);
      if (event) out.push(event);
    }
    pageToken = nextGooglePageToken(body.nextPageToken, pages, seenPageTokens);
  } while (pageToken);
  return out;
}

/**
 * Insert a new event. Times go through `resolveNewEventTimes`, so a floating
 * time lands in `ownerZone` and an all-day event without an end lasts one day.
 */
export async function createGoogleEvent(
  fetchImpl: HttpFetch,
  token: string,
  calendarId: string,
  calendarLabel: string,
  event: NewCalendarEvent,
  ownerZone: string,
  options: CalendarRequestOptions = {},
): Promise<CalendarCreateResult> {
  const times = resolveNewEventTimes(event, ownerZone);
  const payload: Record<string, unknown> = {
    summary: event.summary,
    start: times.allDay ? { date: times.startDate } : googleWallTime(times.start),
    end: times.allDay ? { date: times.endDate } : googleWallTime(times.end),
    ...(event.location ? { location: event.location } : {}),
    ...(event.description ? { description: event.description } : {}),
  };
  const url = `${BASE}/calendars/${encodeSafePathSegment(calendarId, 'Google calendar id')}/events`;
  const created = await authedWrite(fetchImpl, 'google', { url, method: 'POST', token, operation: 'create-event', body: payload }, options);
  const normalized = created.body === undefined ? null : normalizeGoogleEvent(created.body, calendarId, calendarLabel);
  if (normalized) return { kind: 'created', event: normalized };
  const id = (created.body as { id?: unknown } | undefined)?.id;
  const providerEventId = typeof id === 'string' && id.length > 0 ? id : created.location;
  return {
    kind: 'created-but-unreadable',
    ...(providerEventId ? { providerEventId } : {}),
    detail: 'Google accepted the event but its answer could not be read. The event exists; check the calendar instead of creating it again.',
  };
}

function googleWallTime(time: ZonedWallTime): Record<string, string> {
  return { dateTime: time.dateTime, timeZone: time.timeZone };
}
