import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Award, FileDiff, FileText, Scale } from 'lucide-react';
import { nameOfProgram, type GoodVibesClient } from '@goodvibes/client-runtime';
import { parseUnifiedDiff } from '../lib/diff-parser.ts';
import { computeLineDiff } from '../lib/line-diff.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { ConfirmDialog } from './Overlays.tsx';

export interface ContractAttemptView {
  readonly id: string;
  readonly contractId: string;
  readonly label: string;
  readonly driverId: string;
  readonly model?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly summary: string;
  readonly answer?: string | undefined;
  readonly diffStat?: string | undefined;
  readonly unifiedDiff?: string | undefined;
  readonly verificationStatus?: 'pending' | 'passed' | 'failed' | undefined;
  readonly isPaused?: boolean | undefined;
  readonly decisionId?: string | undefined;
  readonly score?: number | undefined;
  readonly winner: boolean;
  readonly status?: 'running' | 'completed' | 'failed' | 'cancelled' | undefined;
  readonly failureReason?: string | undefined;
  readonly diff?: string | undefined;
  readonly tokensUsed?: number | undefined;
  readonly costUsd?: number | undefined;
  readonly toolCalls?: number | undefined;
}

export function getAttemptUnifiedDiff(att: ContractAttemptView): string | undefined {
  return att.unifiedDiff ?? att.diff;
}

const parsedDiffs = new WeakMap<ContractAttemptView, ReturnType<typeof parseUnifiedDiff>>();

/** The files an attempt changed. Read once for each attempt, since a contract can have hundreds of them. */
function worktreeDiffOf(att: ContractAttemptView): ReturnType<typeof parseUnifiedDiff> {
  const known = parsedDiffs.get(att);
  if (known) return known;
  const rawDiff = getAttemptUnifiedDiff(att);
  const parsed = rawDiff ? parseUnifiedDiff(rawDiff) : [];
  parsedDiffs.set(att, parsed);
  return parsed;
}

export function getAttemptEffectiveStatus(
  att: ContractAttemptView,
): 'pending' | 'running' | 'passed' | 'completed' | 'failed' | 'cancelled' | undefined {
  return att.verificationStatus ?? att.status;
}

export function isAttemptFailed(att: ContractAttemptView): boolean {
  const status = getAttemptEffectiveStatus(att);
  return status === 'failed' || status === 'cancelled';
}

export function isAttemptPassed(att: ContractAttemptView): boolean {
  const status = getAttemptEffectiveStatus(att);
  return status === 'passed' || status === 'completed';
}

interface JudgeVerdict {
  readonly evaluatedBy: string;
  readonly satisfied: boolean;
  readonly reason?: string | undefined;
  /** How many characters of a very long answer the decision model did not get. */
  readonly leftOut?: number | undefined;
}

export function resolveInitialWinnerId(attempts: readonly ContractAttemptView[], currentId: string): string {
  if (currentId && attempts.some((a) => a.id === currentId)) return currentId;
  return attempts.find((a) => a.winner)?.id ?? attempts[0]?.id ?? '';
}

