import { randomUUID } from 'node:crypto';
import { join, relative } from 'node:path';
import type { CheckpointRecord } from '@goodvibes/contracts';
import { assertSafeWorkspaceDir, hasUnfinishedName, makeWorkFolder, Pace, removeIfUnfinished, removeTreeSync } from '@goodvibes/sandbox';
import {
  beginIndex, compareIndexes, contentOf, isStillLast, keepIndex, linkOrCopy, rememberCheckpoint, repositoriesAfter, takeLastIndex,
  type ChangedFiles, type LastCheckpoint, type LastIndex,
} from './checkpoint-index.ts';
import { findClosedRepository, findIgnoredNow, findLeftOut, isReadable, makeReadable, readIgnoreRules, storeNotes, type IgnoreRules } from './checkpoint-notes.ts';
import { hashSizeOf, NO_OWN_BYTES, storeAsTheyAre, storeOwnBytes, tryDisk, type OwnBytes, type Worktree } from './raw-file-blobs.ts';
import { folderOf, isSafeName, listAllGit, listGit, look, nameText, placeOf, readGit, textName } from './file-names.ts';
import { readFileSettings } from './file-settings.ts';
import { closedNamesIn, missingClosedNamesIn } from './git-runner.ts';
import { discoverRepoLayout, sharedGitFolder } from './hardening.ts';
import { indexEntries, type HashSize } from './index-file.ts';
import { execHardenedGit as git, pickContainment, readHeadCommit, type GitExecOptions, type VcsContainmentOptions } from './index.ts';
import { clearEmptyFiles } from './temp-cleanup.ts';
import { createFolderLookup, createNestedRepositoryLookup, entriesOf, findRepositoriesBelow, isRepositoryDir } from './nested-repositories.ts';
import { addToIndex, keepLeftOutFiles, updateIndex } from './sparse-checkout.ts';
import { addWithoutSubmodules } from './submodule-commits.ts';
import { findInIndex, findInTree, listDifferences, SUBMODULE, type Differences } from './tree-files.ts';
import { whenAllEnded } from './all-settled.ts';
import { addOwnRef, isRefStill, storeCommit } from './native-git-objects.ts';

/** For commands that take the names of files: they are what Git reads. */
const FROM_INPUT = ['--pathspec-from-file=-', '--pathspec-file-nul'] as const;
const asInput = (names: readonly string[]): Buffer => Buffer.from(names.join('\0'), 'latin1');

/** Files below `cwd` that Git tracks although they are ignored: committed ones, and ones staged with `git add -f`. */
export async function listIgnoredTrackedFiles(cwd: string, options: GitExecOptions): Promise<readonly string[]> {
  const files = new Set<string>();
  await listGit(cwd, ['ls-files', '--cached', '--ignored', '--exclude-standard', '--stage', '-z'], options, (entry) => {
    if (!entry.startsWith(SUBMODULE)) files.add(entry.slice(entry.indexOf('\t') + 1));
  });
  return [...files];
}

/**
 * What a restore clears away or writes over that the index of a checkpoint (in `options`) does not hold: ignored files in a
 * folder that has taken the place of a file, or in the place of a file or folder themselves. `missing` are the files that
 * would be restored and are not in that index, without those in `except`. A folder that can't be read is named itself.
 */
async function listIgnoredFilesInTheWay(top: string, missing: Differences, except: readonly string[], options: GitExecOptions): Promise<readonly string[]> {
  const inTheWay = new Set<string>();
  const filesIn = (folder: string): readonly string[] => (isReadable(placeOf(top, folder))
    ? entriesOf(placeOf(top, folder)).flatMap(({ name, isDirectory }) => (isDirectory ? filesIn(`${folder}/${name}`) : [`${folder}/${name}`]))
    : [folder]);
  const known = new Map<string, 'folder' | 'file' | 'nothing'>([['', 'folder']]);
  const whatIsAt = (path: string): 'folder' | 'file' | 'nothing' => {
    let what = known.get(path);
    if (what === undefined) {
      const st = look(placeOf(top, path));
      what = st ? (st.isDirectory() ? 'folder' : 'file') : 'nothing';
      known.set(path, what);
    }
    return what;
  };
  const pace = new Pace();
  for (const [path, { head: content }] of missing) {
    if (pace.isDue()) await pace.rest();
    if (!isSafeName(path) || isAtOrIn(path, except)) continue;
    let at = '';
    for (const part of path.split('/')) {
      at = at ? `${at}/${part}` : part;
      if (whatIsAt(at) !== 'folder') break;
    }
    if (whatIsAt(at) === 'file') {
      // It has to be read to be saved.
      makeReadable(top, at);
      inTheWay.add(at);
    } else if (whatIsAt(at) === 'folder' && !content!.startsWith(SUBMODULE)) {
      makeReadable(top, at);
      // The folder of a submodule, and one with repositories in it, stay as they are.
      if (!isRepositoryDir(placeOf(top, at)) && findRepositoriesBelow(top, at).length === 0) for (const file of filesIn(at)) inTheWay.add(file);
    }
  }
  const stored = await findInIndex(top, inTheWay, options);
  return [...inTheWay].filter((path) => !stored.has(path));
}

