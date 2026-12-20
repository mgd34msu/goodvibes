import { memo, useEffect, useMemo, useState } from 'react';
import { BookOpen, Brain, ChevronDown, ChevronRight, GitBranch } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { MessageRecord, ToolActivitySummary } from '@goodvibes/contracts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';

interface MemoryDetail {
  readonly id: string;
  readonly scope: string;
  readonly title: string;
  readonly content: string;
  readonly tags: readonly string[];
}

export interface KnowledgeEdgeProvenanceView {
  readonly edgeId: string;
  readonly fromNodeId: string;
  readonly toNodeId: string;
  readonly seedNodeId: string;
  readonly relation: string;
  readonly direction: 'outgoing' | 'incoming';
}

export interface InjectedMemoryProvenanceView {
  readonly id: string;
  readonly title: string;
  readonly scope: 'global' | 'project' | 'session';
  readonly scopeId?: string | undefined;
  readonly cls: string;
  readonly trustTier: 'owner' | 'external-agent';
  readonly reviewState: string;
  readonly score: number;
  readonly relevance: number;
  readonly writtenBy?: string | undefined;
}

export interface InjectedKnowledgeNodeProvenanceView {
  readonly id: string;
  readonly title: string;
  readonly space: string;
  readonly slug: string;
  readonly revision: number;
  readonly trustTier: 'owner' | 'external-agent';
  readonly score: number;
  readonly relevance: number;
  readonly writtenBy?: string | undefined;
  readonly viaEdge?: KnowledgeEdgeProvenanceView | undefined;
}

export interface TurnInjectionProvenanceRecord {
  readonly sessionId: string;
  readonly turnId?: string | undefined;
  readonly timestamp: number;
  readonly scopeSelected: 'workspace' | 'global' | 'both' | 'none';
  readonly estimatedTokens: number;
  readonly budgetTokens: number;
  readonly truncated: boolean;
  readonly injectedIds: readonly string[];
  readonly memoryIds: readonly string[];
  readonly nodeIds: readonly string[];
  readonly injectedMemories: readonly InjectedMemoryProvenanceView[];
  readonly injectedNodes: readonly InjectedKnowledgeNodeProvenanceView[];
  readonly untrustedOrigins: readonly string[];
}

export interface TurnInjectionsRpcResponse {
  readonly sessionId?: string | undefined;
  readonly injections?: readonly TurnInjectionProvenanceRecord[] | undefined;
}

export interface ResolvedTurnProvenance {
  readonly mode: 'structured' | 'legacy' | 'empty';
  readonly memories: readonly InjectedMemoryProvenanceView[];
  readonly nodes: readonly InjectedKnowledgeNodeProvenanceView[];
  readonly fallbackMemoryIds: readonly string[];
  readonly totalCount: number;
}

const INLINE_CHIP_LIMIT = 8;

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

export function formatViaEdgeBadge(viaEdge: KnowledgeEdgeProvenanceView): string {
  const arrow = viaEdge.direction === 'incoming' ? '←' : '→';
  const relation = viaEdge.relation.trim() || 'related';
  return `1-hop ${arrow} ${relation}`;
}

