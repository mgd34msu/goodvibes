import { constants, existsSync, readlinkSync } from 'node:fs';
import { runBackendSyncProbe } from './backends.ts';
import { MAY_WRITE, REST_IN_GIT } from './git-dir-syscalls.ts';
import { BUN_HELPER, BUN_START, HELPER, PERL_HELPER, PERL_WATCHER } from './mount-helper.ts';
import { realPath } from './paths.ts';

/** One thing a command sees in its sandbox. */
export interface Mount {
  /**
   * `bind-try` and `ro-bind-try`: may be gone again before the sandbox starts. `link`: a link that covers a real file. Where
   * the kernel (before 5.2) or bubblewrap can't do that, the file itself is there, read-only.
   */
  readonly kind: 'bind' | 'bind-try' | 'ro-bind' | 'ro-bind-try' | 'tmpfs' | 'symlink' | 'link';
  /** The real path, or where a link leads. Empty for `tmpfs`. For `link`, the path of the link. */
  readonly source: string;
  /** Where the command sees it. */
  readonly path: string;
  /** Whether it is a folder, where that is known already. */
  readonly folder?: boolean | undefined;
}

const KINDS: readonly string[] = ['bind', 'bind-try', 'ro-bind', 'ro-bind-try', 'tmpfs', 'symlink'];
const isKind = (kind: string): kind is Mount['kind'] => KINDS.includes(kind);

/** Bubblewrap's arguments for a mount. */
export const mountArgs = ({ kind, source, path }: Mount): readonly string[] => {
  if (kind === 'tmpfs') return ['--tmpfs', path];
  return kind === 'link' ? ['--ro-bind', path, path] : [`--${kind}`, source, path];
};

/** The mounts that bubblewrap's arguments stand for. */
export function mountsOf(args: readonly string[]): Mount[] {
  const mounts: Mount[] = [];
  for (let i = 0; i < args.length;) {
    const kind = (args[i] ?? '').replace(/^--/, '');
    if (!isKind(kind)) throw new Error(`Not a mount: ${args[i]}`);
    const hasSource = kind !== 'tmpfs';
    mounts.push({ kind, source: hasSource ? args[i + 1] ?? '' : '', path: args[i + (hasSource ? 2 : 1)] ?? '' });
    i += hasSource ? 3 : 2;
  }
  return mounts;
}

/** A folder in which a command could not delete, rename or make something by itself, though it may. */
export interface WatchedFolder {
  /** Where the command sees it. */
  readonly seenAt: string;
  /** The real folder. */
  readonly target: string;
  /**
   * Where a folder of the command's own stands in for the real one: its path, and when the real one last changed. `held`: other
   * commands can get there, so the helper has to open the one with this number and only use that. `note` is where it notes what of
   * a copy has to go after a crash.
   */
  readonly standIn?: {
    readonly path: string;
    readonly changed: string;
    readonly held?: { readonly number: string; readonly note: string } | undefined;
  } | undefined;
  /** It stands in for a folder of the project, or of another repository: what the command makes there is made in the real one right away. */
  readonly isInProject?: boolean | undefined;
  /** Before Linux 5.9: it stands in for a Git folder. A file that is renamed there is only saved if the lock of Git beside it was the command's. */
  readonly isInGit?: boolean | undefined;
  /** With that: Git has it for a worktree that the command can't change, so everything in it stays. */
  readonly isOfAnother?: boolean | undefined;
  /**
   * A Git folder in which the command makes and changes everything by itself, before Linux 5.9. The helper only sees to it that
   * nothing is renamed to one of the names in `never`.
   */
  readonly isFree?: boolean | undefined;
  /** Names that stay as they are, whether there is something or not. */
  readonly never: readonly string[];
  /** For a Git folder with a `worktrees` in it: the name of the one the command works in, or nothing. */
  readonly ownWorktree?: string | undefined;
  /** For a Git folder whose settings the command has a copy of: the folder with that copy, where Git writes new ones. */
  readonly settings?: string | undefined;
  /** For a Git folder with a `modules` in it: where to ask about what is in there (see `helper-ipc.ts`). */
  readonly questions?: string | undefined;
}

/**
 * Something protected in a folder that the command shares with every other program. When one of those puts another file in
 * its place, what was mounted on the old one goes with that, so the helper mounts it again.
 */
