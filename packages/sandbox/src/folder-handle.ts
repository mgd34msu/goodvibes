import {
  closeSync, constants, existsSync, fchmodSync, fstatSync, fsync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, read as readFile, readdirSync,
  readlinkSync, renameSync, rmdirSync, symlinkSync, unlinkSync, write, writeSync, type BigIntStats, type Dirent, type Stats,
} from 'node:fs';
import { copyFile, open, readdir } from 'node:fs/promises';
import { constants as system } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { promisify } from 'node:util';
import { dlopen, FFIType, read } from 'bun:ffi';
import { carryOver, giveLinkTimes, onlyRights, setWholeMode } from './file-metadata-copy.ts';
import { LIBRARIES } from './connection-checks.ts';
import { NO_FOLDER, renameIfFree } from './atomic-path-swap.ts';
import { DELETION_ROUNDS, removeTree } from './fs-safety.ts';
import { doAtOnce, doInSteps } from './cooperative-scheduling.ts';
import { leadsElsewhere, resolveRealOrParent } from './paths.ts';
import { folderListeners, unfinishedName } from './partial-files.ts';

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
  open(name: EntryName, flags: number, mode?: number): number;
  /** Opens a folder in it. `make`: if it isn't there; `replace`: also instead of a file or a link. */
  folder(name: EntryName, how?: 'make' | 'replace', mode?: number): HeldFolder;
  /** Whether something with this name is in it, a link that leads nowhere as well. */
  has(name: EntryName): boolean;
  /**
   * Whether a program that makes this file anew leaves nothing of the old one behind: it isn't there yet, or its owner, its group and
   * its rights are those of a new one here, which has this `mode`, and there is nothing else to it. False where that can't be told.
   */
  isAsNew(name: EntryName, mode: number): boolean;
  entries(): Promise<readonly Dirent[]>;
  /** The names in it at once, for a folder that holds few. */
  names(): readonly string[];
  /** Lets the owner do everything with a folder in it, and nobody else anything. */
  openUp(name: EntryName): void;
  /** Changes the rights of a file or a folder. A link has none, which is an error. */
  chmod(name: EntryName, mode: number): void;
  /** Where a link leads. */
  target(name: EntryName): Buffer;
  /** Makes a link under a name that is free. `original`: what the system says of the link it is a copy of, for when that was changed. */
  makeLink(name: EntryName, target: Buffer, original?: BigIntStats): void;
  /** Gives a file a second name, which is free, in a folder on the same drive. */
  alsoAs(name: EntryName, other: HeldFolder, to: EntryName): void;
  /**
   * A copy of a file under a name that is free: of an open one, or of one at a path where nothing else writes. Where the drive can,
   * it takes no time and no room.
   */
  copyIn(from: string | number, name: string): Promise<void>;
  /** `other`: the folder it moves to, on the same drive. */
  rename(from: EntryName, to: EntryName, other?: HeldFolder): void;
  /** The same, but only to a name that nothing has. False when that isn't possible: see `atomic-path-swap.ts`. */
  renameIfFree(from: EntryName, to: EntryName, other?: HeldFolder): boolean;
  /** Deletes a file or a link. */
  remove(name: EntryName): void;
  /** Deletes a folder that has nothing in it. */
  removeEmpty(name: EntryName): void;
  /**
   * macOS: lets a file or a folder be changed and deleted again, if somebody has locked it with `chflags`. No link is followed.
   * Without effect where that isn't possible.
   */
  unlock(name: EntryName): void;
  /** Deletes a file, or a folder with all that is in it. `evenLocked`: also what was locked, which may be only what commands have made. */
  removeAll(name: EntryName, how?: 'evenLocked'): Promise<void>;
  /** The same at once, for what is small. If it is there. */
  removeNow(name: EntryName, how?: 'evenLocked'): void;
  /** So that what was renamed is still so after the power has gone. */
  sync(): void;
  /** The same without anything else waiting for it. */
  synced(): Promise<void>;
  close(): void;
}

/** As bytes where it isn't UTF-8. */
export type EntryName = string | Buffer;

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const FOLDER = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0);
const NEW_FILE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL;
/** What programs ask for when they make a file. The umask takes away what the person doesn't want. */
const FOR_OTHERS = 0o666;
/** Without the last one, opening a pipe would wait for who writes to it. */
export const TO_READ = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);

const [readSome, writeSome, syncFile] = [promisify(readFile), promisify(write), promisify(fsync)];

/** Another program may well put something else in the place of a folder just then. */
const ATTEMPTS = 10;

const codeOf = (err: unknown): string => (err instanceof Error && 'code' in err && typeof err.code === 'string' ? err.code : '');

