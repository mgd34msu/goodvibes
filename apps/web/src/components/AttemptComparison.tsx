import { memo, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { AlertTriangle, Award, FileDiff, FileText, MessageSquare, Scale } from 'lucide-react';
import {
  comparableText, comparedLine, computeLineDiff, judgedWork, judgeLine, nameOfProgram, takeAttempt, whyNotTaken,
  type ContractCriterion, type GoodVibesClient, type JudgeVerdict,
} from '@goodvibes/client-runtime';
import { parseUnifiedDiff } from '../lib/diff-parser.ts';
import { usePlaceState } from '../lib/page-state.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { useIsThere } from '../lib/use-on-change.ts';
import { LIST_PAGE_ROWS } from '../lib/use-paged-list.ts';
import { AttemptTotal } from './ConversationTotal.tsx';
import { DiffLine, DiffRows } from './DiffRows.tsx';
import { LoadMore } from './LoadMore.tsx';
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
}

/** The files an attempt changed. They are read and drawn again only when they are other ones, not with every other change on the page. */
const AttemptChanges = memo(function AttemptChanges({ attemptId, changes, isOpen, onOpen }: {
  readonly attemptId: string;
  readonly changes: string;
  readonly isOpen: boolean;
  readonly onOpen: Dispatch<SetStateAction<string | null>>;
}) {
  const files = useMemo(() => parseUnifiedDiff(changes), [changes]);
  const [drawnFiles, setDrawnFiles] = useState(LIST_PAGE_ROWS);
  if (files.length === 0) return null;
  return (
    <div className="gv-dest-stack">
      <button type="button" className="gv-btn" onClick={() => onOpen((prev) => (prev === attemptId ? null : attemptId))}>
        <FileDiff size={12} /> {isOpen ? 'Hide' : 'Show'} Changes ({files.length} file{files.length === 1 ? '' : 's'})
      </button>
      {isOpen && (
        <div className="gv-dest-stack">
          {files.slice(0, drawnFiles).map((file) => (
            <div key={file.path} className="gv-diff-file">
              <div className="gv-diff-file-head">
                <span className="gv-mono">{file.path}</span>
                <span>
                  <span className="gv-text-success">+{file.additions}</span>{' '}
                  <span className="gv-text-danger">-{file.deletions}</span>
                </span>
              </div>
              <DiffRows count={file.lines.length} maxHeight={180} row={(at) => <DiffLine key={at} {...file.lines[at]!} />} />
            </div>
          ))}
          <LoadMore shown={drawnFiles} hasMore={drawnFiles < files.length} onMore={() => setDrawnFiles((n) => n + LIST_PAGE_ROWS)} />
        </div>
      )}
    </div>
  );
});

const ROW_KINDS = { same: ['', '  '], add: ['add', '+ '], del: ['del', '- '] } as const;

/** Two attempts line by line. Both can have thousands of lines, so they are compared and drawn again only when one of them is another one. */
const ComparedAttempts = memo(function ComparedAttempts({ left, right, leftLabel, rightLabel }: {
  readonly left: string;
  readonly right: string;
  readonly leftLabel: string;
  readonly rightLabel: string;
}) {
  const { rows, additions, deletions } = useMemo(() => computeLineDiff(left, right), [left, right]);
  return (
    <>
      <div className="gv-muted" style={{ fontSize: 12 }}>{comparedLine(leftLabel, rightLabel, additions + deletions === 0)}</div>
      <DiffRows
        count={rows.length}
        maxHeight={220}
        row={(at) => {
          const { kind, text } = rows[at]!;
          const [color, sign] = ROW_KINDS[kind];
          return <DiffLine key={at} kind={color} sign={sign} text={text} />;
        }}
      />
    </>
  );
});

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

export function resolveInitialWinnerId(attempts: readonly ContractAttemptView[], currentId: string): string {
  if (currentId && attempts.some((a) => a.id === currentId)) return currentId;
  return attempts.find((a) => a.winner)?.id ?? attempts[0]?.id ?? '';
}