export interface SharedCover {
  readonly path: string;
  /** The folder the command may write to that it lies in. */
  readonly root: string;
  /** Whether the command can read it. */
  readonly isReadable: boolean;
  /** The one that is there when the command starts is open to it, and only another one in its place is not. */
  readonly isFree?: boolean | undefined;
}

/**
 * Bubblewrap reads the list of all mounts again after each one it makes, which takes a third of a second for a home folder
 * with 300 entries. So it only makes the first few, and a helper inside the sandbox makes the others with one call each:
 *
 * - Bubblewrap shows the helper the whole computer in `HOST_FOLDER`.
 * - The helper starts the process that becomes the command. That one goes into a mount namespace of its own, makes the
 *   mounts and covers `HOST_FOLDER`. Nothing can take that cover away again. Then it gives up all its rights, for good.
 * - The helper stays as process 1, as bubblewrap's own would, and does for the command what it can't do by itself in the
 *   folders given as `WatchedFolder`.
 * - It leaves the process group of bubblewrap, which the command could end otherwise with `kill 0`. By then it no longer
 *   outlives bubblewrap: `--die-with-parent` holds from the moment it starts.
 */
const HOST_FOLDER = '/run/goodvibes-host';
/** Made by the helper: stays empty and read-only. */
const EMPTY_FOLDER = `${HOST_FOLDER}/empty`;
/** Made by the helper: a file that can't be read or written. */
const CLOSED_FILE = `${HOST_FOLDER}/null`;
const BUN_AT = '/run/goodvibes-bun';

interface Calls {
  /** What the kernel calls this kind of processor in a filter. */
  readonly arch: number;
  readonly numbers: Readonly<Record<string, number>>;
}

/** The numbers of the system calls that the helper makes, and of the ones it is asked about. */
const CALLS: Readonly<Partial<Record<NodeJS.Architecture, Calls>>> = {
  x64: {
    arch: 0xc000003e,
    numbers: {
      read: 0, write: 1, open: 2, close: 3, lseek: 8, mmap: 9, munmap: 11, rt_sigaction: 13, rt_sigprocmask: 14, ioctl: 16, access: 21, socket: 41, sendmsg: 46, recvmsg: 47, bind: 49, socketpair: 53, setsockopt: 54, getsockopt: 55, clone: 56, execve: 59, wait4: 61,
      kill: 62, fcntl: 72, flock: 73, truncate: 76, ftruncate: 77, getcwd: 79, chdir: 80, fchdir: 81, rename: 82, mkdir: 83, rmdir: 84, creat: 85, link: 86, unlink: 87, symlink: 88, chmod: 90, fchmod: 91, chown: 92, fchown: 93, readlink: 89, lchown: 94, umask: 95, ptrace: 101, setpgid: 109, getppid: 110, getpgid: 121,
      capset: 126, rt_sigqueueinfo: 129, utime: 132, mknod: 133, prctl: 157, mount: 165, umount2: 166, setxattr: 188, lsetxattr: 189, fsetxattr: 190, fgetxattr: 193, llistxattr: 195, flistxattr: 196, removexattr: 197, lremovexattr: 198, fremovexattr: 199, sched_setaffinity: 203, sched_getaffinity: 204,
      getdents64: 217, clock_gettime: 228, exit_group: 231, utimes: 235, waitid: 247, inotify_add_watch: 254, inotify_rm_watch: 255, openat: 257, mkdirat: 258, mknodat: 259, fchownat: 260, futimesat: 261, newfstatat: 262, unlinkat: 263,
      renameat: 264, linkat: 265, symlinkat: 266, readlinkat: 267, fchmodat: 268, faccessat: 269, ppoll: 271, unshare: 272, utimensat: 280, signalfd4: 289, eventfd2: 290, dup3: 292, pipe2: 293,
      inotify_init1: 294, rt_tgsigqueueinfo: 297, prlimit64: 302, setns: 308, process_vm_readv: 310, process_vm_writev: 311, kcmp: 312, renameat2: 316, seccomp: 317, memfd_create: 319, execveat: 322, copy_file_range: 326, statx: 332,
    },
  },
  arm64: {
    arch: 0xc00000b7,
    numbers: {
      setxattr: 5, lsetxattr: 6, fsetxattr: 7, fgetxattr: 10, llistxattr: 12, flistxattr: 13, removexattr: 14, lremovexattr: 15, fremovexattr: 16, getcwd: 17, eventfd2: 19, dup3: 24, fcntl: 25, inotify_init1: 26, inotify_add_watch: 27, inotify_rm_watch: 28, ioctl: 29, flock: 32, mknodat: 33, mkdirat: 34, unlinkat: 35, symlinkat: 36, linkat: 37, renameat: 38, umount2: 39, mount: 40,
      truncate: 45, ftruncate: 46, faccessat: 48, chdir: 49, fchdir: 50, fchmod: 52, fchmodat: 53, fchownat: 54, fchown: 55, openat: 56, close: 57, pipe2: 59, getdents64: 61, lseek: 62, read: 63, write: 64, ppoll: 73, signalfd4: 74, readlinkat: 78, newfstatat: 79, utimensat: 88,
      capset: 91, exit_group: 94, waitid: 95, unshare: 97, clock_gettime: 113, ptrace: 117, sched_setaffinity: 122, sched_getaffinity: 123, kill: 129, rt_sigaction: 134, rt_sigprocmask: 135, rt_sigqueueinfo: 138, setpgid: 154, getpgid: 155, umask: 166, prctl: 167, getppid: 173, socket: 198, socketpair: 199, bind: 200, setsockopt: 208, getsockopt: 209,
      sendmsg: 211, recvmsg: 212, munmap: 215, clone: 220, execve: 221, mmap: 222, rt_tgsigqueueinfo: 240, wait4: 260, prlimit64: 261, setns: 268, process_vm_readv: 270, process_vm_writev: 271, kcmp: 272, renameat2: 276, seccomp: 277, memfd_create: 279, execveat: 281, copy_file_range: 285, statx: 291,
    },
  },
};
/** The same on every kind of processor. */
const NEW_CALLS: Readonly<Record<string, number>> = {
  pidfd_send_signal: 424, open_tree: 428, move_mount: 429, pidfd_open: 434, close_range: 436, openat2: 437, pidfd_getfd: 438, faccessat2: 439, mount_setattr: 442, landlock_create_ruleset: 444, landlock_add_rule: 445,
  landlock_restrict_self: 446, fchmodat2: 452,
};

