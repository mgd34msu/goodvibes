import { whyNotLoaded } from '@goodvibes/client-runtime';
import { sanitizeDisplayText, stripAllAnsi } from './ansi-sanitize.ts';
import { computeSemanticDiff } from './semantic-diff.ts';
import type { ChangedFileEntry, ChangesViewScope } from './modals/changes-diff.ts';

/** What `git.status` says of a file. */
export interface GitFileState {
  readonly path: string;
  readonly oldPath?: string | undefined;
  readonly indexStatus?: string | undefined;
  readonly worktreeStatus?: string | undefined;
}

export interface GitFileCount {
  readonly path: string;
  readonly oldPath?: string | undefined;
  readonly added: number;
  readonly removed: number;
}

/** What `git.diff` says of the changes. */
interface GitChanges {
  readonly diff?: string;
  /** Given when the diff is cut: every file it would have, with its number of lines. */
  readonly counts?: readonly GitFileCount[];
  /** Changed files that Git can't read. */
  readonly unreadable?: readonly string[];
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

type Call = <T>(method: string, params: Record<string, unknown>) => Promise<T>;

/** Past this many lines the names of changed functions are not worked out: it would hold up the screen. */
const MAX_LINES_FOR_NAMES = 20_000;

/**
 * Unquote a Git C-quoted path token (`"a/caf\303\251.ts"`), decoding octal UTF-8 byte escapes
 * and standard C escapes into a UTF-8 string. Unquoted tokens are returned unchanged.
 */
function unquoteGitPath(token: string): string {
  if (token.length < 2 || !token.startsWith('"') || !token.endsWith('"')) {
    return token;
  }
  const inner = token.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch === '\\' && i + 1 < inner.length) {
      const next = inner[i + 1]!;
      if (next >= '0' && next <= '7' && i + 3 < inner.length && /^[0-7]{3}$/.test(inner.slice(i + 1, i + 4))) {
        bytes.push(Number.parseInt(inner.slice(i + 1, i + 4), 8) & 0xff);
        i += 3;
        continue;
      }
      i += 1;
      switch (next) {
        case 'a': bytes.push(0x07); break;
        case 'b': bytes.push(0x08); break;
        case 't': bytes.push(0x09); break;
        case 'n': bytes.push(0x0a); break;
        case 'v': bytes.push(0x0b); break;
        case 'f': bytes.push(0x0c); break;
        case 'r': bytes.push(0x0d); break;
        case '"': bytes.push(0x22); break;
        case '\\': bytes.push(0x5c); break;
        default:
          for (const b of Buffer.from(next, 'utf8')) bytes.push(b);
          break;
      }
      continue;
    }
    for (const b of Buffer.from(ch, 'utf8')) bytes.push(b);
  }
  return Buffer.from(bytes).toString('utf8');
}

/** The name in a `--- a/…`, `+++ b/…` or `rename to …` line; undefined where there is no file. */
function readName(written: string, prefix: '' | 'a/' | 'b/'): string | undefined {
  // Behind a name with a space in it Git puts a tab.
  const name = unquoteGitPath(written.replace(/\t$/, ''));
  if (name === '/dev/null') return undefined;
  return name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

/** The new name in `diff --git a/… b/…`. A renamed file has lines of its own that name it. */
function readNameOfHeader(line: string): string {
  const names = line.slice('diff --git '.length);
  const quoted = / ("b\/(?:[^"\\]|\\.)*")$/.exec(names)?.[1];
  if (quoted) return readName(quoted, 'b/')!;
  // Both names are the same: `a/x y b/x y`.
  const half = (names.length - 1) / 2;
  if (names.slice(2, half) === names.slice(half + 3)) return names.slice(half + 3);
  return /^.+? b\/(.+)$/.exec(names)?.[1] ?? names;
}

interface FileChanges {
  path: string;
  oldPath?: string | undefined;
  added: number;
  removed: number;
  lines: string[];
  before: string[];
  after: string[];
  /** The `---` and `+++` line. */
  names: string[];
  firstHunk: string[];
  hunks: number;
  isNew: boolean;
  isDeleted: boolean;
  isBinary: boolean;
  isConflict: boolean;
  oldMode?: string | undefined;
  newMode?: string | undefined;
}

const changesOf = (path: string): FileChanges => ({
  path, added: 0, removed: 0, lines: [], before: [], after: [], names: [], firstHunk: [], hunks: 0,
  isNew: false, isDeleted: false, isBinary: false, isConflict: false,
});

