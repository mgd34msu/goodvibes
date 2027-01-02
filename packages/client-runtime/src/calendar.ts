/** The calendar as the apps show it: when events are, loading them, and what a person writes about one. */
import { DATE_LANGUAGE } from '@goodvibes/contracts/date-language';
import { NO_TOKENS, signInWith, tokensProblem, type AccountTokens } from './mail-oauth-fields.ts';
import type { Caller } from './chunked-file-transfer.ts';
import { whyNotDone } from './connection-errors.ts';

/** The dates of an event as the calendar gives them. An all-day event runs from 00:00:00Z of its first date to 23:59:59Z of its last. */
export interface EventDates {
  readonly startIso: string;
  readonly endIso: string;
  readonly allDay?: boolean | undefined;
}

export interface CalendarEvent extends EventDates {
  readonly id: string;
  readonly title: string;
  readonly cancelled?: boolean | undefined;
  readonly rrule?: string | undefined;
  readonly rdates?: readonly string[] | undefined;
  /** No dates could be worked out from the rule, so the event is listed on its first date only. */
  readonly unreadRule?: boolean | undefined;
  readonly recurrenceId?: string | undefined;
  readonly seriesUid?: string | undefined;
  readonly location?: string | undefined;
  readonly notes?: string | undefined;
  readonly accountId?: string | undefined;
  /** The other calendar the event is kept in: only there can it be changed. */
  readonly keptIn?: string | undefined;
  readonly calendarId?: string | undefined;
  /** The address of the one who invites. */
  readonly organizer?: string | undefined;
  readonly attendees?: ReadonlyArray<{
    readonly email: string;
    readonly name?: string | undefined;
    readonly status: 'ACCEPTED' | 'DECLINED' | 'TENTATIVE' | 'NEEDS-ACTION';
  }> | undefined;
}

/** What a person writes about an event. The times are on this device's clock, as "2027-03-08T09:00"; an all-day event has only their dates. */
export interface EventDraft {
  readonly title: string;
  readonly allDay: boolean;
  readonly start: string;
  readonly end: string;
  readonly location: string;
  readonly notes: string;
}

const EVENTS_PER_CALL = 2_000;
const MOST_EVENTS_PER_CALL = 5_000;
/** One call can carry 2 MB, and a character can take three bytes. */
const CHARS_PER_CALL = 500_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** The time zone this device is in. */
export function deviceTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** A moment as the date and time on this device's clock, without a zone, which is what a `datetime-local` field wants. */
export function localDateTimeInput(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number, digits = 2): string => String(n).padStart(digits, '0');
  return `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** From when to when an event is, for the reader: on this device's clock, or the dates of an all-day event, which no clock moves. */
export function eventWhen({ startIso, endIso, allDay }: EventDates): string {
  const range = (format: Intl.DateTimeFormatOptions): string =>
    new Intl.DateTimeFormat(DATE_LANGUAGE, { dateStyle: 'medium', ...format }).formatRange(Date.parse(startIso), Math.max(Date.parse(startIso), Date.parse(endIso)));
  return allDay ? `${range({ timeZone: 'UTC' })}, all day` : range({ timeStyle: 'short' });
}

/** The days of a month (0 to 11) an event is marked on: the day it starts, and every day it lasts when it is all day. */
export function eventDaysInMonth(ev: EventDates, year: number, month: number): number[] {
  if (!ev.allDay) {
    const start = new Date(ev.startIso);
    return start.getFullYear() === year && start.getMonth() === month ? [start.getDate()] : [];
  }
  const lastMs = Math.min(Date.parse(ev.endIso), Date.UTC(year, month + 1, 0));
  const days: number[] = [];
  for (let ms = Math.max(Date.parse(ev.startIso), Date.UTC(year, month, 1)); ms <= lastMs; ms += DAY_MS) {
    days.push(new Date(ms).getUTCDate());
  }
  return days;
}

/** Whether an event is one date of several. */
export function eventRepeats({ rrule, rdates, recurrenceId, seriesUid }: CalendarEvent): boolean {
  return Boolean(rrule || rdates?.length || recurrenceId || seriesUid);
}

/** Where an event belongs, for the reader: another calendar, or the one that was named when it was imported. Undefined for all others. */
export function calendarLine({ keptIn, calendarId = '' }: CalendarEvent): string | undefined {
  if (keptIn) return `Kept in ${keptIn}, where it can be changed.`;
  return ['', 'primary', 'imported'].includes(calendarId) ? undefined : `Calendar: ${calendarId}`;
}

/** What an event says of its repetition when only its first date is known. */
export function repeatProblem({ unreadRule, rrule = '' }: CalendarEvent): string | undefined {
  return unreadRule ? `It repeats, but its other dates can't be worked out from its rule: ${rrule}` : undefined;
}

