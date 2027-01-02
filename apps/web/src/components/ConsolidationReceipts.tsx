/** Looks through the memories for repeated, contradicting and old ones, asks what is to become of them, and shows what was done. */
import { useState } from 'react';
import { Check, Sparkles, Trash2, X } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { reachOfMemory } from '../lib/memory-scope-text.ts';
import { countOf, isUpToDate, useListReading, type WhyRead } from '../lib/use-readings.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { LoadMore } from './LoadMore.tsx';
import { ExpandableText } from './ExpandableText.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';

const TEXT_CHARS = 400;
const KINDS = { duplicate: 'the same twice', contradiction: 'do not agree', stale: 'old or unused' } as const;

interface Memory {
  readonly title: string;
  readonly scope: string;
  readonly content: string;
}

interface ConsolidationProposal {
  readonly id: string;
  readonly kind: 'duplicate' | 'contradiction' | 'stale';
  readonly secondaryId?: string | undefined;
  readonly summary: string;
  readonly primary?: Memory | undefined;
  readonly secondary?: Memory | undefined;
  /** The id of the memory that goes with "Delete". */
  readonly deletes?: string | undefined;
}

function deletedText({ deletes, primary, secondary, secondaryId, summary }: ConsolidationProposal): string {
  const memory = deletes === undefined ? undefined : deletes === secondaryId ? secondary : primary;
  return memory ? `"${memory.title}" is deleted for good.` : `The memory this is about is deleted for good: ${summary}`;
}

interface ConsolidationReceipt {
  readonly id: string;
  readonly createdAt: number;
  readonly scope: string;
  readonly scanned: number;
  readonly outOfDate: number;
  readonly proposalsCreated: number;
  /** How many the run compared by meaning, and how many are left. Missing without a decision model. */
  readonly compared?: number;
  readonly toCompare?: number;
  readonly problem?: string;
}

function comparedText({ compared, toCompare, problem }: ConsolidationReceipt): string {
  if (compared === undefined) return '';
  return `${toCompare ? `${compared} compared by meaning, ${toCompare} left for the next run` : 'all compared by meaning'}${problem ? ` · ${problem}` : ''}`;
}

function runText(receipt: ConsolidationReceipt): string {
  const { scope, scanned, outOfDate, proposalsCreated: suggested } = receipt;
  return [
    scope === 'all' ? '' : reachOfMemory(scope),
    `looked through ${scanned}`,
    outOfDate > 0 ? `${outOfDate} marked as out of date` : '',
    suggested === 0 ? 'no suggestions' : suggested === 1 ? '1 suggestion' : `${suggested} suggestions`,
    comparedText(receipt),
  ].filter(Boolean).join(' · ');
}

interface ConsolidationPage {
  readonly receipts?: readonly ConsolidationReceipt[];
  readonly pendingProposals?: readonly ConsolidationProposal[];
  /** Missing from a service up to 4.4.0, as is `pendingTotal`. */
  readonly total?: number;
  readonly pendingTotal?: number;
}

