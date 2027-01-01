/**
 * A small sandbox for the Git runs of GoodVibes itself that write nothing into a project. Commands work in the same folders
 * at the same time and can exchange any of them for a link to `~/.ssh`, and Git goes wherever a path leads. So it reaches
 * the folders it was given, as they were opened here, and nothing else. What it stores goes into the folders that are given
 * as `writes`. Every reply waits for several such runs, so this has to take next to no time: the sandbox of the commands
 * takes several times as long as Git itself.
 */
import { closeSync, existsSync, fstatSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname } from 'node:path';
import { detectBubblewrapPath, detectLandlockBackend, detectSeatbeltPath, runBackendSyncProbe } from './backends.ts';
import { openPlace } from './folder-handle.ts';
import { detectLandlockHelper } from './landlock-helper.ts';
import { sandboxNameOf } from './mac-process-tree.ts';
import { withCheckedMounts } from './mount-check.ts';
import { callsForLandlock, mountArgs, PERL, type Mount } from './mounts.ts';
import { isPathAtOrInside, macPathVariants, realPath, resolveRealOrParent } from './paths.ts';
import { serviceName } from './process-start.ts';
import { escapeSbplString, MAC_SYSTEM_FOLDERS, withReadableTexts } from './seatbelt.ts';

/** What one run of Git reaches, by real paths. */
export interface GitReach {
  /** Folders and files that others change as well. */
  readonly reads: readonly string[];
  /** Folders. */
  readonly writes: readonly string[];
  /** The same in GoodVibes' own folder: no command can put something else in their place. */
  readonly ownReads?: readonly string[] | undefined;
  readonly ownWrites?: readonly string[] | undefined;
  /** Folders in those of `ownReads` with pipes that it also writes to. It can't make anything there or take it away. */
  readonly pipes?: readonly string[] | undefined;
  /** Links that Git goes through to something of all that. */
  readonly links?: readonly string[] | undefined;
  /** It may read everything, with the person's own settings. For a run that takes no file of the project and so can't give one away. */
  readonly seesAll?: boolean | undefined;
}

/** For a Git run of GoodVibes itself in the sandbox of the commands, and for its hooks: what it needs of GoodVibes' own folder. */
export interface ForGit {
  /** The file, in one of `reads`, that stands in for the settings of the person and of the computer. Without it, they are as for any command. */
  readonly settings?: string | undefined;
  readonly reads: readonly string[];
  /** Folders. */
  readonly writes: readonly string[];
  /** Folders in those of `reads` with pipes that it also writes to, as in `GitReach`. */
  readonly pipes?: readonly string[] | undefined;
  /** Links that it goes through to something it is shown. */
  readonly links?: readonly string[] | undefined;
  /** It makes no files in the project. So nothing stands where a closed file is missing, which Git would take for a new one. */
  readonly makesNoFiles?: boolean | undefined;
}

export interface BoxedGit {
  /** Git, and what it is started through. */
  readonly cmd: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  /** To be called once it has ended, and also when it could not be started: the sandbox is made from folders that are open here. */
  readonly ended: () => void;
}

const LINUX_FOLDERS = ['/usr', '/lib', '/lib64', '/bin', '/sbin', '/etc', '/opt', '/nix/store', '/gnu/store', '/dev/urandom', '/dev/random', '/dev/zero'];

/** Whether every sandbox on Linux shows it, with the links in it. */
export const isInSystemFolder = (path: string): boolean => LINUX_FOLDERS.some((folder) => isPathAtOrInside(path, folder));

/** The rights of Landlock as `setpriv` names them, one bit for each, and since which version of Landlock there is one. */
const RIGHTS: ReadonlyArray<readonly [name: string, since: number]> = [
  ['execute', 1], ['write-file', 1], ['read-file', 1], ['read-dir', 1], ['remove-dir', 1], ['remove-file', 1], ['make-char', 1], ['make-dir', 1],
  ['make-reg', 1], ['make-sock', 1], ['make-fifo', 1], ['make-block', 1], ['make-sym', 1], ['refer', 2], ['truncate', 3],
];
/** A file has no others. */
const OF_FILES = ['execute', 'read-file'];