/** What an invitation is answered with, and what each answer is called. */
export const EVENT_ANSWERS = [['ACCEPTED', 'Accept'], ['TENTATIVE', 'Maybe'], ['DECLINED', 'Decline']] as const;
export type EventAnswer = (typeof EVENT_ANSWERS)[number][0];

const ANSWER_TEXTS: Readonly<Record<EventAnswer | 'NEEDS-ACTION', string>> = {
  ACCEPTED: 'accepted', TENTATIVE: 'maybe', DECLINED: 'declined', 'NEEDS-ACTION': 'no answer yet',
};

/** Who is invited to an event and what each has answered, one line for each. */
export function invitedLines({ attendees = [] }: CalendarEvent): string[] {
  return attendees.map(({ name, email, status }) => `${name && name !== email ? `${name} (${email})` : email}: ${ANSWER_TEXTS[status]}`);
}

/** Said where no address of the person's own that GoodVibes knows is invited. */
export const OWN_ADDRESS = {
  wanted: 'Enter the address you were invited with. Saved under About You, it is used for every invitation sent to it.',
  first: 'Enter the address you were invited with first, so that the answer is yours.',
} as const;

const isSameAddress = (one: string, other: string): boolean => one.trim().toLowerCase() === other.trim().toLowerCase();

/** The address an invitation is answered with: the one of the person's own that is invited. Undefined when none is, as with an account that goes by a user name. */
export function answeringAddress(ev: CalendarEvent, accounts: ReadonlyArray<Pick<CalendarAccount, 'id' | 'emailOrUser'>>, ownerEmail = ''): string | undefined {
  return [
    ...accounts.filter(({ id }) => id === ev.accountId),
    ...accounts.filter(({ id }) => id !== ev.accountId),
    { emailOrUser: ownerEmail },
  ].map(({ emailOrUser }) => emailOrUser.trim()).find((own) => ev.attendees?.some(({ email }) => isSameAddress(email, own)));
}

/** What is said at the field for the person's address. `addresses` are those the shown invitations are answered with when it is left empty. */
export function answeringHelp(addresses: ReadonlyArray<string | undefined>): string {
  const own = new Set(addresses);
  const isMissing = own.delete(undefined);
  if (own.size === 0) return OWN_ADDRESS.wanted;
  if (own.size === 1 && !isMissing) return `Left empty: ${[...own][0]}`;
  return `Left empty: the address of yours that is invited.${isMissing ? ' Where none is, enter the one you were invited with.' : ''}`;
}

/** The addresses of which one can be the person's own: all that are invited but the organizer's. */
export const invitedAddresses = ({ attendees = [], organizer = '' }: CalendarEvent): string[] =>
  attendees.map(({ email }) => email).filter((email) => !isSameAddress(email, organizer));

/** What an address has answered to an invitation. */
export function answerOf({ attendees }: CalendarEvent, address: string | undefined): EventAnswer | 'NEEDS-ACTION' | undefined {
  return attendees?.find(({ email }) => email.toLowerCase() === address?.toLowerCase())?.status;
}

/** Whether the person can answer for one date or for all: of a series whose rule can't be read there is only the one. */
export const hasDatesToAnswer = (ev: CalendarEvent): boolean => eventRepeats(ev) && !ev.unreadRule;

/** What an answer can be for, where `hasDatesToAnswer`. */
export const ANSWERED_DATES = [['date', 'Only this date'], ['series', 'The whole series']] as const;
type AnsweredDates = (typeof ANSWERED_DATES)[number][0];

/** Answers an invitation, and says whether the organizer hears of it. Of a repeating event `scope` is what the answer is for. */
export async function answerInvitation(
  client: Caller, ev: CalendarEvent, address: string, [status, label]: (typeof EVENT_ANSWERS)[number], scope: AnsweredDates,
): Promise<string> {
  const isOfMany = hasDatesToAnswer(ev);
  const { isSent } = await client.call<{ isSent: boolean }>('calendar.rsvp', {
    eventId: ev.id, attendeeEmail: address, status, ...(isOfMany ? { scope } : {}),
  });
  const what = !isOfMany ? `"${ev.title}"` : scope === 'series' ? `all dates of "${ev.title}"` : `"${ev.title}" on ${eventWhen(ev)}`;
  return isSent
    ? `Answered "${label}" to ${what}`
    : `Your answer "${label}" to ${what} is kept here only. GoodVibes can't send it to the organizer of this event, so tell them yourself.`;
}

