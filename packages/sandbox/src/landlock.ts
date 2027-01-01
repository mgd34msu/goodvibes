import { existsSync, lstatSync, readdirSync, type Dirent, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isClosedInOtherHome } from './account-homes.ts';
import { ContainmentUnavailableError } from './backends.ts';
import type { HelpBeside, RightsBeside } from './landlock-sibling-access.ts';
import { browserHome, WITHOUT_NAMESPACES } from './browser-home.ts';
import { BUN_SCRIPTS, type BunLists, listsForBun, TAKES_LIBRARY } from './bun-lists.ts';
import type { ForGit } from './git-sandbox.ts';
import type { GitCommand } from './git-command.ts';
import type { LandlockRights } from './git-landlock-steps.ts';
import { landlockArgs, type LandlockEntry, type LandlockHelper, landlockText } from './landlock-helper.ts';
import { storesOnOtherDisks } from './landlock-file-store.ts';
import { IS_COMPILED, LEAVING_BUN_ARGS, SHELL_STARTS } from './bun-runtime.ts';
import {
  assertNotForbiddenSystemCwd,
  CLOSED_HOME_SUBPATHS,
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
import { canWatch } from './preload-library.ts';
import { LINUXBREW_FOLDER, programPlaces } from './program-folders.ts';
import type { FoldersNotToChange } from './refused-change-hints.ts';
import { toolPlaces } from './autorun-paths.ts';
import { rulesInFile } from './seatbelt-start.ts';
import { openSockets, showWay, type SharedTmp } from './session-folder.ts';
import { closedIn, closedNamesIn, type GitFolder, oncePerList, type Submodule, thoseIn, worktreesOf } from './worktree-git.ts';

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
  'const attr = new BigUint64Array([fsAll]);',
  'const rfd = Number(scCreate(444n, ptr(attr), 8n, 0));',
  'if (rfd < 0) {',
  '  process.stderr.write("landlock-launcher: landlock_create_ruleset failed\\n");',
  '  process.exit(126);',
  '}',
  'const O_PATH = 0o10000000;',
  'const O_CLOEXEC = 0o2000000;',
  'const O_NOFOLLOW = constants.O_NOFOLLOW ?? (process.arch === "arm64" ? 0o100000 : 0o400000);',
  'const OPEN_FLAGS = O_PATH | O_CLOEXEC | O_NOFOLLOW;',
  'const RO_DIR = ((1n << 0n) | (1n << 2n) | (1n << 3n)) & fsAll;',
  'const RO_FILE = ((1n << 0n) | (1n << 2n)) & fsAll;',
  'const RW_DIR = fsAll;',
  'const RW_FILE = ((1n << 0n) | (1n << 1n) | (1n << 2n) | (1n << 14n)) & fsAll;',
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
  '      addRule(fd, only ?? (p === "/proc" ? READ : isRw ? (isDir ? RW_DIR : RW_FILE) : (isDir ? RO_DIR : RO_FILE)), p);',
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
  '  for (const { at, names, folders, files } of groups) {',
  '    const above = libc.open(Buffer.from(at + "\\0"), FOLDER);',
  '    if (above < 0) continue;',
  '    const inEach = [[folders, FOLDER, RW_DIR], [files, OPEN_FLAGS, RW_FILE]]',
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
  '// What the command is to make beside something closed comes from here, with its rights (see "landlock-sibling-access.ts").',
  'const { i32, u32, ptr: name } = FFIType;',
  'const { openat, mkdirat, mkfifoat } = cfg.stores?.length ? dlopen(libName, {',
  '  openat: { args: [i32, name, i32, u32], returns: i32 }, mkdirat: { args: [i32, name, u32], returns: i32 }, mkfifoat: { args: [i32, name, u32], returns: i32 },',
  '}).symbols : {};',
  'const fillStore = ({ at, files, folders, pipes }) => {',
  '  const own = libc.open(Buffer.from(at + "\\0"), OPEN_FLAGS);',
  '  if (own < 0) return;',
  '  const fill = (kind, count, rights, make) => {',
  '    for (let i = 0; i < count; i += 1) {',
  '      const entry = Buffer.from(kind + i + "\\0");',
  '      const fd = make(entry);',
  '      if (fd < 0) return;',
  '      addRule(fd, rights, kind + i);',
  '      libc.close(fd);',
  '    }',
  '  };',
  '  fill("f", files, RW_FILE, (entry) => openat(own, entry, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | O_CLOEXEC, 0o600));',
  '  fill("d", folders, RW_DIR, (entry) => (mkdirat(own, entry, 0o700) === 0 ? openat(own, entry, OPEN_FLAGS, 0) : -1));',
  '  fill("p", pipes, RW_FILE, (entry) => (mkfifoat(own, entry, 0o600) === 0 ? openat(own, entry, OPEN_FLAGS, 0) : -1));',
  '  libc.close(own);',
  '};',
  'cfg.stores?.forEach(fillStore);',
  'addPaths(cfg.ro, false);',
  'addPaths(cfg.rw, true);',
  'addPaths(cfg.pipes, false, PIPES);',
  'addPaths(cfg.list, false, 1n << 3n);',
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
  '  // Bun finds another folder, or none, when a name holds a backslash.',
  '  if (folder.includes("\\\\")) return true;',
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
  '// Nothing that Bun has open goes on to the command, but the file it was started with does (see "mac-process-marker.ts").',
  'let first = 3;',
  'try { if (readlinkSync("/proc/self/fd/3").includes("/goodvibes-program-")) first = 4; } catch {}',
  'dlopen(libName, { syscall: { args: [FFIType.i64, FFIType.u32, FFIType.u32, FFIType.u32], returns: FFIType.i64 } }).symbols.syscall(436n, first, 0xffffffff, 4);',
  'libc.execvp(argvBufs[0], ptr(argvPtrs));',
  'process.stderr.write("landlock-launcher: execvp failed for " + cmd[0] + "\\n");',
  'process.exit(127);',
].join('\n');