/** Adds ignored files, as far as they are there, to the index in `options`. Returns whether there were any. */
async function forceAdd(worktree: Worktree, ignored: readonly string[], options: GitExecOptions): Promise<boolean> {
  if (ignored.length === 0) return false;
  const { top } = worktree;
  const nested = createNestedRepositoryLookup(top);
  const isFolder = createFolderLookup(top);
  const isThere = (path: string): boolean =>
    look(placeOf(top, path))?.isDirectory() === false && isFolder(folderOf(path)) && nested.around(path) === undefined;
  let files = [...new Set(ignored)].filter(isThere);
  while (files.length > 0) {
    // Only what has one of these names is looked at, so no submodule is.
    const res = await git(top, ['--literal-pathspecs', 'add', '--force', ...FROM_INPUT], { ...options, submodules: [], input: asInput(files) });
    if (res.ok) return true;
    // Git refuses them all when one was deleted just now.
    const left = files.filter(isThere);
    if (left.length === files.length) {
      // Or when one is not in the encoding that the project says it has.
      const stored = await storeAsTheyAre(worktree, files);
      if (files.some((path) => !stored.has(path) && isThere(path))) throw new Error(`Checkpoint add failed: ${res.stderr || res.stdout}`);
      await addToIndex(top, stored, options);
      return true;
    }
    files = left;
  }
  return false;
}

/** `git add -A` passes over ignored files, also those that are staged. This adds them, as they are now, to the index in `options`. */
export async function addIgnoredFiles(worktree: Worktree, ignored: readonly string[], options: GitExecOptions): Promise<void> {
  if (ignored.length === 0) return;
  const stored = new Set(await listIgnoredTrackedFiles(worktree.top, options));
  await forceAdd(worktree, ignored.filter((path) => !stored.has(path)), options);
}

/** Whether it is one of these files and folders, or in one of the folders. */
export const isAtOrIn = (name: string, places: readonly string[]): boolean => places.some((place) => name === place || name.startsWith(`${place}/`));

/** Files that the project wants to have stored in another encoding than they have on disk. */
async function listFilesToEncode(top: string, options: GitExecOptions): Promise<string[]> {
  const names = await listAllGit(top, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], options);
  const found = new Set<string>();
  const parts: string[] = [];
  await listGit(top, ['check-attr', '-z', '--stdin', 'working-tree-encoding'], { ...options, input: asInput(names) }, (part) => {
    if (parts.push(part) < 3) return;
    const [name, , encoding] = parts.splice(0) as [string, string, string];
    if (encoding !== 'unspecified' && encoding !== 'unset') found.add(name);
  });
  return [...found];
}

/** The filter that Git could not do without, by what it says. */
const failedFilterIn = (stderr: string): string | undefined =>
  (/^fatal: .+: clean filter '(.+)' failed$/m.exec(stderr) ?? / goes through the filter "(.+?)" of this repository, and /.exec(stderr))?.[1];

/** These filters do nothing: Git stores the files as they are on disk. */
const withoutFilters = (names: Iterable<string>): string[] =>
  [...names].flatMap((name) => ['clean=', 'process=', 'required=false'].flatMap((setting) => ['-c', `filter.${name}.${setting}`]));

/**
 * Adds all files, as they are now, to the index of a checkpoint, without those in the folders `except`. Returns those that
 * were left out because Git or a command can't read them, or because they are a repository without a commit. `submodules`
 * are those in the index, each with its commit, when they are marked in there.
 */
export async function addAllFiles(
  worktree: Worktree,
  options: GitExecOptions,
  except: readonly string[] = [],
  submodules?: ReadonlyMap<string, string>,
): Promise<readonly string[]> {
  const { top, containment: c } = worktree;
  const closedToCommands = closedNamesIn(top);
  const allExcept = [...except, ...closedToCommands];
  const failed = new Set<string>();
  const addWithout = (names: readonly string[], known?: ReadonlyMap<string, string>): ReturnType<typeof git> =>
    addWithoutSubmodules(worktree, options, allExcept, known, (addOptions) => git(
      top,
      // Without `--ignore-errors` Git refuses the whole project over one file that can't be read.
      [...withoutFilters(failed), 'add', '-A', '--ignore-errors', ...(names.length > 0 ? FROM_INPUT : [])],
      {
        ...addOptions,
        // It names each of those files.
        maxOutputBytes: Infinity,
        ...(names.length > 0 ? { input: asInput([':(top)', ...names.map((name) => `:(top,exclude,literal)${name}`)]) } : {}),
      },
    ));
  const closed = [...closedToCommands];
  const missing = missingClosedNamesIn(top, c);
  const addOpen = async (names: readonly string[], known?: ReadonlyMap<string, string>): ReturnType<typeof git> => {
    const result = await addWithout([...names, ...closed, ...missing], known);
    const folder = await findClosedRepository(top, result, c);
    // Git LFS can be set up and not installed, for example.
    const filter = options.exactFiles && !result.ok ? failedFilterIn(result.stderr) : undefined;
    if (folder !== undefined && !closed.includes(folder)) closed.push(folder);
    else if (filter !== undefined && !failed.has(filter)) failed.add(filter);
    else return result;
    return addOpen(names);
  };
  const first = await addOpen(except, submodules);
  const leftOut = await findLeftOut(top, first, c);
  if (leftOut) return [...closed, ...leftOut];
  // It ends as well when a file is not in the encoding that the project says it has. These are stored as they are.
  const toEncode = (await listFilesToEncode(top, options)).filter((name) => !isAtOrIn(name, allExcept));
  if (toEncode.length === 0) throw new Error(`Git could not store the files: ${first.stderr || first.stdout}`);
  const second = await addOpen([...except, ...toEncode]);
  const alsoLeftOut = await findLeftOut(top, second, c);
  if (!alsoLeftOut) throw new Error(`Git could not store the files: ${second.stderr || second.stdout}`);
  const stored = await storeAsTheyAre(worktree, toEncode);
  await updateIndex(top, ['--force-remove'], toEncode.filter((name) => !stored.has(name)), options);
  await addToIndex(top, stored, options);
  return [...closed, ...alsoLeftOut];
}