/** A contract can have hundreds of attempts: they are drawn again only when what is passed in changes. */
export const AttemptComparison = memo(function AttemptComparison(props: {
  readonly client: GoodVibesClient | null;
  readonly contractId: string;
  /** How far the contract is. */
  readonly status?: string | undefined;
  readonly criteria?: readonly ContractCriterion[] | undefined;
  readonly attempts: readonly ContractAttemptView[];
  /** All chats there are: that of an attempt can have been deleted. */
  readonly chats: ReadonlyArray<{ readonly id: string }>;
  readonly onOpenChat: (sessionId: string) => void;
  readonly onWinnerPicked: () => Promise<void>;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const { client, contractId, status, criteria, attempts, chats, onOpenChat, onWinnerPicked, onNotify } = props;
  /** The attempt that was clicked on. Until then it is the winner, which can be on a later page, or the first one. */
  const [clickedId, setClickedId] = usePlaceState(`attempts.clicked ${contractId}`, '');
  const [leftId, setLeftId] = usePlaceState(`attempts.left ${contractId}`, '');
  const [rightId, setRightId] = usePlaceState(`attempts.right ${contractId}`, '');
  const [expandedDiffId, setExpandedDiffId] = usePlaceState<string | null>(`attempts.changes ${contractId}`, null);
  /** The attempt whose text is shown whole, not only its start. */
  const [wholeId, setWholeId] = usePlaceState<string | null>(`attempts.whole ${contractId}`, null);
  const [confirmPick, setConfirmPick] = useState<ContractAttemptView | null>(null);
  const [promoting, setPromoting] = useState(false);
  const promotingRef = useRef(false);
  const promoteGenRef = useRef(0);
  const [judgingIds, setJudgingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [verdicts, setVerdicts] = useState<Readonly<Record<string, JudgeVerdict & { readonly work: string }>>>({});
  const isThere = useIsThere();
  const activeClientRef = useRef<GoodVibesClient | null>(client);
  activeClientRef.current = client;
  const activeContractIdRef = useRef<string>(contractId);
  activeContractIdRef.current = contractId;
  const isCurrentContext = (reqClient: GoodVibesClient | null, reqContractId: string): boolean =>
    isThere.current && activeClientRef.current === reqClient && activeContractIdRef.current === reqContractId;

  const shownFor = useRef({ client, contractId });
  useEffect(() => {
    const before = shownFor.current;
    shownFor.current = { client, contractId };
    // Its tab is opened again, or the page has only now found its computer
    if (before.contractId === contractId && (before.client === client || !before.client)) return;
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

  const whyNotOf = (att: ContractAttemptView): string | undefined => whyNotTaken({ ...att, hasFailed: isAttemptFailed(att) }, attempts, status);

  // The question closes when its attempt can't be taken any more
  useEffect(() => {
    setConfirmPick((prev) => {
      const latest = prev && attempts.find((a) => a.id === prev.id);
      return latest && whyNotOf(latest) === undefined ? latest : null;
    });
  }, [attempts, status]);

  const effectiveLeft = attempts.find((a) => a.id === leftId) ?? attempts[0];
  const effectiveRight = attempts.find((a) => a.id === rightId) ?? attempts[1];

  const chatIds = useMemo(() => new Set(chats.map(({ id }) => id)), [chats]);
  /** The verdicts that still count. */
  const shownVerdicts = useMemo(() => new Map(attempts.flatMap((att) => {
    const given = verdicts[att.id];
    return given && given.work === judgedWork(att, criteria) ? [[att.id, given] as const] : [];
  })), [attempts, verdicts, criteria]);

  const askJudge = async (att: ContractAttemptView): Promise<void> => {
    const reqClient = client;
    const reqContractId = contractId;
    if (!reqClient || judgingIds.has(att.id)) return;
    const work = judgedWork(att, criteria);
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
      if (!res.modelFailed) setVerdicts((prev) => ({ ...prev, [att.id]: { ...res, work } }));
      onNotify(judgeLine(att.label, res), res.satisfied ? 'success' : res.modelFailed ? 'error' : 'info');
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
  const whyNot = whyNotOf(chosenAttempt);

  return (
    <div className="gv-dest-stack">
      <div className="gv-attempt-grid" role="radiogroup" aria-label="Attempts to choose from">
        {attempts.map((att) => {
          const isSelected = att.id === chosenAttempt.id;
          const verdict = shownVerdicts.get(att.id);
          const effectiveStatus = getAttemptEffectiveStatus(att);
          const isFailed = isAttemptFailed(att);
          const isPassed = isAttemptPassed(att);
          const chatId = att.sessionId !== undefined && chatIds.has(att.sessionId) ? att.sessionId : undefined;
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
                <AttemptTotal client={client} sessionId={att.sessionId} state={att.isPaused ? 'paused' : effectiveStatus ?? ''} />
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
              {att.unifiedDiff && (
                <AttemptChanges attemptId={att.id} changes={att.unifiedDiff} isOpen={expandedDiffId === att.id} onOpen={setExpandedDiffId} />
              )}
              <div className="gv-row-between">
                <div className="gv-row-wrap">
                  {chatId !== undefined && (
                    <button type="button" className="gv-btn" aria-label={`Open Chat of ${att.label}`} onClick={() => onOpenChat(chatId)}>
                      <MessageSquare size={12} /> Open Chat
                    </button>
                  )}
                  <button
                    type="button"
                    className="gv-btn"
                    disabled={judgingIds.has(att.id)}
                    onClick={() => void askJudge(att)}
                  >
                    <Scale size={12} /> {judgingIds.has(att.id) ? 'Judging…' : 'Ask the Judge'}
                  </button>
                </div>
                {verdict && (
                  <span className={`gv-pill ${verdict.satisfied ? 'gv-pill-ok' : verdict.checkResult === 'fail' ? 'gv-pill-danger' : 'gv-pill-warn'}`}>
                    {verdict.evaluatedBy !== 'system-one' ? 'Not judged'
                      : verdict.satisfied ? 'Judge: does what is asked'
                        : verdict.checkResult === 'fail' ? 'Judge: doesn\'t do what is asked' : 'Judge: look at it yourself'}
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <div className="gv-row-between">
        <span className="gv-muted" style={{ fontSize: 12 }}>
          Selected: <strong>{chosenAttempt.label}</strong>{whyNot && `. ${whyNot}`}
        </span>
        <button
          type="button"
          className="gv-btn gv-btn-accent"
          disabled={promoting || whyNot !== undefined}
          onClick={() => {
            if (!promotingRef.current) setConfirmPick(chosenAttempt);
          }}
        >
          <Award size={13} /> {promoting ? 'Taking it…' : chosenAttempt.winner ? 'Taken' : `Take ${chosenAttempt.label}…`}
        </button>
      </div>

      {attempts.length >= 2 && effectiveLeft && effectiveRight && (
        <div className="gv-card" style={{ background: 'var(--bg-canvas)' }}>
          <div className="gv-row-between">
            <strong>Compare Two Attempts</strong>
            <div className="gv-row-wrap">
              <select className="gv-select" aria-label="Left attempt" value={effectiveLeft.id} onChange={(e) => setLeftId(e.target.value)}>
                {attempts.map((a) => <option key={a.id} value={a.id}>{a.label} ({nameOfProgram(a.driverId)})</option>)}
              </select>
              <span className="gv-muted">vs</span>
              <select className="gv-select" aria-label="Right attempt" value={effectiveRight.id} onChange={(e) => setRightId(e.target.value)}>
                {attempts.map((a) => <option key={a.id} value={a.id}>{a.label} ({nameOfProgram(a.driverId)})</option>)}
              </select>
            </div>
          </div>
          {effectiveLeft.id !== effectiveRight.id ? (
            <ComparedAttempts
              key={`${effectiveLeft.id} ${effectiveRight.id}`}
              left={comparableText(effectiveLeft)}
              right={comparableText(effectiveRight)}
              leftLabel={effectiveLeft.label}
              rightLabel={effectiveRight.label}
            />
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
          if (!latestTarget || whyNotOf(latestTarget)) {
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
            const said = await takeAttempt(reqClient, reqContractId, target);
            if (!isCurrentContext(reqClient, reqContractId)) return;
            await onWinnerPicked();
            if (isCurrentContext(reqClient, reqContractId)) onNotify(said, 'success');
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
});