/** Takes what `git diff` wrote apart by file. Every line of a change is kept as it is, with its mark. */
function splitDiff(diff: string): FileChanges[] {
  const files: FileChanges[] = [];
  let cur: FileChanges | undefined;
  /** How many versions a line is marked for; 0 outside of the changed text. A merge conflict compares with two. */
  let marks = 0;
  const start = (path: string): void => {
    cur = changesOf(path);
    files.push(cur);
    marks = 0;
  };
  const all = diff.split('\n');
  if (all.at(-1) === '') all.pop();
  for (const line of all) {
    if (line.startsWith('diff --git ')) {
      start(readNameOfHeader(line));
      continue;
    }
    if (line.startsWith('diff --cc ') || line.startsWith('diff --combined ')) {
      start(unquoteGitPath(line.slice(line.indexOf(' ', 7) + 1)));
      cur!.isConflict = true;
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('@@')) {
      marks = /^@+/.exec(line)![0].length - 1;
      cur.hunks += 1;
      cur.lines.push(line);
      if (cur.hunks === 1) cur.firstHunk.push(line);
      continue;
    }
    if (marks > 0) {
      // Git can be set to leave an empty line without its mark.
      const text = line === '' ? ' ' : line;
      const mark = text.slice(0, marks);
      if (!/^[ +\-\\]/.test(mark)) {
        marks = 0;
        continue;
      }
      cur.lines.push(text);
      if (cur.hunks === 1) cur.firstHunk.push(text);
      if (mark.startsWith('\\')) continue;
      const content = text.slice(marks);
      if (mark.includes('+')) {
        cur.added += 1;
        cur.after.push(content);
      } else if (mark.includes('-')) {
        cur.removed += 1;
        cur.before.push(content);
      } else {
        cur.before.push(content);
        cur.after.push(content);
      }
      continue;
    }
    if (line.startsWith('--- ')) {
      cur.names[0] = line;
      cur.path = readName(line.slice(4), 'a/') ?? cur.path;
    } else if (line.startsWith('+++ ')) {
      cur.names[1] = line;
      cur.path = readName(line.slice(4), 'b/') ?? cur.path;
    } else if (line.startsWith('rename from ')) {
      cur.oldPath = readName(line.slice('rename from '.length), '');
    } else if (line.startsWith('rename to ') || line.startsWith('copy to ')) {
      cur.path = readName(line.slice(line.indexOf(' to ') + 4), '') ?? cur.path;
    } else if (line.startsWith('new file mode ')) cur.isNew = true;
    else if (line.startsWith('deleted file mode ')) cur.isDeleted = true;
    else if (line.startsWith('old mode ')) cur.oldMode = line.slice('old mode '.length);
    else if (line.startsWith('new mode ')) cur.newMode = line.slice('new mode '.length);
    else if (line.startsWith('Binary files ')) cur.isBinary = true;
  }
  return files;
}

const isConflicted = (s: GitFileState): boolean =>
  s.indexStatus === 'U' || s.worktreeStatus === 'U' || (s.indexStatus === s.worktreeStatus && (s.indexStatus === 'A' || s.indexStatus === 'D'));
const isInIndex = (s: GitFileState): boolean => !isConflicted(s) && Boolean(s.indexStatus) && !/[ ?!]/.test(s.indexStatus!);
const isInFolder = (s: GitFileState): boolean => isConflicted(s) || (Boolean(s.worktreeStatus) && s.worktreeStatus !== ' ');

/** What happened to a file besides its changed lines. */
function describeFile(file: FileChanges): string {
  return [
    file.isConflict ? 'merge conflict' : '',
    file.isNew ? 'new' : '',
    file.isDeleted ? 'deleted' : '',
    file.oldPath ? `renamed from ${file.oldPath}` : '',
    file.oldMode && file.newMode ? `mode ${file.oldMode} → ${file.newMode}` : '',
    file.isBinary ? 'binary' : '',
  ].filter(Boolean).join(' · ');
}

/** Why there are no lines to show. */
function describeNoLines(file: FileChanges, isKnownToDiff: boolean, scope: ChangesViewScope): string {
  if (file.path.endsWith('/')) return 'This folder is a Git repository of its own.';
  if (file.isBinary) return 'A binary file has no lines to show.';
  if (file.isNew || file.isDeleted) return 'The file is empty.';
  if (file.oldPath || file.newMode) return 'Its text did not change.';
  if (file.path.includes('\ufffd')) return 'Its name is not in UTF-8, so its text cannot be shown.';
  if (file.isConflict) return 'One side of the merge has no text for this file.';
  if (!isKnownToDiff && scope !== 'working') return 'It is as in the last commit again, but a change to it is staged.';
  return 'No lines changed.';
}

/** A longer patch is sent without its end, which would only take time. */
const MAX_PATCH_CHARS = 8 * 1024 * 1024;

