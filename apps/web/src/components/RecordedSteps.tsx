/** The replies and tool calls that were measured, with the time each of them took. */
import { nameOfProgram, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { SessionRecord } from '@goodvibes/contracts';
import { DRIVER_IDS } from '@goodvibes/contracts/programs';
import { isUpToDate, useListReading } from '../lib/use-readings.ts';
import { LoadMore } from './LoadMore.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';

interface Step {
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly startTimeMs: number;
  readonly endTimeMs: number;
  readonly status: 'ok' | 'error';
  readonly attributes: Readonly<Record<string, unknown>>;
}

function nameOf({ name, kind, attributes }: Step): string {
  if (kind === 'tool') return `Tool ${String(attributes['tool.name'] ?? name)}`;
  if (kind !== 'turn') return name;
  const program = DRIVER_IDS.find((id) => id === attributes['driver.id']);
  return `Reply${program ? ` with ${nameOfProgram(program)}` : ''}`;
}

const timeTaken = (ms: number): string => (ms < 1_000 ? `${Math.round(ms)} ms` : ms < 60_000 ? `${(ms / 1_000).toFixed(1)} s` : `${(ms / 60_000).toFixed(1)} min`);

export function RecordedSteps({ client, isConnected, sessions }: {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly sessions: readonly SessionRecord[];
}) {
  const { list, reading, load } = useListReading<Step>(client, isConnected, undefined, async (call, { limit, offset }) => {
    const { spans, total } = await call('observe.spans.list', { limit, offset }) as { readonly spans: readonly Step[]; readonly total: number };
    return { items: spans, total };
  });
  // The part above offers to switch measuring on.
  if (reading?.isOff) return null;
  return (
    <div className="gv-card gv-dest-stack" style={{ gap: 6 }}>
      <strong>Time that replies and tools took{list.total > 0 ? ` (${list.total})` : ''}</strong>
      <LoadStatusLine reading={reading} what="The times" onLoad={load} />
      {isUpToDate(reading) && list.total === 0 && <span className="gv-muted" style={{ fontSize: 12 }}>Nothing yet. Every reply and every tool call stands here once it is done.</span>}
      {list.items.length > 0 && (
        <div className="gv-long-list" style={{ maxHeight: 320, gap: 4, fontSize: 12 }}>
          {list.items.map((step) => {
            const chat = sessions.find(({ id }) => id === step.attributes['session.id']);
            const model = step.attributes['model'];
            return (
              <div key={step.id} className="gv-row-between" data-row={step.id} style={{ gap: 10, alignItems: 'baseline' }}>
                <span style={{ minWidth: 0 }}>
                  {nameOf(step)}
                  <span className="gv-muted">
                    {typeof model === 'string' && model ? `, ${model}` : ''}{chat ? `, in "${chat.title}"` : ''}, {new Date(step.startTimeMs).toLocaleString([], { dateStyle: 'short', timeStyle: 'medium' })}
                  </span>
                  {step.status === 'error' && <span className="gv-text-danger"> failed</span>}
                </span>
                <span style={{ whiteSpace: 'nowrap' }}>{timeTaken(step.endTimeMs - step.startTimeMs)}</span>
              </div>
            );
          })}
          <LoadMore shown={list.items.length} hasMore={list.hasMore} onMore={list.loadMore} />
        </div>
      )}
    </div>
  );
}
