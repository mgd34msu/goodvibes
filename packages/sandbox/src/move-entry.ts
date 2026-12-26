import { closeSync, constants, futimesSync, linkSync, lstatSync, readlinkSync, readSync, symlinkSync, unlinkSync, type Stats } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { openFolder, TO_READ, writeAllSync, type HeldFolder } from './held-folder.ts';
import { openForOwner, OWNER, withoutHandle } from './rights.ts';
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

/**
 * Moves one entry of a command to a name that was free a moment ago, whatever rights the command has left on it. Never
 * replaces a file that came up there meanwhile. `from` and `folder` are in opened folders.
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
  const source = openFolder(withoutHandle(dirname(from)));
  try {
    const to = openFolder(withoutHandle(folder));
    try {
      moveBetween(source, basename(from), to, st, name);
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
    if (st.isDirectory()) copyFolder(from, name, to, as, st);
    else copyFile(from, name, to, as, st);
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

function copyFile(from: HeldFolder, name: string, to: HeldFolder, as: string, st: Stats): void {
  const fd = from.open(name, TO_READ);
  try {
    const made = to.open(as, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
    try {
      const piece = Buffer.allocUnsafe(COPIED_AT_ONCE);
      for (let bytes = readSync(fd, piece); bytes > 0; bytes = readSync(fd, piece)) writeAllSync(made, piece.subarray(0, bytes));
      futimesSync(made, st.atime, st.mtime);
    } finally {
      closeSync(made);
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * Moves one entry of a command, whatever rights the command has left on it, into a folder that another command can exchange for a
 * link meanwhile. `as`: its name there.
 */
export function moveBetween(from: HeldFolder, name: string, to: HeldFolder, st: Stats, as = name): void {
  // A folder can only be moved to another one by who may write to it.
  const before = st.isDirectory() ? openForOwner(join(from.path, name), OWNER) : undefined;
  try {
    try {
      from.rename(name, as, to);
    } catch (err) {
      if (codeOf(err) !== 'EXDEV') throw err;
      // Another disk: the original goes only once the copy stands complete under its name.
      const part = unfinishedName(as);
      try {
        copyBetween(from, name, to, part);
        to.rename(part, as);
      } catch (failure) {
        to.removeNow(part);
        throw failure;
      }
      from.removeNow(name);
    }
  } finally {
    if (before !== undefined) {
      if (from.has(name)) from.chmod(name, before);
      else to.chmod(as, before);
    }
  }
}