/** Deletes an event; of one that repeats this date or the whole series. False when it was gone already. */
export async function deleteEvent(client: Caller, { id }: CalendarEvent, scope?: 'date' | 'series'): Promise<boolean> {
  const { deleted } = await client.call<{ deleted?: boolean }>('calendar.delete', { id, ...(scope ? { scope } : {}) });
  return deleted !== false;
}

export const CALENDAR_PROVIDERS = { 'google-oauth': 'Google Calendar', 'msgraph-oauth': 'Outlook / Microsoft 365', caldav: 'CalDAV' } as const;

/** How it stands with the events of another calendar. */
export interface CalendarSyncState {
  /** When it was last seen to be in step. */
  readonly lastSyncedAt?: number | undefined;
  /** Why its events don't come at the moment. */
  readonly problem?: string | undefined;
  /** Those of an account. */
  readonly calendars?: readonly AccountCalendar[] | undefined;
}

/** One calendar of an account. */
export interface AccountCalendar extends CalendarSyncState {
  readonly id: string;
  /** Together with `id` it says which one it is. */
  readonly address: string;
  readonly name: string;
  /** Whether its events are taken over. */
  readonly isOn: boolean;
}

interface WithCalendars extends CalendarSyncState {
  readonly id: string;
  /** Empty until it was read which ones there are. */
  readonly calendars: readonly AccountCalendar[];
}

/** An account elsewhere that is connected, whose events are taken over. */
export interface CalendarAccount extends WithCalendars {
  readonly label: string;
  readonly provider: keyof typeof CALENDAR_PROVIDERS;
  readonly emailOrUser: string;
  readonly caldavUrl?: string | undefined;
}

/** A calendar published under an address that is followed. */
export interface CalendarFeed extends CalendarSyncState {
  readonly id: string;
  readonly label: string;
  readonly maskedUrl: string;
}

/** A calendar the service is signed in to by its settings, without a connected account. */
export interface CalendarWithoutAccount extends WithCalendars {
  readonly provider: 'google-oauth' | 'caldav';
}

export interface Calendars {
  readonly accounts: readonly CalendarAccount[];
  readonly withoutAccount: readonly CalendarWithoutAccount[];
  readonly feeds: readonly CalendarFeed[];
}

type AccountsAnswer = Partial<Pick<Calendars, 'accounts' | 'withoutAccount'>>;

interface FeedsAnswer {
  readonly subscriptions?: readonly CalendarFeed[] | undefined;
}

const calendarsIn = ({ accounts = [], withoutAccount = [], subscriptions = [] }: AccountsAnswer & FeedsAnswer): Calendars =>
  ({ accounts, withoutAccount, feeds: subscriptions });

export async function loadCalendars(client: Caller): Promise<Calendars> {
  const [accounts, feeds] = await Promise.all([
    client.call<AccountsAnswer>('calendar.accounts.list', {}),
    client.call<FeedsAnswer>('calendar.subscriptions.list', {}),
  ]);
  return calendarsIn({ ...accounts, ...feeds });
}

/** What a page of the calendar shows after a change. */
export interface CalendarAfter {
  readonly calendars: Calendars;
  /** Missing when there are more of them than one answer gives. */
  readonly events?: Pick<CalendarStretch, 'events' | 'isPartial'> | undefined;
}

/**
 * A client for changes of the calendar. Each answer also brings what a page shows after it that has the events of this
 * stretch of time, so the page has nothing to read again.
 */
export function changingCalendar(client: Caller, fromIso: string, toIso: string, take: (after: CalendarAfter) => void): Caller {
  return {
    call: async <T>(...[method, params, ...options]: Parameters<Caller['call']>): Promise<T> => {
      const answer = await client.call<T & { readonly shown?: AccountsAnswer & FeedsAnswer & Partial<Pick<CalendarStretch, 'events' | 'isPartial'>> }>(
        method, { ...(params as object), shown: { fromIso, toIso, timeZone: deviceTimeZone() } }, ...options,
      );
      const { events, isPartial = false } = answer.shown ?? {};
      if (answer.shown) take({ calendars: calendarsIn(answer.shown), ...(events ? { events: { events, isPartial } } : {}) });
      return answer;
    },
  };
}

