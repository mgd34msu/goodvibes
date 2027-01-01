import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, History, RotateCcw } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { mayCall } from '@goodvibes/contracts';
import { useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { useRights } from '../lib/rights.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { ConfirmDialog } from './Overlays.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';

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
  /** The summary the chat has, when this stands in its place. */
  readonly handoffText?: string | undefined;
  /** What can be done from that place. */
  readonly actions?: ReactNode | undefined;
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
    actions,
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

  /** Whoever opened the chat with a link sees its messages and nothing of this. */
  const mayRead = mayCall(useRights(), 'compaction.snapshots');
  const load = (why?: WhyRead): void => {
    if (!client || !sessionId || !mayRead || snapshotsOverride !== undefined) return;
    void read<{ readonly snapshots?: readonly CompactionSnapshotSummary[] }>(sessionId, 'compaction.snapshots', { sessionId }, ({ snapshots: found = [] }) => {
      if (activeSessionIdRef.current !== sessionId) return;
      setSnapshots([...found].sort((a, b) => b.timestamp - a.timestamp || b.snapshotId.localeCompare(a.snapshotId)));
    }, why);
  };
  useEffect(() => setSnapshots(snapshotsOverride ? [...snapshotsOverride] : []), [client, sessionId, snapshotsOverride]);
  useReadingByItself(client, isConnected, messageCount, load, sessionId);

  // The summary in the chat is the newest made by hand: one the agent made by itself changes nothing there. A copy of a chat has none of its own.
  const shown = handoffText === undefined ? snapshots[0] : snapshots.find(({ trigger }) => trigger === 'manual');
  const others = snapshots.filter((snap) => snap !== shown);
  const reading = readings[sessionId ?? ''];
  const problem = !mayRead || reading?.problem === undefined
    ? null
    : <LoadStatusLine reading={reading} what="The times this chat was shortened" onLoad={() => load({ isByPerson: true })} />;
  if (!shown && handoffText === undefined) return problem;
  const { compactedCount, savedTokens, savedPercent } = shown ? computeCompactionSavings(shown) : { compactedCount: 0, savedTokens: 0, savedPercent: 0 };
  const effectiveHandoff = (handoffText ?? shown?.handoffText ?? '').trim();
  const restoreBlocked = disabled || restoring;

  return (
    <>
      {problem}
      <div className="gv-compaction-card gv-compaction-restore-card" role="region" aria-label="How the chat was shortened">
        <div className="gv-row-between" style={{ flexWrap: 'wrap' }}>
          <button
            type="button"
            className="gv-icon-btn"
            style={{ padding: 0, maxWidth: '100%', justifyContent: 'flex-start', color: 'var(--text-primary)', textAlign: 'left' }}
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? <ChevronDown size={13} style={{ flex: 'none' }} /> : <ChevronRight size={13} style={{ flex: 'none' }} />}
            <History size={13} style={{ flex: 'none' }} />
            <strong>
              Shortened for the model{shown && compactedCount > 0 ? `: ${shown.messagesBefore} messages became ${shown.messagesAfter}` : ''}
            </strong>
          </button>
          <div className="gv-row" style={{ flexWrap: 'wrap' }}>
            {savedTokens > 0 && (
              <span className="gv-pill gv-pill-ok">
                about {savedTokens.toLocaleString()} tokens less{savedPercent > 0 ? ` (${savedPercent}%)` : ''}
              </span>
            )}
            {shown && (
              <button
                type="button"
                className="gv-btn"
                disabled={restoreBlocked}
                title={disabled ? WAIT : undefined}
                onClick={() => setConfirmSnap(shown)}
              >
                <RotateCcw size={12} /> Undo the shortening…
              </button>
            )}
            {actions}
          </div>
        </div>
        {expanded && (
          <div className="gv-dest-stack" style={{ marginTop: 4 }}>
            {shown && (
              <div className="gv-muted">
                {new Date(shown.timestamp).toLocaleString()}, {shown.trigger === 'manual' ? 'by you' : 'by itself, because the chat was getting too long for the model'}.
                {' '}Before about {shown.tokensBeforeEstimate.toLocaleString()} tokens, after it about {shown.tokensAfterEstimate.toLocaleString()}.
              </div>
            )}
            {effectiveHandoff && (
              <div className="gv-compaction-handoff">
                <div className="gv-section-label">The summary for the model</div>
                <pre className="gv-code" style={{ maxHeight: 360, overflow: 'auto', overflowWrap: 'anywhere' }}>{effectiveHandoff}</pre>
              </div>
            )}
            {others.length > 0 && (
              <div className="gv-dest-stack">
                <div className="gv-section-label">Also shortened</div>
                {others.map((snap) => {
                  const s = computeCompactionSavings(snap);
                  return (
                    <div key={snap.snapshotId} className="gv-row-between" style={{ flexWrap: 'wrap' }}>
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
