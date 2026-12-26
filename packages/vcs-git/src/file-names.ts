import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, futimesSync, lstatSync, writeFileSync, type BigIntStats, type Stats } from 'node:fs';
import { copyFile, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { carryOver, makeWorkFolder, openFolder, openInPlace, removeTreeSync, writeAllSync, type HeldFolder } from '@goodvibes/sandbox';
import { execHardenedGit, type GitExecOptions, type VcsContainmentOptions } from './index.ts';
import { fileStamp } from './index-file.ts';

/** Git takes any bytes as a name. One that is not UTF-8 has lost some of them by the time it is a string. */
export function isDamagedName(name: string): boolean {
  return name.includes('\ufffd');
}

const IS_ASCII = /^[\x00-\x7f]*$/;

/** How a name reads that has each of its bytes as one character, as `listGit` gives them. */
export const nameText = (name: string): string => (IS_ASCII.test(name) ? name : Buffer.from(name, 'latin1').toString('utf8'));

/** The other way round: a text with each of its bytes as one character. */
export const textName = (text: string): string => (IS_ASCII.test(text) ? text : Buffer.from(text, 'utf8').toString('latin1'));

/** Such a name for the system. */
export const entryName = (name: string): string | Buffer => (IS_ASCII.test(name) ? name : Buffer.from(name, 'latin1'));

/** Where a file with such a name is. */
export const placeOf = (folder: string | Buffer, name: string): string | Buffer =>
  (typeof folder === 'string' && IS_ASCII.test(name)
    ? `${folder}/${name}`
    : Buffer.concat([typeof folder === 'string' ? Buffer.from(folder, 'utf8') : folder, Buffer.from('/'), Buffer.from(name, 'latin1')]));

/** What is at a path itself, a link included. */
export function look(path: string | Buffer): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

/** The folder that a file is in, empty for the top. */
export const folderOf = (name: string): string => name.slice(0, Math.max(0, name.lastIndexOf('/')));

// HFS+ ignorable codepoints stripped during path comparison (CVE-2014-9390 / Git `is_hfs_dotgit`)
const HFS_IGNORABLE_RE = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;

export function isDotGitSegmentAlias(segment: string): boolean {
  const withoutHfsIgnorables = segment.replace(HFS_IGNORABLE_RE, '');
  // Strip NTFS alternate data stream suffix (`:stream`) and trailing dots/spaces (`is_ntfs_dotgit`)
  const ntfsStreamBase = withoutHfsIgnorables.split(':', 1)[0] ?? withoutHfsIgnorables;
  const normalized = ntfsStreamBase.replace(/[. ]+$/, '').toLowerCase();
  return normalized === '.git' || /^git~\d+$/.test(normalized);
}

/** Whether Git may have a file of this name in a project, the name being one as `listGit` gives them. Only one that looks like a Git folder, or leads elsewhere, may not. */
export function isSafeName(name: string): boolean {
  // Almost no name has a part that begins with a dot or `git~`, or a letter of another alphabet.
  if (!/^\/|\/(?:\/|$)|(?:^|\/)(?:\.|git~)|[^\x00-\x7f]/i.test(name)) return name !== '';
  return nameText(name).split('/').every((part) => part !== '' && part !== '.' && part !== '..' && !isDotGitSegmentAlias(part));
}

/** One name for a Git command with `--stdin-paths`, which reads a line for each. */
export const nameLine = (name: string): string =>
  (/^"|\n|\r$/.test(name) ? `"${name.replace(/["\\\n\r]/g, (c) => `\\${c.charCodeAt(0).toString(8).padStart(3, '0')}`)}"\n` : `${name}\n`);

/** All that a Git command writes, byte for byte. */
export async function readGit(cwd: string, args: readonly string[], options: GitExecOptions): Promise<Buffer> {
  const pieces: Buffer[] = [];
  const res = await execHardenedGit(cwd, args, { ...options, onOutput: (piece) => pieces.push(Buffer.from(piece)) });
  if (!res.ok) throw new Error(res.stderr.trim() || `git ended with ${res.exitCode}`);
  return Buffer.concat(pieces);
}

/**
 * Runs a Git command that lists something with `-z`, and hands over one entry after another while it runs. There can be
 * any number of them. Each byte is one character, so that no name is damaged; `nameText` makes it readable. A command
 * that knows no `-z` has another `end`.
 */
export async function listGit(
  cwd: string,
  args: readonly string[],
  options: GitExecOptions,
  use: (entry: string) => void,
  end: '\0' | '\n' = '\0',
): Promise<void> {
  let rest = '';
  let failed: { readonly error: unknown } | undefined;
  const take = (entry: string): void => {
    if (failed) return;
    try {
      use(entry);
    } catch (error) {
      failed = { error };
    }
  };
  const res = await execHardenedGit(cwd, args, {
    ...options,
    onOutput: (piece) => {
      const entries = (rest + Buffer.from(piece.buffer, piece.byteOffset, piece.byteLength).toString('latin1')).split(end);
      rest = entries.pop()!;
      entries.forEach(take);
    },
  });
  if (!res.ok) throw new Error(res.stderr.trim() || `git ended with ${res.exitCode}`);
  if (rest) take(rest);
  if (failed) throw failed.error;
}

/** All entries of such a list. */
export async function listAllGit(cwd: string, args: readonly string[], options: GitExecOptions, end?: '\0' | '\n'): Promise<string[]> {
  const entries: string[] = [];
  await listGit(cwd, args, options, (entry) => entries.push(entry), end);
  return entries;
}

/** The changed files that `git status` names, `args` being that command. After a rename it is the new name. */
export async function listChangedFiles(cwd: string, args: readonly string[], options: GitExecOptions = {}): Promise<string[]> {
  const files: string[] = [];
  let isOldName = false;
  await listGit(cwd, [...args, '--porcelain', '-z'], options, (entry) => {
    if (isOldName) {
      isOldName = false;
    } else if (entry.length > 3) {
      files.push(entry.slice(3));
      isOldName = /^.?[RC]/.test(entry);
    }
  });
  return files;
}

/** The names a Git command lists, byte for byte. */
export async function listNameBytes(cwd: string, [command, ...args]: readonly [string, ...string[]], c: VcsContainmentOptions): Promise<Buffer[]> {
  return (await listAllGit(cwd, ['--literal-pathspecs', command, '-z', ...args], c)).map((name) => Buffer.from(name, 'latin1'));
}

/** The first `count` parts of a path. */
function firstParts(name: Buffer, count: number): Buffer {
  let end = -1;
  for (let i = 0; i < count; i += 1) {
    end = name.indexOf('/', end + 1);
    if (end < 0) return name;
  }
  return name.subarray(0, end);
}

/** The names of files or folders of the project as they are in Git. Damaged ones are found by what they look like. */
export async function findNameBytes(cwd: string, paths: readonly string[], c: VcsContainmentOptions): Promise<Buffer[]> {
  if (!paths.some(isDamagedName)) return paths.map((path) => Buffer.from(path, 'utf8'));
  const known = await listNameBytes(cwd, ['ls-files', '--cached', '--others', '--exclude-standard'], c);
  if ((await execHardenedGit(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'], c)).ok) {
    known.push(...await listNameBytes(cwd, ['ls-tree', '-r', '--name-only', 'HEAD'], c));
  }
  return paths.map((path) => {
    const own = Buffer.from(path, 'utf8');
    if (!isDamagedName(path)) return own;
    const depth = path.split('/').length;
    const found = new Map<string, Buffer>();
    for (const name of known) {
      const part = firstParts(name, depth);
      if (part.toString('utf8') === path) found.set(part.toString('latin1'), part);
    }
    if (found.size > 1 && !found.has(own.toString('latin1'))) {
      throw new Error(`The names of several files look like "${path}", because they are not in UTF-8. Rename them first.`);
    }
    return found.size === 1 ? [...found.values()][0]! : own;
  });
}

/** A program can be started with about 2 MB of arguments. More names than this go through a file. */
const NAME_ARGUMENT_BYTES = 256 * 1024;

/** Runs a Git command on files of these names, whatever they are. `where` belongs at the end of its arguments. */
export async function onNames<T>(
  names: readonly Buffer[],
  c: VcsContainmentOptions,
  run: (where: readonly string[], opts: GitExecOptions) => Promise<T>,
): Promise<T> {
  const texts = names.map((name) => name.toString('utf8'));
  const isShort = names.reduce((bytes, name) => bytes + name.length, 0) <= NAME_ARGUMENT_BYTES;
  if (isShort && texts.every((text, i) => Buffer.from(text, 'utf8').equals(names[i]!))) return run(['--', ...texts], c);
  const dir = makeWorkFolder();
  try {
    const list = join(dir, 'names');
    writeFileSync(list, joinNames(names));
    return await run([`--pathspec-from-file=${list}`, '--pathspec-file-nul'], { ...c, extraRwBinds: [dir] });
  } finally {
    removeTreeSync(dir);
  }
}

/** Names for Git's `--pathspec-file-nul`. */
export function joinNames(names: readonly Buffer[]): Buffer {
  return Buffer.concat(names.flatMap((name) => [name, Buffer.from([0])]));
}

/**
 * Copies the index at `from`, if there is one. The copy keeps its time: Git reads each file again that has changed as
 * late as the index itself, and with a later time it would take a file changed right after `git add` for an unchanged one.
 */
export async function copyIndex(from: string, to: string): Promise<void> {
  await copyWithTime(from, to);
}

/** Which file it was, or undefined when there is none. A link there is an error: whatever it leads to is no index. */
async function copyWithTime(from: string, to: string): Promise<BigIntStats | undefined> {
  if (!look(from)) return undefined;
  const fd = openInPlace(from);
  try {
    const index = fstatSync(fd, { bigint: true });
    if (!index.isFile()) throw new Error(`"${from}" is no file`);
    // Under its number it is the file that was opened, whatever is at its path by now.
    await copyFile(process.platform === 'linux' ? `/proc/self/fd/${fd}` : from, to, constants.COPYFILE_FICLONE);
    const time = Math.floor(Number(index.mtimeMs) / 1000);
    await utimes(to, time, time);
    return index;
  } finally {
    closeSync(fd);
  }
}

/** A copy of the user's index for a Git run that can't write to the Git folder. */
export interface TakenIndex {
  readonly path: string;
  /** Puts what Git has made of the copy in the place of the index, as Git does it itself, unless the index is another one by now. */
  readonly putBack: () => Promise<void>;
}

/** Undefined when there is no index. `folder` is for this copy alone, and out of reach for commands. */
export async function takeIndex(gitDir: string, folder: string): Promise<TakenIndex | undefined> {
  const path = join(folder, 'index');
  const taken = await copyWithTime(join(gitDir, 'index'), path);
  const copy = look(path);
  if (!taken || !copy) return undefined;
  const putBack = async (): Promise<void> => {
    const made = look(path);
    const isStillThat = (): boolean => fileStamp(lstatSync(join(gitDir, 'index'), { bigint: true })) === fileStamp(taken);
    if (!made || (made.ino === copy.ino && made.ctimeMs === copy.ctimeMs) || !isStillThat()) return;
    const git = openFolder(gitDir);
    const left: string[] = [];
    try {
      const name = await copyBeside(git, path, made);
      left.push(name);
      // When somebody else has the lock, the index is about to be another one.
      lockIndex(git);
      left.push(LOCK);
      if (isStillThat()) git.rename(name, 'index');
    } finally {
      for (const one of left.reverse()) if (git.has(one)) git.remove(one);
      git.close();
    }
  };
  // It only saves Git some work the next time.
  return { path, putBack: () => putBack().catch(() => {}) };
}

const LOCK = 'index.lock';

/** Locks the index as Git does it. `clearLeftovers` goes by what is in there. */
function lockIndex(git: HeldFolder): void {
  const fd = git.open(LOCK, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
  try {
    writeAllSync(fd, Buffer.from(`GoodVibes ${process.pid}\n`));
  } finally {
    closeSync(fd);
  }
}

/** An index that Git has made, in the Git folder and with the rights of the one there. Returns its name, which `clearLeftovers` knows. */
async function copyBeside(git: HeldFolder, path: string, { mtimeMs }: Stats): Promise<string> {
  const name = `gv-index-${randomUUID()}`;
  try {
    await git.copyIn(path, name);
    const fd = git.open(name, constants.O_RDWR);
    try {
      if (git.has('index')) {
        const old = git.open('index', constants.O_RDONLY);
        try {
          carryOver(old, fd);
        } finally {
          closeSync(old);
        }
      }
      const time = Math.floor(mtimeMs) / 1000;
      futimesSync(fd, time, time);
    } finally {
      closeSync(fd);
    }
    return name;
  } catch (err) {
    if (git.has(name)) git.remove(name);
    throw err;
  }
}

/** The index of a project, held like Git does it while it changes something: until it is let go, no other Git commits or checks out anything. */
export interface HeldIndex {
  /** The copy that Git works with. */
  readonly path: string;
  /** Puts what Git has made of the copy in the place of the index. */
  readonly put: () => Promise<void>;
  readonly letGo: () => void;
}

/** Undefined when another Git has it. `folder` is for this copy alone, and out of reach for commands. */
export async function holdIndex(gitDir: string, folder: string): Promise<HeldIndex | undefined> {
  const path = join(folder, 'index');
  const git = openFolder(gitDir);
  try {
    lockIndex(git);
  } catch (err) {
    git.close();
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return undefined;
    throw err;
  }
  const letGo = (): void => {
    try {
      if (git.has(LOCK)) git.remove(LOCK);
    } finally {
      git.close();
    }
  };
  try {
    await copyWithTime(join(gitDir, 'index'), path);
  } catch (err) {
    letGo();
    throw err;
  }
  const put = async (): Promise<void> => {
    const made = look(path);
    if (!made) throw new Error(`Git has made no index at "${path}".`);
    git.rename(await copyBeside(git, path, made), 'index');
  };
  return { path, put, letGo };
}
