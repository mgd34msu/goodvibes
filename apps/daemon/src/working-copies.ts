/**
 * Copies of a chat's files for the agent's commands and for outside programs. The files themselves lie among GoodVibes'
 * own data, which nothing may touch unasked. A copy lies outside of it, so that a program can open, change, move or
 * delete it: when it is named again, it is made again if it is not there as it was.
 *
 * Commands may write in the home folder, so each folder on the way to the copies can be a link by now. The service works
 * outside of every sandbox and would follow it: hence only in folders it holds open.
 */
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fstatSync, futimesSync, mkdirSync, readSync, realpathSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { firstChars } from '@goodvibes/contracts';
import { orAborted } from '@goodvibes/driver-core';
import { filesBelow, isDiskFull, isPathAtOrInside, openFolder, TO_READ, whyDiskFull, type HeldFolder } from '@goodvibes/sandbox';

/** On the disk, unlike `/tmp`, and mostly on the one of GoodVibes' data, where a copy of any size takes no time and no room. */
function cacheFolder(): string {
  const stated = process.env['XDG_CACHE_HOME']?.trim();
  return stated && isAbsolute(stated) ? stated : join(process.env['HOME']?.trim() || homedir(), '.cache');
}

/** Several services can run for one user, each with its own data. */
const wayToCopies = (dataDir: string): readonly string[] =>
  ['goodvibes', 'files', createHash('sha256').update(resolve(dataDir)).digest('hex').slice(0, 8)];

const folderOf = (sessionId: string): string => encodeURIComponent(sessionId).replaceAll('.', '%2E');

const wayOf = (dataDir: string, sessionId: string): readonly string[] => [...wayToCopies(dataDir), folderOf(sessionId)];

/** Opens a folder below the one for all programs, and makes it if it is not there. A link in its way goes. */
function holdFolder(way: readonly string[]): HeldFolder {
  const cache = cacheFolder();
  mkdirSync(cache, { recursive: true });
  let folder = openFolder(realpathSync(cache));
  for (const name of way) {
    const above = folder;
    try {
      folder = above.folder(name, 'replace', 0o700);
    } finally {
      above.close();
    }
  }
  return folder;
}

async function inFolder<T>(way: readonly string[], work: (folder: HeldFolder) => Promise<T>): Promise<T> {
  const folder = holdFolder(way);
  try {
    return await work(folder);
  } finally {
    folder.close();
  }
}

const workingCopiesPath = (dataDir: string, sessionId: string): string => join(cacheFolder(), ...wayOf(dataDir, sessionId));

const inJson = (text: string): string => JSON.stringify(text).slice(1, -1);

/**
 * What of a path stands at the end of this piece of JSON. The path may begin in the folder a command worked in, or in the middle,
 * where the text was cut off.
 */
