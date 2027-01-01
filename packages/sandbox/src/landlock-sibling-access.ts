import {
  closeSync, constants, fchmodSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, symlinkSync, unlinkSync,
  type BigIntStats,
} from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { unrefTimer } from '@goodvibes/contracts';
import { dlopen, FFIType, ptr } from 'bun:ffi';
import forArm64 from './beside-closed-arm64.so' with { type: 'file' };
import forX64 from './beside-closed-x64.so' with { type: 'file' };
import { carryWhole, onlyRights, setWholeMode, touch } from './file-metadata-copy.ts';
import { LIBRARIES } from './connection-checks.ts';
import { exchangePaths, renameIfFree } from './atomic-path-swap.ts';
import type { ClosedNames, LandlockRights } from './git-landlock-steps.ts';
import { GIVES_GROUP, makePipe, openPlace } from './folder-handle.ts';
import { bytesOf, DONE, errorNumber, isSame, lettersOf, listenIn, NO, PLACE, PLACE_OF_FILE, statOf, textOf, umaskHere } from './preload-ipc.ts';
import { type Lock, makeStore, storesOnOtherDisks } from './landlock-file-store.ts';
import { isInOneOf, isPathAtOrInside, isStrictlyInOneOf } from './paths.ts';
import { keptLibrary, libraryFor } from './preload-library.ts';
import { readProcesses, stillRunning, type SeenProcess } from './processes.ts';

/**
 * Landlock alone knows folders and no names. So where a folder has something closed in it, as a project has with the file that
 * `KUBECONFIG` names, a command can make, rename and delete nothing directly in it. What comes there after the command has
 * begun has no rights, so it can't be opened. And a folder with a closed one in it can't be listed, because then that one could
 * be listed as well.
 *
 * So all programs of such a command get a small library (`beside-closed.c`). When the system refuses one of these things, it
 * asks here (`preload-ipc.ts`), and it is done for the names that are open to the command, as with Bubblewrap. Each
 * folder on the way is opened from one on that Landlock was told about, without following a link, and what is closed is
 * closed here too. What the command wants to open is opened here, and handed over.
 *
 * A new file, folder or pipe comes from a store that the launcher fills before the command begins: these have rights already, and
 * keep them under any name. So the command does the rest without asking, and programs that load no library can use them too. When
 * the store is empty, it is made as it is anywhere, and opened here each time. A project on another disk gets a store there
 * (`landlock-file-store.ts`).
 *
 * For programs that load no library, a second process asks, but only where they are likely to need it (`placesSeenTo`).
 */

/** What the command may do. */
export interface RightsBeside extends LandlockRights {
  /** Folders with something closed in them that the command can only read otherwise. */
  readonly seen: ReadonlyMap<string, ClosedNames>;
  /** Folders above its own ones, such as `/`. It may only see what lies in them. */
  readonly above: ReadonlySet<string>;
  /** Where it starts. */
  readonly cwd: string;
  readonly home: string;
}

/**
 * Where programs that load no library are seen to when they start (`beside-watch.h`), from the folders with something closed in
 * them: in such a folder itself (`=`), and in the whole project (`+`) if it has one or lies in one. Not everywhere, because it
 * makes them slower.
 */
export function placesSeenTo(held: Iterable<string>, { cwd, home }: { readonly cwd: string; readonly home: string }): readonly string[] {
  const isAboveHome = (folder: string): boolean => isPathAtOrInside(home, folder);
  return [...new Set([...held].map((folder) => {
    if (!isAboveHome(folder) && isPathAtOrInside(cwd, folder)) return `+${folder}`;
    return !isAboveHome(cwd) && isPathAtOrInside(folder, cwd) ? `+${cwd}` : `=${folder}`;
  }))].sort();
}

/** Whether a program that starts in this folder is one of them. */
export const isSeenToIn = (folder: string, places: readonly string[]): boolean =>
  places.some((place) => (place.startsWith('+') ? isPathAtOrInside(folder, place.slice(1)) : folder === place.slice(1)));

/** What the command needs to be able to ask. */
export interface HelpBeside {
  readonly library: string;
  /** What `GV_BESIDE` says. */
  readonly text: string;
  readonly readable: readonly string[];
  readonly writable: readonly string[];
  /** What the launcher has to put into each store: it is quicker there, and nobody else waits for it. */
  readonly stores: readonly { readonly at: string; readonly files: number; readonly folders: number; readonly pipes: number }[];
}