interface Rule {
  readonly path: string;
  readonly rights: readonly string[];
}

interface Place {
  readonly path: string;
  readonly isFolder: boolean;
}

const rulesFor = (reads: readonly Place[], writes: readonly string[], pipes: readonly string[], known: readonly string[]): readonly Rule[] => [
  ...reads.map(({ path, isFolder }) => ({ path, rights: isFolder ? [...OF_FILES, 'read-dir'] : OF_FILES })),
  ...writes.map((path) => ({ path, rights: known.filter((right) => !['make-char', 'make-block', 'make-sock'].includes(right)) })),
  ...pipes.map((path) => ({ path, rights: ['read-file', 'write-file'] })),
  { path: '/dev/null', rights: ['read-file', 'write-file'] },
];

/** Sets the rules itself. */
const PERL_BOX = String.raw`
my ($numbers, $all, $rules) = splice @ARGV, 0, 3;
my %n = split /[=,]/, $numbers;
$_ += 0 for values %n;
delete $ENV{PERL_BADLANG};
my $which = pack 'Q', $all;
my $set = syscall($n{landlock_create_ruleset}, $which, 8, 0);
$set >= 0 or die "the sandbox for Git could not be made: $!\n";
for (split /\n/, $rules) {
  my ($rights, $path) = split / /, $_, 2;
  my $fd = syscall($n{openat}, -100, $path, 0x280000, 0);
  $fd >= 0 or die "the sandbox for Git could not be made: $path: $!\n";
  my $rule = pack 'Q l', $rights, $fd;
  syscall($n{landlock_add_rule}, $set, 1, $rule, 0) == 0 or die "the sandbox for Git could not be made: $path: $!\n";
  syscall($n{close}, $fd);
}
syscall($n{prctl}, 38, 1, 0, 0, 0) == 0 or die "the sandbox for Git could not be made: $!\n";
syscall($n{landlock_restrict_self}, $set, 0) == 0 or die "the sandbox for Git could not be made: $!\n";
syscall($n{close}, $set);
exec { $ARGV[0] } @ARGV or die "$ARGV[0] could not be started: $!\n";
`;

const bitsOf = (rights: readonly string[]): number => rights.reduce((bits, right) => bits | (1 << RIGHTS.findIndex(([name]) => name === right)), 0);

const byPerl = (numbers: string, known: readonly string[], rules: readonly Rule[]): readonly string[] => [
  PERL, '-e', PERL_BOX, '--', numbers, String(bitsOf(known)), rules.map(({ path, rights }) => `${bitsOf(rights)} ${path}`).join('\n'),
];

const bySetpriv = (setpriv: string, known: readonly string[], rules: readonly Rule[]): readonly string[] => [
  setpriv, '--no-new-privs', '--landlock-access', `fs:${known.join(',')}`,
  ...rules.flatMap(({ path, rights }) => ['--landlock-rule', `path-beneath:${rights.join(',')}:${path}`]),
  '--',
];

/** Those that are not there in a sandbox without being made, each to be made. The folders of the computer have their own. */
export function missingLinks(links: readonly string[], isShown: (path: string) => boolean): readonly Mount[] {
  return links.flatMap((path) => {
    if (isShown(path) || isInSystemFolder(path)) return [];
    try {
      return [{ kind: 'symlink' as const, source: realPath(path), path }];
    } catch {
      return [];
    }
  });
}