/** How a checkpoint differs from the last commit when there is none: all files are new. */
function allAsDifferences(index: string, hashSize: HashSize): Differences {
  const differences = new Map<string, { head: null; now: string }>();
  for (const entry of indexEntries(index, hashSize)) differences.set(entry.name(), { head: null, now: contentOf(entry) });
  return differences;
}

const contentNow = ({ mode, sha }: ChangedFiles['changed'][number]): string => `${mode.toString(8)} ${sha}`;

/** The differences after what has changed since. */
function goOnWith(before: Differences, { changed, gone }: ChangedFiles): Differences {
  const others = [
    ...gone.map((file) => ({ ...file, now: null })),
    ...changed.map((file) => ({ name: file.name, before: file.before, now: contentNow(file) })),
  ].filter((file) => file.before !== file.now);
  if (others.length === 0) return before;
  const after = new Map(before);
  for (const { name, before: was, now } of others) {
    const known = before.get(name);
    const head = known ? known.head : was;
    if (head === now) after.delete(name);
    else after.set(name, { head, now });
  }
  return after;
}

/**
 * Whether `git add -A` makes the same of the last checkpoint as of the last commit. It doesn't where a file is ignored
 * now and was not then, or belongs to another repository now: it stays in an index that has it, and doesn't come into
 * one that hasn't.
 */
function canGoOnFrom(
  top: string,
  { rules, ignoredFiles, differences }: LastCheckpoint,
  now: { readonly rules: string; readonly ignoredFiles: readonly string[]; readonly ignoresCase: boolean },
): boolean {
  if (rules !== now.rules || ignoredFiles.length !== now.ignoredFiles.length || ignoredFiles.some((name, i) => name !== now.ignoredFiles[i])) return false;
  const nested = createNestedRepositoryLookup(top);
  for (const [name, { head, now: then }] of differences ?? []) {
    // It can have another name by now that is the same for the disk.
    if (head === null && now.ignoresCase) return false;
    if (then?.startsWith(SUBMODULE)) {
      if (!isRepositoryDir(placeOf(top, name))) return false;
    } else if (head?.startsWith(SUBMODULE)) {
      if (look(placeOf(top, name))?.isDirectory()) return false;
    } else if (then === null) {
      if (look(placeOf(top, name))?.isDirectory() === false) return false;
    } else if (head === null && nested.around(name) !== undefined) {
      return false;
    }
  }
  return true;
}

const isIgnoreFile = (name: string): boolean => name.endsWith('e') && /(?:^|\/)\.gitignore$/i.test(name);

/** How many files a checkpoint has otherwise than the last commit. One that only has another name now counts once. */
function countChanges(differences: Differences, below: string): number {
  const deleted = new Map<string, number>();
  const added: string[] = [];
  let count = 0;
  for (const [name, { head, now }] of differences) {
    if ((below !== '' && !name.startsWith(`${below}/`)) || head?.startsWith(SUBMODULE) || now?.startsWith(SUBMODULE)) continue;
    count += 1;
    if (now === null) deleted.set(head!, (deleted.get(head!) ?? 0) + 1);
    else if (head === null) added.push(now);
  }
  for (const content of added) {
    const left = deleted.get(content) ?? 0;
    if (left === 0) continue;
    deleted.set(content, left - 1);
    count -= 1;
  }
  return count;
}

function sanitizeCheckpointSessionSegment(sessionId: string): string {
  let seg = sessionId.replace(/[^a-zA-Z0-9._-]/g, '_');
  seg = seg.replace(/\.{2,}/g, '_');
  seg = seg.replace(/^\.+|\.+$/g, '_');
  if (/\.lock$/i.test(seg)) {
    seg = `${seg.slice(0, -5)}_lock`;
  }
  if (!seg || seg === '.' || seg === '..') {
    seg = 'session';
  }
  if (seg.length > 128) {
    seg = seg.slice(0, 128).replace(/\.+$/g, '_');
    if (/\.lock$/i.test(seg)) {
      seg = `${seg.slice(0, -5)}_lock`;
    }
  }
  return seg;
}

