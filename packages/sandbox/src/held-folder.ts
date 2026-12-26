import {
  chmodSync, closeSync, constants, existsSync, fchmodSync, fstatSync, fsync, fsyncSync, lstatSync, mkdirSync, openSync, readlinkSync, renameSync, unlinkSync, write, writeSync,
  type Dirent,
} from 'node:fs';
import { copyFile, open, readdir } from 'node:fs/promises';
import { constants as system } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { promisify } from 'node:util';
import { dlopen, FFIType, read } from 'bun:ffi';
import { carryOver } from './carry-over.ts';
import { LIBRARIES } from './connection-checks.ts';
import { DELETION_ROUNDS, removeTree } from './fs-safety.ts';
import { Pace } from './pace.ts';
import { resolveRealOrParent } from './paths.ts';
import { folderListeners, unfinishedName } from './unfinished-files.ts';

/**
 * Work in folders that commands and other programs may write to as well. A path that was looked at a moment ago can lead
 * somewhere else by now: a command may move a folder away, put a link to `~/.config/autostart` in its place, and swap the
 * two all the time. So the folder is opened first, then it is seen where it really is, and what there is to do is done in
 * the opened folder, which stays the same one whatever is renamed or linked meanwhile. No name is followed as a link.
 */
export interface HeldFolder {
  /** Where it was when it was opened. */
  readonly path: string;
  /**
   * Opens a file in it. A new one is for its owner only until `fchmod` says something else. With `FOR_OTHERS` it is what any
   * other program would make there, going by the umask and by the access list that the folder gives on.
   */
  open(name: string, flags: number, mode?: number): number;
  /** Opens a folder in it. `make`: if it isn't there; `replace`: also instead of a file or a link. */
  folder(name: string, how?: 'make' | 'replace', mode?: number): HeldFolder;
  /** Whether something with this name is in it, a link that leads nowhere as well. */
  has(name: string): boolean;
  entries(): Promise<readonly Dirent[]>;
  /** Lets the owner do everything with a folder in it, and nobody else anything. */
  openUp(name: string): void;
  /** A copy of a file that nothing else writes to, under a name that is free. Where the drive can, it takes no time and no room. */
  copyIn(path: string, name: string): Promise<void>;
  rename(from: string, to: string): void;
  /** Deletes a file or a link. */
  remove(name: string): void;
  /** Deletes a file, or a folder with all that is in it. */
  removeAll(name: string): Promise<void>;
  /** So that what was renamed is still so after the power has gone. */
  sync(): void;
  /** The same without anything else waiting for it. */
  synced(): Promise<void>;
  close(): void;
}

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const FOLDER = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0);
const NEW_FILE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL;
/** What programs ask for when they make a file. The umask takes away what the person doesn't want. */
const FOR_OTHERS = 0o666;
/** Without the last one, opening a pipe would wait for who writes to it. */
export const TO_READ = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);

const [writeSome, syncFile] = [promisify(write), promisify(fsync)];

/** Another program may well put something else in the place of a folder just then. */
const ATTEMPTS = 10;

const codeOf = (err: unknown): string => (err instanceof Error && 'code' in err && typeof err.code === 'string' ? err.code : '');

const withCode = (code: string, message: string): Error => Object.assign(new Error(message), { code });

abstract class Held implements HeldFolder {
  abstract readonly path: string;
  abstract open(name: string, flags: number, mode?: number): number;
  abstract has(name: string): boolean;
  abstract entries(): Promise<readonly Dirent[]>;
  abstract openUp(name: string): void;
  abstract copyIn(path: string, name: string): Promise<void>;
  abstract rename(from: string, to: string): void;
  abstract remove(name: string): void;
  abstract sync(): void;
  abstract synced(): Promise<void>;
  abstract close(): void;
  protected abstract enter(name: string): Held;
  protected abstract make(name: string, mode: number): void;
  protected abstract removeTree(name: string): Promise<void>;

