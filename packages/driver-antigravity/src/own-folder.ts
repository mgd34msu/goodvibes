/**
 * The folders GoodVibes keeps for Antigravity. An Antigravity in a sandbox writes to its own, and GoodVibes itself runs in none:
 * a link that was put there would lead it to files the sandbox keeps closed. So a folder is opened where it really is, the work
 * is done in what was opened, and no link in there is followed.
 */
import { closeSync, fstatSync, readFileSync, readSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { canCommandsWriteTo, openFolder, openOrMakeFolder, resolvePathThroughSymlinks, TO_READ, type HeldFolder } from '@goodvibes/sandbox';
import { AntigravityError } from './error.ts';

/** How many names at the end of such a path are GoodVibes' own, as in `goodvibes-harness-profiles/antigravity/default`. */
const OWN_NAMES = 3;

const codeOf = (err: unknown): string => (err instanceof Error && 'code' in err ? String(err.code) : '');

export const isMissing = (err: unknown): boolean => codeOf(err) === 'ENOENT';

/** A link or a file is where a folder was to be opened. */
export const isNoFolder = (err: unknown): boolean => ['ELOOP', 'ENOTDIR'].includes(codeOf(err));

/** The same for a file: a link, or the place of a socket. */
const isNoFile = (err: unknown): boolean => isNoFolder(err) || ['ENXIO', 'EOPNOTSUPP'].includes(codeOf(err));

const notItsFolder = (path: string): AntigravityError => new AntigravityError(
  `Antigravity cannot be used: something else is in the place of its folder ${path}, such as a link that leads elsewhere. Delete what is there, or put the folder back.`,
);

/** Where the person's own links lead. To ask whether one may be followed takes some milliseconds. */
const followed = new Map<string, string>();

/** The real path of `top`. The person may have moved it to another drive, but not to where a sandbox lets nothing write. */
function placeOf(top: string): string {
  const real = resolvePathThroughSymlinks(top);
  const usual = join(resolvePathThroughSymlinks(join(top, '../../..')), ...top.split(sep).slice(-OWN_NAMES));
  if (real === usual || real === followed.get(top)) return real;
  if (!canCommandsWriteTo(real, { butProfiles: true })) throw notItsFolder(top);
  followed.set(top, real);
  return real;
}

/** From one folder to one in it, which is made if it isn't there. */
function enter(above: HeldFolder, name: string, isPrivate: boolean): HeldFolder {
  try {
    const folder = above.folder(name, 'make', 0o700);
    if (isPrivate) {
      try {
        above.openUp(name);
      } catch {
        // Not every drive has permissions.
      }
    }
    return folder;
  } finally {
    above.close();
  }
}

/** Opens `path`, which is `top` or lies in it. `make`: with what is missing on the way, and for its owner only. */
export function openOwnFolder(top: string, path = top, how?: 'make'): HeldFolder {
  const inside = relative(top, path).split(sep).filter(Boolean);
  let at = path;
  try {
    const place = placeOf(top);
    if (!how) return openFolder(join(place, ...inside));
    const own = place.split(sep).slice(-OWN_NAMES).filter(Boolean);
    let folder = openOrMakeFolder(join(place, '../../..'));
    for (const [i, name] of [...own, ...inside].entries()) {
      const below = i + 1 - own.length;
      at = join(top, ...inside.slice(0, Math.max(0, below)));
      folder = enter(folder, name, below >= 0);
    }
    return folder;
  } catch (err) {
    throw isNoFolder(err) ? notItsFolder(at) : err;
  }
}

/** Opens such a folder; nothing when there is none. */
export function findOwnFolder(top: string, path: string): HeldFolder | undefined {
  try {
    return openOwnFolder(top, path);
  } catch (err) {
    if (isMissing(err) || err instanceof AntigravityError) return undefined;
    throw err;
  }
}

/** Does something in such a folder. */
export function inOwnFolder<T>(top: string, path: string, work: (folder: HeldFolder) => T): T {
  const folder = openOwnFolder(top, path);
  try {
    return work(folder);
  } finally {
    folder.close();
  }
}

/** Opens a file to read it. Nothing when it isn't there, or is none: from a pipe, one would wait for good. */
export function openFileIn(folder: HeldFolder, name: string): number | undefined {
  let fd: number;
  try {
    fd = folder.open(name, TO_READ);
  } catch (err) {
    if (isMissing(err) || isNoFile(err)) return undefined;
    throw err;
  }
  if (fstatSync(fd).isFile()) return fd;
  closeSync(fd);
  return undefined;
}

/** What is in a file; nothing when it can't be read, or is longer than `most` bytes. */
export function readFileIn(folder: HeldFolder, name: string, most = Number.POSITIVE_INFINITY): Buffer | undefined {
  let fd: number | undefined;
  try {
    fd = openFileIn(folder, name);
    return fd === undefined || fstatSync(fd).size > most ? undefined : readFileSync(fd);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The last bytes of an open file, and how many there are in all. */
export function readEnd(fd: number, most: number): { readonly size: number; readonly end: Buffer } {
  const { size } = fstatSync(fd);
  const end = Buffer.alloc(Math.min(size, most));
  return { size, end: end.subarray(0, readSync(fd, end, 0, end.length, size - end.length)) };
}

/** Reads a file in one of the folders, as `readFileIn` does. */
export function readOwnFile(top: string, file: string, most?: number): Buffer | undefined {
  try {
    return inOwnFolder(top, dirname(file), (folder) => readFileIn(folder, basename(file), most));
  } catch {
    return undefined;
  }
}

/** Deletes a file in one of the folders, if it is there. */
export function removeOwnFile(top: string, file: string): void {
  try {
    inOwnFolder(top, dirname(file), (folder) => folder.removeNow(basename(file)));
  } catch (err) {
    if (!isMissing(err)) throw err;
  }
}
