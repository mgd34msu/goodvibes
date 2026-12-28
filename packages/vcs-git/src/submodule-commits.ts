import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { Pace } from '@goodvibes/sandbox';
import { changeEntries } from './checkpoint-index.ts';
import { isDamagedName, placeOf, readGit, textName } from './file-names.ts';
import { discoverRepoLayout, listSubmodules, readHashSize } from './hardening.ts';
import { indexEntries, SUBMODULE_MODE, type HashSize } from './index-file.ts';
import type { GitExecOptions } from './index.ts';
import { createFolderLookup } from './nested-repositories.ts';
import { addToIndex, updateIndex } from './sparse-checkout.ts';
import { SUBMODULE } from './tree-files.ts';

/** The files that say what a repository is at are short, but the one with all branches is not always. */
const MOST_BYTES = 1024 * 1024;
const OF_ONE_WORKTREE = /^refs\/(?:bisect|rewritten|worktree)\//;

const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

/** A file of a repository, each byte as one character. Null when there is none. It throws when it is no such file. */
export function readShortFile(path: string | Buffer): string | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MOST_BYTES) throw new Error('Not a short file');
    const bytes = Buffer.allocUnsafe(st.size);
    let read = 0;
    for (let more = -1; more !== 0 && read < bytes.length; read += more) more = readSync(fd, bytes, read, bytes.length - read, read);
    return bytes.toString('latin1', 0, read);
  } finally {
    closeSync(fd);
  }
}

/** Where a path in a file of Git leads, seen from the folder of that file. */
function follow(folder: string | Buffer, path: string): string | Buffer {
  if (path === '') throw new Error('No path');
  return path.startsWith('/') ? placeOf('', path.slice(1)) : placeOf(folder, path);
}

const lineOf = (text: string): string => text.replace(/[\r\n]+$/, '');

/**
 * The commit that a repository is at. Null when the folder isn't one, or Git can't open it. Git needs a run of its own
 * for each to tell, so this reads it from the few files where nearly all have it. Undefined when it stands anywhere else.
 */
export function readCommitOf(folder: string | Buffer, hashSize: HashSize): string | null | undefined {
  let gitDir = placeOf(folder, '.git');
  try {
    const st = lstatSync(gitDir, { throwIfNoEntry: false });
    if (!st) return null;
    if (st.isSymbolicLink()) return undefined;
    if (!st.isDirectory()) {
      const pointer = readShortFile(gitDir) ?? '';
      if (!pointer.startsWith('gitdir: ')) return null;
      gitDir = follow(folder, lineOf(pointer.slice('gitdir: '.length)));
    }
  } catch {
    return null;
  }
  return readHead(gitDir, hashSize);
}

/** The same for a Git folder. Undefined when the commit is nowhere where it is quickly found. */
export function readHead(gitDir: string | Buffer, hashSize: HashSize): string | undefined {
  try {
    const isCommit = (text: string): boolean => text.length === hashSize * 2 && /^[0-9a-f]+$/.test(text);
    const head = lineOf(readShortFile(placeOf(gitDir, 'HEAD')) ?? '');
    if (isCommit(head)) return head;
    const branch = head.startsWith('ref: refs/') ? head.slice('ref: '.length) : '';
    if (branch === '' || branch.includes('..') || OF_ONE_WORKTREE.test(branch)) return undefined;
    const common = readShortFile(placeOf(gitDir, 'commondir'));
    const all = common === null ? gitDir : follow(gitDir, lineOf(common));
    const own = readShortFile(placeOf(all, branch));
    if (own !== null) return isCommit(lineOf(own)) ? lineOf(own) : undefined;
    const packed = `\n${readShortFile(placeOf(all, 'packed-refs')) ?? ''}`;
    const at = packed.indexOf(` ${branch}\n`);
    const commit = packed.slice(Math.max(0, at - hashSize * 2), Math.max(0, at));
    return isCommit(commit) && packed[at - hashSize * 2 - 1] === '\n' ? commit : undefined;
  } catch {
    return undefined;
  }
}

interface FoundSubmodules {
  /** Each with its commit, without those that a sparse checkout leaves out. */
  readonly submodules: ReadonlyMap<string, string>;
  /** Where in the index those are that have no mark. */
  readonly toMark: readonly number[];
  /** A part of the index is in another file. */
  readonly isSplit: boolean;
}