  /** From this folder down to `path`, each folder opened in the one before, so that no link is on the way. */
  protected down(path: string): HeldFolder {
    let folder: Held = this;
    for (const name of path.split(sep).filter(Boolean)) {
      const above = folder;
      try {
        folder = above.enter(name);
      } finally {
        above.close();
      }
    }
    return folder;
  }

  async removeAll(name: string): Promise<void> {
    try {
      await this.removeTree(name);
    } catch (err) {
      if (!(await this.openAll(name, new Pace()))) throw err;
      await this.removeTree(name);
    }
  }

  /** Go, for one, takes the right to change the folders of its packages away. Whether it is a folder. */
  private async openAll(name: string, pace: Pace): Promise<boolean> {
    if (pace.isDue()) await pace.rest();
    let folder: Held;
    try {
      this.openUp(name);
      folder = this.enter(name);
    } catch {
      return false;
    }
    try {
      for (const entry of await folder.entries()) if (entry.isDirectory()) await folder.openAll(entry.name, pace);
      return true;
    } finally {
      folder.close();
    }
  }

  folder(name: string, how?: 'make' | 'replace', mode = 0o777): HeldFolder {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return this.enter(name);
      } catch (err) {
        const isMissing = codeOf(err) === 'ENOENT';
        const isOther = ['ELOOP', 'ENOTDIR'].includes(codeOf(err));
        if (attempt > ATTEMPTS || !(isMissing ? how : isOther && how === 'replace')) throw err;
      }
      try {
        this.make(name, mode);
      } catch (err) {
        if (codeOf(err) !== 'EEXIST') throw err;
        if (how === 'replace') this.removeOther(name);
      }
    }
  }

  private removeOther(name: string): void {
    try {
      this.remove(name);
    } catch (err) {
      // It is a folder by now, or gone.
      if (!['EISDIR', 'EPERM', 'ENOENT'].includes(codeOf(err))) throw err;
    }
  }
}

/** Linux: a handle on a folder's place only, for which nobody needs the right to read it. Node has no name for it. */
const PLACE = 0o10000000 | FOLDER;

/** On Linux the path `/proc/self/fd/<number>` is the opened folder itself. Without a number, `path` is one nothing else writes to. */
export class FolderByPath extends Held {
  private readonly at: string;

  constructor(readonly path: string, private readonly fd?: number) {
    super();
    this.at = fd === undefined ? path : `/proc/self/fd/${fd}`;
  }

  /** `path` is a real path. This also finds what is written in another way there, on a drive where `A` and `a` are the same. */
  static to(path: string): HeldFolder {
    return new FolderByPath(sep, openSync(sep, PLACE)).down(path);
  }

  /** In a message, the folder has its own name. */
  private named(err: unknown): unknown {
    if (err instanceof Error && this.fd !== undefined) err.message = err.message.replaceAll(this.at, this.path);
    return err;
  }

  private do<T>(work: () => T): T {
    try {
      return work();
    } catch (err) {
      throw this.named(err);
    }
  }

  open(name: string, flags: number, mode = 0o600): number {
    return this.do(() => openSync(join(this.at, name), flags | NOFOLLOW, mode));
  }

  protected enter(name: string): FolderByPath {
    return this.do(() => new FolderByPath(join(this.path, name), openSync(join(this.at, name), PLACE | NOFOLLOW)));
  }

  protected make(name: string, mode: number): void {
    this.do(() => mkdirSync(join(this.at, name), { mode }));
  }

  has(name: string): boolean {
    return this.do(() => lstatSync(join(this.at, name), { throwIfNoEntry: false }) !== undefined);
  }

  async entries(): Promise<readonly Dirent[]> {
    return readdir(this.at, { withFileTypes: true }).catch((err: unknown) => {
      throw this.named(err);
    });
  }

