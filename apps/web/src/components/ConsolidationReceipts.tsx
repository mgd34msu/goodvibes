import { useEffect, useState } from 'react';
import { Check, RefreshCw, Sparkles, Trash2, X } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { errMsg } from '../lib/rpc-helpers.ts';

interface ConsolidationProposal {
  readonly id: string;
  readonly kind: 'duplicate' | 'contradiction' | 'stale';
  readonly status: 'pending' | 'merged' | 'deleted' | 'kept';
  readonly primaryId: string;
  readonly secondaryId?: string | undefined;
  readonly summary: string;
  readonly createdAt: number;
}

interface ConsolidationReceipt {
  readonly id: string;
  readonly createdAt: number;
  readonly scope: string;
  readonly scanned: number;
  readonly merged: number;
  readonly archived: number;
  readonly proposalsCreated: number;
}

export function ConsolidationReceipts(props: {
  readonly client: GoodVibesClient | null;
  readonly onChanged: () => void;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const { client, onChanged, onNotify } = props;
  const [receipts, setReceipts] = useState<ConsolidationReceipt[]>([]);
  const [pendingProposals, setPendingProposals] = useState<ConsolidationProposal[]>([]);
  const [busy, setBusy] = useState(false);

  const loadReceipts = async (): Promise<void> => {
    if (!client) return;
    try {
      const res = await client.call<{
        receipts: ConsolidationReceipt[];
        pendingProposals: ConsolidationProposal[];
      }>('memory.consolidation.receipts', { limit: 15 });
      setReceipts(res.receipts ?? []);
      setPendingProposals(res.pendingProposals ?? []);
    } catch (err) {
      onNotify(errMsg(err), 'error');
    }
  };

  useEffect(() => {
    void loadReceipts();
  }, [client]);

  const runConsolidation = async (): Promise<void> => {
    if (!client) return;
    setBusy(true);
    try {
      const res = await client.call<{
        receipt: ConsolidationReceipt;
        proposals: ConsolidationProposal[];
      }>('memory.consolidate', {});
      await loadReceipts();
      onNotify(
        `Scanned ${res.receipt.scanned} memories — ${res.proposals.length} proposal(s) created`,
        'success',
      );
    } catch (err) {
      onNotify(errMsg(err), 'error');
    } finally {
      setBusy(false);
    }
  };

  const decide = async (proposalId: string, action: 'merge' | 'delete' | 'keep'): Promise<void> => {
    if (!client) return;
    try {
      await client.call('memory.consolidation.decide', { proposalId, action });
      await loadReceipts();
      onChanged();
      onNotify(`Proposal marked: ${action}`, 'success');
    } catch (err) {
      onNotify(errMsg(err), 'error');
    }
  };

  return (
    <div className="gv-card">
      <div className="gv-row-between">
        <strong><Sparkles size={14} /> Memory Consolidation Receipts ({receipts.length})</strong>
        <div className="gv-row">
          <button type="button" className="gv-btn" onClick={() => void loadReceipts()}>
            <RefreshCw size={12} /> Refresh
          </button>
          <button type="button" className="gv-btn gv-btn-accent" disabled={busy} onClick={() => void runConsolidation()}>
            {busy ? 'Scanning…' : 'Run Consolidation'}
          </button>
        </div>
      </div>

      {pendingProposals.length > 0 && (
        <div className="gv-card" style={{ background: 'var(--bg-canvas)' }}>
          <strong>Pending Review Proposals ({pendingProposals.length})</strong>
          {pendingProposals.map((prop) => (
            <div key={prop.id} className="gv-row-between" style={{ fontSize: 12, paddingTop: 6, borderTop: '1px solid var(--border)' }}>
              <span>
                <span className="gv-pill">{prop.kind}</span> {prop.summary}
              </span>
              <div className="gv-row">
                {prop.secondaryId && (
                  <button type="button" className="gv-btn gv-btn-accent" onClick={() => void decide(prop.id, 'merge')}>
                    <Check size={12} /> Merge
                  </button>
                )}
                <button type="button" className="gv-btn gv-btn-danger" onClick={() => void decide(prop.id, 'delete')}>
                  <Trash2 size={12} /> Delete
                </button>
                <button type="button" className="gv-btn" onClick={() => void decide(prop.id, 'keep')}>
                  <X size={12} /> Keep
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {receipts.length === 0 ? (
        <div className="gv-muted" style={{ fontSize: 12 }}>
          No consolidation receipts yet. Run consolidation to detect duplicates, contradictions, or stale memories.
        </div>
      ) : (
        receipts.map((run) => (
          <div key={run.id} className="gv-row-between" style={{ fontSize: 12, paddingTop: 4, borderTop: '1px solid var(--border)' }}>
            <span>
              <strong>{run.scope}</strong> · scanned {run.scanned} · {run.proposalsCreated} proposal(s)
            </span>
            <span className="gv-muted">{new Date(run.createdAt).toLocaleString()}</span>
          </div>
        ))
      )}
    </div>
  );
}
