import { useEffect, useMemo, useState } from 'react';
import { Brain, ChevronDown, ChevronRight } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { ToolActivitySummary } from '@goodvibes/contracts';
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

export function resolveProvenanceMemoryIds(options: {
  readonly explicitMemoryIds?: readonly string[] | undefined;
  readonly content: string;
  readonly tools?: readonly ToolActivitySummary[] | undefined;
  readonly toolDetails?: readonly string[] | undefined;
}): string[] {
  const seen = new Set<string>();
  for (const id of options.explicitMemoryIds ?? []) {
    if (id.trim()) seen.add(id.trim());
  }
  if (seen.size > 0) {
    return [...seen];
  }
  // Fall back to explicit citations in tool output/content only when no structured provenance metadata is present
  const parts: string[] = [options.content];
  for (const t of options.tools ?? []) {
    if (t.detail) parts.push(t.detail);
  }
  for (const d of options.toolDetails ?? []) {
    if (d) parts.push(d);
  }
  for (const id of extractMemoryIdsFromText(parts.join('\n'))) {
    seen.add(id);
  }
  return [...seen];
}

export function MemoryProvenanceChip(props: {
  readonly client: GoodVibesClient | null;
  readonly enabled: boolean;
  readonly content: string;
  readonly explicitMemoryIds?: readonly string[] | undefined;
  readonly tools?: readonly ToolActivitySummary[] | undefined;
  readonly toolDetails?: readonly string[] | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const { client, enabled, content, explicitMemoryIds, tools, toolDetails, onNotify } = props;
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [items, setItems] = useState<MemoryDetail[]>([]);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);

  const memoryIds = useMemo(
    () => resolveProvenanceMemoryIds({ explicitMemoryIds, content, tools, toolDetails }),
    [explicitMemoryIds, content, tools, toolDetails],
  );
  const memoryIdsKey = memoryIds.join(',');

  // Reset cached provenance details whenever the referenced memory IDs change
  useEffect(() => {
    setItems([]);
    setLoadedKey(null);
  }, [memoryIdsKey]);

  // Fetch details when expanded and not yet loaded for the current memoryIdsKey
  useEffect(() => {
    if (!open || !enabled || !client || memoryIds.length === 0 || loadedKey === memoryIdsKey) {
      return undefined;
    }
    let cancelled = false;
    setLoading(true);
    void Promise.all(
      memoryIds.slice(0, 8).map((id) =>
        client
          .call<{ record?: MemoryDetail | undefined }>('memory.get', { id })
          .then((r) => r.record ?? null)
          .catch(() => null),
      ),
    )
      .then((results) => {
        if (cancelled) return;
        setItems(results.filter((m): m is MemoryDetail => m !== null));
        setLoadedKey(memoryIdsKey);
      })
      .catch((err) => {
        if (!cancelled) onNotify(errMsg(err), 'error');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, enabled, client, memoryIds, memoryIdsKey, loadedKey, onNotify]);

  // Honest-absence contract: never render an empty/dead chip when no memories were injected/cited
  if (!enabled || memoryIds.length === 0) return null;

  return (
    <div className="gv-provenance-chip-wrap">
      <div className="gv-row">
        <button
          type="button"
          className="gv-pill active gv-memory-provenance-btn"
          style={{ cursor: 'pointer' }}
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <Brain size={11} />
          Memory provenance ({memoryIds.length} {memoryIds.length === 1 ? 'record' : 'records'})
          {open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
        </button>
      </div>
      {open && (
        <div className="gv-provenance-popover">
          {loading ? (
            <span className="gv-muted">Loading memory records…</span>
          ) : items.length === 0 ? (
            <span className="gv-muted">
              Referenced memory IDs ({memoryIds.join(', ')}) were not found in local memory store.
            </span>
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
