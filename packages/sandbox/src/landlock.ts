import { existsSync, lstatSync, readdirSync, type Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isClosedInOtherHome } from './account-homes.ts';
import { ContainmentUnavailableError } from './backends.ts';
import { browserHome, otherBrowserFolders } from './browser-profiles.ts';
import { BUN_SCRIPTS, type BunLists, listsForBun, TAKES_LIBRARY } from './bun-lists.ts';
import { DATABASE_SOCKETS, databaseSockets } from './database-sockets.ts';
import type { ForGit } from './git-box.ts';
import type { GitCommand } from './git-command.ts';
import { foldersWithoutLinks } from './git-dir.ts';
import type { LandlockRights } from './git-steps.ts';
import { landlockArgs, type LandlockEntry, type LandlockHelper, landlockText, type SignalHelper, withSignalHelper } from './landlock-helper.ts';
import { callsForLandlock, LANDLOCK_HAS_SCOPES, LANDLOCK_HAS_SOCKETS } from './mounts.ts';
import { IS_COMPILED, LEAVING_BUN_ARGS, SHELL_STARTS } from './own-bun.ts';
import {
  assertNotForbiddenSystemCwd,
  browsersToCome,
  closedInHome,
  collectRelocatedSensitiveEnvPaths,
  ensurePrivateSafeTmpCwd,
  escapesRelative,
  FolderSet,
  FORBIDDEN_SYSTEM_PREFIXES,
  FORBIDDEN_SYSTEM_ROOTS,
  isPathAtOrInside,
  isPathEqual,
  isInOneOf,
  isPathStrictlyInside,
  isProtectedCoverRoot,
  isV4GoodVibesWorktreePath,
  leadsElsewhere,
  listGoodVibesProductHomes,
  movedProfiles,
  type OwnProfile,
  remembered,
  rememberedRealPaths,
} from './paths.ts';
import { LINUXBREW_FOLDER, programPlaces } from './program-folders.ts';
import { runLaterPlaces } from './run-later.ts';
import type { FoldersNotToChange } from './refused-changes.ts';
import { rulesInFile } from './seatbelt-start.ts';
import { showWay, type SharedTmp } from './session-folder.ts';
import { closedIn, closedNamesIn, type GitFolder, type Submodule, worktreesOf } from './worktree-git.ts';

/** Linux takes no single argument of 128 KiB or more. */
const MAX_CONFIG_BYTES = 128 * 1024;

