/** The calendar as pages of the terminal app: a month by days, each event with what can be done about it, and where other events come from. */
import {
  addEvent,
  ANSWERED_DATES,
  answeringAddress,
  answeringHelp,
  answerInvitation,
  answerOf,
  CALENDAR_FILE,
  CALENDAR_PROVIDERS,
  calendarAccountAgain,
  calendarAccountProblem,
  CalendarFiles,
  calendarLine,
  calendarSyncText,
  changeEvent,
  connectCalendar,
  deleteEvent,
  deviceTimeZone,
  draftProblem,
  EMPTY_CALENDAR_ACCOUNT,
  EVENT_ANSWERS,
  eventDaysInMonth,
  eventDraft,
  eventRepeats,
  eventWhen,
  hasDatesToAnswer,
  importIcs,
  invitedAddresses,
  invitedLines,
  isUnknownMethod,
  loadCalendarEvents,
  loadCalendars,
  loadOwnerDetails,
  localDateTimeInput,
  notInFileText,
  notReadText,
  oneCalendarText,
  OWN_ADDRESS,
  passwordHelp,
  REMOVING_CALENDAR,
  repeatProblem,
  syncCalendar,
  syncedText,
  syncFeed,
  turnCalendar,
  whyNotDone,
  whyNotLoaded,
  withStart,
  type CalendarAccount,
  type CalendarAccountDraft,
  type CalendarEvent,
  type CalendarFeed,
  type CalendarNotRead,
  type Calendars,
  type CalendarSyncState,
  type CalendarWithoutAccount,
  type EventDraft,
  type GoodVibesClient,
} from '@goodvibes/client-runtime';
import { clockFormat, DATE_LANGUAGE, momentOfText } from '@goodvibes/contracts';
import { monthFormat } from '@goodvibes/contracts/month-names';
import { SAID_ELSEWHERE_MS, sayBelowChat } from './status-notice.ts';
import { withModule } from './modal-keys/loaders.ts';
import { doneNotice, failedNotice, markFor } from './modals/notice.ts';
import { PagesScreen, type ChangeKind, type PartlyDone, type Row as PagesRow, type View as PagesView } from './pages.ts';
import { saveToDownloads } from './file-downloads.ts';
import { collapseHome } from './splash.ts';
import { tokenRows } from './mail-oauth-rows.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';
import { readTypedFile } from './file-path-input.ts';

type Page =
  | { readonly at: 'month' | 'calendars' | 'kind' | 'new-feed' | 'import' }
  | { readonly at: 'event' | 'delete'; readonly event: CalendarEvent }
  /** Without an event a new one. */
  | { readonly at: 'form'; readonly event?: CalendarEvent | undefined }
  | { readonly at: 'account' | 'remove'; readonly account: CalendarAccount }
  /** With an account it is changed, or signed in to again. */
  | { readonly at: 'account-form'; readonly again?: CalendarAccount | undefined }
  | { readonly at: 'settings'; readonly calendar: CalendarWithoutAccount }
  | { readonly at: 'feed' | 'unfollow'; readonly feed: CalendarFeed };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

interface Month {
  readonly first: Date;
  /** Missing until they were read. */
  readonly events?: readonly CalendarEvent[] | undefined;
  readonly days: readonly Row[];
  readonly hasEventToday?: boolean | undefined;
  /** Connected calendars are still asked for more of it. */
  readonly isPartial?: boolean | undefined;
  readonly notRead?: readonly CalendarNotRead[] | undefined;
  readonly problem?: string | undefined;
}

/** What is shown first. */
type CalendarStart = { readonly at: 'month' | 'calendars' } | { readonly at: 'event'; readonly eventId: string };

const MODULE = 'mod-calendar';
/** An event that is told of is in this month or in one of the next. */
const MONTHS_LOOKED_THROUGH = 3;
const NEW_FEED = { label: '', url: '' };
const NO_FILE = { path: '', name: '' };
const PROVIDERS = Object.keys(CALENDAR_PROVIDERS) as ReadonlyArray<CalendarAccount['provider']>;

const MONTH = monthFormat({ month: 'long', year: 'numeric' });
const DAY = clockFormat({ weekday: 'long', month: 'long', day: 'numeric' });
const TIME = clockFormat({ timeStyle: 'short' });
const LAST_DATE = new Intl.DateTimeFormat(DATE_LANGUAGE, { month: 'short', day: 'numeric', timeZone: 'UTC' });

const monthAt = (from: Date, months: number): Date => new Date(from.getFullYear(), from.getMonth() + months, 1);
const thisMonth = (): Date => monthAt(new Date(), 0);
const isSameDay = (a: Date, b: Date): boolean => a.toDateString() === b.toDateString();

