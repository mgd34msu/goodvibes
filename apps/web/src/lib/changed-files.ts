import { parseUnifiedDiff, type ParsedDiffFile } from './diff-parser.ts';

/** What `git.status` says of a file. */
export interface GitFileState {
  readonly path: string;
  readonly oldPath?: string | undefined;
  readonly indexStatus?: string | undefined;
  readonly worktreeStatus?: string | undefined;
}

/** What `git.diff` says of the changes, new files included. */
export interface GitChanges {
  readonly diff: string;
  /** Given when the diff is cut: every file it would have, with its number of lines. */
  readonly counts?: ReadonlyArray<{
    readonly path: string;
    readonly oldPath?: string | undefined;
    readonly added: number;
    readonly removed: number;
  }> | undefined;
  /** Changed files that Git can't read. */
  readonly unreadable?: readonly string[] | undefined;
}

export interface ChangedFile extends ParsedDiffFile {
  readonly isStaged: boolean;
  readonly isUnstaged: boolean;
  /** Git was not told of the file yet, so nothing could bring it back. */
  readonly isNew: boolean;
  /** Not all of its lines are here yet. */
  readonly isCut: boolean;
  /** What `git add` and `git reset` have to be told for it: a renamed file is two paths. */
  readonly toStage: readonly string[];
  readonly toUnstage: readonly string[];
}

const isConflicted = (s: GitFileState): boolean =>
  s.indexStatus === 'U' || s.worktreeStatus === 'U' || (s.indexStatus === s.worktreeStatus && (s.indexStatus === 'A' || s.indexStatus === 'D'));
const isInIndex = (s: GitFileState): boolean => !isConflicted(s) && Boolean(s.indexStatus) && !/[ ?!]/.test(s.indexStatus!);
const isInFolder = (s: GitFileState): boolean => isConflicted(s) || (Boolean(s.worktreeStatus) && s.worktreeStatus !== ' ');

/** Whether some of the changes are staged and others are not. */
export const isPartlyStaged = (files: readonly GitFileState[]): boolean => files.some(isInIndex) && files.some(isInFolder);

function withoutLines(path: string, additions: number, deletions: number, text?: string): ParsedDiffFile {
  return { path, additions, deletions, lines: text ? [{ kind: 'meta', text }] : [], hunks: [] };
}

/** The folders of these files and those around them, each with a slash at its end. */
function foldersOf(paths: Iterable<string>): Set<string> {
  const folders = new Set<string>();
  for (const path of paths) {
    for (let end = path.lastIndexOf('/'); end > 0; end = path.lastIndexOf('/', end - 1)) {
      const folder = path.slice(0, end + 1);
      if (folders.has(folder)) break;
      folders.add(folder);
    }
  }
  return folders;
}

/** `file` with all of its lines, from a diff of it alone. */
export function withAllLines(file: ChangedFile, changes: GitChanges): ChangedFile {
  const loaded = parseUnifiedDiff(changes.diff).find((f) => f.path === file.path);
  // Even alone it can be too long.
  const count = changes.counts?.find((f) => f.path === file.path);
  const missing = count && loaded ? count.added + count.removed - loaded.additions - loaded.deletions : 0;
  return {
    ...file,
    lines: loaded?.lines ?? [{ kind: 'meta', text: 'No lines changed.' }],
    hunks: loaded?.hunks ?? [],
    isCut: false,
    ...(missing > 0 ? { missingLines: missing } : {}),
  };
}

/** Brings together what Git says of the files (`status`) and of their lines (`changes`). */
export function listChangedFiles(
  changes: GitChanges,
  status: readonly GitFileState[],
  mode: 'head' | 'unstaged' | 'staged',
): ChangedFile[] {
  const files = new Map(parseUnifiedDiff(changes.diff).map((file) => [file.path, file]));
  const countOf = new Map((changes.counts ?? []).map((count) => [count.path, count]));
  for (const { path, oldPath, added, removed } of countOf.values()) {
    if (!files.has(path)) files.set(path, { ...withoutLines(path, added, removed), ...(oldPath ? { oldPath } : {}) });
  }
  const unreadable = new Set(changes.unreadable);

  const states = new Map<string, GitFileState>();
  for (const s of status) {
    states.set(s.path, s);
    if (s.oldPath && s.indexStatus === 'R') states.set(s.oldPath, { path: s.oldPath, indexStatus: 'D', worktreeStatus: ' ' });
  }
  const moved = new Set([...files.values()].map((file) => file.oldPath));
  const folders = foldersOf(files.keys());
  for (const s of status) {
    const isShown = mode === 'staged' ? isInIndex(s) : mode === 'unstaged' ? isInFolder(s) : true;
    if (!isShown || files.has(s.path) || moved.has(s.path)) continue;
    // Git names a folder in which everything is new, the diff names what is in it.
    if (folders.has(s.path)) continue;
    files.set(s.path, withoutLines(s.path, 0, 0, s.path.endsWith('/')
      ? 'This folder is a Git repository of its own.'
      : unreadable.has(s.path)
        ? 'Git cannot read this file.'
        : mode === 'head' && isInIndex(s)
          ? 'It is as in the last commit again, but a change to it is staged.'
          : 'No lines changed.'));
  }

  return [...files.values()].map((file) => {
    const paths = file.oldPath ? [file.path, file.oldPath] : [file.path];
    const toUnstage = paths.filter((path) => { const s = states.get(path); return s ? isInIndex(s) : mode === 'staged'; });
    const toStage = paths.filter((path) => { const s = states.get(path); return s ? isInFolder(s) : mode !== 'staged'; });
    const count = countOf.get(file.path);
    const isNew = !file.oldPath && toUnstage.length === 0 && (states.get(file.path)?.indexStatus ?? '?') === '?';
    return {
      ...file,
      additions: count?.added ?? file.additions,
      deletions: count?.removed ?? file.deletions,
      isStaged: toUnstage.length > 0,
      isUnstaged: toStage.length > 0 && !isNew,
      isNew,
      isCut: count !== undefined && (count.added !== file.additions || count.removed !== file.deletions || (file.lines.length === 0)),
      toStage,
      toUnstage,
    };
  });
}
