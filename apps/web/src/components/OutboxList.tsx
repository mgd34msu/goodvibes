/** One of the lists of what GoodVibes was to do and did not get done. */
import { useEffect, useRef, useState } from 'react';
import type { GoodVibesClient, ProgramRpcCall } from '@goodvibes/client-runtime';
import {
  OUTBOX_ACTIONS,
  OUTBOX_LISTS,
  OUTBOX_NOT_AGAIN,
  OUTBOX_ROWS_AT_ONCE,
  outboxRowAbout,
  outboxRowName,
  outboxRowText,
  settleOutboxRow,
  type OutboxAction,
  type OutboxListName,
  type OutboxPage,
  type OutboxRow,
} from '@goodvibes/client-runtime/outbox';
import { useFollowing } from '../lib/use-live-reading.ts';
import { isUpToDate, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { useAct } from '../lib/use-action.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { LoadStatusLine } from './LoadStatusLine.tsx';

const NOTHING: OutboxPage = { rows: [], total: 0 };
const PAGE_ROWS = 50;

const SMALL = { fontSize: 12 } as const;

export function OutboxList({ list, changes, client, call, isConnected, nameOfChat, onNotify }: {
  readonly list: OutboxListName;
  /** Another one after each change of these lists in the service. */
  readonly changes: number | undefined;
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly isConnected: boolean;
  readonly nameOfChat?: ((sessionId: string) => string | undefined) | undefined;
  readonly onNotify: Notify;
}) {
  const { method, title, what, none } = OUTBOX_LISTS[list];
  const [page, setPage] = useState<OutboxPage>(NOTHING);
  const shown = useRef(0);
  shown.current = page.rows.length;
  const { readings, read } = useReadings(client);
  const { act, isBusy } = useAct(client, onNotify, () => setPage(NOTHING));
  const reading = readings['list'];

  const load = (why?: WhyRead): Promise<void> => read<OutboxPage>(
    'list', method, { limit: Math.min(OUTBOX_ROWS_AT_ONCE, Math.max(PAGE_ROWS, shown.current)) }, setPage, why,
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
  useFollowing(String(changes), { isShown: isConnected, isHeld: isBusy }, () => load({ isChanged: true }));

  const settle = (row: OutboxRow, action: OutboxAction): void => {
    void act(async () => {
      if (!await settleOutboxRow(call, row, action)) {
        void load();
        throw new Error(OUTBOX_NOT_AGAIN);
      }
      setPage((before) => ({ ...before, rows: before.rows.filter(({ id }) => id !== row.id), total: before.total - 1 }));
      return action.said;
    });
  };

  // Whoever may not see this has nothing to do here either.
  if (reading?.isRefused) return null;
  return (
    <div className="gv-card" data-testid={`outbox-${list}`}>
      <strong>{title}{page.total > 0 ? ` (${page.total})` : ''}</strong>
      <LoadStatusLine reading={reading} what={what} onLoad={() => void load({ isByPerson: true })} />
      {isUpToDate(reading) && page.rows.length === 0 && !page.nextCursor && <div className="gv-muted" style={SMALL}>{none}</div>}
      {page.rows.length > 0 && (
        <div className="gv-long-list">
          {page.rows.map((row) => {
            const { id, sessionId, lastError } = row;
            const text = outboxRowText(row);
            const name = outboxRowName(row);
            return (
              <div key={id} className="gv-row-between" data-row={id} style={{ ...SMALL, flexWrap: 'wrap' }}>
                <div style={{ minWidth: 0, flex: '1 1 220px' }}>
                  <strong>{name}</strong> <span className="gv-muted">{outboxRowAbout(row, sessionId ? nameOfChat?.(sessionId) : undefined)}</span>
                  {text !== undefined && <div style={{ whiteSpace: 'pre-wrap' }}>{text}</div>}
                  {lastError && <div className="gv-text-danger">{lastError}</div>}
                </div>
                <div className="gv-row" style={{ gap: 6 }}>
                  {OUTBOX_ACTIONS[list].map((action) => (
                    <button
                      key={action.label}
                      type="button"
                      className="gv-btn"
                      disabled={isBusy || !isConnected}
                      aria-label={`${action.label}: ${name}`}
                      onClick={() => settle(row, action)}
                    >
                      {action.label}
                    </button>
                  ))}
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