/** What the two folders of a command for this are called: for the questions, and with the store. */
export const BESIDE = 'beside';
export const STORE = 'store';

/** What is in the store. The launcher gives them these letters and a number. */
const IN_STORE = { files: 48, folders: 32, pipes: 16 } as const;
type Kind = 'f' | 'd' | 'p';
/** These files are kept for programs, which can't be started without rights of their own. Every other file can be opened here. */
const FOR_PROGRAMS = 16;
/** As often is looked whether what commands have left running has ended. Nobody waits for that. */
const LOOKS_EVERY_MS = 2_000;

/** The library takes no longer text. */
const LONGEST_TEXT = 4000;

/** What was opened comes with this, and the answer comes after it. */
const HANDED = 254;

const WRITES = constants.O_WRONLY | constants.O_RDWR | constants.O_CREAT | constants.O_TRUNC;
/** Nothing is opened that the service would have to wait for. The library takes that away again. Linux has no other name for the last one here. */
const ALWAYS = (constants.O_NONBLOCK ?? 0) | (constants.O_NOCTTY ?? 0) | 0o2000000;
/** That has been seen to. */
const SEEN_TO = constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);

const FOLDER_TO_READ = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0) | ALWAYS;
/** What is moved from one folder to another before others get their turn. */
const MOVED_AT_ONCE = 100;

const failed = (name: 'EEXIST' | 'ENOENT' | 'ENOTDIR' | 'ENOTEMPTY' | 'EXDEV', errno: number): Error => Object.assign(new Error(name), { errno });
const isTaken = (): Error => failed('EEXIST', 17);

const withEnd = (letters: string): Buffer => bytesOf(`${letters}\0`);

interface Calls {
  /** Sends an answer to an open socket, and with it something open. */
  readonly send: (socket: number, answer: number, opened: number | undefined) => void;
  /** Whether a program has this file open to write to it. */
  readonly isWrittenTo: (fd: number) => boolean;
  readonly lock: Lock;
}

function callsOf(library: string): Calls {
  const { i32, i64_fast: i64, ptr: pointer } = FFIType;
  const { symbols } = dlopen(library, {
    socket: { args: [i32, i32, i32], returns: i32 },
    sendmsg: { args: [i32, pointer, i32], returns: i64 },
    fcntl: { args: [i32, i32, i32], returns: i32 },
    flock: { args: [i32, i32], returns: i32 },
  });
  // A local one that sends each answer as a whole, isn't given on, and never waits.
  const from = symbols.socket(1, 2 | 0o2000000 | 0o4000, 0);
  if (from < 0) throw new Error('there are no sockets');
  // All in one: what only another part of it points to would be gone after a while.
  const room = new ArrayBuffer(144);
  const [message, part, more, address, byte] = [
    new BigUint64Array(room, 0, 7), new BigUint64Array(room, 56, 2), new Int32Array(room, 72, 6), new Uint8Array(room, 96, 40), new Uint8Array(room, 136, 1),
  ];
  part.set([BigInt(ptr(byte)), 1n]);
  // `struct cmsghdr`, for one open file.
  more.set([20, 0, 1, 1]);
  message.set([BigInt(ptr(address)), 0n, BigInt(ptr(part)), 1n, BigInt(ptr(more))]);
  const [setSignal, setLease, reads, none, isIgnored] = [10, 1024, 0, 2, 23];
  return {
    send: (socket, answer, opened) => {
      const path = Buffer.from(`\x01\0/proc/self/fd/${socket}\0`);
      address.set(path);
      byte[0] = answer;
      more[4] = opened ?? 0;
      message[1] = BigInt(path.length);
      message[5] = opened === undefined ? 0n : BigInt(more.byteLength);
      symbols.sendmsg(from, message, 0x40 | 0x4000);
    },
    // Linux refuses this while somebody has it open. If somebody opens it just now, it sends a signal, which would end this process.
    isWrittenTo: (fd) => {
      if (symbols.fcntl(fd, setSignal, isIgnored) !== 0) return true;
      const isFree = symbols.fcntl(fd, setLease, reads) === 0;
      if (isFree) symbols.fcntl(fd, setLease, none);
      return !isFree;
    },
    lock: (fd, how) => symbols.flock(fd, how) === 0,
  };
}

let calls: Calls | null | undefined;

function loadCalls(): Calls | null {
  if (calls !== undefined) return calls;
  for (const library of LIBRARIES) {
    try {
      return (calls = callsOf(library));
    } catch {
      // Not the library of this system.
    }
  }
  return (calls = null);
}

