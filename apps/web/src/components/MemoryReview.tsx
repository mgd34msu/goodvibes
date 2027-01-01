/** The memories the user may want to look at, each with the reason: kept as it is, or deleted. */
import { memo } from 'react';
import { Check, Trash2 } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { useListReading } from '../lib/use-readings.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { ExpandableText } from './ExpandableText.tsx';
import type { MemoryItem } from './LibraryLists.tsx';
import { LoadMore } from './LoadMore.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';

export const MemoryReview = memo(function MemoryReview({ client, isConnected, changes, onDelete, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  /** Another number whenever the memories changed. */
  readonly changes?: number | undefined;
  readonly onDelete: (memory: MemoryItem) => void;
  readonly onNotify: Notify;
}) {
  const { list, reading, load } = useListReading<MemoryItem & { readonly toReview: string }>(client, isConnected, changes, async (call, page) => {
    const { memories, total } = await call('memory.list', { ...page, toReview: true }) as { readonly memories: readonly (MemoryItem & { readonly toReview: string })[]; readonly total: number };
    return { items: memories, total };
  });
  const { run } = useClientCalls(client, onNotify, () => {});
  if (list.total === 0 && reading?.problem === undefined) return null;
  return (
    <div className="gv-card">
      <strong>To Review ({list.total})</strong>
      <LoadStatusLine reading={reading} what="The memories to review" onLoad={load} />
      <div className="gv-long-list">
        {list.items.map((memory) => (
          <div key={memory.id} className="gv-card" data-row={memory.id}>
            <strong style={{ overflowWrap: 'anywhere' }}>{memory.title}</strong>
            <div style={{ fontSize: 12 }}>{memory.toReview}</div>
            <div className="gv-muted" style={{ fontSize: 13, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
              <ExpandableText id={`memory to review ${memory.id}`} text={memory.content} chars={400} />
            </div>
            <div className="gv-row">
              <button type="button" className="gv-btn gv-btn-accent" aria-label={`Keep ${memory.title}`} onClick={() => void run((c) => c.call('memory.keep', { id: memory.id }))}>
                <Check size={13} /> Keep
              </button>
              <button type="button" className="gv-btn" aria-label={`Delete ${memory.title}`} onClick={() => onDelete(memory)}>
                <Trash2 size={13} /> Delete
              </button>
            </div>
          </div>
        ))}
        <LoadMore shown={list.items.length} hasMore={list.hasMore} onMore={list.loadMore} />
      </div>
    </div>
  );
});