export function resolveTurnProvenance(options: {
  readonly turnInjection?: TurnInjectionProvenanceRecord | undefined;
  readonly injectedMemories?: readonly InjectedMemoryProvenanceView[] | undefined;
  readonly injectedNodes?: readonly InjectedKnowledgeNodeProvenanceView[] | undefined;
  readonly explicitMemoryIds?: readonly string[] | undefined;
  readonly content: string;
  readonly tools?: readonly ToolActivitySummary[] | undefined;
  readonly toolDetails?: readonly string[] | undefined;
}): ResolvedTurnProvenance {
  const rawMemories = options.injectedMemories ?? options.turnInjection?.injectedMemories ?? [];
  const rawNodes = options.injectedNodes ?? options.turnInjection?.injectedNodes ?? [];

  const memories: InjectedMemoryProvenanceView[] = [];
  const seenMemIds = new Set<string>();
  for (const mem of rawMemories) {
    const id = mem.id.trim();
    if (!id || seenMemIds.has(id)) continue;
    seenMemIds.add(id);
    memories.push(mem);
  }

  const nodes: InjectedKnowledgeNodeProvenanceView[] = [];
  const seenNodeIds = new Set<string>();
  for (const node of rawNodes) {
    const id = node.id.trim();
    if (!id || seenNodeIds.has(id)) continue;
    seenNodeIds.add(id);
    nodes.push(node);
  }

  if (memories.length > 0 || nodes.length > 0) {
    const extraMemoryIds: string[] = [];
    const seenExtra = new Set<string>(seenMemIds);
    for (const id of [...(options.explicitMemoryIds ?? []), ...(options.turnInjection?.memoryIds ?? [])]) {
      const trimmed = id.trim();
      if (trimmed && !seenExtra.has(trimmed)) {
        seenExtra.add(trimmed);
        extraMemoryIds.push(trimmed);
      }
    }
    return {
      mode: 'structured',
      memories,
      nodes,
      fallbackMemoryIds: extraMemoryIds,
      totalCount: memories.length + nodes.length + extraMemoryIds.length,
    };
  }

  const combinedExplicit: string[] = [];
  for (const id of [...(options.explicitMemoryIds ?? []), ...(options.turnInjection?.memoryIds ?? [])]) {
    if (id.trim()) combinedExplicit.push(id.trim());
  }
  const fallbackMemoryIds = resolveProvenanceMemoryIds({
    explicitMemoryIds: combinedExplicit.length > 0 ? combinedExplicit : undefined,
    content: options.content,
    tools: options.tools,
    toolDetails: options.toolDetails,
  });

  if (fallbackMemoryIds.length === 0) {
    return {
      mode: 'empty',
      memories: [],
      nodes: [],
      fallbackMemoryIds: [],
      totalCount: 0,
    };
  }

  return {
    mode: 'legacy',
    memories: [],
    nodes: [],
    fallbackMemoryIds,
    totalCount: fallbackMemoryIds.length,
  };
}

export function matchTurnInjectionForMessage(
  message: Pick<MessageRecord, 'sessionId' | 'turnId'>,
  injections: readonly TurnInjectionProvenanceRecord[],
): TurnInjectionProvenanceRecord | undefined {
  const turnId = message.turnId?.trim();
  if (!turnId) return undefined;
  for (let i = injections.length - 1; i >= 0; i -= 1) {
    const rec = injections[i];
    if (!rec) continue;
    if (rec.turnId === turnId && (!rec.sessionId || rec.sessionId === message.sessionId)) {
      return rec;
    }
  }
  return undefined;
}

export async function fetchSessionTurnInjections(
  client: Pick<GoodVibesClient, 'call'>,
  sessionId: string,
  limit = 64,
): Promise<readonly TurnInjectionProvenanceRecord[]> {
  try {
    const res = await client.call<TurnInjectionsRpcResponse>('knowledge.turnInjections', {
      sessionId,
      limit,
    });
    return Array.isArray(res?.injections) ? res.injections : [];
  } catch {
    return [];
  }
}

