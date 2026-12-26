import {
  chmodSync, closeSync, constants, existsSync, fchmodSync, fsyncSync, mkdirSync, openSync, readdirSync, readlinkSync, renameSync, unlinkSync, writeSync,
} from 'node:fs';
import { copyFile, open } from 'node:fs/promises';
import { constants as system } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import { dlopen, FFIType, read } from 'bun:ffi';
import { LIBRARIES } from './connection-checks.ts';
import { DELETION_ROUNDS, removeTree } from './fs-safety.ts';
import { Pace } from './pace.ts';

/**
 * Work in folders that commands and other programs may write to as well. A path that was looked at a moment ago can lead
 * somewhere else by now: a command may move a folder away, put a link to `~/.config/autostart` in its place, and swap the
 * two all the time. So the folder is opened first, then it is seen where it really is, and what there is to do is done in
 * the opened folder, which stays the same one whatever is renamed or linked meanwhile. No name is followed as a link.
 */
export interface HeldFolder {
  /** Opens a file in it. A new one is for its owner only until `fchmod` says something else. */
  open(name: string, flags: number): number;
  /** Opens a folder in it. `make`: if it isn't there; `replace`: also instead of a file or a link. */
  folder(name: string, how?: 'make' | 'replace', mode?: number): HeldFolder;
  entries(): readonly string[];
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
  close(): void;
}

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const FOLDER = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0);
const NEW_FILE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL;
/** Without the last one, opening a pipe would wait for who writes to it. */
export const TO_READ = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);

/** Another program may well move a folder or put a new file in the place of an old one just then. */
const ATTEMPTS = 10;

const codeOf = (err: unknown): string => (err instanceof Error && 'code' in err && typeof err.code === 'string' ? err.code : '');

const withCode = (code: string, message: string): Error => Object.assign(new Error(message), { code });

const elsewhere = (path: string): Error => withCode('ELOOP', `"${path}" leads somewhere else by now: something has put a link in its way`);

abstract class Held implements HeldFolder {
  abstract open(name: string, flags: number): number;
  abstract entries(): readonly string[];
  abstract openUp(name: string): void;
  abstract copyIn(path: string, name: string): Promise<void>;
  abstract rename(from: string, to: string): void;
  abstract remove(name: string): void;
  abstract sync(): void;
  abstract close(): void;
  protected abstract enter(name: string): Held;
  protected abstract make(name: string, mode: number): void;
  protected abstract removeTree(name: string): Promise<void>;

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
      for (const entry of folder.entries()) await folder.openAll(entry, pace);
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
const PLACE = 0o10000000;

/** On Linux the path `/proc/self/fd/<number>` is the opened folder itself. Without a number, `at` is a path nothing else writes to. */
export class FolderByPath extends Held {
  constructor(private readonly at: string, private readonly fd?: number) {
    super();
  }

  open(name: string, flags: number): number {
    return openSync(join(this.at, name), flags | NOFOLLOW, 0o600);
  }

  protected enter(name: string): FolderByPath {
    const fd = openSync(join(this.at, name), FOLDER | NOFOLLOW);
    return new FolderByPath(`/proc/self/fd/${fd}`, fd);
  }

  protected make(name: string, mode: number): void {
    mkdirSync(join(this.at, name), { mode });
  }

  entries(): readonly string[] {
    return readdirSync(this.at);
  }

  openUp(name: string): void {
    const fd = openSync(join(this.at, name), PLACE | FOLDER | NOFOLLOW);
    try {
      chmodSync(`/proc/self/fd/${fd}`, 0o700);
    } finally {
      closeSync(fd);
    }
  }

