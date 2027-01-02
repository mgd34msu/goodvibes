import { useEffect, useRef, useSyncExternalStore, type Dispatch, type SetStateAction } from 'react';
import { GitCommitHorizontal, X } from 'lucide-react';
import { commitDoneLine, commitHooksLine, commitRunLine, splitCommitError, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { CommitOutcome } from '@goodvibes/contracts';
import { folderCommits } from '../lib/folder-commits.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import type { DecideTrust } from './FolderTrust.tsx';

/** Makes a commit in `cwd`, shows which hook runs, and can stop it. */
export function CommitBox({ client, cwd, message, onMessage, stageAll, onStageAll, trustChanges, onDecideTrust, onChanged, onNotify }: {
  readonly client: GoodVibesClient;
  readonly cwd: string;
  readonly message: string;
  readonly onMessage: Dispatch<SetStateAction<string>>;
  readonly stageAll: boolean;
  /** Nothing leaves it to what is staged. */
  readonly onStageAll: (stageAll: boolean | null) => void;
  /** Goes up when the user has decided about a folder. */
  readonly trustChanges: number;
  readonly onDecideTrust?: DecideTrust | undefined;
  /** Something was committed, or a hook may have changed files. */
  readonly onChanged: () => void;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const commits = folderCommits(client, cwd);
  const { state, isCommitting, run, outcome, wasFollowed, refusedMessage } = useSyncExternalStore(commits.subscribe, commits.read);
  const isShown = useRef(true);
  const latest = useRef({ message, onMessage, onChanged });
  latest.current = { message, onMessage, onChanged };

  useEffect(() => {
    isShown.current = true;
    return () => { isShown.current = false; };
  }, []);

  useEffect(() => { if (trustChanges > 0) void commits.load(); }, [commits, trustChanges]);

  // The commit was refused while the panel was closed, or after the page was loaded anew.
  useEffect(() => {
    if (!latest.current.message && refusedMessage) latest.current.onMessage(refusedMessage);
  }, [commits, refusedMessage]);

  const wasCommitting = useRef(isCommitting);
  useEffect(() => {
    if (wasCommitting.current && !isCommitting) latest.current.onChanged();
    wasCommitting.current = isCommitting;
  }, [isCommitting]);

  const commit = async (): Promise<void> => {
    const text = message.trim();
    const ended = text ? await commits.commit(text, stageAll) : null;
    // The page has moved on to another computer.
    if (!ended || (!isShown.current && client.getState().connection !== 'connected')) return;
    if ('error' in ended) {
      onNotify(splitCommitError(ended.error).head, 'error');
      return;
    }
    onMessage((now) => (now.trim() === text ? '' : now));
    onStageAll(null);
    onNotify(commitDoneLine(ended.result), ended.result.afterwards ? 'info' : 'success');
  };

  const hooksNote = state ? commitHooksLine(state) : '';
  return (
    <>
      <div className="gv-row-between">
        <label className="gv-check-label" style={{ fontSize: 12 }}>
          <input type="checkbox" checked={stageAll} onChange={(e) => onStageAll(e.target.checked)} />
          Commit everything, also what is not staged
        </label>
      </div>
      <div className="gv-row-wrap">
        <input
          data-kept
          className="gv-input"
          style={{ flex: '1 1 150px', minWidth: 0 }}
          placeholder="What you changed"
          value={message}
          onChange={(e) => onMessage(e.target.value)}
        />
        <button type="button" className="gv-btn gv-btn-accent" disabled={isCommitting || !message.trim()} onClick={() => void commit()}>
          <GitCommitHorizontal size={13} /> {isCommitting ? 'Committing…' : 'Commit'}
        </button>
      </div>
      {isCommitting && run && (run.hook || run.isStopping) && (
        <div className="gv-row-between gv-commit-run">
          <span role="status">{commitRunLine(run)}</span>
          {run.hook && (
            <button type="button" className="gv-btn" onClick={() => void commits.stop().catch((err: unknown) => onNotify(errMsg(err), 'error'))}>
              {run.isStopping ? 'Stop Now' : 'Stop'}
            </button>
          )}
        </div>
      )}
      {outcome && <CommitReport outcome={outcome} wasFollowed={wasFollowed} onDismiss={commits.dismiss} />}
      {state && hooksNote && (
        <div className="gv-row-between gv-commit-note">
          <span className="gv-muted">{hooksNote}</span>
          {onDecideTrust && state.hooks.length > 0 && !state.isTrusted && (
            <button type="button" className="gv-btn" onClick={() => void onDecideTrust(state.trustFolder, true)}>Trust Folder</button>
          )}
        </div>
      )}
    </>
  );
}

function CommitReport({ outcome, wasFollowed, onDismiss }: {
  readonly outcome: CommitOutcome;
  readonly wasFollowed: boolean;
  readonly onDismiss: () => void;
}) {
  const isRefused = 'error' in outcome;
  const { head, output } = isRefused
    ? splitCommitError(outcome.error)
    : {
        head: wasFollowed ? commitDoneLine(outcome.result) : [outcome.result.leftOut, outcome.result.afterwards].filter(Boolean).join(' '),
        output: outcome.result.hookOutput ?? '',
      };
  if (!head && !output) return null;
  const isBad = isRefused || outcome.result.afterwards !== undefined;
  return (
    <div className="gv-commit-report">
      <div className="gv-row-between">
        <strong role={isRefused ? 'alert' : wasFollowed ? 'status' : undefined} className={isBad ? 'gv-text-danger' : undefined}>{head || 'The hooks printed:'}</strong>
        <button type="button" className="gv-icon-btn" aria-label="Close" onClick={onDismiss}><X size={13} /></button>
      </div>
      {output && <pre className="gv-commit-output" tabIndex={0}>{output}</pre>}
    </div>
  );
}