/** An open folder. What is in a `given` one has the rights that Landlock was told about, and what is in a `made` one has none. */
interface Entered {
  readonly fd: number;
  readonly path: string;
  readonly rights: 'held' | 'seen' | 'given' | 'made';
  readonly close: () => void;
}

/** A name in such a folder. */
interface Place {
  readonly folder: Entered;
  readonly name: string;
  /** Its path from here. */
  readonly at: string;
  readonly closed: 'never' | 'later' | undefined;
}

interface Ended {
  readonly whenOver: () => void;
  /** What still ran of it when that was looked at. */
  running: readonly SeenProcess[];
}

/** The commands that have ended. What they have left running, as a server, can still ask. */
const ended = new Map<BesideClosed, Ended>();
let isLooking = false;

function lookLater(): void {
  if (isLooking || ended.size === 0) return;
  isLooking = true;
  unrefTimer(setTimeout(() => {
    void lookAtEnded().finally(() => {
      isLooking = false;
      lookLater();
    });
  }, LOOKS_EVERY_MS));
}

async function lookAtEnded(): Promise<void> {
  const all = [...ended];
  await Promise.all(all.map(async ([, one]) => { one.running = await stillRunning(one.running); }));
  const unsure = all.filter(([, { running }]) => running.length === 0);
  if (unsure.length === 0) return;
  // One can have started another before it has ended.
  const seen = await readProcesses().catch(() => []);
  for (const [questions, one] of unsure) {
    one.running = seen.filter(({ variables }) => variables.includes(questions.asked));
    if (one.running.length > 0 || !ended.delete(questions)) continue;
    questions.close();
    one.whenOver();
  }
}

/** Files, folders and pipes that have their rights and wait for a name, all on one disk. */
interface Store {
  readonly at: string;
  readonly fd: number;
  readonly disk: string;
  readonly left: Record<Kind, string[]>;
  /** Takes it away, if nobody else does. */
  readonly end?: (() => void) | undefined;
}
/** One of them. */
interface Next {
  readonly store: Store;
  readonly own: string;
  readonly path: string;
  readonly id: string;
}

/** The same disk can be mounted twice, and nothing can be moved from one mount to the other. */
const diskOf = (fd: number): string => `${fstatSync(fd).dev} ${/^mnt_id:.*/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'))?.[0]}`;

function openStore(at: string, end?: () => void): Store {
  const names = (kind: Kind, count: number): string[] => Array.from({ length: count }, (_, i) => `${kind}${i}`);
  const fd = openSync(at, PLACE);
  return { at, fd, disk: diskOf(fd), left: { f: names('f', IN_STORE.files), d: names('d', IN_STORE.folders), p: names('p', IN_STORE.pipes) }, end };
}

/** The questions of the programs of one command. */
export class BesideClosed {
  /** What stands in the variables of each of them, letter by letter. */
  readonly asked: string;
  isOver = false;
  private here: number | undefined;
  private readonly stores: readonly Store[];
  /** The folders that are about names. */
  private readonly known: ReadonlySet<string>;
  /** Those of them that have been opened. */
  private readonly opened = new Map<string, number>();
  /** Files and folders that keep their rights wherever they go, and folders that were made here without any. */
  private readonly keeping = new Set<string>();
  private readonly made = new Set<string>();
  private readonly ignoring = new Map<string, boolean>();
  private readonly stop: () => void;

  /** `repositories`: Git folders, which others look after. `dir`: the folder of the command. */
  private constructor(
    dir: string,
    private readonly rights: RightsBeside,
    private readonly repositories: ReadonlySet<string>,
    known: ReadonlySet<string>,
    tops: readonly string[],
    private readonly calls: Calls,
  ) {
    this.known = known;
    this.asked = `\n${lettersOf(join(dir, BESIDE))}\n`;
    for (const name of [BESIDE, STORE]) mkdirSync(join(dir, name), { mode: 0o700 });
    this.stop = listenIn(join(dir, BESIDE), (name, question) => void this.answer(name, question));
    this.here = openSync(join(dir, BESIDE), PLACE);
    const { dev } = lstatSync(join(dir, STORE));
    const isUsed = tops.some((top) => Number(statOf(lettersOf(top))?.dev) === dev);
    const others = storesOnOtherDisks([...rights.held.keys()].filter((folder) => known.has(folder)), [dir]);
    this.stores = [
      ...(isUsed ? [openStore(join(dir, STORE))] : []),
      ...others.flatMap((place) => {
        const made = makeStore(place, calls.lock);
        return made ? [openStore(made.at, made.end)] : [];
      }),
    ];
  }

