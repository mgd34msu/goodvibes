/** Deleting a chat, as the apps ask about it. */

/** A worktree of a deleted chat that is still there, because something is only in it. */
export interface LeftWorktree {
  readonly worktreePath: string;
  readonly branchName?: string | undefined;
  readonly reason?: string | undefined;
  /** What would be lost with it. A service up to 4.4.0 gives only the reason. */
  readonly lost?: readonly string[] | undefined;
}

/** Said before it is done. */
export const deleteChatText = (title: string): string =>
  `"${title}" and its checkpoints are deleted for good. Its worktree stays when it has uncommitted files or commits that aren't merged.`;