const withCode = (code: string, message: string): Error => Object.assign(new Error(message), { code });

/** An entry of a folder. */
const placeIn = (folder: string, name: EntryName): EntryName =>
  (typeof name === 'string' ? join(folder, name) : Buffer.concat([Buffer.from(folder.endsWith(sep) ? folder : `${folder}${sep}`), name]));

const namesIn = (path: EntryName): readonly EntryName[] => {
  if (typeof path === 'string') return path.split(sep).filter(Boolean);
  const names: Buffer[] = [];
  for (let at = 0; at < path.length;) {
    const cut = path.indexOf(sep, at);
    const end = cut < 0 ? path.length : cut;
    if (end > at) names.push(path.subarray(at, end));
    at = end + 1;
  }
  return names;
};

/** No path is longer on any system. */
const LONGEST_PATH = 4096;

/** Where an entry of a folder is. A path that is longer than any system takes is only for messages, and ends there. */
const pathIn = (folder: string, name: EntryName): string => {
  if (folder.length > LONGEST_PATH) return folder;
  const path = join(folder, name.toString());
  return path.length > LONGEST_PATH ? `${path}${sep}…` : path;
};

/** Something in a folder that is gone through. */
interface Entry {
  readonly name: EntryName;
  /** Where the system doesn't tell, it is taken for one. */
  readonly isFolder: boolean;
  /** What the system said when it was taken for the other kind. */
  readonly refused?: unknown;
}

/** A folder on the way down, and what is still to be done in it. */
interface Level {
  readonly name: EntryName;
  /** Not there while the work is far below. */
  folder: Held | undefined;
  left: Entry[];
}

/**
 * On the way down, so many folders stay open behind the last one, and of those further up only each that many. The rest is opened
 * again on the way back, by name from the next one above that is open: on Linux, `..` takes longer the deeper a folder lies.
 */
const STAY_OPEN = 128;

/** There is a file or a link where a folder was to be opened. */
const isOther = (err: unknown): boolean => ['ELOOP', 'ENOTDIR'].includes(codeOf(err));
/** What was to be deleted as a file is a folder. */
const isFolderAfterAll = (err: unknown): boolean => codeOf(err) === (isMac ? 'EPERM' : 'EISDIR');

abstract class Held implements HeldFolder {
  abstract readonly path: string;
  abstract open(name: EntryName, flags: number, mode?: number): number;
  abstract has(name: EntryName): boolean;
  abstract isAsNew(name: EntryName, mode: number): boolean;
  abstract entries(): Promise<readonly Dirent[]>;
  abstract names(): readonly string[];
  abstract openUp(name: EntryName): void;
  abstract chmod(name: EntryName, mode: number): void;
  abstract target(name: EntryName): Buffer;
  abstract makeLink(name: EntryName, target: Buffer, original?: BigIntStats): void;
  abstract alsoAs(name: EntryName, other: HeldFolder, to: EntryName): void;
  abstract copyIn(from: string | number, name: string): Promise<void>;
  abstract rename(from: EntryName, to: EntryName, other?: HeldFolder): void;
  abstract renameIfFree(from: EntryName, to: EntryName, other?: HeldFolder): boolean;
  abstract remove(name: EntryName): void;
  abstract removeEmpty(name: EntryName): void;
  abstract sync(): void;
  abstract synced(): Promise<void>;
  abstract close(): void;
  abstract unlock(name: EntryName): void;
  protected abstract enter(name: EntryName): Held;
  protected abstract all(): Entry[];
  protected abstract make(name: EntryName, mode: number): void;

  /** From this folder down, each folder opened in the one before, so that no link is on the way. */
  down(names: readonly EntryName[]): Held {
    let folder: Held = this;
    for (const name of names) {
      const above = folder;
      try {
        folder = above.enter(name);
      } finally {
        above.close();
      }
    }
    return folder;
  }