const numbersOf = (calls: Calls): string =>
  Object.entries({ ...calls.numbers, ...NEW_CALLS, nofollow: constants.O_NOFOLLOW, directory: constants.O_DIRECTORY }).map(([name, number]) => `${name}=${number}`).join(',');

const LEAVE_OR_MOVE = ['unlink', 'rmdir', 'unlinkat', 'rename', 'renameat', 'renameat2'];
const LINK = ['link', 'linkat'];
const MAKE_POINTER = ['symlink', 'symlinkat'];
const MAKE_FOLDER = ['mkdir', 'mkdirat'];
/** For a folder that is read-only for the command. Of the calls that open a file, only the ones that may make it. */
const MAKE = [...MAKE_FOLDER, 'creat', 'openat2'];
const CHANGE_MODE = ['chmod', 'fchmodat', 'fchmodat2'];
/** Says when a file was changed. */
const CHANGE_TIMES = 'utimensat';
/** The helper only hears of these, see `settle_places` in `cross-mount-moves.ts`. */
const GO = ['chdir', 'fchdir'];
/** What reads a link, and which argument says how much of it is wanted. The helper knows some that the kernel doesn't, see `name_of` there. */
const READ_LINK: Readonly<Record<string, number>> = { readlink: 2, readlinkat: 3 };
/** What says in which folder a program is: the same. */
const WHERE = 'getcwd';
/**
 * So much of it wants the C library where it looks for a whole path (`realpath`), for each folder on the way. For a small C file, a
 * compiler does that 900 times, and it would take five times as long if each of them was asked about.
 */
const FOR_WHOLE_PATH = 1023;
/** For another process. Programs send one to a thread of their own all the time, with other calls. */
const SEND_SIGNAL = ['kill', 'rt_sigqueueinfo', 'pidfd_send_signal'];
const OPEN: Readonly<Record<string, number>> = { open: 1, openat: 2 };
/** Opens a path only to refer to it. */
const O_PATH = 0o10000000;
/** Makes a file, one without a name as well. */
const MAKES = constants.O_CREAT | 0o20000000;
/** What is asked with the calls of `MAY_WRITE`. */
const TO_WRITE = 2;

const [LOAD, IF_EQUAL, IF_SET, RETURN] = [0x20, 0x15, 0x45, 0x06];
const [ALLOW, ASK] = [0x7fff0000, 0x7fc00000];