  openUp(name: string): void {
    this.do(() => {
      const fd = openSync(join(this.at, name), PLACE | NOFOLLOW);
      try {
        chmodSync(`/proc/self/fd/${fd}`, 0o700);
      } finally {
        closeSync(fd);
      }
    });
  }

  async copyIn(path: string, name: string): Promise<void> {
    await copyFile(path, join(this.at, name), constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE).catch((err: unknown) => {
      throw this.named(err);
    });
  }

  rename(from: string, to: string): void {
    this.do(() => renameSync(join(this.at, from), join(this.at, to)));
  }

  remove(name: string): void {
    this.do(() => unlinkSync(join(this.at, name)));
  }

  protected async removeTree(name: string): Promise<void> {
    await removeTree(join(this.at, name)).catch((err: unknown) => {
      throw this.named(err);
    });
  }

  sync(): void {
    const fd = openSync(this.at, FOLDER);
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  async synced(): Promise<void> {
    const fd = openSync(this.at, FOLDER);
    try {
      await syncFile(fd);
    } finally {
      closeSync(fd);
    }
  }

  close(): void {
    if (this.fd !== undefined) closeSync(this.fd);
  }
}

const isMac = process.platform === 'darwin';

function loadCalls() {
  const { i32, u32, ptr } = FFIType;
  for (const library of LIBRARIES) {
    try {
      const { symbols } = dlopen(library, {
        openat: { args: [i32, ptr, i32], returns: i32 },
        mkdirat: { args: [i32, ptr, u32], returns: i32 },
        renameat: { args: [i32, ptr, i32, ptr], returns: i32 },
        unlinkat: { args: [i32, ptr, i32], returns: i32 },
        fchmodat: { args: [i32, ptr, u32, i32], returns: i32 },
        faccessat: { args: [i32, ptr, i32, i32], returns: i32 },
      });
      const errno = isMac
        ? dlopen(library, { __error: { args: [], returns: ptr } }).symbols.__error
        : dlopen(library, { __errno_location: { args: [], returns: ptr } }).symbols.__errno_location;
      const clone = isMac ? dlopen(library, { fclonefileat: { args: [i32, i32, ptr, u32], returns: i32 } }).symbols.fclonefileat : () => -1;
      return { ...symbols, clone, errno: () => { const at = errno(); return at === null ? 0 : read.i32(at, 0); } };
    } catch {
      // Not the library of this system.
    }
  }
  throw new Error('the library of the system was not found');
}

let calls: ReturnType<typeof loadCalls> | undefined;

/** The numbers of the system for the calls above, on macOS and on Linux. */
const CLOSE_ON_START = isMac ? 0x1000000 : 0o2000000;
const NOT_THROUGH_LINK = isMac ? 0x20 : 0x100;
const REMOVE_FOLDER = isMac ? 0x80 : 0x200;
/** To go through a folder that can't be listed. */
const ONLY_THROUGH = isMac ? 0x40000000 : PLACE;

const COPIED_AT_ONCE = 1024 * 1024;

/** Without `/proc`, as on macOS: the calls of the system that take an opened folder and a name in it. */
export class FolderByNumber extends Held {
  /** `path` is a real path. */
  static to(path: string): HeldFolder {
    return new FolderByNumber(openSync(sep, FOLDER), sep).down(path);
  }

  private constructor(private readonly fd: number, readonly path: string) {
    super();
  }

  private do(what: string, name: string, call: (all: NonNullable<typeof calls>, fd: number, name: Buffer) => number): number {
    const all = (calls ??= loadCalls());
    const result = call(all, this.fd, Buffer.from(`${name}\0`));
    if (result !== -1) return result;
    const errno = all.errno();
    const code = Object.entries(system.errno).find(([, number]) => number === errno)?.[0] ?? 'EIO';
    throw withCode(code, `${code}: ${what} "${join(this.path, name)}"`);
  }

  private openIn(name: string, flags: number): number {
    return this.do('open', name, ({ openat }, fd, text) => openat(fd, text, flags | NOFOLLOW | CLOSE_ON_START));
  }

