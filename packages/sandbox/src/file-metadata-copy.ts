/** What a file has besides its content goes along when a new one takes its place: its group, its access list and its attributes. */
import { chmodSync, fchmodSync, fchownSync, fstatSync, ftruncateSync, lstatSync, read, readSync, write, writeSync, type BigIntStats, type Stats } from 'node:fs';
import { dlopen, FFIType } from 'bun:ffi';
import { LIBRARIES } from './connection-checks.ts';
import { NO_FOLDER } from './atomic-path-swap.ts';
import type { Steps } from './cooperative-scheduling.ts';

const ACCESS_LIST = 'system.posix_acl_access';
/** The one that a folder gives to what is made in it. */
const LIST_FOR_NEW = 'system.posix_acl_default';
/** These say something about the content, which is another one now. */
const ABOUT_CONTENT = new Set(['security.capability', 'security.ima', 'security.evm']);
/** The most Linux has of either: the names of all attributes of a file, or the value of one. */
const MOST_BYTES = 64 * 1024;

const { i32, i64, u32, u64, ptr } = FFIType;
const named = (name: string): Buffer => Buffer.from(`${name}\0`);

/** What SELinux knows a file by. Each new one gets it from the folder it is made in. */
const LABEL = 'security.selinux';

interface Attributes {
  /** Those of whatever is at a path, also when that is a link. */
  readonly namesAt: (path: string | Buffer) => readonly string[];
  readonly names: (fd: number) => readonly string[];
  readonly get: (fd: number, name: string) => Buffer | undefined;
  readonly set: (fd: number, name: string, value: Buffer) => boolean;
  readonly remove: (fd: number, name: string) => boolean;
}

function attributesOf(library: string): Attributes {
  const { symbols } = dlopen(library, {
    flistxattr: { args: [i32, ptr, u64], returns: i32 },
    fgetxattr: { args: [i32, ptr, ptr, u64], returns: i32 },
    fsetxattr: { args: [i32, ptr, ptr, u64, i32], returns: i32 },
    fremovexattr: { args: [i32, ptr], returns: i32 },
    llistxattr: { args: [ptr, ptr, u64], returns: i32 },
  });
  const room = Buffer.alloc(MOST_BYTES);
  const end = Buffer.alloc(1);
  // A drive that has no attributes says that this can't be done.
  const namesIn = (length: number): readonly string[] => (length > 0 ? room.toString('utf8', 0, length - 1).split('\0') : []);
  return {
    namesAt: (path) => namesIn(symbols.llistxattr(Buffer.concat([Buffer.from(path), end]), room, MOST_BYTES)),
    names: (fd) => namesIn(symbols.flistxattr(fd, room, MOST_BYTES)),
    get: (fd, name) => {
      const length = symbols.fgetxattr(fd, named(name), room, MOST_BYTES);
      return length < 0 ? undefined : Buffer.from(room.subarray(0, length));
    },
    // An empty one has no place in memory that could be named.
    set: (fd, name, value) => symbols.fsetxattr(fd, named(name), value.length > 0 ? value : room, BigInt(value.length), 0) === 0,
    remove: (fd, name) => symbols.fremovexattr(fd, named(name)) === 0,
  };
}

/** What macOS keeps. `copy` gives whether it could be done. */
interface MacCalls {
  readonly hasAccessList: (fd: number) => boolean;
  readonly copy: (from: number, to: number, what: 'accessList' | 'attributes') => boolean;
  /** When it was made, and whether Finder hides it. */
  readonly copyFacts: (from: number, to: number) => void;
}

