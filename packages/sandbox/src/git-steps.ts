import {
  closeSync, constants, fchmodSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, renameSync, rmdirSync, rmSync, symlinkSync,
  unlinkSync, writeFileSync, writeSync, type BigIntStats,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { runBackendSyncProbe } from './backends.ts';
import forArm64 from './git-steps-arm64.so' with { type: 'file' };
import forX64 from './git-steps-x64.so' with { type: 'file' };
import { makePipe, openPlace } from './held-folder.ts';
import { Pace } from './pace.ts';
import { isPathAtOrInside } from './paths.ts';
import { isPreloaded, libraryFor } from './preloaded.ts';

/**
 * Landlock alone knows folders and no names. Where something in a folder is closed, such as `.git` in the top folder of a
 * repository, a command can't make, rename or delete anything directly in that folder. A Git that switches to another branch
 * would stop there, halfway.
 *
 * So the Gits of a command that change files get a small library (`git-steps.c`). When the system refuses to make, rename or
 * delete something, it asks here, by a named pipe, because such a command may have no sockets before Linux 7. What is asked
 * for is done for the names that are open to the command, as with Bubblewrap. The command can ask as well, so nothing is
 * taken for granted about a question: it can only be about the files of its own repositories, each folder on the way is opened
 * from the top one without following a link, and what is closed is closed here too.
 *
 * The same goes for the folder `worktrees` of a repository, where the one of another session's worktree is closed: a new
 * worktree is made there step by step. And when Git cleans a repository, it works with a few files directly in its folder.
 *
 * A Git without shared libraries loads none. The same file is a program for it, which starts that Git and sees its calls
 * (`git-steps-watch.h`). That makes each of them slower, so it is only for those that need it.
 */

/** Which names are closed in a folder that can't be opened to a command as a whole: `later` is a folder that is missing, in which something is. */
export type ClosedNames = ReadonlyMap<string, 'never' | 'later'>;

/** What a command with Landlock may change: all in the `writable` places, and in the folders that are `held` what isn't closed. */
export interface LandlockRights {
  readonly held: ReadonlyMap<string, ClosedNames>;
  readonly writable: ReadonlySet<string>;
}

/** What the folder of a command for this is called. */
export const STEPS = 'steps';
/** Names that folder to the library. A Git that changes files has it in any case. */
export const STEPS_VARIABLE = 'GV_STEPS';
/** In the `git` that comes before the real one: the library, where that has to start the real one. */
export const BY_VARIABLE = 'gv_by';
/** The named pipe for the questions. */
const QUESTIONS = 'ask';
/** The answers besides the errors of the system. */
const [DONE, NO] = [0, 255];
/** No question is longer, so that nothing gets in between. */
const LONGEST_QUESTION = 4096;
/** Something stands between any two questions that is in none of them. */
const BETWEEN = Buffer.from([0, 0]);

/** A handle on the place of a folder. Node has no name for the first one. */
const PLACE = 0o10000000 | constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0);

/** Paths are bytes, and need not be text. Here each byte is a letter. */
const bytesOf = (path: string): Buffer => Buffer.from(path, 'latin1');
const lettersOf = (path: string): string => Buffer.from(path).toString('latin1');
/** As everything else names it. */
const textOf = (letters: string): string => bytesOf(letters).toString();

const statOf = (path: string): BigIntStats | undefined => lstatSync(bytesOf(path), { bigint: true, throwIfNoEntry: false });

const quoted = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

const isSame = (a: BigIntStats | undefined, b: BigIntStats | undefined): boolean => a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino;

const errorNumber = (err: unknown): number => {
  const number = err instanceof Error && 'errno' in err && typeof err.errno === 'number' ? Math.abs(err.errno) : NO;
  return number > DONE && number < NO ? number : NO;
};

/** The permissions that new files of GoodVibes don't get. Asking the system for them any other way would take them away for a moment. */
let ownUmask: number | undefined;
const umaskHere = (): number => ownUmask ??= Number.parseInt(/^Umask:\s*([0-7]+)/m.exec(readFileSync('/proc/self/status', 'latin1'))?.[1] ?? '22', 8);

