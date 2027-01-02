import { memo, useEffect, useMemo, useState } from 'react';
import { BookOpen, Brain, ChevronDown, ChevronRight, GitBranch } from 'lucide-react';
import { limitedLine, type GoodVibesClient } from '@goodvibes/client-runtime';
import { mayCall, type MessageRecord } from '@goodvibes/contracts';
import { reachOfMemory } from '../lib/memory-scope-text.ts';
import { useRights } from '../lib/rights.ts';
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

/** What is known of every memory that a reply had. The rest only of those that went along with the message. */
type GivenMemory = Pick<InjectedMemoryProvenanceView, 'id' | 'title' | 'scope'> & Partial<InjectedMemoryProvenanceView>;
type GivenNode = Pick<InjectedKnowledgeNodeProvenanceView, 'id' | 'title' | 'space' | 'slug' | 'revision'> & Partial<InjectedKnowledgeNodeProvenanceView>;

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
  /** What the agent looked up itself while it wrote the reply. */
  readonly found?: { readonly memories?: readonly GivenMemory[] | undefined; readonly nodes?: readonly GivenNode[] | undefined } | undefined;
}

export interface TurnInjectionsRpcResponse {
  readonly sessionId?: string | undefined;
  readonly injections?: readonly TurnInjectionProvenanceRecord[] | undefined;
}

const INLINE_CHIP_LIMIT = 8;

/** The entries of both lists, each once, as the first list has it. */
function eachOnce<T extends { readonly id: string }>(given: readonly T[], found: readonly T[] = []): readonly T[] {
  const all = new Map<string, T>();
  for (const entry of [...given, ...found]) if (!all.has(entry.id)) all.set(entry.id, entry);
  return [...all.values()];
}

/** All that a reply was given: what went along with the message, and what the agent looked up itself. */
const givenToReply = (record: TurnInjectionProvenanceRecord | undefined): { readonly memories: readonly GivenMemory[]; readonly nodes: readonly GivenNode[] } => ({
  memories: record ? eachOnce<GivenMemory>(record.injectedMemories, record.found?.memories) : [],
  nodes: record ? eachOnce<GivenNode>(record.injectedNodes, record.found?.nodes) : [],
});