  open(name: string, flags: number, mode = 0o600): number {
    const fd = this.openIn(name, flags);
    // Which permissions a new file gets is not said in the call. The access list of the folder is on it already.
    if (flags & constants.O_CREAT) fchmodSync(fd, mode === 0o600 ? mode : mode & ~process.umask());
    return fd;
  }

  protected enter(name: string): FolderByNumber {
    const path = join(this.path, name);
    try {
      return new FolderByNumber(this.openIn(name, FOLDER), path);
    } catch (err) {
      if (codeOf(err) !== 'EACCES') throw err;
      return new FolderByNumber(this.openIn(name, FOLDER | ONLY_THROUGH), path);
    }
  }

  protected make(name: string, mode: number): void {
    this.do('make', name, ({ mkdirat }, fd, text) => mkdirat(fd, text, mode));
  }

  has(name: string): boolean {
    return (calls ??= loadCalls()).faccessat(this.fd, Buffer.from(`${name}\0`), 0, NOT_THROUGH_LINK) === 0;
  }

  /** The names come by the path, which may be that of another folder just then: only those that are in this one count. */
  async entries(): Promise<readonly Dirent[]> {
    return (await readdir(this.path, { withFileTypes: true })).filter((entry) => this.has(entry.name));
  }

  openUp(name: string): void {
    this.do('open up', name, ({ fchmodat }, fd, text) => fchmodat(fd, text, 0o700, NOT_THROUGH_LINK));
  }

  async copyIn(path: string, name: string): Promise<void> {
    const from = await open(path);
    try {
      if ((calls ??= loadCalls()).clone(from.fd, this.fd, Buffer.from(`${name}\0`), 0) === 0) return;
      // Not every drive can do that.
      const to = this.open(name, NEW_FILE);
      try {
        const piece = Buffer.allocUnsafe(COPIED_AT_ONCE);
        for (;;) {
          const { bytesRead } = await from.read(piece, 0, piece.length, null);
          if (bytesRead === 0) return;
          writeAllSync(to, piece.subarray(0, bytesRead));
        }
      } finally {
        closeSync(to);
      }
    } finally {
      await from.close();
    }
  }

  rename(from: string, to: string): void {
    this.do('rename', from, ({ renameat }, fd, text) => renameat(fd, text, fd, Buffer.from(`${to}\0`)));
  }

  remove(name: string): void {
    this.do('delete', name, ({ unlinkat }, fd, text) => unlinkat(fd, text, 0));
  }

  protected async removeTree(name: string): Promise<void> {
    const pace = new Pace();
    for (let round = 1; ; round += 1) {
      try {
        return await this.removeOne(name, pace);
      } catch (err) {
        if (codeOf(err) === 'ENOENT') return;
        // Another program is still making files in it.
        if (codeOf(err) !== 'ENOTEMPTY' || round >= DELETION_ROUNDS) throw err;
      }
    }
  }

  private async removeOne(name: string, pace: Pace): Promise<void> {
    if (pace.isDue()) await pace.rest();
    let folder: FolderByNumber;
    try {
      folder = this.enter(name);
    } catch (err) {
      if (!['ELOOP', 'ENOTDIR'].includes(codeOf(err))) throw err;
      return this.remove(name);
    }
    try {
      for (const entry of await folder.entries()) {
        await folder.removeOne(entry.name, pace).catch((err: unknown) => {
          if (codeOf(err) !== 'ENOENT') throw err;
        });
      }
    } finally {
      folder.close();
    }
    this.do('delete', name, ({ unlinkat }, fd, text) => unlinkat(fd, text, REMOVE_FOLDER));
  }

  sync(): void {
    fsyncSync(this.fd);
  }

  synced(): Promise<void> {
    return syncFile(this.fd);
  }

