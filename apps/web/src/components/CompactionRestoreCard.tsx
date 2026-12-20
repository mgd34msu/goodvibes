import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, History, RotateCcw } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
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
  readonly handoffText?: string | undefined;
  readonly lineage?: {
    readonly boundaryId?: string | undefined;
    readonly parentBoundaryId?: string | undefined;
  } | undefined;
}

export function computeCompactionSavings(snap: {
  readonly messagesBefore: number;
  readonly messagesAfter: number;
  readonly tokensBeforeEstimate: number;
  readonly tokensAfterEstimate: number;
}): { readonly compactedCount: number; readonly savedTokens: number; readonly savedPercent: number } {
  const compactedCount = Math.max(0, snap.messagesBefore - snap.messagesAfter);
  const savedTokens = Math.max(0, snap.tokensBeforeEstimate - snap.tokensAfterEstimate);
  const savedPercent =
    snap.tokensBeforeEstimate > 0
      ? Math.round((savedTokens / snap.tokensBeforeEstimate) * 100)
      : 0;
  return { compactedCount, savedTokens, savedPercent };
}

export function CompactionRestoreCard(props: {
  readonly client: GoodVibesClient | null;
  readonly sessionId?: string | undefined;
  readonly messageCount: number;
  readonly disabled?: boolean | undefined;
  readonly handoffText?: string | undefined;
  readonly snapshotsOverride?: readonly CompactionSnapshotSummary[] | undefined;
  readonly onRestored: () => void;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const {
    client,
    sessionId,
    messageCount,
    disabled = false,
    handoffText,
    snapshotsOverride,
    onRestored,
    onNotify,
  } = props;
  const [snapshots, setSnapshots] = useState<CompactionSnapshotSummary[]>(() =>
    snapshotsOverride ? [...snapshotsOverride] : [],
  );
  const [expanded, setExpanded] = useState(false);
  const [confirmSnap, setConfirmSnap] = useState<CompactionSnapshotSummary | null>(null);
  const [restoring, setRestoring] = useState(false);
  const restoringRef = useRef(false);
  const restoreGenRef = useRef(0);
  const mountedRef = useRef(true);
  const activeClientRef = useRef<GoodVibesClient | null>(client);
  activeClientRef.current = client;
  const activeSessionIdRef = useRef<string | undefined>(sessionId);
  activeSessionIdRef.current = sessionId;
  const isCurrentContext = (reqClient: GoodVibesClient | null, reqSessionId: string | undefined): boolean =>
    mountedRef.current && activeClientRef.current === reqClient && activeSessionIdRef.current === reqSessionId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      restoreGenRef.current += 1;
      restoringRef.current = false;
    };
  }, []);

  useEffect(() => {
    // Never retain a pending compaction restore confirmation or in-flight state across host or session switches
    restoreGenRef.current += 1;
    restoringRef.current = false;
    setConfirmSnap(null);
    setRestoring(false);
    setExpanded(false);
  }, [client, sessionId]);

  useEffect(() => {
    // Reconcile open restore confirmation modal if a turn begins running
    if (disabled) {
      setConfirmSnap(null);
    }
  }, [disabled]);

  useEffect(() => {
    if (snapshotsOverride !== undefined) {
      setSnapshots([...snapshotsOverride]);
      return undefined;
    }
    if (!client || !sessionId) {
      setSnapshots([]);
      return undefined;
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
    return () => {
      cancelled = true;
    };
  }, [client, sessionId, messageCount, snapshotsOverride]);

  if (snapshots.length === 0) return null;
  const latest = snapshots[0]!;
  const { compactedCount, savedTokens, savedPercent } = computeCompactionSavings(latest);
  const effectiveHandoff = (handoffText ?? latest.handoffText ?? '').trim();
  const restoreBlocked = disabled || restoring;

  return (
    <>
      <div className="gv-compaction-card gv-compaction-restore-card" role="region" aria-label="Context compaction history">
        <div className="gv-row-between">
          <button
            type="button"
            className="gv-icon-btn"
            style={{ padding: 0, color: 'var(--text-primary)' }}
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <History size={13} />
            <strong>
              Context compacted ({compactedCount} message{compactedCount === 1 ? '' : 's'} compressed · {latest.strategy})
            </strong>
          </button>
          <div className="gv-row">
            {savedTokens > 0 && (
              <span className="gv-pill gv-pill-ok">
                ~{savedTokens.toLocaleString()} tok saved{savedPercent > 0 ? ` (${savedPercent}%)` : ''}
              </span>
            )}
            <button
              type="button"
              className="gv-btn"
              disabled={restoreBlocked}
              title={disabled ? 'Wait for the active turn to finish before restoring context' : 'Restore pre-compaction context'}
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
              ~{latest.tokensBeforeEstimate.toLocaleString()} → ~{latest.tokensAfterEstimate.toLocaleString()} tokens
              {savedPercent > 0 ? ` (${savedPercent}% saved)` : ''} ·{' '}
              {new Date(latest.timestamp).toLocaleString()}
            </div>
            {effectiveHandoff && (
              <div className="gv-compaction-handoff">
                <div className="gv-section-label">Compaction Handoff Summary</div>
                <pre className="gv-code" style={{ whiteSpace: 'pre-wrap' }}>{effectiveHandoff}</pre>
              </div>
            )}
            {snapshots.length > 1 && (
              <div className="gv-dest-stack">
                <div className="gv-section-label">Earlier Snapshots ({snapshots.length - 1})</div>
                {snapshots.slice(1).map((snap) => {
                  const s = computeCompactionSavings(snap);
                  return (
                    <div key={snap.snapshotId} className="gv-row-between">
                      <span>
                        {new Date(snap.timestamp).toLocaleTimeString()} · {snap.strategy} ({snap.messagesBefore} → {snap.messagesAfter} msgs
                        {s.savedPercent > 0 ? `, ${s.savedPercent}% saved` : ''})
                      </span>
                      <button
                        type="button"
                        className="gv-btn"
                        disabled={restoreBlocked}
                        title={disabled ? 'Wait for active turn to finish' : 'Restore this snapshot'}
                        onClick={() => setConfirmSnap(snap)}
                      >
                        Restore
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      <ConfirmDialog
        open={confirmSnap !== null && !disabled}
        title="Restore Pre-Compaction Context?"
        message={`This restores the ${confirmSnap?.messagesBefore ?? 0}-message transcript captured before the ${confirmSnap?.strategy ?? ''} compaction snapshot (${confirmSnap?.snapshotId ?? ''}).`}
        confirmLabel="Restore Context"
        confirmDisabled={disabled || restoring}
        onCancel={() => setConfirmSnap(null)}
        onConfirm={async () => {
          const reqClient = client;
          const reqSessionId = sessionId;
          if (!reqClient || !reqSessionId || !confirmSnap || disabled || restoringRef.current) return;
          const target = confirmSnap;
          const reqGen = ++restoreGenRef.current;
          restoringRef.current = true;
          setConfirmSnap(null);
          setRestoring(true);
          try {
            await reqClient.call('compaction.restore', { sessionId: reqSessionId, snapshotRef: target.snapshotId });
            if (restoreGenRef.current !== reqGen || !isCurrentContext(reqClient, reqSessionId)) return;
            onNotify('Restored pre-compaction context snapshot', 'success');
            onRestored();
          } catch (err) {
            if (
              restoreGenRef.current === reqGen
              && isCurrentContext(reqClient, reqSessionId)
              && !isStepUpCancelledError(err)
            ) {
              onNotify(errMsg(err), 'error');
            }
          } finally {
            if (restoreGenRef.current === reqGen) {
              restoringRef.current = false;
              if (isCurrentContext(reqClient, reqSessionId)) {
                setRestoring(false);
              }
            }
          }
        }}
      />
    </>
  );
}