const dateAndTime = (ms: number): string => new Date(ms).toLocaleString(DATE_LANGUAGE, { dateStyle: 'medium', timeStyle: 'short' });

/** How it stands with the events of another calendar, or of all calendars of an account, in words. */
export function calendarSyncText({ lastSyncedAt, problem, calendars = [] }: CalendarSyncState): string {
  if (problem === undefined && calendars.length > 0 && !calendars.some(({ isOn }) => isOn)) return 'None of its calendars is switched on';
  if (lastSyncedAt === undefined) return problem ?? 'Not all of its events are here yet';
  if (problem === undefined) return 'Kept up to date';
  return `${problem} · Last up to date ${dateAndTime(lastSyncedAt)}`;
}

/** What there is to say of one calendar beside what the line of its account says. */
export function oneCalendarText(calendar: AccountCalendar, account: CalendarSyncState): string | undefined {
  if (!calendar.isOn || (calendar.problem === undefined ? calendar.lastSyncedAt !== undefined : calendar.problem === account.problem)) return undefined;
  return calendarSyncText(calendar);
}

/** Switches a calendar of an account on, which takes over its events, or off, which removes them here. */
export async function turnCalendar(client: Caller, account: WithCalendars, { id, address }: AccountCalendar, isOn: boolean): Promise<void> {
  await client.call('calendar.accounts.setCalendar', { id: account.id, calendarId: id, address, isOn });
}

/** What a person fills in to connect another calendar. */
export interface CalendarAccountDraft {
  /** Of a connected calendar whose server or password is changed. A password left empty stays as it is. */
  readonly id?: string | undefined;
  readonly label: string;
  readonly provider: CalendarAccount['provider'];
  readonly user: string;
  readonly url: string;
  readonly password: string;
  readonly tokens: AccountTokens;
}

export const EMPTY_CALENDAR_ACCOUNT: CalendarAccountDraft = { label: '', provider: 'google-oauth', user: '', url: '', password: '', tokens: NO_TOKENS };

/** What removing a connected account does. */
export const REMOVING_CALENDAR = 'Its events go from your calendar here, and its sign-in is deleted. Nothing changes in the account itself.';

/** Changing a calendar that is connected, or signing in to it again: only the secrets are missing. */
export const calendarAccountAgain = ({ id, label, provider, emailOrUser, caldavUrl = '' }: CalendarAccount): CalendarAccountDraft => ({
  ...EMPTY_CALENDAR_ACCOUNT, ...(provider === 'caldav' ? { id } : {}), label, provider, user: emailOrUser, url: caldavUrl,
});

/** What keeps a calendar from being connected, or changed. `connected` are those there are. */
export function calendarAccountProblem(
  { id, label, provider, user, url, tokens }: CalendarAccountDraft, connected: ReadonlyArray<Pick<CalendarAccount, 'id'>>,
): string | undefined {
  if (id !== undefined && !connected.some((account) => account.id === id)) return 'This calendar is not connected any more';
  if (!label.trim()) return 'Enter a name for it';
  if (!user.trim()) return 'Enter your email address or user name there';
  if (provider !== 'caldav') return tokensProblem(tokens);
  return url.trim() ? undefined : 'Enter the address of the CalDAV server';
}

export async function connectCalendar(client: Caller, { id, label, provider, user, url, password, tokens }: CalendarAccountDraft): Promise<void> {
  await client.call('calendar.accounts.register', {
    ...(id === undefined ? {} : { id }),
    label: label.trim(),
    provider,
    emailOrUser: user.trim(),
    ...(provider === 'caldav'
      ? {
          caldavUrl: url.trim(),
          // Of a connected one the user name stays, which can be another one than the address.
          ...(password.trim() ? { credentials: { ...(id === undefined ? { username: user.trim() } : {}), password: password.trim() } } : {}),
        }
      : signInWith(provider, tokens)),
  });
}

const SYNC_METHODS = { 'google-oauth': 'calendar.syncGoogle', 'msgraph-oauth': 'calendar.syncMicrosoftGraph', caldav: 'calendar.syncCalDav' } as const;

/** Gets the events of an account now, of all its calendars that are switched on. The number of them. */
export async function syncCalendar(client: Caller, calendar: CalendarAccount | CalendarWithoutAccount): Promise<number> {
  const { synced = 0 } = await client.call<{ synced?: number }>(SYNC_METHODS[calendar.provider], 'label' in calendar ? { accountId: calendar.id } : {});
  return synced;
}

