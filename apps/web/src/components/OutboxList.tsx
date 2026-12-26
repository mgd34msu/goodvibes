/**
 * What GoodVibes was to do and did not get done: what was cut off by a restart, so that nobody knows whether it was
 * done, or what failed at every try. The person says for each whether it is tried again.
 */
import { useEffect, useRef, useState } from 'react';
import type { GoodVibesClient, ProgramRpcCall } from '@goodvibes/client-runtime';
import { isRead, useReadings, type WhyRead } from '../lib/readings.ts';
import { useAct } from '../lib/use-act.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { ReadingLine } from './ReadingLine.tsx';

interface OutboxRow {
  readonly id: number;
  readonly kind: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly sessionId?: string | undefined;
  readonly attempts: number;
  readonly lastError?: string | undefined;
  readonly deadLetteredAt?: number | undefined;
}

interface OutboxPage {
  readonly rows: readonly OutboxRow[];
  readonly nextCursor?: string | undefined;
  readonly total: number;
}

const NOTHING: OutboxPage = { rows: [], total: 0 };
const PAGE_ROWS = 50;
const MOST_AT_ONCE = 200;

const LISTS = {
  'cut-off': {
    method: 'outbox.listUnknown',
    title: 'Cut off by a restart',
    what: 'The actions that were cut off',
    none: 'None. An action stands here when GoodVibes stopped in the middle of it, so that nobody knows whether it was done.',
  },
  failed: {
    method: 'daemon.outbox.deadLetters',
    title: 'Not delivered',
    what: 'The things that were not delivered',
    none: 'None. A message or another action stands here when it failed at every try.',
  },
} as const;

const NOT_AGAIN = 'It could not be started again: it is settled already, or its chat is closed, waiting or busy.';

const SMALL = { fontSize: 12 } as const;

function nameOf({ kind, payload }: OutboxRow): string {
  switch (kind) {
    case 'run_turn': return 'A reply';
    case 'turn.suspension.wakeup': return 'Going on with a reply that was waiting';
    case 'channels.outbound': return `A message to ${typeof payload['channelId'] === 'string' ? payload['channelId'] : 'a channel'}`;
    case 'push.notify': return `A notification to ${typeof payload['deviceName'] === 'string' ? payload['deviceName'] : 'a device'}`;
    case 'ci_watch.notify': return 'Acting on a failed check';
    case 'skills.curate': return 'Writing down a proposal for a skill';
    default: return kind;
  }
}

export function OutboxList({ list, client, call, isConnected, nameOfChat, onNotify }: {
  readonly list: keyof typeof LISTS;
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly isConnected: boolean;
  readonly nameOfChat?: ((sessionId: string) => string | undefined) | undefined;
  readonly onNotify: Notify;
}) {
  const { method, title, what, none } = LISTS[list];
  const [page, setPage] = useState<OutboxPage>(NOTHING);
  const shown = useRef(0);
  shown.current = page.rows.length;
  const { readings, read } = useReadings(client);
  const { act, isBusy } = useAct(client, onNotify, () => setPage(NOTHING));
  const reading = readings['list'];

  const load = (why?: WhyRead): Promise<void> => read<OutboxPage>(
    'list', method, { limit: Math.min(MOST_AT_ONCE, Math.max(PAGE_ROWS, shown.current)) }, setPage, why,
  );
  const loadMore = (cursor: string): Promise<void> => read<OutboxPage>('list', method, { limit: PAGE_ROWS, cursor }, (next) => {
    setPage(({ rows }) => {
      const known = new Set(rows.map(({ id }) => id));
      return { ...next, rows: [...rows, ...next.rows.filter(({ id }) => !known.has(id))] };
    });
  }, { isByPerson: true });

  useEffect(() => {
    if (isConnected) void load();
  }, [client, isConnected]);

  const settle = ({ id }: OutboxRow, settleMethod: string, params: Readonly<Record<string, unknown>>, said: string): void => {
    void act(async () => {
      const { ok } = await call(settleMethod, { id, ...params }) as { readonly ok: boolean };
      if (!ok) {
        void load();
        throw new Error(NOT_AGAIN);
      }
      setPage((before) => ({ ...before, rows: before.rows.filter((row) => row.id !== id), total: before.total - 1 }));
      return said;
    });
  };

  // Whoever may not see this has nothing to do here either.
  if (reading?.isRefused) return null;
  return (
    <div className="gv-card" data-testid={`outbox-${list}`}>
      <strong>{title}{page.total > 0 ? ` (${page.total})` : ''}</strong>
      <ReadingLine reading={reading} what={what} onLoad={() => void load({ isByPerson: true })} />
      {isRead(reading) && page.rows.length === 0 && !page.nextCursor && <div className="gv-muted" style={SMALL}>{none}</div>}
      {page.rows.length > 0 && (
        <div className="gv-long-list">
          {page.rows.map((row) => {
            const { id, payload, sessionId, attempts, lastError, deadLetteredAt } = row;
            const chat = sessionId ? nameOfChat?.(sessionId) : undefined;
            const text = payload['text'];
            const about = [
              ...(chat ? [`in "${chat}"`] : []),
              ...(deadLetteredAt ? [`given up ${new Date(deadLetteredAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`] : []),
              `tried ${attempts === 1 ? 'once' : `${attempts} times`}`,
            ].join(', ');
            const name = nameOf(row);
            return (
              <div key={id} className="gv-row-between" style={{ ...SMALL, flexWrap: 'wrap' }}>
                <div style={{ minWidth: 0, flex: '1 1 220px' }}>
                  <strong>{name}</strong> <span className="gv-muted">{about}</span>
                  {typeof text === 'string' && <div style={{ whiteSpace: 'pre-wrap' }}>{text}</div>}
                  {lastError && <div className="gv-text-danger">{lastError}</div>}
                </div>
                <div className="gv-row" style={{ gap: 6 }}>
                  {list === 'failed' ? (
                    <button
                      type="button"
                      className="gv-btn"
                      disabled={isBusy || !isConnected}
                      aria-label={`Try again: ${name}`}
                      onClick={() => settle(row, 'daemon.outbox.requeue', {}, 'It is being tried again.')}
                    >
                      Try it again
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="gv-btn"
                        disabled={isBusy || !isConnected}
                        aria-label={`Do it again: ${name}`}
                        onClick={() => settle(row, 'outbox.resolveUnknown', { resolution: 'requeue' }, 'It is being done again.')}
                      >
                        Do it again
                      </button>
                      <button
                        type="button"
                        className="gv-btn"
                        disabled={isBusy || !isConnected}
                        aria-label={`Leave it: ${name}`}
                        onClick={() => settle(row, 'outbox.resolveUnknown', { resolution: 'abandon' }, 'It is left as it was.')}
                      >
                        Leave it
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
      {page.nextCursor && (
        <button type="button" className="gv-btn" disabled={!isConnected} onClick={() => void loadMore(page.nextCursor!)}>
          Show more
        </button>
      )}
    </div>
  );
}
