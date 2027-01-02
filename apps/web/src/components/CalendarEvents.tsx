/** The calendar by months: the month that is shown, or the events of a year from it on, with the answers to invitations. */
import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import { Pencil, Trash2 } from 'lucide-react';
import {
  ANSWERED_DATES, answeringAddress, answerInvitation, answerOf, CALENDAR_FILE, changingCalendar, deleteEvent, EVENT_ANSWERS, eventDaysInMonth, eventRepeats, eventWhen,
  hasDatesToAnswer, invitedLines, loadCalendarEvents, notInFileText, notReadText, OWN_ADDRESS, repeatProblem,
  type CalendarEvent, type Calendars, type CalendarStretch, type EventDraft, type GoodVibesClient,
} from '@goodvibes/client-runtime';
import { monthFormat } from '@goodvibes/contracts/month-names';
import type { AskedFor } from '../lib/navigation-target.ts';
import type { Asker } from '../lib/sequential-passkey.ts';
import { calendarFiles, saveCalendarFile, useCalendarFile } from '../lib/calendar-file.ts';
import { firstWeekday } from '../lib/first-weekday.ts';
import type { OwnChanges } from '../lib/optimistic-changes.ts';
import { usePlaceState, useTypedRef } from '../lib/page-state.ts';
import { isRead, useReadingByItself, useReadings, type Reading, type WhyRead } from '../lib/use-readings.ts';
import { isRpcNotFound } from '../lib/rpc-helpers.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { useOnChange, useOnNew } from '../lib/use-on-change.ts';
import { LIST_PAGE_ROWS } from '../lib/use-paged-list.ts';
import { EventForm } from './EventForm.tsx';
import { Field, WARNING } from './FormField.tsx';
import { LoadMore } from './LoadMore.tsx';
import { ExpandableText } from './ExpandableText.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';
import '../styles/calendar.css';

const NOTES_CHARS = 300;
const WEEKDAYS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];
const NOTHING_SEEN: CalendarStretch = { events: [], isPartial: false, notRead: [] };

const isInvitation = ({ attendees = [] }: CalendarEvent): boolean => attendees.length > 0;
const MONTH = monthFormat({ month: 'long', year: 'numeric' });
/** None of this is shown while the calendar is off, so once it is here again, that it was off is out of date. */
const whileOn = (reading: Reading | undefined): Reading | undefined => (reading?.isOff ? undefined : reading);

function MonthGrid({ first, events }: { readonly first: Date; readonly events: readonly CalendarEvent[] }) {
  const now = new Date();
  const year = first.getFullYear();
  const month = first.getMonth();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const begins = firstWeekday();
  const cells: Array<number | null> = [...Array<null>((first.getDay() - begins + 7) % 7).fill(null), ...Array.from({ length: daysInMonth }, (_, i) => i + 1)];
  const eventDays = new Set(events.filter((ev) => !ev.cancelled).flatMap((ev) => eventDaysInMonth(ev, year, month)));
  const isCurrentMonth = year === now.getFullYear() && month === now.getMonth();
  return (
    <div className="gv-cal-grid">
      {[...WEEKDAYS.slice(begins), ...WEEKDAYS.slice(0, begins)].map((dow) => (
        <div key={dow} className="gv-cal-head">{dow}</div>
      ))}
      {cells.map((day, idx) => (
        <div key={idx} className={`gv-cal-cell ${isCurrentMonth && day === now.getDate() ? 'today' : ''} ${day && eventDays.has(day) ? 'has-event' : ''}`}>
          {day ?? ''}
        </div>
      ))}
    </div>
  );
}