interface FilesInput extends VcsContainmentOptions {
  readonly cwd: string;
  /** The commit that is restored next. Ignored files that it would clear away or write over are saved as well. */
  readonly beforeRestoring?: string | undefined;
}

interface CheckpointInput extends FilesInput {
  readonly sessionId: string;
  readonly turnNumber: number;
  readonly turnId?: string | undefined;
  /** Set when the reply of that turn goes on in this message, and doesn't begin. */
  readonly messageId?: string | undefined;
  readonly label?: string | undefined;
  /** The user has asked for it, so it stays as long as the chat. */
  readonly keptByHand?: boolean | undefined;
}

/** What Git has stored of the files of a worktree, and what it has not. All names begin at the top of the repository. */
export interface StoredFiles {
  readonly tree: string;
  readonly own: OwnBytes;
  /** The last commit then, empty before the first one. */
  readonly parent: string;
  /** Files that can't be read, and repositories inside the project without a commit. */
  readonly notHeld: readonly string[];
  /** Files that Git tracks although they are ignored. */
  readonly ignoredFiles: readonly string[];
  /** Other ignored files, which are there because of `beforeRestoring`. */
  readonly inTheWay: readonly string[];
  /** Repositories inside the project, each with its commit. */
  readonly repositories: ReadonlyMap<string, string>;
  /** Whether `A` and `a` are the same file for Git. */
  readonly ignoresCase: boolean;
}

/**
 * Create a hidden-ref checkpoint (`refs/goodvibes/checkpoints/<session>/<id>`)
 * using a temporary git index so user branch history and staged index are never polluted.
 */
export async function createHiddenCheckpoint(input: CheckpointInput): Promise<CheckpointRecord> {
  return (await createSafetyCheckpoint(input)).checkpoint;
}

/** The same, and tells what it holds, so that a restore can compare that with another checkpoint. */
export function createSafetyCheckpoint(input: CheckpointInput): Promise<{ readonly checkpoint: CheckpointRecord; readonly files: StoredFiles }> {
  return storeWorktree(input, async (stored) => ({ checkpoint: await nameCheckpoint(input, stored), files: stored.files }));
}

/** Stores how the files are, for the time being: no checkpoint comes of it. */
export function storeFiles(input: FilesInput): Promise<StoredFiles> {
  return storeWorktree(input, async ({ files, before, run, top, c }) => {
    if (before && !isRefStill(sharedGitFolder(top), before)) await run(['update-ref', '--stdin'], { ...c, input: Buffer.from(isStillThere(before)) });
    return files;
  });
}

/** Every reply waits for this, so it starts Git as seldom as it can, and what doesn't need the other runs at the same time. */
async function storeWorktree<T>(input: FilesInput, use: (stored: StoredWorktree) => Promise<T>, mayGoOn = true): Promise<T> {
  const c = pickContainment(input);
  const cwd = assertSafeWorkspaceDir(input.cwd, 'git working directory');
  const { gitDir, worktreeRoot } = discoverRepoLayout(cwd);
  if (gitDir === undefined) throw new Error('This folder is not in a Git repository, so there are no checkpoints of its files.');
  // All of the repository is saved, also when the open folder is only a part of it.
  const top = worktreeRoot ?? cwd;
  const tmpDir = makeWorkFolder();
  let last: LastIndex | undefined;
  try {
    await clearEmptyFiles(sharedGitFolder(top) ?? gitDir);
    last = await takeLastIndex(top, tmpDir, c, mayGoOn);
    return await use(await readWorktree({ beforeRestoring: input.beforeRestoring, cwd, top, tmpDir, last, c }));
  } catch (err) {
    // The last checkpoint can have been deleted, and Git may have cleared up what only that one had.
    if (!last?.checkpoint || c.signal?.aborted) throw err;
  } finally {
    removeTreeSync(tmpDir);
  }
  return storeWorktree(input, use, false);
}

/** For `git update-ref --stdin`. As long as the last checkpoint is there, so is all that Git has of its files. */
const isStillThere = (before: LastCheckpoint | undefined): string => (before ? `verify ${before.ref} ${before.commit}\n` : '');

/** What a checkpoint is made of. */
interface StoredWorktree {
  readonly files: StoredFiles;
  readonly cwd: string;
  readonly top: string;
  readonly c: VcsContainmentOptions;
  readonly run: (args: readonly string[], options: GitExecOptions) => Promise<string>;
  readonly index: string;
  readonly last: LastIndex | undefined;
  readonly before: LastCheckpoint | undefined;
  readonly hashSize: HashSize;
  readonly rules: IgnoreRules;
  readonly rulesText: string;
  readonly notThere: readonly string[];
  readonly changes: ChangedFiles;
  /** Whether it went on from the last checkpoint. */
  readonly hasGoneOn: boolean;
}