const LANDLOCK_BUN_LAUNCHER = [
  'import { constants, fstatSync, readFileSync, readlinkSync, realpathSync, statSync, unlinkSync } from "node:fs";',
  'import { dlopen, FFIType, ptr } from "bun:ffi";',
  'const rawCfg = process.argv[1];',
  'const cmd = process.argv.slice(2);',
  'if (!rawCfg || cmd.length === 0) {',
  '  process.stderr.write("landlock-launcher: missing command\\n");',
  '  process.exit(126);',
  '}',
  '// It is in a file if it is too long for an argument. Nobody else needs that.',
  'const isInFile = rawCfg.startsWith("/");',
  'const cfg = JSON.parse(isInFile ? readFileSync(rawCfg, "utf8") : rawCfg);',
  'if (isInFile) unlinkSync(rawCfg);',
  'const LIBS = ["libc.so.6", "libc.musl-x86_64.so.1", "libc.musl-aarch64.so.1", "libc.so"];',
  'let libName = null;',
  'let scCreate = null;',
  'for (const candidate of LIBS) {',
  '  try {',
  '    scCreate = dlopen(candidate, { syscall: { args: [FFIType.i64, FFIType.ptr, FFIType.u64, FFIType.u32], returns: FFIType.i64 } }).symbols.syscall;',
  '    libName = candidate;',
  '    break;',
  '  } catch {}',
  '}',
  'if (!libName || !scCreate) {',
  '  process.stderr.write("landlock-launcher: failed to open libc\\n");',
  '  process.exit(126);',
  '}',
  'const scAdd = dlopen(libName, { syscall: { args: [FFIType.i64, FFIType.i32, FFIType.u32, FFIType.ptr, FFIType.u32], returns: FFIType.i64 } }).symbols.syscall;',
  'const scRestrict = dlopen(libName, { syscall: { args: [FFIType.i64, FFIType.i32, FFIType.u32], returns: FFIType.i64 } }).symbols.syscall;',
  'const libc = dlopen(libName, {',
  '  open: { args: [FFIType.cstring, FFIType.i32], returns: FFIType.i32 },',
  '  close: { args: [FFIType.i32], returns: FFIType.i32 },',
  '  fchdir: { args: [FFIType.i32], returns: FFIType.i32 },',
  '  chdir: { args: [FFIType.cstring], returns: FFIType.i32 },',
  '  prctl: { args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64], returns: FFIType.i32 },',
  '  setenv: { args: [FFIType.cstring, FFIType.cstring, FFIType.i32], returns: FFIType.i32 },',
  '  unsetenv: { args: [FFIType.cstring], returns: FFIType.i32 },',
  '  execvp: { args: [FFIType.cstring, FFIType.ptr], returns: FFIType.i32 },',
  '}).symbols;',
  '// Back to the folder that the shell above has kept.',
  'if (libc.fchdir(9) !== 0 && libc.chdir(Buffer.from((process.env.PWD ?? "") + "\\0")) !== 0) {',
  '  process.stderr.write("landlock-launcher: the folder of the command can\'t be opened\\n");',
  '  process.exit(126);',
  '}',
  'libc.close(9);',
  'const abi = Number(cfg.abi || 1);',
  'let fsAll = (1n << 13n) - 1n;',
  'if (abi >= 2) fsAll |= 1n << 13n;',
  'if (abi >= 3) fsAll |= 1n << 14n;',
  '// The sockets of other programs: all with a path, and here the ones without. And signals to other programs.',
  `if (abi >= ${LANDLOCK_HAS_SOCKETS}) fsAll |= 1n << 16n;`,
  `const hasScopes = abi >= ${LANDLOCK_HAS_SCOPES};`,
  'const attr = new BigUint64Array([fsAll, 0n, hasScopes ? 3n : 0n]);',
  'const rfd = Number(scCreate(444n, ptr(attr), hasScopes ? 24n : 8n, 0));',
  'if (rfd < 0) {',
  '  process.stderr.write("landlock-launcher: landlock_create_ruleset failed\\n");',
  '  process.exit(126);',
  '}',
  'const O_PATH = 0o10000000;',
  'const O_CLOEXEC = 0o2000000;',
  'const O_NOFOLLOW = constants.O_NOFOLLOW ?? (process.arch === "arm64" ? 0o100000 : 0o400000);',
  'const OPEN_FLAGS = O_PATH | O_CLOEXEC | O_NOFOLLOW;',
  'const RO_DIR = ((1n << 0n) | (1n << 2n) | (1n << 3n) | (1n << 16n)) & fsAll;',
  'const RO_FILE = ((1n << 0n) | (1n << 2n) | (1n << 16n)) & fsAll;',
  // In some of Git's folders, every right but the one to make links. The others go without the one to make disks, so that each
  // kind has a right that the other one lacks: then the kernel lets no folder, with links in it, be moved from one to the other.
  'const RW_DIR = fsAll & ~(1n << 11n);',
  'const WITHOUT_LINKS = fsAll & ~(1n << 12n);',
  'const withoutLinks = new Set(cfg.withoutLinks);',
  'const RW_FILE = ((1n << 0n) | (1n << 1n) | (1n << 2n) | (1n << 14n) | (1n << 16n)) & fsAll;',
  'const pa = new Uint8Array(12);',
  'const paView = new DataView(pa.buffer);',
  'const READ = (1n << 2n) | (1n << 3n);',
  'const given = new Set();',
  '// To write to what is there, and make nothing.',
  'const PIPES = (1n << 1n) | (1n << 2n);',
  'const addRule = (fd, rights, p) => {',
  '  paView.setBigUint64(0, rights, true);',
  '  paView.setInt32(8, fd, true);',
  '  if (Number(scAdd(445n, rfd, 1, ptr(pa), 0)) >= 0) return;',
  '  process.stderr.write("landlock-launcher: landlock_add_rule failed for " + p + "\\n");',
  '  process.exit(126);',
  '};',
  'const addPaths = (paths, isRw, only) => {',
  '  for (const p of paths || []) {',
  '    const fd = libc.open(Buffer.from(p + "\\0"), OPEN_FLAGS);',
  '    if (fd < 0) continue;',
  '    try {',
  '      // There may be a link in its way by now.',
  '      if (readlinkSync("/proc/self/fd/" + fd) !== p) continue;',
  '      const st = fstatSync(fd);',
  '      if (st.isSymbolicLink()) continue;',
  '      const isDir = st.isDirectory();',
  '      addRule(fd, only ?? (p === "/proc" ? READ : isRw ? (isDir ? (withoutLinks.has(p) ? WITHOUT_LINKS : RW_DIR) : RW_FILE) : (isDir ? RO_DIR : RO_FILE)), p);',
  '      given.add(p);',
  '    } finally {',
  '      libc.close(fd);',
  '    }',
  '  }',
  '};',
  '// Folders that can lie there by the thousand, or what is in each. Every one is opened in the one above it, so no link is on the way.',
  'const addInside = (groups) => {',
  '  const { openat } = dlopen(libName, { openat: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 } }).symbols;',
  '  const FOLDER = OPEN_FLAGS | (constants.O_DIRECTORY ?? (process.arch === "arm64" ? 0o40000 : 0o200000));',
  '  for (const { at, names, folders, withoutLinks, files } of groups) {',
  '    const above = libc.open(Buffer.from(at + "\\0"), FOLDER);',
  '    if (above < 0) continue;',
  '    const inEach = [[folders, FOLDER, RW_DIR], [withoutLinks, FOLDER, WITHOUT_LINKS], [files, OPEN_FLAGS, RW_FILE]]',
  '      .flatMap(([all, flags, rights]) => (all || []).map((name) => [Buffer.from(name + "\\0"), flags, rights]));',
  '    const isRight = readlinkSync("/proc/self/fd/" + above) === at;',
  '    for (const name of isRight ? names : []) {',
  '      const own = openat(above, Buffer.from(name + "\\0"), FOLDER);',
  '      if (own < 0) continue;',
  '      if (!files) addRule(own, RW_DIR, name);',
  '      for (const [entry, flags, rights] of inEach) {',
  '        const fd = openat(own, entry, flags);',
  '        if (fd < 0) continue;',
  '        if (flags === FOLDER || fstatSync(fd).isFile()) addRule(fd, rights, name);',
  '        libc.close(fd);',
  '      }',
  '      libc.close(own);',
  '    }',
  '    libc.close(above);',
  '  }',
  '};',
  'addPaths(cfg.ro, false);',
  'addPaths(cfg.rw, true);',
  'addPaths(cfg.pipes, false, PIPES);',
  'if (cfg.inside) addInside(cfg.inside);',
  '// It was started in this folder by its name, which may have led to another one.',
  'const isMissed = [cfg.ro, cfg.rw].some((paths) => paths?.includes(cfg.cwd)) && !given.has(cfg.cwd);',
  'if (cfg.cwd && (isMissed || readlinkSync("/proc/self/cwd") !== cfg.cwd)) {',
  '  process.stderr.write("goodvibes: \\"" + cfg.cwd + "\\" leads somewhere else by now: there is a link in its way that was not there before\\n");',
  '  process.exit(126);',
  '}',
  '// It ends with GoodVibes, however that ends.',
  'libc.prctl(1, 9n, 0n, 0n, 0n);',
  'if (libc.prctl(38, 1n, 0n, 0n, 0n) !== 0) {',
  '  libc.close(rfd);',
  '  process.stderr.write("landlock-launcher: prctl(PR_SET_NO_NEW_PRIVS) failed\\n");',
  '  process.exit(126);',
  '}',
  'if (cfg.filter) {',
  '  const code = Buffer.from(cfg.filter.replaceAll("ffffffff", Buffer.from(new Uint32Array([process.pid]).buffer).toString("hex")), "hex");',
  '  const program = new BigUint64Array([BigInt(code.length / 8), BigInt(ptr(code))]);',
  '  if (libc.prctl(22, 2n, BigInt(ptr(program)), 0n, 0n) !== 0) {',
  '    process.stderr.write("landlock-launcher: the filter for system calls failed\\n");',
  '    process.exit(126);',
  '  }',
  '}',
  'if (Number(scRestrict(446n, rfd, 0)) !== 0) {',
  '  libc.close(rfd);',
  '  process.stderr.write("landlock-launcher: landlock_restrict_self failed\\n");',
  '  process.exit(126);',
  '}',
  'libc.close(rfd);',
  'if (cfg.tmpdir) {',
  '  const tmpBuf = Buffer.from(String(cfg.tmpdir) + "\\0");',
  '  for (const k of ["TMPDIR", "TEMP", "TMP"]) {',
  '    const cur = process.env[k] || "";',
  '    if (!cur || cur === "/tmp" || cur === "/private/tmp" || cur === "/var/tmp") {',
  '      libc.setenv(Buffer.from(k + "\\0"), tmpBuf, 1);',
  '    }',
  '  }',
  '}',
  '// A shell gives up at a program that it finds in a closed folder on PATH, and does not go on to the next one.',
  'const has = new Set([...(cfg.ro || []), ...(cfg.rw || [])]);',
  'const isFile = (path) => { try { return statSync(path).isFile(); } catch { return false; } };',
  'const holds = new Set([...has].filter(isFile).map((path) => path.slice(0, path.lastIndexOf("/"))));',
  'const isOfUse = (folder) => {',
  '  let path = "";',
  '  try { path = folder.startsWith("/") ? realpathSync(folder) : ""; } catch {}',
  '  if (!path || holds.has(path)) return true;',
  '  while (path && !has.has(path)) path = path.slice(0, path.lastIndexOf("/"));',
  '  return path !== "";',
  '};',
  'const ofUse = (process.env.PATH || "").split(":").filter(isOfUse).join(":");',
  'if (process.env.PATH && ofUse !== process.env.PATH) { process.env.PATH = ofUse; libc.setenv(Buffer.from("PATH\\0"), Buffer.from(ofUse + "\\0"), 1); }',
  '// None comes first where there is no Bun.',
  'const beforeBun = cfg.beforeBun && ofUse.split(":").some((folder) => isFile(folder + "/bun")) ? [cfg.beforeBun] : [];',
  'const before = [...(cfg.first ? [cfg.first] : []), ...beforeBun];',
  'if (before.length > 0) libc.setenv(Buffer.from("PATH\\0"), Buffer.from([...before, process.env.PATH || ""].join(":") + "\\0"), 1);',
  'if (cfg.preload) libc.setenv(Buffer.from("LD_PRELOAD\\0"), Buffer.from([...(process.env.LD_PRELOAD ? [process.env.LD_PRELOAD] : []), cfg.preload].join(":") + "\\0"), 1);',
  'for (const [k, v] of Object.entries(cfg.env || {})) libc.setenv(Buffer.from(k + "\\0"), Buffer.from(v + "\\0"), k.startsWith("GIT_TRACE2") ? 0 : 1);',
  'libc.unsetenv(Buffer.from("BUN_BE_BUN\\0"));',
  'const argvBufs = cmd.map((s) => Buffer.from(String(s) + "\\0"));',
  'const argvPtrs = new BigUint64Array(argvBufs.length + 1);',
  'for (let i = 0; i < argvBufs.length; i += 1) argvPtrs[i] = BigInt(ptr(argvBufs[i]));',
  'argvPtrs[argvBufs.length] = 0n;',
  '// Nothing that Bun has open goes on to the command, but the file it was started with does (see "open-file.ts").',
  'let first = 3;',
  'try { if (readlinkSync("/proc/self/fd/3").includes("/goodvibes-program-")) first = 4; } catch {}',
  'dlopen(libName, { syscall: { args: [FFIType.i64, FFIType.u32, FFIType.u32, FFIType.u32], returns: FFIType.i64 } }).symbols.syscall(436n, first, 0xffffffff, 4);',
  'libc.execvp(argvBufs[0], ptr(argvPtrs));',
  'process.stderr.write("landlock-launcher: execvp failed for " + cmd[0] + "\\n");',
  'process.exit(127);',
].join('\n');