function macCallsOf(library: string): MacCalls {
  const { symbols } = dlopen(library, {
    fcopyfile: { args: [i32, i32, ptr, u32], returns: i32 },
    acl_get_fd: { args: [i32], returns: ptr },
    acl_free: { args: [ptr], returns: i32 },
    fgetattrlist: { args: [i32, ptr, ptr, u64, u32], returns: i32 },
    fsetattrlist: { args: [i32, ptr, ptr, u64, u32], returns: i32 },
    fchflags: { args: [i32, u32], returns: i32 },
  });
  const [madeAt, flags] = [0x200, 0x40000];
  // `struct attrlist`, whose first number is always 5
  const listOf = (wanted: number): Uint32Array => new Uint32Array([5, wanted, 0, 0, 0, 0]);
  const [notSaved, hidden] = [0x1, 0x8000];
  return {
    hasAccessList: (fd) => {
      const list = symbols.acl_get_fd(fd);
      if (list !== null) symbols.acl_free(list);
      return list !== null;
    },
    copy: (from, to, what) => symbols.fcopyfile(from, to, null, what === 'accessList' ? 1 : 4) === 0,
    copyFacts: (from, to) => {
      // Its length, the time in seconds and nanoseconds, and the flags
      const facts = new Uint32Array(6);
      if (symbols.fgetattrlist(from, listOf(madeAt | flags), facts, 24n, 0) !== 0) return;
      symbols.fsetattrlist(to, listOf(madeAt), facts.subarray(1, 5), 16n, 0);
      const kept = facts[5]! & (notSaved | hidden);
      if (kept !== 0) symbols.fchflags(to, kept);
    },
  };
}

/** What Linux and macOS both have, and Node has not. */
interface FileCalls {
  /** When it was read and changed, each as nanoseconds since 1970. */
  readonly setTimes: (file: number, read: bigint, changed: bigint) => boolean;
  /** The same for a link. The name is in an opened folder, or a whole path. */
  readonly setLinkTimes: (folder: number, name: Buffer, read: bigint, changed: bigint) => boolean;
  /** Now, by the clock of the system for these. */
  readonly touch: (path: string) => boolean;
  readonly setMode: (file: number | string, mode: number) => boolean;
  /** Has an empty file share what is in another one, until one of them changes: with that, it takes no time and no room. */
  readonly share: (from: number, to: number) => boolean;
  /** The next place from there on that has something in it, or the next hole. Below 0 when there is none, or the drive can't tell. */
  readonly nextContent: (fd: number, from: number) => number;
  readonly nextHole: (fd: number, from: number) => number;
}

function fileCallsOf(library: string): FileCalls {
  const { symbols } = dlopen(library, {
    futimens: { args: [i32, ptr], returns: i32 },
    utimensat: { args: [i32, ptr, ptr, i32], returns: i32 },
    fchmod: { args: [i32, u32], returns: i32 },
    chmod: { args: [ptr, u32], returns: i32 },
    lseek: { args: [i32, i64, i32], returns: i64 },
    ioctl: { args: [i32, u64, i32], returns: i32 },
  });
  // `FICLONE` on Linux. macOS shares only on one drive, where a file can just get another name.
  const cloning = 0x40049409;
  const second = 1_000_000_000n;
  const both = (...times: readonly [bigint, bigint]): BigInt64Array => new BigInt64Array(times.flatMap((time) => {
    // Before 1970, the seconds are counted down and their parts up.
    const part = ((time % second) + second) % second;
    return [(time - part) / second, part];
  }));
  const [content, hole, notThroughLink] = process.platform === 'darwin' ? [4, 3, 0x20] : [3, 4, 0x100];
  return {
    setTimes: (file, read, changed) => symbols.futimens(file, both(read, changed)) === 0,
    setLinkTimes: (folder, name, read, changed) => symbols.utimensat(folder, name, both(read, changed), notThroughLink) === 0,
    touch: (path) => symbols.utimensat(NO_FOLDER, named(path), null, 0) === 0,
    setMode: (file, mode) => (typeof file === 'number' ? symbols.fchmod(file, mode) : symbols.chmod(named(file), mode)) === 0,
    share: (from, to) => process.platform === 'linux' && symbols.ioctl(to, cloning, from) === 0,
    nextContent: (fd, from) => Number(symbols.lseek(fd, from, content)),
    nextHole: (fd, from) => Number(symbols.lseek(fd, from, hole)),
  };
}

/** From the library of this system, once. Undefined where it can't be loaded. */
function once<T>(load: (library: string) => T): () => T | undefined {
  let loaded: T | null | undefined;
  return () => {
    if (loaded !== undefined) return loaded ?? undefined;
    loaded = null;
    for (const library of LIBRARIES) {
      try {
        loaded = load(library);
        return loaded;
      } catch {
        // Not the library of this system.
      }
    }
    return undefined;
  };
}

const attributes = once(attributesOf);
const macCalls = once(macCallsOf);
const fileCalls = once(fileCallsOf);