  /**
   * Goes through a folder with all that is in it, in small steps. `opens`: lets the owner do everything with each folder on the way
   * in. Go, for one, takes the right to change the folders of its packages away. `deletes`: files on the way in, folders on the way
   * out, also while another program is at work there. `unlocks`: what is locked as well. Each thing is reached from the opened folder
   * it is in, so it takes no longer and needs no longer path the deeper it lies.
   */
  *through(
    name: EntryName,
    { opens = false, deletes = false, unlocks = false }: { readonly opens?: boolean; readonly deletes?: boolean; readonly unlocks?: boolean },
  ): Generator<void, void> {
    const all: Entry = { name, isFolder: true };
    const top: Level = { name: '', folder: this, left: [all] };
    const way = [top];
    /** The last one on the way, and the same opened. */
    let [level, folder]: [Level, Held] = [top, this];
    let rounds = 0;
    /** What another program has changed meanwhile has its turn once more. */
    const again = (at: Level, entry: Entry, why: unknown): void => {
      rounds += 1;
      if (rounds > DELETION_ROUNDS) throw why;
      at.left.push(entry);
    };
    const removeFile = (file: EntryName): void => {
      try {
        folder.remove(file);
      } catch (err) {
        if (!unlocks || !isFolderAfterAll(err)) throw err;
        folder.unlock(file);
        folder.remove(file);
      }
    };
    const goIn = (entry: Entry): void => {
      if (unlocks) folder.unlock(entry.name);
      if (opens) folder.openIfPossible(entry.name);
      folder = folder.enter(entry.name);
      level = { name: entry.name, folder, left: [] };
      way.push(level);
      level.left = folder.all();
    };
    const openAgain = (at: number): Held => {
      const one = way[at] ?? top;
      return (one.folder ??= openAgain(at - 1).enter(one.name));
    };
    const goOut = (): void => {
      const done = level;
      way.pop();
      folder.close();
      try {
        folder = openAgain(way.length - 1);
        level = way.at(-1) ?? top;
      } catch (err) {
        if (codeOf(err) !== 'ENOENT' && !isOther(err)) throw err;
        for (const { folder: open } of way.splice(1)) open?.close();
        [level, folder] = [top, this];
        return again(top, all, err);
      }
      try {
        if (deletes) folder.removeEmpty(done.name);
      } catch (err) {
        if (codeOf(err) === 'ENOTEMPTY' || isOther(err)) again(level, { name: done.name, isFolder: true }, err);
        else if (codeOf(err) !== 'ENOENT') throw err;
      }
    };
    try {
      for (;;) {
        const entry = level.left.pop();
        if (entry) {
          const at = level;
          try {
            if (entry.isFolder) goIn(entry);
            else if (deletes) removeFile(entry.name);
          } catch (err) {
            const isWrong = entry.isFolder ? isOther(err) : isFolderAfterAll(err);
            const other = { name: entry.name, isFolder: !entry.isFolder, refused: entry.refused ?? err };
            if (deletes && isWrong && !entry.refused) at.left.push(other);
            else if (deletes && isWrong) again(at, other, entry.refused);
            else if (deletes && codeOf(err) !== 'ENOENT') throw err;
          }
          const behind = way.length - 1 - STAY_OPEN;
          const far = behind % STAY_OPEN === 0 ? undefined : way[behind];
          far?.folder?.close();
          if (far) far.folder = undefined;
        } else {
          if (level === top) return;
          goOut();
        }
        yield;
      }
    } finally {
      for (const { folder: open } of way.slice(1)) open?.close();
    }
  }

  private openIfPossible(name: EntryName): void {
    try {
      this.openUp(name);
    } catch {
      // It belongs to another user, or is no folder. What can't be done with it then, the system says.
    }
  }

  async removeAll(name: EntryName, how?: 'evenLocked'): Promise<void> {
    const unlocks = how === 'evenLocked';
    try {
      await this.removeTree(name);
    } catch {
      await doInSteps(this.through(name, { opens: true, unlocks }));
      await this.removeTree(name, unlocks);
    }
  }

  protected removeTree(name: EntryName, unlocks = false): Promise<void> {
    return doInSteps(this.through(name, { deletes: true, unlocks }));
  }

  removeNow(name: EntryName, how?: 'evenLocked'): void {
    try {
      return this.remove(name);
    } catch (err) {
      if (codeOf(err) === 'ENOENT') return;
      if (!['EISDIR', 'EPERM'].includes(codeOf(err))) throw err;
    }
    doAtOnce(this.through(name, { opens: true, deletes: true, unlocks: how === 'evenLocked' }));
  }

  folder(name: EntryName, how?: 'make' | 'replace', mode = 0o777): HeldFolder {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return this.enter(name);
      } catch (err) {
        const isMissing = codeOf(err) === 'ENOENT';
        if (attempt > ATTEMPTS || !(isMissing ? how : isOther(err) && how === 'replace')) throw err;
      }
      try {
        this.make(name, mode);
      } catch (err) {
        if (codeOf(err) !== 'EEXIST') throw err;
        if (how === 'replace') this.removeOther(name);
      }
    }
  }

  private removeOther(name: EntryName): void {
    try {
      this.remove(name);
    } catch (err) {
      // It is a folder by now, or gone.
      if (!['EISDIR', 'EPERM', 'ENOENT'].includes(codeOf(err))) throw err;
    }
  }
}