/** The day of a month an event stands under, which is the first one for an event that began before. */
function dayOf(event: CalendarEvent, first: Date): Date {
  const day = eventDaysInMonth(event, first.getFullYear(), first.getMonth())[0];
  if (day !== undefined) return new Date(first.getFullYear(), first.getMonth(), day);
  const start = new Date(event.startIso);
  return start < first ? first : new Date(start.getFullYear(), start.getMonth(), start.getDate());
}

/** When an event of a day is on it. */
function timeText({ startIso, endIso, allDay }: CalendarEvent): string {
  if (!allDay) return TIME.format(new Date(startIso));
  return startIso.slice(0, 10) === endIso.slice(0, 10) ? 'all day' : `until ${LAST_DATE.format(new Date(endIso))}`;
}

const standing = (calendar: CalendarSyncState): { readonly detail: string; readonly isDanger: boolean } =>
  ({ detail: calendarSyncText(calendar), isDanger: calendar.problem !== undefined });

const standingLine = (calendar: CalendarSyncState): View['lines'][number] =>
  ({ text: calendarSyncText(calendar), isWarning: calendar.problem !== undefined });

const headed = (heading: string, rows: readonly Row[]): Row[] => rows.map((row, at) => (at === 0 ? { ...row, heading } : row));

const accountStart = (again: CalendarAccount | undefined): CalendarAccountDraft => (again ? calendarAccountAgain(again) : EMPTY_CALENDAR_ACCOUNT);

/** All events of the calendar as a file. That goes on when the calendar is closed. */
interface Saving {
  readonly files: CalendarFiles<GoodVibesClient>;
  /** The calendar that was opened last. */
  screen?: CalendarScreen | undefined;
}

const savingBy = new WeakMap<TuiSessionState, Saving>();

function savingIn(tui: TuiSessionState): Saving {
  const known = savingBy.get(tui);
  if (known) return known;
  const now: Saving = { files: new CalendarFiles(() => now.screen?.redraw()) };
  savingBy.set(tui, now);
  return now;
}

class CalendarScreen extends PagesScreen<Page> {
  readonly name = 'Calendar';
  private month: Month = { first: thisMonth(), days: [] };
  private calendars: Calendars | undefined;
  /** Why they could not be loaded. */
  private calendarsProblem: string | undefined;
  private owner: { readonly email?: string | undefined; readonly problem?: string | undefined } = {};
  /** What is filled in for an event, and the event it belongs to. */
  private draft: EventDraft = eventDraft();
  private draftOf: CalendarEvent | undefined;
  private isForSeries = false;
  private typedAddress = '';
  /** The event at which the whole series is answered, and not only its date. */
  private answeredWhole: string | undefined;
  private account: CalendarAccountDraft = EMPTY_CALENDAR_ACCOUNT;
  private feed = NEW_FEED;
  /** The file that is about to be imported. */
  private file = NO_FILE;

  private readonly saving: Saving;

  /** The event to open once it is read, and the months that are still looked through for it. */
  private wanted: { readonly eventId: string; months: number } | undefined;

  constructor(tui: TuiSessionState, private readonly actions: Actions, first: CalendarStart) {
    super(tui, actions.renderNow, { at: first.at === 'calendars' ? 'calendars' : 'month' });
    if (first.at === 'event') this.wanted = { eventId: first.eventId, months: MONTHS_LOOKED_THROUGH };
    this.saving = savingIn(tui);
  }

  begin(): void {
    this.saving.screen = this;
    this.show();
    this.loadAll();
  }

  private loadAll(): void {
    void this.load();
    void this.loadCalendars();
    void this.loadOwner();
  }

  override onChanges(kind?: ChangeKind): void {
    if (kind === undefined) this.loadAll();
    else if (kind === 'owner') void this.loadOwner();
    else if (kind === 'calendar') {
      void this.load();
      void this.loadCalendars();
    }
  }

  protected leave(): void {
    this.saving.files.seen(this.client);
    this.actions.closeModal(null);
  }

  /** Reads the month that is shown: what is here, and then what connected calendars have besides. Nothing waits for that. */
  private async load(isWhole = false): Promise<void> {
    const { first } = this.month;
    const isShown = (): boolean => !this.isOver() && this.month.first === first;
    try {
      const { events, isPartial, notRead } = await withModule(this.tui, MODULE, () => (
        loadCalendarEvents(this.client, first.toISOString(), new Date(monthAt(first, 1).getTime() - 1).toISOString(), isWhole)
      ));
      if (!isShown()) return;
      const isFirstLook = this.month.events === undefined;
      this.keepingRows(() => { this.month = { ...this.monthOf(first, events), isPartial, notRead: isPartial ? this.month.notRead : notRead }; });
      if (this.wanted && !this.isTouched && this.page.at === 'month') this.openWanted(events, isPartial);
      else if (isFirstLook) this.toNextEvent();
      if (isPartial && isShown()) void this.load(true);
    } catch (err) {
      const problem = whyNotLoaded(err);
      if (isShown()) this.keepingRows(() => { this.month = { ...this.month, isPartial: false, problem }; });
    }
  }

