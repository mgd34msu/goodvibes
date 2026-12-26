import {
  closeSync, constants, cpSync, linkSync, lstatSync, readdirSync, readlinkSync, readSync, renameSync, symlinkSync, unlinkSync, type Stats,
} from 'node:fs';
import { join } from 'node:path';
import { TO_READ, writeAllSync, type HeldFolder } from './held-folder.ts';
import { isRefused, openForOwner, OWNER, removeAllSync, removeIfPossible, setMode } from './rights.ts';
import { unfinishedName } from './unfinished-files.ts';

const COPIED_AT_ONCE = 1024 * 1024;

const codeOf = (err: unknown): unknown => (err instanceof Error && 'code' in err ? err.code : undefined);

/** A socket or pipe is of no use once its command has ended. */
const isKept = (st: Stats): boolean => st.isFile() || st.isDirectory() || st.isSymbolicLink();

export function freeNameBeside(folder: string, name: string): string {
  for (let n = 1; ; n += 1) {
    const candidate = `${name}.from-command${n > 1 ? `-${n}` : ''}`;
    if (!lstatSync(join(folder, candidate), { throwIfNoEntry: false })) return candidate;
  }
}

/** Opens everything in here that its owner can't read. Returns the permissions that it had. */
function openToRead(path: string, inside = ''): (readonly [inside: string, mode: number])[] {
  const at = join(path, inside);
  const st = lstatSync(at);
  if (!st.isDirectory() && !st.isFile()) return [];
  const before = openForOwner(at, st.isDirectory() ? OWNER : 0o400);
  return [
    ...(before === undefined ? [] : [[inside, before] as const]),
    ...(st.isDirectory() ? readdirSync(at).flatMap((name) => openToRead(path, join(inside, name))) : []),
  ];
}

/** Copies a file or folder with its permissions. Nothing is left of the copy if it can't be complete. */
function copyWhole(from: string, to: string): void {
  const copy = (): void => cpSync(from, to, {
    recursive: true, preserveTimestamps: true, verbatimSymlinks: true, errorOnExist: true, force: false, filter: (path) => isKept(lstatSync(path)),
  });
  try {
    try {
      copy();
    } catch (err) {
      if (!isRefused(err)) throw err;
      removeAllSync(to);
      const closed = openToRead(from).reverse();
      const close = (folder: string): void => {
        for (const [inside, mode] of closed) setMode(join(folder, inside), mode);
      };
      try {
        copy();
        close(to);
      } catch (failure) {
        close(from);
        throw failure;
      }
    }
  } catch (err) {
    removeIfPossible(to);
    throw err;
  }
}

/**
 * Moves one entry of a command to a name that was free a moment ago, whatever rights the command has left on it. Never
 * replaces a file that came up there meanwhile.
 */
export function moveToFreeName(from: string, folder: string, name: string, st: Stats): void {
  const target = join(folder, name);
  if (st.isSymbolicLink()) {
    symlinkSync(readlinkSync(from), target);
    unlinkSync(from);
    return;
  }
  if (!isKept(st)) {
    unlinkSync(from);
    return;
  }
  if (st.isFile()) {
    try {
      linkSync(from, target);
      unlinkSync(from);
      return;
    } catch (err) {
      const code = codeOf(err);
      if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP' && code !== 'EMLINK' && code !== 'EXDEV') throw err;
    }
  }
  moveEntry(from, folder, name, st);
}

/** Copies a file, a link or a folder with its permissions. */
function copyBetween(from: HeldFolder, name: string, to: HeldFolder, as: string): void {
  const at = join(from.path, name);
  const st = lstatSync(at);
  if (st.isSymbolicLink()) return to.makeLink(as, from.target(name));
  if (!isKept(st)) return;
  const mode = openForOwner(at, st.isDirectory() ? OWNER : 0o400) ?? st.mode & 0o7777;
  if (st.isDirectory()) {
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
  } else {
    const fd = from.open(name, TO_READ);
    try {
      const made = to.open(as, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
      try {
        const piece = Buffer.allocUnsafe(COPIED_AT_ONCE);
        for (let bytes = readSync(fd, piece); bytes > 0; bytes = readSync(fd, piece)) writeAllSync(made, piece.subarray(0, bytes));
      } finally {
        closeSync(made);
      }
    } finally {
      closeSync(fd);
    }
  }
  to.chmod(as, mode);
}

/**
 * Moves one entry of a command, whatever rights the command has left on it, into a folder that another command can exchange for a
 * link meanwhile.
 */
export function moveBetween(from: HeldFolder, name: string, to: HeldFolder, st: Stats): void {
  // A folder can only be moved to another one by who may write to it.
  const before = st.isDirectory() ? openForOwner(join(from.path, name), OWNER) : undefined;
  try {
    try {
      from.rename(name, name, to);
    } catch (err) {
      if (codeOf(err) !== 'EXDEV') throw err;
      // Another disk: the original goes only once the copy stands complete under its name.
      const part = unfinishedName(name);
      try {
        copyBetween(from, name, to, part);
        to.rename(part, name);
      } catch (failure) {
        to.removeNow(part);
        throw failure;
      }
      from.removeNow(name);
    }
  } finally {
    if (before !== undefined) (from.has(name) ? from : to).chmod(name, before);
  }
}

/** The same in one step, for a file or folder in a place where something may still be at work. */
function moveEntry(from: string, folder: string, name: string, st: Stats): void {
  const target = join(folder, name);
  // A folder can only be moved to another one by who may write to it.
  const before = st.isDirectory() ? openForOwner(from, OWNER) : undefined;
  try {
    renameSync(from, target);
    if (before !== undefined) setMode(target, before);
  } catch (err) {
    try {
      if (codeOf(err) !== 'EXDEV') throw err;
      // Another disk: the original goes only once the copy stands complete under its name.
      const part = join(folder, freeNameBeside(folder, `.${name}`));
      copyWhole(from, part);
      renameSync(part, target);
    } catch (failure) {
      if (before !== undefined) setMode(from, before);
      throw failure;
    }
    setMode(target, st.mode & 0o7777);
    removeAllSync(from);
  }
}
