import { copyFileSync, lstatSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync, type Stats } from 'node:fs';
import { copyFile, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { removeTreeSync } from '@goodvibes/sandbox';
import {
  createTempCheckpointIndexDir,
  execHardenedGit,
  type GitExecOptions,
  type VcsContainmentOptions,
} from './index.ts';

/** Git takes any bytes as a name. One that is not UTF-8 has lost some of them by the time it is a string. */
export function isDamagedName(name: string): boolean {
  return name.includes('\ufffd');
}

const IS_ASCII = /^[\x00-\x7f]*$/;

/** How a name reads that has each of its bytes as one character, as `listGit` gives them. */
export const nameText = (name: string): string => (IS_ASCII.test(name) ? name : Buffer.from(name, 'latin1').toString('utf8'));

/** The other way round: a text with each of its bytes as one character. */
export const textName = (text: string): string => (IS_ASCII.test(text) ? text : Buffer.from(text, 'utf8').toString('latin1'));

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
  cwd: string,
  names: readonly Buffer[],
  c: VcsContainmentOptions,
  run: (where: readonly string[], opts: GitExecOptions) => Promise<T>,
): Promise<T> {
  const texts = names.map((name) => name.toString('utf8'));
  const isShort = names.reduce((bytes, name) => bytes + name.length, 0) <= NAME_ARGUMENT_BYTES;
  if (isShort && texts.every((text, i) => Buffer.from(text, 'utf8').equals(names[i]!))) return run(['--', ...texts], c);
  const dir = createTempCheckpointIndexDir(cwd);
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
  const index = look(from);
  if (!index) return;
  await copyFile(from, to);
  const time = Math.floor(index.mtimeMs / 1000);
  await utimes(to, time, time);
}

/** Moves a file or link, also to another disk. */
export function moveFile(from: string | Buffer, to: string | Buffer): void {
  try {
    renameSync(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    if (lstatSync(from).isSymbolicLink()) symlinkSync(readlinkSync(from, 'buffer'), to);
    else copyFileSync(from, to);
    rmSync(from);
  }
}