/**
 * A filter that sends these calls to the helper that answers them, and each opening of a file with one of these flags, or
 * every one. Every other call goes on without a detour.
 */
function filterFor({ arch, numbers }: Calls, names: readonly string[], openFlags: number | 'all'): string {
  const all: Readonly<Record<string, number>> = { ...numbers, ...NEW_CALLS };
  const steps: number[][] = [[LOAD, 0, 0, 4], [IF_EQUAL, 1, 0, arch], [RETURN, 0, 0, ALLOW], [LOAD, 0, 0, 0]];
  for (const name of names) {
    const number = all[name];
    if (number === undefined) continue;
    const mode = MAY_WRITE[name];
    const length = READ_LINK[name];
    if (length !== undefined) steps.push([IF_EQUAL, 0, 4, number], [LOAD, 0, 0, 16 + 8 * length], [IF_EQUAL, 0, 1, FOR_WHOLE_PATH], [RETURN, 0, 0, ALLOW], [RETURN, 0, 0, ASK]);
    else if (mode === undefined) steps.push([IF_EQUAL, 0, 1, number], [RETURN, 0, 0, ASK]);
    else steps.push([IF_EQUAL, 0, 4, number], [LOAD, 0, 0, 16 + 8 * mode], [IF_SET, 0, 1, TO_WRITE], [RETURN, 0, 0, ASK], [RETURN, 0, 0, ALLOW]);
  }
  for (const [name, flags] of openFlags ? Object.entries(OPEN) : []) {
    const number = all[name];
    if (number === undefined) continue;
    const isAsked = openFlags === 'all' ? [IF_SET, 0, 0, 0] : [IF_SET, 0, 1, openFlags];
    steps.push([IF_EQUAL, 0, 5, number], [LOAD, 0, 0, 16 + 8 * flags], [IF_SET, 2, 0, O_PATH], isAsked, [RETURN, 0, 0, ASK], [RETURN, 0, 0, ALLOW]);
  }
  steps.push([RETURN, 0, 0, ALLOW]);
  const code = Buffer.alloc(steps.length * 8);
  steps.forEach(([what = 0, yes = 0, no = 0, value = 0], i) => {
    code.writeUInt16LE(what, i * 8);
    code.writeUInt8(yes, i * 8 + 2);
    code.writeUInt8(no, i * 8 + 3);
    code.writeUInt32LE(value, i * 8 + 4);
  });
  return code.toString('hex');
}

/**
 * What the helper for Landlock needs on this kind of processor: the numbers, and the filter for all it answers. `reading`
 * lets a file that is only read go by: for a command that reads many and makes none.
 */
export function callsForLandlock(): Readonly<Record<'numbers' | 'filter' | 'reading', string>> | null {
  const calls = CALLS[process.arch];
  if (!calls) return null;
  const names = [...LEAVE_OR_MOVE, ...MAKE, ...LINK, ...MAKE_POINTER, 'mknod', 'mknodat', 'truncate', ...CHANGE_MODE, 'execve', 'execveat', 'bind', ...SEND_SIGNAL];
  const changing = constants.O_CREAT | constants.O_WRONLY | constants.O_RDWR | constants.O_DIRECTORY;
  return { numbers: numbersOf(calls), filter: filterFor(calls, names, 'all'), reading: filterFor(calls, names, changing) };
}

export interface MountHelper {
  readonly language: 'perl' | 'bun';
  /**
   * Whether it can delete and rename for a command what that can't by itself, and mounts again what other programs replace.
   * Needs Linux 5.2, and 5.6 for the one in JavaScript.
   */
  readonly canMove: boolean;
  /** Whether it can also make files for a command, in a folder that is read-only for that. Needs Linux 5.9, and then `canMove` is true as well. */
  readonly canMake: boolean;
  readonly args: Fixed;
}

export const PERL = '/usr/bin/perl';

const realPathOf = (path: string): string | null => {
  try {
    return realPath(path);
  } catch {
    return null;
  }
};

/** The folders that the helper needs to start, and that every command sees. Where one is a link to another, it stays one. */
const firstMounts = (): readonly string[] =>
  ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/nix/store', '/gnu/store'].flatMap((path) => {
    const real = realPathOf(path);
    if (real === null) return [];
    return real !== path && real.startsWith('/usr/') ? ['--symlink', readlinkSync(path), path] : ['--ro-bind', path, path];
  });

