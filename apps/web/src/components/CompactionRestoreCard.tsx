import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, History, RotateCcw } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { useReadingByItself, useReadings, type WhyRead } from '../lib/readings.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { ConfirmDialog } from './Overlays.tsx';
import { ReadingLine } from './ReadingLine.tsx';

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

const WAIT = 'This can be undone once the reply has ended.';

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
  readonly isConnected: boolean;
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
    isConnected,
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
  const { readings, read } = useReadings(client);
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

  const load = (why?: WhyRead): void => {
    if (!client || !sessionId || snapshotsOverride !== undefined) return;
    void read<{ readonly snapshots?: readonly CompactionSnapshotSummary[] }>(sessionId, 'compaction.snapshots', { sessionId }, ({ snapshots: found = [] }) => {
      if (activeSessionIdRef.current !== sessionId) return;
      setSnapshots([...found].sort((a, b) => b.timestamp - a.timestamp || b.snapshotId.localeCompare(a.snapshotId)));
    }, why);
  };
  useEffect(() => setSnapshots(snapshotsOverride ? [...snapshotsOverride] : []), [client, sessionId, snapshotsOverride]);
  useReadingByItself(client, isConnected, messageCount, load, sessionId);

  const latest = snapshots[0];
  const reading = readings[sessionId ?? ''];
  const problem = reading?.problem === undefined
    ? null
    : <ReadingLine reading={reading} what="The times this chat was shortened" onLoad={() => load({ isByPerson: true })} />;
  if (!latest) return problem;
  const { compactedCount, savedTokens, savedPercent } = computeCompactionSavings(latest);
  const effectiveHandoff = (handoffText ?? latest.handoffText ?? '').trim();
  const restoreBlocked = disabled || restoring;

  return (
    <>
      {problem}
      <div className="gv-compaction-card gv-compaction-restore-card" role="region" aria-label="How the chat was shortened">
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
              Shortened for the model{compactedCount > 0 ? `: ${latest.messagesBefore} messages became ${latest.messagesAfter}` : ''}
            </strong>
          </button>
          <div className="gv-row">
            {savedTokens > 0 && (
              <span className="gv-pill gv-pill-ok">
                about {savedTokens.toLocaleString()} tokens less{savedPercent > 0 ? ` (${savedPercent}%)` : ''}
              </span>
            )}
            <button
              type="button"
              className="gv-btn"
              disabled={restoreBlocked}
              title={disabled ? WAIT : undefined}
              onClick={() => setConfirmSnap(latest)}
            >
              <RotateCcw size={12} /> Undo the shortening…
            </button>
          </div>
        </div>
        {expanded && (
          <div className="gv-dest-stack" style={{ marginTop: 4 }}>
            <div className="gv-muted">
              {new Date(latest.timestamp).toLocaleString()}, {latest.trigger === 'manual' ? 'by you' : 'by itself, because the chat was getting too long for the model'}.
              {' '}Before about {latest.tokensBeforeEstimate.toLocaleString()} tokens, after it about {latest.tokensAfterEstimate.toLocaleString()}.
            </div>
            {effectiveHandoff && (
              <div className="gv-compaction-handoff">
                <div className="gv-section-label">What the model reads instead</div>
                <pre className="gv-code" style={{ whiteSpace: 'pre-wrap' }}>{effectiveHandoff}</pre>
              </div>
            )}
            {snapshots.length > 1 && (
              <div className="gv-dest-stack">
                <div className="gv-section-label">Shortened earlier</div>
                {snapshots.slice(1).map((snap) => {
                  const s = computeCompactionSavings(snap);
                  return (
                    <div key={snap.snapshotId} className="gv-row-between">
                      <span>
                        {new Date(snap.timestamp).toLocaleString()}: {snap.messagesBefore} messages became {snap.messagesAfter}
                        {s.savedPercent > 0 ? `, ${s.savedPercent}% fewer tokens` : ''}
                      </span>
                      <button
                        type="button"
                        className="gv-btn"
                        disabled={restoreBlocked}
                        title={disabled ? WAIT : undefined}
                        onClick={() => setConfirmSnap(snap)}
                      >
                        Undo this one…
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
        title="Undo the Shortening?"
        message={`The model then reads the ${confirmSnap?.messagesBefore ?? 0} messages from before it again instead of their summary, which takes more tokens.`}
        confirmLabel="Undo It"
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
            onNotify('The shortening is undone.', 'success');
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