  /**
   * `gits` are the folders with a `git` of the command, as they come first on `PATH`. A Git that is called by its full path
   * starts that one instead. Null where there is nothing to ask about, or no program can load the library.
   */
  static begin(
    home: string, dir: string, rights: RightsBeside, repositories: ReadonlySet<string>, gits: readonly string[],
  ): { readonly questions: BesideClosed; readonly help: HelpBeside } | null {
    const known = new Set([...rights.held.keys(), ...rights.seen.keys()].filter((folder) => !isInOneOf(folder, repositories)));
    const tops = [...known].filter((folder) => !isStrictlyInOneOf(folder, known) && !folder.includes('\n'));
    if (tops.length === 0) return null;
    const library = keptLibrary(home, 'beside-closed', libraryFor(forX64, forArm64));
    const calls = library === null ? null : loadCalls();
    if (library === null || calls === null) return null;
    let text = `${library}\n${gits.join(':')}\n${join(dir, BESIDE)}`;
    const above = [...rights.above].filter((folder) => !known.has(folder) && !folder.includes('\n')).map((folder) => (folder === '/' ? folder : `${folder}/`));
    const places = placesSeenTo([...rights.held.keys()].filter((folder) => known.has(folder)), rights).filter((place) => !place.includes('\n'));
    for (const top of [...tops, ...above, ...places]) if (Buffer.byteLength(text) + Buffer.byteLength(top) < LONGEST_TEXT) text += `\n${top}`;
    const questions = new BesideClosed(dir, rights, repositories, known, tops, calls);
    return {
      questions,
      help: {
        library,
        text,
        readable: [dirname(library)],
        writable: [join(dir, BESIDE)],
        stores: questions.stores.map(({ at }) => ({ at, ...IN_STORE })),
      },
    };
  }

  private async answer(name: string, question: readonly string[]): Promise<void> {
    let answer = NO;
    let opened: number | undefined;
    try {
      const done = await this.act(question);
      if (done !== null) answer = DONE;
      if (typeof done === 'number') opened = done;
    } catch (err) {
      answer = errorNumber(err);
    }
    try {
      if (this.here === undefined) return;
      const socket = openSync(`/proc/self/fd/${this.here}/${name}`, PLACE_OF_FILE);
      try {
        if (!fstatSync(socket).isSocket()) return;
        // The program may start the file at once, and Linux starts none that somebody still has open for writing.
        if (opened !== undefined && (Number(question[1]) & (constants.O_WRONLY | constants.O_RDWR)) !== 0) {
          this.calls.send(socket, HANDED, opened);
          const own = opened;
          opened = undefined;
          closeSync(own);
        }
        this.calls.send(socket, answer, opened);
      } finally {
        closeSync(socket);
      }
    } catch {
      // Nobody waits for it any more.
    } finally {
      if (opened !== undefined) closeSync(opened);
    }
  }

  /** What was opened, `true` if there is nothing to hand over, or null if that isn't done here. Throws what the system says. */
  private act([what = '', flagsText = '', modeText = '', umaskText = '', first = '', second = '']: readonly string[]): number | true | null | Promise<true | null> {
    const [flags, mode, umask] = [Number(flagsText), Number(modeText) & 0o7777, Number(umaskText) & 0o777];
    if (what === 'open') return this.open(first, flags, mode, umask);
    const places: Place[] = [];
    const at = (path: string): Place | null => {
      const place = this.placeOf(path);
      if (place) places.push(place);
      return place && place.folder.rights !== 'seen' ? place : null;
    };
    const close = (): void => {
      for (const { folder } of places) folder.close();
    };
    let later: Promise<true | null> | undefined;
    try {
      const place = at(first);
      if (!place || (place.closed && !(place.closed === 'later' && (what === 'folder' || what === 'rmdir')))) return null;
      switch (what) {
        case 'folder':
          return this.makeFolder(place, mode & 0o1777, umask);
        case 'unlink':
        case 'rmdir': {
          const old = statOf(place.at);
          if (what === 'rmdir') rmdirSync(bytesOf(place.at));
          else unlinkSync(bytesOf(place.at));
          this.forget(old);
          return true;
        }
        case 'symlink':
          symlinkSync(bytesOf(second), bytesOf(place.at));
          return true;
        case 'node':
          return this.makeNode(place, mode, Number(modeText) & 0o170000, umask);
        case 'socket':
          return this.nameSocket(place, second);
        case 'start':
          return (later = this.makeStartable(place));
        case 'link':
        case 'rename': {
          const to = at(second);
          if (!to || to.closed) return null;
          if (what === 'rename') {
            const from = statOf(place.at);
            if (!from) throw failed('ENOENT', 2);
            // What the command may do in such a folder comes from the one it lies in, and would stay behind there.
            const isMoved = from.isDirectory() && place.folder.rights === 'given' && to.folder.rights !== 'given' && (flags & ~ONLY_IF_FREE) === 0;
            if (isMoved) return (later = this.moveFolder(place, from, to, flags));
            return this.rename(place, from, to, flags);
          }
          linkSync(bytesOf(place.at), bytesOf(to.at));
          return true;
        }
        default:
          return null;
      }
    } finally {
      if (later) void later.catch(() => {}).then(close);
      else close();
    }
  }