async function readWorktree({ beforeRestoring, cwd, top, tmpDir, last, c }: {
  readonly beforeRestoring: string | undefined;
  readonly cwd: string;
  readonly top: string;
  readonly tmpDir: string;
  readonly last: LastIndex | undefined;
  readonly c: VcsContainmentOptions;
}): Promise<StoredWorktree> {
  // Of the clock here and the one of the disk, the earlier.
  const startedAt = Math.min(Date.now(), tryDisk({ top, tmpDir }).now);
  const before = last?.checkpoint;
  const closedToCommands = closedNamesIn(top);
  const optionsFor = (index: string): GitExecOptions => ({ ...c, env: { GIT_INDEX_FILE: index }, extraRwBinds: [tmpDir], exactFiles: true });
  const run = async (args: readonly string[], options: GitExecOptions): Promise<string> => {
    const res = await git(top, args, options);
    if (!res.ok) throw new Error(`Checkpoint ${args[0]} failed: ${res.stderr || res.stdout}`);
    return res.stdout.trim();
  };
  const addAll = async (index: string, hashSize: HashSize, submodules?: ReadonlyMap<string, string>): Promise<readonly string[]> => {
    const leftOut = await addAllFiles({ top, tmpDir, hashSize, containment: c }, optionsFor(index), [], submodules);
    // Nor does it hold what they were like in the last commit. What commands can't read stays like that, as if nothing had changed.
    const gone = leftOut.filter((name) => !closedToCommands.includes(name));
    if (gone.length > 0) {
      const options = { ...optionsFor(index), submodules: [], input: asInput(gone) };
      await readGit(top, ['--literal-pathspecs', 'rm', '-r', '-f', '-q', '--cached', '--ignore-unmatch', ...FROM_INPUT], options);
    }
    return leftOut;
  };

  // It goes on from the last checkpoint if it can: files that were changed or new then are not read again. Otherwise
  // it begins with the last commit.
  const [onLast, onCommit] = [join(tmpDir, 'index'), join(tmpDir, 'new-index')];
  const goesOn = last !== undefined && before?.differences !== undefined;
  const begin = async (parent: string): Promise<void> => {
    if (parent) await beginIndex(top, parent, last, onCommit, optionsFor(onCommit));
    // Where there is no file to add either, Git writes no index by itself.
    else await run(['read-tree', '--empty'], optionsFor(onCommit));
  };
  const readParent = async (): Promise<string> => {
    const commit = await readHeadCommit(cwd, c) ?? '';
    if (!goesOn || commit !== before.parent) await begin(commit);
    return commit;
  };
  const goOn = async (): Promise<readonly string[]> => {
    linkOrCopy(last!.file, onLast);
    return addAll(onLast, hashSizeOf(last!.hash), last!.repositories);
  };
  const readSettings = readFileSettings(top, c);
  const [parent, ignoredFiles, settings, rules, leftOutOnLast] = await whenAllEnded([
    readParent(), listIgnoredTrackedFiles(top, c), readSettings, readIgnoreRules(top, c, readSettings), goesOn ? goOn() : undefined,
  ]);
  // Before the first commit, the name of anything else tells it.
  const hashSize = hashSizeOf(parent || last?.hash || await run(['hash-object', '-t', 'tree', '/dev/null'], c));
  const worktree: Worktree = { top, tmpDir, hashSize, containment: c };
  const rulesText = JSON.stringify([rules.ignored, rules.ignoreFiles]);
  const readChanges = async (index: string): Promise<ChangedFiles> => (goesOn && index === onLast && isStillLast(index, last)
    ? { changed: [], gone: [], hasAttributes: false, tooNew: [], toMark: [], absent: before.absent }
    : compareIndexes(index, last, hashSize, startedAt, ignoredFiles));

  let index = onLast;
  let leftOut = leftOutOnLast;
  let files: ChangedFiles | undefined;
  if (goesOn && parent === before.parent && canGoOnFrom(top, before, { rules: rulesText, ignoredFiles, ignoresCase: settings.ignoresCase })) {
    files = await readChanges(onLast);
    if (files.gone.some(({ name }) => isIgnoreFile(name)) || files.changed.some((file) => isIgnoreFile(file.name) && file.before !== contentNow(file))) files = undefined;
  }
  const hasGoneOn = files !== undefined;
  if (!leftOut || !files) {
    if (goesOn && parent === before.parent) await begin(parent);
    await keepLeftOutFiles(top, c, optionsFor(onCommit), true);
    index = onCommit;
    leftOut = await addAll(onCommit, hashSize);
    files = await readChanges(onCommit);
  }
  const named = files.changed.map(({ name }) => name).filter(hasUnfinishedName);
  const known = await findInIndex(top, named, c);
  const unfinished = named.filter((name) => !known.has(name) && removeIfUnfinished(join(top, nameText(name)), true));
  if (unfinished.length > 0) {
    await updateIndex(top, ['--force-remove'], unfinished, optionsFor(index));
    files = await readChanges(index);
  }

  if (beforeRestoring !== undefined && leftOut.length > 0) {
    // What is restored in their place has rights again. So they get them now, and can be saved.
    const restored = [...(await findInTree(top, beforeRestoring, leftOut.filter((path) => !isAtOrIn(path, closedToCommands)), c)).keys()];
    if (restored.filter((path) => makeReadable(top, path)).length > 0) {
      leftOut = await addAll(index, hashSize);
      files = await readChanges(index);
    }
  }

  // Files that are restored next and are not here.
  const missing = beforeRestoring === undefined
    ? undefined
    : await listDifferences(top, ['diff-index', '--cached', '--diff-filter=D', beforeRestoring], optionsFor(index), textName(relative(top, cwd)));
  const [inTheWay, notThere] = missing === undefined || missing.size === 0
    ? [[], []]
    : await whenAllEnded([
        listIgnoredFilesInTheWay(top, missing, closedToCommands, optionsFor(index)),
        findIgnoredNow(top, [...missing.keys()].filter((path) => !look(placeOf(top, path))), c).then((names) => [...names]),
      ]);
  const unreadable = new Set([...ignoredFiles, ...inTheWay].filter((path) => !isReadable(placeOf(top, path)) || isAtOrIn(path, closedToCommands)));
  const hasAdded = await forceAdd(worktree, [...files.absent, ...inTheWay].filter((path) => !unreadable.has(path)), optionsFor(index));
  const changes = hasAdded ? await readChanges(index) : files;

  const isSameTree = before !== undefined && changes.gone.length === 0 && changes.changed.every((file) => file.before === contentNow(file));
  const tree = isSameTree ? before.tree : await run(['write-tree'], optionsFor(index));
  const own = await storeOwnBytes(worktree, changes, last?.own ?? NO_OWN_BYTES, {
    // An ignored folder can have a `.gitattributes` that no list names.
    contents: settings.contents || changes.hasAttributes || rules.ignoresAttributes || ignoredFiles.length + inTheWay.length > 0,
    modes: settings.modes,
  });
  return {
    files: {
      tree,
      own,
      parent,
      notHeld: [...leftOut.filter((path) => look(placeOf(top, path))), ...unreadable],
      ignoredFiles,
      inTheWay,
      repositories: repositoriesAfter(last?.repositories ?? new Map(), changes),
      ignoresCase: settings.ignoresCase,
    },
    cwd, top, c, run, index, last, before, hashSize, rules, rulesText, notThere, changes, hasGoneOn,
  };
}

