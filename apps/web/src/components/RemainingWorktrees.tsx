/** After a chat was deleted: what is only in its worktrees that are still there, and whether they are to go too. */
import type { RefObject } from 'react';
import { removeLeftWorktrees, staysText, type LeftWorktree } from '@goodvibes/client-runtime';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { ConfirmDialog } from './Overlays.tsx';

export interface LeftOfChat {
  readonly sessionId: string;
  readonly warning: string;
  readonly worktreePath?: string | undefined;
  readonly branchName?: string | undefined;
  readonly preservedWorktrees?: readonly LeftWorktree[] | undefined;
}

export function RemainingWorktrees({ left, call, hostEpochRef, onClose, onNotify }: {
  readonly left: LeftOfChat;
  readonly call: <T>(method: string, params: Record<string, unknown>) => Promise<T>;
  /** Another number as soon as another machine is open. */
  readonly hostEpochRef: RefObject<number>;
  readonly onClose: () => void;
  readonly onNotify: Notify;
}) {
  const { sessionId, warning, worktreePath, branchName, preservedWorktrees } = left;
  const remove = async (): Promise<void> => {
    onClose();
    const reqEpoch = hostEpochRef.current;
    const isOpen = (): boolean => hostEpochRef.current === reqEpoch;
    const deleteWith = (params: Readonly<Record<string, unknown>>) => call<{ readonly worktreeRemoved?: boolean | undefined } | undefined>('session.delete', { sessionId, ...params });
    const worktrees: readonly LeftWorktree[] = preservedWorktrees?.length ? preservedWorktrees : worktreePath ? [{ worktreePath, branchName }] : [];
    try {
      if (worktrees.length === 0) {
        const done = await deleteWith({ forceDeleteWorktree: true });
        if (!isOpen()) return;
        if (done?.worktreeRemoved === true) onNotify('Removed the worktree', 'info');
        else onNotify('The worktree was not removed.', 'error');
        return;
      }
      await removeLeftWorktrees([...worktrees], (which) => {
        if (!isOpen()) throw new Error('Another machine is open now.');
        return deleteWith(which);
      });
      if (isOpen()) onNotify('Removed the worktree', 'info');
    } catch (err) {
      if (isOpen() && !isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
    }
  };
  return (
    <ConfirmDialog
      open
      title="Remove the Chat's Worktree Too?"
      message={preservedWorktrees ? 'The chat is deleted, and its worktree is still there. You can remove it together with its branch.' : warning}
      confirmLabel="Remove Anyway"
      danger
      onCancel={onClose}
      onConfirm={remove}
    >
      {preservedWorktrees?.map((wt) => (
        <div key={wt.worktreePath} style={{ margin: '0 0 12px', fontSize: 13, overflowWrap: 'anywhere' }}>
          {wt.why ? staysText(wt.worktreePath, wt.why) : wt.lost?.length === 0
            ? `The worktree${wt.branchName ? ` on the branch "${wt.branchName}"` : ''} at ${wt.worktreePath} has ${wt.reason ?? 'unmerged commits'}, which are on another branch or a remote as well.`
            : `This is only in the worktree${wt.branchName ? ` on the branch "${wt.branchName}"` : ''} at ${wt.worktreePath}, and is lost for good:`}
          <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
            {(wt.lost ?? (wt.reason ? [wt.reason] : [])).map((line) => <li key={line}>{line}</li>)}
          </ul>
        </div>
      ))}
    </ConfirmDialog>
  );
}
