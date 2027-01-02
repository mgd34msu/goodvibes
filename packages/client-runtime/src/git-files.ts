/** What the lists of changed files in all apps make of the answer of `git.status`. */

/** What `git.status` says of a file. */
export interface GitFileState {
  readonly path: string;
  readonly oldPath?: string | undefined;
  readonly indexStatus?: string | undefined;
  readonly worktreeStatus?: string | undefined;
}

export const isConflicted = ({ indexStatus, worktreeStatus }: GitFileState): boolean =>
  indexStatus === 'U' || worktreeStatus === 'U' || (indexStatus === worktreeStatus && (indexStatus === 'A' || indexStatus === 'D'));

/** Something about it is staged. */
export const isInIndex = (s: GitFileState): boolean => !isConflicted(s) && Boolean(s.indexStatus) && !/[ ?!]/.test(s.indexStatus!);

/** Something about it is not staged. */
export const isInFolder = (s: GitFileState): boolean => isConflicted(s) || (Boolean(s.worktreeStatus) && s.worktreeStatus !== ' ');

/** The views of the changes: all of them since the last commit, a part of them, or those of the files that one chat has changed. */
export type ChangesView = 'head' | 'unstaged' | 'staged' | 'chat';

/** Said in a view without a file. `isClean`: nothing was changed in the folder at all. */
export function nothingInView(view: ChangesView, isClean: boolean): string {
  if (isClean || view === 'head') return 'Nothing was changed since the last commit.';
  if (view === 'chat') return 'None of the changes are from this chat.';
  return view === 'staged' ? 'Nothing is staged.' : 'All changes are staged.';
}