  /** Opens the event that was asked for. It is told of ahead of its time, so it is in this month or in one that follows. */
  private openWanted(events: readonly CalendarEvent[], isPartial: boolean): void {
    const { wanted } = this;
    const event = events.find(({ id }) => id === wanted?.eventId);
    if (event) {
      this.wanted = undefined;
      this.open({ at: 'event', event });
    } else if (wanted && !isPartial) {
      wanted.months -= 1;
      if (wanted.months > 0) this.goTo(monthAt(this.month.first, 1));
      else {
        this.wanted = undefined;
        this.goTo(thisMonth());
        this.say('This event is no longer in the calendar.');
      }
    }
  }

  private monthOf(first: Date, events: readonly CalendarEvent[]): Month {
    const today = new Date();
    let shownDay: Date | undefined;
    const days = events
      .map((event) => ({ event, day: dayOf(event, first) }))
      .sort((a, b) => a.day.getTime() - b.day.getTime())
      .map(({ event, day }): Row => {
        const isNewDay = shownDay?.getTime() !== day.getTime();
        shownDay = day;
        return {
          id: event.id,
          ...(isNewDay ? { heading: `${DAY.format(day)}${isSameDay(day, today) ? ', today' : ''}` } : {}),
          label: event.title,
          detail: [repeatProblem(event) === undefined ? '' : 'its other dates are unknown', event.location].filter(Boolean).join(' · '),
          right: event.cancelled ? 'cancelled' : timeText(event),
          isMuted: event.cancelled,
          run: () => this.open({ at: 'event', event }),
        };
      });
    return { first, events, days, hasEventToday: events.some((event) => isSameDay(dayOf(event, first), today)) };
  }

  /** In the month that is now, the first look goes to what is next, unless the person has moved already. */
  private toNextEvent(): void {
    const { first, events = [] } = this.month;
    if (this.isTouched || this.screen.path.length > 1 || first.getTime() !== thisMonth().getTime()) return;
    const now = Date.now();
    const next = events.filter(({ endIso }) => Date.parse(endIso) >= now).sort((a, b) => Date.parse(a.startIso) - Date.parse(b.startIso))[0];
    this.beginAt(this.monthView().rows.findIndex(({ id }) => id === next?.id));
  }

  /** The own address counts for answering invitations. The profile can be switched off, and then there is none. */
  private async loadOwner(): Promise<void> {
    let owner: typeof this.owner;
    try {
      const { email } = await loadOwnerDetails(this.call);
      owner = { email };
    } catch (err) {
      owner = isUnknownMethod(err) ? {} : { ...this.owner, problem: whyNotLoaded(err) };
    }
    if (!this.isOver()) this.keepingRows(() => { this.owner = owner; });
  }

  private async loadCalendars(): Promise<void> {
    try {
      const calendars = await withModule(this.tui, MODULE, () => loadCalendars(this.client));
      this.keepingRows(() => {
        this.calendars = calendars;
        this.calendarsProblem = undefined;
      });
    } catch (err) {
      this.keepingRows(() => { this.calendarsProblem = whyNotLoaded(err); });
    }
  }

  private goTo(first: Date): void {
    this.month = { first, days: [] };
    this.renderNow();
    void this.load();
  }

  /** Does what brings other events or calendars. */
  private change(doing: string, work: () => Promise<string | PartlyDone>): void {
    this.work(doing, async () => {
      const said = await work();
      await Promise.all([this.load(), this.loadCalendars()]);
      return said;
    });
  }

  private openForm(event?: CalendarEvent): void {
    // What was typed for a new event is kept until it is added
    if (event || this.draftOf) this.draft = eventDraft(event);
    this.draftOf = event;
    this.isForSeries = false;
    this.open({ at: 'form', event });
  }

  private fill(part: Partial<EventDraft>): void {
    this.draft = { ...this.draft, ...part };
    this.screen.editor = undefined;
    this.renderNow();
  }

  private save(event: CalendarEvent | undefined): void {
    const { draft, isForSeries } = this;
    const problem = draftProblem(draft);
    if (problem !== undefined) {
      this.say(failedNotice(problem));
      return;
    }
    const back = this.backFromHere(event ? 2 : 1);
    this.work('Saving', async () => {
      if (event) await changeEvent(this.client, event, draft, eventRepeats(event) ? (isForSeries ? 'series' : 'date') : undefined);
      else await addEvent(this.client, draft);
      if (this.draft === draft) {
        this.draft = eventDraft();
        this.draftOf = undefined;
      }
      back();
      await this.load();
      return `${event ? 'Changed' : 'Added'} "${draft.title.trim()}"`;
    });
  }