async function findSubmodules(top: string, index: string, hashSize: HashSize): Promise<FoundSubmodules> {
  const submodules = new Map<string, string>();
  const toMark: number[] = [];
  if (!lstatSync(index, { throwIfNoEntry: false })) return { submodules, toMark, isSplit: false };
  const pace = new Pace();
  const entries = indexEntries(index, hashSize);
  let step = entries.next();
  for (; !step.done; step = entries.next()) {
    if (pace.isDue()) await pace.rest();
    const entry = step.value;
    if (entry.mode !== SUBMODULE_MODE) continue;
    if (!entry.isMarked()) toMark.push(entry.at);
    const name = entry.name();
    if (!entry.isLeftOut() || lstatSync(placeOf(top, name), { throwIfNoEntry: false })) submodules.set(name, entry.sha());
  }
  return { submodules, toMark, isSplit: step.value?.others !== undefined };
}

/**
 * Keeps `git add` out of the submodules, with the temporary index in `options`. It would start one Git after the other
 * in all of them, to look for changed files there, although only their commits come into the index. No setting keeps it
 * from that, but it passes over what is marked as unchanged. Returns them with their commits.
 */
export async function markSubmodules(top: string, options: GitExecOptions, hashSize: HashSize): Promise<ReadonlyMap<string, string>> {
  const index = options.env!['GIT_INDEX_FILE']!;
  let found = await findSubmodules(top, index, hashSize);
  if (found.isSplit) {
    await readGit(top, ['-c', 'core.splitIndex=false', 'update-index', '--no-split-index'], options);
    found = await findSubmodules(top, index, hashSize);
  }
  if (found.toMark.length > 0) changeEntries(index, found, hashSize);
  return found.submodules;
}

/** The submodules that are no longer at the commit they have in the index. */
async function findMoved(top: string, known: ReadonlyMap<string, string>, hashSize: HashSize, isLeftAlone: (name: string) => boolean): Promise<{
  readonly gone: readonly string[];
  readonly moved: readonly (readonly [name: string, content: string])[];
  readonly unclear: readonly string[];
}> {
  const gone: string[] = [];
  const moved: (readonly [string, string])[] = [];
  const unclear: string[] = [];
  const isFolder = createFolderLookup(top);
  const pace = new Pace();
  for (const [name, commit] of known) {
    if (pace.isDue()) await pace.rest();
    if (isLeftAlone(name)) continue;
    if (isFolder(name)) {
      const now = readCommitOf(placeOf(top, name), hashSize);
      if (now === undefined) unclear.push(name);
      else if (now !== null && now !== commit) moved.push([name, `${SUBMODULE}${now}`]);
      continue;
    }
    try {
      // Something else is there now, or it is reached through a link.
      lstatSync(placeOf(top, name));
      gone.push(name);
    } catch (error) {
      if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') gone.push(name);
    }
  }
  return { gone, moved, unclear };
}

/**
 * The submodules that are at the commit which the user's index has of them, so that `git add` finds nothing there. It
 * would start a Git in each to find that out. And the names of the others as text.
 */
export async function findUnmoved(cwd: string): Promise<{ readonly unmoved: readonly string[]; readonly others: readonly string[] | undefined }> {
  const { worktreeRoot, gitDir, commonDir } = discoverRepoLayout(cwd);
  if (worktreeRoot === undefined || gitDir === undefined) return { unmoved: [], others: undefined };
  const hashSize = readHashSize(gitDir, commonDir);
  const submodules = listSubmodules(gitDir, hashSize);
  const known = new Map<string, string>();
  for (const [name, commit] of submodules) if (commit !== '' && !isDamagedName(name)) known.set(textName(name), commit);
  const { gone, moved, unclear } = await findMoved(worktreeRoot, known, hashSize, () => false);
  for (const name of [...gone, ...moved.map(([it]) => it), ...unclear]) known.delete(name);
  return { unmoved: [...known.keys()], others: [...submodules.keys()].filter((name) => !known.has(textName(name))) };
}

/**
 * For a `git add` of everything into the temporary index in `options`: it doesn't go into the submodules, and their
 * commits are read here. `known` are those in the index, when they are marked already. Those in the folders `except`
 * stay as they are.
 */
export async function addWithoutSubmodules<T>(
  { top, hashSize }: { readonly top: string; readonly hashSize: HashSize },
  options: GitExecOptions,
  except: readonly string[],
  known: ReadonlyMap<string, string> | undefined,
  add: (options: GitExecOptions) => Promise<T>,
): Promise<T> {
  const { gone, moved, unclear } = await findMoved(
    top, known ?? await markSubmodules(top, options, hashSize), hashSize,
    (name) => except.some((folder) => name === folder || name.startsWith(`${folder}/`)),
  );
  // What has come in their place is only added when they are gone.
  await updateIndex(top, ['--force-remove'], gone, options);
  const result = await add({ ...options, submodules: [] });
  await addToIndex(top, moved, options);
  // Git reads these itself, one after the other but without a run for each, as soon as they have no mark.
  await updateIndex(top, ['--no-assume-unchanged'], unclear, options);
  await updateIndex(top, ['--remove'], unclear, options);
  return result;
}