function byBubblewrap(bwrap: string, cwd: string, { reads, writes, ownReads = [], ownWrites = [], links = [], seesAll = false }: GitReach, argv: readonly string[]): readonly string[] {
  const shown = [...reads, ...ownReads, ...writes, ...ownWrites];
  const mounts: readonly Mount[] = [
    ...[...reads, ...ownReads].map((path) => ({ kind: 'ro-bind', source: path, path }) as const),
    ...[...writes, ...ownWrites].map((path) => ({ kind: 'bind', source: path, path }) as const),
    ...(seesAll ? [] : missingLinks(links, (path) => shown.some((folder) => isPathAtOrInside(path, folder)))),
  ];
  return [
    bwrap, ...(seesAll ? ['/'] : findSystemFolders().filter((path) => !path.startsWith('/dev/'))).flatMap((path) => ['--ro-bind', path, path]),
    '--proc', '/proc', '--dev', '/dev', ...(seesAll ? [] : ['--tmpfs', '/tmp']), ...mounts.flatMap(mountArgs), '--unshare-pid', '--chdir', cwd, '--',
    ...withCheckedMounts(cwd, mounts, argv),
  ];
}

function seatbeltProfile(reads: readonly string[], writes: readonly string[], pipes: readonly string[]): string {
  const inAll = (paths: readonly string[]): string => paths.flatMap(macPathVariants).map((path) => `(subpath "${escapeSbplString(path)}")`).join(' ');
  return [
    '(version 1)', '(allow default)', '(deny file-read* file-write*)', '(allow file-read-metadata)',
    // Only to find it, see `runningFrom`.
    `(deny mach-lookup (global-name "${sandboxNameOf(serviceName())}"))`,
    `(allow file-read* (literal "/") ${inAll([...MAC_SYSTEM_FOLDERS, ...reads, ...writes])})`,
    `(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper")${writes.length > 0 ? ` ${inAll(writes)}` : ''})`,
    ...(pipes.length > 0 ? [`(allow file-write-data ${inAll(pipes)})`] : []),
    // Where the `git` of macOS remembers which one of Xcode it stands for.
    '(allow file-read* file-write* (regex #"^/private/var/folders/[^/]+/[^/]+/T/xcrun_db"))',
  ].join('\n');
}

/** The folders of the computer that programs are in, and the one of Git itself when it is somewhere else. */
let systemFolders: readonly string[] | undefined;
function findSystemFolders(): readonly string[] {
  if (systemFolders) return systemFolders;
  const there = (process.platform === 'darwin' ? MAC_SYSTEM_FOLDERS : LINUX_FOLDERS).filter((path) => existsSync(path));
  const git = Bun.which('git');
  const home = resolveRealOrParent(process.env['HOME']?.trim() || homedir());
  const more = (git === null ? [] : [git, realPath(git)]).filter((path) => !there.some((folder) => isPathAtOrInside(path, folder))).map((path) => {
    const folder = dirname(dirname(path));
    // In `~/.local` and in the home folder itself there is more than programs.
    return isPathAtOrInside(home, folder) || dirname(folder) === home ? dirname(path) : folder;
  });
  return (systemFolders = [...new Set([...there, ...more])]);
}

/** What is in sight there without being given. */
export const shownInEveryBox = (): readonly string[] => findSystemFolders();

type Launcher = (argv: readonly string[], cwd: string, reach: GitReach) => Omit<BoxedGit, 'env'>;

const throughLandlock = (start: (rules: readonly Rule[]) => readonly string[], known: readonly string[]): Launcher => (argv, _cwd, { reads, writes, ownReads = [], ownWrites = [], pipes = [], seesAll = false }) => {
  const held: number[] = [];
  const ended = (): void => {
    for (const fd of held.splice(0)) closeSync(fd);
  };
  /**
   * By its number in this process, so it is what was opened, whatever is at its path by then. Git and what is started beside it
   * don't get it: a folder that is open leads out of any sandbox but this one.
   */
  const hold = (path: string): Place => {
    const fd = openPlace(path);
    held.push(fd);
    return { path: `/proc/${process.pid}/fd/${fd}`, isFolder: fstatSync(fd).isDirectory() };
  };
  try {
    const system = (seesAll ? ['/'] : findSystemFolders()).map((path) => ({ path, isFolder: !path.startsWith('/dev/') }));
    const own = ownReads.map((path) => ({ path, isFolder: statSync(path).isDirectory() }));
    const rules = rulesFor([...system, ...own, ...reads.map(hold)], [...ownWrites, ...writes.map((path) => hold(path).path)], pipes, known);
    return { cmd: [...start(rules), ...argv], ended };
  } catch (err) {
    ended();
    throw err;
  }
};