/**
 * Sets the permissions of an open file, or of what is at a path, with those bits that Bun leaves out: that what is new in a folder
 * gets its group, that only who has made something in there can delete it, and that a program runs as its owner or group.
 */
export function setWholeMode(file: number | string, mode: number): void {
  if ((mode & 0o7000) !== 0 && fileCalls()?.setMode(file, mode)) return;
  if (typeof file === 'number') fchmodSync(file, mode);
  else chmodSync(file, mode);
}

function gives(fd: number, uid: number, gid: number): boolean {
  try {
    fchownSync(fd, uid, gid);
    return true;
  } catch {
    return false;
  }
}

/** An access list for a file whose group is another one now: that one gets no rights by it, and all others none that the old group didn't have. */
function withoutGroup(list: Buffer): Buffer {
  const changed = Buffer.from(list);
  const [ofGroup, most, ofOthers] = [0x04, 0x10, 0x20];
  // After its version, each entry has a kind, rights, and the number of a user or a group.
  const entries = Array.from({ length: Math.floor((list.length - 4) / 8) }, (_, i) => ({ kind: list.readUInt16LE(4 + 8 * i), rightsAt: 6 + 8 * i }));
  // What a group is given counts only as far as the list lets anybody but the owner have it.
  const groupHad = entries.reduce((rights, { kind, rightsAt }) => (kind === ofGroup || kind === most ? rights & list.readUInt16LE(rightsAt) : rights), 0o7);
  for (const { kind, rightsAt } of entries) {
    if (kind === ofGroup) changed.writeUInt16LE(0, rightsAt);
    if (kind === ofOthers) changed.writeUInt16LE(list.readUInt16LE(rightsAt) & groupHad, rightsAt);
  }
  return changed;
}

/** Gives the access list on. False when the new file can't have the same one. */
function giveAccessList(from: number, to: number, keepsGroup: boolean): 'given' | 'none' | 'lost' {
  if (process.platform === 'darwin') {
    const calls = macCalls();
    if (!calls) return 'lost';
    return !calls.hasAccessList(from) && !calls.hasAccessList(to) ? 'none' : calls.copy(from, to, 'accessList') ? 'none' : 'lost';
  }
  const calls = attributes();
  // Then nobody can say whether there is one.
  if (!calls) return 'none';
  const list = calls.get(from, ACCESS_LIST);
  if (list) return calls.set(to, ACCESS_LIST, keepsGroup ? list : withoutGroup(list)) ? 'given' : 'lost';
  // One that the folder gives to each new file in it
  return calls.get(to, ACCESS_LIST) === undefined || calls.remove(to, ACCESS_LIST) ? 'none' : 'lost';
}

/**
 * What is at a path, as `lstat` says it, when that is all there is to be said of its rights. Null where nothing is. Undefined
 * for what has an access list or attributes, which for a folder can be some that new files in it get, and always on macOS.
 */
export function onlyRights(path: string | Buffer): Stats | null | undefined {
  if (process.platform !== 'linux') return undefined;
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return null;
  return attributes()?.namesAt(path).some((name) => name !== LABEL) ? undefined : st;
}

/** `isItself`: the new one has the same content and stands for the same file or folder from now on. */
function give(from: number, to: number, had: Pick<Stats, 'uid' | 'gid' | 'mode'>, isItself: boolean): void {
  if (had.uid !== fstatSync(to).uid) gives(to, had.uid, had.gid);
  const now = fstatSync(to);
  const keepsGroup = had.gid === now.gid || gives(to, now.uid, had.gid);
  if (process.platform === 'darwin') {
    macCalls()?.copy(from, to, 'attributes');
    macCalls()?.copyFacts(from, to);
  } else {
    const calls = attributes();
    const names = calls?.names(from) ?? [];
    for (const name of names) {
      const value = name === ACCESS_LIST || (!isItself && ABOUT_CONTENT.has(name)) ? undefined : calls?.get(from, name);
      if (value) calls?.set(to, name, value);
    }
    if (isItself && !names.includes(LIST_FOR_NEW)) calls?.remove(to, LIST_FOR_NEW);
  }
  const list = giveAccessList(from, to, keepsGroup);
  if (list === 'given' && !isItself) return;
  const [owner, group, others] = [had.mode & 0o700, had.mode & 0o070, had.mode & 0o007];
  // 4000: a program runs as its owner, who has to be the same one for that.
  const all = had.mode & (!isItself ? 0o777 : had.uid === now.uid ? 0o7777 : 0o3777);
  const mode = list === 'lost' ? owner : keepsGroup ? all : owner | (others & (group >> 3));
  try {
    setWholeMode(to, mode);
  } catch {
    // Ignore on filesystems without POSIX fchmod
  }
}

