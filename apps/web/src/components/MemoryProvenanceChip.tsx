import { useMemo, useState } from 'react';
import { Brain, ChevronDown, ChevronRight } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { errMsg } from '../lib/rpc-helpers.ts';

interface MemoryDetail {
  readonly id: string;
  readonly scope: string;
  readonly title: string;
  readonly content: string;
  readonly tags: readonly string[];
}

// Matches real mod-memory IDs (`mem_<id>`) as well as explicit `mem:<id>` / `memory:<id>` citations
const MEMORY_ID_RE = /\b(?:(mem_[a-zA-Z0-9_-]{4,64})|mem(?:ory)?:([a-zA-Z0-9_-]{4,64}))\b/g;

export function extractMemoryIdsFromText(text: string): string[] {
  const seen = new Set<string>();
  let match: RegExpExecArray | null;
  MEMORY_ID_RE.lastIndex = 0;
  while ((match = MEMORY_ID_RE.exec(text)) !== null) {
    const id = match[1] ?? match[2];
    if (id) seen.add(id);
  }
  return [...seen];
}

export function MemoryProvenanceChip(props: {
  readonly client: GoodVibesClient | null;
  readonly enabled: boolean;
  readonly content: string;
  readonly toolDetails?: readonly string[] | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const { client, enabled, content, toolDetails, onNotify } = props;
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [items, setItems] = useState<MemoryDetail[]>([]);
  const [loadedOnce, setLoadedOnce] = useState(false);

  const memoryIds = useMemo(() => {
    const combined = [content, ...(toolDetails ?? [])].join('\n');
    return extractMemoryIdsFromText(combined);
  }, [content, toolDetails]);

  if (!enabled) return null;

  const toggleOpen = async (): Promise<void> => {
    const nextOpen = !open;
    setOpen(nextOpen);
    if (!nextOpen || loadedOnce || memoryIds.length === 0 || !client) return;
    setLoading(true);
    try {
      const results = await Promise.all(
        memoryIds.slice(0, 8).map((id) =>
          client
            .call<{ record?: MemoryDetail | undefined }>('memory.get', { id })
            .then((r) => r.record ?? null)
            .catch(() => null),
        ),
      );
      setItems(results.filter((m): m is MemoryDetail => m !== null));
      setLoadedOnce(true);
    } catch (err) {
      onNotify(errMsg(err), 'error');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="gv-provenance-chip-wrap">
      <div className="gv-row">
        <button
          type="button"
          className={`gv-pill ${memoryIds.length > 0 ? 'active' : ''}`}
          style={{ cursor: 'pointer' }}
          onClick={() => void toggleOpen()}
        >
          <Brain size={11} />
          {memoryIds.length > 0
            ? `Memory provenance (${memoryIds.length} ref${memoryIds.length === 1 ? '' : 's'})`
            : 'Memory provenance (none cited)'}
          {open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
        </button>
      </div>
      {open && (
        <div className="gv-provenance-popover">
          {memoryIds.length === 0 ? (
            <span className="gv-muted">No durable memory records were cited in this turn.</span>
          ) : loading ? (
            <span className="gv-muted">Loading memory records…</span>
          ) : items.length === 0 ? (
            <span className="gv-muted">Referenced memory IDs ({memoryIds.join(', ')}) were not found in local memory store.</span>
          ) : (
            items.map((mem) => (
              <div key={mem.id} style={{ borderBottom: '1px solid var(--border)', paddingBottom: 6 }}>
                <div className="gv-row-between">
                  <strong>{mem.title}</strong>
                  <span className="gv-pill">{mem.scope}</span>
                </div>
                <div className="gv-muted">{mem.content}</div>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
