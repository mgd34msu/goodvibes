/** What a trigger does right now, with a way to stop it, and what it did before. */
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { isFailedFiring, triggerFiringNote, triggerFiringText, type ListedTrigger, type TriggerFiring } from '@goodvibes/contracts/triggers';
import { WithFullRights } from '../lib/rights.ts';
import { isRead, isUpToDate, useListReading } from '../lib/use-readings.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { LoadMore } from './LoadMore.tsx';
import { ExpandableText } from './ExpandableText.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';

const NOTE_CHARS = 400;

interface Shown {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly trigger: ListedTrigger;
  /** Another number whenever a trigger did something. */
  readonly changes: number | undefined;
}

/** All it did, the newest first. */
function TriggerHistory({ client, isConnected, trigger: { id }, changes }: Shown) {
  const { list: firings, reading, load } = useListReading<TriggerFiring>(client, isConnected, changes, async (call, { limit, offset }) => {
    // A service up to 4.4.0 gives no total and always the newest
    const { firings: items, total } = await call('triggers.firings', { triggerId: id, limit, offset }) as { firings: TriggerFiring[]; total?: number };
    return { items: offset > 0 && total === undefined ? [] : items, total: total ?? items.length };
  }, true);

  return (
    <>
      <LoadStatusLine reading={reading} what="What it did" onLoad={() => void load()} />
      {(firings.total === 0 ? isUpToDate(reading) : isRead(reading)) && (
        <div className="gv-muted" style={{ fontSize: 12 }}>{firings.total === 0 ? 'It has not run yet.' : firings.total === 1 ? '1 run' : `${firings.total} runs`}</div>
      )}
      <div className="gv-long-list" style={{ maxHeight: 360 }}>
        {firings.items.map((firing) => (
          <div key={firing.id} data-row={firing.id} style={{ fontSize: 12 }}>
            <div className="gv-row-between">
              <span>{new Date(firing.firedAt).toLocaleString()}</span>
              <span className={`gv-pill ${isFailedFiring(firing) ? 'gv-pill-warn' : ''}`}>{triggerFiringText(firing.status)}</span>
            </div>
            <div className="gv-muted" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}><ExpandableText id={`firing ${firing.id}`} text={triggerFiringNote(firing)} chars={NOTE_CHARS} /></div>
          </div>
        ))}
        <LoadMore shown={firings.items.length} hasMore={firings.hasMore} onMore={firings.loadMore} />
      </div>
    </>
  );
}

export function TriggerRuns({ isOpen, onOpen, onNotify, ...shown }: Shown & {
  /** The history is shown. */
  readonly isOpen: boolean;
  readonly onOpen: (isOpen: boolean) => void;
  readonly onNotify: Notify;
}) {
  const { client, trigger: { id, name, running = [], waiting = 0 } } = shown;
  const { run } = useClientCalls(client, onNotify);
  return (
    <>
      {running.map((command) => (
        <div key={command.id} className="gv-row-between" style={{ fontSize: 12 }}>
          <span>Its command runs since {new Date(command.startedAt).toLocaleString()}</span>
          <WithFullRights>
            <button type="button" className="gv-btn" aria-label={`Stop the command of ${name}`} onClick={() => void run((c) => c.call('triggers.stop', { id: command.id }))}>
              Stop
            </button>
          </WithFullRights>
        </div>
      ))}
      {waiting > 0 && (
        <div className="gv-row-between" style={{ fontSize: 12 }}>
          <span>{waiting === 1 ? '1 run waits' : `${waiting} runs wait`} for a free place</span>
          <WithFullRights>
            <button type="button" className="gv-btn" aria-label={`Do not run what waits for ${name}`} onClick={() => void run((c) => c.call('triggers.takeOutWaiting', { triggerId: id }))}>
              Do Not Run
            </button>
          </WithFullRights>
        </div>
      )}
      <button type="button" className="gv-btn" style={{ alignSelf: 'flex-start' }} aria-expanded={isOpen} aria-label={`History of ${name}`} onClick={() => onOpen(!isOpen)}>
        {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />} History
      </button>
      {isOpen && <TriggerHistory {...shown} />}
    </>
  );
}