export const MemoryProvenanceChip = memo(function MemoryProvenanceChip(props: {
  readonly client: GoodVibesClient | null;
  readonly enabled: boolean;
  readonly content: string;
  readonly explicitMemoryIds?: readonly string[] | undefined;
  readonly injectedMemories?: readonly InjectedMemoryProvenanceView[] | undefined;
  readonly injectedNodes?: readonly InjectedKnowledgeNodeProvenanceView[] | undefined;
  readonly turnInjection?: TurnInjectionProvenanceRecord | undefined;
  readonly tools?: readonly ToolActivitySummary[] | undefined;
  readonly toolDetails?: readonly string[] | undefined;
  readonly defaultOpen?: boolean | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const {
    client,
    enabled,
    content,
    explicitMemoryIds,
    injectedMemories,
    injectedNodes,
    turnInjection,
    tools,
    toolDetails,
    defaultOpen,
    onNotify,
  } = props;
  const [open, setOpen] = useState(Boolean(defaultOpen));
  const [loading, setLoading] = useState(false);
  const [detailsById, setDetailsById] = useState<Record<string, MemoryDetail>>({});
  const [loadedKey, setLoadedKey] = useState<string | null>(null);

  const provenance = useMemo(
    () =>
      resolveTurnProvenance({
        turnInjection,
        injectedMemories,
        injectedNodes,
        explicitMemoryIds,
        content,
        tools,
        toolDetails,
      }),
    [turnInjection, injectedMemories, injectedNodes, explicitMemoryIds, content, tools, toolDetails],
  );

  const memoryIdsKey = useMemo(() => {
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const mem of provenance.memories) {
      if (!seen.has(mem.id)) {
        seen.add(mem.id);
        ids.push(mem.id);
      }
    }
    for (const id of provenance.fallbackMemoryIds) {
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
    return ids.join(',');
  }, [provenance.memories, provenance.fallbackMemoryIds]);

  // Reset cached memory details whenever the referenced memory IDs or active host client change
  useEffect(() => {
    setDetailsById({});
    setLoadedKey(null);
    setLoading(false);
  }, [memoryIdsKey, client]);

  // Fetch full memory details when expanded and not yet loaded for the current memoryIdsKey
  useEffect(() => {
    if (!open || !enabled || !client || !memoryIdsKey || loadedKey === memoryIdsKey) {
      setLoading(false);
      return undefined;
    }
    const idsToFetch = memoryIdsKey.split(',').filter(Boolean).slice(0, 8);
    if (idsToFetch.length === 0) {
      setLoading(false);
      return undefined;
    }
    let cancelled = false;
    setLoading(true);
    void Promise.all(
      idsToFetch.map((id) =>
        client
          .call<{ record?: MemoryDetail | undefined }>('memory.get', { id })
          .then((r) => r.record ?? null)
          .catch(() => null),
      ),
    )
      .then((results) => {
        if (cancelled) return;
        const next: Record<string, MemoryDetail> = {};
        for (const record of results) {
          if (record) next[record.id] = record;
        }
        setDetailsById(next);
        setLoadedKey(memoryIdsKey);
      })
      .catch((err) => {
        if (!cancelled && !isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      setLoading(false);
    };
  }, [open, enabled, client, memoryIdsKey, loadedKey, onNotify]);

  // Honest-absence contract: never render an empty/dead chip when no memories or knowledge nodes were injected/cited
  if (!enabled || provenance.mode === 'empty') return null;

  const nodeTitleById = new Map<string, string>();
  for (const node of provenance.nodes) {
    if (node.title.trim()) nodeTitleById.set(node.id, node.title.trim());
  }

  const memoryCount = provenance.memories.length + provenance.fallbackMemoryIds.length;
  const nodeCount = provenance.nodes.length;
  const buttonLabel =
    provenance.mode === 'structured' && nodeCount > 0
      ? memoryCount > 0
        ? `Provenance (${memoryCount} mem · ${nodeCount} knowledge)`
        : `Knowledge provenance (${nodeCount} ${nodeCount === 1 ? 'node' : 'nodes'})`
      : `Memory provenance (${provenance.totalCount} ${provenance.totalCount === 1 ? 'record' : 'records'})`;

  const inlineChips: Array<
    | { readonly kind: 'memory'; readonly mem: InjectedMemoryProvenanceView }
    | { readonly kind: 'node'; readonly node: InjectedKnowledgeNodeProvenanceView }
    | { readonly kind: 'extraMemory'; readonly id: string }
  > = [];
  if (provenance.mode === 'structured') {
    for (const mem of provenance.memories) inlineChips.push({ kind: 'memory', mem });
    for (const node of provenance.nodes) inlineChips.push({ kind: 'node', node });
    for (const id of provenance.fallbackMemoryIds) inlineChips.push({ kind: 'extraMemory', id });
  }
  const visibleInlineChips = inlineChips.slice(0, INLINE_CHIP_LIMIT);
  const hiddenInlineCount = Math.max(0, inlineChips.length - visibleInlineChips.length);

  const legacyItems = provenance.fallbackMemoryIds
    .map((id) => detailsById[id])
    .filter((m): m is MemoryDetail => m !== undefined);

  return (
    <div className="gv-provenance-chip-wrap" data-provenance-mode={provenance.mode}>
      <div className="gv-row-wrap gv-memory-provenance-row" style={{ gap: 6 }}>
        <button
          type="button"
          className="gv-pill active gv-memory-provenance-btn"
          style={{ cursor: 'pointer' }}
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <Brain size={11} />
          {buttonLabel}
          {open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
        </button>

        {visibleInlineChips.map((entry) => {
          if (entry.kind === 'memory') {
            const { mem } = entry;
            return (
              <span
                key={`mem:${mem.id}`}
                className="gv-pill gv-provenance-item-chip"
                data-provenance-kind="memory"
                data-provenance-id={mem.id}
                title={`${mem.title} (${mem.scope} · ${mem.id})`}
              >
                <Brain size={10} />
                {mem.title && <span>{mem.title}</span>}
                <code style={{ fontSize: 10, opacity: 0.78 }}>{mem.id}</code>
              </span>
            );
          }
          if (entry.kind === 'node') {
            const { node } = entry;
            const edgeBadge = node.viaEdge ? formatViaEdgeBadge(node.viaEdge) : undefined;
            const seedLabel = node.viaEdge
              ? (nodeTitleById.get(node.viaEdge.seedNodeId) ?? node.viaEdge.seedNodeId)
              : undefined;
            return (
              <span
                key={`node:${node.id}`}
                className="gv-pill gv-provenance-item-chip"
                data-provenance-kind="knowledge"
                data-provenance-id={node.id}
                title={
                  node.viaEdge && edgeBadge
                    ? `${node.title} (${node.space}/${node.slug} · ${node.id}) · ${edgeBadge} via ${seedLabel}`
                    : `${node.title} (${node.space}/${node.slug} · ${node.id})`
                }
              >
                <BookOpen size={10} />
                <span>{node.title}</span>
                <code style={{ fontSize: 10, opacity: 0.78 }}>{node.id}</code>
                {node.viaEdge && edgeBadge && (
                  <span
                    className="gv-pill gv-provenance-edge-badge"
                    style={{ padding: '0 5px', fontSize: 10, marginLeft: 2 }}
                    data-edge-direction={node.viaEdge.direction}
                    data-edge-relation={node.viaEdge.relation}
                  >
                    <GitBranch size={9} />
                    {edgeBadge}
                  </span>
                )}
              </span>
            );
          }
          return (
            <span
              key={`extra:${entry.id}`}
              className="gv-pill gv-provenance-item-chip"
              data-provenance-kind="memory"
              data-provenance-id={entry.id}
            >
              <Brain size={10} />
              <code style={{ fontSize: 10 }}>{entry.id}</code>
            </span>
          );
        })}

        {hiddenInlineCount > 0 && (
          <span className="gv-pill">+{hiddenInlineCount} more</span>
        )}
      </div>

      {open && (
        <div className="gv-provenance-popover">
          {provenance.mode === 'structured' ? (
            <>
              {turnInjection && (
                <div
                  className="gv-row-wrap"
                  style={{ gap: 6, paddingBottom: 6, marginBottom: 6, borderBottom: '1px solid var(--border)', fontSize: 11 }}
                >
                  <span className="gv-pill">scope: {turnInjection.scopeSelected}</span>
                  <span className="gv-pill">~{turnInjection.estimatedTokens}/{turnInjection.budgetTokens} tok</span>
                  {turnInjection.truncated && <span className="gv-pill gv-pill-warn">truncated</span>}
                  {turnInjection.untrustedOrigins.length > 0 && (
                    <span className="gv-pill gv-pill-warn">
                      external: {turnInjection.untrustedOrigins.join(', ')}
                    </span>
                  )}
                </div>
              )}

              {provenance.memories.map((mem) => {
                const detail = detailsById[mem.id];
                return (
                  <div
                    key={`detail-mem:${mem.id}`}
                    style={{ borderBottom: '1px solid var(--border)', paddingBottom: 6, marginBottom: 6 }}
                  >
                    <div className="gv-row-between" style={{ gap: 8 }}>
                      <div className="gv-row-wrap" style={{ gap: 6 }}>
                        <Brain size={11} />
                        <strong>{detail?.title ?? mem.title}</strong>
                        <code style={{ fontSize: 11, opacity: 0.78 }}>{mem.id}</code>
                      </div>
                      <div className="gv-row-wrap" style={{ gap: 4 }}>
                        <span className="gv-pill">{mem.scope}</span>
                        <span className="gv-pill">{Math.round(mem.relevance * 100)}%</span>
                        {mem.trustTier === 'external-agent' && (
                          <span className="gv-pill gv-pill-warn">{mem.writtenBy ?? 'external'}</span>
                        )}
                      </div>
                    </div>
                    {detail?.content ? (
                      <div className="gv-muted" style={{ marginTop: 4 }}>{detail.content}</div>
                    ) : loading ? (
                      <div className="gv-muted" style={{ marginTop: 4 }}>Loading memory content…</div>
                    ) : (
                      <div className="gv-muted" style={{ marginTop: 4 }}>
                        {mem.cls} · {mem.reviewState}
                      </div>
                    )}
                  </div>
                );
              })}

              {provenance.nodes.map((node) => {
                const edgeBadge = node.viaEdge ? formatViaEdgeBadge(node.viaEdge) : undefined;
                const seedTitle = node.viaEdge ? nodeTitleById.get(node.viaEdge.seedNodeId) : undefined;
                return (
                  <div
                    key={`detail-node:${node.id}`}
                    style={{ borderBottom: '1px solid var(--border)', paddingBottom: 6, marginBottom: 6 }}
                  >
                    <div className="gv-row-between" style={{ gap: 8 }}>
                      <div className="gv-row-wrap" style={{ gap: 6 }}>
                        <BookOpen size={11} />
                        <strong>{node.title}</strong>
                        <code style={{ fontSize: 11, opacity: 0.78 }}>{node.id}</code>
                      </div>
                      <div className="gv-row-wrap" style={{ gap: 4 }}>
                        <span className="gv-pill">{node.space}/{node.slug}</span>
                        <span className="gv-pill">rev {node.revision}</span>
                        <span className="gv-pill">{Math.round(node.relevance * 100)}%</span>
                        {node.trustTier === 'external-agent' && (
                          <span className="gv-pill gv-pill-warn">{node.writtenBy ?? 'external'}</span>
                        )}
                      </div>
                    </div>
                    {node.viaEdge && edgeBadge && (
                      <div className="gv-row-wrap" style={{ marginTop: 4, gap: 6, fontSize: 11.5 }}>
                        <span
                          className="gv-pill gv-provenance-edge-badge"
                          data-edge-direction={node.viaEdge.direction}
                          data-edge-relation={node.viaEdge.relation}
                        >
                          <GitBranch size={10} />
                          {edgeBadge}
                        </span>
                        <span className="gv-muted">
                          via {seedTitle ? `${seedTitle} (${node.viaEdge.seedNodeId})` : node.viaEdge.seedNodeId}
                        </span>
                      </div>
                    )}
                  </div>
                );
              })}

              {provenance.fallbackMemoryIds.map((id) => {
                const detail = detailsById[id];
                return (
                  <div
                    key={`detail-extra:${id}`}
                    style={{ borderBottom: '1px solid var(--border)', paddingBottom: 6, marginBottom: 6 }}
                  >
                    <div className="gv-row-between">
                      <strong>{detail?.title ?? id}</strong>
                      {detail && <span className="gv-pill">{detail.scope}</span>}
                    </div>
                    <div className="gv-muted">
                      {detail?.content ?? (loading ? 'Loading memory content…' : `Referenced memory ${id}`)}
                    </div>
                  </div>
                );
              })}
            </>
          ) : loading ? (
            <span className="gv-muted">Loading memory records…</span>
          ) : legacyItems.length === 0 ? (
            <span className="gv-muted">
              Referenced memory IDs ({provenance.fallbackMemoryIds.join(', ')}) were not found in local memory store.
            </span>
          ) : (
            legacyItems.map((mem) => (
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
});