/** What the service is told to undo the first part. When it ends early, the service takes the other lines from Git. */
function patchOf({ names, firstHunk }: FileChanges): string {
  const patch = `${[...names, ...firstHunk].join('\n')}\n`;
  // Never only without its last line: that one can say that the file has no line end there, and nothing counts it.
  return patch.length > MAX_PATCH_CHARS ? patch.slice(0, patch.lastIndexOf('\n', MAX_PATCH_CHARS / 2) + 1) : patch;
}

/** Brings together what Git says of the files (`status`) and of their lines (`diff`). */
export function readChangedFiles(
  diff: string,
  status: readonly GitFileState[],
  scope: ChangesViewScope,
  { counts, unreadable }: Pick<GitChanges, 'counts' | 'unreadable'> = {},
): ChangedFileEntry[] {
  const cannotBeRead = new Set(unreadable);
  const files = new Map(splitDiff(diff).map((file) => [file.path, file]));
  const states = new Map<string, GitFileState>();
  for (const s of status) {
    states.set(s.path, s);
    if (s.oldPath && s.indexStatus === 'R') states.set(s.oldPath, { path: s.oldPath, indexStatus: 'D', worktreeStatus: ' ' });
  }
  const inDiff = new Set(files.keys());
  for (const { path, oldPath } of counts ?? []) if (!files.has(path)) files.set(path, { ...changesOf(path), oldPath });
  const moved = new Set([...files.values()].map((file) => file.oldPath));
  const folders = foldersOf(files.keys());
  for (const s of status) {
    const isShown = scope === 'staged' ? isInIndex(s) : scope === 'working' ? isInFolder(s) : true;
    if (!isShown || files.has(s.path) || moved.has(s.path)) continue;
    // Git names a folder in which everything is new, the diff names what is in it.
    if (folders.has(s.path)) continue;
    files.set(s.path, changesOf(s.path));
  }
  for (const s of status) if (isConflicted(s)) (files.get(s.path) ?? { isConflict: false }).isConflict = true;

  const countOf = new Map((counts ?? []).map((count) => [count.path, count]));
  return [...files.values()].map((file) => {
    const paths = file.oldPath ? [file.path, file.oldPath] : [file.path];
    const toUnstage = paths.filter((path) => { const s = states.get(path); return s ? isInIndex(s) : scope === 'staged'; });
    const toStage = paths.filter((path) => { const s = states.get(path); return s ? isInFolder(s) : scope !== 'staged'; });
    const count = countOf.get(file.path) ?? file;
    // One without lines, such as a picture, can be behind the end as well
    const isCut = count.added !== file.added || count.removed !== file.removed || (count !== file && !inDiff.has(file.path));
    const names = file.lines.length <= MAX_LINES_FOR_NAMES && (file.before.length > 0 || file.after.length > 0)
      ? computeSemanticDiff(file.before.join('\n'), file.after.join('\n'))
      : undefined;
    const what = describeFile(file);
    const canUndoPart = file.names.length === 2 && file.firstHunk.length > 0 && !file.isConflict;
    return {
      path: file.path,
      ...(file.oldPath ? { oldPath: file.oldPath } : {}),
      added: count.added,
      removed: count.removed,
      staged: toUnstage.length > 0 && toStage.length === 0,
      ...(toUnstage.length > 0 && toStage.length > 0 ? { partlyStaged: true } : {}),
      toStage,
      toUnstage,
      ...(what ? { what } : {}),
      ...(names && names.totalChanges > 0 ? { semanticDiff: names } : {}),
      ...(file.lines.length > 0
        ? { hunks: file.lines }
        : { noLines: cannotBeRead.has(file.path) ? 'Git cannot read this file.' : describeNoLines(file, inDiff.has(file.path), scope) }),
      ...(canUndoPart ? { firstHunkPatch: patchOf(file) } : {}),
      ...(isCut ? { isCut: true } : {}),
      ...(!file.oldPath && (states.get(file.path)?.indexStatus === '?' || (file.isNew && toUnstage.length === 0)) ? { isUnknownToGit: true } : {}),
    };
  });
}

const MODES = { working: 'unstaged', staged: 'staged', head: 'head', session: 'head' } as const;

/** The changed files of a folder, with every changed line and the contents of new files. */
export async function loadChangedFiles(call: Call, cwd: string, scope: ChangesViewScope): Promise<ChangedFileEntry[]> {
  const [status, changes] = await Promise.all([
    call<{ files?: readonly GitFileState[] }>('git.status', { cwd }),
    call<GitChanges>('git.diff', { cwd, mode: MODES[scope], newFiles: true }),
  ]);
  return readChangedFiles(changes.diff ?? '', status.files ?? [], scope, changes);
}