  /**
   * The folder at this path, opened step by step. Null if the command has no business there. In a folder that is known, what is
   * closed is only gone through on the way to another one that is known.
   */
  private enter(letters: string): Entered | null {
    const names: string[] = [];
    let at = letters;
    for (let path = textOf(at); !this.known.has(path) && !this.rights.writable.has(path); path = textOf(at)) {
      const cut = at.lastIndexOf('/');
      if (cut <= 0) return null;
      names.unshift(at.slice(cut + 1));
      at = at.slice(0, cut);
    }
    let path = textOf(at);
    const rightsOfKnown = (): Entered['rights'] => (this.rights.held.has(path) ? 'held' : 'seen');
    const isKept = this.known.has(path);
    const root = isKept ? this.openKnown(path) : openHere(path);
    let fd = root;
    const close = (): void => {
      if (fd !== root || !isKept) closeSync(fd);
    };
    try {
      let rights: Entered['rights'] = isKept ? rightsOfKnown() : this.made.has(idOf(fstatSync(fd, { bigint: true }))) ? 'made' : 'given';
      for (const name of names) {
        const child = join(path, textOf(name));
        const isKnown = this.known.has(child);
        if (!isName(name) || (!isKnown && this.closedAs(path, fd, name)) || this.repositories.has(child)) {
          close();
          return null;
        }
        const next = openSync(bytesOf(`/proc/self/fd/${fd}/${name}`), PLACE);
        close();
        [path, fd] = [child, next];
        if (isKnown) rights = rightsOfKnown();
        // It wasn't there when the command began, or not by this name.
        else if (rights === 'held' || rights === 'made') rights = this.keeping.has(idOf(fstatSync(fd, { bigint: true }))) ? 'given' : 'made';
      }
      return { fd, path, rights, close };
    } catch (err) {
      close();
      throw err;
    }
  }

  private placeOf(letters: string): Place | null {
    const cut = letters.lastIndexOf('/');
    const name = letters.slice(cut + 1);
    if (!letters.startsWith('/') || !isName(name) || isInOneOf(textOf(letters), this.repositories)) return null;
    const folder = this.enter(letters.slice(0, cut));
    return folder && { folder, name, at: `/proc/self/fd/${folder.fd}/${name}`, closed: this.closedAs(folder.path, folder.fd, name) };
  }

  /** One that Landlock was told about, as long as it is where it was then. */
  private openKnown(path: string): number {
    const known = this.opened.get(path);
    if (known !== undefined) {
      if (readlinkSync(`/proc/self/fd/${known}`) === path) return known;
      closeSync(known);
      this.opened.delete(path);
    }
    const fd = openHere(path);
    this.opened.set(path, fd);
    return fd;
  }

  private closedAs(folder: string, fd: number, name: string): 'never' | 'later' | undefined {
    const names = this.rights.held.get(folder) ?? this.rights.seen.get(folder);
    const text = textOf(name);
    if (!names || names.has(text)) return names?.get(text);
    const same = plain(text);
    const [, kind] = [...names].find(([closed]) => plain(closed) === same) ?? [];
    return kind && this.ignoresCase(folder, fd) ? kind : undefined;
  }

  /** Whether two names that differ only in their letters' case are the same one there. */
  private ignoresCase(folder: string, fd: number): boolean {
    const known = this.ignoring.get(folder);
    if (known !== undefined) return known;
    const at = `/proc/self/fd/${fd}`;
    const other = (name: string): string => (name === name.toUpperCase() ? name.toLowerCase() : name.toUpperCase());
    const one = readdirSync(at).find((name) => /^[!-~]*[a-z][!-~]*$/i.test(name));
    // Nobody can tell without one.
    const answer = one === undefined || isSame(statOf(`${at}/${one}`), statOf(`${at}/${other(one)}`));
    this.ignoring.set(folder, answer);
    return answer;
  }