async function storeCheckpointCommit(
  gitFolder: string | undefined,
  { tree, parents, message }: { readonly tree: string; readonly parents: readonly string[]; readonly message: string },
  run: StoredWorktree['run'],
  c: VcsContainmentOptions,
): Promise<string> {
  const who = (role: 'AUTHOR' | 'COMMITTER'): { readonly name: string; readonly email: string } => ({
    name: process.env[`GIT_${role}_NAME`] || 'GoodVibes Checkpoint',
    email: process.env[`GIT_${role}_EMAIL`] || 'checkpoint@goodvibes.local',
  });
  const [author, committer] = [who('AUTHOR'), who('COMMITTER')];
  const now = new Date();
  const when = { at: Math.floor(now.getTime() / 1000), ahead: -now.getTimezoneOffset() };
  const stored = storeCommit(gitFolder, { tree, parents, message, author: { ...author, ...when }, committer: { ...committer, ...when } });
  return stored ?? run(['commit-tree', tree, '-m', message, ...parents.flatMap((parent) => ['-p', parent])], {
    ...c,
    env: {
      GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email, GIT_COMMITTER_NAME: committer.name, GIT_COMMITTER_EMAIL: committer.email,
    },
  });
}

/** Makes a checkpoint of what is stored. */
async function nameCheckpoint(
  input: CheckpointInput,
  { files, cwd, top, c, run, index, last, before, hashSize, rules, rulesText, notThere, changes, hasGoneOn }: StoredWorktree,
): Promise<CheckpointRecord> {
  const { tree, own, parent, ignoredFiles } = files;
  const gitFolder = sharedGitFolder(top);
  const notes = await storeNotes(top, { ignored: rules.ignored, ignoreFiles: rules.ignoreFiles, notHeld: files.notHeld, notThere, own }, before?.notes, c);

  const readDifferences = async (): Promise<Differences | undefined> => {
    if (files.inTheWay.length > 0) return undefined;
    if (hasGoneOn && before?.differences) return goOnWith(before.differences, changes);
    if (!parent) return allAsDifferences(index, hashSize);
    return listDifferences(top, ['diff-tree', '-r', parent, tree], c);
  };
  const [commitSha, differences] = await whenAllEnded([
    storeCheckpointCommit(gitFolder, { tree, parents: [...(parent ? [parent] : []), notes.sha], message: input.label ?? `GoodVibes checkpoint turn ${input.turnNumber}` }, run, c),
    // The checkpoint is there, also when its files can't be counted.
    readDifferences().catch(() => undefined),
  ]);

  const id = newCheckpointId(input);
  const refName = `refs/goodvibes/checkpoints/${sanitizeCheckpointSessionSegment(input.sessionId)}/${id}`;
  if (!addOwnRef(gitFolder, { ref: refName, commit: commitSha }, before)) {
    await run(['update-ref', '--stdin'], { ...c, input: Buffer.from(`${isStillThere(before)}create ${refName} ${commitSha}\n`) });
  }
  const { tooNew, toMark } = changes;
  const kept = keepIndex(top, index, last, { own, repositories: files.repositories, tooNew, toMark, hashSize }, c);
  if (kept !== undefined) {
    rememberCheckpoint(top, c, kept, { ref: refName, commit: commitSha, tree, parent, notes, rules: rulesText, ignoredFiles, absent: changes.absent, differences });
  }
  const changed = differences && countChanges(differences, textName(relative(top, cwd)));
  return {
    id,
    sessionId: input.sessionId,
    ...(input.turnId ? { turnId: input.turnId } : {}),
    ...(input.messageId ? { messageId: input.messageId } : {}),
    refName,
    commitSha,
    label: input.label ?? `Checkpoint ${input.turnNumber}${changed === undefined ? '' : ` (${changed} ${changed === 1 ? 'file' : 'files'} changed)`}`,
    createdAt: Date.now(),
  };
}