  copyIn(path: string, name: string): Promise<void> {
    return copyFile(path, join(this.at, name), constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  }

  rename(from: string, to: string): void {
    renameSync(join(this.at, from), join(this.at, to));
  }

  remove(name: string): void {
    unlinkSync(join(this.at, name));
  }

  protected removeTree(name: string): Promise<void> {
    return removeTree(join(this.at, name));
  }

  sync(): void {
    const fd = this.fd ?? openSync(this.at, FOLDER);
    try {
      fsyncSync(fd);
    } finally {
      if (fd !== this.fd) closeSync(fd);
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
  /** `path` is a real path. Each folder on the way is opened in the one before. */
  static at(path: string): FolderByNumber {
    let folder = new FolderByNumber(openSync(sep, FOLDER), sep);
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

  private constructor(private readonly fd: number, private readonly path: string) {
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

  open(name: string, flags: number): number {
    const fd = this.openIn(name, flags);
    // Which permissions a new file gets is not said in the call.
    if (flags & constants.O_CREAT) fchmodSync(fd, 0o600);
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

  /** Those of a folder that has just been put in its place do no harm: they are only looked for in this one. */
  entries(): readonly string[] {
    return readdirSync(this.path);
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
      for (const entry of folder.entries()) {
        await folder.removeOne(entry, pace).catch((err: unknown) => {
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

  close(): void {
    closeSync(this.fd);
  }
}

let hasNumbers: boolean | undefined;
/** Whether the system tells where an opened file is, and lets one go on from an opened folder. */
const showsOpenFiles = (): boolean => (hasNumbers ??= process.platform === 'linux' && existsSync('/proc/self/fd'));

/** `real`: where `path` leads when it goes through a link that GoodVibes itself has put there, see `newFolderBehindLink`. */
function isAt(fd: number, path: string, real: string): boolean {
  const found = readlinkSync(`/proc/self/fd/${fd}`);
  // Behind the last one is a file that was replaced or deleted since it was opened.
  return found === real || found === path || found === `${real} (deleted)`;
}

/** Opens a folder by its real path, and only if it is there and not somewhere else. */
export function openFolder(path: string, real = path): HeldFolder {
  if (!showsOpenFiles()) return FolderByNumber.at(real);
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    const fd = openSync(path, FOLDER);
    if (isAt(fd, path, real)) return new FolderByPath(`/proc/self/fd/${fd}`, fd);
    closeSync(fd);
  }
  throw elsewhere(path);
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
  } finally {
    above.close();
  }
}

/** Opens a file by its real path to read it, but no link, and only if it is there and not somewhere else. */
export function openInPlace(path: string, real = path): number {
  if (!showsOpenFiles()) {
    const folder = openFolder(dirname(path), dirname(real));
    try {
      return folder.open(basename(path), TO_READ);
    } finally {
      folder.close();
    }
  }
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    const fd = openSync(path, TO_READ | NOFOLLOW);
    if (isAt(fd, path, real)) return fd;
    closeSync(fd);
  }
  throw elsewhere(path);
}

/** Write all bytes of `buf` to file descriptor `fd`, looping to prevent POSIX short-write truncation. */
export function writeAllSync(fd: number, buf: Uint8Array): void {
  let offset = 0;
  while (offset < buf.byteLength) {
    const written = writeSync(fd, buf, offset, buf.byteLength - offset);
    if (written <= 0) {
      throw new Error(`Short write to fd ${fd}: wrote ${offset}/${buf.byteLength} bytes`);
    }
    offset += written;
  }
}

/** Writes a file so that it is there whole or not at all, also after the power has gone. */
export function writeWholeIn(folder: HeldFolder, name: string, bytes: Uint8Array, mode: number): void {
  const unfinished = `${name}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  const fd = folder.open(unfinished, NEW_FILE);
  try {
    try {
      writeAllSync(fd, bytes);
      try {
        fchmodSync(fd, mode);
      } catch {
        // Ignore on filesystems without POSIX fchmod
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    folder.rename(unfinished, name);
  } catch (err) {
    try {
      folder.remove(unfinished);
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  }
  try {
    folder.sync();
  } catch {
    // Unsupported on some platforms/filesystems
  }
}

/** Writes a file by its real path where commands may write too: in that folder, made if it is missing, or nowhere. */
export function writeInPlace(path: string, bytes: Uint8Array, mode: number, real = path): void {
  const folder = openOrMakeFolder(dirname(path), dirname(real));
  try {
    writeWholeIn(folder, basename(path), bytes, mode);
  } finally {
    folder.close();
  }
}
