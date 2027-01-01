import { closeSync, constants, fstatSync, linkSync, lstatSync, readlinkSync, symlinkSync, unlinkSync, type BigIntStats, type Stats } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { firstChars } from '@goodvibes/contracts';
import { carryWhole, copyContent, giveLinkTimes, setWholeMode } from './file-metadata-copy.ts';
import { openFolder, TO_READ, type HeldFolder } from './folder-handle.ts';
import type { LongStep, Steps } from './cooperative-scheduling.ts';
import { openForOwner, OWNER, withoutHandle } from './file-permission-repair.ts';
import { unfinishedName } from './partial-files.ts';

/*
 * What a command has made is moved to a name that was free a moment ago. Another program can have put something there
 * meanwhile, and that is never replaced: nothing has changed then, and the answer is false.
 */

const NEW_FILE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL;

const codeOf = (err: unknown): string => (err instanceof Error && 'code' in err ? String(err.code) : '');

/** Not every drive gives a file a second name, or as many as one likes. */
const hasNoSecondName = (err: unknown): boolean => ['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EMLINK'].includes(codeOf(err));

/** A socket or pipe is of no use once its command has ended. */
const isKept = (st: Pick<Stats, 'isFile' | 'isDirectory' | 'isSymbolicLink'>): boolean => st.isFile() || st.isDirectory() || st.isSymbolicLink();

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
export function* moveBeside(name: string, move: (as: string) => Steps<boolean>): Steps<string> {
  for (let n = 1; ; n += 1) if (yield* move(nameBeside(name, n))) return nameBeside(name, n);
}

/** What the person or the model is told then. `path`: the one that is taken. */
export const savedBeside = (path: string, as: string): string => `${path} already existed, so the new one was saved as ${join(dirname(path), as)}.`;

/**
 * Moves one entry of a command, whatever rights the command has left on it. `from` and `folder` are in opened folders. `note` hears
 * where the copy lies on another disk that is to be deleted when GoodVibes ends before it is whole, and nothing once that is over.
 */
export function* moveToFreeName(from: string, folder: string, name: string, st: Stats, note?: (part?: string) => void): Steps<boolean> {
  const target = join(folder, name);
  if (!isKept(st)) {
    unlinkSync(from);
    return true;
  }
  if (!st.isDirectory()) {
    try {
      if (st.isSymbolicLink()) {
        const original = lstatSync(from, { bigint: true });
        symlinkSync(readlinkSync(from), target);
        giveLinkTimes(target, original);
      } else linkSync(from, target);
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
      return yield* moveBetween(source, basename(from), to, st, name, note);
    } finally {
      to.close();
    }
  } finally {
    source.close();
  }
}

/** Where something is in a copy: the names of the folders from the top one on, and its own. */
type Way = readonly [string, ...string[]];

/** What is being copied. */
interface Copy {
  /** The folder it goes to. */
  readonly top: HeldFolder;
  /** The files that have several names, by their number. With all names in one folder, each is still one file in the copy. */
  readonly files: Map<string, Way>;
  /** The folders that are closed to their owner. They stay open until all is copied, the inner ones first in here. */
  readonly closed: { readonly way: Way; readonly mode: number }[];
}

/** Copies a file, a link or a folder with all that belongs to it. */
function* copyBetween(from: HeldFolder, name: string, to: HeldFolder, as: string): Steps<void> {
  const copy: Copy = { top: to, files: new Map(), closed: [] };
  yield* copyEntry(from, name, to, [as], copy);
  for (const { way, mode } of copy.closed) atEndOf(to, way, (folder, own) => folder.chmod(own, mode));
}

/** Does something in the folder that a way ends in. */
function atEndOf(top: HeldFolder, [first, ...others]: Way, act: (folder: HeldFolder, name: string) => void): void {
  const [next, ...rest] = others;
  if (next === undefined) return act(top, first);
  const folder = top.folder(first);
  try {
    atEndOf(folder, [next, ...rest], act);
  } finally {
    folder.close();
  }
}

