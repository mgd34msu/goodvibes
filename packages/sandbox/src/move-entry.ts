import { closeSync, constants, fchmodSync, fstatSync, futimesSync, linkSync, lstatSync, readlinkSync, readSync, symlinkSync, unlinkSync, type Stats } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { firstChars } from '@goodvibes/contracts';
import { openFolder, TO_READ, writeAllSync, type HeldFolder } from './held-folder.ts';
import { openForOwner, OWNER, withoutHandle } from './rights.ts';
import { unfinishedName } from './unfinished-files.ts';

/*
 * What a command has made is moved to a name that was free a moment ago. Another program can have put something there
 * meanwhile, and that is never replaced: nothing has changed then, and the answer is false.
 */

const COPIED_AT_ONCE = 1024 * 1024;
const NEW_FILE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL;

const codeOf = (err: unknown): string => (err instanceof Error && 'code' in err ? String(err.code) : '');

/** Not every drive gives a file a second name, or as many as one likes. */
const hasNoSecondName = (err: unknown): boolean => ['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EMLINK'].includes(codeOf(err));

/** A socket or pipe is of no use once its command has ended. */
const isKept = (st: Stats): boolean => st.isFile() || st.isDirectory() || st.isSymbolicLink();

/** No name of a file or folder is longer than this on Linux and macOS. */
const LONGEST_NAME_BYTES = 255;

/** The `n`th name for something whose own one is taken: without the last letters of a long one, if there is no room for all of it. */
export function nameBeside(name: string, n = 1): string {
  const end = `.from-command${n > 1 ? `-${n}` : ''}`;
  let begin = name;
  while (Buffer.byteLength(begin) + end.length > LONGEST_NAME_BYTES) begin = firstChars(begin, begin.length - 1);
  return `${begin}${end}`;
}

export function freeNameBeside(folder: string, name: string): string {
  for (let n = 1; ; n += 1) {
    const candidate = nameBeside(name, n);
    if (!lstatSync(join(folder, candidate), { throwIfNoEntry: false })) return candidate;
  }
}

/** For something whose own name is taken: moves it to a free one beside that, and returns that one. `move` is one of those below. */
export function moveBeside(name: string, move: (as: string) => boolean): string {
  for (let n = 1; ; n += 1) if (move(nameBeside(name, n))) return nameBeside(name, n);
}

/** What the person or the model is told then. `path`: the one that is taken. */
export const savedBeside = (path: string, as: string): string => `${path} already existed, so the new one was saved as ${join(dirname(path), as)}.`;

/** Moves one entry of a command, whatever rights the command has left on it. `from` and `folder` are in opened folders. */
export function moveToFreeName(from: string, folder: string, name: string, st: Stats): boolean {
  const target = join(folder, name);
  if (!isKept(st)) {
    unlinkSync(from);
    return true;
  }
  if (!st.isDirectory()) {
    try {
      if (st.isSymbolicLink()) symlinkSync(readlinkSync(from), target);
      else linkSync(from, target);
      unlinkSync(from);
      return true;
    } catch (err) {
      if (codeOf(err) === 'EEXIST') return false;
      if (st.isSymbolicLink() || (codeOf(err) !== 'EXDEV' && !hasNoSecondName(err))) throw err;
    }
  }
  const source = openFolder(withoutHandle(dirname(from)));
  try {
    const to = openFolder(withoutHandle(folder));
    try {
      return moveBetween(source, basename(from), to, st, name);
    } finally {
      to.close();
    }
  } finally {
    source.close();
  }
}

/** Copies a file, a link or a folder with its permissions and times. */
function copyBetween(from: HeldFolder, name: string, to: HeldFolder, as: string): void {
  const at = join(from.path, name);
  const st = lstatSync(at);
  if (st.isSymbolicLink()) return to.makeLink(as, from.target(name));
  if (!isKept(st)) return;
  const closed = openForOwner(at, st.isDirectory() ? OWNER : 0o400);
  try {
    if (!st.isDirectory()) return copyFile(from, name, to, as, st);
    copyFolder(from, name, to, as, st);
  } finally {
    if (closed !== undefined) from.chmod(name, closed);
  }
  to.chmod(as, st.mode & 0o7777);
}