/** The text of all changes of a folder, for where there is no window for them. */
export async function readChangesAsText(call: Call, cwd: string): Promise<string> {
  const { diff = '', counts, unreadable = [] } = await call<GitChanges>('git.diff', { cwd, newFiles: true });
  const text = [
    stripAllAnsi(diff).trimEnd(),
    ...(counts ? [`… The diff is longer than this. ${counts.length.toLocaleString('en-US')} files changed; /diff lists all of them.`] : []),
    ...unreadable.map((path) => `Git cannot read this file: ${sanitizeDisplayText(path)}`),
  ].filter(Boolean).join('\n');
  return text ? `${text}\n` : 'Nothing has changed.\n';
}

/** The changed files of a folder as text, for where there is no window for them. */
export async function listChangedFiles(call: Call, cwd: string): Promise<string> {
  const [status, files] = await Promise.all([
    call<{ branch?: string }>('git.status', { cwd }),
    loadChangedFiles(call, cwd, 'head'),
  ]);
  const sum = (key: 'added' | 'removed'): number => files.reduce((n, file) => n + file[key], 0);
  return [
    `Branch: ${sanitizeDisplayText(status.branch ?? '')} (+${sum('added')} / -${sum('removed')})`,
    ...files.map((file) => `  ${sanitizeDisplayText(file.path)} (+${file.added}/-${file.removed}${file.what ? ` · ${sanitizeDisplayText(file.what)}` : ''})`),
    '',
  ].join('\n');
}

/** Two branches: what was changed on `targetRef` since it left `baseRef`. */
export interface BranchPair {
  readonly baseRef: string;
  readonly targetRef: string;
}

/** The files that were changed on a branch and not on the other one. */
export async function loadBranchChanges(call: Call, cwd: string, branches: BranchPair): Promise<ChangedFileEntry[]> {
  const changes = await call<GitChanges>('git.diff', { cwd, ...branches });
  return readChangedFiles(changes.diff ?? '', [], 'head', changes);
}

/** One file whose lines did not all fit in with those of the other files. */
export async function loadCutFile(call: Call, cwd: string, among: ChangesViewScope | BranchPair, file: ChangedFileEntry): Promise<ChangedFileEntry> {
  const { isCut: _isCut, ...whole } = file;
  const changes = await call<GitChanges>('git.diff', {
    cwd,
    ...(typeof among === 'string' ? { mode: MODES[among], newFiles: true } : among),
    filePath: file.path,
    ...(file.oldPath ? { oldPath: file.oldPath } : {}),
  });
  const loaded = readChangedFiles(changes.diff ?? '', [], typeof among === 'string' ? among : 'head', changes).find((f) => f.path === file.path);
  if (!loaded?.hunks) return { ...whole, ...(loaded?.noLines ? { noLines: loaded.noLines } : {}), ...(loaded?.what ? { what: loaded.what } : {}) };
  const missing = loaded.added + loaded.removed - loaded.hunks.filter((line) => /^[+-]/.test(line)).length;
  return {
    ...whole,
    hunks: missing > 0 ? [...loaded.hunks, `… ${missing.toLocaleString('en-US')} more changed lines: too long to show all of it`] : loaded.hunks,
    ...(loaded.firstHunkPatch ? { firstHunkPatch: loaded.firstHunkPatch } : {}),
    ...(loaded.what ? { what: loaded.what } : {}),
  };
}

/** Says in plain words why the changes could not be read. */
export function describeChangesError(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return /not a git repository/i.test(text) ? 'This folder is not in a Git repository.' : whyNotLoaded(err);
}

/** What Git says of a folder: its branch and whether something is not committed, or why it says nothing. */
export type FolderInGit = { readonly cwd: string } & (
  | { readonly branch: string; readonly isChanged: boolean }
  | { readonly problem: string }
);

export async function readFolderInGit(call: Call, cwd: string): Promise<FolderInGit> {
  try {
    const { branch, files } = await call<{ branch: string; files: readonly GitFileState[] }>('git.status', { cwd });
    return { cwd, branch: sanitizeDisplayText(branch), isChanged: files.length > 0 };
  } catch (err) {
    return { cwd, problem: describeChangesError(err) };
  }
}

/** The branch that is checked out, if one is. */
export const branchOf = (git: FolderInGit | undefined): string | undefined =>
  (git && 'branch' in git && git.branch !== 'HEAD' ? git.branch : undefined);

export const hasChanges = (git: FolderInGit | undefined): boolean => git !== undefined && 'isChanged' in git && git.isChanged;

export function folderInGitLine(git: FolderInGit): string {
  if ('problem' in git) return git.problem;
  const branch = branchOf(git);
  return `${branch === undefined ? 'On no branch' : `Branch ${branch}`}, ${git.isChanged ? 'with changes that are not committed' : 'everything committed'}`;
}