/**
 * Gives a new file, which nobody else can open yet, what the one has whose place it takes. What only its owner or the
 * administrator could give stays behind, but nobody gets more rights by that. What makes a program run as somebody else
 * is never given on.
 */
export function carryOver(from: number, to: number): void {
  give(from, to, fstatSync(from), false);
}

/**
 * Gives the copy of a file or a folder that goes to another disk all that this one has, also what is said of its content, every
 * right, and when it was read and changed. `st` is from before the copying, for which it can have been read and opened to its owner.
 */
export function carryWhole(from: number, to: number, st: BigIntStats): void {
  give(from, to, { uid: Number(st.uid), gid: Number(st.gid), mode: Number(st.mode) }, true);
  fileCalls()?.setTimes(to, st.atimeNs, st.mtimeNs);
}

/** Says of a new link when the one that it is a copy of was read and changed. `folder`: an opened one, for a name in it instead of a whole path. */
export function giveLinkTimes(name: string | Buffer, st: BigIntStats, folder = NO_FOLDER): void {
  fileCalls()?.setLinkTimes(folder, Buffer.concat([Buffer.from(name), Buffer.alloc(1)]), st.atimeNs, st.mtimeNs);
}

/** Says of a file or a folder that it was read and changed just now, as the system says it of what it makes. This process has a clock that is a little ahead of that. */
export function touch(path: string): void {
  fileCalls()?.touch(path);
}

const COPIED_AT_ONCE = 1024 * 1024;

/** Puts what is in one open file into another one that is empty. What takes no room in the first takes none in the other. */
export function* copyContent(from: number, to: number): Steps<void> {
  if (fileCalls()?.share(from, to)) return;
  const { size } = fstatSync(from);
  const piece = Buffer.allocUnsafe(Math.max(1, Math.min(COPIED_AT_ONCE, size)));
  for (const [begin, end] of partsOf(from)) {
    for (let [at, bytes] = [begin, 1]; at < end && bytes > 0; at += bytes) {
      const room = Math.min(piece.length, end - at);
      const now = (): void => {
        bytes = readSync(from, piece, 0, room, at);
        for (let put = 0; put < bytes;) put += writeSync(to, piece, put, bytes - put, at + put);
      };
      const aside = async (): Promise<void> => {
        bytes = await readAside(from, piece, 0, room, at);
        for (let put = 0; put < bytes;) put += await writeAside(to, piece, put, bytes - put, at + put);
      };
      // One piece takes no longer than to wait for it.
      if (size <= COPIED_AT_ONCE) now();
      else yield { now, aside };
    }
  }
  ftruncateSync(to, fstatSync(from).size);
}

type OnFile = (fd: number, piece: Buffer, from: number, length: number, at: number, then: (err: Error | null, bytes: number) => void) => void;
const aside = (act: OnFile) => (fd: number, piece: Buffer, from: number, length: number, at: number): Promise<number> => (
  new Promise((resolve, reject) => { act(fd, piece, from, length, at, (err, bytes) => (err ? reject(err) : resolve(bytes))); })
);
const [readAside, writeAside] = [aside(read), aside(write)];

/** The parts of a file that have something in them. Where the drive can't tell, it is all one part. */
function* partsOf(fd: number): Generator<readonly [from: number, to: number], void> {
  const calls = fileCalls();
  if (!calls || calls.nextHole(fd, 0) < 0) {
    yield [0, Infinity];
    return;
  }
  for (let from = calls.nextContent(fd, 0); from >= 0;) {
    const hole = calls.nextHole(fd, from);
    const to = hole > from ? hole : Infinity;
    yield [from, to];
    from = to === Infinity ? -1 : calls.nextContent(fd, to);
  }
}
