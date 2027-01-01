/** A journal of the person's days: a new check-in, and all there are, page by page. */
import { memo, useState } from 'react';
import { Trash2 } from 'lucide-react';
import {
  checkInTime, deleteCheckIn, loadCheckIns, saveCheckIn, type CheckIn, type CheckInDraft, type GoodVibesClient, type ProgramRpcCall,
} from '@goodvibes/client-runtime';
import type { OwnChanges } from '../lib/optimistic-changes.ts';
import { usePlaceState } from '../lib/page-state.ts';
import { countOf, isUpToDate, useListReading, useModuleOff } from '../lib/use-readings.ts';
import { emptiedSince } from '../lib/form-reset.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { useStableCallback } from '../lib/use-paged-list.ts';
import { LoadMore } from './LoadMore.tsx';
import { VirtualList } from './VirtualList.tsx';
import { ExpandableText } from './ExpandableText.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';

/** A note that is longer is folded, so that the older ones stay within reach. */
const NOTE_CHARS = 1_500;
const MOOD_CHARS = 100;
const NEW_CHECK_IN: CheckInDraft = { mood: 'focused', note: '' };

const callOf = (client: GoodVibesClient): ProgramRpcCall => (method, params, options) => client.call(method, params, options);

const CheckInRow = memo(function CheckInRow({ checkIn, onDelete }: {
  readonly checkIn: CheckIn;
  readonly onDelete: (checkIn: CheckIn) => void;
}) {
  const time = checkInTime(checkIn);
  return (
    <div className="gv-card" data-row={checkIn.id}>
      <div className="gv-row-between">
        <span className="gv-pill" style={{ whiteSpace: 'normal', overflowWrap: 'anywhere', borderRadius: 'var(--radius-md)' }}>
          <span><ExpandableText id={`mood ${checkIn.id}`} text={checkIn.mood ?? 'note'} chars={MOOD_CHARS} /></span>
        </span>
        <div className="gv-row" style={{ flex: 'none' }}>
          <span className="gv-muted" style={{ fontSize: 11 }}>{time}</span>
          <button type="button" className="gv-icon-btn" title="Delete check-in" aria-label={`Delete the check-in of ${time}`} onClick={() => onDelete(checkIn)}>
            <Trash2 size={12} />
          </button>
        </div>
      </div>
      <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}><ExpandableText id={`check-in ${checkIn.id}`} text={checkIn.note} chars={NOTE_CHARS} /></div>
    </div>
  );
});

export function CheckInsPage({ client, isConnected, changes, own, onNotify, onModuleOff }: {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  /** Another number whenever a check-in came or went. */
  readonly changes: number | undefined;
  readonly own: OwnChanges;
  readonly onNotify: Notify;
  readonly onModuleOff: () => void;
}) {
  const [typed, setTyped] = usePlaceState('typed.checkIn', NEW_CHECK_IN);
  const [leaving, setLeaving] = useState<CheckIn>();
  const { list, reading, load } = useListReading<CheckIn>(client, isConnected, changes, loadCheckIns, false, () => own.isAllShown('checkins'));
  const { run } = useClientCalls(client, onNotify, () => setLeaving(undefined));
  useModuleOff(reading, onModuleOff);

  const save = async (): Promise<void> => {
    const emptied = emptiedSince();
    await run((c) => own.change(() => saveCheckIn(callOf(c), typed), () => ({ checkins: 1 })), (saved) => {
      setTyped((now) => ({ ...now, note: emptied(typed.note)(now.note) }));
      list.change((all) => [saved, ...all.filter(({ id }) => id !== saved.id)]);
      onNotify('Saved the check-in', 'success');
    });
  };
  const remove = async (checkIn: CheckIn): Promise<void> => {
    await run((c) => own.change(() => deleteCheckIn(callOf(c), checkIn), (isDeleted): { checkins?: number } => (isDeleted ? { checkins: 1 } : {})), () => {
      list.change((all) => all.filter(({ id }) => id !== checkIn.id));
    });
  };
  const askToDelete = useStableCallback((checkIn: CheckIn) => setLeaving(checkIn));

  return (
    <>
      <LoadStatusLine reading={reading} what="The check-ins" onLoad={load} />
      <div className="gv-dest-grid">
        <div className="gv-card">
          <strong>How Are You Today?</strong>
          <input
            className="gv-input" aria-label="Mood" placeholder="Mood, such as rested or tired"
            value={typed.mood} onChange={(e) => setTyped({ ...typed, mood: e.target.value })}
          />
          <textarea
            className="gv-input" rows={3} aria-label="Note" placeholder="What today is about"
            value={typed.note} onChange={(e) => setTyped({ ...typed, note: e.target.value })}
          />
          <button type="button" className="gv-btn gv-btn-accent" disabled={!typed.note.trim()} onClick={() => void save()}>Save Check-In</button>
        </div>
        <div className="gv-card">
          <strong>Your Check-Ins{countOf(reading?.isShown ? list.total : 0)}</strong>
          {isUpToDate(reading) && list.total === 0 && <div className="gv-muted" role="status">No check-ins saved yet.</div>}
          <VirtualList rows={list.items}>{(checkIn) => <CheckInRow checkIn={checkIn} onDelete={askToDelete} />}</VirtualList>
          <LoadMore shown={list.items.length} hasMore={list.hasMore} onMore={list.loadMore} />
        </div>
      </div>
      {leaving && (
        <ConfirmDialog
          open
          danger
          title="Delete Check-In?"
          message={`Delete the check-in of ${checkInTime(leaving)} for good?`}
          confirmLabel="Delete"
          onCancel={() => setLeaving(undefined)}
          onConfirm={() => {
            setLeaving(undefined);
            void remove(leaving);
          }}
        />
      )}
    </>
  );
}