  private open(path: string, flags: number, mode: number, umask: number): number | null {
    const isRead = (flags & WRITES) === 0;
    if (this.known.has(textOf(path))) {
      if (!isRead) return null;
      const folder = this.enter(path);
      try {
        return folder && openSync(`/proc/self/fd/${folder.fd}`, constants.O_DIRECTORY | ALWAYS);
      } finally {
        folder?.close();
      }
    }
    if (this.rights.above.has(textOf(path))) {
      if (!isRead) return null;
      const folder = openHere(path);
      try {
        return openSync(`/proc/self/fd/${folder}`, constants.O_DIRECTORY | ALWAYS);
      } finally {
        closeSync(folder);
      }
    }
    const place = this.placeOf(path);
    if (!place) return null;
    try {
      if (place.closed || (!isRead && place.folder.rights === 'seen')) return null;
      const isNew = (flags & constants.O_CREAT) !== 0;
      try {
        if (isNew && !statOf(place.at)) return this.makeFile(place, flags, mode, umask);
      } catch (err) {
        // It has come just now.
        if (errorNumber(err) !== isTakenNumber || (flags & constants.O_EXCL) !== 0) throw err;
      }
      if (isNew && (flags & constants.O_EXCL) !== 0) throw isTaken();
      const what = openSync(bytesOf(place.at), PLACE_OF_FILE);
      try {
        const st = fstatSync(what);
        return st.isFile() || (st.isDirectory() && isRead) ? openSync(`/proc/self/fd/${what}`, (flags & ~SEEN_TO) | ALWAYS) : null;
      } finally {
        closeSync(what);
      }
    } finally {
      place.folder.close();
    }
  }

  /** What comes next in the store on this disk. None once it is empty, or if the launcher could not fill it. */
  private next(kind: Kind, disk: string, isProgram = false): Next | undefined {
    const store = this.stores.find((one) => one.disk === disk);
    const [own] = store?.left[kind] ?? [];
    if (this.isOver || store === undefined || own === undefined || (kind === 'f' && !isProgram && store.left.f.length <= FOR_PROGRAMS)) return undefined;
    const path = `/proc/self/fd/${store.fd}/${own}`;
    const st = statOf(path);
    if (st) return { store, own, path, id: idOf(st) };
    store.left[kind].length = 0;
    return undefined;
  }

  /** The same for something that is made in this folder. */
  private nextIn(folder: Entered, kind: Kind, mode: number): Next | undefined {
    return folder.rights === 'given' || this.stores.length === 0 ? undefined : this.next(kind, diskOf(folder.fd), isStartable(mode));
  }

  /**
   * Gives something from the store a name, with these permissions. False where there is nothing left of it, or it can't go
   * there. What is new in some folders gets a group or rights from them, and where Landlock knows the folder, it has all it needs.
   */
  private take(kind: Kind, { folder, name, at }: Place, mode: number, next = this.nextIn(folder, kind, mode)): boolean {
    if (!next) return false;
    const { store, own, path, id } = next;
    const above = onlyRights(`/proc/self/fd/${folder.fd}/.`);
    if (!above || (above.mode & GIVES_GROUP) !== 0) return false;
    setWholeMode(path, mode);
    touch(path);
    if (renameIfFree(store.fd, withEnd(own), folder.fd, withEnd(name))) {
      store.left[kind].shift();
      this.keeping.add(id);
      return true;
    }
    setWholeMode(path, kind === 'd' ? 0o700 : 0o600);
    if (statOf(at)) throw isTaken();
    return false;
  }

  private makeFile(place: Place, flags: number, mode: number, umask: number): number {
    const how = (flags & ~(SEEN_TO | constants.O_TRUNC)) | ALWAYS;
    const rights = mode & ~umask & 0o777;
    const next = this.nextIn(place.folder, 'f', rights);
    const own = next && openSync(next.path, how);
    try {
      // It is open already, because these permissions need not let its owner write to it.
      if (own !== undefined && this.take('f', place, rights, next)) return own;
    } catch (err) {
      if (own !== undefined) closeSync(own);
      throw err;
    }
    if (own !== undefined) closeSync(own);
    const fd = openSync(bytesOf(place.at), how | SEEN_TO, mode & 0o777);
    if (umask !== umaskHere() && !this.givesRights(place.folder)) fchmodSync(fd, rights);
    return fd;
  }