export function ConsolidationReceipts({ client, isConnected, changes, onChanged, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  /** Another number whenever the memories changed. */
  readonly changes?: number | undefined;
  readonly onChanged: () => void;
  readonly onNotify: Notify;
}) {
  const [isScanning, setIsScanning] = useState(false);
  const [decidingId, setDecidingId] = useState<string>();
  const [toDelete, setToDelete] = useState<ConsolidationProposal>();
  const { run } = useClientCalls(client, onNotify, () => {
    setIsScanning(false);
    setDecidingId(undefined);
    setToDelete(undefined);
  });
  const { list: receipts, ...past } = useListReading<ConsolidationReceipt>(client, isConnected, changes, async (call, { limit, offset }) => {
    const { receipts: items = [], total } = await call('memory.consolidation.receipts', { limit, offset, pendingLimit: 0 }) as ConsolidationPage;
    return { items, total: total ?? items.length };
  });
  const { list: proposals, ...open } = useListReading<ConsolidationProposal>(client, isConnected, changes, async (call, { limit, offset }) => {
    const { pendingProposals: items = [], pendingTotal } = await call('memory.consolidation.receipts', { limit: 1, pendingLimit: limit, pendingOffset: offset }) as ConsolidationPage;
    return { items, total: pendingTotal ?? items.length };
  });
  const load = async (why: WhyRead = { isByPerson: true, isChanged: true }): Promise<void> => {
    // One after the other, so that the passkey is asked for once
    if (await past.load(why)) await open.load(why);
  };

  const scan = async (): Promise<void> => {
    if (isScanning) return;
    setIsScanning(true);
    await run((c) => c.call<{ receipt: ConsolidationReceipt; proposals: readonly unknown[] }>('memory.consolidate', {}), async ({ receipt, proposals: made }) => {
      await load();
      const compared = comparedText(receipt);
      onNotify(`Looked through ${receipt.scanned} memories: ${made.length} for you to decide${compared && ` · ${compared}`}`, receipt.problem ? 'error' : 'success');
    });
    setIsScanning(false);
  };

  const decide = async (proposalId: string, action: 'merge' | 'delete' | 'keep'): Promise<void> => {
    if (decidingId !== undefined) return;
    setDecidingId(proposalId);
    await run((c) => c.call('memory.consolidation.decide', { proposalId, action }), async () => {
      await load();
      onChanged();
      onNotify(action === 'merge' ? 'Merged the two memories' : action === 'delete' ? 'Deleted the memory' : 'Kept as it is', 'success');
    });
    setDecidingId(undefined);
  };

  const memoryCard = (proposalId: string, of: string, memory: Memory | undefined) => memory && (
    <div className="gv-card" style={{ padding: 8 }}>
      <div className="gv-row-between">
        <strong>{of}: {memory.title}</strong>
        <span className="gv-pill">{reachOfMemory(memory.scope)}</span>
      </div>
      <div className="gv-muted" style={{ whiteSpace: 'pre-wrap' }}><ExpandableText id={`memory ${proposalId} ${of}`} text={memory.content} chars={TEXT_CHARS} /></div>
    </div>
  );

  return (
    <div className="gv-card">
      <div className="gv-row-between" style={{ flexWrap: 'wrap' }}>
        <strong><Sparkles size={14} /> Memory Consolidation{countOf(receipts.total)}</strong>
        <button type="button" className="gv-btn gv-btn-accent" disabled={isScanning} onClick={() => void scan()}>
          {isScanning ? 'Looking…' : 'Run Consolidation'}
        </button>
      </div>

      {proposals.total > 0 && (
        <div className="gv-card" style={{ background: 'var(--bg-canvas)' }}>
          <strong>For You to Decide ({proposals.total})</strong>
          <div className="gv-long-list" data-testid="memory-proposals">
            {proposals.items.map((proposal) => (
              <div key={proposal.id} className="gv-dest-stack" data-row={proposal.id} style={{ fontSize: 12, paddingTop: 8, borderTop: '1px solid var(--border)' }}>
                <div className="gv-row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
                  <span style={{ minWidth: 0 }}>
                    <span className="gv-pill">{KINDS[proposal.kind]}</span> {proposal.summary}
                  </span>
                  <div className="gv-row">
                    {proposal.secondaryId && (
                      <button type="button" className="gv-btn gv-btn-accent" disabled={decidingId !== undefined} onClick={() => void decide(proposal.id, 'merge')}>
                        <Check size={12} /> {decidingId === proposal.id ? 'Working…' : 'Merge'}
                      </button>
                    )}
                    <button type="button" className="gv-btn gv-btn-danger" disabled={decidingId !== undefined} onClick={() => setToDelete(proposal)}>
                      <Trash2 size={12} /> Delete
                    </button>
                    <button type="button" className="gv-btn" disabled={decidingId !== undefined} onClick={() => void decide(proposal.id, 'keep')}>
                      <X size={12} /> Keep
                    </button>
                  </div>
                </div>
                {(proposal.primary || proposal.secondary) && (
                  <div className="gv-dest-grid" style={{ gap: 8 }}>
                    {memoryCard(proposal.id, 'First', proposal.primary)}
                    {memoryCard(proposal.id, 'Second', proposal.secondary)}
                  </div>
                )}
              </div>
            ))}
            <LoadMore shown={proposals.items.length} hasMore={proposals.hasMore} onMore={proposals.loadMore} />
          </div>
        </div>
      )}

      {/* Both come from the same answer of the service, so one line says it for both */}
      <LoadStatusLine reading={isUpToDate(past.reading) ? open.reading : past.reading} what="The memories to decide on and the past runs" onLoad={() => void load({ isByPerson: true })} />
      {receipts.items.length === 0 ? (
        isUpToDate(past.reading) && (
          <div className="gv-muted" style={{ fontSize: 12 }}>
            It has not run yet. It finds memories that repeat or contradict each other, and old ones.
          </div>
        )
      ) : (
        <div className="gv-long-list" data-testid="memory-receipts">
          {receipts.items.map((receipt) => (
            <div key={receipt.id} className="gv-row-between" data-row={receipt.id} style={{ flexWrap: 'wrap', fontSize: 12, paddingTop: 4, borderTop: '1px solid var(--border)' }}>
              <span>{runText(receipt)}</span>
              <span className="gv-muted">{new Date(receipt.createdAt).toLocaleString()}</span>
            </div>
          ))}
          <LoadMore shown={receipts.items.length} hasMore={receipts.hasMore} onMore={receipts.loadMore} />
        </div>
      )}

      <ConfirmDialog
        open={toDelete !== undefined}
        title="Delete the Memory?"
        message={toDelete ? deletedText(toDelete) : ''}
        confirmLabel="Delete Memory"
        danger
        onCancel={() => setToDelete(undefined)}
        onConfirm={() => {
          const target = toDelete;
          setToDelete(undefined);
          if (target) void decide(target.id, 'delete');
        }}
      />
    </div>
  );
}