  private remove(event: CalendarEvent, scope?: 'date' | 'series'): void {
    const back = this.backFromHere(2);
    this.work('Deleting', async () => {
      const wasThere = await deleteEvent(this.client, event, scope);
      back();
      await this.load();
      return wasThere ? `Deleted "${event.title}"` : `"${event.title}" was already gone`;
    });
  }

  private answer(event: CalendarEvent, choice: (typeof EVENT_ANSWERS)[number]): void {
    const address = this.addressFor(event);
    if (address === undefined) {
      const invited = invitedAddresses(event);
      this.edit({
        label: 'Your own address',
        help: `${OWN_ADDRESS.wanted}${invited.length > 0 ? ` Invited: ${invited.join(', ')}` : ''}`,
        enter: `answer "${choice[1]}"`,
        before: '',
        problemOf: (typed) => (/^([^\s@]+@[^\s@]+)?$/.test(typed.trim()) ? undefined : 'Not an email address'),
        save: (_, typed) => {
          this.typedAddress = typed.trim();
          this.screen.editor = undefined;
          if (this.typedAddress) this.answer(event, choice);
          else this.renderNow();
        },
      });
      return;
    }
    this.work('Answering', async () => {
      const said = await answerInvitation(this.client, event, address, choice, this.scopeOf(event));
      await this.load();
      return said;
    });
  }

  private scopeOf({ id }: CalendarEvent): 'date' | 'series' {
    return id === this.answeredWhole ? 'series' : 'date';
  }

  private addressFor(event: CalendarEvent): string | undefined {
    return this.typedAddress || answeringAddress(event, this.calendars?.accounts ?? [], this.owner.email);
  }

  private importFile(): void {
    const { file } = this;
    const back = this.backFromHere();
    this.change('Importing', async () => {
      const said = await importIcs(this.client, (await readTypedFile(file.path)).trim(), file.name || undefined);
      back();
      if (this.file === file) this.file = NO_FILE;
      return said;
    });
  }

  redraw(): void {
    if (!this.isOver()) this.keepingRows(() => {});
  }

  /** Says what came of the file, in the calendar that is open now or where everything else is said. */
  private tell(said: string, mark: (text: string) => string = (text) => text, whenClosed = said): void {
    const { screen } = this.saving;
    if (screen && !screen.isOver()) screen.say(mark(screen.page.at === 'month' ? said : whenClosed));
    else if (!this.tui.closed) sayBelowChat(this.tui, this.renderNow, whenClosed, SAID_ELSEWHERE_MS);
  }

  private saveAll(): void {
    void this.saving.files.save(this.client, {
      onStopped: () => this.tell(CALENDAR_FILE.notSaved),
      onFailed: (err) => this.tell(err instanceof Error ? err.message : String(err), markFor(err)),
      take: async (ics, notRead) => {
        const saved = `Saved as ${collapseHome(await saveToDownloads(CALENDAR_FILE.name, Buffer.from(ics)))}`;
        this.tell(saved, doneNotice, notRead.length > 0 ? `${saved}. ${notInFileText(notRead)}` : saved);
        return true;
      },
    });
  }

  protected override isFilledIn(page: Page): boolean {
    if (page.at === 'account-form') return !Bun.deepEquals({ ...this.account, provider: '' }, { ...accountStart(page.again), provider: '' });
    if (page.at === 'new-feed') return `${this.feed.label}${this.feed.url}` !== '';
    if (page.at === 'import') return `${this.file.path}${this.file.name}` !== '';
    return page.at === 'form' && page.event !== undefined && !Bun.deepEquals(eventDraft(page.event), this.draft);
  }

  protected override drop(page: Page): void {
    if (page.at === 'new-feed') this.feed = NEW_FEED;
    if (page.at === 'import') this.file = NO_FILE;
  }

  protected view(page: Page): View {
    switch (page.at) {
      case 'month': return this.monthView();
      case 'event': return this.eventView(this.asItIsNow(page.event));
      case 'form': return this.formView(page.event);
      case 'delete': return this.deleteView(page.event);
      case 'calendars': return this.calendarsView();
      case 'account-form': return this.accountFormView(page.again);
      case 'kind': return this.kindView();
      case 'new-feed': return this.newFeedView();
      case 'import': return this.importView();
      case 'account': return this.accountView(this.calendars?.accounts.find(({ id }) => id === page.account.id) ?? page.account);
      case 'remove': return this.removeView(page.account);
      case 'settings': return this.settingsView(this.calendars?.withoutAccount.find(({ provider }) => provider === page.calendar.provider) ?? page.calendar);
      case 'feed': return this.feedView(this.calendars?.feeds.find(({ id }) => id === page.feed.id) ?? page.feed);
      case 'unfollow': return this.unfollowView(page.feed);
    }
  }

  /** The event as it was read last, such as after an answer. A date of a series that was answered alone has become an event of its own. */
  private asItIsNow(event: CalendarEvent): CalendarEvent {
    const { events = [] } = this.month;
    const ownId = `${event.id.replace(/#-?\d+$/, '')}@${Date.parse(event.startIso)}`;
    return events.find(({ id }) => id === event.id) ?? events.find(({ id }) => id === ownId) ?? event;
  }

