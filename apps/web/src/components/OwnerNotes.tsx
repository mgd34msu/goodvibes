/** The notes about the person: a new one, and all there are, page by page. */
import { memo } from 'react';
import {
  addOwnerNote, deleteOwnerNote, NOTE_ABOUT, NOTE_TOLD, undoOwnerNoteChange, type GoodVibesClient, type OwnerNote, type OwnerNoteDraft,
  type ProgramRpcCall,
} from '@goodvibes/client-runtime';
import { firstChars } from '@goodvibes/contracts';
import type { OwnChanges } from '../lib/optimistic-changes.ts';
import { usePlaceState } from '../lib/page-state.ts';
import { countOf, isUpToDate, type ListReading } from '../lib/use-readings.ts';
import { emptiedSince } from '../lib/form-reset.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { useStableCallback } from '../lib/use-paged-list.ts';
import { Field } from './FormField.tsx';
import { LoadMore } from './LoadMore.tsx';
import { VirtualList } from './VirtualList.tsx';
import { ExpandableText } from './ExpandableText.tsx';

/** A note that is longer is folded, so that the older ones stay within reach. */
const NOTE_CHARS = 1_500;
/** What is read out of a note for its button. */
const NAME_CHARS = 100;
const NEW_NOTE: OwnerNoteDraft = { section: 'preferences', text: '', disclosure: 'auto' };

const callOf = (client: GoodVibesClient): ProgramRpcCall => (method, params, options) => client.call(method, params, options);

const NoteRow = memo(function NoteRow({ note, onDelete }: { readonly note: OwnerNote; readonly onDelete: (note: OwnerNote) => void }) {
  return (
    <div className="gv-row-between" data-row={note.id} style={{ fontSize: 12, gap: 6 }}>
      <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
        <span className="gv-pill">{NOTE_ABOUT[note.section]}</span>{' '}
        <span className="gv-pill">{note.disclosure === 'open' ? 'the agent is told' : 'the agent is not told'}</span>{' '}
        <span><ExpandableText id={`note ${note.id}`} text={note.text} chars={NOTE_CHARS} /></span>
      </div>
      <button
        type="button" className="gv-btn" style={{ flex: 'none' }}
        aria-label={`Delete note ${firstChars(note.text, NAME_CHARS)}`} onClick={() => onDelete(note)}
      >
        Delete
      </button>
    </div>
  );
});

export function OwnerNotes({ client, notes: { list, reading }, own, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly notes: ListReading<OwnerNote>;
  readonly own: OwnChanges;
  readonly onNotify: Notify;
}) {
  const [typed, setTyped] = usePlaceState('typed.personal.note', NEW_NOTE);
  const { run } = useClientCalls(client, onNotify, () => change({ text: '' }));
  const change = (changed: Partial<OwnerNoteDraft>): void => setTyped((now) => ({ ...now, ...changed }));
  const isAddress = typed.section === 'addresses';

  const add = async (): Promise<void> => {
    const emptied = emptiedSince();
    await run((c) => own.change(() => addOwnerNote(callOf(c), typed), () => ({ profile: 1 })), ({ note, said }) => {
      setTyped((now) => ({ ...now, text: emptied(typed.text)(now.text) }));
      list.change((all) => [note, ...all.filter(({ id }) => id !== note.id)]);
      onNotify(said, 'success');
    });
  };
  const remove = useStableCallback((note: OwnerNote) => void run((c) => own.change(() => deleteOwnerNote(callOf(c), note.id), () => ({ profile: 1 })), () => {
    list.change((all) => all.filter(({ id }) => id !== note.id));
    onNotify('Deleted the note', 'info');
  }));
  const undo = async (): Promise<void> => {
    await run((c) => own.change(() => undoOwnerNoteChange(callOf(c)), ({ note }): { profile?: number } => (note ? { profile: 1 } : {})), ({ note, isBack, said }) => {
      if (note) {
        list.change((all) => {
          const others = all.filter(({ id }) => id !== note.id);
          const at = isBack ? others.findIndex(({ createdAt }) => createdAt < note.createdAt) : -1;
          // One that is older than all rows shown comes with the next ones
          if (at < 0) return isBack && !list.hasMore ? [...others, note] : others;
          return [...others.slice(0, at), note, ...others.slice(at)];
        });
      }
      onNotify(said, 'info');
    });
  };

  return (
    <div className="gv-card" data-testid="owner-notes-panel">
      <div className="gv-row-between">
        <strong>Notes About You{countOf(reading?.isShown ? list.total : 0)}</strong>
        <button type="button" className="gv-btn" onClick={() => void undo()}>Undo Last Change</button>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 8, fontSize: 12 }}>
        <Field label="The note is about">
          <select
            className="gv-select"
            aria-label="What the note is about"
            value={typed.section}
            onChange={(e) => change({ section: e.target.value as OwnerNoteDraft['section'] })}
          >
            {Object.entries(NOTE_ABOUT).map(([id, about]) => <option key={id} value={id}>{about}</option>)}
          </select>
        </Field>
        <Field label="Tell the agent">
          <select
            className="gv-select"
            aria-label="Whether the agent is told"
            disabled={isAddress}
            value={isAddress ? 'closed' : typed.disclosure}
            onChange={(e) => change({ disclosure: e.target.value as OwnerNoteDraft['disclosure'] })}
          >
            {Object.entries(NOTE_TOLD).map(([id, when]) => <option key={id} value={id}>{when}</option>)}
          </select>
        </Field>
      </div>
      <div className="gv-row" style={{ gap: 6 }}>
        <input
          className="gv-input"
          style={{ flex: 1 }}
          aria-label="Note"
          placeholder="Something about you"
          value={typed.text}
          onChange={(e) => change({ text: e.target.value })}
        />
        <button type="button" className="gv-btn gv-btn-accent" disabled={!typed.text.trim()} onClick={() => void add()}>
          Add Note
        </button>
      </div>
      {isUpToDate(reading) && list.total === 0 && (
        <div className="gv-muted" style={{ fontSize: 12 }}>There are no notes yet.</div>
      )}
      <VirtualList rows={list.items}>{(note) => <NoteRow note={note} onDelete={remove} />}</VirtualList>
      <LoadMore shown={list.items.length} hasMore={list.hasMore} onMore={list.loadMore} />
    </div>
  );
}