/**
 * What lies at a path. Undefined when nothing does, and null when it is in a folder that the person can't enter, such as one that root
 * has made in the home folder. A command can't enter it either.
 */
function lookAt(path: string): Stats | undefined | null {
  try {
    return lstatSync(path, { throwIfNoEntry: false });
  } catch {
    return null;
  }
}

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
    if (child === path || lookAt(child) !== undefined) names.set(name, 'never');
    else if (names.get(name) !== 'never') {
      names.set(name, 'later');
      inMissing.set(child, [...(inMissing.get(child) ?? []), path]);
    }
  }
  for (const [child, paths] of inMissing) if (names.get(relative(folder, child)) === 'later') hold(held, worktrees, child, paths);
  const inThis = join(folder, 'worktrees');
  if (!worktrees.has(inThis)) return;
  const isThere = lookAt(inThis) !== undefined;
  names.set('worktrees', isThere ? 'never' : 'later');
  if (!isThere) hold(held, worktrees, inThis, []);
}

/** What a command may write to directly in the Git folder of a submodule, where no helper does the rest for it. */
interface OpenInside {
  readonly folders: readonly string[];
  readonly files: readonly string[];
}

const knownOpen = new WeakMap<Submodule, OpenInside>();

function openInside(git: Submodule): OpenInside {
  let open = knownOpen.get(git);
  if (!open) {
    const closed = new Set(closedNamesIn(git));
    open = {
      // The ones that GoodVibes makes for the command (see `git-lazy-folders.ts`) are added.
      folders: [...new Set([...git.folders, 'logs', 'worktrees'])].filter((name) => !closed.has(name)).sort(),
      files: git.files.filter((name) => !closed.has(name)).sort(),
    };
    knownOpen.set(git, open);
  }
  return open;
}