  private monthView(): View {
    const { first, events, days, hasEventToday, isPartial = events === undefined, notRead = [], problem } = this.month;
    const isThisMonth = first.getTime() === thisMonth().getTime();
    const areAllHere = !isPartial && notRead.length === 0;
    const file = this.saving.files.of(this.client);
    const count = events && (events.length > 0 || areAllHere) ? ` · ${events.length} event${events.length === 1 ? '' : 's'}` : '';
    return {
      title: '',
      lines: [
        { text: `${MONTH.format(first)}${count}${isPartial && problem === undefined ? ' · Loading…' : ''}` },
        ...(events && areAllHere && isThisMonth && !hasEventToday ? [{ text: `Nothing today, ${DAY.format(new Date())}.` }] : []),
        ...notRead.map((missing) => ({ text: notReadText(missing), isWarning: true })),
        ...(problem === undefined ? [] : [{ text: whyNotDone('The events could not be loaded', problem), isWarning: true }]),
        ...(file?.isReading ? [{ text: CALENDAR_FILE.isRead }] : []),
        ...(file && file.notRead.length > 0 ? [{ text: notInFileText(file.notRead), isWarning: true }] : []),
      ],
      rows: [
        { id: 'new', label: 'New event', run: () => this.openForm() },
        { id: 'before', label: `← ${MONTH.format(monthAt(first, -1))}`, run: () => this.goTo(monthAt(first, -1)) },
        { id: 'after', label: `→ ${MONTH.format(monthAt(first, 1))}`, run: () => this.goTo(monthAt(first, 1)) },
        ...(isThisMonth ? [] : [{ id: 'today', label: 'Back to this month', run: () => this.goTo(thisMonth()) }]),
        ...days,
        { id: 'calendars', heading: 'More', label: 'Other calendars and feeds', ...this.calendarsStanding(), run: () => this.open({ at: 'calendars' }) },
        { id: 'import', label: 'Import a calendar file', run: () => this.open({ at: 'import' }) },
        file?.isReading
          ? { id: 'stop-export', label: CALENDAR_FILE.stop, decides: true, run: file.stop }
          : { id: 'export', label: 'Save all events as a calendar file', run: () => this.saveAll() },
      ],
    };
  }

  private calendarsStanding(): { readonly detail: string; readonly isDanger: boolean } | undefined {
    const { accounts = [], withoutAccount = [], feeds = [] } = this.calendars ?? {};
    const problems = [...accounts, ...withoutAccount, ...feeds].filter(({ problem }) => problem !== undefined).length;
    return problems > 0 ? { detail: `${problems} with a problem`, isDanger: true } : undefined;
  }

  private eventView(event: CalendarEvent): View {
    const isInvitation = Boolean(event.attendees?.length);
    const address = isInvitation ? this.addressFor(event) : undefined;
    const answered = answerOf(event, address);
    const text = [event.notes?.trim(), isInvitation ? `Invited:\n${invitedLines(event).join('\n')}` : ''].filter(Boolean).join('\n\n');
    const unknownDates = repeatProblem(event);
    const calendar = calendarLine(event);
    return {
      title: event.title,
      lines: [
        { text: `${eventWhen(event)}${eventRepeats(event) ? ', repeats' : ''}` },
        ...(unknownDates === undefined ? [] : [{ text: unknownDates, isWarning: true }]),
        ...(event.cancelled ? [{ text: 'This event was cancelled.', isWarning: true }] : []),
        ...(event.location ? [{ text: event.location }] : []),
        ...(calendar === undefined ? [] : [{ text: calendar }]),
        ...(isInvitation && this.owner.problem !== undefined ? [{ text: whyNotDone('Your details could not be loaded', this.owner.problem), isWarning: true }] : []),
      ],
      rows: [
        ...(isInvitation
          ? [
              ...EVENT_ANSWERS.map((choice) => ({
                id: choice[0],
                label: choice[1],
                ...(answered === choice[0] ? { right: '✓' } : {}),
                decides: true,
                run: () => this.answer(event, choice),
              })),
              ...(hasDatesToAnswer(event)
                ? [{
                    id: 'answered',
                    label: 'What is answered',
                    right: ANSWERED_DATES.find(([scope]) => scope === this.scopeOf(event))![1].toLowerCase(),
                    run: () => {
                      this.answeredWhole = this.scopeOf(event) === 'series' ? undefined : event.id;
                      this.renderNow();
                    },
                  }]
                : []),
              this.field(
                {
                  id: 'address', label: 'Answer as', value: this.typedAddress, whenEmpty: address,
                  help: answeringHelp([answeringAddress(event, this.calendars?.accounts ?? [], this.owner.email)]),
                },
                (typed) => { this.typedAddress = typed; },
              ),
            ]
          : []),
        ...(event.keptIn ? [] : [{ id: 'change', label: 'Change it', run: () => this.openForm(event) }]),
        { id: 'delete', label: 'Delete it…', isDanger: true, run: () => this.open({ at: 'delete', event }) },
      ],
      ...(text ? { written: { text } } : {}),
    };
  }

