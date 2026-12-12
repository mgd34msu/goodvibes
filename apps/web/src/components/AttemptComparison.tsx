import { useMemo, useState } from 'react';
import { Award, Scale } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { computeLineDiff } from '../lib/line-diff.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { ConfirmDialog } from './Overlays.tsx';

export interface ContractAttemptView {
  readonly id: string;
  readonly contractId: string;
  readonly label: string;
  readonly driverId: string;
  readonly model?: string | undefined;
  readonly summary: string;
  readonly score?: number | undefined;
  readonly winner: boolean;
}

interface JudgeVerdict {
  readonly evaluatedBy: string;
  readonly satisfied: boolean;
  readonly reason?: string | undefined;
}

export function AttemptComparison(props: {
  readonly client: GoodVibesClient | null;
  readonly contractId: string;
  readonly contractGoal: string;
  readonly attempts: readonly ContractAttemptView[];
  readonly onWinnerPicked: () => Promise<void>;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const { client, contractId, contractGoal, attempts, onWinnerPicked, onNotify } = props;
  const [selectedWinnerId, setSelectedWinnerId] = useState<string>(
    () => attempts.find((a) => a.winner)?.id ?? attempts[0]?.id ?? '',
  );
  const [leftId, setLeftId] = useState<string>('');
  const [rightId, setRightId] = useState<string>('');
  const [confirmPick, setConfirmPick] = useState<ContractAttemptView | null>(null);
  const [judgingId, setJudgingId] = useState<string | null>(null);
  const [verdicts, setVerdicts] = useState<Record<string, JudgeVerdict>>({});

  const effectiveLeft = attempts.find((a) => a.id === leftId) ?? attempts[0];
  const effectiveRight = attempts.find((a) => a.id === rightId) ?? attempts[1];

  const diff = useMemo(() => {
    if (!effectiveLeft || !effectiveRight || effectiveLeft.id === effectiveRight.id) return null;
    return computeLineDiff(effectiveLeft.summary, effectiveRight.summary);
  }, [effectiveLeft, effectiveRight]);

  const askJudge = async (att: ContractAttemptView): Promise<void> => {
    if (!client) return;
    setJudgingId(att.id);
    try {
      const res = await client.call<JudgeVerdict>('contracts.judgeDeliverable', {
        acceptanceCriteria: [contractGoal || 'Deliverable satisfies contract goal'],
        summary: att.summary,
        evidence: `${att.label} (${att.driverId}${att.model ? ` / ${att.model}` : ''}): ${att.summary}`,
        finalAnswer: att.summary,
      });
      setVerdicts((prev) => ({ ...prev, [att.id]: res }));
      onNotify(
        res.evaluatedBy === 'system-one'
          ? `Judge verdict for ${att.label}: ${res.satisfied ? 'Accepted' : 'Needs review'}`
          : (res.reason ?? 'Owner review required (no System One judge configured)'),
        res.satisfied ? 'success' : 'info',
      );
    } catch (err) {
      onNotify(errMsg(err), 'error');
    } finally {
      setJudgingId(null);
    }
  };

  if (attempts.length === 0) {
    return <div className="gv-muted" style={{ fontSize: 12 }}>No candidate attempts recorded yet.</div>;
  }

  const chosenAttempt = attempts.find((a) => a.id === selectedWinnerId) ?? attempts[0]!;

  return (
    <div className="gv-dest-stack">
      <div className="gv-attempt-grid" role="radiogroup" aria-label="Best-of-N candidate attempts">
        {attempts.map((att) => {
          const isSelected = att.id === chosenAttempt.id;
          const verdict = verdicts[att.id];
          return (
            <div key={att.id} className={`gv-attempt-card ${isSelected ? 'selected' : ''}`}>
              <div className="gv-row-between">
                <label className="gv-row" style={{ cursor: 'pointer' }}>
                  <input
                    type="radio"
                    name={`winner-${contractId}`}
                    checked={isSelected}
                    onChange={() => setSelectedWinnerId(att.id)}
                  />
                  <strong>{att.label}</strong>
                </label>
                <div className="gv-row">
                  <span className="gv-pill">{att.driverId}</span>
                  {att.score !== undefined && <span className="gv-pill gv-pill-ok">{att.score}</span>}
                  {att.winner && <span className="gv-pill gv-pill-ok"><Award size={11} /> Winner</span>}
                </div>
              </div>
              {att.model && <div className="gv-muted" style={{ fontSize: 11 }}>{att.model}</div>}
              <pre className="gv-code" style={{ maxHeight: 160, overflowY: 'auto' }}>{att.summary}</pre>
              <div className="gv-row-between">
                <button
                  type="button"
                  className="gv-btn"
                  disabled={judgingId === att.id}
                  onClick={() => void askJudge(att)}
                >
                  <Scale size={12} /> {judgingId === att.id ? 'Judging…' : 'Ask the Judge'}
                </button>
                {verdict && (
                  <span className={`gv-pill ${verdict.satisfied ? 'gv-pill-ok' : 'gv-pill-warn'}`}>
                    {verdict.evaluatedBy === 'system-one'
                      ? (verdict.satisfied ? 'Judge: pass' : 'Judge: review')
                      : 'Judge: manual'}
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <div className="gv-row-between">
        <span className="gv-muted" style={{ fontSize: 12 }}>
          Selected candidate: <strong>{chosenAttempt.label}</strong>
        </span>
        <button
          type="button"
          className="gv-btn gv-btn-accent"
          disabled={chosenAttempt.winner}
          onClick={() => setConfirmPick(chosenAttempt)}
        >
          <Award size={13} /> {chosenAttempt.winner ? 'Current Winner' : `Promote ${chosenAttempt.label} as Winner`}
        </button>
      </div>

      {attempts.length >= 2 && effectiveLeft && effectiveRight && (
        <div className="gv-card" style={{ background: 'var(--bg-canvas)' }}>
          <div className="gv-row-between">
            <strong>Unified Attempt Diff</strong>
            <div className="gv-row">
              <select className="gv-select" aria-label="Left attempt" value={effectiveLeft.id} onChange={(e) => setLeftId(e.target.value)}>
                {attempts.map((a) => <option key={a.id} value={a.id}>{a.label} ({a.driverId})</option>)}
              </select>
              <span className="gv-muted">vs</span>
              <select className="gv-select" aria-label="Right attempt" value={effectiveRight.id} onChange={(e) => setRightId(e.target.value)}>
                {attempts.map((a) => <option key={a.id} value={a.id}>{a.label} ({a.driverId})</option>)}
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
            <div className="gv-muted" style={{ fontSize: 12 }}>Select two distinct attempts to diff.</div>
          )}
        </div>
      )}

      <ConfirmDialog
        open={confirmPick !== null}
        title="Promote Winning Attempt?"
        message={`Mark "${confirmPick?.label ?? ''}" (${confirmPick?.driverId ?? ''}) as the winning deliverable and complete this contract?`}
        confirmLabel="Promote Winner"
        onCancel={() => setConfirmPick(null)}
        onConfirm={async () => {
          if (!client || !confirmPick) return;
          const target = confirmPick;
          setConfirmPick(null);
          try {
            await client.call('contracts.attempts.pickWinner', {
              contractId,
              attemptId: target.id,
            });
            await onWinnerPicked();
            onNotify(`Promoted ${target.label} as contract winner`, 'success');
          } catch (err) {
            onNotify(errMsg(err), 'error');
          }
        }}
      />
    </div>
  );
}