function copyFolder(from: HeldFolder, name: string, to: HeldFolder, as: string, st: Stats): void {
  const inside = from.folder(name);
  try {
    const made = to.folder(as, 'make');
    try {
      for (const one of inside.names()) copyBetween(inside, one, made, one);
    } finally {
      made.close();
    }
  } finally {
    inside.close();
  }
  const fd = to.open(as, TO_READ);
  try {
    futimesSync(fd, st.atime, st.mtime);
  } finally {
    closeSync(fd);
  }
}

/** Whether a file that was opened when it was made still has this name. */
function isStillAt(made: number, folder: HeldFolder, name: string): boolean {
  let fd: number;
  try {
    fd = folder.open(name, TO_READ);
  } catch {
    return false;
  }
  try {
    const [own, there] = [fstatSync(made), fstatSync(fd)];
    return own.ino === there.ino && own.dev === there.dev;
  } finally {
    closeSync(fd);
  }
}

/** EEXIST also when another program has put something in the place of the copy before it was complete. */
function copyFile(from: HeldFolder, name: string, to: HeldFolder, as: string, st: Stats): void {
  const fd = from.open(name, TO_READ);
  try {
    const made = to.open(as, NEW_FILE);
    try {
      const piece = Buffer.allocUnsafe(COPIED_AT_ONCE);
      for (let bytes = readSync(fd, piece); bytes > 0; bytes = readSync(fd, piece)) writeAllSync(made, piece.subarray(0, bytes));
      futimesSync(made, st.atime, st.mtime);
      if (!isStillAt(made, to, as)) throw Object.assign(new Error(`EEXIST: something else is at "${join(to.path, as)}" by now`), { code: 'EEXIST' });
      fchmodSync(made, st.mode & 0o7777);
    } catch (err) {
      if (isStillAt(made, to, as)) to.remove(as);
      throw err;
    } finally {
      closeSync(made);
    }
  } finally {
    closeSync(fd);
  }
}

/** Gives a file or a folder another name on the same disk. */
function renameToFree(from: HeldFolder, name: string, to: HeldFolder, as: string, isFolder: boolean): boolean {
  if (from.renameIfFree(name, as, to)) return true;
  if (to.has(as)) return false;
  // The system or the drive can't do that in one step, or not at all.
  try {
    if (isFolder) {
      // This takes the place of an empty folder at most.
      from.rename(name, as, to);
      return true;
    }
    try {
      from.alsoAs(name, to, as);
    } catch (err) {
      if (!hasNoSecondName(err)) throw err;
      // Here only a new file never takes the place of another one.
      copyBetween(from, name, to, as);
    }
  } catch (err) {
    if (['EEXIST', 'ENOTDIR', 'ENOTEMPTY'].includes(codeOf(err))) return false;
    throw err;
  }
  from.remove(name);
  return true;
}

/**
 * Moves a file or a folder of a command, whatever rights the command has left on it, into a folder that another command can
 * exchange for a link meanwhile. `as`: its name there.
 */
export function moveBetween(from: HeldFolder, name: string, to: HeldFolder, st: Stats, as = name): boolean {
  const isFolder = st.isDirectory();
  // A folder can only be moved to another one by who may write to it.
  const before = isFolder ? openForOwner(join(from.path, name), OWNER) : undefined;
  try {
    try {
      return renameToFree(from, name, to, as, isFolder);
    } catch (err) {
      if (codeOf(err) !== 'EXDEV') throw err;
    }
    // Another disk: the original goes only once the copy stands complete under its name.
    const part = unfinishedName(as);
    let isMoved = false;
    try {
      copyBetween(from, name, to, part);
      isMoved = renameToFree(to, part, to, as, isFolder);
    } finally {
      if (!isMoved) to.removeNow(part);
    }
    if (isMoved) from.removeNow(name);
    return isMoved;
  } finally {
    if (before !== undefined) {
      if (from.has(name)) from.chmod(name, before);
      else to.chmod(as, before);
    }
  }
}