/** Gets the events of a feed. The number of them, or undefined when nothing in it has changed. */
export async function syncFeed(client: Caller, { id }: CalendarFeed): Promise<number | undefined> {
  const { imported = 0, notModified } = await client.call<{ imported?: number; notModified?: boolean }>('calendar.subscriptions.sync', { subscriptionId: id });
  return notModified ? undefined : imported;
}

/** What a sync brought, for the reader. */
export const syncedText = (label: string, events: number | undefined): string =>
  (events === undefined ? `Nothing new in ${label}` : `${events} event${events === 1 ? '' : 's'} from ${label}`);

/** A connected calendar or a feed that could not give what it has in a stretch of time, and why. */
export interface CalendarNotRead {
  readonly calendar: string;
  readonly problem: string;
  /** What it had in that time until then is shown. */
  readonly since?: number | undefined;
}

export interface CalendarStretch {
  readonly events: readonly CalendarEvent[];
  /** Connected calendars have not given all of it yet. */
  readonly isPartial: boolean;
  readonly notRead: readonly CalendarNotRead[];
}

/** What a stretch of time lacks, for the reader. */
export const notReadText = ({ calendar, problem, since }: CalendarNotRead): string => whyNotDone(
  since === undefined ? `The events of ${calendar} in this time could not be loaded` : `What has changed in ${calendar} since ${dateAndTime(since)} could not be loaded`,
  problem,
);

/**
 * The events in a stretch of time, in the order of their starts: those that are here, which comes at once. Where that is
 * only a part of them, `isWhole` waits for what the connected calendars have besides.
 */
export async function loadCalendarEvents(client: Caller, fromIso: string, toIso: string, isWhole = false): Promise<CalendarStretch> {
  const events = new Map<string, CalendarEvent>();
  const notRead = new Map<string, CalendarNotRead>();
  let isPartial = false;
  let from = fromIso;
  let limit = EVENTS_PER_CALL;
  // The calendar gives so many of them at a time.
  for (;;) {
    const res = await client.call<{ events?: CalendarEvent[]; isPartial?: boolean; notRead?: CalendarNotRead[] }>(
      'calendar.range', { fromIso: from, toIso, timeZone: deviceTimeZone(), limit, ...(isWhole ? { isWhole } : {}) },
    );
    isPartial ||= res.isPartial === true;
    for (const missing of res.notRead ?? []) notRead.set(missing.calendar, missing);
    const got = res.events ?? [];
    const known = events.size;
    for (const ev of got) events.set(ev.id, ev);
    const last = got.at(-1);
    if (!last || got.length < limit) break;
    if (events.size === known) {
      // More events at one time than a call gives. The calendar gives no more than this at once.
      if (limit === MOST_EVENTS_PER_CALL) break;
      limit = MOST_EVENTS_PER_CALL;
      continue;
    }
    // Go on where the last one starts. An all-day event has a date there, which begins up to a day earlier on this clock.
    from = new Date(Date.parse(last.startIso) - (last.allDay ? DAY_MS : 0)).toISOString();
  }
  return { events: [...events.values()], isPartial, notRead: [...notRead.values()] };
}

/**
 * Imports the text of a calendar file, in several calls when it is too large for one. What came of it, for the reader, and
 * whether something of it is missing.
 */
export async function importIcs(client: Caller, ics: string, calendarId: string | undefined): Promise<{ readonly said: string; readonly isPartly: boolean }> {
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const count = Math.max(1, Math.ceil(ics.length / CHARS_PER_CALL));
  let got: { readonly imported?: number; readonly leftOut?: number; readonly isCutOff?: boolean } = {};
  for (let index = 0; index < count; index += 1) {
    got = await client.call('calendar.importIcs', {
      ics: ics.slice(index * CHARS_PER_CALL, (index + 1) * CHARS_PER_CALL),
      ...(calendarId ? { calendarId } : {}),
      // The file may give times without a zone: they are on the clock of the person reading this page.
      timeZone: deviceTimeZone(),
      ...(count > 1 ? { part: { id, index, count } } : {}),
    });
  }
  const { imported = 0, leftOut = 0, isCutOff = false } = got;
  const isPartly = leftOut > 0 || isCutOff;
  return {
    said: [
      `${syncedText('the file', imported)}${isPartly ? '.' : ''}`,
      ...(leftOut > 0 ? [`${leftOut} more in it could not be read and ${leftOut === 1 ? 'is' : 'are'} missing here.`] : []),
      ...(isCutOff ? ['The file is cut off, so events can be missing.'] : []),
    ].join(' '),
    isPartly,
  };
}