export interface PruneHiddenCheckpointsOptions extends VcsContainmentOptions {
  readonly maxRefsPerSession?: number | undefined;
  readonly maxTotalRefs?: number | undefined;
  readonly maxAgeMs?: number | undefined;
  readonly nowMs?: number | undefined;
  /** When these were made, as far as that is known, the newest first. Git only tells the second. */
  readonly whenMade?: ((refNames: readonly string[]) => readonly { readonly refName: string; readonly createdAt: number }[]) | undefined;
  /** Which of these chats were deleted. Theirs go, whatever their age. */
  readonly deletedChats?: ((sessionIds: readonly string[]) => readonly string[]) | undefined;
}

export interface PruneHiddenCheckpointsResult {
  readonly deletedRefs: readonly string[];
  /** Those among them that can't be restored any more, since something of them is lost. */
  readonly brokenRefs: readonly string[];
  readonly keptCount: number;
}

const DEFAULT_CHECKPOINT_MAX_REFS_PER_SESSION = 20;
const DEFAULT_CHECKPOINT_MAX_TOTAL_REFS = 200;
const DEFAULT_CHECKPOINT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const CHECKPOINT_REFS = 'refs/goodvibes/checkpoints';
/** What the names of those begin with that were made in the middle of a reply. */
const WITHIN_REPLY = 'cpr_';
/** And those of the ones that the user has kept. */
const BY_HAND = 'cph_';

/**
 * The name tells whether it was made when a turn began, in the middle of its reply or because the user asked for it, since
 * that is how they are counted.
 */
export const newCheckpointId = ({ messageId, keptByHand }: Pick<CheckpointInput, 'messageId' | 'keptByHand'>): string => (
  `${keptByHand ? BY_HAND : messageId === undefined ? 'cp_' : WITHIN_REPLY}${randomUUID().slice(0, 12)}`);

/** Whether the user asked for this checkpoint. */
export const isKeptByHand = ({ id }: Pick<CheckpointRecord, 'id'>): boolean => id.startsWith(BY_HAND);

/**
 * Prune expired and excess hidden checkpoint refs (`refs/goodvibes/checkpoints/*`),
 * retaining the newest `maxRefsPerSession` per session and `maxTotalRefs` overall
 * within `maxAgeMs`. Those made in the middle of replies are counted by themselves, so
 * that a reply with many messages in it doesn't take away the ones from before it. Those
 * that the user has kept are not counted: they stay until their chat is deleted.
 */