  private deleteView(event: CalendarEvent): View {
    const title = `Delete ${event.title}?`;
    const keep = { id: 'keep', label: 'Keep it', run: () => this.back() };
    const remove = { isDanger: true, decides: true };
    if (!eventRepeats(event)) return { title, lines: [], rows: [keep, { id: 'delete', label: 'Delete', ...remove, run: () => this.remove(event) }] };
    return {
      title,
      lines: [{ text: 'This event repeats.' }],
      rows: [
        keep,
        { id: 'date', label: `Delete only ${eventWhen(event)}`, ...remove, run: () => this.remove(event, 'date') },
        { id: 'series', label: 'Delete the whole series with all its dates', ...remove, run: () => this.remove(event, 'series') },
      ],
    };
  }

  private formView(event: CalendarEvent | undefined): View {
    const { draft, isForSeries } = this;
    const shown = (time: string): string => (draft.allDay ? time.slice(0, 10) : time.replace('T', ' '));
    /** A date gets the time the draft had, for when it is made an event with a time again. */
    const typedTime = (text: string, was: string): string | undefined => {
      const isDate = /^\d{4}-\d\d-\d\d$/.test(text.trim());
      if (draft.allDay !== isDate) return undefined;
      const moment = momentOfText(isDate ? `${text.trim()} ${was.slice(11)}` : text, deviceTimeZone());
      return Number.isNaN(moment) ? undefined : localDateTimeInput(moment);
    };
    const time = (part: 'start' | 'end', label: string): Row => ({
      id: part,
      label,
      detail: shown(draft[part]),
      run: () => this.edit({
        label,
        help: draft.allDay ? 'Such as 2027-03-08.' : 'Such as 2027-03-08 14:30.',
        before: shown(draft[part]),
        problemOf: (text) => {
          const typed = typedTime(text, draft[part]);
          if (typed === undefined) return draft.allDay ? 'Not a date' : 'Not a date and time';
          return part === 'end' && draftProblem({ ...draft, title: '-', end: typed }) ? 'That is before it starts' : undefined;
        },
        save: (_, text) => {
          const typed = typedTime(text, draft[part]);
          if (typed !== undefined) this.fill(part === 'start' ? withStart(draft, typed) : { end: typed });
        },
      }),
    });
    const unknownDates = event && repeatProblem(event);
    return {
      title: event ? `Change ${event.title}` : 'New event',
      lines: unknownDates === undefined ? [] : [{ text: unknownDates, isWarning: true }],
      rows: [
        this.field({ id: 'title', label: 'Title', value: draft.title }, (title) => this.fill({ title })),
        { id: 'all-day', label: 'All day', right: draft.allDay ? 'on' : 'off', run: () => this.fill({ allDay: !draft.allDay }) },
        time('start', draft.allDay ? 'First day' : 'Starts'),
        time('end', draft.allDay ? 'Last day' : 'Ends'),
        this.field({ id: 'location', label: 'Place', value: draft.location, whenEmpty: '' }, (location) => this.fill({ location })),
        {
          id: 'notes',
          label: 'Notes',
          detail: draft.notes ? 'below' : '',
          run: () => this.write({ label: 'Notes', before: draft.notes, save: (_, notes) => this.fill({ notes }) }),
        },
        ...(event && eventRepeats(event)
          ? [{
              id: 'scope',
              label: 'What changes',
              right: isForSeries ? 'the whole series' : 'only this date',
              run: () => {
                this.isForSeries = !isForSeries;
                this.renderNow();
              },
            }]
          : []),
        { id: 'save', label: event ? 'Save' : 'Add it', decides: true, run: () => this.save(event) },
      ],
      ...(draft.notes.trim() ? { written: { text: draft.notes } } : {}),
    };
  }

