import { closeSync, constants, lchmodSync, lstatSync, openSync, readlinkSync, type Stats } from 'node:fs';
import { basename, dirname } from 'node:path';
import { runBackendSyncProbe } from './backends.ts';
import { setWholeMode } from './file-metadata-copy.ts';
import { removeTreeSync } from './fs-safety.ts';
import { openFolder } from './folder-handle.ts';
import { realPath } from './paths.ts';

/**
 * A command can take its own rights on a folder away (`chmod 000 .git`), and they are GoodVibes' rights as well. What
 * GoodVibes puts right after a command, it could then neither read nor write. So it notes the permissions of the folders and
 * files concerned before the command starts, and gives them back where any of the owner's are missing: whole, so that others
 * can use them as before, and never through a link. What was closed before is only opened for as long as GoodVibes looks at it.
 */

export const OWNER = 0o700;
const READ = 0o500;
const SEARCH = 0o100;
/** What Git needs of a file. */
const READ_AND_WRITE = 0o600;

/** Linux: a handle on the place of a file or folder, for which nobody needs the right to read it. Node has no name for it. */
const PLACE = 0o10000000;

/** How often a folder is opened again while a command keeps closing it. Every look after that begins anew. */
const ROUNDS = 100;

export const isRefused = (err: unknown): boolean => err instanceof Error && 'code' in err && (err.code === 'EACCES' || err.code === 'EPERM');

export const isOwn = (st: Stats): boolean => !st.isSymbolicLink() && st.uid === process.getuid?.();
export const modeOf = (st: Stats): number => st.mode & 0o7777;

/** A path can begin with an open folder. With `/.` behind it, that folder itself is meant. */
export const withoutHandle = (path: string): string => path.replace(/^(\/proc\/self\/fd\/\d+)(?:\/\.$|(?=\/|$))/, (_, fd: string) => readlinkSync(fd));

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
    if (readlinkSync(`/proc/self/fd/${fd}`) === withoutHandle(path)) setWholeMode(`/proc/self/fd/${fd}`, mode);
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

/** Gives a file or folder these permissions back if the owner misses any that he had with them. Whether he did. */
export function giveBackMode(path: string, before: number): boolean {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st || !isOwn(st) || (before & OWNER & ~st.mode) === 0) return false;
  setMode(path, before);
  return true;
}

/** Does something with a folder that is open to its owner meanwhile, whatever permissions it has. */
export function whileOpen<T>(path: string, act: () => T, rights = OWNER): T {
  const before = openForOwner(path, rights);
  try {
    return act();
  } finally {
    if (before !== undefined && lstatSync(path, { throwIfNoEntry: false })) setMode(path, before);
  }
}

export class FolderRights {
  private readonly modes = new Map<string, number>();

  /**
   * `earlier` are the ones noted for other commands that still run. What those have closed counts as it was before them.
   * `since`: before the command could do anything. The clock of a disk is a little behind.
   */
  constructor(private readonly earlier: readonly FolderRights[] = [], readonly since = Date.now() - 1000) {}

  /** Notes the permissions of a folder and of all folders above it. */
  note(path: string): void {
    for (let at = path; !this.modes.has(at); at = dirname(at)) {
      this.noteOne(at, true);
      if (dirname(at) === at) return;
    }
  }

  /** Notes them for a folder that was looked at already. */
  noteAs(path: string, mode: number): void {
    if (!this.modes.has(path)) this.modes.set(path, mode);
  }

  /** Notes those of a file. */
  noteFile(path: string): void {
    this.noteOne(path, false);
  }

  private noteOne(path: string, isFolder: boolean): void {
    try {
      const st = lstatSync(path, { throwIfNoEntry: false });
      if (!st || (isFolder ? !st.isDirectory() : !st.isFile())) return;
      const before = this.earlier.map(({ modes }) => modes.get(path)).find((mode) => mode !== undefined && (mode & OWNER & ~st.mode) !== 0);
      this.modes.set(path, before ?? modeOf(st));
    } catch {
      // A folder above it is closed.
    }
  }