export async function pruneHiddenCheckpoints(
  repoRoot: string,
  opts?: PruneHiddenCheckpointsOptions,
): Promise<PruneHiddenCheckpointsResult> {
  const c = pickContainment(opts);
  const safeRepoRoot = assertSafeWorkspaceDir(repoRoot, 'repoRoot');
  const maxRefsPerSession = opts?.maxRefsPerSession ?? DEFAULT_CHECKPOINT_MAX_REFS_PER_SESSION;
  const maxTotalRefs = opts?.maxTotalRefs ?? DEFAULT_CHECKPOINT_MAX_TOTAL_REFS;
  const maxAgeMs = opts?.maxAgeMs ?? DEFAULT_CHECKPOINT_MAX_AGE_MS;
  const nowMs = opts?.nowMs ?? Date.now();

  if (!Number.isInteger(maxRefsPerSession) || maxRefsPerSession < 0) {
    throw new Error(`Invalid maxRefsPerSession: ${String(maxRefsPerSession)}`);
  }
  if (!Number.isInteger(maxTotalRefs) || maxTotalRefs < 0) {
    throw new Error(`Invalid maxTotalRefs: ${String(maxTotalRefs)}`);
  }
  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) {
    throw new Error(`Invalid maxAgeMs: ${String(maxAgeMs)}`);
  }
  if (!Number.isFinite(nowMs)) {
    throw new Error(`Invalid nowMs: ${String(nowMs)}`);
  }

  const listed = (): Promise<readonly CheckpointRef[]> => listCheckpointRefs(safeRepoRoot, 'committerdate:unix', c);
  const gitFolder = sharedGitFolder(safeRepoRoot);
  const lost = gitFolder === undefined ? new Set<string>() : await clearEmptyFiles(gitFolder);
  const brokenRefs: string[] = lost.size > 0 && !mended.has(gitFolder) ? [...await deleteBrokenRefs(safeRepoRoot, lost, c)] : [];
  mended.add(gitFolder);
  const refs = await listed().catch(async (err: unknown) => {
    // Git tells the time of none when the commit of one is missing.
    const broken = await deleteBrokenRefs(safeRepoRoot, lost, c);
    if (broken.length === 0) throw err;
    brokenRefs.push(...broken);
    return listed();
  });
  const made = opts?.whenMade?.(refs.map(({ refName }) => refName)) ?? [];
  const known = new Map(made.map(({ refName, createdAt }, place) => [refName, { createdAt, place }] as const));
  const entries = refs.map(({ refName, said }) => {
    const [sessionKey = '', name] = refName.slice(CHECKPOINT_REFS.length + 1).split('/');
    const committerMs = (Number.parseInt(said, 10) || 0) * 1000;
    // One that nothing is known of may just have been made, so it counts as the newest of its second.
    const { createdAt, place } = known.get(refName) ?? { createdAt: committerMs + 999, place: -1 };
    const kind = name?.startsWith(BY_HAND) ? 'byHand' : name?.startsWith(WITHIN_REPLY) ? 'withinReplies' : 'others';
    return { refName, session: name === undefined ? '__default__' : sessionKey, kind, committerMs, createdAt, place } as const;
  }).sort((a, b) => (b.createdAt - a.createdAt) || (a.place - b.place) || b.refName.localeCompare(a.refName));

  const deleted = new Set(opts?.deletedChats?.([...new Set(entries.map(({ session }) => session))]));
  const old: string[] = [];
  const keptPerSession = new Map<string, number>();
  const kept = { withinReplies: 0, others: 0, byHand: 0 };
  for (const { refName, session, kind, committerMs } of entries) {
    const counted = `${session}/${kind}`;
    const sessionCount = keptPerSession.get(counted) ?? 0;
    const isOld = kind !== 'byHand' && (nowMs - committerMs > maxAgeMs || sessionCount >= maxRefsPerSession || kept[kind] >= maxTotalRefs);
    if (isOld || deleted.has(session)) {
      old.push(refName);
    } else {
      keptPerSession.set(counted, sessionCount + 1);
      kept[kind] += 1;
    }
  }
  await deleteRefs(safeRepoRoot, old, c);
  return { deletedRefs: [...brokenRefs, ...old], brokenRefs, keptCount: kept.withinReplies + kept.others + kept.byHand };
}

interface CheckpointRef {
  readonly refName: string;
  readonly said: string;
}

/** The refs of all checkpoints, with something else that Git says about each. */
async function listCheckpointRefs(top: string, what: 'committerdate:unix' | 'objectname', c: VcsContainmentOptions): Promise<readonly CheckpointRef[]> {
  const refs: CheckpointRef[] = [];
  await listGit(top, ['for-each-ref', `--format=%(refname)%09%(${what})`, CHECKPOINT_REFS], c, (line) => {
    const [refName = '', said = ''] = line.trim().split('\t');
    if (refName.startsWith(`${CHECKPOINT_REFS}/`) && !/\s/.test(refName)) refs.push({ refName, said });
  }, '\n');
  return refs;
}

async function deleteRefs(top: string, refs: readonly string[], c: VcsContainmentOptions): Promise<void> {
  if (refs.length === 0) return;
  const res = await git(top, ['update-ref', '--stdin'], { ...c, input: Buffer.from(refs.map((ref) => `delete ${ref}\n`).join('')) });
  if (!res.ok) throw new Error(`Failed to delete old checkpoints: ${res.stderr.trim() || res.stdout.trim()}`);
}

/** The Git folders in which the checkpoints were deleted that lack what a power cut has taken. */
const mended = new Set<string | undefined>();

/**
 * Deletes the checkpoints that can't be restored any more: their commit is missing, or they lead to one of the `lost`
 * objects. As long as they are there, `git gc` and `git fetch` fail in the whole repository.
 */
async function deleteBrokenRefs(top: string, lost: ReadonlySet<string>, c: VcsContainmentOptions): Promise<readonly string[]> {
  const refs = await listCheckpointRefs(top, 'objectname', c);
  const missing = new Set<string>();
  await listGit(top, ['cat-file', '--batch-check'], { ...c, input: Buffer.from([...refs.map(({ said }) => said), ...lost].map((sha) => `${sha}\n`).join('')) }, (line) => {
    const [sha = '', what] = line.split(' ');
    if (what === 'missing') missing.add(sha);
  }, '\n');
  // What a later checkpoint has stored again is there for all of them.
  const isAnyLost = [...lost].some((sha) => missing.has(sha));
  const broken: string[] = [];
  for (const { refName, said } of refs) {
    let isBroken = missing.has(said);
    if (!isBroken && isAnyLost) {
      const notes = (await listAllGit(top, ['rev-list', '--no-walk', '--parents', said], c, '\n')).flatMap((line) => line.split(' ').slice(1)).at(-1);
      if (notes !== undefined && missing.has(notes)) isBroken = true;
      else {
        await listGit(top, ['rev-list', '--objects', '--no-walk', '--missing=print', said, ...(notes === undefined ? [] : [notes])], c, (line) => {
          if (line.startsWith('?') && missing.has(line.slice(1))) isBroken = true;
        }, '\n');
      }
    }
    if (isBroken) broken.push(refName);
  }
  await deleteRefs(top, broken, c);
  return broken;
}
