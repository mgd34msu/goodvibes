/** The form for a calendar event, a new one or one that is changed. */
import { useId, useRef, useState, type RefObject } from 'react';
import {
  addEvent, changeEvent, draftProblem, eventDraft, eventRepeats, repeatProblem, withStart, type CalendarEvent, type EventDraft, type GoodVibesClient,
} from '@goodvibes/client-runtime';
import type { Asker } from '../lib/sequential-passkey.ts';
import { usePlaceState } from '../lib/page-state.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { WARNING } from './FormField.tsx';

export function EventForm({ client, changes, event, unsaved, onNotify, onSaved, onCancel }: {
  readonly client: GoodVibesClient | null;
  /** Gives the client for changes, whose answers bring what the page shows after them. */
  readonly changes: RefObject<(from: Asker) => Asker>;
  /** The event that is changed. */
  readonly event?: CalendarEvent | undefined;
  /** Keeps what is typed while the form is not shown. */
  readonly unsaved?: RefObject<EventDraft | undefined> | undefined;
  readonly onNotify: Notify;
  /** The event is changed, and nothing was typed since. */
  readonly onSaved?: (() => void) | undefined;
  readonly onCancel?: (() => void) | undefined;
}) {
  const [draft, setDraftState] = useState(() => unsaved?.current ?? eventDraft(event));
  const [scope, setScope] = usePlaceState<'date' | 'series'>(`calendar.scope ${event?.id}`, 'date');
  const [isSaving, setIsSaving] = useState(false);
  const latest = useRef(draft);
  latest.current = draft;
  const { run } = useClientCalls(client, onNotify, () => setIsSaving(false));
  const id = useId();
  const problem = draftProblem(draft);
  const timeType = draft.allDay ? 'date' : 'datetime-local';
  const setDraft = (next: EventDraft): void => {
    if (unsaved) unsaved.current = next;
    setDraftState(next);
  };
  const shown = (time: string): string => (draft.allDay ? time.slice(0, 10) : time);
  /** A date field gives no time, so the draft keeps the one it had. */
  const typed = (time: string, was: string): string => (draft.allDay && time ? `${time}T${was.slice(11) || '09:00'}` : time);

  const save = async (): Promise<void> => {
    setIsSaving(true);
    const isSaved = await run(
      (c) => (event ? changeEvent(changes.current(c), event, draft, eventRepeats(event) ? scope : undefined) : addEvent(changes.current(c), draft)),
      () => {
        onNotify(event ? `Changed ${draft.title.trim()}` : 'Created calendar event', 'success');
        if (event || latest.current !== draft) return;
        setDraft(eventDraft());
        if (unsaved) unsaved.current = undefined;
      },
    );
    setIsSaving(false);
    // The form of an event closes then. With something typed since, it stays.
    if (isSaved && latest.current === draft) onSaved?.();
  };

  return (
    <>
      <input
        className="gv-input"
        placeholder="Event title"
        aria-label="Event title"
        value={draft.title}
        onChange={(e) => setDraft({ ...draft, title: e.target.value })}
      />
      <label className="gv-row-wrap" style={{ gap: 6, alignItems: 'center', fontSize: 12 }}>
        <input type="checkbox" checked={draft.allDay} onChange={(e) => setDraft({ ...draft, allDay: e.target.checked })} />
        All day
      </label>
      <label htmlFor={`${id}-start`} style={{ fontSize: 12 }}>{draft.allDay ? 'First day' : 'Starts'}</label>
      <input
        id={`${id}-start`}
        className="gv-input"
        type={timeType}
        value={shown(draft.start)}
        onChange={(e) => setDraft(withStart(draft, typed(e.target.value, draft.start)))}
      />
      <label htmlFor={`${id}-end`} style={{ fontSize: 12 }}>{draft.allDay ? 'Last day' : 'Ends'}</label>
      <input
        id={`${id}-end`}
        className="gv-input"
        type={timeType}
        value={shown(draft.end)}
        onChange={(e) => setDraft({ ...draft, end: typed(e.target.value, draft.end) })}
      />
      <input
        className="gv-input"
        placeholder="Place"
        aria-label="Place"
        value={draft.location}
        onChange={(e) => setDraft({ ...draft, location: e.target.value })}
      />
      <textarea
        className="gv-input"
        rows={3}
        placeholder="Notes"
        aria-label="Notes"
        value={draft.notes}
        onChange={(e) => setDraft({ ...draft, notes: e.target.value })}
      />
      {event && eventRepeats(event) && (
        <select className="gv-input" aria-label="What changes" value={scope} onChange={(e) => setScope(e.target.value === 'series' ? 'series' : 'date')}>
          <option value="date">Change only this date</option>
          <option value="series">Change the whole series</option>
        </select>
      )}
      {event && repeatProblem(event) && <div style={{ ...WARNING, overflowWrap: 'anywhere' }}>{repeatProblem(event)}</div>}
      {problem && draft.title.trim() && <div className="gv-muted" style={{ fontSize: 12 }} role="status">{problem}.</div>}
      <div className="gv-row-wrap">
        <button type="button" className="gv-btn gv-btn-accent" disabled={problem !== undefined || isSaving} onClick={() => void save()}>
          {event ? 'Save' : 'Add Event'}
        </button>
        {onCancel && <button type="button" className="gv-btn" onClick={onCancel}>Cancel</button>}
      </div>
    </>
  );
}