  close(): void {
    closeSync(this.fd);
  }
}

let hasNumbers: boolean | undefined;
/** Whether the system tells where an opened file is, and lets one go on from an opened folder. */
const showsOpenFiles = (): boolean => (hasNumbers ??= process.platform === 'linux' && existsSync('/proc/self/fd'));

/** Opens `path` in one go. `undefined`: it has led somewhere else, or nothing certain can be said that way. */
function openIfThere(path: string, real: string, flags: number): number | undefined {
  let fd: number;
  try {
    fd = openSync(path, flags);
  } catch (err) {
    if (codeOf(err) === 'ENOENT') throw err;
    return undefined;
  }
  const found = readlinkSync(`/proc/self/fd/${fd}`);
  if (found === real || found === path) return fd;
  closeSync(fd);
  return undefined;
}

/** What an error is about when there is a link where none was before. */
function reasonOf(err: unknown, path: string): unknown {
  if (!['ELOOP', 'ENOTDIR'].includes(codeOf(err)) || resolveRealOrParent(path) === path) return err;
  return withCode('ELOOP', `"${path}" leads somewhere else by now: there is a link in its way that was not there before`);
}

/**
 * Opens a folder by its real path, and only if it is there and not somewhere else. `real`: where `path` leads when it goes
 * through a link that GoodVibes itself has put there, see `newFolderBehindLink`.
 */
export function openFolder(path: string, real = path): HeldFolder {
  try {
    if (!showsOpenFiles()) return FolderByNumber.to(real);
    const fd = openIfThere(path, real, PLACE);
    return fd === undefined ? FolderByPath.to(real) : new FolderByPath(path, fd);
  } catch (err) {
    throw reasonOf(err, real);
  }
}

/** The same, with every folder made that is missing on the way. */
export function openOrMakeFolder(path: string, real = path): HeldFolder {
  try {
    return openFolder(path, real);
  } catch (err) {
    if (codeOf(err) !== 'ENOENT' || dirname(path) === path) throw err;
  }
  const above = openOrMakeFolder(dirname(path), dirname(real));
  try {
    return above.folder(basename(path), 'make');
  } catch (err) {
    throw reasonOf(err, real);
  } finally {
    above.close();
  }
}

/** Opens a file by its real path to read it, but no link, and only if it is there and not somewhere else. */
export function openInPlace(path: string, real = path): number {
  const fd = showsOpenFiles() ? openIfThere(path, real, TO_READ | NOFOLLOW) : undefined;
  if (fd !== undefined) return fd;
  const folder = openFolder(dirname(path), dirname(real));
  try {
    return folder.open(basename(real), TO_READ);
  } finally {
    folder.close();
  }
}

/** Those of these real paths at which something is there, and not only in a folder that a link in the way leads to just now. */
export function thoseInPlace(paths: readonly string[]): ReadonlySet<string> {
  const byFolder = new Map<string, Set<string>>();
  for (const path of paths) {
    const inIt = byFolder.get(dirname(path));
    if (inIt) inIt.add(path);
    else byFolder.set(dirname(path), new Set([path]));
  }
  const found = new Set<string>();
  for (const [dir, inIt] of byFolder) {
    try {
      const folder = openFolder(dir);
      try {
        for (const path of inIt) if (folder.has(basename(path))) found.add(path);
      } finally {
        folder.close();
      }
    } catch {
      // The folder is gone, or somewhere else.
    }
  }
  return found;
}

/** Writes all of `buf` to an open file, from `at` on when it is given: one `writeSync` may take only a part, for example on a full disk. */
export function writeAllSync(fd: number, buf: Uint8Array, at?: number): void {
  let offset = 0;
  while (offset < buf.byteLength) {
    const written = writeSync(fd, buf, offset, buf.byteLength - offset, at === undefined ? null : at + offset);
    if (written <= 0) {
      throw new Error(`Short write to fd ${fd}: wrote ${offset}/${buf.byteLength} bytes`);
    }
    offset += written;
  }
}

function setMode(fd: number, mode: number): void {
  try {
    fchmodSync(fd, mode);
  } catch {
    // Ignore on filesystems without POSIX fchmod
  }
}

function removeUnfinished(folder: HeldFolder, unfinished: string): void {
  try {
    folder.remove(unfinished);
  } catch {
    // Ignore cleanup errors
  }
}

/**
 * Writes a file so that it is there whole or not at all, also after the power has gone. With `mode` it is one of GoodVibes'
 * own. Without, it is the person's: see `putWholeIn`.
 */
export function writeWholeIn(folder: HeldFolder, name: string, bytes: Uint8Array, mode?: number): void {
  for (const hear of folderListeners) hear(folder.path);
  const unfinished = unfinishedName(name);
  const isNew = mode === undefined && !folder.has(name);
  const fd = folder.open(unfinished, NEW_FILE, isNew ? FOR_OTHERS : 0o600);
  try {
    try {
      writeAllSync(fd, bytes);
      if (mode === undefined) takeOver(folder, name, fd, isNew);
      else setMode(fd, mode);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    folder.rename(unfinished, name);
  } catch (err) {
    removeUnfinished(folder, unfinished);
    throw err;
  }
  try {
    folder.sync();
  } catch {
    // Unsupported on some platforms/filesystems
  }
}

const WRITTEN_AT_ONCE = 16 * 1024 * 1024;

/** Gives a file what a new one in this folder has. */
function makeAsNew(folder: HeldFolder, name: string, fd: number): void {
  const unfinished = unfinishedName(name);
  const example = folder.open(unfinished, NEW_FILE, FOR_OTHERS);
  try {
    carryOver(example, fd);
  } finally {
    closeSync(example);
    removeUnfinished(folder, unfinished);
  }
}

/** Who may do what with a file that takes the place of this one, and all else that belongs to it. `isNew`: it was made as one. */
function takeOver(folder: HeldFolder, name: string, fd: number, isNew: boolean): void {
  let old: number;
  try {
    old = folder.open(name, TO_READ);
  } catch (err) {
    // What can't be looked at may well be closed to others.
    if (!['ENOENT', 'ELOOP'].includes(codeOf(err))) setMode(fd, 0o600);
    else if (!isNew) makeAsNew(folder, name, fd);
    return;
  }
  try {
    if (fstatSync(old).isFile()) carryOver(old, fd);
    else if (!isNew) makeAsNew(folder, name, fd);
  } finally {
    closeSync(old);
  }
}

/**
 * Writes a file of the person's in the same way, while everything else goes on, however long the drive takes. One that is
 * there already gives its group, its access list and its attributes on, and a new one gets what any program's new files get
 * there. `check` runs at the very last moment, and when it throws, nothing changes.
 */
export async function putWholeIn(folder: HeldFolder, name: string, bytes: Uint8Array, check: () => void): Promise<void> {
  for (const hear of folderListeners) hear(folder.path);
  const unfinished = unfinishedName(name);
  const isNew = !folder.has(name);
  const fd = folder.open(unfinished, NEW_FILE, isNew ? FOR_OTHERS : 0o600);
  try {
    try {
      for (let at = 0; at < bytes.byteLength;) {
        const { bytesWritten } = await writeSome(fd, bytes, at, Math.min(WRITTEN_AT_ONCE, bytes.byteLength - at), null);
        if (bytesWritten <= 0) throw new Error(`Only ${at} of ${bytes.byteLength} bytes could be written.`);
        at += bytesWritten;
      }
      takeOver(folder, name, fd, isNew);
      await syncFile(fd);
    } finally {
      closeSync(fd);
    }
    check();
    folder.rename(unfinished, name);
  } catch (err) {
    removeUnfinished(folder, unfinished);
    throw err;
  }
  await folder.synced().catch(() => {
    // Unsupported on some platforms/filesystems
  });
}

