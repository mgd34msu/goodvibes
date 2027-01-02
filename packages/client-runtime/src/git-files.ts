/** What all apps make of the answers of Git: the names of what is compared, and the lists of changed files. */

/** What is said for a branch. `git.branches` names `HEAD` as the current one when no branch is checked out. */
export const branchName = (ref: string, isFirstWord = false): string =>
  (ref === 'HEAD' ? `${isFirstWord ? 'The' : 'the'} commit that is checked out` : ref);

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

/** By name. A renamed file is there under both. */
export function statesByName(status: readonly GitFileState[]): ReadonlyMap<string, GitFileState> {
  const states = new Map<string, GitFileState>();
  for (const s of status) {
    states.set(s.path, s);
    if (s.oldPath && s.indexStatus === 'R') states.set(s.oldPath, { path: s.oldPath, indexStatus: 'D', worktreeStatus: ' ' });
  }
  return states;
}

/** What Git has to be told for a file besides its name. */
export interface PathsOfFile {
  /** What it was called in the last commit, when that is another name. */
  readonly renamedFrom?: string | undefined;
  /** For `git add` and `git reset`: a renamed file is two paths. */
  readonly toStage: readonly string[];
  readonly toUnstage: readonly string[];
}

/**
 * The comparison with what is staged tells the old name of a renamed file, and the one of what is not staged doesn't. But
 * `git.status` does. `isStagedView`: the file is from the former.
 */
export function pathsOfFile(
  { path, oldPath }: Pick<GitFileState, 'path' | 'oldPath'>,
  states: ReadonlyMap<string, GitFileState>,
  isStagedView: boolean,
): PathsOfFile {
  const state = states.get(path);
  const renamedFrom = oldPath ?? (state?.indexStatus === 'R' ? state.oldPath : undefined);
  const paths = renamedFrom ? [path, renamedFrom] : [path];
  return {
    ...(renamedFrom ? { renamedFrom } : {}),
    toStage: paths.filter((one) => { const s = states.get(one); return s ? isInFolder(s) : !isStagedView; }),
    toUnstage: paths.filter((one) => { const s = states.get(one); return s ? isInIndex(s) : isStagedView; }),
  };
}

/** The views of the changes: all of them since the last commit, a part of them, or those of the files that one chat has changed. */
export type ChangesView = 'head' | 'unstaged' | 'staged' | 'chat';

/** Said in a view without a file. `isClean`: nothing was changed in the folder at all. */
export function nothingInView(view: ChangesView, isClean: boolean): string {
  if (isClean || view === 'head') return 'Nothing was changed since the last commit.';
  if (view === 'chat') return 'None of the changes are from this chat.';
  return view === 'staged' ? 'Nothing is staged.' : 'All changes are staged.';
}