/** The same for all of them. A repository can have thousands, so those that lie in one folder and hold the same are named together. */
const openInAll = oncePerList((submodules): readonly (OpenInside & { readonly at: string; readonly names: readonly string[] })[] => {
  const groups = new Map<string, OpenInside & { readonly at: string; readonly names: string[] }>();
  for (const git of submodules) {
    const [at, open] = [dirname(git.path), openInside(git)];
    const key = [at, ...open.folders, '', ...open.files].join('\0');
    const group = groups.get(key);
    if (group) group.names.push(basename(git.path));
    else groups.set(key, { at, names: [basename(git.path)], ...open });
  }
  return [...groups.values()];
});

/** For `GitSteps`: what is closed in the Git folder of a submodule, and what isn't. `hasWorktrees`: its folder for these was there when the command started. */
export function rightsInSubmodule(git: Submodule, hasWorktrees: boolean): LandlockRights {
  const held: Held = new Map();
  hold(held, new Map(), git.path, [...closedIn(git), ...git.links]);
  if (!hasWorktrees) hold(held, new Map(), worktreesOf(git), []);
  const { folders, files } = openInside(git);
  return { held, writable: new Set([...folders, ...files].filter((name) => hasWorktrees || name !== 'worktrees').map((name) => join(git.path, name))) };
}

/**
 * What to tell the helper about the Git folder of a submodule when the command first changes something in it. `settings` is the
 * folder with the copy of its settings.
 */