export function AttemptComparison(props: {
  readonly client: GoodVibesClient | null;
  readonly contractId: string;
  readonly attempts: readonly ContractAttemptView[];
  readonly onWinnerPicked: () => Promise<void>;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const { client, contractId, attempts, onWinnerPicked, onNotify } = props;
  /** The attempt that was clicked on. Until then it is the winner, which can be on a later page, or the first one. */
  const [clickedId, setClickedId] = useState('');
  const [leftId, setLeftId] = useState<string>('');
  const [rightId, setRightId] = useState<string>('');
  const [expandedDiffId, setExpandedDiffId] = useState<string | null>(null);
  /** The attempt whose text is shown whole, not only its start. */
  const [wholeId, setWholeId] = useState<string | null>(null);
  const [confirmPick, setConfirmPick] = useState<ContractAttemptView | null>(null);
  const [promoting, setPromoting] = useState(false);
  const promotingRef = useRef(false);
  const promoteGenRef = useRef(0);
  const [judgingIds, setJudgingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [verdicts, setVerdicts] = useState<Record<string, JudgeVerdict>>({});
  const mountedRef = useRef(true);
  const activeClientRef = useRef<GoodVibesClient | null>(client);
  activeClientRef.current = client;
  const activeContractIdRef = useRef<string>(contractId);
  activeContractIdRef.current = contractId;
  const isCurrentContext = (reqClient: GoodVibesClient | null, reqContractId: string): boolean =>
    mountedRef.current && activeClientRef.current === reqClient && activeContractIdRef.current === reqContractId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      promoteGenRef.current += 1;
      promotingRef.current = false;
    };
  }, []);

  useEffect(() => {
    promoteGenRef.current += 1;
    promotingRef.current = false;
    setPromoting(false);
    setConfirmPick(null);
    setJudgingIds(new Set());
    setVerdicts({});
    setExpandedDiffId(null);
    setWholeId(null);
    setClickedId('');
    setLeftId('');
    setRightId('');
  }, [client, contractId]);

  // Reconcile/close confirmPick if the staged candidate becomes ineligible (failed/cancelled/winner/removed).
  useEffect(() => {
    setConfirmPick((prev) => {
      if (!prev) return null;
      const latest = attempts.find((a) => a.id === prev.id);
      if (!latest || latest.winner || isAttemptFailed(latest)) return null;
      return latest;
    });
  }, [attempts]);

  const effectiveLeft = attempts.find((a) => a.id === leftId) ?? attempts[0];
  const effectiveRight = attempts.find((a) => a.id === rightId) ?? attempts[1];

  const diff = useMemo(() => {
    if (!effectiveLeft || !effectiveRight || effectiveLeft.id === effectiveRight.id) return null;
    const leftDiff = getAttemptUnifiedDiff(effectiveLeft);
    const rightDiff = getAttemptUnifiedDiff(effectiveRight);
    const leftText = leftDiff?.trim() ? leftDiff : effectiveLeft.summary;
    const rightText = rightDiff?.trim() ? rightDiff : effectiveRight.summary;
    return computeLineDiff(leftText, rightText);
  }, [effectiveLeft, effectiveRight]);

  const askJudge = async (att: ContractAttemptView): Promise<void> => {
    const reqClient = client;
    const reqContractId = contractId;
    if (!reqClient || judgingIds.has(att.id)) return;
    setJudgingIds((prev) => {
      const next = new Set(prev);
      next.add(att.id);
      return next;
    });
    try {
      const res = await reqClient.call<JudgeVerdict>('contracts.judgeDeliverable', {
        contractId: reqContractId,
        attemptId: att.id,
      });
      if (!isCurrentContext(reqClient, reqContractId)) return;
      setVerdicts((prev) => ({ ...prev, [att.id]: res }));
      onNotify(
        res.evaluatedBy === 'system-one'
          ? `${att.label} ${res.satisfied ? 'does what the contract asks' : 'needs a look from you'}.${res.leftOut === undefined ? '' : ` The answer is too long for the decision model: it read the beginning and the end, without ${res.leftOut.toLocaleString()} characters between them.`}`
          : (res.reason ?? 'No decision model is set up, so look at this one yourself.'),
        res.satisfied ? 'success' : 'info',
      );
    } catch (err) {
      if (isCurrentContext(reqClient, reqContractId) && !isStepUpCancelledError(err)) {
        onNotify(errMsg(err), 'error');
      }
    } finally {
      if (isCurrentContext(reqClient, reqContractId)) {
        setJudgingIds((prev) => {
          if (!prev.has(att.id)) return prev;
          const next = new Set(prev);
          next.delete(att.id);
          return next;
        });
      }
    }
  };

  if (attempts.length === 0) {
    return <div className="gv-muted" style={{ fontSize: 12 }}>No attempts yet.</div>;
  }

  const chosenId = resolveInitialWinnerId(attempts, clickedId);
  const chosenAttempt = attempts.find((a) => a.id === chosenId) ?? attempts[0]!;

  return (
    <div className="gv-dest-stack">
      <div className="gv-attempt-grid" role="radiogroup" aria-label="Attempts to choose from">
        {attempts.map((att) => {
          const isSelected = att.id === chosenAttempt.id;
          const verdict = verdicts[att.id];
          const effectiveStatus = getAttemptEffectiveStatus(att);
          const isFailed = isAttemptFailed(att);
          const isPassed = isAttemptPassed(att);
          const parsedWorktreeDiff = worktreeDiffOf(att);
          return (
            <div key={att.id} className={`gv-attempt-card ${isSelected ? 'selected' : ''}`}>
              <div className="gv-row-between">
                <label className="gv-row" style={{ cursor: 'pointer' }}>
                  <input
                    type="radio"
                    name={`winner-${contractId}`}
                    checked={isSelected}
                    onChange={() => setClickedId(att.id)}
                  />
                  <strong>{att.label}</strong>
                </label>
                <div className="gv-row-wrap">
                  <span className="gv-pill">{nameOfProgram(att.driverId)}</span>
                  {effectiveStatus && (
                    <span className={`gv-pill ${isFailed ? 'gv-pill-danger' : isPassed ? 'gv-pill-ok' : ''}`}>
                      {isFailed && <AlertTriangle size={10} />} {att.isPaused ? 'paused' : effectiveStatus}
                    </span>
                  )}
                  {att.score !== undefined && <span className="gv-pill gv-pill-ok">{att.score}</span>}
                  {att.winner && <span className="gv-pill gv-pill-ok"><Award size={11} /> Winner</span>}
                </div>
              </div>
              <div className="gv-row-wrap gv-muted" style={{ fontSize: 11 }}>
                {att.model && <span>{att.model}</span>}
                {att.tokensUsed !== undefined && <span>{att.tokensUsed.toLocaleString()} tokens</span>}
                {att.costUsd !== undefined && <span>${att.costUsd.toFixed(4)}</span>}
                {att.toolCalls !== undefined && <span>{att.toolCalls} tool call{att.toolCalls === 1 ? '' : 's'}</span>}
              </div>
              {att.failureReason && (
                <div
                  className="gv-text-danger"
                  style={{ fontSize: 12, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 160, overflowY: 'auto' }}
                >
                  Why it failed: {att.failureReason}
                </div>
              )}
              <pre className="gv-code" style={wholeId === att.id ? undefined : { maxHeight: 160, overflowY: 'auto' }}>
                {wholeId === att.id ? att.answer : att.summary}
              </pre>
              {att.answer !== undefined && att.answer.length > att.summary.length && (
                <button
                  type="button"
                  className="gv-btn"
                  aria-expanded={wholeId === att.id}
                  onClick={() => setWholeId((prev) => (prev === att.id ? null : att.id))}
                >
                  <FileText size={12} /> {wholeId === att.id ? 'Show Less' : isFailed ? 'Show Whole Failure' : 'Show Whole Answer'}
                </button>
              )}
              {parsedWorktreeDiff.length > 0 && (
                <div className="gv-dest-stack">
                  <button
                    type="button"
                    className="gv-btn"
                    onClick={() => setExpandedDiffId((prev) => (prev === att.id ? null : att.id))}
                  >
                    <FileDiff size={12} /> {expandedDiffId === att.id ? 'Hide' : 'Show'} Changes ({parsedWorktreeDiff.length} file{parsedWorktreeDiff.length === 1 ? '' : 's'})
                  </button>
                  {expandedDiffId === att.id && (
                    <div className="gv-dest-stack">
                      {parsedWorktreeDiff.map((file) => (
                        <div key={file.path} className="gv-diff-file">
                          <div className="gv-diff-file-head">
                            <span className="gv-mono">{file.path}</span>
                            <span>
                              <span className="gv-text-success">+{file.additions}</span>{' '}
                              <span className="gv-text-danger">-{file.deletions}</span>
                            </span>
                          </div>
                          <div className="gv-diff-body" style={{ maxHeight: 180 }}>
                            {file.lines.map((line, i) => (
                              <div key={i} className={`gv-diff-line ${line.kind}`}>{line.text || ' '}</div>
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
              <div className="gv-row-between">
                <button
                  type="button"
                  className="gv-btn"
                  disabled={judgingIds.has(att.id)}
                  onClick={() => void askJudge(att)}
                >
                  <Scale size={12} /> {judgingIds.has(att.id) ? 'Judging…' : 'Ask the Judge'}
                </button>
                {verdict && (
                  <span className={`gv-pill ${verdict.satisfied ? 'gv-pill-ok' : 'gv-pill-warn'}`}>
                    {verdict.evaluatedBy === 'system-one'
                      ? (verdict.satisfied ? 'Judge: does what is asked' : 'Judge: look at it yourself')
                      : 'Not judged'}
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <div className="gv-row-between">
        <span className="gv-muted" style={{ fontSize: 12 }}>
          Selected: <strong>{chosenAttempt.label}</strong>
        </span>
        <button
          type="button"
          className="gv-btn gv-btn-accent"
          disabled={promoting || chosenAttempt.winner || isAttemptFailed(chosenAttempt)}
          onClick={() => {
            if (!promotingRef.current && !chosenAttempt.winner && !isAttemptFailed(chosenAttempt)) {
              setConfirmPick(chosenAttempt);
            }
          }}
        >
          <Award size={13} /> {promoting ? 'Taking it…' : chosenAttempt.winner ? 'Taken' : `Take ${chosenAttempt.label}…`}
        </button>
      </div>

      {attempts.length >= 2 && effectiveLeft && effectiveRight && (
        <div className="gv-card" style={{ background: 'var(--bg-canvas)' }}>
          <div className="gv-row-between">
            <strong>Compare Two Attempts</strong>
            <div className="gv-row">
              <select className="gv-select" aria-label="Left attempt" value={effectiveLeft.id} onChange={(e) => setLeftId(e.target.value)}>
                {attempts.map((a) => <option key={a.id} value={a.id}>{a.label} ({nameOfProgram(a.driverId)})</option>)}
              </select>
              <span className="gv-muted">vs</span>
              <select className="gv-select" aria-label="Right attempt" value={effectiveRight.id} onChange={(e) => setRightId(e.target.value)}>
                {attempts.map((a) => <option key={a.id} value={a.id}>{a.label} ({nameOfProgram(a.driverId)})</option>)}
              </select>
            </div>
          </div>
          {diff ? (
            <div className="gv-diff-body" style={{ maxHeight: 220 }}>
              {diff.rows.map((row, idx) => (
                <div key={idx} className={`gv-diff-line ${row.kind === 'add' ? 'add' : row.kind === 'del' ? 'del' : ''}`}>
                  {row.kind === 'add' ? '+ ' : row.kind === 'del' ? '- ' : '  '}
                  {row.text || ' '}
                </div>
              ))}
            </div>
          ) : (
            <div className="gv-muted" style={{ fontSize: 12 }}>Choose two different attempts.</div>
          )}
        </div>
      )}

      <ConfirmDialog
        open={confirmPick !== null}
        title="Take This Attempt?"
        message={`The changes of "${confirmPick?.label ?? ''}" (${nameOfProgram(confirmPick?.driverId ?? '')}) go into your project, and the contract is finished.`}
        confirmLabel="Take It"
        onCancel={() => setConfirmPick(null)}
        onConfirm={async () => {
          const reqClient = client;
          const reqContractId = contractId;
          if (!reqClient || !confirmPick || promotingRef.current) return;
          const latestTarget = attempts.find((a) => a.id === confirmPick.id);
          if (!latestTarget || latestTarget.winner || isAttemptFailed(latestTarget)) {
            setConfirmPick(null);
            onNotify('This attempt has changed since and can no longer be taken.', 'info');
            return;
          }
          const target = latestTarget;
          const reqPromoteGen = ++promoteGenRef.current;
          promotingRef.current = true;
          setPromoting(true);
          setConfirmPick(null);
          try {
            const res = await reqClient.call<{
              readonly ok?: boolean | undefined;
              readonly merged?: boolean | undefined;
              readonly conflicted?: boolean | undefined;
              readonly conflictFiles?: readonly string[] | undefined;
              readonly error?: string | undefined;
            }>('contracts.attempts.pickWinner', {
              contractId: reqContractId,
              attemptId: target.id,
            });
            if (!isCurrentContext(reqClient, reqContractId)) return;
            if (!res || res.ok !== true) {
              const conflictDetail = res?.conflicted && Array.isArray(res.conflictFiles) && res.conflictFiles.length > 0
                ? ` (${res.conflictFiles.slice(0, 5).join(', ')}${res.conflictFiles.length > 5 ? ', …' : ''})`
                : '';
              const failureText = (typeof res?.error === 'string' && res.error.trim())
                ? `${res.error.trim()}${conflictDetail}`
                : (res?.conflicted
                  ? `Its changes conflict with files that changed since${conflictDetail}`
                  : `${target.label} could not be taken.`);
              onNotify(failureText, 'error');
              return;
            }
            await onWinnerPicked();
            if (isCurrentContext(reqClient, reqContractId)) {
              onNotify(`${target.label} is taken, and the contract is finished.`, 'success');
            }
          } catch (err) {
            if (isCurrentContext(reqClient, reqContractId) && !isStepUpCancelledError(err)) {
              onNotify(errMsg(err), 'error');
            }
          } finally {
            if (promoteGenRef.current === reqPromoteGen) {
              promotingRef.current = false;
              if (isCurrentContext(reqClient, reqContractId)) {
                setPromoting(false);
              }
            }
          }
        }}
      />
    </div>
  );
}