/** Folders with something closed in them, and which names in each: `never`, or `later` for a folder that is missing. */
type Held = Map<string, Map<string, 'never' | 'later'>>;

/** Adds a folder to them. `worktrees`: the folders with the worktrees of a repository, each with the name of the command's own. */
function hold(held: Held, worktrees: ReadonlyMap<string, string>, folder: string, closed: readonly string[]): void {
  if (held.has(folder)) return;
  const names = new Map<string, 'never' | 'later'>();
  const inMissing = new Map<string, string[]>();
  held.set(folder, names);
  for (const path of closed) {
    if (!isPathStrictlyInside(path, folder)) continue;
    const [name = ''] = relative(folder, path).split('/');
    const child = join(folder, name);
    if (child === path || lstatSync(child, { throwIfNoEntry: false })) names.set(name, 'never');
    else if (names.get(name) !== 'never') {
      names.set(name, 'later');
      inMissing.set(child, [...(inMissing.get(child) ?? []), path]);
    }
  }
  for (const [child, paths] of inMissing) if (names.get(relative(folder, child)) === 'later') hold(held, worktrees, child, paths);
  const inThis = join(folder, 'worktrees');
  if (!worktrees.has(inThis)) return;
  const isThere = lstatSync(inThis, { throwIfNoEntry: false }) !== undefined;
  names.set('worktrees', isThere ? 'never' : 'later');
  if (!isThere) hold(held, worktrees, inThis, []);
}

/** What a command may write to directly in the Git folder of a submodule, where no helper does the rest for it. */
interface OpenInside {
  readonly folders: readonly string[];
  readonly withoutLinks: readonly string[];
  readonly files: readonly string[];
}

const knownOpen = new WeakMap<Submodule, OpenInside>();

function openInside(git: Submodule): OpenInside {
  let open = knownOpen.get(git);
  if (!open) {
    const closed = new Set(closedNamesIn(git));
    const without = new Set(foldersWithoutLinks('.'));
    // The ones that GoodVibes makes for the command (see `git-later.ts`) are added.
    const folders = [...new Set([...git.folders, 'logs', 'worktrees'])].filter((name) => !closed.has(name)).sort();
    open = {
      folders: folders.filter((name) => !without.has(name)),
      withoutLinks: folders.filter((name) => without.has(name)),
      files: git.files.filter((name) => !closed.has(name)).sort(),
    };
    knownOpen.set(git, open);
  }
  return open;
}

/** The same for all of them. A repository can have thousands, so those that lie in one folder and hold the same are named together. */
function openInAll(submodules: readonly Submodule[]): readonly (OpenInside & { readonly at: string; readonly names: readonly string[] })[] {
  const groups = new Map<string, OpenInside & { readonly at: string; readonly names: string[] }>();
  for (const git of submodules) {
    const [at, open] = [dirname(git.path), openInside(git)];
    const key = [at, ...open.folders, '', ...open.withoutLinks, '', ...open.files].join('\0');
    const group = groups.get(key);
    if (group) group.names.push(basename(git.path));
    else groups.set(key, { at, names: [basename(git.path)], ...open });
  }
  return [...groups.values()];
}

/** For `GitSteps`: what is closed in the Git folder of a submodule, and what isn't. `hasWorktrees`: its folder for these was there when the command started. */
export function rightsInSubmodule(git: Submodule, hasWorktrees: boolean): LandlockRights {
  const held: Held = new Map();
  hold(held, new Map(), git.path, closedIn(git));
  if (!hasWorktrees) hold(held, new Map(), worktreesOf(git), []);
  const { folders, withoutLinks, files } = openInside(git);
  return { held, writable: new Set([...folders, ...withoutLinks, ...files].filter((name) => hasWorktrees || name !== 'worktrees').map((name) => join(git.path, name))) };
}

/**
 * What to tell the helper about the Git folder of a submodule when the command first changes something in it. `settings` is the
 * folder with the copy of its settings.
 */
export function submoduleLines(git: GitFolder, settings: string | undefined): string {
  const held: Held = new Map();
  const trees = worktreesOf(git);
  const worktrees = new Map([[trees, '']]);
  const closed = closedIn(git);
  hold(held, worktrees, git.path, closed);
  for (const path of closed) {
    for (let on = dirname(path); isPathStrictlyInside(on, git.path); on = dirname(on)) if (existsSync(on)) hold(held, worktrees, on, closed);
  }
  if (existsSync(trees)) hold(held, worktrees, trees, []);
  return landlockText([...held].flatMap(([folder, names]) => [
    ['held', folder] as const,
    ...(folder === git.path && settings ? [['settings', settings] as const] : []),
    ...(folder === trees ? [['trees', ''] as const] : []),
    ...[...names].map(([name, kind]) => [kind, name] as const),
  ]));
}

/**
 * Build a Linux Landlock confinement launcher argv invoking `SYS_landlock_create_ruleset`,
 * `SYS_landlock_add_rule`, `prctl(PR_SET_NO_NEW_PRIVS, 1)`, `SYS_landlock_restrict_self`,
 * and `execvp` directly via Bun FFI (zero `python3` dependency).
 */