/** What stays the same for every command: the arguments before `list`, and the ones after `cwd` for each filter. */
interface Fixed {
  readonly before: readonly string[];
  readonly after: Readonly<Record<'making' | 'moving' | 'placing' | 'writing', readonly string[]>>;
  /** The filters with `GO`, `READ_LINK` and `WHERE` in them, for a command that has a folder of its own in place of one of the project. */
  readonly going: Readonly<Record<'making' | 'writing', string>>;
}

/**
 * A program without what it says to its readers: it goes along as one argument, and Linux takes none with more than 128 KB.
 * Every text in it ends on the line that it begins on. The first line stays, which says whose program that is.
 */
const withoutRemarks = (program: string): string => program.replace(/\n[ \t]*\/\*\*[^]*?\*\/(?=\n)/g, '').replace(/\n(?:[ \t]*\/\/[^\n]*|[ \t]*)(?=\n)/g, '').replace(/\n[ \t]+/g, '\n');
const withoutPerlRemarks = (program: string): string => program.replace(/\n(?:[ \t]*#[^\n]*|[ \t]*)(?=\n)/g, '').replace(/\n[ \t]+/g, '\n');

function fixedArgs(language: MountHelper['language'], calls: Calls): Fixed {
  const rights = ['CAP_SYS_ADMIN', 'CAP_SETPCAP', 'CAP_SYS_CHROOT', 'CAP_SYS_PTRACE'].flatMap((right) => ['--cap-add', right]);
  const numbers = numbersOf(calls);
  const program = language === 'perl' ? withoutPerlRemarks(PERL_WATCHER) : withoutRemarks(BUN_HELPER);
  const making = [...LEAVE_OR_MOVE, ...MAKE, ...LINK, ...MAKE_POINTER, ...CHANGE_MODE, CHANGE_TIMES, ...REST_IN_GIT, ...Object.keys(MAY_WRITE)];
  const going = [...making, ...GO, ...Object.keys(READ_LINK), WHERE];
  const writes = MAKES | constants.O_WRONLY | constants.O_RDWR;
  return {
    before: [
      ...firstMounts(),
      '--proc', '/proc',
      '--dev-bind', '/dev', '/dev',
      ...(language === 'perl' ? ['--setenv', 'PERL_BADLANG', '0'] : ['--ro-bind', process.execPath, BUN_AT, '--setenv', 'BUN_BE_BUN', '1']),
      '--bind', '/', `${HOST_FOLDER}/real`,
      '--chdir', '/',
      '--as-pid-1',
      '--cap-drop', 'ALL', ...rights,
      '--',
      ...(language === 'perl' ? [PERL, '-e', PERL_HELPER, '--'] : [BUN_AT, '-e', BUN_START, '--']),
    ],
    after: {
      making: [numbers, filterFor(calls, making, MAKES), program],
      moving: [numbers, filterFor(calls, [...LEAVE_OR_MOVE, ...LINK], 0), program],
      // For a folder of the project, or a Git folder, where files can't be made for a command: at least folders are made right
      // there, or refused.
      placing: [numbers, filterFor(calls, [...LEAVE_OR_MOVE, ...LINK, ...MAKE_FOLDER], 0), program],
      // The new settings of a repository are beside the copy of the old ones, and a program can open them more than once. And
      // whatever changes something in the Git folder of a submodule can be what it is first used for.
      writing: [numbers, filterFor(calls, making, writes), program],
    },
    going: { making: filterFor(calls, going, MAKES), writing: filterFor(calls, going, writes) },
  };
}

const found = new Map<string, MountHelper | null>();
const TRIED_IN = '/run/goodvibes-try';

/**
 * What each helper is tried with, the best first: what is to watch and to mount, and a command that needs that. If none can do
 * either, one that only mounts will do.
 */
const HELPING = [
  // A file is made and deleted in a folder that is read-only for the command, so the helper has to do it.
  { canMove: true, canMake: true, kind: 'making', watching: `git\n${TRIED_IN}\n${TRIED_IN}\n`, mounts: `ro\n${TRIED_IN}\n${TRIED_IN}\n`, command: ': > a && rm a' },
  // A folder with something mounted on it is deleted, and one that is none of the helper's business.
  {
    canMove: true, canMake: false, kind: 'moving', watching: `own\n${TRIED_IN}\n${TRIED_IN}\nof\n${TRIED_IN}/real\n\nnever\nreal\n\n`, mounts: '',
    command: 'rmdir a && [ ! -e real/a ] && mkdir real/b && rmdir real/b',
  },
] as const;
const ONLY_MOUNTING = [{ canMove: false, canMake: false, kind: 'moving', watching: '', mounts: `ro\n${TRIED_IN}\n${TRIED_IN}\n`, command: ':' }] as const;

/** Which helper works on this computer, and what it can do. Tried once. */
export function detectMountHelper(bwrap: string): MountHelper | null {
  const known = found.get(bwrap);
  if (known !== undefined) return known;
  const calls = CALLS[process.arch];
  let helper: MountHelper | null = null;
  const languages = (['perl', 'bun'] as const).filter((language) => existsSync(language === 'perl' ? PERL : process.execPath));
  for (const [language, trials] of [HELPING, ONLY_MOUNTING].flatMap((some) => languages.map((one) => [one, some] as const))) {
    if (helper || !calls) break;
    const args = fixedArgs(language, calls);
    for (const { canMove, canMake, kind, watching, mounts, command } of trials) {
      if (helper) break;
      try {
        const { exitCode } = runBackendSyncProbe(
          [
            bwrap, '--unshare-pid', '--die-with-parent', '--dir', `${TRIED_IN}/real/a`,
            ...args.before, `${watching}devices\n\n\n${mounts}`, String(watching.length), HOST_FOLDER, TRIED_IN, ...args.after[kind], '/bin/sh', '-c', command,
          ],
          { stdout: 'ignore', stderr: 'ignore' },
        );
        if (exitCode === 0) helper = { language, canMove, canMake, args };
      } catch {
        // Not this one.
      }
    }
  }
  found.set(bwrap, helper);
  return helper;
}

export interface HelperList {
  readonly text: string;
  /** How many bytes of it are about what to watch. */
  readonly watching: number;
}

/** How the helper sees something on this computer. */
const real = (path: string): string => `${HOST_FOLDER}/real${path}`;
const listText = (parts: readonly string[]): string => parts.map((part) => `${part}\0`).join('');
/** `canMake`: see `MountHelper`. Without it, a command makes its files in its own folder, and the helper gives them a name in the real one. */
const watchedParts = (watched: readonly WatchedFolder[], canMake = true): readonly string[] =>
  watched.flatMap(({ seenAt, target, standIn, isInProject, isInGit, isOfAnother, isFree, never, ownWorktree, settings, questions }) => [
    ...(standIn ? ['own', real(standIn.path), seenAt, 'of', real(target), standIn.changed] : [isFree ? 'free' : 'git', real(target), seenAt]),
    ...(standIn?.held ? ['held', standIn.held.number, real(standIn.held.note)] : []),
    ...(isInProject || isInGit ? ['project', canMake ? '' : isInGit ? 'git' : 'carried', isOfAnother ? 'kept' : ''] : []),
    ...never.flatMap((name) => ['never', name, '']),
    ...(ownWorktree === undefined ? [] : ['trees', ownWorktree, '']),
    ...(settings === undefined ? [] : ['settings', real(settings), '']),
    ...(questions === undefined ? [] : ['asks', real(questions), '']),
  ]);

/**
 * What to tell the helper about the Git folder of a submodule when the command first changes something in it. The folders in it
 * that aren't closed are opened by the helper, and then it makes these mounts.
 */
export const submoduleText = (watched: readonly WatchedFolder[], mounts: readonly Mount[]): string =>
  listText([...watchedParts(watched), ...mounts.flatMap(({ kind, source, path }) => [kind, real(source), path])]);

/**
 * What to put in the helper's list. The `closed` mounts become read-only in the end. `missing` isn't there, and is deleted at once if the command makes it.
 * `trees`: read-only folders into which thousands of others can go. All that goes into one is told together.
 */
export function helperList(
  mounts: readonly Mount[],
  closed: readonly string[],
  watched: readonly WatchedFolder[] = [],
  shared: readonly SharedCover[] = [],
  missing: ReadonlyArray<Pick<SharedCover, 'path' | 'root'>> = [],
  canMake = true,
  trees: ReadonlyArray<Pick<Mount, 'source' | 'path'>> = [],
): HelperList {
  const folders = watched.flatMap(({ seenAt, target, standIn, isFree }) => (standIn || isFree ? [{ seenAt, target, standIn: standIn?.path }] : []));
  const given = [...folders.flatMap(({ seenAt, target, standIn = '' }) => [seenAt, target, standIn]), ...trees.flatMap(({ source, path }) => [source, path]), ...closed];
  let made = madeOf.get(mounts);
  if (!made || made.given.length !== given.length || !made.given.every((path, i) => path === given[i])) {
    made = { given, ...stepsFor(mounts, new Set(closed), folders, trees) };
    madeOf.set(mounts, made);
  }
  const system = ['/opt', '/etc'].flatMap((path) => {
    const source = realPathOf(path);
    return source === null ? [] : ['ro', real(source), path];
  });
  const first = listText([
    ...watchedParts(watched, canMake),
    ...shared.flatMap(({ path, root, isReadable, isFree }) => [isFree ? 'first' : isReadable ? 'fixed' : 'hidden', root, path]),
    ...missing.flatMap(({ path, root }) => ['missing', root, path]),
  ]);
  return { text: `${first}${listText(['devices', '', '', ...system])}${made.steps}${made.last}`, watching: Buffer.byteLength(first) };
}

/** The parts of the list that only depend on this. `StandInFolders` returns the same mounts again when nothing has changed. */
const madeOf = new WeakMap<readonly Mount[], { readonly given: readonly string[]; readonly steps: string; readonly last: string }>();

function stepsFor(
  mounts: readonly Mount[],
  toClose: Set<string>,
  folders: ReadonlyArray<{ readonly seenAt: string; readonly target: string; readonly standIn: string | undefined }>,
  trees: ReadonlyArray<Pick<Mount, 'source' | 'path'>>,
): { readonly steps: string; readonly last: string } {
  const aboveOthers = new Set<string>();
  for (const { path } of mounts) {
    for (let cut = path.lastIndexOf('/'); cut > 0; cut = path.lastIndexOf('/', cut - 1)) {
      const above = path.slice(0, cut);
      if (aboveOthers.has(above)) break;
      aboveOthers.add(above);
    }
  }
  // What goes into a folder of the command's own is told by name, and all of it together: the helper opens that folder and the real
  // one only once. The mounts come by depth, so the folder itself is there by then. Not among them are others of these folders.
  // The same goes for Git folders that the command writes to itself, as there can be thousands.
  const own = new Map(folders.map(({ seenAt, target, standIn }) => [seenAt, { target, isFree: standIn === undefined, entries: [] as string[] }] as const));
  const standIns = new Set(folders.map(({ standIn }) => standIn));
  type Step = string | readonly string[];
  const all: (string | readonly Step[])[] = [];
  const inTrees = new Map<string, Step[]>();
  const stepsAt = (path: string): { push(...steps: Step[]): unknown } => {
    const tree = trees.find((one) => path.startsWith(`${one.path}/`));
    if (!tree) return all;
    let steps = inTrees.get(tree.path);
    if (!steps) {
      inTrees.set(tree.path, steps = []);
      all.push(`tree\0${real(tree.source)}\0${tree.path}\0`, steps, 'end\0\0\0');
    }
    return steps;
  };
  for (const { kind, source, path } of mounts) {
    const steps = stepsAt(path);
    if (kind === 'symlink') {
      steps.push(`${kind}\0${source}\0${path}\0`);
      continue;
    }
    // A `tmpfs` takes five times as long as a bind, so all folders that stay empty are the same one.
    const isEmpty = kind === 'tmpfs' && !aboveOthers.has(path) && toClose.delete(path);
    const how = isEmpty || source === '/dev/null' ? 'bind' : kind.replace('ro-bind', 'ro');
    const from = isEmpty ? EMPTY_FOLDER : source === '/dev/null' ? CLOSED_FILE : kind === 'tmpfs' ? source : real(source);
    const above = path.slice(0, path.lastIndexOf('/'));
    const folder = own.get(above);
    if (folder === undefined || how === 'tmpfs' || (how === 'link' && !folder.isFree) || standIns.has(source)) {
      steps.push(`${how}\0${from}\0${path}\0`);
      continue;
    }
    const name = path.slice(above.length + 1);
    const { target, entries } = folder;
    if (entries.length === 0) steps.push(`in\0${real(target)}\0${above}\0`, entries);
    entries.push(`${how}\0${source === `${target}/${name}` ? '' : from}\0${name}\0`);
  }
  return { steps: all.flat(2).join(''), last: listText([...toClose].flatMap((path) => ['closed', '', path])) };
}

/**
 * With job control, the command gets a process group of its own, and the terminal writes to that one. So what is typed there
 * reaches neither bubblewrap, which Ctrl+C would end with all that is in it, nor a helper. Nobody could go on with a command
 * that was stopped, so it goes on at once, as it does where the terminal is its own alone.
 */
const JOB = `set -m
"$@"
code=$?
while jobs %% >/dev/null 2>&1; do fg >/dev/null; code=$?; done
exec 2>/dev/null`;

/**
 * A shell in front of a command. Told by PWR that GoodVibes ends, it doesn't end with the command but waits until the rest
 * in the sandbox has ended too. The helper in Perl hears that itself. In Bun, it would be another thread that gets the
 * signal and forgets it.
 */
export const behindShell = (argv: readonly string[], hasOwnTerminal: boolean): readonly string[] => ['/bin/sh', '-c', `# ${HELPER}
waits=
trap : HUP INT QUIT TERM
trap 'waits=1' PWR
${hasOwnTerminal ? JOB : '"$@"\ncode=$?'}
[ -z "$waits" ] || kill -s STOP $$
exit "$code"`, 'sh', ...argv];

/** Bubblewrap's arguments that give a command these variables. */
export const variableArgs = (variables: Readonly<Record<string, string>>): readonly string[] =>
  Object.entries(variables).flatMap(([name, value]) => ['--setenv', name, value]);

/** Up to the helper's own mounts, every sandbox is the same. So it can be started before there is a command for it. */
export interface EarlyStart {
  /** What starts it. */
  readonly cmd: readonly string[];
  /** The file with the list of this command's mounts, which the next command for the same places has again. */
  readonly list: string;
  /** What to write to its input then: what this command has had, for the next one to find the same ready. */
  readonly begin: Uint8Array;
  /**
   * The same once there is a command, which gets these variables. The command itself has no input. When nothing in the sandbox runs
   * any more, `lastWord` stands behind all that was written to both outputs, and behind that the exit code in three digits.
   */
  readonly tell: (env: Readonly<Record<string, string>>, lastWord: string) => Uint8Array;
}

/** What the helper in Perl reads from its input: how long it is, and then all of it. */
function told(parts: readonly string[]): Uint8Array {
  const text = Buffer.from(listText(parts));
  const length = Buffer.alloc(4);
  length.writeUInt32LE(text.length);
  return Buffer.concat([length, text]);
}

/**
 * Bubblewrap's last arguments for a command whose mounts the helper makes, and the same for an early start, which the helper in
 * Bun doesn't know. `before` are its first ones, and `variables` go to the command. `file` is where the list is.
 */
export function helperStart(
  { language, canMake, args }: MountHelper,
  { before, variables, file, list, watched, cwd }: {
    readonly before: readonly string[]; readonly variables: Readonly<Record<string, string>>;
    readonly file: string; readonly list: HelperList; readonly watched: readonly WatchedFolder[]; readonly cwd: string;
  },
  argv: readonly string[],
): { readonly cmd: string[]; readonly early: EarlyStart | undefined } {
  const isMaking = watched.some(({ standIn, isInProject, isInGit }) => !standIn || isInProject || isInGit);
  const isWriting = watched.some(({ questions, settings }) => questions !== undefined || settings !== undefined);
  const kind = !canMake ? (isMaking ? 'placing' : 'moving') : isWriting ? 'writing' : isMaking ? 'making' : 'moving';
  const isApart = watched.some(({ standIn, isInProject }) => standIn && isInProject);
  const [numbers = '', usual = '', program = ''] = args.after[kind];
  const filter = isApart && (kind === 'making' || kind === 'writing') ? args.going[kind] : usual;
  const [listed, watching] = [real(file), String(list.watching)];
  return {
    cmd: [...before, ...variableArgs(variables), ...args.before, listed, watching, HOST_FOLDER, cwd, numbers, filter, program, ...argv],
    early: language === 'bun' ? undefined : {
      cmd: [...before, ...args.before, '', '0', HOST_FOLDER, '/', numbers, '', program],
      list: listed,
      begin: told([listed]),
      tell: (env, lastWord) => {
        const all = Object.entries({ ...env, ...variables });
        return told([listed, watching, cwd, lastWord, filter, String(all.length), ...all.flat(), ...argv]);
      },
    },
  };
}