function startOfPath(before: string): string {
  const [, escapes = '', word = ''] = /(\\*)([^\s"'`\\]*)$/.exec(before) ?? [];
  // The letter of `\n` belongs to what stands before the path.
  const path = escapes === '' ? word : word.replace(/^[a-z]/, '');
  return /(?:^|(?<=[=(:,;<>|&{[]))(?!-)(?:~|\$\w+|\$\{\w+\}|[\w.%@+~-]*)(?:\/.*)?$/.exec(path)?.[0] ?? /\/.*$/.exec(path)?.[0] ?? '';
}

/**
 * What the model of a chat was told names the copies its commands had on the computer it came from. Puts the folder here
 * in the place of the one there, in a line of JSON. `sessionHere` gives a session by the id it had there. `nameHere` hears
 * of each copy that is named, by the first characters of its hash, and gives the name of the file, if it is here.
 */
export function moveCopyPaths(
  dataDir: string,
  line: string,
  sessionHere: (idThere: string) => string | undefined,
  nameHere: (sessionId: string, hash: string) => string | undefined,
): string {
  let moved = '';
  let upTo = 0;
  for (const { 0: { length }, 1: folder, index } of line.matchAll(/\/goodvibes\/files\/[0-9a-f]{8}\/([\w%-]{1,400})\//g)) {
    const sessionId = sessionHere(folder!.replaceAll('%2E', '.'));
    if (sessionId === undefined) continue;
    const before = line.slice(Math.max(upTo, index - 4096), index);
    const inQuotes = before.slice(Math.max(...['"', "'", '`'].map((quote) => before.lastIndexOf(quote))) + 1);
    const isQuoted = inQuotes !== before && inQuotes.startsWith('/');
    const start = isQuoted ? inQuotes : startOfPath(before);
    moved += `${line.slice(upTo, index - start.length)}${inJson(workingCopiesPath(dataDir, sessionId))}/`;
    upTo = index + length;
    // A copy that was changed there had a number. The one here is as the file was.
    const [copy, hash, name = ''] = /^([0-9a-f]{16})(?:_\d+)?-([^"'`\\]*)/.exec(line.slice(upTo, upTo + 600)) ?? [];
    if (copy === undefined || hash === undefined) continue;
    const known = nameHere(sessionId, hash);
    const isOther = known !== undefined && isQuoted && !name.startsWith(known);
    moved += `${hash}-${isOther ? inJson(known) : ''}`;
    upTo += copy.length - (isOther ? 0 : name.length);
  }
  return upTo === 0 ? line : moved + line.slice(upTo);
}

/** The folder with the copies of a session, made if it is not there. Undefined where that isn't possible. */
export function workingCopiesDir(dataDir: string, sessionId: string): string | undefined {
  try {
    holdFolder(wayOf(dataDir, sessionId)).close();
    return workingCopiesPath(dataDir, sessionId);
  } catch {
    return undefined;
  }
}

/** A copy has such a name until it is whole. */
const THIS_START = `unfinished-${randomUUID()}`;
const isUnfinished = (name: string): boolean => /^unfinished-[0-9a-f-]{73}$/.test(name);
const isLeftOver = (name: string): boolean => isUnfinished(name) && !name.startsWith(THIS_START);

interface Original {
  readonly size: number;
  readonly mtimeMs: number;
  readonly mtime: Date;
}

/** Whether a copy is there as it was made. `undefined`: nothing has this name. */
function isThere(folder: HeldFolder, name: string, { size, mtimeMs }: Original): boolean | undefined {
  try {
    const fd = folder.open(name, TO_READ);
    try {
      const file = fstatSync(fd);
      return file.isFile() && file.size === size && Math.abs(file.mtimeMs - mtimeMs) < 1;
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    // Anything else, such as a link, belongs to who has put it there.
    return err instanceof Error && 'code' in err && err.code === 'ENOENT' ? undefined : false;
  }
}

/** Copies a file so that it is there whole or not at all. `folder`: where it goes to in `copies`, or below it. */
async function putCopy(copies: HeldFolder, from: string | number, { mtime }: Pick<Original, 'mtime'>, mode: number, name: string, folder = copies): Promise<void> {
  const unfinished = `${THIS_START}-${randomUUID()}`;
  try {
    await copies.copyIn(from, unfinished);
    copies.chmod(unfinished, mode);
    const fd = copies.open(unfinished, TO_READ);
    try {
      futimesSync(fd, mtime, mtime);
    } finally {
      closeSync(fd);
    }
    copies.rename(unfinished, name, folder);
  } catch (err) {
    await copies.removeAll(unfinished).catch(() => {});
    throw err;
  }
}

/** What was changed belongs to who changed it, so the next copy gets another name. */
const nthName = (hash: string, name: string, nth: number): string => `${hash}${nth > 1 ? `_${nth}` : ''}-${name}`;

async function make(from: string, folder: HeldFolder): Promise<string> {
  const original = await stat(from);
  const [, hash = '', name = basename(from)] = /^([0-9a-f]{16})-(.+)$/s.exec(basename(from)) ?? [];
  for (let nth = 1; ; nth += 1) {
    const copy = hash ? nthName(hash, name, nth) : `${nth > 1 ? `${nth}-` : ''}${name}`;
    const there = isThere(folder, copy, original);
    if (there) return copy;
    if (there === false) continue;
    await putCopy(folder, from, original, 0o600, copy);
    return copy;
  }
}

const making = new Map<string, Promise<string>>();

/** The path of a copy of `from`, which is one of the session's files and stays as it is. */
export async function workingCopy(dataDir: string, sessionId: string, from: string): Promise<string> {
  const way = wayOf(dataDir, sessionId);
  const dir = join(cacheFolder(), ...way);
  const key = `${dir}\n${from}`;
  const known = making.get(key);
  if (known) return known;
  // Without a copy, for example because the drive is full, the program can still read the file itself.
  const made = inFolder(way, (folder) => make(from, folder)).then((name) => join(dir, name), (err: unknown) => {
    console.error(`[goodvibes-daemon] ${basename(from)} could not be copied for commands: ${err instanceof Error ? err.message : String(err)}`);
    return from;
  }).finally(() => making.delete(key));
  making.set(key, made);
  return made;
}

const hasCode = (err: unknown, codes: readonly string[]): boolean => err instanceof Error && 'code' in err && codes.includes(String(err.code));

/** With the hash in front, drives take names of up to 255 bytes. */
const LONGEST_NAME = 200;

/** The history of a repository is no part of what it holds. */
const isHistory = (name: string): boolean => name === '.git';

/** What tells one state of a folder from the next, without reading its files. */
async function stateOf(original: HeldFolder, signal: AbortSignal | undefined): Promise<string> {
  const hash = createHash('sha256').update(original.path);
  for await (const { path, folder, name, kind } of filesBelow(original, isHistory, signal)) {
    const facts: Array<string | number> = [path, kind];
    try {
      if (kind === 'link') facts.push(folder.target(name).toString('latin1'));
      if (kind === 'file') {
        const fd = folder.open(name, TO_READ);
        try {
          const { size, mtimeMs, mode } = fstatSync(fd);
          facts.push(size, mtimeMs, mode & 0o111);
        } finally {
          closeSync(fd);
        }
      }
    } catch {
      // It is closed or gone, which is another state.
    }
    hash.update(`${JSON.stringify(facts)}\n`);
  }
  return hash.digest('hex').slice(0, 16);
}

/** The folder with these names in one after the other, made where it is not there. */
function folderBelow(top: HeldFolder, names: readonly string[]): HeldFolder {
  let folder = top;
  try {
    for (const name of names) {
      const above = folder;
      folder = above.folder(name, 'make', 0o700);
      if (above !== top) above.close();
    }
    return folder;
  } catch (err) {
    if (folder !== top) folder.close();
    throw err;
  }
}

/** Where a link leads from the copy of its folder: to the copy of what is in that folder too, and to everything else itself. */
function targetInCopy(original: string, path: string, target: Buffer): Buffer {
  const said = target.toString();
  const beside = dirname(join(original, path));
  const whole = resolve(beside, said);
  const isInside = isPathAtOrInside(whole, original);
  if (isAbsolute(said) !== isInside) return target;
  return Buffer.from(isInside ? relative(beside, whole) || '.' : whole);
}

/** The files of a plugin come without the right to be run, so what names its own program counts as well. */
function isToRun(fd: number, mode: number): boolean {
  const start = Buffer.alloc(2);
  return (mode & 0o111) !== 0 || (readSync(fd, start, 0, 2, 0) === 2 && start.toString('latin1') === '#!');
}

/** Copies what is missing in `copy`. What is there belongs to the commands. Gives what can't be read, and so is not in it. */
async function fill(
  copies: HeldFolder, copy: HeldFolder, original: HeldFolder, signal: AbortSignal | undefined, isNoPart = isHistory,
): Promise<readonly string[]> {
  const leftOut: string[] = [];
  for await (const { path, folder, name, kind } of filesBelow(original, isNoPart, signal)) {
    if (kind === 'closed folder') {
      leftOut.push(`${path}/`);
      continue;
    }
    const names = path.split('/');
    let to = copy;
    let fd: number | undefined;
    try {
      try {
        to = folderBelow(copy, kind === 'empty folder' ? names : names.slice(0, -1));
        if (kind === 'empty folder' || to.has(name)) continue;
        if (kind === 'link') to.makeLink(name, targetInCopy(original.path, path, folder.target(name)));
        else fd = folder.open(name, TO_READ);
      } catch (err) {
        if (hasCode(err, ['EACCES', 'EPERM'])) leftOut.push(path);
        // It is gone, or a command has put something else in its place or in its way.
        else if (!hasCode(err, ['ENOENT', 'ENOTDIR', 'ELOOP', 'EEXIST'])) throw err;
      }
      if (fd === undefined) continue;
      const file = fstatSync(fd);
      if (file.isFile()) await putCopy(copies, fd, file, isToRun(fd, file.mode) ? 0o700 : 0o600, name, to);
    } finally {
      if (fd !== undefined) closeSync(fd);
      if (to !== copy) to.close();
    }
  }
  return leftOut;
}

/** The folder of a copy, under the first name that no command has taken for something else. */
function holdCopy(copies: HeldFolder, hash: string, name: string): readonly [name: string, folder: HeldFolder] {
  for (let nth = 1; ; nth += 1) {
    const copy = nthName(hash, name, nth);
    try {
      return [copy, copies.folder(copy, 'make', 0o700)];
    } catch (err) {
      if (!hasCode(err, ['ENOTDIR', 'ELOOP'])) throw err;
    }
  }
}

export interface WorkingFolder {
  readonly path: string;
  /** What GoodVibes may not read, and so is missing in it. */
  readonly leftOut: readonly string[];
}

const filling = new Map<string, Promise<unknown>>();

/**
 * A copy of a folder and all that is in it for the commands of a session, called by `name`. `from` is its real path. What is
 * missing in it is put back, and what commands have changed stays. Once the folder itself has changed, there is another copy.
 */
export async function workingFolder(dataDir: string, sessionId: string, name: string, from: string, signal?: AbortSignal): Promise<WorkingFolder> {
  const way = wayOf(dataDir, sessionId);
  const dir = join(cacheFolder(), ...way);
  const original = openFolder(from);
  try {
    const hash = await stateOf(original, signal);
    const key = `${dir}\n${hash}-${name}`;
    // Afterwards there is little left to do.
    for (let other = filling.get(key); other; other = filling.get(key)) await orAborted(other.catch(() => {}), signal);
    const filled = inFolder(way, async (copies) => {
      const [copy, folder] = holdCopy(copies, hash, firstChars(name, LONGEST_NAME));
      try {
        return { path: join(dir, copy), leftOut: await fill(copies, folder, original, signal) };
      } finally {
        folder.close();
      }
    }).finally(() => filling.delete(key));
    filling.set(key, filled);
    return await filled;
  } catch (err) {
    throw isDiskFull(err) ? new Error(whyDiskFull(err, cacheFolder())) : err;
  } finally {
    original.close();
  }
}

/** Opens the folder with the copies of a session. Undefined when there is none. */
function heldCopies(dataDir: string, sessionId: string): HeldFolder | undefined {
  let folder: HeldFolder | undefined;
  try {
    folder = openFolder(realpathSync(cacheFolder()));
    for (const name of wayOf(dataDir, sessionId)) {
      const above = folder;
      folder = undefined;
      try {
        folder = above.folder(name);
      } finally {
        above.close();
      }
    }
    return folder;
  } catch (err) {
    if (hasCode(err, ['ENOENT', 'ENOTDIR', 'ELOOP'])) return undefined;
    throw err;
  }
}

/** Copies of chats that got theirs since the service started. A chat gets them before it is there itself. */
const given = new Set<string>();

/**
 * Gives the copy of a chat what the commands of the first one had, as it is now. Says how that was named in the chat, and
 * how it is named for the copy; undefined when there is nothing.
 */
export async function copyWorkingCopies(dataDir: string, from: string, to: string, signal?: AbortSignal): Promise<{ readonly from: string; readonly to: string } | undefined> {
  let original: HeldFolder | undefined;
  try {
    original = heldCopies(dataDir, from);
    if (!original || (await original.entries()).length === 0) return undefined;
    given.add(to);
    await inFolder(wayOf(dataDir, to), (copies) => fill(copies, copies, original, signal, isUnfinished));
    return { from: `/${wayOf(dataDir, from).join('/')}`, to: `/${wayOf(dataDir, to).join('/')}` };
  } catch (err) {
    await removeWorkingCopies(dataDir, to).catch(() => {});
    signal?.throwIfAborted();
    // The texts of the copy go on naming what the first chat has.
    console.error(`[goodvibes-daemon] The files that commands had in session ${from} could not be copied for ${to}: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  } finally {
    original?.close();
  }
}

export function removeWorkingCopies(dataDir: string, sessionId: string): Promise<void> {
  given.delete(sessionId);
  return inFolder(wayToCopies(dataDir), (folder) => folder.removeAll(folderOf(sessionId), 'evenLocked'));
}

/** Removes the copies of sessions that are gone, and what an earlier start of the service left unfinished. */
export async function removeOldWorkingCopies(dataDir: string, sessionIds: () => ReadonlySet<string>): Promise<void> {
  await inFolder(wayToCopies(dataDir), async (folder) => {
    const namesIn = async (held: HeldFolder): Promise<string[]> => (await held.entries()).map(({ name }) => name);
    const names = await namesIn(folder);
    if (names.length === 0) return;
    const kept = new Set([...sessionIds(), ...given].map(folderOf));
    const removeLeftOvers = async (copies: HeldFolder): Promise<unknown> =>
      Promise.all((await namesIn(copies)).filter(isLeftOver).map((name) => copies.removeAll(name)));
    // What can't be deleted now is tried again at the next start.
    await Promise.allSettled(names.map((name) => (kept.has(name) ? inFolder([...wayToCopies(dataDir), name], removeLeftOvers) : folder.removeAll(name, 'evenLocked'))));
  });
}