export function buildLandlockWrappedCommand(
  argv: readonly string[],
  options: {
    readonly launcherPath?: string | undefined;
    readonly abiVersion: number;
    readonly cwd: string;
    /** `cwd` is a real path, and the command has to be started there. */
    readonly isCheckedCwd?: boolean | undefined;
    readonly isolateNetwork?: boolean | undefined;
    readonly privateTmpDir?: string | undefined;
    readonly extraRoBinds?: readonly string[] | undefined;
    readonly extraRwBinds?: readonly string[] | undefined;
    readonly readOnlyCwd?: boolean | undefined;
    readonly homeDir?: string | undefined;
    /** Repositories around the shown folders (`gitAccessFor`): readable, and no more writable than without them. */
    readonly around?: readonly string[] | undefined;
    /** The file of GoodVibes itself, for a command that it runs as Bun. It can lie in a folder that is closed. */
    readonly ownProgram?: string | undefined;
    /** The folder of `gitIdentityFolder`. */
    readonly gitIdentity?: string | undefined;
    /** Only with `helper`: what a program gets when it opens the person's own settings for Git, and where these are. */
    readonly settingsCover?: { readonly file: string; readonly places: ReadonlySet<string> } | undefined;
    /** Other folders with settings, see `wrapContainedCommand`. */
    readonly settingsFolders?: ReadonlyArray<string | undefined> | undefined;
    /** Files with settings of the person that are closed for writing alone. */
    readonly openSettings?: ReadonlySet<string> | undefined;
    readonly forGit?: ForGit | undefined;
    /** The home folder and other folders of the person that a command may read and write, except for what is denied in them. */
    readonly ownFolders?: readonly string[] | undefined;
    /** The home folder a program has for itself. It lies in GoodVibes' own folder, which stays closed otherwise. */
    readonly ownHome?: string | undefined;
    /** See `wrapContainedCommand`. */
    readonly ownProfile?: OwnProfile | undefined;
    /** What starts the command, put before it. */
    readonly before?: readonly string[] | undefined;
    /** `privateTmpDir` lies in GoodVibes' own folder as well. */
    readonly isSessionTmp?: boolean | undefined;
    /** The folder of `sessionFolder`. */
    readonly sessionFolder?: string | undefined;
    readonly noOtherPrograms?: boolean | undefined;
    /** Without `helper`: the `git` that comes before the real one. */
    readonly gitCommand?: GitCommand | null | undefined;
    /** With `helper`: for each Git folder, the folder with the copy of its settings that the command changes instead. */
    readonly gitSettings?: ReadonlyMap<string, string> | undefined;
    /** With `helper`: for each Git folder with submodules, where to ask about these (see `helper-questions.ts`). */
    readonly questions?: ReadonlyMap<string, string> | undefined;
    /** Does what Landlock can't allow. Without it, nothing can be made, deleted or renamed beside something closed. */
    readonly helper?: LandlockHelper | null | undefined;
    /** Without `helper`: answers where a signal may go. */
    readonly signalHelper?: SignalHelper | null | undefined;
    /** With one of the helpers: what the ids of the session's commands begin with. */
    readonly session?: string | undefined;
    /** With `signalHelper`: the file for what is worth telling, as in `shared`. */
    readonly taken?: string | undefined;
    /** Without `helper`: gets the folders in which that is so. */
    readonly tellFolders?: ((folders: FoldersNotToChange) => void) | undefined;
    /** Only with `helper`: Git folders that are open although they lie in a closed one, except for what is fixed in them. */
    readonly gitFoldersInFixed?: readonly { readonly path: string; readonly fixed: readonly string[] }[] | undefined;
    /**
     * Only with `helper`: the folders with the worktrees of a repository, and which one in each is the command's own. The
     * others are changed through the helper alone.
     */
    readonly worktrees?: ReadonlyMap<string, string> | undefined;
    /** The Git folders outside the project that the command may write to. */
    readonly gitFolders?: readonly string[] | undefined;
    /** Without `helper`: the Git folders of submodules that the command may write to, except for what is closed in them. */
    readonly submodules?: readonly Submodule[] | undefined;
    /** Only with `helper`: what the commands of a session have in `/tmp` and `/dev/shm`. */
    readonly shared?: SharedTmp | undefined;
  },
): string[] {
  if (options.isolateNetwork) {
    throw new ContainmentUnavailableError(
      `Refused to run with isolateNetwork=true under Linux Landlock (ABI v${options.abiVersion}): Landlock restricts TCP bind/connect only and cannot block UDP/DNS/QUIC egress (requires bwrap --unshare-net or macOS Seatbelt).`,
    );
  }
  const realCwd = assertNotForbiddenSystemCwd(options.cwd, 'Landlock working directory');
  if (options.isCheckedCwd && realCwd !== options.cwd) throw leadsElsewhere(options.cwd);
  const rawHome = options.homeDir ?? (process.env['HOME']?.trim() || homedir());
  const resolveRealOrParent = rememberedRealPaths();
  const realHome = rawHome ? resolveRealOrParent(rawHome) : '';
  const productHomes = listGoodVibesProductHomes(realHome);
  const relocatedEnvEntries = [
    ...collectRelocatedSensitiveEnvPaths(realHome || rawHome),
    ...movedProfiles(realHome),
    ...otherBrowserFolders(realHome, [realCwd, ...(options.extraRwBinds ?? []), ...(options.extraRoBinds ?? [])]),
  ];
  const runLater = runLaterPlaces(realHome, 'linux', options.extraRwBinds);
  const isRealCwdGoodVibesWorktree = isV4GoodVibesWorktreePath(realCwd, realHome);
  const deniedTargets = [
    ...(realHome ? closedInHome(realHome).map((s) => join(realHome, s)) : []),
    ...productHomes,
    ...relocatedEnvEntries.map((e) => e.path),
  ];
  const expandLandlockTargets = (targets: readonly string[]): string[] =>
    targets.flatMap((d) => {
      const list = [d];
      try {
        const resolved = resolveRealOrParent(d);
        if (
          resolved !== d
          && !isProtectedCoverRoot(resolved)
          && !(realHome && (resolved === realHome || !escapesRelative(relative(resolved, realHome))))
        ) {
          list.push(resolved);
        }
      } catch {
        // ignore
      }
      return list;
    });
  const expandedProductHomes = expandLandlockTargets(productHomes);
  const expandedDenied = expandLandlockTargets(deniedTargets);
  const expandedWriteDenied = [...expandedDenied, ...expandLandlockTargets(runLater.map(({ path }) => path))];
  const isWorktreeExemptProductHome = (d: string, target: string, isV4Wt: boolean): boolean =>
    isV4Wt
    && expandedProductHomes.some((ph) => isPathEqual(d, ph))
    && isPathStrictlyInside(target, d);
  if (
    expandedDenied.some(
      (d) => !isWorktreeExemptProductHome(d, realCwd, isRealCwdGoodVibesWorktree) && !escapesRelative(relative(d, realCwd)),
    )
  ) {
    throw new Error(`Refused to sandbox command with working directory inside sensitive path (${realCwd}).`);
  }

  // A worktree in GoodVibes' own folder is open, although that folder is closed.
  const isIn = (all: FolderSet, others: FolderSet, path: string, isV4Wt: boolean): boolean =>
    (isV4Wt && !expandedProductHomes.includes(path) ? others : all).holds(path);
  const withoutProductHomes = (paths: readonly string[]): FolderSet => new FolderSet(paths.filter((path) => !expandedProductHomes.some((home) => isPathEqual(path, home))));
  const denied = new FolderSet(expandedDenied);
  const deniedButHomes = withoutProductHomes(expandedDenied);
  const writeDenied = new FolderSet(expandedWriteDenied);
  const writeDeniedButHomes = withoutProductHomes(expandedWriteDenied);
  // They close no folder that they would lie in, because there is nothing in it to protect yet. But none is opened as a whole.
  const toCome = browsersToCome(realHome, 'linux');
  const browsers = new FolderSet(toCome);
  const overlapsDenied = (candidate: string, allowV4WorktreeRo = false): boolean =>
    isIn(denied, deniedButHomes, candidate, allowV4WorktreeRo) || denied.hasOneIn(candidate);
  const overlapsWriteDenied = (candidate: string): boolean => writeDenied.holds(candidate) || writeDenied.hasOneIn(candidate);

  const isSafeLandlockExtra = (candidate: string, isWritable: boolean, allowV4WorktreeRo = false): boolean => {
    const norm = candidate.length > 1 ? candidate.replace(/\/+$/, '') : candidate;
    if (
      norm === '/'
      || norm === '/tmp'
      || norm === '/private/tmp'
      || norm === '/var/tmp'
      || norm.startsWith('/var/tmp/')
      || norm === '/dev/shm'
      || norm.startsWith('/dev/shm/')
    ) {
      return false;
    }
    if (isClosedInOtherHome(norm, realHome)) return false;
    if (
      FORBIDDEN_SYSTEM_ROOTS.has(norm)
      || FORBIDDEN_SYSTEM_PREFIXES.some((prefix) => norm.startsWith(prefix))
    ) {
      return false;
    }
    if (realHome && (norm === realHome || !escapesRelative(relative(norm, realHome)))) return false;
    if (isWritable ? overlapsWriteDenied(norm) : overlapsDenied(norm, allowV4WorktreeRo)) return false;
    if (isWritable && (norm === '/opt' || norm.startsWith('/opt/') || norm === '/nix' || norm.startsWith('/nix/'))) {
      return false;
    }
    return true;
  };

  const roSet = new Set<string>();
  /**
   * A right is only given for a path without a link in it. Not for what lies in the project: a command may have put a link
   * there, and the path would then name another place than the one that was checked.
   */
  const inRealFolder = (path: string): string => join(resolveRealOrParent(dirname(path)), basename(path));
  const addRoIfExists = (p: string): void => {
    if (p && existsSync(p)) roSet.add(inRealFolder(p));
  };
  // Everything in `/proc` can be read: Bun and other programs read their own memory map there when they start, and give up
  // without it, and ones that can't list their open files close every number a file could have, for minutes. Each new
  // process gets a new folder, so a rule for that one alone isn't possible. What belongs to processes outside (their
  // environment, memory, open files and folders) stays closed: Landlock itself refuses that. What anybody on the computer
  // can read of them, such as the command line, is readable.
  // NEVER grant `/dev` root (Landlock traverses mountpoints, which would grant read/list access to
  // `/dev/shm`, `/dev/mqueue`, and `/dev/pts`), only explicit safe character device nodes.
  // What processors and other devices there are is asked by whatever wants to use them: browsers don't start when they see
  // that there is a list of graphics cards and can't read it.
  for (const sysRo of [
    '/usr',
    '/lib',
    '/lib64',
    '/bin',
    '/sbin',
    '/etc',
    '/proc',
    '/sys/devices',
    '/sys/bus/pci/devices',
    '/dev/null',
    '/dev/zero',
    '/dev/full',
    '/dev/random',
    '/dev/urandom',
    '/dev/tty',
    '/opt',
    '/nix/store',
  ]) {
    addRoIfExists(sysRo);
  }
  for (const path of databaseSockets()) roSet.add(inRealFolder(path));
  if (!options.isolateNetwork && existsSync('/etc/resolv.conf')) {
    try {
      const resolvSt = lstatSync('/etc/resolv.conf');
      if (resolvSt.isSymbolicLink()) {
        const realResolv = resolveRealOrParent('/etc/resolv.conf');
        if (realResolv.startsWith('/run/') && existsSync(realResolv)) {
          roSet.add(realResolv);
        }
      }
    } catch {
      // Best-effort resolv.conf target allow
    }
  }

  const ownExecPath = process.execPath && existsSync(process.execPath) ? process.execPath : '';
  const ownExecReal = ownExecPath ? resolveRealOrParent(ownExecPath) : '';
  const isBlockedSingleFileAutoBind = (candidate: string): boolean => {
    const norm = candidate.length > 1 ? candidate.replace(/[\\/]+$/, '') : candidate;
    if (
      norm === '/'
      || norm === '/root' || norm.startsWith('/root/')
      || norm === '/var/root' || norm.startsWith('/var/root/')
      || norm === '/private/var/root' || norm.startsWith('/private/var/root/')
      || norm === '/run' || norm.startsWith('/run/')
      || norm === '/var/run' || norm.startsWith('/var/run/')
      || norm === '/private/var/run' || norm.startsWith('/private/var/run/')
      || norm === '/dev/shm' || norm.startsWith('/dev/shm/')
      || FORBIDDEN_SYSTEM_ROOTS.has(norm)
      || FORBIDDEN_SYSTEM_PREFIXES.some((prefix) => norm.startsWith(prefix))
    ) {
      return true;
    }
    const isOwnRuntimeBinary = Boolean(ownExecPath && (norm === ownExecPath || norm === ownExecReal));
    if (!isOwnRuntimeBinary && isClosedInOtherHome(norm, realHome)) return true;
    if (overlapsDenied(norm)) {
      return true;
    }
    return false;
  };

  const effectiveArgv = [...argv];
  if (effectiveArgv[0] === 'bun' && !IS_COMPILED && process.execPath && existsSync(process.execPath)) {
    effectiveArgv[0] = resolveRealOrParent(process.execPath);
  }
  const effectiveBin = effectiveArgv[0];
  if (effectiveBin) {
    const resolvedBin = isAbsolute(effectiveBin) ? effectiveBin : Bun.which(effectiveBin);
    if (resolvedBin && existsSync(resolvedBin)) {
      const realBin = resolveRealOrParent(resolvedBin);
      if (!isBlockedSingleFileAutoBind(resolvedBin) && !isBlockedSingleFileAutoBind(realBin)) {
        for (const candidateBin of new Set([resolvedBin, realBin])) {
          roSet.add(inRealFolder(candidateBin));
          const parentDir = inRealFolder(dirname(candidateBin));
          if (isSafeLandlockExtra(parentDir, false)) {
            roSet.add(parentDir);
          }
        }
      }
      if (realHome) {
        const SAFE_HOME_TOOL_MGR_PREFIXES = ['.local/share/mise', '.asdf', '.nvm', '.fnm', '.volta', '.bun', '.cargo/bin', '.rustup'];
        for (const p of [resolvedBin, realBin]) {
          for (const relMgr of SAFE_HOME_TOOL_MGR_PREFIXES) {
            const mgrPath = join(realHome, relMgr);
            if ((p === mgrPath || p.startsWith(`${mgrPath}/`)) && existsSync(mgrPath) && !overlapsDenied(mgrPath)) {
              roSet.add(inRealFolder(mgrPath));
            }
          }
        }
      }
    }
  }
  // The command is nearly always a shell, so the programs it starts by name have to be readable too.
  for (const { at, source } of options.noOtherPrograms ? [] : programPlaces(process.env['PATH'], realHome)) {
    // Landlock goes by real paths and leaves links alone.
    if (source === LINUXBREW_FOLDER || (isSafeLandlockExtra(source, false) && !overlapsDenied(at))) roSet.add(source);
  }
  const safeExtraRoPaths: string[] = [];
  /** In a folder that the command sees anyway, something closed may lie in one of them. The rest of it has to stay read-only all the same. */
  const partlyClosed: string[] = [];
  const isInShownFolder = (path: string): boolean =>
    [realCwd, ...(options.ownFolders ?? [])].some((folder) => isPathStrictlyInside(path, folder))
    && !(realHome && isPathAtOrInside(realHome, path))
    && !denied.holds(path);
  for (const rawRo of options.extraRoBinds ?? []) {
    if (!rawRo || !rawRo.trim()) continue;
    const absRo = resolve(rawRo);
    const realRo = resolveRealOrParent(rawRo);
    const allowV4WorktreeRo =
      isV4GoodVibesWorktreePath(absRo, rawHome || realHome)
      && isV4GoodVibesWorktreePath(realRo, rawHome || realHome);
    if (isSafeLandlockExtra(absRo, false, allowV4WorktreeRo) && isSafeLandlockExtra(realRo, false, allowV4WorktreeRo)) {
      safeExtraRoPaths.push(realRo);
      if (existsSync(rawRo)) {
        roSet.add(realRo);
      }
    } else if ([absRo, realRo].every((path) => isSafeLandlockExtra(path, false, allowV4WorktreeRo) || isInShownFolder(path))) {
      safeExtraRoPaths.push(realRo);
      partlyClosed.push(realRo);
    }
  }
  const cwdIsReadOnly =
    Boolean(options.readOnlyCwd)
    || safeExtraRoPaths.some((ro) => isPathAtOrInside(realCwd, ro));
  // Keep existing write-only-denied toolchain/config paths readable in Landlock while strictly excluded from rwSet
  // and refusing forbidden system roots (`/proc`, `/sys`, `/run`, `/dev/shm`, `/tmp`, `/var/tmp`, foreign homes).
  // The others only where the command can read what lies around them.
  const attached = (options.extraRwBinds ?? []).filter((path) => path.trim() !== '').map((path) => resolveRealOrParent(path));
  const shown = [realCwd, ...attached, ...(options.ownFolders ?? [])];
  for (const { path: roToolchain, isOfTools } of runLater) {
    if (!existsSync(roToolchain) || !(isOfTools || shown.some((folder) => isPathAtOrInside(roToolchain, folder)))) continue;
    try {
      const realRoToolchain = resolveRealOrParent(roToolchain);
      if (isSafeLandlockExtra(roToolchain, false) && isSafeLandlockExtra(realRoToolchain, false)) {
        roSet.add(realRoToolchain);
      }
    } catch {
      // Ignore unreadable/cyclic symlink targets
    }
  }

  const effectiveRoExclusions = cwdIsReadOnly ? [...safeExtraRoPaths, realCwd] : safeExtraRoPaths;
  const rwSet = new Set<string>();
  const rwExclusions = [...expandedWriteDenied, ...effectiveRoExclusions];
  const readOnly = new FolderSet(effectiveRoExclusions);
  const isAtOrInsideAnyExclusion = (candidate: string, isV4Wt: boolean): boolean =>
    readOnly.holds(candidate) || isIn(writeDenied, writeDeniedButHomes, candidate, isV4Wt);
  const hasStrictExclusionInside = (rootDir: string): boolean => [readOnly, writeDenied, browsers].some((closed) => closed.hasOneIn(rootDir));
  const held: Held = new Map();
  const worktrees = options.worktrees ?? new Map<string, string>();
  /** Whether this is the folder of a worktree that isn't the command's own. */
  const isOtherWorktree = (path: string): boolean => worktrees.has(dirname(path)) && worktrees.get(dirname(path)) !== basename(path);
  /** What lies in a folder, except for links that lead out of it or back to it: these must not get any rights. */
  const entriesOf = remembered((folder: string): readonly { readonly child: string; readonly childReal: string; readonly entry: Dirent }[] => {
    let entries: Dirent[];
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      return [];
    }
    const real = resolveRealOrParent(folder);
    return entries.flatMap((entry) => {
      const child = join(folder, entry.name);
      try {
        // Of an entry that is no link, only the folder it lies in can have another real path.
        const childReal = entry.isSymbolicLink() ? resolveRealOrParent(child) : join(real, entry.name);
        return isPathStrictlyInside(childReal, folder) ? [{ child, childReal, entry }] : [];
      } catch {
        return [];
      }
    });
  });
  const grantRwExcludingSubtrees = (
    rootDir: string,
    isV4Wt: boolean,
    depthRemaining = 6,
  ): void => {
    if (isAtOrInsideAnyExclusion(rootDir, isV4Wt)) {
      return;
    }
    if (!hasStrictExclusionInside(rootDir) && !worktrees.has(rootDir)) {
      rwSet.add(rootDir);
      return;
    }
    if (depthRemaining <= 0) {
      // Fail closed: never grant union-additive RW to a root that still contains excluded subtrees.
      return;
    }
    hold(held, worktrees, rootDir, [...effectiveRoExclusions, ...toCome, ...expandedWriteDenied.filter((d) => !isWorktreeExemptProductHome(d, rootDir, isV4Wt))]);
    // Landlock rules are strictly union-additive along the path hierarchy: when a writable root
    // contains a sensitive path or nested read-only root, grant RW only to non-excluded sibling
    // subtrees (recursing down intermediate directories containing excluded descendants).
    for (const { child, childReal, entry } of entriesOf(rootDir)) {
      if (isAtOrInsideAnyExclusion(child, isV4Wt) || (childReal !== child && isAtOrInsideAnyExclusion(childReal, isV4Wt)) || isOtherWorktree(child)) continue;
      if (hasStrictExclusionInside(child) || (childReal !== child && hasStrictExclusionInside(childReal)) || worktrees.has(childReal)) {
        if (!entry.isDirectory()) continue;
        grantRwExcludingSubtrees(childReal, isV4Wt, depthRemaining - 1);
      } else {
        rwSet.add(childReal);
      }
    }
  };

  /** Everything in a Git folder except for what is fixed. The folders on the way to that are looked after. */
  const grantGitFolder = (folder: string, fixed: readonly string[]): void => {
    if (isOtherWorktree(folder)) return;
    const inside = fixed.filter((path) => isPathStrictlyInside(path, folder));
    if (inside.length === 0 && !worktrees.has(folder)) {
      rwSet.add(folder);
      return;
    }
    hold(held, worktrees, folder, inside);
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (!entry.isSymbolicLink() && !inside.includes(path)) grantGitFolder(path, inside);
    }
  };

  // Grant RO access to a folder, or to its non-sensitive children if it contains denied targets: then it is added to `inPart`.
  const grantRo = (root: string, isV4Wt: boolean, inPart?: Set<string>): void => {
    if (!denied.hasOneIn(root) && !browsers.hasOneIn(root)) {
      roSet.add(root);
      return;
    }
    if (inPart?.has(root)) return;
    inPart?.add(root);
    const isClosed = (path: string): boolean => (inPart ? isIn(denied, deniedButHomes, path, isV4Wt) : overlapsDenied(path, isV4Wt));
    for (const { child, childReal } of entriesOf(root)) {
      if (!isClosed(child) && (childReal === child || !isClosed(childReal))) {
        grantRo(childReal, isV4Wt, inPart);
      }
    }
  };
  /** What is read-only only in part. The helper lists these folders for the command. */
  const readInPart = new Set<string>();
  for (const path of partlyClosed) grantRo(path, false, readInPart);
  for (const top of options.around ?? []) grantRo(top, isV4GoodVibesWorktreePath(top, realHome));
  if (cwdIsReadOnly) {
    // Never add a read-only cwd to rwSet.
    grantRo(realCwd, isRealCwdGoodVibesWorktree, readInPart);
  } else {
    grantRwExcludingSubtrees(realCwd, isRealCwdGoodVibesWorktree);
    // When realCwd had only nested extraRoBinds excluded (no sensitive read-denied subtrees),
    // keep realCwd readable so directory listings and reads inside realCwd succeed.
    if (!rwSet.has(realCwd) && !denied.hasOneIn(realCwd) && !browsers.hasOneIn(realCwd)) roSet.add(realCwd);
  }
  const effectiveTmp = options.privateTmpDir?.trim()
    ? options.privateTmpDir.trim()
    : ensurePrivateSafeTmpCwd('goodvibes-sandbox-tmp');
  const tmpTarget = assertNotForbiddenSystemCwd(effectiveTmp, 'Landlock private temp directory');
  if (options.isSessionTmp) {
    rwSet.add(tmpTarget);
  } else if (existsSync(tmpTarget) && !overlapsDenied(tmpTarget)) {
    grantRwExcludingSubtrees(tmpTarget, false);
  }
  if (existsSync('/dev/null')) rwSet.add('/dev/null');
  if (existsSync('/dev/tty')) rwSet.add('/dev/tty');
  for (const rawRw of options.extraRwBinds ?? []) {
    if (!rawRw || !existsSync(rawRw)) continue;
    const absRw = resolve(rawRw);
    const realRw = resolveRealOrParent(rawRw);
    if (!isSafeLandlockExtra(absRw, true) || !isSafeLandlockExtra(realRw, true)) continue;
    if (
      rwExclusions.some((ex) => isPathAtOrInside(realRw, ex))
      || (cwdIsReadOnly && isPathAtOrInside(realRw, realCwd))
    ) {
      continue;
    }
    grantRwExcludingSubtrees(realRw, false);
    if (!rwSet.has(realRw) && !denied.hasOneIn(realRw) && !browsers.hasOneIn(realRw)) {
      roSet.add(realRw);
    }
  }

  const openIn = (roots: readonly string[]): void => {
    for (const folder of runLater.flatMap(({ open }) => open).map((path) => resolveRealOrParent(path))) {
      if (roots.some((root) => isPathStrictlyInside(folder, root)) && !overlapsDenied(folder) && !readOnly.holds(folder) && !readOnly.hasOneIn(folder)) rwSet.add(folder);
    }
  };
  openIn(cwdIsReadOnly ? attached : [realCwd, ...attached]);

  if (options.ownHome) rwSet.add(options.ownHome);
  for (const path of options.ownProfile?.reads ?? []) if (existsSync(path)) roSet.add(resolveRealOrParent(path));
  for (const path of options.ownProfile?.writes ?? []) if (existsSync(path)) rwSet.add(resolveRealOrParent(path));
  if (options.ownProgram) roSet.add(options.ownProgram);
  if (options.gitIdentity) roSet.add(options.gitIdentity);
  for (const folder of options.settingsFolders ?? []) if (folder) roSet.add(folder);
  for (const path of options.openSettings ?? []) roSet.add(path);
  for (const path of [...(options.gitCommand?.readable ?? []), ...(options.forGit?.reads ?? [])]) roSet.add(path);
  for (const path of [...(options.gitCommand?.writable ?? []), ...(options.forGit?.writes ?? [])]) rwSet.add(path);
  // Git gives up when it can't open the person's own settings, so it gets others in their place.
  const globalGitSettings = options.forGit?.settings ?? (options.gitIdentity ? join(options.gitIdentity, '0') : '/dev/null');
  const ownBrowserHome = options.ownHome ? {} : browserHome(tmpTarget);
  const withoutLinks = new Set(options.helper ? [] : options.gitFolders?.flatMap(foldersWithoutLinks));
  const later = options.gitCommand?.later;
  // What can be written to as a whole has nothing in it that is closed for another reason.
  const isOpen = remembered((path) => isSafeLandlockExtra(path, true));
  const inside = {
    ofCommand: later && later.names.length > 0 ? [{ at: later.dir, names: later.names }] : [],
    ofSubmodules: openInAll((options.submodules ?? []).filter(({ project, path }) => isOpen(project) || isOpen(path))),
  };
  const takesLibrary = TAKES_LIBRARY.test(basename([...(options.before ?? []), ...effectiveArgv][0] ?? ''));
  const config = (bun: BunLists | null = null, hasSubmodules = true): string => JSON.stringify({
    ro: [...roSet, ...(bun?.readable ?? [])],
    rw: [...rwSet],
    inside: [...inside.ofCommand, ...(hasSubmodules ? inside.ofSubmodules : [])],
    pipes: options.forGit?.pipes ?? [],
    withoutLinks: [...rwSet].filter((path) => isInOneOf(path, withoutLinks)),
    ...(options.isCheckedCwd ? { cwd: realCwd } : {}),
    abi: options.abiVersion,
    filter: callsForLandlock(options.abiVersion)?.[options.signalHelper ? 'withoutLocal' : 'unanswered'] ?? '',
    tmpdir: tmpTarget,
    env: { GIT_CONFIG_GLOBAL: globalGitSettings, ...ownBrowserHome, ...options.gitCommand?.env, ...(bun && takesLibrary ? { GV_BUN: bun.place } : {}) },
    ...(options.gitCommand ? { first: options.gitCommand.folder } : {}),
    ...(!bun ? {} : takesLibrary ? { preload: bun.library } : { beforeBun: join(bun.place, BUN_SCRIPTS) }),
  });
  const grantGitFoldersInFixed = (): void => {
    for (const git of options.gitFoldersInFixed ?? []) {
      if (isSafeLandlockExtra(git.path, true)) grantGitFolder(git.path, git.fixed);
    }
  };
  /** For the launcher, the shortest first. */
  const configs: string[] = [];
  if (!options.helper) {
    configs.push(config(null, false));
    grantGitFoldersInFixed();
    configs.push(config());
  }
  for (const folder of options.ownFolders ?? []) {
    const readable = new Set(roSet);
    grantRwExcludingSubtrees(folder, false);
    openIn([folder]);
    grantRo(folder, false);
    for (const path of rwSet) if (!readable.has(path)) roSet.delete(path);
  }
  const canList = (folder: string): boolean => isInOneOf(folder, roSet) || isInOneOf(folder, rwSet);
  /** The folders above each one of the command that have to be listed in another way, and whether they are closed: then only the way through them may be seen. */
  const foldersAbove = (): readonly { readonly folder: string; readonly above: readonly { readonly at: string; readonly isClosed: boolean }[] }[] => {
    const seen = new Set<string>();
    return [realCwd, ...(options.ownFolders ?? []), ...(options.ownHome ? [options.ownHome] : [])].map((folder) => {
      const above: { at: string; isClosed: boolean }[] = [];
      for (let at = dirname(folder), below = folder; at !== below && !seen.has(at); below = at, at = dirname(at)) {
        seen.add(at);
        if (!held.has(at) && !canList(at)) above.push({ at, isClosed: denied.holds(at) });
      }
      return { folder, above };
    });
  };
  /** What Bun needs where nobody answers for these folders: with `helper` in a command without a session, though not for the ones it looks after. */
  const listsForIt = (): BunLists | null => {
    if (options.noOtherPrograms) return null;
    // What else lies above the folders of the person that the command may read is no business of Bun's, and it would stop at a file that it can't read.
    const isOwn = ({ at, isClosed }: { readonly at: string; readonly isClosed: boolean }): boolean => !isClosed && (options.ownFolders ?? []).some((own) => isPathAtOrInside(at, own));
    const allAbove = foldersAbove();
    const unlisted = [
      ...(options.helper ? [] : [...held.keys()].filter((folder) => !canList(folder))),
      ...allAbove.flatMap(({ above }) => above.filter(isOwn).map(({ at }) => at)),
    ];
    const reached = allAbove.flatMap(({ folder, above }) => (above.every(isOwn) ? [] : [folder]));
    return unlisted.length > 0 || reached.length > 0 ? listsForBun(rawHome, options.sessionFolder, unlisted, reached) : null;
  };
  if (options.helper) {
    grantGitFoldersInFixed();
    const bun = options.shared ? null : listsForIt();
    /** The folders above the ones of the command. They can be listed, but not what else is in them. */
    const entriesAbove = (shared: SharedTmp): readonly LandlockEntry[] => foldersAbove().flatMap(({ folder, above }) => {
      const way = above.some(({ isClosed }) => isClosed) ? showWay(shared.above, folder) : null;
      return above.flatMap(({ at, isClosed }): readonly LandlockEntry[] => {
        if (!isClosed) return [['above', at]];
        const instead = way?.(at);
        return instead ? [['above', at], ['instead', instead]] : [];
      });
    });
    /** The project itself, or a folder in it, but not one of Git's. */
    const isOfProject = (folder: string): boolean => isPathAtOrInside(folder, realCwd) && !(realHome && isPathAtOrInside(realHome, folder))
      && !worktrees.has(folder) && !worktrees.has(join(folder, 'worktrees'));
    const list: LandlockEntry[] = [
      ['abi', String(options.abiVersion)],
      ['databases', DATABASE_SOCKETS],
      ...(options.session === undefined ? [] : [['session', options.session] as const]),
      ...(options.gitFolders ?? []).map((path) => ['git', path] as const),
      ...(options.isCheckedCwd ? [['cwd', realCwd] as const] : []),
      ['tmpdir', tmpTarget],
      ['set', `GIT_CONFIG_GLOBAL=${globalGitSettings}`],
      ...Object.entries(ownBrowserHome).map(([name, value]) => ['set', `${name}=${value}`] as const),
      ...(options.settingsCover
        ? [['cover', options.settingsCover.file] as const, ...[...options.settingsCover.places].filter((path) => existsSync(path)).map((path) => ['covered', path] as const)]
        : []),
      ...[...roSet].map((path) => [path === '/proc' ? 'read' : 'ro', path] as const),
      ...[...rwSet].map((path) => ['rw', path] as const),
      ...(options.forGit?.pipes ?? []).map((path) => ['pipes', path] as const),
      ...[...held].flatMap(([folder, names]) => [
        ['held', folder] as const,
        ...(isInOneOf(folder, roSet) ? [] : [['unread', ''] as const]),
        ...(isOfProject(folder) ? [['project', ''] as const] : []),
        ...(options.gitSettings?.has(folder) ? [['settings', options.gitSettings.get(folder) ?? ''] as const] : []),
        ...(worktrees.has(folder) ? [['trees', worktrees.get(folder) ?? ''] as const] : []),
        ...(options.questions?.has(folder) ? [['asks', options.questions.get(folder) ?? ''] as const] : []),
        ...[...names].map(([name, kind]) => [kind, name] as const),
      ]),
      ...[...readInPart].filter((folder) => !held.has(folder)).map((folder) => ['above', folder] as const),
      ...(options.shared
        ? [
            ['list', options.shared.path] as const,
            ['list', options.shared.above] as const,
            ...entriesAbove(options.shared),
            ['shared', options.shared.path] as const,
            ['names', options.shared.names] as const,
            ['taken', options.shared.taken] as const,
            ...(options.shared.memory ? [['list', options.shared.memory] as const, ['memory', options.shared.memory] as const] : []),
            // The name tmux would take in `/tmp` belongs to the person's own one, if that is running. No path to a socket is
            // longer than 107 bytes.
            Buffer.byteLength(join(tmpTarget, `tmux-${process.getuid?.() ?? 0}`, 'default')) < 108
              ? ['set', `TMUX_TMPDIR=${tmpTarget}`] as const
              : ['tmux', join(options.shared.path, `goodvibes-tmux-${Bun.hash(options.shared.names).toString(36)}`)] as const,
            ['pool', options.shared.pool] as const,
            ...(options.shared.poolInTmp ? [['brief', options.shared.poolInTmp] as const] : []),
          ]
        : []),
      ...(bun
        ? [
            ...bun.readable.map((path) => ['ro', path] as const),
            ...(takesLibrary ? [['set', `GV_BUN=${bun.place}`] as const, ['preload', bun.library] as const] : [['for-bun', join(bun.place, BUN_SCRIPTS)] as const]),
          ]
        : []),
    ];
    return landlockArgs(options.helper, list, [...(options.before ?? []), ...effectiveArgv], options.noOtherPrograms);
  }
  configs.push(config(listsForIt()));
  options.gitCommand?.setRights?.({ held, writable: rwSet });
  options.tellFolders?.({ held, canList, cwd: realCwd, home: realHome });
  const all = configs.at(-1) ?? '';
  // Without a file, a command that writes to the folders of the person or of submodules gets an error.
  const configJson = Buffer.byteLength(all) < MAX_CONFIG_BYTES
    ? all
    : rulesInFile(rawHome, all) ?? configs.findLast((text) => Buffer.byteLength(text) < MAX_CONFIG_BYTES) ?? all;
  const launcherPath = options.launcherPath?.trim() || process.execPath;
  const launched = ['/bin/sh', '-c', SHELL_STARTS, 'sh', launcherPath, ...LEAVING_BUN_ARGS, '-e', LANDLOCK_BUN_LAUNCHER, '--', configJson, ...(options.before ?? []), ...effectiveArgv];
  return options.signalHelper ? withSignalHelper(options.signalHelper, options, launched) : launched;
}