/** Linux: a handle on the place of a file only, for which nobody needs the right to read it. Node has no name for it. */
const ANY_PLACE = 0o10000000;
const PLACE = ANY_PLACE | FOLDER;
/** The mode of a folder in which new files get its group. */
export const GIVES_GROUP = 0o2000;

/** On Linux the path `/proc/self/fd/<number>` is the opened folder itself. Without a number, `path` is one nothing else writes to. */
export class FolderByPath extends Held {
  private readonly at: string;
  /** As `onlyRights` gives it, null when there is more to it. */
  private own: Stats | null | undefined;

  constructor(readonly path: string, private readonly fd?: number) {
    super();
    this.at = fd === undefined ? path : `/proc/self/fd/${fd}`;
  }

  /** `path` is a real path. This also finds what is written in another way there, on a drive where `A` and `a` are the same. */
  static to(path: EntryName): HeldFolder {
    return new FolderByPath(sep, openSync(sep, PLACE)).down(namesIn(path));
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

  open(name: EntryName, flags: number, mode = 0o600): number {
    return this.do(() => openSync(placeIn(this.at, name), flags | NOFOLLOW, mode));
  }

  protected enter(name: EntryName): FolderByPath {
    return this.do(() => new FolderByPath(pathIn(this.path, name), openSync(placeIn(this.at, name), PLACE | NOFOLLOW)));
  }

  protected all(): Entry[] {
    const entries = this.do(() => readdirSync(this.at, { withFileTypes: true }));
    if (!entries.some(({ name }) => name.includes('\ufffd'))) return entries.map((entry) => ({ name: entry.name, isFolder: entry.isDirectory() }));
    // Bun gives the bytes of a name only without its kind.
    return this.do(() => readdirSync(this.at, 'buffer')).map((name) => ({ name: Buffer.from(name), isFolder: true }));
  }

  protected make(name: EntryName, mode: number): void {
    this.do(() => mkdirSync(placeIn(this.at, name), { mode }));
  }

  has(name: EntryName): boolean {
    return this.do(() => lstatSync(placeIn(this.at, name), { throwIfNoEntry: false }) !== undefined);
  }

  isAsNew(name: EntryName, mode: number): boolean {
    const file = this.do(() => onlyRights(placeIn(this.at, name)));
    if (!file) return file === null;
    const own = this.own === undefined ? (this.own = onlyRights(`${this.at}/.`) ?? null) : this.own;
    if (!own || !file.isFile() || file.uid !== process.geteuid?.()) return false;
    return file.gid === (own.mode & GIVES_GROUP ? own.gid : process.getegid?.()) && (file.mode & 0o7777) === mode;
  }

  async entries(): Promise<readonly Dirent[]> {
    return readdir(this.at, { withFileTypes: true }).catch((err: unknown) => {
      throw this.named(err);
    });
  }

  names(): readonly string[] {
    return this.do(() => readdirSync(this.at));
  }

  private changeMode(name: EntryName, kind: number, mode: number): void {
    this.do(() => {
      const fd = openSync(placeIn(this.at, name), kind | NOFOLLOW);
      try {
        setWholeMode(`/proc/self/fd/${fd}`, mode);
      } finally {
        closeSync(fd);
      }
    });
  }

  openUp(name: EntryName): void {
    this.changeMode(name, PLACE, 0o700);
  }

  chmod(name: EntryName, mode: number): void {
    this.changeMode(name, ANY_PLACE, mode);
  }

  target(name: EntryName): Buffer {
    return this.do(() => readlinkSync(placeIn(this.at, name), 'buffer'));
  }

  makeLink(name: EntryName, target: Buffer, original?: BigIntStats): void {
    this.do(() => symlinkSync(target, placeIn(this.at, name)));
    if (original) giveLinkTimes(placeIn(this.at, name), original);
  }

  alsoAs(name: EntryName, other: HeldFolder, to: EntryName): void {
    const folder = other instanceof FolderByPath ? other : this;
    this.do(() => linkSync(placeIn(this.at, name), placeIn(folder.at, to)));
  }

  async copyIn(from: string | number, name: string): Promise<void> {
    await copyFile(typeof from === 'number' ? `/proc/self/fd/${from}` : from, join(this.at, name), constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE).catch((err: unknown) => {
      throw this.named(err);
    });
  }

  rename(from: EntryName, to: EntryName, other?: HeldFolder): void {
    const folder = other instanceof FolderByPath ? other : this;
    this.do(() => renameSync(placeIn(this.at, from), placeIn(folder.at, to)));
  }

  renameIfFree(from: EntryName, to: EntryName, other?: HeldFolder): boolean {
    const folder = other instanceof FolderByPath ? other : this;
    return renameIfFree(NO_FOLDER, withEnd(placeIn(this.at, from)), NO_FOLDER, withEnd(placeIn(folder.at, to)));
  }

  remove(name: EntryName): void {
    this.do(() => unlinkSync(placeIn(this.at, name)));
  }

  removeEmpty(name: EntryName): void {
    this.do(() => rmdirSync(placeIn(this.at, name)));
  }

  /** Only an administrator can lock something on Linux. */
  unlock(): void {}

  protected override async removeTree(name: EntryName): Promise<void> {
    await removeTree(placeIn(this.at, name)).catch((err: unknown) => {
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
  const { i32, i64_fast: i64, u32, u64, ptr } = FFIType;
  for (const library of LIBRARIES) {
    try {
      const { symbols } = dlopen(library, {
        openat: { args: [i32, ptr, i32], returns: i32 },
        mkdirat: { args: [i32, ptr, u32], returns: i32 },
        renameat: { args: [i32, ptr, i32, ptr], returns: i32 },
        unlinkat: { args: [i32, ptr, i32], returns: i32 },
        fchmodat: { args: [i32, ptr, u32, i32], returns: i32 },
        faccessat: { args: [i32, ptr, i32, i32], returns: i32 },
        readlinkat: { args: [i32, ptr, ptr, u64], returns: i64 },
        symlinkat: { args: [ptr, i32, ptr], returns: i32 },
        linkat: { args: [i32, ptr, i32, ptr, i32], returns: i32 },
        mkfifo: { args: [ptr, u32], returns: i32 },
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

/** Makes a pipe with a name, for its owner only. */
export function makePipe(path: EntryName): void {
  const all = (calls ??= loadCalls());
  if (all.mkfifo(withEnd(path), 0o600) === -1) throw errorFor(all.errno(), 'make a pipe', path.toString());
}

function errorFor(errno: number, what: string, path: string): Error {
  const code = Object.entries(system.errno).find(([, number]) => number === errno)?.[0] ?? 'EIO';
  return withCode(code, `${code}: ${what} "${path}"`);
}

/** The numbers of the system for the calls above, on macOS and on Linux. */
const CLOSE_ON_START = isMac ? 0x1000000 : 0o2000000;
const NOT_THROUGH_LINK = isMac ? 0x20 : 0x100;
const REMOVE_FOLDER = isMac ? 0x80 : 0x200;
/** To go through a folder that can't be listed. */
const ONLY_THROUGH = isMac ? 0x40000000 : PLACE;

const COPIED_AT_ONCE = 1024 * 1024;

/** For the system, a name ends with a zero. */
const withEnd = (name: EntryName): Buffer => (typeof name === 'string' ? Buffer.from(`${name}\0`) : Buffer.concat([name, Buffer.of(0)]));

function loadListing() {
  const { i32, ptr } = FFIType;
  const [open, next] = [{ args: [i32], returns: ptr }, { args: [ptr], returns: ptr }] as const;
  for (const library of LIBRARIES) {
    try {
      const { closedir } = dlopen(library, { closedir: { args: [ptr], returns: i32 } }).symbols;
      if (isMac && process.arch === 'x64') {
        // On Intel, the plain names are those of calls from before macOS 10.6, with another answer.
        const { symbols } = dlopen(library, { fdopendir$INODE64: open, readdir$INODE64: next });
        return { openList: symbols.fdopendir$INODE64, nextOf: symbols.readdir$INODE64, closeList: closedir };
      }
      const { symbols } = dlopen(library, { fdopendir: open, readdir: next });
      return { openList: symbols.fdopendir, nextOf: symbols.readdir, closeList: closedir };
    } catch {
      // Not the library of this system.
    }
  }
  throw new Error('the library of the system was not found');
}

let listing: ReturnType<typeof loadListing> | undefined;

/** Where in the answer of the system the kind of an entry and its name are. The name ends with a zero. */
const [KIND_AT, NAME_AT] = isMac ? [20, 21] : [18, 19];
const IS_FOLDER = 4;
const IS_UNKNOWN = 0;

/** `UF_IMMUTABLE` and `UF_APPEND`, which `chflags uchg` and `chflags uappnd` set. */
const LOCKS = 0x2 | 0x4;
/** `struct attrlist`, for the flags of a file alone. */
const FLAGS_ALONE = new Uint32Array([5, 0x40000, 0, 0, 0, 0]);
const FLAGS_OF_LINK_ITSELF = 1;

/** Apart from the others, so that those are there where these are not. */
function loadFlags() {
  const { i32, u32, u64, ptr } = FFIType;
  for (const library of LIBRARIES) {
    try {
      return dlopen(library, {
        getattrlistat: { args: [i32, ptr, ptr, ptr, u64, u64], returns: i32 },
        setattrlistat: { args: [i32, ptr, ptr, ptr, u64, u32], returns: i32 },
      }).symbols;
    } catch {
      // Not the library of this system.
    }
  }
  return null;
}

let flagCalls: ReturnType<typeof loadFlags> | undefined;

/** `name` ends with a zero. */
function unlockIn(fd: number, name: Buffer): void {
  if (flagCalls === undefined) flagCalls = loadFlags();
  // How long the answer is, and the flags.
  const found = new Uint32Array(2);
  const all = flagCalls;
  if (!all || all.getattrlistat(fd, name, FLAGS_ALONE, found, found.byteLength, FLAGS_OF_LINK_ITSELF) !== 0) return;
  const [, flags = 0] = found;
  if ((flags & LOCKS) === 0) return;
  const without = Uint32Array.of(flags & ~LOCKS);
  all.setattrlistat(fd, name, FLAGS_ALONE, without, without.byteLength, FLAGS_OF_LINK_ITSELF);
}

/** What is in an opened folder, wherever that is. Closes it. */
function entriesOf(fd: number): Entry[] {
  const { openList, nextOf, closeList } = (listing ??= loadListing());
  const list = openList(fd);
  if (list === null) {
    closeSync(fd);
    throw withCode('EIO', 'EIO: a folder could not be read');
  }
  const entries: Entry[] = [];
  try {
    for (let at = nextOf(list); at !== null; at = nextOf(list)) {
      // `toBuffer` gives the bytes to Bun, which later frees memory that isn't its own.
      const bytes: number[] = [];
      for (let byte = read.u8(at, NAME_AT); byte !== 0; byte = read.u8(at, NAME_AT + bytes.length)) bytes.push(byte);
      const name = Buffer.from(bytes);
      const isItself = ['.', '..'].includes(name.toString());
      if (!isItself) entries.push({ name, isFolder: [IS_FOLDER, IS_UNKNOWN].includes(read.u8(at, KIND_AT)) });
    }
  } finally {
    closeList(list);
  }
  return entries;
}

/** Without `/proc`, as on macOS: the calls of the system that take an opened folder and a name in it. */
export class FolderByNumber extends Held {
  /** `path` is a real path. */
  static to(path: EntryName): HeldFolder {
    return new FolderByNumber(openSync(sep, FOLDER), sep).down(namesIn(path));
  }

  /** `path` may go through links. */
  static behind(path: EntryName): FolderByNumber {
    const open = (more: number): FolderByNumber => new FolderByNumber(openSync(path, FOLDER | more), path.toString());
    try {
      return open(0);
    } catch (err) {
      if (codeOf(err) !== 'EACCES') throw err;
      return open(ONLY_THROUGH);
    }
  }

  private constructor(private readonly fd: number, readonly path: string) {
    super();
  }

  private do(what: string, name: EntryName, call: (all: NonNullable<typeof calls>, fd: number, name: Buffer) => number): number {
    const all = (calls ??= loadCalls());
    const result = call(all, this.fd, withEnd(name));
    if (result !== -1) return result;
    throw errorFor(all.errno(), what, join(this.path, name.toString()));
  }

  private openIn(name: EntryName, flags: number): number {
    return this.do('open', name, ({ openat }, fd, text) => openat(fd, text, flags | NOFOLLOW | CLOSE_ON_START));
  }

  open(name: EntryName, flags: number, mode = 0o600): number {
    const fd = this.openIn(name, flags);
    // Which permissions a new file gets is not said in the call. The access list of the folder is on it already.
    if (flags & constants.O_CREAT) fchmodSync(fd, mode === 0o600 ? mode : mode & ~process.umask());
    return fd;
  }

  protected enter(name: EntryName): FolderByNumber {
    const path = pathIn(this.path, name);
    try {
      return new FolderByNumber(this.openIn(name, FOLDER), path);
    } catch (err) {
      if (codeOf(err) !== 'EACCES') throw err;
      return new FolderByNumber(this.openIn(name, FOLDER | ONLY_THROUGH), path);
    }
  }

  /** The names come by the path as long as there is one the system takes, and only those that are in this folder count. */
  protected all(): Entry[] {
    try {
      const entries = this.path.length > LONGEST_PATH ? undefined : readdirSync(this.path, { withFileTypes: true });
      if (entries && !entries.some(({ name }) => name.includes('\ufffd'))) {
        return entries.flatMap((entry) => (this.has(entry.name) ? { name: entry.name, isFolder: entry.isDirectory() } : []));
      }
    } catch {
      // The path is too long, or it leads somewhere else by now.
    }
    return entriesOf(this.openIn('.', FOLDER));
  }

  protected make(name: EntryName, mode: number): void {
    this.do('make', name, ({ mkdirat }, fd, text) => mkdirat(fd, text, mode));
  }

  has(name: EntryName): boolean {
    return (calls ??= loadCalls()).faccessat(this.fd, withEnd(name), 0, NOT_THROUGH_LINK) === 0;
  }

  isAsNew(): boolean {
    return false;
  }

  /** The names come by the path, which may be that of another folder just then: only those that are in this one count. */
  async entries(): Promise<readonly Dirent[]> {
    return (await readdir(this.path, { withFileTypes: true })).filter((entry) => this.has(entry.name));
  }

  names(): readonly string[] {
    return readdirSync(this.path).filter((name) => this.has(name));
  }

  openUp(name: EntryName): void {
    this.do('open up', name, ({ fchmodat }, fd, text) => fchmodat(fd, text, 0o700, NOT_THROUGH_LINK));
  }

  chmod(name: EntryName, mode: number): void {
    // macOS would change those of the link itself. Linux refuses that. A folder can't be opened this way, which says that it is one.
    try {
      if (isMac) closeSync(this.openIn(name, ONLY_THROUGH));
    } catch (err) {
      if (!['EACCES', 'EISDIR'].includes(codeOf(err))) throw err;
    }
    this.do('change the rights of', name, ({ fchmodat }, fd, text) => fchmodat(fd, text, mode, NOT_THROUGH_LINK));
  }

  unlock(name: EntryName): void {
    if (isMac) unlockIn(this.fd, withEnd(name));
  }

  target(name: EntryName): Buffer {
    const found = Buffer.alloc(LONGEST_PATH);
    return found.subarray(0, this.do('read', name, ({ readlinkat }, fd, text) => Number(readlinkat(fd, text, found, found.length))));
  }

  makeLink(name: EntryName, target: Buffer, original?: BigIntStats): void {
    this.do('make a link', name, ({ symlinkat }, fd, text) => symlinkat(withEnd(target), fd, text));
    if (original) giveLinkTimes(name, original, this.fd);
  }

  alsoAs(name: EntryName, other: HeldFolder, to: EntryName): void {
    const folder = other instanceof FolderByNumber ? other : this;
    this.do('link', name, ({ linkat }, fd, text) => linkat(fd, text, folder.fd, withEnd(to), 0));
  }

  async copyIn(from: string | number, name: string): Promise<void> {
    if (typeof from === 'string') {
      const file = await open(from);
      try {
        return await this.copyIn(file.fd, name);
      } finally {
        await file.close();
      }
    }
    if ((calls ??= loadCalls()).clone(from, this.fd, withEnd(name), 0) === 0) return;
    // Not every drive can do that.
    const to = this.open(name, NEW_FILE);
    try {
      const piece = Buffer.allocUnsafe(COPIED_AT_ONCE);
      for (let at = 0; ;) {
        const { bytesRead } = await readSome(from, piece, 0, piece.length, at);
        if (bytesRead === 0) return;
        writeAllSync(to, piece.subarray(0, bytesRead));
        at += bytesRead;
      }
    } finally {
      closeSync(to);
    }
  }

  rename(from: EntryName, to: EntryName, other?: HeldFolder): void {
    const folder = other instanceof FolderByNumber ? other : this;
    this.do('rename', from, ({ renameat }, fd, text) => renameat(fd, text, folder.fd, withEnd(to)));
  }

  renameIfFree(from: EntryName, to: EntryName, other?: HeldFolder): boolean {
    const folder = other instanceof FolderByNumber ? other : this;
    return renameIfFree(this.fd, withEnd(from), folder.fd, withEnd(to));
  }

  remove(name: EntryName): void {
    this.do('delete', name, ({ unlinkat }, fd, text) => unlinkat(fd, text, 0));
  }

  removeEmpty(name: EntryName): void {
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

const isAt = (fd: number, path: EntryName): boolean =>
  (typeof path === 'string' ? readlinkSync(`/proc/self/fd/${fd}`) === path : readlinkSync(`/proc/self/fd/${fd}`, 'buffer').equals(path));

/** Opens `path` in one go. `undefined`: it has led somewhere else, or nothing certain can be said that way. */
function openIfThere(path: EntryName, real: EntryName, flags: number): number | undefined {
  let fd: number;
  try {
    fd = openSync(path, flags);
  } catch (err) {
    if (codeOf(err) === 'ENOENT') throw err;
    return undefined;
  }
  if (isAt(fd, real) || (path !== real && isAt(fd, path))) return fd;
  closeSync(fd);
  return undefined;
}

/** What an error is about when there is a link where none was before. */
function reasonOf(err: unknown, path: EntryName): unknown {
  if (!['ELOOP', 'ENOTDIR'].includes(codeOf(err)) || (typeof path === 'string' && resolveRealOrParent(path) === path)) return err;
  return leadsElsewhere(path.toString());
}

/**
 * Opens a folder by its real path, and only if it is there and not somewhere else. `real`: where `path` leads when it goes
 * through a link that GoodVibes itself has put there, see `newFolderBehindLink`.
 */
export function openFolder(path: EntryName, real = path): HeldFolder {
  try {
    if (!showsOpenFiles()) return FolderByNumber.to(real);
    const fd = openIfThere(path, real, PLACE);
    return fd === undefined ? FolderByPath.to(real) : new FolderByPath(path.toString(), fd);
  } catch (err) {
    throw reasonOf(err, real);
  }
}

/** Linux: a handle on the place of a file or folder, for a rule that is about just this one. Only if it is at this real path, and no link. */
export function openPlace(path: string): number {
  const take = (fd: number | undefined): number | undefined => {
    if (fd === undefined || !fstatSync(fd).isSymbolicLink()) return fd;
    closeSync(fd);
    return undefined;
  };
  let fd = take(openIfThere(path, path, ANY_PLACE | NOFOLLOW));
  if (fd === undefined && path !== sep) {
    const folder = openFolder(dirname(path));
    try {
      fd = take(folder.open(basename(path), ANY_PLACE));
    } finally {
      folder.close();
    }
  }
  if (fd === undefined) throw leadsElsewhere(path);
  return fd;
}

/** The same, with every folder made that is missing on the way. `inside`: the real path of the one that has to be there and isn't made. */
export function openOrMakeFolder(path: string, real = path, inside?: string): HeldFolder {
  try {
    return openFolder(path, real);
  } catch (err) {
    if (codeOf(err) !== 'ENOENT' || dirname(path) === path || real === inside) throw err;
  }
  const above = openOrMakeFolder(dirname(path), dirname(real), inside);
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

/**
 * Deletes a folder that lies `inside` the one at `path`, or that one itself, in small steps: see `through`. Links on the way to `path`
 * lead where they do for everybody, but none further down is followed.
 */
export function* removeDeep(path: EntryName, inside: string): Generator<void, void> {
  const bytes = typeof path === 'string' ? Buffer.from(path) : path;
  const own = namesIn(bytes).at(-1);
  if (own === undefined) return;
  const around = bytes.subarray(0, bytes.lastIndexOf(own));
  const at = around.length > 0 ? around : '.';
  const names = [own, ...namesIn(inside)];
  const last = names.pop() ?? own;
  const start: Held = showsOpenFiles() ? new FolderByPath(at.toString(), openSync(at, PLACE)) : FolderByNumber.behind(at);
  const folder = start.down(names);
  try {
    yield* folder.through(last, { deletes: true });
  } finally {
    folder.close();
  }
}

/** Deletes a folder with all that is in it, by its real path and only there. One that is gone already is no error. */
export async function removeInPlace(path: string): Promise<void> {
  let around: HeldFolder;
  try {
    around = openFolder(dirname(path));
  } catch (err) {
    if (codeOf(err) === 'ENOENT') return;
    throw err;
  }
  try {
    await around.removeAll(basename(path));
  } finally {
    around.close();
  }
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

/** `isSynced`: it is on the drive before it goes on, which can take long. */
interface NewContent {
  readonly bytes: Uint8Array;
  readonly mode?: number | undefined;
  readonly isSynced: boolean;
}

/**
 * Writes what is to take the place of a file, so that nothing but a rename is left to do. It lies in `beside`, a folder on the
 * same drive. Returns the name that it has until then. With `mode` it is one of GoodVibes' own. Without, it is the person's: see
 * `putWholeIn`.
 */
export function writeBeside(folder: HeldFolder, name: string, { bytes, mode, isSynced }: NewContent, beside: HeldFolder): string {
  for (const hear of folderListeners) hear(beside.path);
  const unfinished = unfinishedName(name);
  const isNew = mode === undefined && !folder.has(name);
  const fd = beside.open(unfinished, NEW_FILE, isNew ? FOR_OTHERS : 0o600);
  try {
    try {
      writeAllSync(fd, bytes);
      if (mode === undefined) takeOver(folder, name, fd, isNew);
      else setMode(fd, mode);
      if (isSynced) fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    removeUnfinished(beside, unfinished);
    throw err;
  }
  return unfinished;
}

/** Writes a file so that it is there whole or not at all, also after the power has gone. `mode`: see `writeBeside`. */
export function writeWholeIn(folder: HeldFolder, name: string, bytes: Uint8Array, mode?: number): void {
  const unfinished = writeBeside(folder, name, { bytes, mode, isSynced: true }, folder);
  try {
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