export function CalendarEvents({
  client, isConnected, own, changes, news, wanted, accounts, onCalendars, onNews, onModuleOff, ownerEmail, ownerReading, onLoadOwner, onNotify,
}: {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly own: OwnChanges;
  /** Is given a client for changes of the calendar, whose answers bring what this page shows after them. */
  readonly changes: RefObject<(from: Asker) => Asker>;
  /** Another number whenever something about the calendar changed, wherever that was. */
  readonly news: number | undefined;
  /** The event that another page leads to. */
  readonly wanted?: AskedFor | undefined;
  readonly accounts: ReadonlyArray<{ readonly id: string; readonly emailOrUser: string }>;
  /** The connected calendars and feeds are others after a change. */
  readonly onCalendars: (calendars: Calendars) => void;
  /** There are newer ones than those it was given last. */
  readonly onNews: () => void;
  /** The calendar is switched off, which the page around says in the place of all this. */
  readonly onModuleOff: (err: unknown) => void;
  readonly ownerEmail: string;
  /** How it stands with the person's own details, which `ownerEmail` comes from. */
  readonly ownerReading: Reading | undefined;
  readonly onLoadOwner: () => void;
  readonly onNotify: Notify;
}) {
  const [view, setView] = usePlaceState<'agenda' | 'month'>('calendar.view', 'month');
  const [monthOffset, setMonthOffset] = usePlaceState('calendar.month', 0);
  /** Each stretch of time that was looked at, so that it is there at once when it is shown again. */
  const [seen, setSeen] = useState<Readonly<Record<string, CalendarStretch>>>({});
  const [drawn, setDrawn] = useState(LIST_PAGE_ROWS);
  /** The address to answer invitations with, when it is not to be found by itself. */
  const [typedAddress, setTypedAddress] = useState('');
  /** The event at which the whole series is answered, and not only its date. */
  const [answeredWhole, setAnsweredWhole] = useState<string>();
  const scopeOf = ({ id }: CalendarEvent): 'date' | 'series' => (id === answeredWhole ? 'series' : 'date');
  const addressField = useRef<HTMLInputElement>(null);
  const invitedId = useId();
  const [toDelete, setToDelete] = useState<CalendarEvent>();
  /** The event that is being changed, as it was when that began. */
  const [changing, setChanging] = usePlaceState<CalendarEvent | undefined>('typed.calendar.changing', undefined);
  const typedChange = useTypedRef<EventDraft>('calendar.change');
  const change = (ev?: CalendarEvent): void => {
    typedChange.current = undefined;
    setChanging(ev);
  };
  const { run } = useClientCalls(client, onNotify, () => {
    setSeen({});
    setTypedAddress('');
    setToDelete(undefined);
    change();
  });

  const today = new Date();
  const first = new Date(today.getFullYear(), today.getMonth() + monthOffset, 1);
  const after = new Date(first.getFullYear(), first.getMonth() + (view === 'month' ? 1 : 12), 1);
  const fromIso = first.toISOString();
  const toIso = new Date(after.getTime() - 1).toISOString();
  const asked = `${fromIso} ${toIso}`;
  const rest = `rest ${asked}`;
  const { readings, load: loadPart, note } = useReadings(client);
  const reading = whileOn(readings[asked]);
  const restReading = whileOn(readings[rest]);
  const read = (from: Asker, isNewest: () => boolean, isWhole?: boolean): Promise<CalendarStretch> => (
    loadCalendarEvents(from, fromIso, toIso, isWhole).catch((err: unknown) => {
      if (isNewest() && isRpcNotFound(err)) onModuleOff(err);
      throw err;
    })
  );
  /** Shows the events that are here. The connected calendars can take their time for the rest, and nothing that is done here waits for them. */
  const show = ({ events: here, isPartial: isPart }: Pick<CalendarStretch, 'events' | 'isPartial'>, why: WhyRead): void => {
    setSeen((before) => ({ ...before, [asked]: { events: here, isPartial: isPart, notRead: isPart ? before[asked]?.notRead ?? [] : [] } }));
    if (!isPart) return;
    void loadPart(rest, async (from, isNewest) => {
      const whole = await read(from, isNewest, true);
      if (!isNewest()) return false;
      setSeen((before) => ({ ...before, [asked]: whole }));
      return true;
    }, why);
  };
  const load = (why: WhyRead = { isByPerson: true, isChanged: true }): Promise<void> => loadPart(asked, own.reading('calendar', why, async (from, isNewest) => {
    const here = await read(from, isNewest);
    if (!isNewest()) return false;
    show(here, why);
    return true;
  }), why);
  useReadingByItself(client, isConnected, news, (why) => void load(why), asked);
  useOnChange([client, asked], () => setDrawn(LIST_PAGE_ROWS));
  const shownClient = useRef(client);
  shownClient.current = client;
  changes.current = (from) => {
    let isPart = false;
    const at = changingCalendar(from, fromIso, toIso, ({ calendars, events: here }) => {
      isPart = here?.isPartial === true;
      if (shownClient.current !== from) return;
      onCalendars(calendars);
      if (!here) {
        void load({ isChanged: true });
        return;
      }
      show(here, { isChanged: true });
      note(asked);
    });
    return {
      call: async <T,>(...args: Parameters<Asker['call']>) => {
        const before = own.told('calendar');
        let isOlder = false;
        const answer = await own.change(() => at.call<T>(...args), () => {
          // The service tells of the change before it answers. What it tells after that, such as the end of the first sync, can be missing in the answer.
          isOlder = own.told('calendar') > before + 1;
          return isOlder && isPart ? {} : { calendar: 0 };
        });
        if (isOlder && shownClient.current === from) {
          onNews();
          void load({ isChanged: true });
        }
        return answer;
      },
    };
  };

  const { events, isPartial, notRead } = seen[asked] ?? NOTHING_SEEN;
  const areAllHere = isRead(reading) && (!isPartial || isRead(restReading)) && notRead.length === 0;
  useOnNew([wanted], () => {
    if (!wanted) return;
    // The month alone wouldn't have what comes after it
    setMonthOffset(0);
    if (wanted.id !== undefined) setView('agenda');
  });
  const rows = events.slice(0, Math.max(drawn, 1 + events.findIndex(({ id }) => id === wanted?.id)));
  const stretch = view === 'month' ? MONTH.format(first) : `${MONTH.format(first)} to ${MONTH.format(after.getTime() - 1)}`;

  const invitation = events.find(isInvitation);
  /** For every invitation there is one, or for none. */
  const ownAddress = invitation && answeringAddress(invitation, accounts, ownerEmail);
  const answer = (ev: CalendarEvent, address: string | undefined, choice: (typeof EVENT_ANSWERS)[number]): void => {
    if (address === undefined) {
      addressField.current?.focus();
      onNotify(OWN_ADDRESS.first, 'info');
      return;
    }
    void run((c) => answerInvitation(changes.current(c), ev, address, choice, scopeOf(ev)), (said) => onNotify(said, 'success'));
  };
  const remove = (ev: CalendarEvent, scope?: 'date' | 'series'): void => {
    setToDelete(undefined);
    void run((c) => deleteEvent(changes.current(c), ev, scope), (wasThere) => {
      if (!wasThere) onNotify(`"${ev.title}" was already gone`, 'info');
    });
  };
  const file = useCalendarFile(client);
  useEffect(() => () => calendarFiles.seen(client), [client]);

  const changeForm = changing && (
    <EventForm
      key={changing.id}
      client={client}
      changes={changes}
      event={changing}
      unsaved={typedChange}
      onNotify={onNotify}
      onSaved={() => change()}
      onCancel={() => change()}
    />
  );

  return (
    <div className="gv-card gv-first-on-phone">
      <div className="gv-row-between" style={{ flexWrap: 'wrap' }}>
        <strong aria-live="polite">{stretch}{events.length > 0 || areAllHere ? ` (${events.length} event${events.length === 1 ? '' : 's'})` : ''}</strong>
        <div className="gv-row-wrap">
          <button type="button" className="gv-btn" aria-label="Month before" onClick={() => setMonthOffset((o) => o - 1)}>←</button>
          <button type="button" className="gv-btn" onClick={() => setMonthOffset(0)}>Today</button>
          <button type="button" className="gv-btn" aria-label="Month after" onClick={() => setMonthOffset((o) => o + 1)}>→</button>
          <button type="button" className={`gv-btn ${view === 'month' ? 'gv-btn-accent' : ''}`} aria-pressed={view === 'month'} onClick={() => setView('month')}>Month</button>
          <button type="button" className={`gv-btn ${view === 'agenda' ? 'gv-btn-accent' : ''}`} aria-pressed={view === 'agenda'} onClick={() => setView('agenda')}>Agenda</button>
          <button type="button" className="gv-btn" disabled={file?.isReading} onClick={() => { if (client) void saveCalendarFile(client, onNotify); }}>Export as .ics File</button>
        </div>
      </div>
      {file?.isReading && (
        <div className="gv-row-wrap" role="status" style={{ fontSize: 12 }}>
          <span>{CALENDAR_FILE.isRead}</span>
          <button type="button" className="gv-btn" aria-label={CALENDAR_FILE.stop} onClick={file.stop}>Stop</button>
        </div>
      )}
      {file && file.notRead.length > 0 && <div role="alert" style={WARNING}>{notInFileText(file.notRead)}</div>}
      {view === 'month' && <MonthGrid first={first} events={events} />}
      {invitation && (
        <>
          <Field label="Answer invitations as" help={ownAddress !== undefined ? `Left empty: ${ownAddress}` : ownerReading && OWN_ADDRESS.wanted}>
            <input
              ref={addressField}
              className="gv-input"
              aria-label="Answer invitations as"
              list={invitedId}
              value={typedAddress}
              onChange={(e) => setTypedAddress(e.target.value)}
            />
          </Field>
          <datalist id={invitedId}>
            {ownAddress === undefined && [...new Set(events.flatMap(({ attendees = [] }) => attendees.map(({ email }) => email)))].map((email) => <option key={email} value={email} />)}
          </datalist>
          {ownerReading && !ownerReading.isOff && <LoadStatusLine reading={ownerReading} what="Your details" onLoad={onLoadOwner} />}
        </>
      )}
      <LoadStatusLine reading={reading} what="The events" onLoad={() => void load()} />
      {isPartial && isRead(reading) && <LoadStatusLine reading={restReading} what="More events of this time" onLoad={() => void load()} />}
      {notRead.map((missing) => <div key={missing.calendar} role="alert" style={WARNING}>{notReadText(missing)}</div>)}
      {areAllHere && events.length === 0 && <div className="gv-muted" style={{ fontSize: 12 }}>No events in this time.</div>}
      {/* Another month is shown, or somebody else has moved or deleted it: what is typed stays */}
      {changing && !rows.some(({ id }) => id === changing.id) && (
        <div className="gv-card">
          <strong>Changing {changing.title}</strong>
          {changeForm}
        </div>
      )}
      {rows.map((ev) => {
        const address = typedAddress.trim() || answeringAddress(ev, accounts, ownerEmail);
        const answered = answerOf(ev, address);
        return (
          <div key={ev.id} className="gv-card" data-row={ev.id}>
            <div className="gv-row-between">
              <div style={{ flex: '1 1 160px', minWidth: 0, overflowWrap: 'anywhere' }}>
                <strong style={ev.cancelled ? { textDecoration: 'line-through' } : undefined}>{ev.title}</strong>
                {ev.cancelled && <span className="gv-pill gv-pill-warn" style={{ marginLeft: 6 }}>Cancelled</span>}
                <div className="gv-muted" style={{ fontSize: 12 }}>{eventWhen(ev)}</div>
                {ev.location && <div style={{ fontSize: 12 }}>{ev.location}</div>}
                {changing?.id !== ev.id && repeatProblem(ev) && (
                  <div style={WARNING}>{ev.keptIn ? repeatProblem(ev) : 'Its other dates are unknown.'}</div>
                )}
                {ev.keptIn && <div className="gv-muted" style={{ fontSize: 11 }}>Kept in {ev.keptIn}, where it can be changed.</div>}
                {invitedLines(ev).map((line, at) => <div key={at} className="gv-muted" style={{ fontSize: 11 }}>{line}</div>)}
              </div>
              <div className="gv-row-wrap" style={{ gap: 4, alignItems: 'center' }}>
                {isInvitation(ev) && hasDatesToAnswer(ev) && (
                  <select
                    className="gv-select"
                    style={{ flexBasis: '100%' }}
                    aria-label={`What is answered of ${ev.title}`}
                    value={scopeOf(ev)}
                    onChange={(e) => setAnsweredWhole(e.target.value === 'series' ? ev.id : undefined)}
                  >
                    {ANSWERED_DATES.map(([scope, text]) => <option key={scope} value={scope}>{text}</option>)}
                  </select>
                )}
                {isInvitation(ev) && EVENT_ANSWERS.map((choice) => {
                  const [status, label] = choice;
                  return (
                    <button
                      key={status}
                      type="button"
                      className={`gv-btn ${answered === status ? 'gv-btn-accent' : ''}`}
                      aria-label={`${label}: ${ev.title}`}
                      aria-pressed={answered === status}
                      onClick={() => answer(ev, address, choice)}
                    >
                      {label}
                    </button>
                  );
                })}
                {!ev.keptIn && (
                  <button
                    type="button"
                    className="gv-icon-btn"
                    title="Change event"
                    aria-label={`Change ${ev.title}`}
                    aria-expanded={changing?.id === ev.id}
                    onClick={() => change(changing?.id === ev.id ? undefined : ev)}
                  >
                    <Pencil size={13} />
                  </button>
                )}
                <button type="button" className="gv-icon-btn" title="Delete event" aria-label={`Delete ${ev.title}`} onClick={() => setToDelete(ev)}>
                  <Trash2 size={13} />
                </button>
              </div>
            </div>
            {ev.notes?.trim() && (
              <div style={{ fontSize: 12, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                <ExpandableText id={`event ${ev.id}`} text={ev.notes.trim()} chars={NOTES_CHARS} />
              </div>
            )}
            {changing?.id === ev.id && changeForm}
          </div>
        );
      })}
      <LoadMore shown={drawn} hasMore={drawn < events.length} onMore={() => setDrawn((n) => n + LIST_PAGE_ROWS)} />
      <ConfirmDialog
        open={toDelete !== undefined}
        title={toDelete && eventRepeats(toDelete) ? 'Delete Repeating Event?' : 'Delete Calendar Event?'}
        message={!toDelete
          ? ''
          : eventRepeats(toDelete)
            ? `"${toDelete.title}" repeats. Delete only ${eventWhen(toDelete)}, or the whole series with all its dates?`
            : `Delete calendar event "${toDelete.title}"?`}
        alternative={toDelete && eventRepeats(toDelete) ? { label: 'Delete This Date', onChoose: () => remove(toDelete, 'date') } : undefined}
        confirmLabel={toDelete && eventRepeats(toDelete) ? 'Delete Whole Series' : 'Delete Event'}
        danger
        onCancel={() => setToDelete(undefined)}
        onConfirm={() => { if (toDelete) remove(toDelete, eventRepeats(toDelete) ? 'series' : undefined); }}
      />
    </div>
  );
}
