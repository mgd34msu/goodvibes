import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, RefreshCw, Sparkles, Trash2, X } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { ConfirmDialog } from './Overlays.tsx';

export interface ConsolidationProposal {
  readonly id: string;
  readonly kind: 'duplicate' | 'contradiction' | 'stale';
  readonly status: 'pending' | 'merged' | 'deleted' | 'kept';
  readonly primaryId: string;
  readonly secondaryId?: string | undefined;
  readonly summary: string;
  readonly createdAt: number;
}

export interface ConsolidationReceipt {
  readonly id: string;
  readonly createdAt: number;
  readonly scope: string;
  readonly scanned: number;
  readonly merged: number;
  readonly archived: number;
  readonly proposalsCreated: number;
}

interface MemoryPreviewRecord {
  readonly id: string;
  readonly title: string;
  readonly scope: string;
  readonly content: string;
}

export function ConsolidationReceipts(props: {
  readonly client: GoodVibesClient | null;
  readonly onChanged: () => void;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const { client, onChanged, onNotify } = props;
  const [receipts, setReceipts] = useState<ConsolidationReceipt[]>([]);
  const [pendingProposals, setPendingProposals] = useState<ConsolidationProposal[]>([]);
  const [recordsById, setRecordsById] = useState<Record<string, MemoryPreviewRecord>>({});
  const [busy, setBusy] = useState(false);
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const [confirmDeleteProp, setConfirmDeleteProp] = useState<ConsolidationProposal | null>(null);
  const genRef = useRef(0);
  const mountedRef = useRef(true);
  const activeClientRef = useRef<GoodVibesClient | null>(client);
  activeClientRef.current = client;
  const prevClientRef = useRef<GoodVibesClient | null>(client);
  const hostGenRef = useRef(0);
  const isCurrentHost = (reqClient: GoodVibesClient | null, reqHostGen: number): boolean =>
    mountedRef.current && activeClientRef.current === reqClient && hostGenRef.current === reqHostGen;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (prevClientRef.current !== client) {
      prevClientRef.current = client;
      hostGenRef.current += 1;
      genRef.current += 1;
      setReceipts([]);
      setPendingProposals([]);
      setRecordsById({});
      setBusy(false);
      setDecidingId(null);
      setConfirmDeleteProp(null);
    }
  }, [client]);

  const loadReceipts = useCallback(async (): Promise<void> => {
    const reqClient = client;
    if (!reqClient || activeClientRef.current !== reqClient) return;
    const reqHostGen = hostGenRef.current;
    const gen = ++genRef.current;
    try {
      const res = await reqClient.call<{
        receipts: ConsolidationReceipt[];
        pendingProposals: ConsolidationProposal[];
      }>('memory.consolidation.receipts', { limit: 15 });
      if (genRef.current !== gen || !isCurrentHost(reqClient, reqHostGen)) return;
      const nextReceipts = res.receipts ?? [];
      const nextProposals = res.pendingProposals ?? [];
      setReceipts(nextReceipts);
      setPendingProposals(nextProposals);

      // Hydrate primary/secondary memory record contents for human review
      const ids = new Set<string>();
      for (const p of nextProposals) {
        if (p.primaryId) ids.add(p.primaryId);
        if (p.secondaryId) ids.add(p.secondaryId);
      }
      if (ids.size > 0) {
        const fetched = await Promise.all(
          [...ids].slice(0, 24).map((id) =>
            reqClient
              .call<{ record?: MemoryPreviewRecord | undefined }>('memory.get', { id })
              .then((r) => r.record ?? null)
              .catch(() => null),
          ),
        );
        if (genRef.current !== gen || !isCurrentHost(reqClient, reqHostGen)) return;
        const map: Record<string, MemoryPreviewRecord> = {};
        for (const rec of fetched) {
          if (rec) map[rec.id] = rec;
        }
        setRecordsById(map);
      } else {
        setRecordsById({});
      }
    } catch (err) {
      if (genRef.current === gen && isCurrentHost(reqClient, reqHostGen) && !isStepUpCancelledError(err)) {
        onNotify(errMsg(err), 'error');
      }
    }
  }, [client, onNotify]);

  useEffect(() => {
    void loadReceipts();
    return () => {
      genRef.current += 1;
    };
  }, [loadReceipts]);

  const runConsolidation = async (): Promise<void> => {
    const reqClient = client;
    if (!reqClient || busy) return;
    const reqHostGen = hostGenRef.current;
    setBusy(true);
    try {
      const res = await reqClient.call<{
        receipt: ConsolidationReceipt;
        proposals: ConsolidationProposal[];
      }>('memory.consolidate', {});
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      await loadReceipts();
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      onNotify(
        `Scanned ${res.receipt.scanned} memories — ${res.proposals.length} proposal(s) created`,
        'success',
      );
    } catch (err) {
      if (isCurrentHost(reqClient, reqHostGen) && !isStepUpCancelledError(err)) {
        onNotify(errMsg(err), 'error');
      }
    } finally {
      if (isCurrentHost(reqClient, reqHostGen)) {
        setBusy(false);
      }
    }
  };

  const decide = async (proposalId: string, action: 'merge' | 'delete' | 'keep'): Promise<void> => {
    const reqClient = client;
    if (!reqClient || decidingId !== null) return;
    const reqHostGen = hostGenRef.current;
    setDecidingId(proposalId);
    try {
      await reqClient.call('memory.consolidation.decide', { proposalId, action });
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      await loadReceipts();
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      onChanged();
      onNotify(`Proposal marked: ${action}`, 'success');
    } catch (err) {
      if (isCurrentHost(reqClient, reqHostGen) && !isStepUpCancelledError(err)) {
        onNotify(errMsg(err), 'error');
      }
    } finally {
      if (isCurrentHost(reqClient, reqHostGen)) {
        setDecidingId(null);
      }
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
          {pendingProposals.map((prop) => {
            const primary = recordsById[prop.primaryId];
            const secondary = prop.secondaryId ? recordsById[prop.secondaryId] : undefined;
            const isDeciding = decidingId === prop.id;
            return (
              <div key={prop.id} className="gv-dest-stack" style={{ fontSize: 12, paddingTop: 8, borderTop: '1px solid var(--border)' }}>
                <div className="gv-row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
                  <span>
                    <span className="gv-pill">{prop.kind}</span> {prop.summary}
                  </span>
                  <div className="gv-row">
                    {prop.secondaryId && (
                      <button
                        type="button"
                        className="gv-btn gv-btn-accent"
                        disabled={decidingId !== null}
                        onClick={() => void decide(prop.id, 'merge')}
                      >
                        <Check size={12} /> {isDeciding ? 'Working…' : 'Merge'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="gv-btn gv-btn-danger"
                      disabled={decidingId !== null}
                      onClick={() => setConfirmDeleteProp(prop)}
                    >
                      <Trash2 size={12} /> Delete
                    </button>
                    <button
                      type="button"
                      className="gv-btn"
                      disabled={decidingId !== null}
                      onClick={() => void decide(prop.id, 'keep')}
                    >
                      <X size={12} /> Keep
                    </button>
                  </div>
                </div>
                {(primary || secondary) && (
                  <div className="gv-dest-grid" style={{ gap: 8 }}>
                    {primary && (
                      <div className="gv-card" style={{ padding: 8 }}>
                        <div className="gv-row-between">
                          <strong>Primary: {primary.title}</strong>
                          <span className="gv-pill">{primary.scope}</span>
                        </div>
                        <div className="gv-muted">{primary.content}</div>
                      </div>
                    )}
                    {secondary && (
                      <div className="gv-card" style={{ padding: 8 }}>
                        <div className="gv-row-between">
                          <strong>Secondary: {secondary.title}</strong>
                          <span className="gv-pill">{secondary.scope}</span>
                        </div>
                        <div className="gv-muted">{secondary.content}</div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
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
              <strong>{run.scope}</strong> · scanned {run.scanned} · merged {run.merged} · archived {run.archived} · {run.proposalsCreated} proposal(s)
            </span>
            <span className="gv-muted">{new Date(run.createdAt).toLocaleString()}</span>
          </div>
        ))
      )}

      <ConfirmDialog
        open={confirmDeleteProp !== null}
        title="Delete Memory Proposal Target?"
        message={`Permanently delete the memory targeted by this ${confirmDeleteProp?.kind ?? ''} proposal ("${confirmDeleteProp?.summary ?? ''}")?`}
        confirmLabel="Delete Memory"
        danger
        onCancel={() => setConfirmDeleteProp(null)}
        onConfirm={() => {
          const target = confirmDeleteProp;
          setConfirmDeleteProp(null);
          if (target) void decide(target.id, 'delete');
        }}
      />
    </div>
  );
}