  private makeFolder(place: Place, mode: number, umask: number): true {
    if (statOf(place.at)) throw isTaken();
    if (!place.closed && this.take('d', place, mode & ~umask)) return true;
    mkdirSync(bytesOf(place.at), { mode });
    const fd = openSync(bytesOf(place.at), PLACE);
    try {
      if ((umask !== umaskHere() || mode > 0o777) && !this.givesRights(place.folder)) setWholeMode(`/proc/self/fd/${fd}`, mode & ~umask);
      if (place.folder.rights !== 'given') this.made.add(idOf(fstatSync(fd, { bigint: true })));
    } finally {
      closeSync(fd);
    }
    return true;
  }

  /** Whether new files in a folder get rights from it, instead of those that the program wants. */
  private givesRights({ fd }: Entered): boolean {
    const above = onlyRights(`/proc/self/fd/${fd}/.`);
    return above === undefined || above === null || (above.mode & GIVES_GROUP) !== 0;
  }

  private makeNode(place: Place, mode: number, kind: number, umask: number): true | null {
    if (statOf(place.at)) throw isTaken();
    if (kind === 0 || kind === constants.S_IFREG) {
      closeSync(this.makeFile(place, constants.O_WRONLY, mode, umask));
      return true;
    }
    if (kind !== constants.S_IFIFO) return null;
    if (this.take('p', place, mode & ~umask & 0o777)) return true;
    makePipe(bytesOf(place.at));
    const pipe = openSync(bytesOf(place.at), PLACE_OF_FILE);
    try {
      setWholeMode(`/proc/self/fd/${pipe}`, mode & ~umask & 0o777);
    } finally {
      closeSync(pipe);
    }
    return true;
  }

  /**
   * A folder from the store takes the name, or an empty one there that has rights, and gets all that is in the other one. Where
   * that can't be, everything in it is asked for, as in a new one when there is nothing left in the store.
   */
  private async moveFolder(from: Place, what: BigIntStats, to: Place, flags: number): Promise<true | null> {
    const old = statOf(to.at);
    if (old && flags === ONLY_IF_FREE) throw isTaken();
    if (old && !old.isDirectory()) throw failed('ENOTDIR', 20);
    if (old && readdirSync(bytesOf(to.at)).length > 0) throw failed('ENOTEMPTY', 39);
    if ((what.mode & 0o700n) !== 0o700n) return this.rename(from, what, to, flags);
    const source = openSync(bytesOf(from.at), FOLDER_TO_READ);
    let made: number | undefined;
    try {
      if (diskOf(source) !== diskOf(to.folder.fd)) throw failed('EXDEV', 18);
      if (!(old ? this.hasRights(to, old) : this.take('d', to, 0o700))) return this.rename(from, what, to, flags);
      made = openSync(bytesOf(to.at), FOLDER_TO_READ);
      const moved: Buffer[] = [];
      try {
        carryWhole(source, made, what);
        while (!isRemoved(from.at)) {
          for (const name of readdirSync(`/proc/self/fd/${source}`, 'latin1')) {
            const text = withEnd(name);
            if (renameIfFree(source, text, made, text)) moved.push(text);
            else if (statOf(`/proc/self/fd/${source}/${name}`)) throw failed('EXDEV', 18);
            if (moved.length % MOVED_AT_ONCE === 0) await new Promise((resolve) => { setImmediate(resolve); });
          }
        }
      } catch {
        // One of the folders in it that is closed to its owner can't go to another folder.
        for (const text of moved) renameIfFree(made, text, source, text);
        if (!old && isRemoved(to.at)) this.forget(fstatSync(made, { bigint: true }));
        return this.rename(from, what, to, flags);
      }
      // Its content has just changed, which is not what a program finds that has moved it.
      carryWhole(source, made, what);
      return true;
    } finally {
      closeSync(source);
      if (made !== undefined) closeSync(made);
    }
  }

  /** Whether the command can do everything in this folder, which lies in one that has something closed in it. */
  private hasRights({ folder, name }: Place, what: BigIntStats): boolean {
    const id = idOf(what);
    return this.keeping.has(id) || (folder.rights === 'held' && this.rights.writable.has(join(folder.path, textOf(name))) && !this.made.has(id));
  }