  private calendarsView(): View {
    const { calendars, calendarsProblem: problem } = this;
    const connected: Row[] = [
      ...(calendars?.accounts ?? []).map((account): Row => ({
        id: account.id, label: account.label, ...standing(account), right: CALENDAR_PROVIDERS[account.provider], run: () => this.open({ at: 'account', account }),
      })),
      ...(calendars?.withoutAccount ?? []).map((calendar): Row => ({
        id: calendar.provider, label: CALENDAR_PROVIDERS[calendar.provider], ...standing(calendar), run: () => this.open({ at: 'settings', calendar }),
      })),
    ];
    const feeds = (calendars?.feeds ?? []).map((feed): Row => ({ id: feed.id, label: feed.label, ...standing(feed), run: () => this.open({ at: 'feed', feed }) }));
    return {
      title: 'Other calendars and feeds',
      lines: problem !== undefined
        ? [{ text: whyNotDone('These calendars could not be loaded', problem), isWarning: true }]
        : calendars ? [] : [{ text: 'Loading…' }],
      rows: [
        ...(problem === undefined ? [] : [{ id: 'again', label: 'Try again', run: () => void this.loadCalendars() }]),
        {
          id: 'new-account',
          label: 'Connect a calendar',
          run: () => {
            this.account = EMPTY_CALENDAR_ACCOUNT;
            this.open({ at: 'account-form' });
          },
        },
        { id: 'new-feed', label: 'Follow a feed', run: () => this.open({ at: 'new-feed' }) },
        ...headed('Connected calendars', connected),
        ...headed('Feeds', feeds),
      ],
    };
  }

  private sync(calendar: CalendarAccount | CalendarWithoutAccount): void {
    const label = 'label' in calendar ? calendar.label : CALENDAR_PROVIDERS[calendar.provider];
    this.change('Getting its events', async () => syncedText(label, await syncCalendar(this.client, calendar)));
  }

  private accountView(account: CalendarAccount): View {
    return {
      title: account.label,
      lines: [{ text: `${CALENDAR_PROVIDERS[account.provider]}, ${account.emailOrUser}` }, standingLine(account)],
      rows: [
        { id: 'sync', label: 'Sync now', run: () => this.sync(account) },
        {
          id: 'again',
          label: account.provider === 'caldav' ? 'Change its server or password' : 'Sign in again',
          run: () => {
            this.account = calendarAccountAgain(account);
            this.open({ at: 'account-form', again: account });
          },
        },
        { id: 'remove', label: 'Remove it…', isDanger: true, run: () => this.open({ at: 'remove', account }) },
        ...this.calendarRows(account),
      ],
    };
  }

  private removeView({ id, label }: CalendarAccount): View {
    return {
      title: `Remove "${label}"?`,
      lines: [{ text: REMOVING_CALENDAR }],
      rows: [
        { id: 'keep', label: 'Leave it as it is', run: () => this.back() },
        {
          id: 'remove',
          label: 'Remove',
          isDanger: true,
          decides: true,
          run: () => {
            const back = this.backFromHere(2);
            this.change('Removing its events', async () => {
              await this.call('calendar.accounts.remove', { id });
              back();
              return `Removed ${label}`;
            });
          },
        },
      ],
    };
  }

  private settingsView(calendar: CalendarWithoutAccount): View {
    return {
      title: CALENDAR_PROVIDERS[calendar.provider],
      lines: [{ text: 'It is set up in the settings of the service.' }, standingLine(calendar)],
      rows: [{ id: 'sync', label: 'Sync now', run: () => this.sync(calendar) }, ...this.calendarRows(calendar)],
    };
  }

  /** The calendars of an account, each switched on or off by its row. */
  private calendarRows(account: CalendarAccount | CalendarWithoutAccount): Row[] {
    return headed('Its calendars', account.calendars.map((calendar) => {
      const { id, address, name, isOn, problem } = calendar;
      const text = oneCalendarText(calendar, account);
      return {
        id: `calendar:${id}\0${address}`,
        label: name,
        right: isOn ? 'on' : 'off',
        ...(text === undefined ? {} : { detail: text, isDanger: problem !== undefined }),
        decides: true,
        run: () => this.change(isOn ? 'Removing its events here' : 'Switching it on', async () => {
          await turnCalendar(this.client, account, calendar, !isOn);
          return isOn ? `The events of ${name} are not here any more.` : `${name} is switched on.`;
        }),
      };
    }));
  }

  private feedView(feed: CalendarFeed): View {
    return {
      title: feed.label,
      lines: [{ text: feed.maskedUrl }, standingLine(feed)],
      rows: [
        { id: 'sync', label: 'Sync now', run: () => this.change('Getting its events', async () => syncedText(feed.label, await syncFeed(this.client, feed))) },
        { id: 'unfollow', label: 'Stop following it…', isDanger: true, run: () => this.open({ at: 'unfollow', feed }) },
      ],
    };
  }

  private unfollowView(feed: CalendarFeed): View {
    return {
      title: `Stop following ${feed.label}?`,
      lines: [{ text: 'Its events go from your calendar here, and the address of the feed is deleted.' }],
      rows: [
        { id: 'keep', label: 'Keep following it', run: () => this.back() },
        {
          id: 'unfollow',
          label: 'Stop following it',
          isDanger: true,
          decides: true,
          run: () => {
            const back = this.backFromHere(2);
            this.change('Removing its events', async () => {
              await this.call('calendar.subscriptions.remove', { id: feed.id });
              back();
              return `Stopped following ${feed.label}`;
            });
          },
        },
      ],
    };
  }

  private fillAccount(part: Partial<CalendarAccountDraft>): void {
    this.account = { ...this.account, ...part };
  }