function* copyEntry(from: HeldFolder, name: string, to: HeldFolder, way: Way, copy: Copy): Steps<void> {
  const at = join(from.path, name);
  const as = way.at(-1) ?? name;
  const st = lstatSync(at, { bigint: true });
  if (st.isSymbolicLink()) return to.makeLink(as, from.target(name), st);
  if (!isKept(st)) return;
  const id = st.isFile() && st.nlink > 1n ? `${st.dev}:${st.ino}` : undefined;
  if (id !== undefined && isLinked(copy, copy.files.get(id), to, as)) return;
  const closed = openForOwner(at, st.isDirectory() ? OWNER : 0o400);
  try {
    if (st.isDirectory()) yield* copyFolder(from, name, to, way, copy, st);
    else yield* copyFile(from, name, to, as, st);
  } finally {
    if (closed !== undefined) from.chmod(name, closed);
  }
  if (id !== undefined) copy.files.set(id, way);
}

/** Gives a copy that is there already one more name. Not every drive can. */
function isLinked({ top }: Copy, way: Way | undefined, to: HeldFolder, as: string): boolean {
  if (!way) return false;
  try {
    atEndOf(top, way, (folder, name) => folder.alsoAs(name, to, as));
    return true;
  } catch {
    return false;
  }
}

function* copyFolder(from: HeldFolder, name: string, to: HeldFolder, way: Way, copy: Copy, st: BigIntStats): Steps<void> {
  const as = way.at(-1) ?? name;
  const inside = from.folder(name);
  try {
    const made = to.folder(as, 'make');
    try {
      for (const one of inside.names()) {
        yield* copyEntry(inside, one, made, [...way, one], copy);
        yield;
      }
    } finally {
      made.close();
    }
  } finally {
    inside.close();
  }
  const fd = from.open(name, TO_READ);
  try {
    const made = to.open(as, TO_READ);
    try {
      carryWhole(fd, made, st);
      const mode = fstatSync(made).mode & 0o7777;
      if ((mode & OWNER) !== OWNER) {
        setWholeMode(made, mode | OWNER);
        copy.closed.push({ way, mode });
      }
    } finally {
      closeSync(made);
    }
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
function* copyFile(from: HeldFolder, name: string, to: HeldFolder, as: string, st: BigIntStats): Steps<void> {
  const fd = from.open(name, TO_READ);
  try {
    const made = to.open(as, NEW_FILE);
    try {
      yield* copyContent(fd, made);
      if (!isStillAt(made, to, as)) throw Object.assign(new Error(`EEXIST: something else is at "${join(to.path, as)}" by now`), { code: 'EEXIST' });
      carryWhole(fd, made, st);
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
function* renameToFree(from: HeldFolder, name: string, to: HeldFolder, as: string, isFolder: boolean): Steps<boolean> {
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
      yield* copyBetween(from, name, to, as);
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
 * exchange for a link meanwhile. `as`: its name there. `note`: see `moveToFreeName`.
 */
export function* moveBetween(from: HeldFolder, name: string, to: HeldFolder, st: Stats, as = name, note?: (part?: string) => void): Steps<boolean> {
  const isFolder = st.isDirectory();
  // A folder can only be moved to another one by who may write to it.
  const before = isFolder ? openForOwner(join(from.path, name), OWNER) : undefined;
  try {
    try {
      return yield* renameToFree(from, name, to, as, isFolder);
    } catch (err) {
      if (codeOf(err) !== 'EXDEV') throw err;
    }
    // Another disk: the original goes only once the copy stands complete under its name.
    const part = unfinishedName(as);
    const remove = (folder: HeldFolder, one: string): LongStep => ({ now: () => folder.removeNow(one), aside: () => folder.removeAll(one) });
    note?.(join(to.path, part));
    let isMoved = false;
    try {
      yield* copyBetween(from, name, to, part);
      isMoved = yield* renameToFree(to, part, to, as, isFolder);
    } finally {
      if (!isMoved && to.has(part)) yield remove(to, part);
      note?.();
    }
    if (isMoved) yield remove(from, name);
    return isMoved;
  } finally {
    if (before !== undefined) {
      if (from.has(name)) from.chmod(name, before);
      else to.chmod(as, before);
    }
  }
}