/** A folder that a question can be about. */
interface Top {
  readonly path: string;
  readonly letters: string;
  readonly fd: number;
  readonly ignoresCase: boolean;
  /** The folder of its repository. */
  readonly real: string;
  /** The top one of a worktree, the one in which a repository keeps what belongs to each worktree, or that of the repository itself. */
  readonly kind: 'files' | 'worktrees' | 'repository';
}

/** Where a command may change something: a folder that is open, and the name in it. */
interface Place {
  readonly at: string;
  readonly path: string;
  readonly top: Top;
  /** In the folder of a worktree that the command can't change. */
  readonly isOfAnother: boolean;
  readonly close: () => void;
}

/**
 * What Git changes for a worktree from another one: its `HEAD` when a branch gets another name, and its history when old entries
 * go. It locks each file for that with a new one, which then takes its place. And `git worktree lock` says in a file why the
 * worktree stays. `inside` is the path in the folder of that worktree.
 */
function isUpkeep(inside: string, what: string, isTo: boolean): boolean {
  const isHistory = /^(?:logs|refs)\//.test(inside);
  const isLock = inside === 'HEAD.lock' || (isHistory && inside.endsWith('.lock'));
  if (what === 'new' || what === 'file' || what === 'there') return isHistory || isLock || inside === 'locked';
  if (what === 'rename' && isTo) return !isLock && (isHistory || inside === 'HEAD');
  return isLock ? what === 'unlink' || what === 'rename' : what === 'unlink' && inside === 'locked';
}

/** What Git changes directly in the folder of a repository when it cleans it. What it checks out is only locked for that. */
function isCleaning(name: string, what: string, isTo: boolean): boolean {
  const isNew = /^(?:(?:HEAD|gc\.pid|gc\.log|packed-refs|shallow)\.lock|packed-refs\.new)$/.test(name);
  if (what === 'new' || what === 'file') return isNew;
  const isFile = /^(?:gc\.pid|gc\.log|packed-refs|shallow)$/.test(name);
  return what === 'unlink' ? isNew || (isFile && name !== 'packed-refs') : what === 'rename' && (isTo ? isFile : isNew && name !== 'HEAD.lock');
}

/** These clean a repository. */
const CLEANS: readonly string[] = ['gc', 'maintenance', 'prune', 'reflog', 'repack'];

/** These make, rename or delete files that are checked out. */
const CHANGES_FILES: ReadonlySet<string> = new Set([
  'am', 'apply', 'bisect', 'checkout', 'checkout-index', 'cherry-pick', 'clean', 'merge', 'mergetool', 'mv', 'pull', 'read-tree', 'rebase', 'reset', 'restore', 'revert', 'rm', 'sparse-checkout', 'stash',
  'switch', 'worktree',
]);

/** By other names for the same, which the library doesn't stand before. */
const PAST_IT = new Set(['openat', 'openat64', '__openat_2', '__openat64_2', 'creat', 'creat64', 'unlinkat', 'mkdirat', 'symlinkat', 'renameat', 'renameat2', 'syscall', 'posix_spawn', 'posix_spawnp']);

/** Files that Git makes in the top folder for a program of the person that joins two versions, and deletes after it. */
const FOR_MERGE_PROGRAMS = /^\.merge_file_\w{6}$/;

/** What a program for Linux takes from its libraries. Null if it doesn't say. */
function takenBy(fd: number): readonly string[] | null {
  const read = (from: number, length: number): Buffer => {
    const part = Buffer.alloc(length);
    if (readSync(fd, part, 0, length, from) !== length) throw new Error('it ends too early');
    return part;
  };
  const size = fstatSync(fd).size;
  const head = read(0, 64);
  // Only the kinds with 64 bits and the lowest byte first are of use here.
  if (head.readUInt32BE(0) !== 0x7f454c46 || head[4] !== 2 || head[5] !== 1) return null;
  const [from, each, count] = [Number(head.readBigUInt64LE(40)), head.readUInt16LE(58), head.readUInt16LE(60)];
  if (each !== 64 || count === 0) return null;
  const sections = read(from, each * count);
  const section = (i: number): Buffer => sections.subarray(i * each, (i + 1) * each);
  const piece = (header: Buffer): Buffer => {
    const length = Number(header.readBigUInt64LE(32));
    if (length > size) throw new Error('it is broken');
    return read(Number(header.readBigUInt64LE(24)), length);
  };
  for (let i = 0; i < count; i += 1) {
    const header = section(i);
    if (header.readUInt32LE(4) !== 11) continue;
    const [symbols, names] = [piece(header), piece(section(header.readUInt32LE(40)))];
    const taken: string[] = [];
    for (let at = 24; at + 24 <= symbols.length; at += 24) {
      const start = symbols.readUInt32LE(at);
      // Those that belong to no part of the program itself come from elsewhere.
      if (symbols.readUInt16LE(at + 6) === 0) taken.push(names.toString('latin1', start, names.indexOf(0, start)));
    }
    return taken;
  }
  return null;
}