  private connect(again: CalendarAccount | undefined): void {
    const { account } = this;
    const problem = calendarAccountProblem(account, this.calendars?.accounts ?? []);
    if (problem !== undefined) {
      this.say(failedNotice(problem));
      return;
    }
    const back = this.backFromHere(again ? 2 : 1);
    this.change('Connecting', async () => {
      await connectCalendar(this.client, account);
      back();
      // Another one can be filled in by now.
      if (this.account === account) this.account = EMPTY_CALENDAR_ACCOUNT;
      return `${account.id ? 'Saved' : again ? 'Signed in again to' : 'Connected'} ${account.label}. Its events are being fetched.`;
    });
  }

  private accountFormView(again: CalendarAccount | undefined): View {
    const { account } = this;
    const isCalDav = account.provider === 'caldav';
    return {
      title: account.id ? `Change ${account.label}` : again ? `Sign in again to ${again.label}` : 'Connect a calendar',
      lines: again ? [{ text: `${CALENDAR_PROVIDERS[account.provider]}, ${account.user}` }] : [],
      rows: [
        ...(again
          ? []
          : [
              { id: 'kind', label: 'Kind', detail: CALENDAR_PROVIDERS[account.provider], run: () => this.open({ at: 'kind' }, PROVIDERS.indexOf(account.provider)) },
              this.field({ id: 'label', label: 'Name', value: account.label, help: 'Such as Work.' }, (label) => this.fillAccount({ label })),
              this.field({ id: 'user', label: 'Email address or user name there', value: account.user }, (user) => this.fillAccount({ user })),
            ]),
        ...(isCalDav
          ? [
              this.field(
                { id: 'url', label: 'Address of the CalDAV server', value: account.url, help: 'It begins with https://, in your own network also with http://.' },
                (url) => this.fillAccount({ url }),
              ),
              this.field(
                {
                  id: 'password', label: 'Password', value: account.password, help: passwordHelp(account.id !== undefined), isSecret: true,
                  ...(account.id ? { whenEmpty: 'stays' } : {}),
                },
                (password) => this.fillAccount({ password }),
              ),
            ]
          : tokenRows(this, account.provider, account.tokens, (tokens) => this.fillAccount({ tokens }))),
        { id: 'connect', label: account.id ? 'Save' : again ? 'Sign in' : 'Connect', decides: true, run: () => this.connect(again) },
      ],
    };
  }

  private kindView(): View {
    return {
      title: 'Kind of calendar',
      lines: [],
      rows: PROVIDERS.map((provider) => ({
        id: provider,
        label: CALENDAR_PROVIDERS[provider],
        ...(provider === this.account.provider ? { right: '✓' } : {}),
        run: () => {
          this.fillAccount({ provider });
          this.back();
        },
      })),
    };
  }

  private importView(): View {
    const { file } = this;
    return {
      title: 'Import a calendar file',
      lines: [],
      rows: [
        this.field({ id: 'path', label: 'Path of the .ics file', value: file.path }, (path) => { this.file = { ...file, path: path.trim() }; }),
        this.field(
          { id: 'name', label: 'Calendar name', value: file.name, help: 'Shown at the events of this file, so that you can tell them from others.', whenEmpty: 'if you like' },
          (name) => { this.file = { ...file, name: name.trim() }; },
        ),
        ...(file.path ? [{ id: 'import', label: 'Import it', decides: true, run: () => this.importFile() }] : []),
      ],
    };
  }

  private newFeedView(): View {
    const { feed } = this;
    return {
      title: 'Follow a feed',
      lines: [{ text: 'A calendar that is published on the web. Its events are taken over and kept up to date.' }],
      rows: [
        this.field({ id: 'label', label: 'Name', value: feed.label, help: 'Such as Team Holidays.' }, (label) => { this.feed = { ...feed, label }; }),
        this.field(
          { id: 'url', label: 'Address', value: feed.url, help: 'It begins with https:// or webcal://, in your own network also with http://, and is stored encrypted.' },
          (url) => { this.feed = { ...feed, url }; },
        ),
        {
          id: 'follow',
          label: 'Follow it',
          run: () => {
            if (!feed.label || !feed.url) {
              this.say(failedNotice(feed.label ? 'Fill in the address' : 'Fill in a name'));
              return;
            }
            const back = this.backFromHere();
            this.change('Getting its events', async () => {
              await this.call('calendar.subscriptions.add', feed);
              back();
              if (this.feed === feed) this.feed = NEW_FEED;
              return `Following ${feed.label}`;
            });
          },
        },
      ],
    };
  }
}

/** Shows the events of this month, one of them, or the calendars that are connected. */
export function openCalendarScreen(tui: TuiSessionState, actions: Actions, first: CalendarStart = { at: 'month' }): void {
  new CalendarScreen(tui, actions, first).begin();
}
