/** Asks whether a chat is to be deleted, deletes it, and says what is left of it. */
import type { RefObject } from 'react';
import { deleteChatText, type LeftWorktree } from '@goodvibes/client-runtime';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { ConfirmDialog } from './Overlays.tsx';
import type { LeftOfChat } from './RemainingWorktrees.tsx';

export interface SessionDeleteRpcResult {
  readonly ok?: boolean | undefined;
  readonly worktreePreserved?: boolean | undefined;
  readonly worktreeRemoved?: boolean | undefined;
  readonly removedWorktreePaths?: readonly string[] | undefined;
  readonly worktreePath?: string | undefined;
  readonly branchName?: string | undefined;
  readonly preservedWorktrees?: readonly LeftWorktree[] | undefined;
  readonly warning?: string | undefined;
}

const CHAT_DELETED = 'The chat was deleted.';

/**
 * Format user-facing status for `session.delete`, surfacing any preserved managed worktree warning.
 */
export function formatSessionDeleteOutcome(
  res: SessionDeleteRpcResult | null | undefined,
): {
  readonly preserved: boolean;
  readonly message: string;
  readonly worktreePath?: string | undefined;
  readonly branchName?: string | undefined;
  readonly preservedWorktrees?: readonly LeftWorktree[] | undefined;
} {
  if (res?.worktreePreserved) {
    const fallback = res.worktreePath
      ? `The chat is deleted. Its worktree at ${res.worktreePath} stays, because it has uncommitted files or unmerged commits.`
      : 'The chat is deleted. Its worktree stays, because it has uncommitted files or unmerged commits.';
    return {
      preserved: true,
      message: res.warning?.trim() || fallback,
      ...(res.worktreePath ? { worktreePath: res.worktreePath } : {}),
      ...(res.branchName ? { branchName: res.branchName } : {}),
      ...(res.preservedWorktrees && res.preservedWorktrees.length > 0
        ? { preservedWorktrees: res.preservedWorktrees }
        : {}),
    };
  }
  return { preserved: false, message: CHAT_DELETED };
}

export function DeleteChat({ sessionId, title, mayRemoveWorktrees, call, hostEpochRef, deletedHereRef, onClose, onDeleted, onLeft, onNotify }: {
  readonly sessionId: string;
  /** What the chat is called. */
  readonly title: string;
  /** Whether worktrees that stay can be removed from here as well. */
  readonly mayRemoveWorktrees: boolean;
  readonly call: <T>(method: string, params: Record<string, unknown>) => Promise<T>;
  /** Another number as soon as another machine is open. */
  readonly hostEpochRef: RefObject<number>;
  /** Gets the chat that is deleted from here, as the service can tell everybody of it before it has answered. */
  readonly deletedHereRef: RefObject<string | undefined>;
  readonly onClose: () => void;
  readonly onDeleted: (sessionId: string) => void;
  /** Asks about the worktrees that are still there. */
  readonly onLeft: (left: LeftOfChat) => void;
  readonly onNotify: Notify;
}) {
  const remove = async (): Promise<void> => {
    onClose();
    deletedHereRef.current = sessionId;
    const reqEpoch = hostEpochRef.current;
    try {
      const res = await call<SessionDeleteRpcResult>('session.delete', { sessionId });
      if (hostEpochRef.current !== reqEpoch) return;
      onDeleted(sessionId);
      const { preserved, message, ...worktrees } = formatSessionDeleteOutcome(res);
      const isAskable = preserved && mayRemoveWorktrees;
      onNotify(preserved && !isAskable ? message : CHAT_DELETED, 'info');
      if (isAskable) onLeft({ sessionId, warning: message, ...worktrees });
    } catch (err) {
      if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
    }
  };
  return (
    <ConfirmDialog
      open
      title="Delete This Chat?"
      message={deleteChatText(title)}
      confirmLabel="Delete"
      danger
      onCancel={onClose}
      onConfirm={remove}
    />
  );
}