export function submoduleLines(git: GitFolder, settings: string | undefined): string {
  const held: Held = new Map();
  const trees = worktreesOf(git);
  const worktrees = new Map([[trees, '']]);
  const closed = [...closedIn(git), ...git.links];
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
    /** Links in real folders that stay as they are, whatever is done with what they lead to. */
    readonly closedLinks?: readonly string[] | undefined;
    readonly extraRwBinds?: readonly string[] | undefined;
    readonly readOnlyCwd?: boolean | undefined;
    readonly homeDir?: string | undefined;
    /** Repositories around the shown folders (`gitAccessFor`): readable, and no more writable than without them. */
    readonly around?: readonly string[] | undefined;
    /** The file of GoodVibes itself, for a command that it runs as Bun. It can lie in a folder that is closed. */
    readonly ownProgram?: string | undefined;
    /** The folder of `gitIdentityFolder`. */
    readonly gitIdentity?: string | undefined;
    /** Whether that is a copy for this command alone (`globalSettings`), which it can change. */
    readonly isOwnIdentity?: boolean | undefined;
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
    /** With `helper`: for each Git folder with submodules, where to ask about these (see `helper-ipc.ts`). */
    readonly questions?: ReadonlyMap<string, string> | undefined;
    /** Does what Landlock can't allow. Without it, nothing can be made, deleted or renamed beside something closed. */
    readonly helper?: LandlockHelper | null | undefined;
    /** Without `helper`: has it done by a library instead, for the programs that load one (see `landlock-sibling-access.ts`). Null if there is none. */
    readonly beside?: ((rights: RightsBeside) => HelpBeside | null) | undefined;
    /** Without `helper`: gets the folders in which that is so. */
    readonly tellFolders?: ((folders: FoldersNotToChange) => void) | undefined;
    /** Only with `helper`: Git folders that are open although they lie in a closed one, except for what is fixed in them. */
    readonly gitFoldersInFixed?: readonly { readonly path: string; readonly fixed: readonly string[] }[] | undefined;
    /**
     * Only with `helper`: the folders with the worktrees of a repository, and which one in each is the command's own. The
     * others are changed through the helper alone.
     */
    readonly worktrees?: ReadonlyMap<string, string> | undefined;
    /** Without `helper`: the Git folders of submodules that the command may write to, except for what is closed in them. */
    readonly submodules?: readonly Submodule[] | undefined;
    /** Only with `helper`: what the commands of a session have in `/tmp` and `/dev/shm`. */
    readonly shared?: SharedTmp | undefined;
    /** Only with `helper`: all Git folders. Nothing that is made in one has to be started. */
    readonly repositories?: ReadonlySet<string> | undefined;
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
  ];
  const isRealCwdGoodVibesWorktree = isV4GoodVibesWorktreePath(realCwd, realHome);
  const deniedTargets = [
    ...(realHome ? CLOSED_HOME_SUBPATHS.map((s) => join(realHome, s)) : []),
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
  const overlapsDenied = (candidate: string, allowV4WorktreeRo = false): boolean =>
    isIn(denied, deniedButHomes, candidate, allowV4WorktreeRo) || denied.hasOneIn(candidate);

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
    if (overlapsDenied(norm, !isWritable && allowV4WorktreeRo)) return false;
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
  safeExtraRoPaths.push(...options.closedLinks ?? []);
  const cwdIsReadOnly =
    Boolean(options.readOnlyCwd)
    || safeExtraRoPaths.some((ro) => isPathAtOrInside(realCwd, ro));
  // The person's programs can be started wherever the command runs, unless they are in a forbidden place (`/proc`, `/sys`, `/run`,
  // `/dev/shm`, `/tmp`, `/var/tmp`, foreign homes).
  for (const roToolchain of toolPlaces(realHome)) {
    if (!existsSync(roToolchain)) continue;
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
  const rwExclusions = [...expandedDenied, ...effectiveRoExclusions];
  const readOnly = new FolderSet(effectiveRoExclusions);
  const isAtOrInsideAnyExclusion = (candidate: string, isV4Wt: boolean): boolean =>
    readOnly.holds(candidate) || isIn(denied, deniedButHomes, candidate, isV4Wt);
  const hasStrictExclusionInside = (rootDir: string): boolean => [readOnly, denied].some((closed) => closed.hasOneIn(rootDir));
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
    hold(held, worktrees, rootDir, [...effectiveRoExclusions, ...expandedDenied.filter((d) => !isWorktreeExemptProductHome(d, rootDir, isV4Wt))]);
    // Such as a Git folder in a project with a closed file: what comes there from outside can be read as well.
    if (!options.helper && !denied.hasOneIn(rootDir)) roSet.add(rootDir);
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
    if (!denied.hasOneIn(root)) {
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
    if (!rwSet.has(realCwd) && !denied.hasOneIn(realCwd)) roSet.add(realCwd);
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
    if (!rwSet.has(realRw) && !denied.hasOneIn(realRw)) {
      roSet.add(realRw);
    }
  }

  if (options.ownHome) rwSet.add(options.ownHome);
  for (const path of options.ownProfile?.reads ?? []) if (existsSync(path)) roSet.add(resolveRealOrParent(path));
  for (const path of options.ownProfile?.writes ?? []) if (existsSync(path)) rwSet.add(resolveRealOrParent(path));
  if (options.ownProgram) roSet.add(options.ownProgram);
  if (options.gitIdentity) (options.isOwnIdentity ? rwSet : roSet).add(options.gitIdentity);
  for (const folder of options.settingsFolders ?? []) if (folder) roSet.add(folder);
  for (const path of options.openSettings ?? []) roSet.add(path);
  for (const path of [...(options.gitCommand?.readable ?? []), ...(options.forGit?.reads ?? [])]) roSet.add(path);
  for (const path of [...(options.gitCommand?.writable ?? []), ...(options.forGit?.writes ?? [])]) rwSet.add(path);
  // Git gives up when it can't open the person's own settings, so it gets others in their place.
  const globalGitSettings = options.forGit?.settings ?? (options.gitIdentity ? join(options.gitIdentity, '0') : '/dev/null');
  /** Only a helper that is asked can write down for the command who it is in a user namespace. */
  const forBrowsers = (): Readonly<Record<string, string>> => (options.ownHome
    ? {}
    : { ...browserHome(tmpTarget, rawHome, tmpTarget), ...(options.helper && (held.size > 0 || options.shared) ? {} : WITHOUT_NAMESPACES) });
  const later = options.gitCommand?.later;
  // What can be written to as a whole has nothing in it that is closed for another reason.
  const isOpen = remembered((path) => isSafeLandlockExtra(path, true));
  const inside = {
    ofCommand: later && later.names.length > 0 ? [{ at: later.dir, names: later.names }] : [],
    ofSubmodules: openInAll(thoseIn(options.submodules ?? [], isOpen)),
  };
  const takesLibrary = TAKES_LIBRARY.test(basename([...(options.before ?? []), ...effectiveArgv][0] ?? ''));
  const canReadAll = (folder: string): boolean => isInOneOf(folder, roSet) || isInOneOf(folder, rwSet);
  let foldersClosed: FolderSet | undefined;
  /**
   * Folders with something closed in them that a command may list. It learns what a closed file in there is called, as with
   * Bubblewrap, but never what is in a closed folder: that would come with it.
   */
  const listed = (): readonly string[] => {
    const isFile = (path: string): boolean => {
      const st = lookAt(path);
      return st ? !st.isDirectory() : expandLandlockTargets(relocatedEnvEntries.flatMap((entry) => (entry.kind === 'file' ? [entry.path] : []))).includes(path);
    };
    return [...new Set([...held.keys(), ...readInPart])]
      .filter((folder) => !canReadAll(folder) && !(foldersClosed ??= new FolderSet(expandedDenied.filter((path) => !isFile(path)))).hasOneIn(folder));
  };
  const config = (bun: BunLists | null = null, hasSubmodules = true, beside: HelpBeside | null = null): string => {
    const libraries = [...(beside ? [beside.library] : []), ...(bun && takesLibrary ? [bun.library] : [])];
    return JSON.stringify({
      ro: [...roSet, ...(bun?.readable ?? []), ...(beside?.readable ?? [])],
      rw: [...rwSet, ...(beside?.writable ?? [])],
      list: listed(),
      ...(beside ? { stores: beside.stores } : {}),
      inside: [...inside.ofCommand, ...(hasSubmodules ? inside.ofSubmodules : [])],
      pipes: options.forGit?.pipes ?? [],
      ...(options.isCheckedCwd ? { cwd: realCwd } : {}),
      abi: options.abiVersion,
      tmpdir: tmpTarget,
      env: {
        GIT_CONFIG_GLOBAL: globalGitSettings, ...forBrowsers(), ...options.gitCommand?.env,
        ...(beside ? { GV_BESIDE: beside.text } : {}), ...(bun && takesLibrary ? { GV_BUN: bun.place } : {}),
      },
      ...(options.gitCommand ? { first: options.gitCommand.folder } : {}),
      ...(libraries.length > 0 ? { preload: libraries.join(':') } : {}),
      ...(bun && !takesLibrary ? { beforeBun: join(bun.place, BUN_SCRIPTS) } : {}),
    });
  };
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
    grantRo(folder, false);
    for (const path of rwSet) if (!readable.has(path)) roSet.delete(path);
  }
  const listedToo = new Set(options.helper ? [] : listed());
  const canList = (folder: string): boolean => canReadAll(folder) || isInOneOf(folder, listedToo);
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
    const list: LandlockEntry[] = [
      ['abi', String(options.abiVersion)],
      ...(options.isCheckedCwd ? [['cwd', realCwd] as const] : []),
      ['tmpdir', tmpTarget],
      ['set', `GIT_CONFIG_GLOBAL=${globalGitSettings}`],
      ...Object.entries(forBrowsers()).map(([name, value]) => ['set', `${name}=${value}`] as const),
      ...(options.settingsCover
        ? [['cover', options.settingsCover.file] as const, ...[...options.settingsCover.places].filter((path) => existsSync(path)).map((path) => ['covered', path] as const)]
        : []),
      ...[...roSet].map((path) => [path === '/proc' ? 'read' : 'ro', path] as const),
      ...[...rwSet].map((path) => ['rw', path] as const),
      ...(options.forGit?.pipes ?? []).map((path) => ['pipes', path] as const),
      ...[...held].flatMap(([folder, names]) => [
        ['held', folder] as const,
        ...(isInOneOf(folder, roSet) ? [] : [['unread', ''] as const]),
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
            ...placeForTmux(tmpTarget, options.shared),
            ['pool', options.shared.pool] as const,
            ...(options.shared.poolInTmp ? [['brief', options.shared.poolInTmp] as const] : []),
            ...storesOnOtherDisks(
              [...held.keys()].filter((folder) => !isInOneOf(folder, options.repositories ?? new Set())),
              [dirname(options.shared.pool), ...(options.shared.poolInTmp ? [options.shared.path] : [])],
            ).map((place) => ['brief', place] as const),
          ]
        : []),
      ...(bun
        ? [
            ...bun.readable.map((path) => ['ro', path] as const),
            ...(takesLibrary ? [['set', `GV_BUN=${bun.place}`] as const, ['preload', bun.library] as const] : [['for-bun', join(bun.place, BUN_SCRIPTS)] as const]),
          ]
        : []),
    ];
    return landlockArgs(options.helper, list, [...(options.before ?? []), ...effectiveArgv]);
  }
  const seen: Held = new Map();
  for (const folder of readInPart) if (!held.has(folder)) hold(seen, new Map(), folder, expandedDenied);
  const above = new Set(options.beside ? foldersAbove().flatMap((one) => one.above.filter(({ isClosed }) => !isClosed).map(({ at }) => at)) : []);
  const beside = options.beside?.({ held, writable: rwSet, seen, above, cwd: realCwd, home: realHome }) ?? null;
  configs.push(config(listsForIt(), true, beside));
  options.gitCommand?.setRights?.({ held, writable: rwSet }, beside?.library ?? null);
  options.tellFolders?.({ held, canList, cwd: realCwd, home: realHome, isHelped: beside !== null, seesCalls: () => beside !== null && canWatch(beside.library) });
  const all = configs.at(-1) ?? '';
  // Without a file, a command that writes to the folders of the person or of submodules gets an error.
  const configJson = Buffer.byteLength(all) < MAX_CONFIG_BYTES
    ? all
    : rulesInFile(rawHome, all) ?? configs.findLast((text) => Buffer.byteLength(text) < MAX_CONFIG_BYTES) ?? all;
  const launcherPath = options.launcherPath?.trim() || process.execPath;
  return ['/bin/sh', '-c', SHELL_STARTS, 'sh', launcherPath, ...LEAVING_BUN_ARGS, '-e', LANDLOCK_BUN_LAUNCHER, '--', configJson, ...(options.before ?? []), ...effectiveArgv];
}

/**
 * Where a command finds the sockets of tmux: the person's own one if that is running, unless the session has started one. A
 * command can't make a new one in `/tmp` by the usual name. No path to a socket is longer than 107 bytes.
 */
function placeForTmux(tmp: string, shared: SharedTmp): readonly LandlockEntry[] {
  const socketIn = (folder: string): string => join(folder, `tmux-${process.getuid?.() ?? 0}`, 'default');
  const place = Buffer.byteLength(socketIn(tmp)) < 108 ? tmp : shared.tmux;
  const running = openSockets() ?? '';
  const runs = (folder: string): boolean => running.includes(` ${socketIn(folder)}\n`);
  if (!runs(place) && runs(process.env['TMUX_TMPDIR'] || '/tmp')) return [];
  return place === tmp ? [['set', `TMUX_TMPDIR=${tmp}`]] : [['tmux', shared.tmux], ['in-use', shared.tmuxInUse]];
}
