import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, History, RotateCcw } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { errMsg } from '../lib/rpc-helpers.ts';
import { ConfirmDialog } from './Overlays.tsx';

export interface CompactionSnapshotSummary {
  readonly snapshotId: string;
  readonly sessionId: string;
  readonly timestamp: number;
  readonly trigger: string;
  readonly strategy: string;
  readonly messagesBefore: number;
  readonly messagesAfter: number;
  readonly tokensBeforeEstimate: number;
  readonly tokensAfterEstimate: number;
  readonly lineage?: {
    readonly boundaryId?: string | undefined;
    readonly parentBoundaryId?: string | undefined;
  } | undefined;
}

export function CompactionRestoreCard(props: {
  readonly client: GoodVibesClient | null;
  readonly sessionId?: string | undefined;
  readonly messageCount: number;
  readonly onRestored: () => void;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const { client, sessionId, messageCount, onRestored, onNotify } = props;
  const [snapshots, setSnapshots] = useState<CompactionSnapshotSummary[]>([]);
  const [expanded, setExpanded] = useState(false);
  const [confirmSnap, setConfirmSnap] = useState<CompactionSnapshotSummary | null>(null);
  const [restoring, setRestoring] = useState(false);

  useEffect(() => {
    if (!client || !sessionId) {
      setSnapshots([]);
      return;
    }
    let cancelled = false;
    void client
      .call<{ snapshots: CompactionSnapshotSummary[] }>('compaction.snapshots', { sessionId })
      .then((res) => {
        if (!cancelled) {
          const ordered = [...(res.snapshots ?? [])].sort(
            (a, b) => b.timestamp - a.timestamp || b.snapshotId.localeCompare(a.snapshotId),
          );
          setSnapshots(ordered);
        }
      })
      .catch(() => {
        if (!cancelled) setSnapshots([]);
      });
    return () => { cancelled = true; };
  }, [client, sessionId, messageCount]);

  if (snapshots.length === 0) return null;
  const latest = snapshots[0]!;
  const compactedCount = Math.max(0, latest.messagesBefore - latest.messagesAfter);
  const savedTokens = Math.max(0, latest.tokensBeforeEstimate - latest.tokensAfterEstimate);

  return (
    <>
      <div className="gv-compaction-card" role="region" aria-label="Context compaction history">
        <div className="gv-row-between">
          <button
            type="button"
            className="gv-icon-btn"
            style={{ padding: 0, color: 'var(--text-primary)' }}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <History size={13} />
            <strong>
              Context compacted ({compactedCount} message{compactedCount === 1 ? '' : 's'} compressed · {latest.strategy})
            </strong>
          </button>
          <div className="gv-row">
            {savedTokens > 0 && <span className="gv-pill gv-pill-ok">~{savedTokens.toLocaleString()} tok saved</span>}
            <button
              type="button"
              className="gv-btn"
              disabled={restoring}
              onClick={() => setConfirmSnap(latest)}
            >
              <RotateCcw size={12} /> Restore Pre-Compaction
            </button>
          </div>
        </div>
        {expanded && (
          <div className="gv-dest-stack" style={{ marginTop: 4 }}>
            <div className="gv-muted">
              Trigger: <strong>{latest.trigger}</strong> · {latest.messagesBefore} → {latest.messagesAfter} msgs ·{' '}
              ~{latest.tokensBeforeEstimate.toLocaleString()} → ~{latest.tokensAfterEstimate.toLocaleString()} tokens ·{' '}
              {new Date(latest.timestamp).toLocaleString()}
            </div>
            {snapshots.length > 1 && (
              <div className="gv-dest-stack">
                <div className="gv-section-label">Earlier Snapshots ({snapshots.length - 1})</div>
                {snapshots.slice(1).map((snap) => (
                  <div key={snap.snapshotId} className="gv-row-between">
                    <span>
                      {new Date(snap.timestamp).toLocaleTimeString()} · {snap.strategy} ({snap.messagesBefore} → {snap.messagesAfter} msgs)
                    </span>
                    <button type="button" className="gv-btn" disabled={restoring} onClick={() => setConfirmSnap(snap)}>
                      Restore
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <ConfirmDialog
        open={confirmSnap !== null}
        title="Restore Pre-Compaction Context?"
        message={`This restores the ${confirmSnap?.messagesBefore ?? 0}-message transcript captured before the ${confirmSnap?.strategy ?? ''} compaction snapshot (${confirmSnap?.snapshotId ?? ''}).`}
        confirmLabel="Restore Context"
        onCancel={() => setConfirmSnap(null)}
        onConfirm={async () => {
          if (!client || !sessionId || !confirmSnap) return;
          const target = confirmSnap;
          setConfirmSnap(null);
          setRestoring(true);
          try {
            await client.call('compaction.restore', { sessionId, snapshotRef: target.snapshotId });
            onNotify('Restored pre-compaction context snapshot', 'success');
            onRestored();
          } catch (err) {
            onNotify(errMsg(err), 'error');
          } finally {
            setRestoring(false);
          }
        }}
      />
    </>
  );
}
