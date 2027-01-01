/** Deleting a chat, as the apps ask about it. */
import { GoodVibesRpcError } from './rpc-error.ts';

/** A worktree of a deleted chat that is still there, because something is only in it. */
export interface LeftWorktree {
  readonly worktreePath: string;
  readonly branchName?: string | undefined;
  readonly reason?: string | undefined;
  /** What would be lost with it. A service up to 4.4.0 gives only the reason. */
  readonly lost?: readonly string[] | undefined;
  /** Why it stays when nothing in it would be lost, as a sentence. */
  readonly why?: string | undefined;
}

/** The same with the place of the worktree. */
export const staysText = (worktreePath: string, why: string): string => `The worktree at ${worktreePath} has nothing that would be lost. ${why}`;

/** Said before it is done. */
export const deleteChatText = (title: string): string =>
  `"${title}" and its checkpoints are deleted for good. Its worktree stays when it has uncommitted files or commits that aren't merged.`;

/** Removes these worktrees and takes each that is gone out of `left`. One that can't be removed doesn't keep the others. */
export async function removeLeftWorktrees(
  left: LeftWorktree[],
  deleteWith: (params: Readonly<Record<string, unknown>>) => Promise<{ readonly worktreeRemoved?: boolean | undefined } | undefined>,
): Promise<void> {
  const refusals = new Set<string>();
  for (const worktree of [...left]) {
    const { worktreePath, branchName } = worktree;
    try {
      const done = await deleteWith({ forceDeleteWorktree: true, worktreePath, ...(branchName ? { branchName } : {}) });
      if (done?.worktreeRemoved) left.splice(left.indexOf(worktree), 1);
      else refusals.add(`The worktree at ${worktreePath} was not removed.`);
    } catch (err) {
      // Without the service, or without a confirmation it asks for, none of the others goes either.
      if (!(err instanceof GoodVibesRpcError)) throw err;
      refusals.add(err.message);
    }
  }
  if (refusals.size > 0) throw new Error([...refusals].join('\n'));
}