/** Whether a program changes files only in ways that the library stands before, for each that has been looked at. */
const looked = new Map<string, boolean>();

function canBeHelped(program: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(program, constants.O_RDONLY);
    const { dev, ino, size, mtimeNs } = fstatSync(fd, { bigint: true });
    const key = `${dev}:${ino}:${size}:${mtimeNs}`;
    let answer = looked.get(key);
    if (answer === undefined) {
      const taken = takenBy(fd);
      looked.set(key, answer = taken !== null && taken.includes('unlink') && !taken.some((name) => PAST_IT.has(name)));
    }
    return answer;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Whether the library, started as a program (`git-steps-watch.h`), may see the calls of a Git that doesn't load it. By its path. */
const watching = new Map<string, boolean>();

function canWatch(library: string): boolean {
  let answer = watching.get(library);
  if (answer === undefined) {
    try {
      // Without a Git, that is all it says.
      answer = runBackendSyncProbe([library], { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0;
    } catch {
      answer = false;
    }
    watching.set(library, answer);
  }
  return answer;
}

/** Whether the calls of this process are seen by the library. */
function isWatched(pid: number, library: string): boolean {
  const by = /^TracerPid:\s*(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, 'latin1'))?.[1] ?? '0';
  return by !== '0' && readlinkSync(`/proc/${by}/exe`) === library;
}

/** Puts the library into the first of these folders that it can be loaded from. Null if there is none. */
export function writeStepsLibrary(folders: readonly string[]): string | null {
  const library = libraryFor(forX64, forArm64);
  if (library === null) return null;
  for (const folder of folders) {
    const path = join(folder, 'git-steps.so');
    try {
      writeFileSync(path, readFileSync(library), { mode: 0o700 });
      if (isPreloaded(path)) return path;
    } catch {
      // The next one.
    }
  }
  return null;
}

/** `real` is the folder of a repository, and `top` one with its files. `hasOthers`: not everything in its folder with worktrees is open to the command. */
export interface RepositoryForSteps {
  readonly real: string;
  readonly top: string;
  readonly hasOthers: boolean;
}

/** The questions of the Gits of one command. */
export class GitSteps {
  /** With the pipes for questions and answers. The command can do with it what it wants. */
  readonly folder: string;
  /** What the Gits load. Null if they can't. */
  library: string | null = null;
  /** The programs that load it, by the paths that a command finds them at. */
  private loading: readonly string[] = [];
  private here: number | undefined;
  private rights: LandlockRights = { held: new Map(), writable: new Set() };
  private tops: readonly Top[] | undefined;
  /** Folders that were made here: nothing in them is open to the command yet. */
  private readonly made = new Map<string, BigIntStats>();
  /** The second names of new files that a Git has not opened yet, by the name of the question. */
  private readonly seconds = new Map<string, { readonly at: string; readonly file: BigIntStats }>();
  /** The files for merge programs, which lie elsewhere, by the path of the link that leads there. */
  private readonly linked = new Map<string, { readonly at: string; readonly by: number }>();
  private readonly notes = new Set<string>();
  private stop: (() => void) | undefined;

  private readonly repositories: RepositoryForSteps[];

  constructor(dir: string, repositories: readonly RepositoryForSteps[]) {
    this.repositories = [...repositories];
    this.folder = join(dir, STEPS);
    mkdirSync(this.folder, { mode: 0o700 });
  }

  /** One that the command turns out to use while it runs, and what it may change in there. */
  add(repository: RepositoryForSteps, { held, writable }: LandlockRights): void {
    this.repositories.push(repository);
    this.rights = { held: new Map([...this.rights.held, ...held]), writable: new Set([...this.rights.writable, ...writable]) };
    if (this.tops) this.tops = [...this.tops, ...this.topsOf([repository])];
  }

  begin(library: string | null): void {
    this.library = library;
    if (library === null) return;
    this.loading = [...new Set([...(process.env.PATH ?? '').split(':').filter(isAbsolute), '/usr/bin'].map((folder) => `${folder}/git`))].filter(canBeHelped);
    this.here = openSync(this.folder, PLACE);
    const questions = join(this.folder, QUESTIONS);
    // Never one that another command has had: what is left of that could still have it open.
    makePipe(questions);
    // Open at both ends, so that it goes on when the last Git has ended.
    const fd = openSync(questions, constants.O_RDWR | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const reader = Bun.file(fd).stream().getReader();
    let isOver = false;
    const listen = async (): Promise<void> => {
      const pace = new Pace();
      let rest = Buffer.alloc(0);
      while (!isOver) {
        const { value, done } = await reader.read();
        if (done) return;
        rest = Buffer.concat([rest, value]);
        for (let cut = rest.indexOf(BETWEEN); cut >= 0 && !isOver; cut = rest.indexOf(BETWEEN)) {
          // One that isn't as it should be can leave another zero here.
          if (cut > 0) this.answer(rest.toString('latin1', rest[0] === 0 ? 1 : 0, cut).split('\0'));
          rest = rest.subarray(cut + BETWEEN.length);
          if (pace.isDue()) await pace.rest();
        }
        // That is no question.
        if (rest.length > LONGEST_QUESTION) rest = rest.subarray(-1);
      }
    };
    // Nobody waits for an answer once this end is closed.
    const listening = listen().catch(() => {}).finally(() => closeSync(fd));
    this.stop = () => {
      isOver = true;
      void reader.cancel().catch(() => {}).then(() => listening);
    };
  }

  /** Whether this Git gets everything done with the library that it isn't allowed to do. */
  canHelp(program: string | null): boolean {
    return this.library !== null && (program === null || canBeHelped(program) || canWatch(this.library));
  }

  /** What the command may change. Until this is known it gets no help. */
  setRights(rights: LandlockRights): void {
    this.rights = rights;
  }

  /**
   * For the `git` that comes before the real one, where it is about this repository. Where there are worktrees of others, any Git
   * that does more than read can have something to change for one of them. If it does without the library, only that isn't
   * changed: a slash at the end of the folder says so. One that cleans the repository gives up by itself before it begins.
   * A Git that isn't known to load the library is started by it.
   */
  toShell(real: string): string {
    const { library } = this;
    const steps = (end: string): string => `${quoted(`${this.folder}${end}`)} LD_PRELOAD="\${LD_PRELOAD:+$LD_PRELOAD:}${library}"`;
    const names = this.repositories.some((repository) => repository.real === real && repository.hasOthers) ? '*' : CLEANS.join(' | ');
    const others = library === null ? '' : ` ${names}) [ "$gv_how" = reads ] || export ${STEPS_VARIABLE}=${steps('/')} ;;`;
    const loading = this.loading.length === 0 ? '' : ` ${this.loading.map(quoted).join(' | ')}) ;;`;
    return `  case $gv_name in ${[...CHANGES_FILES].join(' | ')}) export ${STEPS_VARIABLE}=${library === null ? "''" : steps('')} ;;${others} esac
${library === null ? '' : `  case $gv_git in${loading} *) [ -z "\${${STEPS_VARIABLE}-}" ] || ${BY_VARIABLE}=${quoted(library)} ;; esac\n`}`;
  }

  /**
   * Whether a Git may go on that was called with this name, in the repository with this folder. It has started, and has
   * changed nothing yet. Without the library it would stop halfway. `mark`: the variable, if it has it, whatever its name is.
   */
  mayGoOn(pid: number, name: string, mark: string | undefined, real: string): boolean {
    if ((mark === undefined || mark.endsWith('/')) && !CHANGES_FILES.has(name)) return true;
    const tops = this.findTops().filter((top) => top.real === real && (top.kind === 'files' || (top.kind === 'worktrees' && name === 'worktree')));
    if (tops.length === 0) return true;
    const program = `/proc/${pid}/exe`;
    if (this.library !== null && ((readFileSync(`/proc/${pid}/maps`).includes(this.library) && canBeHelped(program)) || isWatched(pid, this.library))) return true;
    const where = tops.every((top) => top.kind === 'worktrees') ? `in ${tops[0]?.path}` : 'directly in the top folder of the repository';
    this.notes.add(`git ${name} was not begun, and nothing is changed: in this sandbox, ${readlinkSync(program)} can't make or delete files ${where}.`);
    return false;
  }

  private answer([name = '', what = '', mode = '', umask = '', first = '', second = '']: readonly string[]): void {
    if (!/^\d{1,10}-\d{1,10}$/.test(name) || this.here === undefined) return;
    let answer = NO;
    try {
      if (this.act(name, what, Number(mode) & 0o777, Number(umask) & 0o777, first, second)) answer = DONE;
    } catch (err) {
      answer = errorNumber(err);
    }
    try {
      const fd = openSync(`/proc/self/fd/${this.here}/${name}`, constants.O_WRONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      try {
        if (fstatSync(fd).isFIFO()) writeSync(fd, Uint8Array.of(answer));
      } finally {
        closeSync(fd);
      }
    } catch {
      // Nobody waits for it any more.
    }
  }

  /** Whether it is done. Throws what the system says. */
  private act(name: string, what: string, mode: number, umask: number, first: string, second: string): boolean {
    const places: Place[] = [];
    const at = (path: string, isTo = true): Place | null => {
      const place = this.placeOf(path, what, isTo);
      if (place) places.push(place);
      return place;
    };
    try {
      const to = at(what === 'link' || what === 'rename' ? second : first);
      if (!to) return false;
      const path = bytesOf(to.at);
      switch (what) {
        // Git writes into a file that is there already only among its own. Anything else has its new content under another name first.
        case 'there':
          return to.top.kind === 'worktrees' && this.openFile(name, to);
        case 'file':
          return statOf(to.at) ? to.top.kind === 'worktrees' && this.openFile(name, to) :this.makeFile(name, to, mode, umask, first);
        case 'new':
          return this.makeFile(name, to, mode, umask, first);
        case 'folder':
          mkdirSync(path, { mode });
          this.noteFolder(to, umask === umaskHere() ? undefined : mode & ~umask);
          return true;
        case 'unlink':
          if (!this.unlinkLinked(first, to)) unlinkSync(path);
          return true;
        case 'rmdir':
          rmdirSync(path);
          return true;
        case 'link':
          symlinkSync(bytesOf(first), path);
          return true;
        case 'rename': {
          const from = at(first, false);
          if (!from) return false;
          if ((from.isOfAnother || to.isOfAnother) && (dirname(from.path) !== dirname(to.path) || !statOf(from.at)?.isFile())) return false;
          if ([from, to].some(({ top }) => top.kind === 'repository') && (!from.path.startsWith(`${to.path}.`) || !statOf(from.at)?.isFile())) return false;
          renameSync(bytesOf(from.at), path);
          for (const [path, folder] of [...this.made]) {
            if (!isPathAtOrInside(path, from.path)) continue;
            this.made.delete(path);
            this.made.set(to.path + path.slice(from.path.length), folder);
          }
          return true;
        }
        default:
          return false;
      }
    } finally {
      for (const place of places) place.close();
    }
  }

  private noteFolder({ at, path }: Place, mode: number | undefined): void {
    const fd = openSync(bytesOf(at), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
    try {
      if (mode !== undefined) fchmodSync(fd, mode);
      this.made.set(path, fstatSync(fd, { bigint: true }));
    } finally {
      closeSync(fd);
    }
  }

  /** The folder of a path that is open to the command, opened from the top one on, and what the path is called from there. */
  private placeOf(path: string, what: string, isTo = true): Place | null {
    const top = this.findTops().filter(({ letters }) => path.startsWith(`${letters}/`)).sort((a, b) => b.letters.length - a.letters.length)[0];
    if (!top) return null;
    const names = path.slice(top.letters.length + 1).split('/');
    // In a linked worktree, `.git` is a file that says where its repository is.
    if (names[0]?.toLowerCase() === '.git' || names.some((name) => name === '' || name === '.' || name === '..')) return null;
    const last = names.pop() ?? '';
    if (top.kind === 'repository' && (names.length > 0 || !isCleaning(last, what, isTo))) return null;
    // Git makes and deletes nothing but folders directly in there.
    if (top.kind === 'worktrees' && names.length === 0 && what !== 'folder' && what !== 'rmdir') return null;
    let [shown, fd] = [top.path, top.fd];
    let isOfAnother = false;
    const close = (): void => {
      if (fd !== top.fd) closeSync(fd);
    };
    try {
      for (const name of names) {
        const child = join(shown, textOf(name));
        if (this.isClosed(shown, name, top) && !this.rights.held.has(child)) {
          if (top.kind !== 'worktrees' || shown !== top.path) return close(), null;
          isOfAnother = true;
        }
        if (this.isRepository(child)) return close(), null;
        const next = openSync(bytesOf(`/proc/self/fd/${fd}/${name}`), PLACE);
        close();
        [shown, fd] = [child, next];
      }
      const kind = this.isClosed(shown, last, top);
      const own = join(shown, textOf(last));
      if (isOfAnother ? !isUpkeep([...names.slice(1), last].join('/'), what, isTo)
        : (kind && !(kind === 'later' && what === 'folder')) || this.isRepository(own) || !this.mayChangeIn(shown, fd)) return close(), null;
      return { at: `/proc/self/fd/${fd}/${last}`, path: own, top, isOfAnother, close };
    } catch (err) {
      close();
      throw err;
    }
  }

  /** Whether a folder is one with something closed in it, one that was made here, or one that the command may change anyway. */
  private mayChangeIn(folder: string, fd: number): boolean {
    return this.rights.held.has(folder)
      || isSame(this.made.get(folder), fstatSync(fd, { bigint: true }))
      || [...this.rights.writable].some((writable) => isPathAtOrInside(folder, writable));
  }

  private isClosed(folder: string, name: string, top: Top): 'never' | 'later' | undefined {
    const names = this.rights.held.get(folder);
    const text = textOf(name);
    if (!names || !top.ignoresCase) return names?.get(text);
    return [...names].find(([closed]) => closed.toLowerCase() === text.toLowerCase())?.[1];
  }

  /** The folder of a repository is held as well, but it isn't for the files of one. */
  private isRepository(path: string): boolean {
    return this.repositories.some(({ real }) => real === path);
  }

  /** The top folders of the worktrees and the folders of Git's own for these, where they are held. */
  private findTops(): readonly Top[] {
    return this.tops ??= this.topsOf(this.repositories);
  }

  private topsOf(repositories: readonly RepositoryForSteps[]): readonly Top[] {
    const found = new Map<string, string>();
    for (const { real, top } of repositories) {
      found.set(real, real);
      found.set(join(real, 'worktrees'), real);
      found.set(top, real);
      try {
        for (const id of readdirSync(join(real, 'worktrees'))) {
          const own = join(real, 'worktrees', id);
          try {
            found.set(dirname(resolve(own, readFileSync(join(own, 'gitdir'), 'utf8').trimEnd())), real);
          } catch {
            // It is no worktree.
          }
        }
      } catch {
        // There are none.
      }
    }
    return [...found].flatMap(([path, real]) => {
      if (!this.rights.held.has(path)) return [];
      try {
        const fd = openPlace(path);
        const kind = path === real ? 'repository' : path === join(real, 'worktrees') ? 'worktrees' : 'files';
        const [own, other] = kind === 'files'
          ? ['.git', '.GIT'].map((name) => statOf(`/proc/self/fd/${fd}/${name}`))
          : ['objects', 'OBJECTS'].map((name) => statOf(`${lettersOf(real)}/${name}`));
        return [{ path, letters: lettersOf(path), fd, ignoresCase: isSame(own, other), real, kind }];
      } catch {
        return [];
      }
    });
  }

  /** Deletes such a link and the file behind it. False if there is none there. */
  private unlinkLinked(path: string, place: Place): boolean {
    const linked = this.linked.get(path);
    this.linked.delete(path);
    if (!linked || !statOf(place.at)?.isSymbolicLink() || readlinkSync(bytesOf(place.at)) !== linked.at) return false;
    unlinkSync(bytesOf(place.at));
    rmSync(linked.at, { force: true });
    return true;
  }

  /** Makes a new file and has it opened. One that is for another program lies elsewhere, and `place` leads to it: that program opens it by its path. */
  private makeFile(name: string, place: Place, mode: number, umask: number, path: string): boolean {
    this.tidyUp();
    const isLinked = FOR_MERGE_PROGRAMS.test(basename(place.path));
    const own = isLinked ? Buffer.from(join(place.top.real, 'objects', `tmp_obj_gvm${name}`)) : bytesOf(place.at);
    const fd = openSync(own, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
    try {
      if (umask !== umaskHere()) fchmodSync(fd, mode & ~umask);
      this.giveSecond(name, own, fstatSync(fd, { bigint: true }), place.top);
      if (isLinked) {
        symlinkSync(own, bytesOf(place.at));
        this.linked.set(path, { at: own.toString(), by: Number.parseInt(name, 10) });
      }
      return true;
    } catch {
      if (isSame(statOf(own.toString('latin1')), fstatSync(fd, { bigint: true }))) unlinkSync(own);
      this.takeAway(name);
      // Git gets the error that it had already.
      return false;
    } finally {
      closeSync(fd);
    }
  }

  /** Has a file opened that is there. One with more names than this could be one elsewhere as well. */
  private openFile(name: string, place: Place): boolean {
    this.tidyUp();
    const file = statOf(place.at);
    if (!file?.isFile() || file.nlink !== 1n) return false;
    try {
      this.giveSecond(name, bytesOf(place.at), file, place.top);
      return true;
    } catch {
      this.takeAway(name);
      return false;
    }
  }

  /**
   * Gives a file a second name where the command may write, on the same drive: it can only open it there. The library takes that
   * name away again.
   */
  private giveSecond(name: string, own: Buffer, file: BigIntStats, top: Top): void {
    const folder = [join(top.real, 'objects'), ...this.rights.writable].find((path) => {
      const st = statOf(lettersOf(path));
      return st?.isDirectory() && st.dev === file.dev;
    });
    if (folder === undefined) throw new Error('nothing is open to the command on this drive');
    // Git deletes one with such a name by itself if it is ever left there.
    const second = join(folder, `tmp_obj_gv${name}`);
    linkSync(own, second);
    this.seconds.set(name, { at: second, file });
    if (!isSame(statOf(lettersOf(second)), file)) throw new Error('something else is there now');
    symlinkSync(second, `/proc/self/fd/${this.here}/${name}.new`);
  }

  private takeAway(name: string): void {
    const second = this.seconds.get(name);
    this.seconds.delete(name);
    try {
      if (second && isSame(statOf(lettersOf(second.at)), second.file)) unlinkSync(second.at);
    } catch {
      // It is gone.
    }
  }

  /** Second names that a Git has left because it was ended. */
  private tidyUp(isLast = false): void {
    for (const name of this.seconds.keys()) {
      const isLeft = this.here !== undefined && statOf(`/proc/self/fd/${this.here}/${name}.new`) !== undefined;
      if (!isLeft) this.seconds.delete(name);
      else if (isLast || !isRunning(Number.parseInt(name, 10))) this.takeAway(name);
    }
    for (const [path, { by }] of this.linked) {
      if (isRunning(by)) continue;
      try {
        const place = this.placeOf(path, 'unlink');
        if (place) this.unlinkLinked(path, place);
        place?.close();
      } catch {
        // It is gone.
      }
      this.linked.delete(path);
    }
  }

  /** Once the command has ended. Returns what the person or the model should know. */
  finish(): readonly string[] {
    this.stop?.();
    this.tidyUp(true);
    for (const fd of [...(this.tops ?? []).map((top) => top.fd), ...(this.here === undefined ? [] : [this.here])]) closeSync(fd);
    this.tops = [];
    this.here = undefined;
    return [...this.notes];
  }
}

function isRunning(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch (err) {
    return !(err instanceof Error && 'code' in err && err.code === 'ESRCH');
  }
}