  /** What is noted, for another start of GoodVibes. */
  noted(): readonly (readonly [path: string, mode: number])[] {
    return [...this.modes];
  }

  static from(noted: readonly (readonly [path: string, mode: number])[], since: number): FolderRights {
    const rights = new FolderRights([], since);
    for (const [path, mode] of noted) rights.modes.set(path, mode);
    return rights;
  }

  /** The permissions that were noted, if it was there. */
  before(path: string): number | undefined {
    return this.modes.get(path);
  }

  /** Whether nobody could look into this folder before the command, and nobody has changed that since. */
  isStillClosed(path: string): boolean {
    const before = this.modes.get(path);
    return before !== undefined && (before & READ) !== READ && (lstatSync(path, { throwIfNoEntry: false })?.ctimeMs ?? 0) < this.since;
  }

  /** Gives a folder its permissions back if the owner misses any that he had. One that is new gets those of the folder it is in. Whether he did. */
  giveBackOne(path: string): boolean {
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (!st?.isDirectory() || !isOwn(st)) return false;
    const before = this.modes.get(path);
    if (((before ?? OWNER) & OWNER & ~st.mode) === 0) return false;
    // 1000: only who has made something in it can delete that.
    setMode(path, before ?? ((modeOf(lstatSync(dirname(path))) & ~0o1000) | OWNER));
    return true;
  }

  /** The same for a file that Git reads and writes. A new one gets what everybody may do with the folder it is in, but not to start it. */
  giveBackFile(path: string): boolean {
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (!st?.isFile() || !isOwn(st)) return false;
    const before = this.modes.get(path);
    if (((before ?? READ_AND_WRITE) & READ_AND_WRITE & ~st.mode) === 0 || (before === undefined && st.ctimeMs < this.since)) return false;
    setMode(path, before ?? ((lstatSync(dirname(path)).mode & 0o666) | READ_AND_WRITE));
    return true;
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

  /**
   * Does something in or with a folder, for which its rights are given back if they are missing. `isBefore`: the command hasn't
   * started, so what is closed for another reason stays closed.
   */
  use<T>(path: string, act: () => T, isBefore = false): T {
    for (let round = 1; ; round += 1) {
      try {
        return act();
      } catch (err) {
        if (!isRefused(err) || round > ROUNDS) throw err;
        if (this.giveBack(path)) continue;
        if (isBefore) throw err;
        return this.whileWayOpen(path, act, err);
      }
    }
  }

  /**
   * The person has closed the folder, or one above it. The command can have opened it all the same, and closed it again. So
   * it is open meanwhile, unless nobody could look into it before and nobody has touched it since.
   */
  private whileWayOpen<T>(path: string, act: () => T, refused: unknown, rights = OWNER): T {
    const here = (): T => {
      const st = lstatSync(path, { throwIfNoEntry: false });
      if (!st?.isDirectory() || !isOwn(st) || (st.mode & rights) === rights) return act();
      if ((st.mode & READ) !== READ && st.ctimeMs < this.since) throw refused;
      return whileOpen(path, act, rights);
    };
    const above = dirname(path);
    return above === path ? here() : this.whileWayOpen(above, here, refused, SEARCH);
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

/** The same for what is GoodVibes' own, also when a command has locked it, and where it doesn't matter if something is left. Whether nothing is. */
export function removeIfPossible(path: string): boolean {
  try {
    removeAllSync(path);
    return true;
  } catch {
    return process.platform === 'darwin' && removeLocked(path);
  }
}

function removeLocked(path: string): boolean {
  try {
    const folder = openFolder(realPath(dirname(path)));
    try {
      folder.removeNow(basename(path), 'evenLocked');
      return true;
    } finally {
      folder.close();
    }
  } catch {
    return false;
  }
}