  private rename(from: Place, what: BigIntStats, to: Place, flags: number): true | null {
    if (this.hasRights(from, what)) this.keeping.add(idOf(what));
    if (flags === 0) {
      const old = statOf(to.at);
      renameSync(bytesOf(from.at), bytesOf(to.at));
      if (!isSame(old, what)) this.forget(old);
    } else if (flags === ONLY_IF_FREE) {
      if (renameIfFree(from.folder.fd, withEnd(from.name), to.folder.fd, withEnd(to.name))) return true;
      if (statOf(to.at)) throw isTaken();
      return null;
    } else if (flags === BOTH_WAYS) return exchangePaths(bytesOf(from.at), bytesOf(to.at)) || null;
    else return null;
    return true;
  }

  /** Once it has lost its last name, something else can get its number. */
  private forget(gone: BigIntStats | undefined): void {
    if (!gone || (gone.nlink > 1n && !gone.isDirectory())) return;
    this.keeping.delete(idOf(gone));
    this.made.delete(idOf(gone));
  }

  /** The socket has its name in the folder for the questions so far. */
  private nameSocket(to: Place, name: string): true | null {
    if (this.here === undefined || !isName(name) || !statOf(`/proc/self/fd/${this.here}/${name}`)?.isSocket()) return null;
    if (renameIfFree(this.here, withEnd(name), to.folder.fd, withEnd(to.name))) return true;
    if (statOf(to.at)) throw isTaken();
    return null;
  }

  /** The system asks the file itself whether it may be started. So a copy of it, in a file from the store, takes its place. */
  private async makeStartable(place: Place): Promise<true | null> {
    const from = openSync(bytesOf(place.at), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | ALWAYS);
    let unused: string | undefined;
    try {
      const st = fstatSync(from, { bigint: true });
      // It has had its rights just now, for another program.
      if (this.keeping.has(idOf(st))) return true;
      if (!st.isFile() || (st.mode & 0o111n) === 0n || st.nlink !== 1n || this.calls.isWrittenTo(from)) return null;
      const next = this.next('f', diskOf(from), true);
      if (!next) return null;
      next.store.left.f.shift();
      unused = next.path;
      await copyFile(`/proc/self/fd/${from}`, next.path, constants.COPYFILE_FICLONE);
      const to = openSync(next.path, constants.O_RDWR | ALWAYS);
      try {
        carryWhole(from, to, st);
      } finally {
        closeSync(to);
      }
      // The command can have ended meanwhile, or another program has changed the file or replaced it.
      if (this.isOver) return null;
      const [now, there] = [fstatSync(from, { bigint: true }), statOf(place.at)];
      if (there && !isSame(there, st)) return this.keeping.has(idOf(there)) || null;
      if (!there || now.mtimeNs !== st.mtimeNs || now.size !== st.size || this.calls.isWrittenTo(from)) return null;
      renameSync(next.path, bytesOf(place.at));
      this.keeping.add(next.id);
      unused = undefined;
      return true;
    } finally {
      closeSync(from);
      if (unused !== undefined && !this.isOver) unlinkSync(unused);
    }
  }

  /** Once the command has ended. `whenOver` comes later, when nothing runs any more that could ask. */
  finish(whenOver: () => void): void {
    ended.set(this, { whenOver, running: [] });
    // One can lie in a project, where it is seen.
    if (this.stores.some(({ end }) => end)) void lookAtEnded();
    lookLater();
  }

  close(): void {
    this.isOver = true;
    this.stop();
    for (const fd of [...this.opened.values(), this.here, ...this.stores.map((store) => store.fd)]) if (fd !== undefined) closeSync(fd);
    for (const { end } of this.stores) end?.();
    this.opened.clear();
    this.here = undefined;
  }
}

const isStartable = (mode: number): boolean => (mode & 0o111) !== 0;

const isTakenNumber = 17;
/** `RENAME_NOREPLACE` and `RENAME_EXCHANGE`. */
const ONLY_IF_FREE = 1;
const BOTH_WAYS = 2;

const isName = (name: string): boolean => name !== '' && name !== '.' && name !== '..';
const plain = (name: string): string => name.normalize('NFKD').toLowerCase();

const idOf = ({ dev, ino }: BigIntStats): string => `${dev}:${ino}`;

/** Removes a folder. False if there is something in it. */
function isRemoved(letters: string): boolean {
  try {
    rmdirSync(bytesOf(letters));
    return true;
  } catch (err) {
    if (errorNumber(err) === 39) return false;
    throw err;
  }
}

function openHere(path: string): number {
  if (!lstatSync(path, { throwIfNoEntry: false })) throw failed('ENOENT', 2);
  return openPlace(path);
}
