/** The calendar by months: the month that is shown, or the events of a year from it on, with the answers to invitations. */
import { useEffect, useRef, useState } from 'react';
import { Trash2 } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { eventDaysInMonth, eventWhen } from '../lib/calendar-dates.ts';
import { loadCalendarEvents } from '../lib/calendar-load.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { LIST_PAGE_ROWS } from '../lib/use-paged-list.ts';
import { ListEnd } from './ListEnd.tsx';
import { LongText } from './LongText.tsx';
import { ConfirmDialog } from './Overlays.tsx';

interface CalendarEvent {
  readonly id: string;
  readonly title: string;
  readonly startIso: string;
  readonly endIso: string;
  readonly allDay?: boolean | undefined;
  readonly cancelled?: boolean | undefined;
  readonly rrule?: string | undefined;
  readonly rdates?: readonly string[] | undefined;
  readonly recurrenceId?: string | undefined;
  readonly seriesUid?: string | undefined;
  readonly location?: string | undefined;
  readonly notes?: string | undefined;
  readonly accountId?: string | undefined;
  readonly attendees?: ReadonlyArray<{
    readonly email: string;
    readonly name?: string | undefined;
    readonly status: 'ACCEPTED' | 'DECLINED' | 'TENTATIVE' | 'NEEDS-ACTION';
  }> | undefined;
}

/** The answer to one question to the calendar, which `asked` tells from the others. */
interface Loaded {
  readonly from: GoodVibesClient;
  readonly asked: string;
  readonly events?: readonly CalendarEvent[];
  readonly problem?: string;
}

const NOTES_CHARS = 300;
const NO_EVENTS: readonly CalendarEvent[] = [];
const ANSWERS = [['ACCEPTED', 'Accept'], ['TENTATIVE', 'Tentative'], ['DECLINED', 'Decline']] as const;

const monthName = (date: Date): string => date.toLocaleString(undefined, { month: 'long', year: 'numeric' });
const repeats = ({ rrule, rdates, recurrenceId, seriesUid }: CalendarEvent): boolean => Boolean(rrule || rdates?.length || recurrenceId || seriesUid);