/** Null where there is no such sandbox. Which one there is, is found out by trying, once. */
let launcher: Launcher | null | undefined;
function findLauncher(): Launcher | null {
  if (launcher !== undefined) return launcher;
  const isGood = (start: Launcher): boolean => {
    try {
      // With a folder that is held, for not every computer lets a program look at what another one has open.
      const { cmd, ended } = start(['git', '--version'], '/', { reads: [realPath('/usr')], writes: [] });
      try {
        return runBackendSyncProbe(cmd, { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0;
      } finally {
        ended();
      }
    } catch {
      return false;
    }
  };
  const landlock = detectLandlockBackend();
  if (landlock) {
    const ofKernel = RIGHTS.filter(([, since]) => since <= landlock.abiVersion).map(([name]) => name);
    const setpriv = Bun.which('setpriv', { PATH: '/usr/bin:/bin' });
    // It needs far less time than Perl, but only newer ones can do this.
    const help = setpriv ? new TextDecoder().decode(runBackendSyncProbe([setpriv, '--help'], { stdout: 'pipe', stderr: 'ignore' }).stdout) : '';
    const ofBoth = ofKernel.filter((name) => new RegExp(`^\\s+${name} - `, 'm').test(help));
    const numbers = callsForLandlock()?.numbers;
    const found = [
      ...(setpriv && ofBoth.length > 0 ? [throughLandlock((rules) => bySetpriv(setpriv, ofBoth, rules), ofBoth)] : []),
      ...(numbers !== undefined && existsSync(PERL) ? [throughLandlock((rules) => byPerl(numbers, ofKernel, rules), ofKernel)] : []),
    ].find(isGood);
    if (found) return (launcher = found);
  }
  const bwrap = detectBubblewrapPath();
  if (bwrap) {
    const found: Launcher = (argv, cwd, reach) => ({ cmd: byBubblewrap(bwrap, cwd, reach, argv), ended: () => {} });
    if (isGood(found)) return (launcher = found);
  }
  const seatbelt = detectSeatbeltPath();
  return (launcher = seatbelt === null ? null : (argv, _cwd, { reads, writes, ownReads = [], ownWrites = [], pipes = [], seesAll = false }) => ({
    cmd: [seatbelt, '-p', withReadableTexts(seatbeltProfile([...(seesAll ? ['/'] : findSystemFolders()), ...reads, ...ownReads], [...writes, ...ownWrites], pipes)), '--', ...argv],
    ended: () => {},
  }));
}

/** Whether there is such a sandbox here. Where there is none, Git runs in the one of the commands. */
export const hasGitBox = (): boolean => findLauncher() !== null;

/**
 * Whether Git can write to a repository in the sandbox of the commands. With Landlock alone it can't: no file can be made
 * beside the settings of the repository then, and Git makes one for whatever it changes.
 */
export function canGitWriteInSandbox(): boolean {
  if (detectBubblewrapPath() !== null || detectSeatbeltPath() !== null) return true;
  const landlock = detectLandlockBackend();
  return landlock !== null && detectLandlockHelper(landlock.abiVersion) !== null;
}

/** Git in this sandbox. An error, when one of the folders is somewhere else by now. */
export function boxGit(argv: readonly string[], cwd: string, reach: GitReach): BoxedGit {
  const start = findLauncher();
  if (!start) throw new Error('there is no sandbox for Git on this computer');
  // Perl says what it thinks of the language settings otherwise.
  return { ...start(argv, cwd, reach), env: { PERL_BADLANG: '0' } };
}
