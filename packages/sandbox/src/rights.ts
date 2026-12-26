import { chmodSync, closeSync, constants, lchmodSync, lstatSync, openSync, readlinkSync, type Stats } from 'node:fs';
import { basename, dirname } from 'node:path';
import { runBackendSyncProbe } from './backends.ts';
import { removeTreeSync } from './fs-safety.ts';
import { openFolder } from './held-folder.ts';

/**
 * A command can take its own rights on a folder away (`chmod 000 .git`), and they are GoodVibes' rights as well. What
 * GoodVibes puts right after a command, it could then neither read nor write. So it notes the permissions of the folders
 * concerned before the command starts, and gives them back where it is refused: never on a folder that was closed before,
 * and never through a link.
 */

export const OWNER = 0o700;
const READ = 0o500;

/** Linux: a handle on the place of a file or folder, for which nobody needs the right to read it. Node has no name for it. */
const PLACE = 0o10000000;

/** How often a folder is opened again while a command keeps closing it. Every look after that begins anew. */
const ROUNDS = 100;

export const isRefused = (err: unknown): boolean => err instanceof Error && 'code' in err && (err.code === 'EACCES' || err.code === 'EPERM');

const isOwn = (st: Stats): boolean => !st.isSymbolicLink() && st.uid === process.getuid?.();
const modeOf = (st: Stats): number => st.mode & 0o7777;

/** A path can begin with an open folder. */
export const withoutHandle = (path: string): string => path.replace(/^\/proc\/self\/fd\/\d+(?=\/|$)/, (fd) => readlinkSync(fd));

/** Sets the permissions of what is at this place, but not of what a link there leads to. */
export function setMode(path: string, mode: number): void {
  // Only macOS has it, where nothing tells what a path has led to.
  if (typeof lchmodSync === 'function') {
    const above = dirname(path);
    if (above === path) return lchmodSync(path, mode);
    const folder = openFolder(above);
    try {
      return folder.chmod(basename(path), mode);
    } finally {
      folder.close();
    }
  }
  const fd = openSync(path, PLACE | (constants.O_NOFOLLOW ?? 0));
  try {
    // A link on the way would have led elsewhere.
    if (readlinkSync(`/proc/self/fd/${fd}`) === withoutHandle(path)) chmodSync(`/proc/self/fd/${fd}`, mode);
  } finally {
    closeSync(fd);
  }
}

/**
 * Gives the owner of a file or folder these rights, if it is there and any of them is missing. Returns the permissions it had
 * then. One that nobody has touched `since` stays as it is.
 */
export function openForOwner(path: string, rights: number, since = 0): number | undefined {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st || !isOwn(st) || (st.mode & rights) === rights || st.ctimeMs < since) return undefined;
  setMode(path, modeOf(st) | rights);
  return modeOf(st);
}

/** Gives the owner back what he could do with a file or folder when it had these permissions. Whether anything was missing. */
export function giveBackMode(path: string, before: number): boolean {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st || !isOwn(st) || (before & OWNER & ~st.mode) === 0) return false;
  setMode(path, before);
  return true;
}

/** Does something with a folder that is open to its owner meanwhile, whatever permissions it has. */
export function whileOpen<T>(path: string, act: () => T): T {
  const before = openForOwner(path, OWNER);
  try {
    return act();
  } finally {
    if (before !== undefined && lstatSync(path, { throwIfNoEntry: false })) setMode(path, before);
  }
}

export class FolderRights {
  private readonly modes = new Map<string, number>();
  /** Before the command could do anything. The clock of a disk is a little behind. */
  readonly since = Date.now() - 1000;

  /** `earlier` are the ones noted for other commands that still run. What those have closed counts as it was before them. */
  constructor(private readonly earlier: readonly FolderRights[] = []) {}

  /** Notes the permissions of a folder and of all folders above it. */
  note(path: string): void {
    for (let at = path; !this.modes.has(at); at = dirname(at)) {
      try {
        const st = lstatSync(at, { throwIfNoEntry: false });
        if (st?.isDirectory()) {
          const before = this.earlier.map(({ modes }) => modes.get(at)).find((mode) => mode !== undefined && (mode & OWNER & ~st.mode) !== 0);
          this.modes.set(at, before ?? modeOf(st));
        }
      } catch {
        // A folder above it is closed.
      }
      if (dirname(at) === at) return;
    }
  }

  /** What is noted, for another start of GoodVibes. */
  noted(): readonly (readonly [folder: string, mode: number])[] {
    return [...this.modes];
  }

  static from(noted: readonly (readonly [folder: string, mode: number])[]): FolderRights {
    const rights = new FolderRights();
    for (const [folder, mode] of noted) rights.modes.set(folder, mode);
    return rights;
  }

  isClosed(path: string): boolean {
    return ((this.modes.get(path) ?? OWNER) & OWNER) !== OWNER;
  }

  /** Gives the owner back what he could do with this folder. One that is new is his. Whether anything was missing. */
  giveBackOne(path: string): boolean {
    const st = lstatSync(path, { throwIfNoEntry: false });
    return st?.isDirectory() === true && giveBackMode(path, this.modes.get(path) ?? (modeOf(st) | OWNER));
  }

  /** The same for every folder on the way to it, from the top. */
  private giveBack(path: string): boolean {
    const above = dirname(path);
    const wasAbove = above !== path && this.giveBack(above);
    try {
      return this.giveBackOne(path) || wasAbove;
    } catch {
      return wasAbove;
    }
  }

  /** Does something in or with a folder, for which its rights are given back if they are missing. */
  use<T>(path: string, act: () => T): T {
    for (let round = 1; ; round += 1) {
      try {
        return act();
      } catch (err) {
        if (!isRefused(err) || round > ROUNDS) throw err;
        if (this.giveBack(path)) continue;
        // The person has closed it for writing. The command can have opened it all the same, and closed it again.
        if (((lstatSync(path, { throwIfNoEntry: false })?.mode ?? 0) & OWNER) !== READ) throw err;
        return whileOpen(path, act);
      }
    }
  }
}

/** Opens a folder for its owner with everything that is in it, however deep. */
export function openAllForOwner(path: string): void {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return;
  openForOwner(path, OWNER);
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_DIRECTORY ?? 0));
  try {
    const at = process.platform === 'linux' ? `/proc/${process.pid}/fd/${fd}` : path;
    // It follows no link in there, and needs no paths, which have a longest length.
    runBackendSyncProbe(['sh', '-c', 'cd "$1" && exec chmod -R u+rwx .', 'sh', at], { stdout: 'ignore', stderr: 'ignore' });
  } finally {
    closeSync(fd);
  }
}

/** Deletes what a command has made, also a folder in which it has closed some to itself. */
export function removeAllSync(path: string): void {
  try {
    removeTreeSync(path);
  } catch (err) {
    if (!isRefused(err)) throw err;
    openAllForOwner(path);
    removeTreeSync(path);
  }
}

/** The same where it doesn't matter if something is left. Whether nothing is. */
export function removeIfPossible(path: string): boolean {
  try {
    removeAllSync(path);
    return true;
  } catch {
    return false;
  }
}