/** What stands in the form for an event: what is known of one that is changed, or an hour from the next full one on. */
export function eventDraft(ev?: CalendarEvent): EventDraft {
  if (!ev) {
    const startMs = (Math.floor(Date.now() / HOUR_MS) + 1) * HOUR_MS;
    return { title: '', allDay: false, start: localDateTimeInput(startMs), end: localDateTimeInput(startMs + HOUR_MS), location: '', notes: '' };
  }
  return {
    title: ev.title,
    allDay: ev.allDay ?? false,
    // The times an all-day event gets when it is made one with a time
    start: ev.allDay ? `${ev.startIso.slice(0, 10)}T09:00` : localDateTimeInput(Date.parse(ev.startIso)),
    end: ev.allDay ? `${ev.endIso.slice(0, 10)}T10:00` : localDateTimeInput(Date.parse(ev.endIso)),
    location: ev.location ?? '',
    notes: ev.notes ?? '',
  };
}

/** Another start, with which the end moves along. */
export function withStart(draft: EventDraft, start: string): EventDraft {
  const lengthMs = Date.parse(draft.end) - Date.parse(draft.start);
  const startMs = Date.parse(start);
  if (!Number.isFinite(startMs)) return { ...draft, start };
  return { ...draft, start, end: localDateTimeInput(startMs + (lengthMs >= 0 ? lengthMs : HOUR_MS)) };
}

/** The dates of a draft as the calendar wants them, or what is missing. */
export function draftDates({ allDay, start, end }: EventDraft): Required<EventDates> | { readonly problem: string } {
  const [startMs, endMs] = [Date.parse(start), Date.parse(end)];
  if (!Number.isFinite(startMs)) return { problem: 'Enter when the event starts' };
  if (!Number.isFinite(endMs)) return { problem: 'Enter when the event ends' };
  const [firstDate, lastDate] = [start.slice(0, 10), end.slice(0, 10)];
  if (allDay ? lastDate < firstDate : endMs < startMs) return { problem: 'The event ends before it starts' };
  return allDay
    ? { startIso: `${firstDate}T00:00:00.000Z`, endIso: `${lastDate}T23:59:59.000Z`, allDay }
    : { startIso: new Date(startMs).toISOString(), endIso: new Date(endMs).toISOString(), allDay };
}

/** What keeps a draft from being saved. */
export function draftProblem(draft: EventDraft): string | undefined {
  if (!draft.title.trim()) return 'Enter a title';
  const dates = draftDates(draft);
  return 'problem' in dates ? dates.problem : undefined;
}

export async function addEvent(client: Caller, draft: EventDraft): Promise<void> {
  const dates = draftDates(draft);
  if ('problem' in dates) throw new Error(dates.problem);
  const { startIso, endIso, allDay } = dates;
  const location = draft.location.trim();
  const notes = draft.notes.trim();
  await client.call('calendar.upsert', {
    title: draft.title.trim(),
    startIso,
    endIso,
    ...(allDay ? { allDay } : {}),
    ...(location ? { location } : {}),
    ...(notes ? { notes } : {}),
  });
}

/** Saves what differs from the event. Nothing else is sent, so nothing else changes: with a series, not what its other dates have for themselves. */
export async function changeEvent(client: Caller, ev: CalendarEvent, draft: EventDraft, scope: 'date' | 'series' | undefined): Promise<void> {
  const was = eventDraft(ev);
  const dates = draftDates(draft);
  if ('problem' in dates) throw new Error(dates.problem);
  const hasOtherDates = draft.allDay !== was.allDay || (draft.allDay
    ? draft.start.slice(0, 10) !== was.start.slice(0, 10) || draft.end.slice(0, 10) !== was.end.slice(0, 10)
    : draft.start !== was.start || draft.end !== was.end);
  const changes = {
    ...(draft.title.trim() !== was.title ? { title: draft.title.trim() } : {}),
    ...(draft.location.trim() !== was.location ? { location: draft.location.trim() } : {}),
    ...(draft.notes !== was.notes ? { notes: draft.notes } : {}),
    ...(hasOtherDates ? dates : {}),
  };
  if (Object.keys(changes).length > 0) await client.call('calendar.change', { id: ev.id, ...(scope ? { scope } : {}), ...changes });
}