export function formatViaEdgeBadge(viaEdge: KnowledgeEdgeProvenanceView): string {
  const arrow = viaEdge.direction === 'incoming' ? '←' : '→';
  const relation = viaEdge.relation.trim().replaceAll('_', ' ') || 'related';
  return `${arrow} ${relation}`;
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

/** Under a reply, which memories and knowledge it was given. Nothing when it was given none. */
export const MemoryProvenanceChip = memo(function MemoryProvenanceChip(props: {
  readonly client: GoodVibesClient | null;
  readonly enabled: boolean;
  readonly turnInjection?: TurnInjectionProvenanceRecord | undefined;
  readonly defaultOpen?: boolean | undefined;
}) {
  const { client, enabled, turnInjection, defaultOpen } = props;
  const [open, setOpen] = useState(Boolean(defaultOpen));
  const [loading, setLoading] = useState(false);
  const [detailsById, setDetailsById] = useState<Record<string, MemoryDetail>>({});
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [problem, setProblem] = useState<string>();
  const rights = useRights();
  /** The others see which memories there were. */
  const mayRead = mayCall(rights, 'memory.list');

  const { memories, nodes } = useMemo(() => givenToReply(turnInjection), [turnInjection]);
  const memoryIdsKey = memories.map(({ id }) => id).join(',');

  // Reset cached memory details whenever the referenced memory IDs or active host client change
  useEffect(() => {
    setDetailsById({});
    setLoadedKey(null);
    setLoading(false);
  }, [memoryIdsKey, client]);

  // Fetch full memory details when expanded and not yet loaded for the current memoryIdsKey
  useEffect(() => {
    if (!open || !enabled || !client || !memoryIdsKey || loadedKey === memoryIdsKey || !mayRead) {
      setLoading(false);
      return undefined;
    }
    let cancelled = false;
    setLoading(true);
    setProblem(undefined);
    void Promise.all(memoryIdsKey.split(',').map((id) => client.call<{ record?: MemoryDetail | undefined }>('memory.get', { id })))
      .then((results) => {
        if (cancelled) return;
        setDetailsById(Object.fromEntries(results.flatMap(({ record }) => (record ? [[record.id, record]] : []))));
        setLoadedKey(memoryIdsKey);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        // Opening it again reads them again
        if (isStepUpCancelledError(err)) setOpen(false);
        else setProblem(errMsg(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      setLoading(false);
    };
  }, [open, enabled, client, memoryIdsKey, loadedKey, mayRead]);

  if (!enabled || memories.length + nodes.length === 0) return null;

  const nodeTitleById = new Map(nodes.map((node) => [node.id, node.title]));
  const buttonLabel = `Given ${[
    ...(memories.length > 0 ? [`${memories.length} ${memories.length === 1 ? 'memory' : 'memories'}`] : []),
    ...(nodes.length > 0 ? [`${nodes.length} knowledge ${nodes.length === 1 ? 'entry' : 'entries'}`] : []),
  ].join(' and ')}`;
  const inlineMemories = memories.slice(0, INLINE_CHIP_LIMIT);
  const inlineNodes = nodes.slice(0, INLINE_CHIP_LIMIT - inlineMemories.length);
  const hiddenInlineCount = memories.length + nodes.length - inlineMemories.length - inlineNodes.length;

  return (
    <div className="gv-provenance-chip-wrap">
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

        {inlineMemories.map((mem) => (
          <span
            key={`mem:${mem.id}`}
            className="gv-pill gv-provenance-item-chip"
            data-provenance-kind="memory"
            data-provenance-id={mem.id}
            title={`Memory ${mem.id}`}
          >
            <Brain size={10} />
            <span>{mem.title || mem.id}</span>
          </span>
        ))}
        {inlineNodes.map((node) => {
          const seedLabel = node.viaEdge ? (nodeTitleById.get(node.viaEdge.seedNodeId) ?? node.viaEdge.seedNodeId) : undefined;
          return (
            <span
              key={`node:${node.id}`}
              className="gv-pill gv-provenance-item-chip"
              data-provenance-kind="knowledge"
              data-provenance-id={node.id}
              title={seedLabel === undefined ? `Knowledge entry ${node.id}` : `Knowledge entry ${node.id}, linked with ${seedLabel}`}
            >
              <BookOpen size={10} />
              <span>{node.title}</span>
              {node.viaEdge && (
                <span
                  className="gv-pill gv-provenance-edge-badge"
                  style={{ padding: '0 5px', fontSize: 10, marginLeft: 2 }}
                  data-edge-direction={node.viaEdge.direction}
                  data-edge-relation={node.viaEdge.relation}
                >
                  <GitBranch size={9} />
                  {formatViaEdgeBadge(node.viaEdge)}
                </span>
              )}
            </span>
          );
        })}

        {hiddenInlineCount > 0 && (
          <span className="gv-pill">+{hiddenInlineCount} more</span>
        )}
      </div>

      {open && (
        <div className="gv-provenance-popover">
          {problem && <div className="gv-text-danger">{problem}</div>}
          {rights && !mayRead && memoryIdsKey && <div className="gv-muted">{limitedLine(rights)} What is in the memories stays closed here.</div>}
          {turnInjection && turnInjection.estimatedTokens > 0 && (
            <div
              className="gv-row-wrap"
              style={{ gap: 6, paddingBottom: 6, marginBottom: 6, borderBottom: '1px solid var(--border)', fontSize: 11 }}
            >
              <span className="gv-pill">about {turnInjection.estimatedTokens.toLocaleString()} of at most {turnInjection.budgetTokens.toLocaleString()} tokens</span>
              {turnInjection.truncated && <span className="gv-pill gv-pill-warn">not everything fit</span>}
              {turnInjection.untrustedOrigins.length > 0 && (
                <span className="gv-pill gv-pill-warn">
                  from outside: {turnInjection.untrustedOrigins.join(', ')}
                </span>
              )}
            </div>
          )}

          {memories.map((mem) => {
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
                  </div>
                  <div className="gv-row-wrap" style={{ gap: 4 }}>
                    <span className="gv-pill">{reachOfMemory(mem.scope)}</span>
                    <HowGiven relevance={mem.relevance} />
                    {mem.trustTier === 'external-agent' && (
                      <span className="gv-pill gv-pill-warn">{mem.writtenBy ?? 'external'}</span>
                    )}
                  </div>
                </div>
                <div className="gv-muted" style={{ marginTop: 4 }}>
                  {detail?.content ?? (loading ? 'Loading…' : loadedKey === memoryIdsKey && 'It is not stored any more.')}
                </div>
              </div>
            );
          })}

          {nodes.map((node) => (
            <div
              key={`detail-node:${node.id}`}
              style={{ borderBottom: '1px solid var(--border)', paddingBottom: 6, marginBottom: 6 }}
            >
              <div className="gv-row-between" style={{ gap: 8 }}>
                <div className="gv-row-wrap" style={{ gap: 6 }}>
                  <BookOpen size={11} />
                  <strong>{node.title}</strong>
                </div>
                <div className="gv-row-wrap" style={{ gap: 4 }}>
                  <span className="gv-pill">{node.space}/{node.slug}</span>
                  <span className="gv-pill">version {node.revision}</span>
                  <HowGiven relevance={node.relevance} />
                  {node.trustTier === 'external-agent' && (
                    <span className="gv-pill gv-pill-warn">{node.writtenBy ?? 'external'}</span>
                  )}
                </div>
              </div>
              {node.viaEdge && (
                <div className="gv-row-wrap" style={{ marginTop: 4, gap: 6, fontSize: 11.5 }}>
                  <span
                    className="gv-pill gv-provenance-edge-badge"
                    data-edge-direction={node.viaEdge.direction}
                    data-edge-relation={node.viaEdge.relation}
                  >
                    <GitBranch size={10} />
                    {formatViaEdgeBadge(node.viaEdge)}
                  </span>
                  <span className="gv-muted">
                    linked with {nodeTitleById.get(node.viaEdge.seedNodeId) ?? node.viaEdge.seedNodeId}
                  </span>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
});

const HowGiven = ({ relevance }: { readonly relevance: number | undefined }) => (
  <span className="gv-pill">{relevance === undefined ? 'looked up by the agent' : `fits ${Math.round(relevance * 100)}%`}</span>
);