function MonthGrid({ first, events }: { readonly first: Date; readonly events: readonly CalendarEvent[] }) {
  const now = new Date();
  const year = first.getFullYear();
  const month = first.getMonth();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const cells: Array<number | null> = [...Array<null>(first.getDay()).fill(null), ...Array.from({ length: daysInMonth }, (_, i) => i + 1)];
  const eventDays = new Set(events.filter((ev) => !ev.cancelled).flatMap((ev) => eventDaysInMonth(ev, year, month)));
  const isCurrentMonth = year === now.getFullYear() && month === now.getMonth();
  return (
    <div className="gv-cal-grid">
      {['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'].map((dow) => (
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

export function CalendarEvents({ client, isConnected, changes, accounts, ownerEmail, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  /** Another number whenever something about the calendar changed on this page. */
  readonly changes: number;
  readonly accounts: ReadonlyArray<{ readonly id: string; readonly emailOrUser: string }>;
  readonly ownerEmail: string;
  readonly onNotify: Notify;
}) {
  const [view, setView] = useState<'agenda' | 'month'>('month');
  const [monthOffset, setMonthOffset] = useState(0);
  const [loaded, setLoaded] = useState<Loaded>();
  const [drawn, setDrawn] = useState(LIST_PAGE_ROWS);
  const [rsvpEmail, setRsvpEmail] = useState('');
  const [toDelete, setToDelete] = useState<CalendarEvent>();
  const loadRef = useRef(0);
  const { run } = useClientCalls(client, onNotify, () => {
    setRsvpEmail('');
    setToDelete(undefined);
  });

  const today = new Date();
  const first = new Date(today.getFullYear(), today.getMonth() + monthOffset, 1);
  const after = new Date(first.getFullYear(), first.getMonth() + (view === 'month' ? 1 : 12), 1);
  const fromIso = first.toISOString();
  const toIso = new Date(after.getTime() - 1).toISOString();
  const asked = `${fromIso} ${toIso}`;
  const load = async (): Promise<void> => {
    if (!client) return;
    loadRef.current += 1;
    const thisLoad = loadRef.current;
    const answer = await loadCalendarEvents<CalendarEvent>(client, fromIso, toIso)
      .then((events) => ({ events }), (err: unknown) => ({ problem: errMsg(err) }));
    if (loadRef.current === thisLoad) setLoaded({ from: client, asked, ...answer });
  };
  useEffect(() => {
    if (isConnected) void load();
    return () => { loadRef.current += 1; };
  }, [client, isConnected, changes, asked]);
  useEffect(() => { setDrawn(LIST_PAGE_ROWS); }, [client, asked]);

  const shown = loaded?.from === client && loaded.asked === asked ? loaded : undefined;
  const events = shown?.events ?? NO_EVENTS;
  const stretch = view === 'month' ? monthName(first) : `${monthName(first)} to ${monthName(new Date(after.getTime() - 1))}`;

  const answer = (ev: CalendarEvent, email: string, status: string, label: string): void => {
    void run((c) => c.call('calendar.rsvp', { eventId: ev.id, attendeeEmail: email, status }), async () => {
      await load();
      onNotify(`RSVP ${label.toLowerCase()} for ${ev.title}`, 'success');
    });
  };
  const remove = (ev: CalendarEvent, scope?: 'date' | 'series'): void => {
    setToDelete(undefined);
    void run((c) => c.call<{ deleted?: boolean }>('calendar.delete', { id: ev.id, ...(scope ? { scope } : {}) }), async ({ deleted }) => {
      await load();
      if (deleted === false) onNotify(`"${ev.title}" was already gone`, 'info');
    });
  };
  const exportAll = (): void => {
    void run((c) => c.call<{ ics: string }>('calendar.exportIcs', { fromIso: '0001-01-01T00:00:00Z', toIso: '9999-12-31T23:59:59Z' }), ({ ics }) => {
      const url = URL.createObjectURL(new Blob([ics], { type: 'text/calendar' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = 'goodvibes-calendar.ics';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      onNotify('Exported all events of the calendar', 'success');
    });
  };

  return (
    <div className="gv-card">
      <div className="gv-row-between">
        <strong aria-live="polite">{stretch}{shown?.events ? ` (${events.length} event${events.length === 1 ? '' : 's'})` : ''}</strong>
        <div className="gv-row-wrap">
          <button type="button" className="gv-btn" aria-label="Month before" onClick={() => setMonthOffset((o) => o - 1)}>←</button>
          <button type="button" className="gv-btn" onClick={() => setMonthOffset(0)}>Today</button>
          <button type="button" className="gv-btn" aria-label="Month after" onClick={() => setMonthOffset((o) => o + 1)}>→</button>
          <button type="button" className={`gv-btn ${view === 'month' ? 'gv-btn-accent' : ''}`} onClick={() => setView('month')}>Month</button>
          <button type="button" className={`gv-btn ${view === 'agenda' ? 'gv-btn-accent' : ''}`} onClick={() => setView('agenda')}>Agenda</button>
          <button type="button" className="gv-btn" onClick={exportAll}>Export ICS</button>
        </div>
      </div>
      {view === 'month' && <MonthGrid first={first} events={events} />}
      <input
        className="gv-input"
        aria-label="RSVP attendee email"
        placeholder="RSVP attendee email (uses linked account or attendee email if blank)"
        value={rsvpEmail}
        onChange={(e) => setRsvpEmail(e.target.value)}
      />
      {shown?.problem !== undefined && <div className="gv-banner-warn" role="alert">The events could not be loaded: {shown.problem}</div>}
      {(!shown || (shown.events && events.length === 0)) && <div className="gv-muted" style={{ fontSize: 12 }}>{shown ? 'No events in this time.' : 'Loading…'}</div>}
      {events.slice(0, drawn).map((ev) => {
        const email = rsvpEmail.trim()
          || accounts.find((a) => a.id === ev.accountId)?.emailOrUser.trim()
          || accounts[0]?.emailOrUser.trim()
          || ownerEmail.trim()
          || ev.attendees?.[0]?.email.trim()
          || '';
        const answered = ev.attendees?.find((a) => a.email.toLowerCase() === email.toLowerCase())?.status;
        return (
          <div key={ev.id} className="gv-card">
            <div className="gv-row-between">
              <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                <strong style={ev.cancelled ? { textDecoration: 'line-through' } : undefined}>{ev.title}</strong>
                {ev.cancelled && <span className="gv-pill gv-pill-warn" style={{ marginLeft: 6 }}>Cancelled</span>}
                <div className="gv-muted" style={{ fontSize: 12 }}>{eventWhen(ev)}</div>
                {ev.location && <div style={{ fontSize: 12 }}>{ev.location}</div>}
                {ev.attendees && ev.attendees.length > 0 && (
                  <div className="gv-muted" style={{ fontSize: 11 }}>
                    Attendees: {ev.attendees.map((a) => `${a.email} (${a.status})`).join(', ')}
                  </div>
                )}
              </div>
              <div className="gv-row-wrap" style={{ gap: 4, alignItems: 'center' }}>
                {ANSWERS.map(([status, label]) => (
                  <button
                    key={status}
                    type="button"
                    className={`gv-btn ${answered === status ? 'gv-btn-accent' : ''}`}
                    aria-label={`RSVP ${label} for ${ev.title}`}
                    disabled={!email}
                    onClick={() => answer(ev, email, status, label)}
                  >
                    {label}
                  </button>
                ))}
                <button type="button" className="gv-icon-btn" title="Delete event" aria-label={`Delete ${ev.title}`} onClick={() => setToDelete(ev)}>
                  <Trash2 size={13} />
                </button>
              </div>
            </div>
            {ev.notes?.trim() && (
              <div style={{ fontSize: 12, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                <LongText text={ev.notes.trim()} chars={NOTES_CHARS} />
              </div>
            )}
          </div>
        );
      })}
      <ListEnd shown={drawn} hasMore={drawn < events.length} onMore={() => setDrawn((n) => n + LIST_PAGE_ROWS)} />
      <ConfirmDialog
        open={toDelete !== undefined}
        title={toDelete && repeats(toDelete) ? 'Delete Repeating Event?' : 'Delete Calendar Event?'}
        message={!toDelete
          ? ''
          : repeats(toDelete)
            ? `"${toDelete.title}" repeats. Delete only ${eventWhen(toDelete)}, or the whole series with all its dates?`
            : `Delete calendar event "${toDelete.title}"?`}
        alternative={toDelete && repeats(toDelete) ? { label: 'Delete This Date', onChoose: () => remove(toDelete, 'date') } : undefined}
        confirmLabel={toDelete && repeats(toDelete) ? 'Delete Whole Series' : 'Delete Event'}
        danger
        onCancel={() => setToDelete(undefined)}
        onConfirm={() => { if (toDelete) remove(toDelete, repeats(toDelete) ? 'series' : undefined); }}
      />
    </div>
  );
}
