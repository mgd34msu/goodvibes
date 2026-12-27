/**
 * Copies of a chat's files for the agent's commands and for outside programs. The files themselves lie among GoodVibes'
 * own data, which nothing may touch unasked. A copy lies outside of it, so that a program can open, change, move or
 * delete it: when it is named again, it is made again if it is not there as it was.
 *
 * Commands may write in the home folder, so each folder on the way to the copies can be a link by now. The service works
 * outside of every sandbox and would follow it: hence only in folders it holds open.
 */
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fchmodSync, fstatSync, futimesSync, mkdirSync, realpathSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { openFolder, TO_READ, type HeldFolder } from '@goodvibes/sandbox';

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
const isLeftOver = (name: string): boolean => /^unfinished-[0-9a-f-]{73}$/.test(name) && !name.startsWith(THIS_START);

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

async function make(from: string, folder: HeldFolder): Promise<string> {
  const original = await stat(from);
  const [, hash = '', name = basename(from)] = /^([0-9a-f]{16})-(.+)$/s.exec(basename(from)) ?? [];
  // One that has been changed belongs to who changed it, so the next one gets another name.
  for (let nth = 1; ; nth += 1) {
    const copy = hash ? `${hash}${nth > 1 ? `_${nth}` : ''}-${name}` : `${nth > 1 ? `${nth}-` : ''}${name}`;
    const there = isThere(folder, copy, original);
    if (there) return copy;
    if (there === false) continue;
    const unfinished = `${THIS_START}-${randomUUID()}`;
    try {
      await folder.copyIn(from, unfinished);
      const fd = folder.open(unfinished, TO_READ);
      try {
        fchmodSync(fd, 0o600);
        futimesSync(fd, original.mtime, original.mtime);
      } finally {
        closeSync(fd);
      }
      folder.rename(unfinished, copy);
    } catch (err) {
      await folder.removeAll(unfinished).catch(() => {});
      throw err;
    }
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

export const removeWorkingCopies = (dataDir: string, sessionId: string): Promise<void> =>
  inFolder(wayToCopies(dataDir), (folder) => folder.removeAll(folderOf(sessionId)));

/** Removes the copies of sessions that are gone, and what an earlier start of the service left unfinished. */
export async function removeOldWorkingCopies(dataDir: string, sessionIds: () => ReadonlySet<string>): Promise<void> {
  await inFolder(wayToCopies(dataDir), async (folder) => {
    const namesIn = async (held: HeldFolder): Promise<string[]> => (await held.entries()).map(({ name }) => name);
    const names = await namesIn(folder);
    if (names.length === 0) return;
    const kept = new Set([...sessionIds()].map(folderOf));
    const removeLeftOvers = async (copies: HeldFolder): Promise<unknown> =>
      Promise.all((await namesIn(copies)).filter(isLeftOver).map((name) => copies.removeAll(name)));
    // What can't be deleted now is tried again at the next start.
    await Promise.allSettled(names.map((name) => (kept.has(name) ? inFolder([...wayToCopies(dataDir), name], removeLeftOvers) : folder.removeAll(name))));
  });
}
