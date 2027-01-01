import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readlinkSync, statSync, type Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isClosedInOtherHome } from './account-homes.ts';
import {
  ContainmentUnavailableError,
  type ContainmentResourceLimits,
  detectBubblewrapNetworkIsolation,
  detectBubblewrapPath,
  detectContainmentCapabilities,
  detectLandlockBackend,
  detectSeatbeltPath,
  type SandboxBackend,
} from './backends.ts';
import { browserHome } from './browser-home.ts';
import { libraryForCalledGit, withFirst } from './git-preload.ts';
import { databaseMounts } from './database-sockets.ts';
import { isInSystemFolder, missingLinks, type ForGit } from './git-sandbox.ts';
import { globalSettings, SECOND_SETTINGS } from './global-settings.ts';
import { closedAmongFiles, gitForClosedFiles } from './git-closed-files.ts';
import { explainClosedSettings, GIT_FOLDER_VARIABLE, gitThatFindsSettings } from './git-config-discovery.ts';
import { closedGitSettings, findSystemFile, gitIdentityFolder, gitSettingsCover, gitSettingsFiles, openGitSettings } from './git-identity.ts';
import { buildLandlockWrappedCommand, submoduleLines } from './landlock.ts';
import { detectLandlockHelper, processesOfHelper } from './landlock-helper.ts';
import { setUpLfsHooks } from './lfs-hooks.ts';
import { wrapWithLinuxCgroup } from './linux-cgroup.ts';
import { CommandFile, type RunFromFile } from './large-command-file.ts';
import { withCheckedMounts } from './mount-check.ts';
import {
  behindShell, detectMountHelper, type EarlyStart, helperList, helperStart, mountArgs, mountsOf, type Mount, submoduleText,
  variableArgs,
} from './mounts.ts';
import { namedLinks } from './symlink-mounts.ts';
import { carryOverNewFiles, newFolderBehindLink, StandInFolders } from './new-file-staging.ts';
import { placesOnOtherDisks } from './landlock-file-store.ts';
import { IS_COMPILED, throughOwnBun } from './bun-runtime.ts';
import { linksInOwnHome } from './home-symlinks.ts';
import {
  assertIsFolder,
  assertNotForbiddenSystemCwd,
  CLOSED_HOME_SUBPATHS,
  collectRelocatedSensitiveEnvPaths,
  ensurePrivateSafeTmpCwd,
  escapesRelative,
  FORBIDDEN_SYSTEM_PREFIXES,
  FORBIDDEN_SYSTEM_ROOTS,
  HARNESS_PROFILES,
  isInOneOf,
  isPathAtOrInside,
  isPathEqual,
  isPathStrictlyInside,
  isProtectedCoverRoot,
  isStrictlyInOneOf as isStrictlyInsideAnyRoot,
  isV4GoodVibesWorktreePath,
  leadsElsewhere,
  listGoodVibesProductHomes,
  matchesForbiddenSystemPath,
  movedProfiles,
  type OwnProfile,
  pathsOfProfile,
  remembered,
  rememberedEntries,
  realPlaceOf,
  rememberedRealPaths,
} from './paths.ts';
import { doAtOnce, doInSteps, type Steps } from './cooperative-scheduling.ts';
import { withNamedGits } from './git-command.ts';
import type { GitPush } from './git-reports.ts';
import { type GitSettingsCopy, SHOWN_AT } from './git-settings.ts';
import { withKeptFolders } from './sandbox-support-folders.ts';
import { closedInWorktree } from './worktree-guard.ts';
import { tmpOnMac } from './mac-tmp.ts';
import { LINUXBREW_FOLDER, programPlaces } from './program-folders.ts';
import { assertLeadsWhereAdded } from './project-path-guard.ts';
import { explainRefusedChanges, explainRefusedSettings, type FoldersNotToChange } from './refused-change-hints.ts';
import { buildSeatbeltRules, seatbeltStart } from './seatbelt.ts';
import { startSeatbelt } from './seatbelt-start.ts';
import {
  hasActiveResourceLimits,
  normalizeContainmentResourceLimits,
} from './resource-limits.ts';
import { foldersOfPerson, linksToFolders, noteOnTaken, sessionMounts, sharedTmp } from './session-folder.ts';
import { sshSettingsMounts } from './ssh-settings.ts';
import { SHELLS_AROUND_SANDBOX, thatStaysBehind, thatWaits } from './background-process-rules.ts';
import { closedByMounts, closedIn, closedInOther, closedNamesIn, freeGitFolder, gitAccessFor, gitFolderView, type GitFolder, ownWorktreeIn, settingsFileOf, type Submodule, worktreesOf } from './worktree-git.ts';
import { openWorktrees, rightsOfWorktrees, WorktreeCheck, type Worktrees } from './worktree-check.ts';

/** Where bubblewrap shows the program of `isOwnBun`. */
const OWN_PROGRAM_AT = '/run/goodvibes-program';
/** Where a command sees the folder of `gitIdentityFolder`. */
const GIT_SETTINGS_AT = '/run/goodvibes-git';
/** The same in place of the settings of the computer, for a Git with another home folder. */
const SYSTEM_GIT_SETTINGS_AT = '/run/goodvibes-git-system';
/** Where the Gits of a command say that they start. */
const GIT_SOCKET_AT = '/run/goodvibes-git-starts';
/** The same for the folder of `gitForClosedFiles`. */
const CLOSED_GIT_AT = '/run/goodvibes-closed-files';
/** The same for the folder of `libraryForCalledGit`. */
const CALLED_GIT_AT = '/run/goodvibes-called-git';
/** The same for `serversFolder`. */
export const GIT_SERVERS_AT = '/run/goodvibes-servers';
/** The same for the file of `CommandFile`, for a command without a session. */
const COMMAND_AT = '/run/goodvibes-command';

const isOpenFolder = (path: string): boolean => {
  const st = lstatSync(path, { throwIfNoEntry: false });
  return st?.isDirectory() === true && (st.mode & 0o700) === 0o700;
};

/** The worktrees that a command can't change, by the folder with all those of their repository. */
function othersByFolder(worktrees: Worktrees | null): ReadonlyMap<string, readonly string[]> {
  const others = new Map<string, string[]>();
  for (const { isOfAnother, folder } of worktrees?.all ?? []) {
    if (!isOfAnother) continue;
    const beside = others.get(dirname(folder));
    if (beside) beside.push(folder);
    else others.set(dirname(folder), [folder]);
  }
  return others;
}

export interface WrappedCommand {
  readonly cmd: string[];
  /** To start it in a sandbox that is there already (see "prewarmed-sandbox.ts"), where that can be. */
  readonly early?: EarlyStart | undefined;
  readonly sandboxedWithBwrap: boolean;
  /**
   * How many processes of the sandbox stand above the command, one below the other: bubblewrap, and helpers that do something
   * for it. The first of them is the one that is started.
   */
  readonly processesAbove: number;
  readonly sandboxBackend: SandboxBackend;
  readonly containmentStatus: 'active' | 'unavailable' | 'host';
  readonly containmentWarning?: string | undefined;
  readonly resourceLimitsApplied?: boolean | undefined;
  /**
   * Call it once the process has ended (or could not be started): it puts the files the command has newly made in the
   * home folder in their place for good, and returns what is worth telling about them.
   */
  readonly release?: (() => readonly string[]) | undefined;
  /**
   * The same with everything else going on meanwhile, for whoever can wait: a large file can go to another disk. What is short is done
   * before this returns its promise. Whichever of the two is called first does it, and the other one nothing.
   */
  readonly releaseInSteps?: (() => Promise<readonly string[]>) | undefined;
  /** What is worth telling about what the command has said, such as an error that comes from what is closed to it. */
  readonly explain?: ((said: string) => readonly string[]) | undefined;
  /** For a command that goes on when GoodVibes is killed: the process that has to end before its folders are cleared. */
  readonly keepFor?: ((pid: number) => void) | undefined;
  /** What every Git of the command has pushed, once it is released. Only where they report to the sandbox anyway, see `listenForPushes`. */
  readonly pushes?: readonly GitPush[] | undefined;
  /** The id that the sandbox is known by (see "mac-process-tree.ts"). It is the command's own as well. */
  readonly id?: string | undefined;
}

/** The same with what is to be done in the end written as work in steps. */
interface PreparedCommand extends Omit<WrappedCommand, 'release' | 'releaseInSteps'> {
  readonly finish?: (() => Steps<readonly string[]>) | undefined;
}

function applyPostWrapResourceLimits(
  given: Omit<PreparedCommand, 'resourceLimitsApplied' | 'processesAbove'> & { readonly processesAbove?: number },
  resourceLimits?: ContainmentResourceLimits,
): PreparedCommand {
  const result = { processesAbove: 0, ...given };
  if (!resourceLimits || !hasActiveResourceLimits(resourceLimits)) {
    return result;
  }
  const normalized = normalizeContainmentResourceLimits(resourceLimits);
  if (process.platform === 'linux') {
    const cg = wrapWithLinuxCgroup(result.cmd, normalized);
    return {
      ...result,
      early: undefined,
      cmd: cg.cmd,
      resourceLimitsApplied: cg.applied,
    };
  }
  if (normalized.requireResourceLimits) {
    throw new ContainmentUnavailableError(
      `Refused to run with requireResourceLimits=true because OS resource limits are not supported on platform "${process.platform}".`,
    );
  }
  return {
    ...result,
    resourceLimitsApplied: false,
  };
}

const depthOf = (path: string): number => {
  let depth = 0;
  for (let at = path.indexOf('/'); at >= 0; at = path.indexOf('/', at + 1)) depth += 1;
  return depth;
};

/** In an order for paths of which one can lie in another. */
const shallowFirst = <T>(all: Iterable<T>, pathOf: (one: T) => string): T[] =>
  Array.from(all, (one) => ({ one, path: pathOf(one), depth: depthOf(pathOf(one)) }))
    .sort((a, b) => a.depth - b.depth || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map(({ one }) => one);
const itself = (path: string): string => path;

/**
 * A command in the process group of bubblewrap could end it with `kill 0`. So it gets another session. The shell leads
 * that session, because `setsid` as the command itself doesn't wait for what it starts when it leads one already.
 */
const inOwnSession = (argv: readonly string[]): readonly string[] => {
  const setsid = Bun.which('setsid', { PATH: '/usr/bin:/bin' });
  return setsid ? [setsid, '/bin/sh', '-c', 'trap : HUP INT QUIT TERM; "$@"; exit $?', 'sh', ...argv] : argv;
};

/** What a command leaves to do is done once: its folders may be another command's afterwards. */
function onlyOnce(finish: () => Steps<readonly string[]>): Required<Pick<WrappedCommand, 'release' | 'releaseInSteps'>> {
  let isBegun = false;
  const begin = (): Steps<readonly string[]> | null => {
    if (isBegun) return null;
    isBegun = true;
    return finish();
  };
  return {
    release: () => {
      const work = begin();
      return work ? doAtOnce(work) : [];
    },
    releaseInSteps: async () => {
      const work = begin();
      return work ? doInSteps(work) : [];
    },
  };
}

/**
 * Wrap an argv array with the available OS containment backend (Linux `bwrap`,
 * macOS Seatbelt `sandbox-exec`, or Linux Landlock fallback) and optional OS
 * resource limits (Linux cgroup v2 `systemd-run --user --scope`).
 * Shared by `runContained` and long-running background commands.
 */
export function wrapContainedCommand(argv: Parameters<typeof wrapCommand>[0], options: Parameters<typeof wrapCommand>[1]): WrappedCommand {
  const { settingsFolder } = options;
  const text = new CommandFile(options.runFromFile);
  try {
    const { prepared, end } = withKeptFolders(() => wrapCommand(argv, options, text), settingsFolder === undefined ? [] : [settingsFolder]);
    const { finish, ...command } = prepared;
    const isActive = prepared.containmentStatus === 'active';
    if (!isActive) {
      end();
      if (text.path === undefined) return command;
    }
    return {
      ...command,
      ...onlyOnce(function* () {
        text.end();
        try {
          return finish ? yield* finish() : [];
        } finally {
          if (isActive) end();
        }
      }),
    };
  } catch (err) {
    text.end();
    throw err;
  }
}

function wrapCommand(
  argv: readonly string[],
  options: {
    readonly cwd: string;
    /**
     * The caller has checked where `cwd` really is, this is that path, and the command is started there. When it leads
     * somewhere else by now, there is an error instead.
     */
    readonly isCheckedCwd?: boolean | undefined;
    /** The path by which the caller knows `cwd`, so that this leads there in the sandbox too when there is a link in it. */
    readonly namedCwd?: string | undefined;
    /** The command's environment has Git leave out the settings of the computer. */
    readonly withoutSystemGitSettings?: boolean | undefined;
    readonly useBubblewrap?: boolean | undefined;
    readonly boundary?: 'host-allowed' | 'required' | undefined;
    readonly isolateNetwork?: boolean | undefined;
    readonly privateTmpDir?: string | undefined;
    readonly extraRoBinds?: readonly string[] | undefined;
    readonly extraRwBinds?: readonly string[] | undefined;
    /** Unlike a folder in `extraRwBinds` or `extraRoBinds`, these are opened although they lie in a closed one. */
    readonly ownProfile?: OwnProfile | undefined;
    readonly readOnlyCwd?: boolean | undefined;
    /** For programs of others, such as plugins: nothing of the repository around their folder is shown to them. */
    readonly ownFolderOnly?: boolean | undefined;
    /** For a command that starts no other program by its name, such as Git runs of GoodVibes itself. */
    readonly noOtherPrograms?: boolean | undefined;
    /** A folder of GoodVibes' own that is `HOME` and `XDG_CONFIG_HOME` in `env`: a program finds its settings there. */
    readonly settingsFolder?: string | undefined;
    /** What the Git of the command needs to have GoodVibes sign in for it, see `openGitServers`. */
    readonly serversFolder?: string | undefined;
    readonly forGit?: ForGit | undefined;
    /**
     * `argv` begins with `bun` and is a program of GoodVibes: the Bun that GoodVibes is itself runs it. Where that is a
     * compiled program, its file is shown, also from a folder that is closed. Other commands get the Bun of the computer.
     */
    readonly isOwnBun?: boolean | undefined;
    /** The last word of `argv` is a script. One that is too long for Linux goes into a file, and this is what runs it from there. */
    readonly runFromFile?: RunFromFile | undefined;
    /**
     * For the agent's own commands: the folder of `sessionFolder`, which holds what is `/tmp` for them. Unless `cwd` is
     * read-only, they also see and write the home folder and the person's other folders as they are, except for what is
     * protected. Wherever else they write, they get an error.
     */
    readonly sessionFolder?: string | undefined;
    /**
     * With `ownFolderOnly` and `sessionFolder`: the home folder of the program, which lasts. The caller sets `HOME` to it.
     * `/tmp` then comes from `sessionFolder`, and wherever else the program writes, it gets an error.
     */
    readonly homeFolder?: string | undefined;
    /** With `sessionFolder`: the program's temporary folder, if that is not `/tmp` itself. It lies in there or in `cwd`. */
    readonly temporaryFolder?: string | undefined;
    /**
     * The caller starts the command with `detached: true` and stops it with `signalCommand`. Bubblewrap then stays in the
     * process group it starts in: a signal to that group ends the command also while the sandbox is still being set up.
     */
    readonly isDetached?: boolean | undefined;
    /**
     * The caller starts the command in a new terminal that belongs to nothing else. Anything else gets a session of its own
     * from bubblewrap: otherwise it could type into the terminal GoodVibes runs in. In that session, a command can't be the
     * one the terminal writes to.
     */
    readonly hasOwnTerminal?: boolean | undefined;
    readonly resourceLimits?: ContainmentResourceLimits | undefined;
    /**
     * What the command leaves running goes on, although a sandbox of Bubblewrap would end with it: the folder where such a sandbox is
     * noted then, see `PrivateFolder.forThoseLeft`. Only when it has ended too, `release` may be called. The other sandboxes don't end
     * with a command.
     */
    readonly thoseLeft?: string | undefined;
    /** The id the caller has for the command already. */
    readonly id?: string | undefined;
    /** For `askGitBeforehand`: goes only as far as it may have to ask Git something, and wraps nothing. */
    readonly isOnlyToAsk?: boolean | undefined;
  },
  text: CommandFile,
): PreparedCommand {
  const needsBoundary = options.boundary === 'required' || options.isolateNetwork === true;
  const wantSandbox = Boolean(options.useBubblewrap || needsBoundary);
  const { forGit } = options;
  assertIsFolder(options.cwd);
  const bwrap = wantSandbox ? detectBubblewrapPath() : null;
  const seatbelt = !bwrap && wantSandbox ? detectSeatbeltPath() : null;
  const landlock = !bwrap && !seatbelt && wantSandbox ? detectLandlockBackend() : null;
  // Where there is a sandbox, this comes later.
  if (wantSandbox && !bwrap && !seatbelt && !landlock) assertNotForbiddenSystemCwd(options.cwd, 'sandbox working directory');
  const landlockHelper = landlock ? detectLandlockHelper(landlock.abiVersion) : null;
  const ownProgram = options.isOwnBun && IS_COMPILED ? realPlaceOf(process.execPath) : undefined;
  const onHost = options.isOwnBun ? throughOwnBun(argv, process.execPath) : [...argv];

  if (needsBoundary && !bwrap && !seatbelt && !landlock) {
    throw new ContainmentUnavailableError(
      options.isolateNetwork
        ? `Refused to run with isolateNetwork=true: this may only run without network access, and that needs a sandbox. ${detectContainmentCapabilities().problem ?? ''}`
        : `Refused to run with boundary="required": this may only run in a sandbox, and there is none on this computer. ${detectContainmentCapabilities().problem ?? ''}`,
    );
  }
  if (options.isolateNetwork && bwrap && !detectBubblewrapNetworkIsolation()) {
    throw new ContainmentUnavailableError(
      'Refused to run with isolateNetwork=true because bwrap on this host does not support --unshare-net.',
    );
  }
  if (options.isolateNetwork && !bwrap && !seatbelt && landlock) {
    throw new ContainmentUnavailableError(
      `Refused to run with isolateNetwork=true because bwrap --unshare-net is unavailable and Linux Landlock (ABI v${landlock.abiVersion}) cannot block UDP/DNS/QUIC egress.`,
    );
  }
  if (bwrap || seatbelt || landlock) {
    carryOverNewFiles();
    // The same paths are asked for again and again while one command is prepared.
    const pathEntryLstat = rememberedEntries();
    const resolveRealOrParent = seatbelt ? remembered(realPlaceOf) : rememberedRealPaths(pathEntryLstat);
    const realCwd = assertNotForbiddenSystemCwd(options.cwd, 'sandbox working directory');
    if (options.isCheckedCwd && realCwd !== options.cwd) throw leadsElsewhere(options.cwd);
    assertLeadsWhereAdded(options.cwd, realCwd, true);
    const { ownProfile } = options;
    for (const folder of [...(options.extraRwBinds ?? []), ...(options.extraRoBinds ?? []), ...(ownProfile?.writes ?? []), ...(ownProfile?.reads ?? [])]) {
      if (folder) assertLeadsWhereAdded(folder, resolveRealOrParent(folder), true);
    }
    const rawHome = process.env['HOME']?.trim() || homedir();
    const realHome = rawHome ? resolveRealOrParent(rawHome) : '';
    const productHomes = listGoodVibesProductHomes(realHome);
    const relocatedEnvEntries = [
      ...collectRelocatedSensitiveEnvPaths(realHome || rawHome),
      ...movedProfiles(realHome),
    ];
    const isRealCwdGoodVibesWorktree = isV4GoodVibesWorktreePath(realCwd, realHome);
    const closedHomeSubpaths = realHome ? CLOSED_HOME_SUBPATHS : [];
    const deniedHomeTargets = [
      ...closedHomeSubpaths.map((s) => join(realHome, s)),
      ...productHomes,
      ...relocatedEnvEntries.map((e) => e.path),
    ];
    const expandBwrapTargets = (targets: readonly string[]): string[] =>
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
    const expandedProductHomes = expandBwrapTargets(productHomes);
    const expandedDeniedTargets = expandBwrapTargets(deniedHomeTargets);
    const isWorktreeExemptProductHome = (d: string, target: string, isV4Wt: boolean): boolean =>
      isV4Wt
      && expandedProductHomes.some((ph) => isPathEqual(d, ph))
      && isPathStrictlyInside(target, d);
    if (
      expandedDeniedTargets.some(
        (d) => !isWorktreeExemptProductHome(d, realCwd, isRealCwdGoodVibesWorktree) && !escapesRelative(relative(d, realCwd)),
      )
    ) {
      throw new Error(`Refused to sandbox command with working directory inside sensitive path (${realCwd}).`);
    }
    // No Git command works in a worktree without the Git folder of its project, or in a folder of a repository without
    // the rest of it. The home folder and what lies above it are never shown for that.
    const mayShowRepository = (top: string): boolean => {
      if (
        isProtectedCoverRoot(top)
        || matchesForbiddenSystemPath(top)
        || /^(?:(?:\/private)?\/var\/tmp|\/dev\/shm)\//.test(top)
        || (realHome !== '' && isPathAtOrInside(realHome, top))
        || (/^\/(?:home|Users)\//.test(top) && !(realHome !== '' && isPathAtOrInside(top, realHome)))
      ) {
        return false;
      }
      const above = expandedDeniedTargets.filter((d) => isPathAtOrInside(top, d));
      return above.length === 0
        || (isV4GoodVibesWorktreePath(top, realHome) && above.every((d) => isWorktreeExemptProductHome(d, top, true)));
    };
    const { sessionFolder } = options;
    const isOfSession = Boolean(sessionFolder) && !options.ownFolderOnly;
    const mayWriteAround = isOfSession
      && !options.readOnlyCwd
      && !(options.extraRoBinds ?? []).some((path) => path.trim() !== '' && isPathAtOrInside(realCwd, resolveRealOrParent(path)));
    // What lies in or above the folder of the command is there already.
    const ownFolders = mayWriteAround ? foldersOfPerson(realHome).filter((path) => !isPathAtOrInside(path, realCwd)) : [];

    const attached = (options.extraRwBinds ?? []).filter((path) => !isV4GoodVibesWorktreePath(path, realHome));
    const isHelped = (): boolean => (bwrap ? detectMountHelper(bwrap)?.canMake === true : landlockHelper !== null);
    const { folders, submodules: allSubmodules, around } = gitAccessFor({
      writable: options.readOnlyCwd ? attached : [realCwd, ...attached],
      readOnly: options.readOnlyCwd ? [realCwd, ...(options.extraRoBinds ?? [])] : (options.extraRoBinds ?? []),
      mayShow: options.ownFolderOnly ? undefined : mayShowRepository,
      hidden: expandedDeniedTargets,
      open: ownFolders,
      asksAboutSubmodules: () => isHelped() && StandInFolders.areUsable(rawHome),
    });
    if (options.isOnlyToAsk) return { cmd: onHost, sandboxedWithBwrap: false, processesAbove: 0, sandboxBackend: 'none', containmentStatus: 'host' };
    // Where no helper decides what a command does in them, there can be thousands to open to it.
    const [gitFolders, submodules]: readonly [readonly GitFolder[], readonly Submodule[]] = allSubmodules.length > 0 && isHelped()
      ? [[...folders, ...allSubmodules], []]
      : [folders, allSubmodules];
    const closedByCaller = (options.extraRoBinds ?? []).filter((path) => path.trim() !== '').map((path) => resolveRealOrParent(path));
    /** What to tell the helper about a submodule, unless the caller has closed it. */
    const unlessClosed = (tell: (git: GitFolder, settings: GitSettingsCopy | undefined) => string) => (git: GitFolder, settings: GitSettingsCopy | undefined): string =>
      (closedByCaller.some((folder) => isPathAtOrInside(git.path, folder)) ? '' : tell(git, settings));
    if (gitFolders.length > 0) {
      const pointers = landlock && !landlockHelper ? [] : gitFolders.flatMap((git) => (git.writable && git.pointer ? [git.pointer] : []));
      options = {
        ...options,
        extraRwBinds: [...(options.extraRwBinds ?? []), ...gitFolders.filter((git) => git.writable).map((git) => git.path)],
        // With Landlock alone, no new file could be made beside a pointer.
        extraRoBinds: [...(options.extraRoBinds ?? []), ...gitFolders.filter((git) => !git.writable).map((git) => git.path), ...pointers],
      };
    }
    const lfsHooks = options.noOtherPrograms || options.forGit ? undefined : setUpLfsHooks(gitFolders, submodules);
    const isInOwnFolder = (path: string): boolean => {
      if (!ownFolders.some((folder) => isPathAtOrInside(path, folder))) return false;
      // A worktree in GoodVibes' own folder, which stays closed.
      if (expandedProductHomes.some((folder) => isPathAtOrInside(path, folder))) return false;
      const real = resolveRealOrParent(path);
      return real === path || ownFolders.some((folder) => isPathAtOrInside(real, folder));
    };
    const findWorktrees = (): Worktrees => {
      const repositories = gitFolders.filter((git) => git.writable);
      return WorktreeCheck.worktreesIn(repositories, submodules, new Set(repositories.flatMap((git) => git.onTheWay.slice(-1))), {
        open: [...(options.readOnlyCwd ? [] : [realCwd]), ...(options.extraRwBinds ?? []).map((path) => resolveRealOrParent(path))],
        closed: (options.extraRoBinds ?? []).map((path) => resolveRealOrParent(path)),
        around: ownFolders,
        // Among others GoodVibes' own folder, with the worktrees of the other sessions.
        closedAround: ownFolders.length > 0 ? expandedDeniedTargets : [],
      });
    };
    const aroundToShow = around.filter((top) => !isInOwnFolder(top));
    const programPlacesOn = remembered((searchPath) => programPlaces(searchPath, realHome));
    const ownHome = sessionFolder && options.ownFolderOnly ? options.homeFolder : undefined;
    const before = ownHome
      ? linksInOwnHome(ownHome, realHome, [realCwd, ...programPlacesOn(process.env['PATH'] ?? '').map(({ at }) => at)]
          .filter((path) => !expandedDeniedTargets.some((denied) => isPathAtOrInside(path, denied) || isPathAtOrInside(denied, path))))
      : [];
    const closedFiles = options.noOtherPrograms || options.ownFolderOnly || forGit
      ? new Map<string, readonly string[]>()
      : closedAmongFiles(expandedDeniedTargets, (path) => pathEntryLstat(path) !== null);

    if (bwrap) {
      // Read-only bind the directory (or safe tool-manager prefix) of argv[0] if it lives outside
      // standard system prefixes (e.g. ~/.bun, ~/.local/share/mise, ~/.nvm, ~/.volta, ~/.cargo/bin)
      // while NEVER exposing `/`, `/tmp`, `/run`, `/var/*`, `/dev/shm`, `/sys`, `/root`, `/home`, `/Users`,
      // $HOME, another home folder as a whole, or any sensitive subpath or its ancestors.
      const BLOCKED_AUTO_BIND_SUBTREES = ['/tmp', '/private/tmp', '/private/var/tmp', '/run', '/var/run', '/var/log', '/var/lib', '/var/tmp', '/dev/shm', '/sys', '/root', '/home', '/Users'];
      const HOME_HOSTING_ROOTS = new Set(['/home', '/Users', '/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp']);
      const isBlockedAutoBindDir = (dir: string): boolean => {
        for (const blocked of BLOCKED_AUTO_BIND_SUBTREES) {
          if (dir === blocked) return true;
          // Allow user-owned tool-manager subdirs strictly INSIDE `realHome` (checked below),
          // even when an isolated/ephemeral `$HOME` lives under `/tmp`, but NEVER what lies beside it there.
          if (!HOME_HOSTING_ROOTS.has(blocked) && dir.startsWith(`${blocked}/`)) {
            return true;
          }
          if (HOME_HOSTING_ROOTS.has(blocked) && dir.startsWith(`${blocked}/`)) {
            const isOutside = blocked === '/home' || blocked === '/Users'
              ? isClosedInOtherHome(dir, realHome)
              : !realHome || escapesRelative(relative(realHome, dir));
            if (dir === realHome || isOutside) return true;
          }
        }
        return false;
      };
      const addedRoBinds: string[] = [];
      /** Where one of them really is, if programs look for it under another path. That one was checked, so that one is shown. */
      const realPlaces = new Map<string, string>();
      const seenRoBinds = new Set<string>(['/usr', '/bin', '/sbin', '/lib', '/lib64', '/opt', '/nix/store', '/etc', '/tmp', '/proc', '/dev']);
      const effectiveArgv = ownProgram ? throughOwnBun(argv, OWN_PROGRAM_AT) : [...argv];
      if (ownProgram) {
        addedRoBinds.push(OWN_PROGRAM_AT);
        realPlaces.set(OWN_PROGRAM_AT, ownProgram);
      } else if (effectiveArgv[0] === 'bun' && !IS_COMPILED && process.execPath && existsSync(process.execPath)) {
        effectiveArgv[0] = resolveRealOrParent(process.execPath);
      }
      const ownExecPath = process.execPath && existsSync(process.execPath) ? process.execPath : '';
      const ownExecReal = ownExecPath ? resolveRealOrParent(ownExecPath) : '';
      const isBlockedSingleFileAutoBind = (candidate: string): boolean => {
        const norm = candidate.length > 1 ? candidate.replace(/\/+$/, '') : candidate;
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
        if (expandedDeniedTargets.some((d) => !escapesRelative(relative(d, norm)) || !escapesRelative(relative(norm, d)))) {
          return true;
        }
        return false;
      };
      const effectiveBin = effectiveArgv[0];
      if (effectiveBin) {
        const resolvedBin = isAbsolute(effectiveBin) ? effectiveBin : Bun.which(effectiveBin);
        if (resolvedBin && existsSync(resolvedBin)) {
          const realBin = resolveRealOrParent(resolvedBin);
          // If the binary itself lives directly inside /tmp or a blocked subtree, bind only the single executable file (never host dir!),
          // and NEVER auto-bind if EITHER resolvedBin or realBin lies inside a denied, sensitive, or forbidden subtree.
          if (!isBlockedSingleFileAutoBind(resolvedBin) && !isBlockedSingleFileAutoBind(realBin)) {
            for (const p of new Set([resolvedBin, realBin])) {
              const parentDir = dirname(p);
              if (isInOwnFolder(p)) continue;
              // A folder that the command's own one lies in isn't shown for it either.
              if ((parentDir === '/tmp' || isBlockedAutoBindDir(parentDir) || isPathStrictlyInside(realCwd, parentDir)) && !seenRoBinds.has(p)) {
                seenRoBinds.add(p);
                addedRoBinds.push(p);
                realPlaces.set(p, realBin);
              }
            }
          }
          const candidates = new Set<string>([dirname(resolvedBin), dirname(realBin)]);
          const SAFE_HOME_TOOL_MGR_PREFIXES = ['.local/share/mise', '.asdf', '.nvm', '.fnm', '.volta', '.bun', '.cargo/bin', '.rustup'];
          for (const p of [resolvedBin, realBin]) {
            if (realHome) {
              for (const relMgr of SAFE_HOME_TOOL_MGR_PREFIXES) {
                const mgrPath = join(realHome, relMgr);
                if (p === mgrPath || p.startsWith(`${mgrPath}/`)) {
                  candidates.add(mgrPath);
                  if (relMgr === '.cargo/bin') {
                    const cargoRoot = join(realHome, '.cargo');
                    for (const cfg of ['config.toml', 'config']) {
                      const cfgPath = join(cargoRoot, cfg);
                      if (existsSync(cfgPath)) candidates.add(cfgPath);
                    }
                  }
                }
              }
            }
          }
          for (const candidate of candidates) {
            if (seenRoBinds.has(candidate) || candidate === '/' || isInOwnFolder(candidate)) continue;
            const realCandidate = resolveRealOrParent(candidate);
            if (isBlockedAutoBindDir(candidate) || isBlockedAutoBindDir(realCandidate)) continue;
            if (!escapesRelative(relative(realCwd, candidate)) || !escapesRelative(relative(candidate, realCwd))) continue;
            if (realHome && (!escapesRelative(relative(candidate, realHome)) || !escapesRelative(relative(realCandidate, realHome)))) continue;
            if (
              expandedDeniedTargets.some((d) =>
                !escapesRelative(relative(d, candidate))
                || !escapesRelative(relative(candidate, d))
                || !escapesRelative(relative(d, realCandidate))
                || !escapesRelative(relative(realCandidate, d)),
              )
            ) {
              continue;
            }
            if (['/usr', '/bin', '/sbin', '/lib', '/lib64', '/opt', '/nix/store', '/etc'].some((p) => candidate === p || candidate.startsWith(`${p}/`))) {
              continue;
            }
            seenRoBinds.add(candidate);
            addedRoBinds.push(candidate);
            realPlaces.set(candidate, realCandidate);
          }
        }
      }

      // The command is nearly always a shell, so the programs it starts by name have to be there too, read-only.
      const shownWritable = [realCwd, ...(options.extraRwBinds ?? []).filter((raw) => raw && existsSync(raw)).map((raw) => resolveRealOrParent(raw))];
      const searchPath = ownFolders.length > 0
        ? (process.env['PATH'] ?? '').split(delimiter).filter((folder) => !isAbsolute(folder) || !isInOwnFolder(folder)).join(delimiter)
        : process.env['PATH'];
      for (const { at, source } of options.noOtherPrograms ? [] : programPlacesOn(searchPath ?? '')) {
        if (source !== LINUXBREW_FOLDER && isBlockedAutoBindDir(source)) continue;
        if (isInOwnFolder(at)) continue;
        if (addedRoBinds.some((root) => isPathAtOrInside(at, root))) continue;
        if (shownWritable.some((root) => isPathAtOrInside(at, root) || isPathAtOrInside(root, at))) continue;
        const isDenied = (path: string): boolean => expandedDeniedTargets.some((d) => isPathAtOrInside(path, d) || isPathAtOrInside(d, path));
        if (isDenied(at) || (source !== at && isDenied(source))) continue;
        seenRoBinds.add(at);
        addedRoBinds.push(at);
        realPlaces.set(at, source);
      }

      // If /etc/resolv.conf is a symlink into /run (e.g. systemd-resolved), bind ONLY that resolved file
      // when network is not isolated so DNS lookups succeed inside bwrap without exposing /run.
      if (!options.isolateNetwork && existsSync('/etc/resolv.conf')) {
        try {
          const resolvSt = lstatSync('/etc/resolv.conf');
          if (resolvSt.isSymbolicLink()) {
            const realResolv = resolveRealOrParent('/etc/resolv.conf');
            if (realResolv.startsWith('/run/') && existsSync(realResolv) && !seenRoBinds.has(realResolv)) {
              seenRoBinds.add(realResolv);
              addedRoBinds.push(realResolv);
            }
          }
        } catch {
          // Best-effort resolv.conf target bind
        }
      }

      // Explicit caller-supplied extra read-only & read-write binds (e.g. vendor CLI config/cache dirs)
      // Strictly refuses ALL FORBIDDEN_SYSTEM_ROOTS / FORBIDDEN_SYSTEM_PREFIXES, `/tmp`, `$HOME` root/ancestors,
      // and any sensitive credential/GoodVibes subpath.
      const extraRwBindsArgs: string[] = [];
      const boundGitFolders: GitFolder[] = [];
      const addedRwBinds: string[] = [];
      const inOpenFolders: string[] = [];
      const seenRwBinds = new Set<string>([realCwd]);
      const isSafeExtraBind = (candidate: string, isWritable: boolean, allowV4WorktreeRo = false): boolean => {
        const norm = candidate.length > 1 ? candidate.replace(/\/+$/, '') : candidate;
        if (
          norm === '/'
          || norm === '/tmp'
          || norm === '/private/tmp'
          || norm === '/var/tmp'
          || norm.startsWith('/var/tmp/')
          || norm === '/private/var/tmp'
          || norm.startsWith('/private/var/tmp/')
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
        if (
          expandedDeniedTargets.some((d) => {
            if (isWorktreeExemptProductHome(d, norm, allowV4WorktreeRo && !isWritable)) {
              return false;
            }
            return !escapesRelative(relative(d, norm)) || !escapesRelative(relative(norm, d));
          })
        ) {
          return false;
        }
        if (isWritable && (norm === '/opt' || norm.startsWith('/opt/') || norm === '/nix' || norm.startsWith('/nix/'))) {
          return false;
        }
        return true;
      };
      const safeExtraRoPaths: string[] = [];
      /** The paths by which the caller knows them, where links are on the way. */
      const namedByLinks: string[] = [resolve(options.namedCwd ?? options.cwd)].filter((path) => path !== realCwd && resolveRealOrParent(path) === realCwd);
      for (const rawRo of options.extraRoBinds ?? []) {
        if (!rawRo || !rawRo.trim()) continue;
        const absRo = resolve(rawRo);
        const realRo = resolveRealOrParent(rawRo);
        const allowV4WorktreeRo =
          isV4GoodVibesWorktreePath(absRo, rawHome || realHome)
          && isV4GoodVibesWorktreePath(realRo, rawHome || realHome);
        // Something protected may lie in it. In a folder that the command sees anyway it is covered there, and the rest has to
        // stay read-only all the same.
        const isInShownFolder = (path: string): boolean =>
          [realCwd, ...ownFolders].some((folder) => isPathStrictlyInside(path, folder))
          && !(realHome && isPathAtOrInside(realHome, path))
          && !expandedDeniedTargets.some((denied) => isPathAtOrInside(path, denied));
        if (![absRo, realRo].every((path) => isSafeExtraBind(path, false, allowV4WorktreeRo) || isInShownFolder(path))) continue;
        if (absRo !== realRo) namedByLinks.push(absRo);
        safeExtraRoPaths.push(realRo);
        if (!existsSync(rawRo) || seenRoBinds.has(realRo) || isPathEqual(realRo, realCwd)) continue;
        seenRoBinds.add(realRo);
        addedRoBinds.push(realRo);
      }
      const cwdIsReadOnly =
        Boolean(options.readOnlyCwd)
        || safeExtraRoPaths.some((ro) => isPathAtOrInside(realCwd, ro));
      for (const folder of ownFolders) {
        seenRwBinds.add(folder);
        addedRwBinds.push(folder);
        extraRwBindsArgs.push('--bind', folder, folder);
      }
      const isInOpenFolder = (path: string): boolean => isInOwnFolder(path)
        && !expandedDeniedTargets.some((denied) => isPathAtOrInside(path, denied) || isPathAtOrInside(denied, path));
      for (const rawRw of options.extraRwBinds ?? []) {
        if (!rawRw || !existsSync(rawRw)) continue;
        const absRw = resolve(rawRw);
        const realRw = resolveRealOrParent(rawRw);
        const isSafe = (): boolean => isSafeExtraBind(absRw, true) && isSafeExtraBind(realRw, true);
        if (absRw !== realRw && isSafe()) namedByLinks.push(absRw);
        // In a folder that is open anyway, a Git folder is mounted for what stays closed in it.
        const isOpenGitFolder = gitFolders.some((git) => git.path === realRw) && isInOpenFolder(realRw);
        if (seenRwBinds.has(realRw) || (!isOpenGitFolder && !isSafe())) continue;
        // Read-only roots always dominate read-write binds (including read-only cwd).
        if (
          safeExtraRoPaths.some((ro) => isPathAtOrInside(realRw, ro))
          || (cwdIsReadOnly && isPathAtOrInside(realRw, realCwd))
        ) {
          continue;
        }
        seenRwBinds.add(realRw);
        const git = gitFolders.find((folder) => folder.path === realRw);
        if (!git && isInOwnFolder(absRw) && isInOwnFolder(realRw)) {
          // It is open there already. As a mount of its own, a file couldn't be replaced, nor a folder moved.
          inOpenFolders.push(realRw);
          continue;
        }
        addedRwBinds.push(realRw);
        if (git) boundGitFolders.push(git);
        else extraRwBindsArgs.push('--bind', realRw, realRw);
      }
      const [openGitFolders, readOnlyFolders] = [new Set(boundGitFolders.map(({ path }) => path)), new Set([...safeExtraRoPaths, ...(cwdIsReadOnly ? [realCwd] : [])])];
      const boundSubmodules = submodules.filter(({ path }) => {
        if (isInOneOf(path, readOnlyFolders)) return false;
        // Each lies in the Git folder of its repository, so what holds for that holds for it as well.
        if (isInOneOf(path, openGitFolders)) return true;
        if (!isInOpenFolder(path) && !isSafeExtraBind(path, true)) return false;
        addedRwBinds.push(path);
        return true;
      });

      // Cover sensitive $HOME subpaths (including ~/.goodvibes, ~/.ssh, ~/.aws, ~/.cargo/credentials*,
      // browser profiles/caches, shell history, etc.) across ALL bound roots (realCwd,
      // auto-bound RO dirs, extraRoBinds, extraRwBinds), emitted LAST after all binds.
      // For high-risk credential directories and files under writable bound roots,
      // cover even when absent on host (and cover dangling symlink targets via lstat) so a process launched
      // in $HOME cannot plant ~/.ssh/authorized_keys, ~/.gitconfig, or follow a dangling symlink!
      const ALWAYS_COVER_HOME_DIRS = new Set([
        '.ssh', '.aws', '.gnupg', '.goodvibes', '.kube', '.docker',
        '.azure', '.config/gh', '.config/gcloud', '.config/op', '.password-store',
        '.local/share/keyrings',
        HARNESS_PROFILES,
      ]);
      const ALWAYS_COVER_HOME_FILES = new Set([
        '.gitconfig', '.npmrc', '.netrc', '.git-credentials', '.pypirc',
        '.yarnrc', '.yarnrc.yml',
        '.gem/credentials',
        '.cargo/credentials', '.cargo/credentials.toml',
        '.config/git/config', '.config/git/credentials', '.config/hub',
      ]);
      const hostBoundRoots: ReadonlySet<string> = new Set([realCwd, ...addedRoBinds, ...addedRwBinds, ...aroundToShow]);
      const writableBoundRoots: ReadonlySet<string> = new Set(cwdIsReadOnly ? addedRwBinds : [realCwd, ...addedRwBinds]);
      const isShown = (path: string): boolean => isInOneOf(path, hostBoundRoots);
      const shownLinks = ownFolders.length > 0 ? linksToFolders([rawHome], isShown) : [];
      /**
       * Something is mounted without following a link. In what the command sees anyway there can be links on the way to it,
       * and one of `shownLinks` can lead there.
       */
      const placeInView = (path: string): string => {
        const link = shownLinks.find((one) => isPathStrictlyInside(path, one.path));
        const at = link ? join(link.source, relative(link.path, path)) : path;
        return isStrictlyInsideAnyRoot(at, hostBoundRoots) ? resolveRealOrParent(at) : at;
      };
      const cwdIsNestedReadOnly = cwdIsReadOnly && isStrictlyInsideAnyRoot(realCwd, writableBoundRoots);
      // Partition read-only binds so any RO bind strictly inside realCwd (or extraRwBinds) —
      // including a read-only cwd nested inside an extraRwBinds ancestor — is emitted AFTER
      // `--bind realCwd realCwd` / `extraRwBindsArgs` (and overlay mounts) and BEFORE `sensitiveCovers`,
      // preventing writable root binds or intermediate overlays from overmounting nested RO binds.
      const preRwRoBinds: string[] = aroundToShow.flatMap((top) => ['--ro-bind', top, top]);
      const nestedRoPaths: string[] = [];
      for (const roPath of addedRoBinds) {
        if (isStrictlyInsideAnyRoot(roPath, writableBoundRoots)) {
          nestedRoPaths.push(roPath);
        } else {
          preRwRoBinds.push('--ro-bind', realPlaces.get(roPath) ?? roPath, placeInView(roPath));
        }
      }
      if (cwdIsNestedReadOnly && !nestedRoPaths.some((p) => isPathEqual(p, realCwd))) {
        nestedRoPaths.push(realCwd);
      }
      const postRwRoBindPaths = shallowFirst(nestedRoPaths, itself);
      const postRwRoBindPathSet = new Set<string>(postRwRoBindPaths);
      const existingNestedRoDirSet = new Set<string>();
      for (const roPath of postRwRoBindPaths) {
        const roSt = pathEntryLstat(roPath);
        if (roSt && roSt.isDirectory()) {
          existingNestedRoDirSet.add(roPath);
        }
      }
      const isInsideExistingNestedRoDir = remembered((candidate) => isInOneOf(candidate, existingNestedRoDirSet));
      const isStrictlyInsideExistingNestedRoDir = (candidate: string): boolean => isStrictlyInsideAnyRoot(candidate, existingNestedRoDirSet);
      const nonexistentNestedRoPaths = shallowFirst(new Set(
        safeExtraRoPaths.filter((roPath) =>
          isStrictlyInsideAnyRoot(roPath, writableBoundRoots)
          && !postRwRoBindPathSet.has(roPath)
          && !isInsideExistingNestedRoDir(roPath)
          && pathEntryLstat(roPath) === null,
        ),
      ), itself);
      const effectiveNonexistentNestedRoPaths: string[] = [];
      for (const roPath of nonexistentNestedRoPaths) {
        if (effectiveNonexistentNestedRoPaths.some((anc) => isPathAtOrInside(roPath, anc))) continue;
        effectiveNonexistentNestedRoPaths.push(roPath);
      }
      const postRwRoBinds: string[] = [];
      for (const roPath of postRwRoBindPaths) {
        postRwRoBinds.push('--ro-bind', realPlaces.get(roPath) ?? roPath, realPlaces.has(roPath) ? placeInView(roPath) : roPath);
      }
      const sensitiveCovers: string[] = [];
      const seenCovers = new Set<string>();
      const addCover = (targetPath: string, isDir: boolean): void => {
        if (isProtectedCoverRoot(targetPath) || targetPath === realCwd) return;
        if (seenCovers.has(targetPath)) return;
        // It can't be made there, not even to mount on.
        if (isInsideExistingNestedRoDir(targetPath) && pathEntryLstat(targetPath) === null) return;
        seenCovers.add(targetPath);
        if (isDir) sensitiveCovers.push('--tmpfs', targetPath);
        else sensitiveCovers.push('--ro-bind', '/dev/null', targetPath);
      };

      const isRealTargetProtectedOrHomeAncestor = (candidate: string): boolean =>
        isProtectedCoverRoot(candidate)
        || (realHome !== '' && (candidate === realHome || !escapesRelative(relative(candidate, realHome))));

      // Unified sensitive entry list: $HOME subpaths + relocated env-var credential/state paths + GoodVibes product homes.
      // Expand each spec with its symlink-resolved target (via `resolveRealOrParent`) so credentials/dotfiles
      // symlinked into `cwd` or extra binds (e.g. `~/.bashrc -> ~/dotfiles/bashrc`, `~/.ssh -> ~/dotfiles/ssh`,
      // `~/.config -> ~/dotfiles/config`, `KUBECONFIG=~/link -> ~/project/kube.yaml`) are covered and their
      // parent directories are overlaid even when the lexical path lies outside `hostBoundRoots`.
      interface BwrapSensitiveSpec {
        readonly target: string;
        readonly alwaysCoverDir: boolean;
        readonly alwaysCoverFile: boolean;
      }
      const sensitiveSpecMap = new Map<string, BwrapSensitiveSpec>();
      const upsertSpec = (entry: BwrapSensitiveSpec): void => {
        const prev = sensitiveSpecMap.get(entry.target);
        if (!prev) {
          sensitiveSpecMap.set(entry.target, entry);
        } else {
          sensitiveSpecMap.set(entry.target, {
            target: entry.target,
            alwaysCoverDir: prev.alwaysCoverDir || entry.alwaysCoverDir,
            alwaysCoverFile: prev.alwaysCoverFile || entry.alwaysCoverFile,
          });
        }
      };
      const addSpec = (spec: BwrapSensitiveSpec): void => {
        upsertSpec(spec);
        try {
          const resolved = resolveRealOrParent(spec.target);
          if (resolved !== spec.target && !isRealTargetProtectedOrHomeAncestor(resolved)) {
            const origSt = pathEntryLstat(spec.target);
            const resolvedSt = pathEntryLstat(resolved);
            const danglingSymlink = Boolean(origSt?.isSymbolicLink() && !resolvedSt);
            upsertSpec({
              target: resolved,
              alwaysCoverDir: spec.alwaysCoverDir,
              alwaysCoverFile: spec.alwaysCoverFile || (danglingSymlink && !spec.alwaysCoverDir),
            });
          }
        } catch {
          // Ignore cyclic/unreadable symlink target during sensitive spec expansion
        }
      };
      if (realHome) {
        const hasLibrary = pathEntryLstat(join(realHome, 'Library')) !== null;
        for (const subpath of closedHomeSubpaths) {
          // Only macOS has this folder. Without it, every command would see an empty one.
          if (sessionFolder && !hasLibrary && subpath.startsWith('Library/')) continue;
          addSpec({
            target: join(realHome, subpath),
            alwaysCoverDir: ALWAYS_COVER_HOME_DIRS.has(subpath),
            alwaysCoverFile: ALWAYS_COVER_HOME_FILES.has(subpath),
          });
        }
      }
      for (const envEntry of relocatedEnvEntries) {
        addSpec({
          target: envEntry.path,
          alwaysCoverDir: envEntry.kind === 'dir',
          alwaysCoverFile: envEntry.kind === 'file',
        });
      }
      for (const prodHome of productHomes) {
        addSpec({
          target: prodHome,
          alwaysCoverDir: true,
          alwaysCoverFile: false,
        });
      }
      // Sort shallower targets first so deeper full-deny covers always mount on top of shallower read-only covers.
      const isForMissing = !(forGit?.makesNoFiles && options.noOtherPrograms);
      const sensitiveSpecs = shallowFirst([...sensitiveSpecMap.values()].filter(({ target }) => isForMissing || pathEntryLstat(target) !== null), ({ target }) => target);
      const sensitiveTargetSet = new Set(sensitiveSpecs.map((s) => s.target));

      // Linux VFS/bwrap hardening:
      // 1. VFS `rename()` allows renaming a parent directory containing submounts unless the parent
      //    itself is a mountpoint (returns `EBUSY`). Every intermediate ancestor directory strictly
      //    inside `writableBoundRoots` leading to ANY multi-segment sensitive cover or symlinked
      //    dotfile target MUST be overlaid as a `--tmpfs` mountpoint (binding only its non-sensitive
      //    children), preventing `mv ~/.config ~/.config.moved && mkdir -p ~/.config/autostart` and
      //    `mv ~/dotfiles ~/dotfiles.moved` escapes!
      // 2. When a sensitive target (or an intermediate ancestor) does NOT exist on host or is a
      //    symlink, its parent directory (even if it is a `writableBoundRoot` such as `$HOME`) is
      //    also overlaid with `--tmpfs` so `bwrap` neither fails on symlink mount destinations nor
      //    creates and leaves behind empty mountpoint files/directories on host `$HOME`.
      // 3. Never overlay a sensitive directory itself (e.g. `~/.goodvibes`, `~/.ssh`) with host children.
      // Identify non-symlink sensitive directory targets so we never overlay a sensitive directory with host children.
      const sensitiveDirCoverSet = new Set<string>();
      for (const spec of sensitiveSpecs) {
        if (!isStrictlyInsideAnyRoot(spec.target, writableBoundRoots)) continue;
        const st = pathEntryLstat(spec.target);
        if ((st && st.isDirectory()) || (!st && spec.alwaysCoverDir)) {
          sensitiveDirCoverSet.add(spec.target);
        }
      }
      const isInsideSensitiveDirCover = remembered((candidate) => isInOneOf(candidate, sensitiveDirCoverSet));

      const overlayDirs = new Map<string, string | null>();
      // Folders on the way to something that is read-only for this command, which all exist: a mount of the folder on itself
      // is enough to keep it from being moved away.
      const foldersOnTheWay = new Set<string>();
      const coveredSensitiveTargets = new Set<string>(sensitiveTargetSet);
      const isSensitivePathOrTarget = (candidate: string): boolean => {
        if (coveredSensitiveTargets.has(candidate)) return true;
        for (let above = candidate; above !== dirname(above); above = dirname(above)) {
          if (
            sensitiveTargetSet.has(above)
            && !(isRealCwdGoodVibesWorktree && isWorktreeExemptProductHome(above, candidate, isV4GoodVibesWorktreePath(candidate, realHome)))
          ) {
            return true;
          }
        }
        return false;
      };
      const isForbiddenOverlaySourceDir = (realDir: string, lexicalCandidate: string, mayBeReadOnly = false): boolean => {
        const norm = realDir.length > 1 ? realDir.replace(/\/+$/, '') : realDir;
        if (isProtectedCoverRoot(norm) || matchesForbiddenSystemPath(norm)) return true;
        if (
          norm === '/var/tmp'
          || norm.startsWith('/var/tmp/')
          || norm === '/private/var/tmp'
          || norm.startsWith('/private/var/tmp/')
          || norm === '/dev/shm'
          || norm.startsWith('/dev/shm/')
        ) {
          return true;
        }
        if (isClosedInOtherHome(norm, realHome)) return true;
        if (!isInOneOf(norm, writableBoundRoots)) return true;
        if (!isPathEqual(norm, lexicalCandidate) && isPathAtOrInside(lexicalCandidate, norm)) return true;
        if (isInsideSensitiveDirCover(norm) || isSensitivePathOrTarget(norm)) return true;
        return !mayBeReadOnly && isInsideExistingNestedRoDir(norm);
      };
      const resolveOverlaySourceDir = (candidate: string, mayBeReadOnly = false): string | null => {
        try {
          const realDir = resolveRealOrParent(candidate);
          const dirSt = statSync(realDir);
          if (!dirSt.isDirectory() || isForbiddenOverlaySourceDir(realDir, candidate, mayBeReadOnly)) return null;
          return realDir;
        } catch {
          return null;
        }
      };

      const isInProject = (folder: string): boolean => realCwd !== realHome && isPathAtOrInside(folder, realCwd);
      const placeOnDisk = placesOnOtherDisks();
      // Before Linux 5.9: where the command's own folder lies that takes the place of this one, if not with GoodVibes' data.
      const placeFor = remembered((folder: string): string | undefined => {
        const helper = detectMountHelper(bwrap);
        return helper?.canMove && !helper.canMake && StandInFolders.areUsable(rawHome) && !StandInFolders.canLinkTo(rawHome, folder) ? placeOnDisk(folder) : undefined;
      });
      // Whether what a command makes in a folder is there for everybody at once even if that folder is replaced.
      const maySeeAtOnce = (folder: string): boolean => {
        const helper = detectMountHelper(bwrap);
        return helper !== null && (helper.canMake || (helper.canMove && (StandInFolders.canLinkTo(rawHome, folder) || placeFor(folder) !== undefined)));
      };
      const registerOverlayAncestorsForTarget = (targetPath: string, targetSt: ReturnType<typeof pathEntryLstat>, isSensitive = false): void => {
        if (!isStrictlyInsideAnyRoot(targetPath, writableBoundRoots)) return;
        // If a non-symlink ancestor is already a sensitive directory cover (e.g. ~/.goodvibes covers ~/.goodvibes/v4)
        // or an existing nested read-only directory, that subtree is already protected; do not overlay inside it.
        const parentOfTarget = dirname(targetPath);
        if (isInsideSensitiveDirCover(parentOfTarget) || isInsideExistingNestedRoDir(parentOfTarget)) return;

        // Check whether any intermediate ancestor on host is a regular non-dir file (cannot hold children).
        const ancestors: string[] = [];
        let cur = parentOfTarget;
        while (isStrictlyInsideAnyRoot(cur, writableBoundRoots) && !isProtectedCoverRoot(cur)) {
          if (isInsideSensitiveDirCover(cur) || isInsideExistingNestedRoDir(cur)) {
            return;
          }
          const curSt = pathEntryLstat(cur);
          if (curSt && !curSt.isDirectory() && !curSt.isSymbolicLink()) {
            return;
          }
          ancestors.push(cur);
          const next = dirname(cur);
          if (next === cur) break;
          cur = next;
        }

        // Every folder on the way has to be a mount of its own, so that `mv <folder> <folder>.moved` fails. Where the
        // next step is missing or a link, the folder is replaced: a mount on that step would create it for real, or
        // would not be possible. That goes for the writable root (such as the home folder) too. So are all folders on the
        // way to something protected: when another program puts a new file or folder in the place of one with a mount on
        // it, the kernel takes that mount away. In the project, what is made has to be there for everybody at once, so it
        // isn't where no helper can see to that, nor for what is only read-only for this one command. Where the helper can't
        // make files (before Linux 5.9), those get their second name there right after they are made.
        const isAlwaysReplaced = isSensitive && (!isInProject(parentOfTarget) || maySeeAtOnce(parentOfTarget));
        const canNotBeCovered = (st: ReturnType<typeof pathEntryLstat>): boolean =>
          isAlwaysReplaced || !st || st.isSymbolicLink() || (st.isFile() && !isInProject(parentOfTarget));
        let nextStep = targetSt;
        for (const anc of ancestors) {
          const ancSt = pathEntryLstat(anc);
          if (!overlayDirs.has(anc)) {
            const source = ancSt ? resolveOverlaySourceDir(anc) : null;
            if (canNotBeCovered(nextStep) || canNotBeCovered(ancSt) || source === null) overlayDirs.set(anc, source);
            else foldersOnTheWay.add(anc);
          }
          nextStep = ancSt;
        }
        const topParent = ancestors.length > 0 ? dirname(ancestors[ancestors.length - 1]!) : parentOfTarget;
        if (
          canNotBeCovered(nextStep)
          && !isProtectedCoverRoot(topParent)
          && !isInsideSensitiveDirCover(topParent)
          && isInOneOf(topParent, writableBoundRoots)
          && !overlayDirs.has(topParent)
        ) {
          overlayDirs.set(topParent, resolveOverlaySourceDir(topParent));
        }
      };

      for (const spec of sensitiveSpecs) {
        if (!isStrictlyInsideAnyRoot(spec.target, writableBoundRoots)) continue;
        const st = pathEntryLstat(spec.target);
        const needsCover = st !== null || spec.alwaysCoverDir || spec.alwaysCoverFile;
        if (!needsCover) continue;

        registerOverlayAncestorsForTarget(spec.target, st, true);

        // Also register overlay ancestors for symlink-resolved targets inside writableBoundRoots
        // (e.g. `~/.bashrc -> ~/dotfiles/bashrc` overlays `~/dotfiles` so `mv ~/dotfiles ...` returns EBUSY!).
        try {
          const realTarget = resolveRealOrParent(spec.target);
          if (
            realTarget !== spec.target
            && !isRealTargetProtectedOrHomeAncestor(realTarget)
            && isStrictlyInsideAnyRoot(realTarget, writableBoundRoots)
          ) {
            coveredSensitiveTargets.add(realTarget);
            const realSt = pathEntryLstat(realTarget);
            registerOverlayAncestorsForTarget(realTarget, realSt, true);
          }
        } catch {
          // Ignore cyclic/unreadable symlink target during overlay discovery
        }
      }
      // Also register intermediate ancestors for nested RO binds, nested read-only cwd,
      // and nonexistent nested safeExtraRoPaths strictly inside writableBoundRoots so Linux VFS
      // blocks `mv <ancestor> <ancestor>.moved` with EBUSY and nonexistent RO targets cannot be
      // created on the host filesystem.
      for (const roPath of postRwRoBindPaths) {
        if (isStrictlyInsideExistingNestedRoDir(roPath)) continue;
        registerOverlayAncestorsForTarget(roPath, pathEntryLstat(roPath));
      }
      for (const roPath of effectiveNonexistentNestedRoPaths) {
        registerOverlayAncestorsForTarget(roPath, null);
      }
      // Together with the folders above it, the Git folder of a worktree could be replaced by another one. So nothing on the
      // way to it may be in the command's reach before the helper has looked at it.
      const foldersToGit = new Set<string>();
      const helperForGit = boundGitFolders.length > 0 ? detectMountHelper(bwrap) : null;
      if (ownFolders.length > 0) {
        const others = new Set(overlayDirs.keys());
        for (const { path, isInFixed } of gitFolders) if (!isInFixed) registerOverlayAncestorsForTarget(path, pathEntryLstat(path), maySeeAtOnce(dirname(path)));
        for (const folder of overlayDirs.keys()) if (!others.has(folder)) foldersToGit.add(folder);
      }
      // Before Linux 5.9, nobody can make a file for the command in a Git folder that is read-only for it. So wherever something
      // is closed in one, the command has a folder of its own in its place there, too.
      const foldersWithClosed = (git: GitFolder): readonly string[] => [...new Set([...closedByMounts(git), ...git.links].map((path) => dirname(path)))].filter((folder) => pathEntryLstat(folder));
      const replacedGits = helperForGit?.canMove && !helperForGit.canMake && StandInFolders.areUsable(rawHome)
        ? boundGitFolders.filter((git) => maySeeAtOnce(git.path) && foldersWithClosed(git).every(isOpenFolder)) : [];
      const isGitBound = boundGitFolders.length > 0 || boundSubmodules.length > 0;
      const worktrees = isGitBound ? findWorktrees() : null;
      const others = othersByFolder(worktrees);
      const othersIn = (git: GitFolder): readonly string[] => others.get(worktreesOf(git)) ?? [];
      const othersInGit = new Set(replacedGits.flatMap(othersIn).filter(isOpenFolder));
      const foldersInGit = new Set([...replacedGits.flatMap(foldersWithClosed), ...othersInGit]);
      for (const folder of foldersInGit) overlayDirs.set(folder, folder);
      const closedInGit = [...replacedGits.flatMap(closedByMounts), ...[...othersInGit].flatMap(closedInOther)];
      const mountedInGit = new Set([...closedInGit, ...foldersInGit, ...replacedGits.flatMap((git) => [...git.onTheWay, ...othersIn(git)]), ...[...othersInGit].flatMap(closedInWorktree)]);
      const sortedParentOverlays = shallowFirst(overlayDirs.keys(), itself);
      const isDirectChildOfOverlay = (targetPath: string): boolean => overlayDirs.has(dirname(targetPath));
      const isInsideAnyOverlay = (targetPath: string): boolean =>
        sortedParentOverlays.some((overlayDir) => isPathStrictlyInside(targetPath, overlayDir));
      const hasUncoveredSymlinkAncestor = (targetPath: string): boolean => {
        let cur = dirname(targetPath);
        while (isStrictlyInsideAnyRoot(cur, hostBoundRoots) && !isProtectedCoverRoot(cur)) {
          const curSt = pathEntryLstat(cur);
          if (curSt?.isSymbolicLink() && !overlayDirs.has(cur)) return true;
          const next = dirname(cur);
          if (next === cur) break;
          cur = next;
        }
        return false;
      };
      const effectiveNonexistentNestedRoPathSet = new Set<string>(effectiveNonexistentNestedRoPaths);
      // What gets a mount of its own, or none at all, and so isn't mounted as an entry of the folder it lies in.
      const hasOwnMount = (path: string): boolean =>
        overlayDirs.has(path)
        || foldersOnTheWay.has(path)
        || postRwRoBindPathSet.has(path)
        || effectiveNonexistentNestedRoPathSet.has(path)
        || coveredSensitiveTargets.has(path)
        || mountedInGit.has(path)
        || placesOnDisks.has(path)
        || (sessionFolder !== undefined && writableBoundRoots.has(path));
      const overlayMounts: Mount[] = [];
      // Folders the command can't write to for real: it gets an error there instead of losing what it writes.
      const closedFolders: string[] = [];
      const addClosedFolder = (path: string): void => {
        overlayMounts.push({ kind: 'tmpfs', source: '', path });
        closedFolders.push(path);
      };
      const replacedFolders = sortedParentOverlays.map((overlayDir) => {
        const sourceDir = overlayDirs.get(overlayDir) ?? null;
        let realDir = sourceDir;
        if (!realDir && pathEntryLstat(overlayDir) === null) {
          try {
            realDir = resolveRealOrParent(overlayDir);
          } catch {
            // A circular link on the way to it.
          }
        }
        // Re-validate against the finalized sensitive target set (including symlink-resolved targets).
        if (realDir && !foldersInGit.has(overlayDir) && isForbiddenOverlaySourceDir(realDir, overlayDir)) realDir = null;
        return { overlayDir, sourceDir, realDir };
      });
      const placesOnDisks = new Set(replacedFolders.flatMap(({ realDir }) => (realDir ? placeFor(realDir) ?? [] : [])));
      const hasProtected = [...coveredSensitiveTargets, ...postRwRoBindPaths]
        .some((path) => isStrictlyInsideAnyRoot(path, writableBoundRoots) && pathEntryLstat(path) !== null);
      const mountHelper = replacedFolders.length > 0 || isGitBound || hasProtected ? detectMountHelper(bwrap) : null;
      const areChecked = worktrees !== null && !mountHelper?.canMake && !options.noOtherPrograms;
      const standIns = replacedFolders.length > 0 || mountHelper?.canMove || areChecked
        ? StandInFolders.open(rawHome, replacedFolders.flatMap(({ overlayDir, realDir }) => (realDir ? [{
            target: realDir, seenAt: overlayDir, isInGit: foldersInGit.has(overlayDir), isInProject: !foldersInGit.has(overlayDir) && (isInProject(realDir) || foldersToGit.has(overlayDir)),
            place: placeFor(realDir),
          }] : [])))
        : null;
      // The command itself can't get to its folders there, or the helper would take what it does in them for the real ones.
      for (const place of placesOnDisks) if (!overlayDirs.has(dirname(place)) && isShown(place) && existsSync(place)) addCover(place, true);
      for (const folder of foldersOnTheWay) {
        if (overlayDirs.has(folder)) continue;
        const source = resolveOverlaySourceDir(folder);
        if (source) overlayMounts.push({ kind: 'bind', source, path: folder, folder: true });
        else addClosedFolder(folder);
      }
      // Git looks for the repository in one folder after the other upwards, but by itself never in one on another disk.
      let isOnTwoDisks = false;
      for (const { overlayDir, sourceDir, realDir } of replacedFolders) {
        const standIn = standIns?.at(overlayDir);
        if (isGitBound && isPathStrictlyInside(realCwd, overlayDir)) isOnTwoDisks ||= !standIn || pathEntryLstat(standIn)?.dev !== pathEntryLstat(overlayDir)?.dev;
        if (standIn) overlayMounts.push({ kind: 'bind', source: standIn, path: overlayDir, folder: true });
        else addClosedFolder(overlayDir);
        // A link can lead into a folder that this command only gets to read.
        const readOnlyDir = sourceDir || isInsideExistingNestedRoDir(overlayDir) ? null : resolveOverlaySourceDir(overlayDir, true);
        const shownDir = readOnlyDir ?? (realDir && sourceDir);
        if (!shownDir) continue;
        const places = shownDir === overlayDir ? [overlayDir] : [overlayDir, shownDir];
        if (places.some((folder) => (!readOnlyDir && isInsideExistingNestedRoDir(folder)) || isSensitivePathOrTarget(folder))) continue;
        let children: Dirent[] = [];
        try {
          children = readdirSync(shownDir, { withFileTypes: true });
        } catch {
          children = [];
        }
        for (const child of children) {
          const childMountPath = `${overlayDir}/${child.name}`;
          const childHostPath = `${shownDir}/${child.name}`;
          if (hasOwnMount(childMountPath) || hasOwnMount(childHostPath)) continue;
          // In a folder that can only be read, nothing is mounted on the way to what is protected in it.
          if (readOnlyDir && [...coveredSensitiveTargets].some((path) => isPathStrictlyInside(path, childHostPath))) continue;
          // Some file systems don't say in the list what an entry is.
          const childSt = child.isDirectory() || child.isFile() || child.isSymbolicLink() ? child : pathEntryLstat(childHostPath);
          if (!childSt) continue;
          if (childSt.isDirectory() || childSt.isFile() || childSt.isSocket() || childSt.isFIFO()) {
            // `-try`: a temporary file of another program may be gone before the sandbox starts.
            overlayMounts.push({ kind: readOnlyDir ? 'ro-bind-try' : 'bind-try', source: childHostPath, path: childMountPath, folder: childSt.isDirectory() });
          } else if (childSt.isSymbolicLink()) {
            const madeByRunningCommand = newFolderBehindLink(childHostPath);
            if (madeByRunningCommand) {
              overlayMounts.push({ kind: 'bind-try', source: madeByRunningCommand, path: childMountPath });
              continue;
            }
            let safeLink = false;
            try {
              const resolvedChild = resolveRealOrParent(childHostPath);
              if (!isSensitivePathOrTarget(resolvedChild)) {
                safeLink = true;
              }
            } catch {
              safeLink = false;
            }
            if (safeLink) {
              try {
                const rawLink = readlinkSync(childHostPath);
                const linkTarget = shownDir === overlayDir || isAbsolute(rawLink)
                  ? rawLink
                  : resolve(shownDir, rawLink);
                overlayMounts.push({ kind: 'symlink', source: linkTarget, path: childMountPath });
              } catch {
                // Skip unreadable symlink
              }
            }
          }
        }
      }

      for (const roPath of effectiveNonexistentNestedRoPaths) {
        if (isProtectedCoverRoot(roPath) || isPathEqual(roPath, realCwd)) continue;
        if (sensitiveTargetSet.has(roPath) || !isDirectChildOfOverlay(roPath)) continue;
        postRwRoBinds.push('--ro-bind', '/dev/null', roPath);
      }

      const notThereYet = new Set<string>();
      for (const spec of sensitiveSpecs) {
        const { target, alwaysCoverDir, alwaysCoverFile } = spec;
        if (!isStrictlyInsideAnyRoot(target, hostBoundRoots)) continue;
        const st = pathEntryLstat(target);
        if (!st) {
          if (!isStrictlyInsideAnyRoot(target, writableBoundRoots)) continue;
          if (isInsideExistingNestedRoDir(target)) continue;
          if (hasUncoveredSymlinkAncestor(target)) continue;
          const parentSt = pathEntryLstat(dirname(target));
          const parentCanHoldChild =
            !parentSt
            || parentSt.isDirectory()
            || (parentSt.isSymbolicLink() && overlayDirs.has(dirname(target)));
          if (sessionFolder && !alwaysCoverDir && !alwaysCoverFile) {
            // Nothing of that name would be carried over from a folder that is replaced, so the command gets an error when
            // it tries to make it. Anywhere else there is nothing to protect yet: what it makes there is its own.
            if (parentCanHoldChild && isDirectChildOfOverlay(target)) addCover(target, !target.endsWith('history'));
            else notThereYet.add(target);
          } else if (parentCanHoldChild && (alwaysCoverDir || alwaysCoverFile)) {
            addCover(target, alwaysCoverDir);
            const realTarget = resolveRealOrParent(target);
            const realTargetIsProtectedOrHomeAncestor =
              isProtectedCoverRoot(realTarget)
              || (realHome !== '' && (realTarget === realHome || !escapesRelative(relative(realTarget, realHome))));
            if (
              realTarget !== target
              && !realTargetIsProtectedOrHomeAncestor
              && isStrictlyInsideAnyRoot(realTarget, writableBoundRoots)
              && !pathEntryLstat(realTarget)?.isSymbolicLink()
            ) {
              const realParentSt = pathEntryLstat(dirname(realTarget));
              if (!realParentSt || realParentSt.isDirectory()) {
                addCover(realTarget, alwaysCoverDir);
              }
            }
          }
          continue;
        }
        try {
          if (st.isDirectory() || st.isFile()) {
            if (!hasUncoveredSymlinkAncestor(target)) {
              addCover(target, st.isDirectory());
            }
            const realTarget = resolveRealOrParent(target);
            const realTargetIsProtectedOrHomeAncestor =
              isProtectedCoverRoot(realTarget)
              || (realHome !== '' && (realTarget === realHome || !escapesRelative(relative(realTarget, realHome))));
            if (
              realTarget !== target
              && !realTargetIsProtectedOrHomeAncestor
              && isStrictlyInsideAnyRoot(realTarget, hostBoundRoots)
              && (!pathEntryLstat(realTarget)?.isSymbolicLink() || isInsideAnyOverlay(realTarget))
            ) {
              addCover(realTarget, st.isDirectory());
            }
          } else if (st.isSymbolicLink()) {
            // If parent directory was overlaid with `--tmpfs`, cover the symlink path itself on tmpfs so
            // neither writes nor `rm -f <dotfile> && echo evil > <dotfile>` can succeed or persist!
            let coverDirOnOverlay = alwaysCoverDir;
            const realTarget = resolveRealOrParent(target);
            const targetIsProtectedOrHomeAncestor =
              isProtectedCoverRoot(realTarget)
              || (realHome !== '' && (realTarget === realHome || !escapesRelative(relative(realTarget, realHome))));
            if (!targetIsProtectedOrHomeAncestor) {
              const realInsideBound = isStrictlyInsideAnyRoot(realTarget, hostBoundRoots);
              const realInRoSystem = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc', '/opt', '/nix/store'].some((p) => realTarget === p || realTarget.startsWith(`${p}/`));
              try {
                const targetStat = statSync(realTarget);
                coverDirOnOverlay = targetStat.isDirectory();
                const realLstat = pathEntryLstat(realTarget);
                if (
                  (targetStat.isDirectory() || targetStat.isFile())
                  && (realInsideBound || realInRoSystem)
                  && (!realLstat?.isSymbolicLink() || isInsideAnyOverlay(realTarget))
                ) {
                  addCover(realTarget, targetStat.isDirectory());
                }
              } catch {
                // Dangling symlink pointing inside a writable bound root: cover resolved target so writes fail closed
                if (isStrictlyInsideAnyRoot(realTarget, writableBoundRoots)) {
                  const realLstat = pathEntryLstat(realTarget);
                  if (!realLstat?.isSymbolicLink() || isInsideAnyOverlay(realTarget)) {
                    addCover(realTarget, alwaysCoverDir);
                  }
                }
              }
            }
            if (isDirectChildOfOverlay(target)) {
              addCover(target, coverDirOnOverlay);
            }
          }
        } catch {
          // Skip unreadable entry
        }
      }

      const protectedPaths = [...coveredSensitiveTargets, ...postRwRoBindPaths, ...effectiveNonexistentNestedRoPaths, ...closedInGit, ...replacedGits.flatMap((git) => git.links), ...placesOnDisks]
        .filter((path) => !notThereYet.has(path));
      const helper = standIns ? mountHelper : null;
      const gitViews = helper?.canMake ? boundGitFolders.map(gitFolderView) : [];
      // There can be thousands of submodules, so none of them has a folder of the command's own in its place.
      const hasMountedSubmodules = helper?.canMove === true && !helper.canMake && boundSubmodules.length > 0;
      const freeGits = helper?.canMove && !helper.canMake
        ? [...boundGitFolders.filter((git) => !replacedGits.includes(git)), ...boundSubmodules].map((git) => freeGitFolder(git, othersIn(git))) : [];
      // Git takes a worktree for left over when it doesn't find its files, and deletes what it keeps for it.
      const pointers = mountsOf(worktrees?.all.flatMap(({ isOfAnother, pointer }) => (isOfAnother && pointer ? ['--ro-bind', pointer, pointer] : [])) ?? []);
      const boundFolders = [
        ...mountsOf([...preRwRoBinds, ...extraRwBindsArgs]),
        ...(helper?.canMake
          ? gitViews.flatMap((view) => view.mounts)
          // As a mount of its own, a folder can't be moved away with what is fixed in it.
          : mountsOf([
              ...[...boundGitFolders, ...boundSubmodules].flatMap((git) => [git.path, ...git.onTheWay, ...othersIn(git)]).flatMap((path) => ['--bind', path, path]),
              ...[...new Set([
                ...[...boundGitFolders, ...boundSubmodules].flatMap((git) => [...git.fixed, ...(git.rebase && existsSync(git.rebase) ? [git.rebase] : []), ...othersIn(git).flatMap(closedInWorktree)]),
                // In a folder of the command's own, nothing else shows it that.
                ...closedInGit.filter((path) => { const st = pathEntryLstat(path); return st?.isFile() || st?.isDirectory(); }),
              ])].flatMap((path) => ['--ro-bind', path, path]),
            ])),
        ...mountsOf(cwdIsNestedReadOnly ? [] : [cwdIsReadOnly ? '--ro-bind' : '--bind', realCwd, realCwd]),
      ];

      // In place of the settings of the computer, so that every other setting still comes before it. Only where Git leaves
      // those out, or the person's own settings files are covered, it takes their place: Git gives up when it can't open them.
      const settingsAreCovered = options.withoutSystemGitSettings === true
        || (realHome !== '' && gitSettingsFiles(realHome).some((file) => isStrictlyInsideAnyRoot(file, hostBoundRoots)));
      const shownToGit = [realCwd, ...addedRwBinds, ...inOpenFolders, ...safeExtraRoPaths, ...around];
      const gitIdentity = forGit?.settings ? null : gitIdentityFolder(realHome, shownToGit, { asSystemFile: !settingsAreCovered, at: GIT_SETTINGS_AT });
      const ownSettings = sessionFolder && settingsAreCovered && !forGit?.settings ? globalSettings(gitIdentity, sessionFolder) : null;
      const settingsForGit = forGit?.settings ?? (gitIdentity || ownSettings ? join(GIT_SETTINGS_AT, '0') : null);
      const settingsCover = settingsAreCovered && realHome !== '' ? gitSettingsCover(realHome, settingsForGit) : null;
      const closedSettings = settingsCover === null ? new Set<string>() : closedGitSettings(realHome, resolveRealOrParent);
      const closing = mountsOf([...postRwRoBinds, ...sensitiveCovers]);
      // Where a link can stand for the person's own file, Git finds the settings of the command by `HOME`, and changes them there. No variable
      // says where they are then, so a program that gives Git another home folder, as many tests do, gets what lies in that one.
      const homeSettings = join(realHome, '.gitconfig');
      const areAtHome = settingsCover !== null && !forGit?.settings && standIns !== null
        && overlayDirs.has(realHome) && protectedPaths.includes(homeSettings) && closing.some(({ path }) => path === homeSettings);
      const covers = closing.map((mount): Mount => {
        if (mount.source !== '/dev/null' || !closedSettings.has(mount.path) || settingsCover === null) return mount;
        const { path } = mount;
        if (!areAtHome || settingsForGit === null || !overlayDirs.has(dirname(path)) || !protectedPaths.includes(path)) return { ...mount, source: settingsCover };
        // The second place counts as empty: it leads nowhere until the command writes there. Else Git would take it with every home folder.
        return { kind: 'symlink', source: path === homeSettings ? settingsForGit : join(GIT_SETTINGS_AT, SECOND_SETTINGS), path };
      });
      // There, the name and email come with the settings of the computer.
      const forOtherHomes = areAtHome ? gitIdentityFolder(realHome, shownToGit, { asSystemFile: true, at: SYSTEM_GIT_SETTINGS_AT }) : null;
      // Without the helper nobody can put a link in the place of the settings of a repository. So the command gets a `git` that uses a
      // copy of them, as on macOS.
      const isNamedAsOwn = settingsAreCovered && !areAtHome;
      const systemSettings = areAtHome ? forOtherHomes && join(SYSTEM_GIT_SETTINGS_AT, '0') : settingsForGit;
      const ownSettingsFolder = ownSettings?.folder ?? gitIdentity;
      const ownGit = isOfSession && isGitBound && !mountHelper && !options.noOtherPrograms && !forGit
        ? standIns?.makeGitCommand(
            boundGitFolders.map((git) => ({ real: git.path, top: git.top, never: closedNamesIn(git), hasOthers: false })), boundSubmodules,
            isNamedAsOwn ? settingsForGit ?? '/dev/null' : systemSettings ?? findSystemFile(), closedGitSettings(rawHome), false,
            {
              variable: isNamedAsOwn ? 'GIT_CONFIG_GLOBAL' : 'GIT_CONFIG_SYSTEM',
              settings: ownSettingsFolder && join(ownSettingsFolder, '0'),
              socket: GIT_SOCKET_AT,
            },
          )
        : null;
      const callsGit = closedFiles.size > 0 ? libraryForCalledGit(realHome) : null;
      const closedGit = gitForClosedFiles(realHome, closedFiles, ownGit ? { folder: ownGit.folder, isAlone: false } : null, callsGit === null ? null : {});
      const firstGit = closedGit ? CLOSED_GIT_AT : ownGit?.folder;
      const startOfCommand = text.startOf(firstGit === undefined ? effectiveArgv : withNamedGits(effectiveArgv, { folder: firstGit }), sessionFolder
        ? { folder: join(sessionFolder, 'tmp'), shownAs: (name) => `/tmp/${name}` }
        : { shownAs: () => COMMAND_AT });
      const settingsMounts: readonly Mount[] = [
        ...(text.path !== undefined && !sessionFolder ? [{ kind: 'ro-bind', source: text.path, path: COMMAND_AT } as const] : []),
        ...(ownSettings ? [{ kind: 'bind', source: ownSettings.folder, path: GIT_SETTINGS_AT, folder: true } as const]
          : gitIdentity ? [{ kind: 'ro-bind', source: gitIdentity, path: GIT_SETTINGS_AT } as const] : []),
        ...(forOtherHomes ? [{ kind: 'ro-bind', source: forOtherHomes, path: SYSTEM_GIT_SETTINGS_AT } as const] : []),
        ...(closedGit ? [{ kind: 'ro-bind', source: closedGit, path: CLOSED_GIT_AT } as const] : []),
        ...(closedGit && callsGit ? [{ kind: 'ro-bind', source: dirname(callsGit), path: CALLED_GIT_AT } as const] : []),
        ...(ownGit?.readable ?? []).map((path) => ({ kind: 'ro-bind', source: path, path }) as const),
        ...[...(ownGit?.writable ?? []), ...(ownGit?.later?.names ?? []).map((name) => join(ownGit?.later?.dir ?? '', name))]
          .map((path) => ({ kind: 'bind', source: path, path, folder: true }) as const),
        ...(ownGit?.socket ? [{ kind: 'bind', source: ownGit.socket, path: GIT_SOCKET_AT, folder: false } as const] : []),
        ...(options.settingsFolder ? [{ kind: 'ro-bind', source: options.settingsFolder, path: '/run/goodvibes-settings' } as const] : []),
        ...(options.serversFolder ? [{ kind: 'ro-bind', source: options.serversFolder, path: GIT_SERVERS_AT } as const] : []),
        ...sshSettingsMounts(realHome),
        ...(forGit?.reads ?? []).map((path) => ({ kind: 'ro-bind', source: path, path }) as const),
        ...(forGit?.writes ?? []).map((path) => ({ kind: 'bind', source: path, path, folder: true }) as const),
        ...missingLinks(forGit?.links ?? [], isShown),
      ];
      /** On top of what covers the folders around them, under each path that the program may know them by. */
      const profileMounts = ([['ro-bind', ownProfile?.reads], ['bind', ownProfile?.writes]] as const).flatMap(([kind, paths = []]) =>
        paths.filter((path) => existsSync(path)).flatMap((path): readonly Mount[] => {
          const [source = path, ...others] = pathsOfProfile(path, realHome);
          const named = resolve(rawHome);
          const byNamedHome = named === realHome || shownLinks.some((link) => link.path === named)
            ? []
            : [source, ...others].filter((at) => isPathAtOrInside(at, realHome)).map((at) => join(named, relative(realHome, at)));
          return [source, ...[...others, ...byNamedHome].filter((at) => isInOneOf(at, seenCovers) || !hasUncoveredSymlinkAncestor(at))]
            .map((at) => ({ kind, source, path: at }));
        }));
      const variables: Record<string, string> = ownHome ? {} : { ...browserHome('/tmp', rawHome, sessionFolder && join(sessionFolder, 'tmp')) };

      const withSubmodules = new Set(boundGitFolders.flatMap((git) => (git.submoduleAt ? [git.path] : [])));
      // Before Linux 5.9, all there is to know about a submodule is in the list, so the helper asks for nothing but to save settings.
      const questions = helper?.canMove
        ? standIns?.answerAbout(helper.canMake ? boundGitFolders : [], isOfSession, unlessClosed((git, settings) => submoduleText(
            gitFolderView(git).watched.map((one) => (one.target === git.path ? { ...one, settings: settings?.folder } : one)), settings?.mounts() ?? [],
          )), isOfSession && boundGitFolders.length + boundSubmodules.length > 0 ? (settings) => (settings.look() ? '' : 'again') : undefined)
        : undefined;
      const { mounts: gitSettings, folders: settingsFolders } = (ownGit ? null : standIns)?.showGitSettings(
        helper && isOfSession ? boundGitFolders : [], helper && isOfSession ? boundSubmodules : [],
        isOfSession && questions !== undefined && (withSubmodules.size > 0 || hasMountedSubmodules),
      )
        ?? { mounts: [], folders: undefined };
      const replacedFiles = new Set(gitSettings.map(({ path }) => path));

      const databases = options.isolateNetwork ? [] : databaseMounts(sessionFolder ? join(sessionFolder, 'tmp') : undefined);
      let mounts: readonly Mount[] = [...boundFolders, ...overlayMounts, ...covers, ...pointers, ...settingsMounts, ...profileMounts, ...databases];
      const tmpArgs = sessionFolder || helper ? [] : ['--tmpfs', '/tmp'];
      if (sessionFolder || helper) {
        mounts = [
          ...(sessionFolder ? [] : [{ kind: 'tmpfs' as const, source: '', path: '/tmp' }]),
          ...boundFolders.filter(({ path }) => !overlayDirs.has(path) && !replacedFiles.has(path)),
          ...gitSettings,
          ...overlayMounts,
          ...covers,
          ...pointers,
          ...settingsMounts,
          ...profileMounts,
          ...(sessionFolder ? sessionMounts(sessionFolder) : []),
          ...databases,
          ...(ownHome ? [{ kind: 'bind' as const, source: ownHome, path: ownHome, folder: true }] : []),
          ...shownLinks,
        ];
      }
      if (namedByLinks.length > 0) mounts = [...mounts, ...namedLinks(namedByLinks, mounts, (path) => isShown(path) || isInSystemFolder(path))];
      if (sessionFolder || helper) mounts = mounts.map((mount) => ({ mount, depth: depthOf(mount.path) })).sort((a, b) => a.depth - b.depth).map(({ mount }) => mount);
      if (sessionFolder) {
        closedFolders.push('/dev', '/', ...covers.filter(({ kind }) => kind === 'tmpfs').map(({ path }) => path));
        const chosenTmp = options.temporaryFolder ?? join(sessionFolder, 'tmp');
        const inTmp = relative(join(sessionFolder, 'tmp'), chosenTmp);
        const tmp = escapesRelative(inTmp) ? chosenTmp : join('/tmp', inTmp);
        const hasCache = Boolean(ownHome)
          || (realHome !== '' && (isShown(realHome) || addedRwBinds.some((path) => isPathAtOrInside(path, join(realHome, '.cache')))));
        // Where the home folder isn't there, programs that can't do without a cache get one for the session.
        Object.assign(variables, { TMPDIR: tmp, TEMP: tmp, TMP: tmp }, hasCache ? {} : { XDG_CACHE_HOME: '/tmp/.cache', npm_config_cache: '/tmp/.npm' });
      }
      if (areAtHome) Object.assign(variables, forOtherHomes ? { GIT_CONFIG_SYSTEM: join(SYSTEM_GIT_SETTINGS_AT, '0') } : {});
      else if (settingsAreCovered || forGit?.settings) variables['GIT_CONFIG_GLOBAL'] = settingsForGit ?? '/dev/null';
      else if (settingsForGit) variables['GIT_CONFIG_SYSTEM'] = settingsForGit;
      if (isOnTwoDisks) variables['GIT_DISCOVERY_ACROSS_FILESYSTEM'] = '1';
      if (options.settingsFolder) for (const name of ['HOME', 'XDG_CONFIG_HOME']) variables[name] = '/run/goodvibes-settings';
      const check = areChecked ? new WorktreeCheck(worktrees, () => 'nothing', true) : null;
      if (check) standIns?.watchWorktrees(check);
      else if (worktrees && !options.noOtherPrograms) standIns?.noteWorktreeRights(worktrees.folders, worktrees.rights);
      // The check does it as well, but not in a folder of the command's own.
      if (!options.noOtherPrograms) standIns?.takeAwayAtEnd((check ? replacedGits : boundGitFolders).flatMap((git) => git.missing));
      mounts = standIns?.begin(mounts, protectedPaths, helper?.canMove) ?? mounts;
      const networkAndGroup = [
        '--unshare-pid',
        '--unshare-ipc',
        '--unshare-uts',
        ...(options.isDetached || options.hasOwnTerminal ? [] : ['--new-session']),
        '--die-with-parent',
        ...(options.isolateNetwork ? ['--unshare-net'] : []),
      ];
      const watched = helper?.canMove && standIns
        ? [
            ...freeGits.flatMap((view) => view.watched).map((one) => ({ ...one, settings: settingsFolders?.get(one.target) })),
            ...gitViews.flatMap((view) => view.watched).map((one) => ({ ...one, settings: settingsFolders?.get(one.target), questions: withSubmodules.has(one.target) ? questions : undefined })),
            ...standIns.watched().map((one) => (one.isInGit ? { ...one, isOfAnother: othersInGit.has(one.target), settings: settingsFolders?.get(one.target) } : one)),
          ]
        : [];
      // `whole`: the Git folder it is in. If that is in no other folder of the command, it stays there itself whatever is put in its place.
      const withRoot = <T extends { readonly path: string }>(one: T, whole = one.path): readonly (T & { readonly root: string })[] => {
        const root = [...writableBoundRoots].find((folder) => isPathStrictlyInside(whole, folder)) ?? whole;
        return root === one.path ? [] : [{ ...one, root }];
      };
      const sharedCovers = helper?.canMove
        ? [
            // A cover in a folder that is replaced stays: no other program gets at that folder.
            ...covers.filter(({ path }) => !overlayDirs.has(dirname(path)))
              .flatMap(({ kind, source, path }) => withRoot({ path, isReadable: kind === 'ro-bind' && source !== '/dev/null' && source !== settingsCover })),
            // Until the command ends it can only read a new one: which folders are in it and what has to be closed isn't known.
            ...(helper.canMake ? boundGitFolders.flatMap(({ path }) => withRoot({ path, isReadable: true })) : []),
            ...replacedGits.flatMap((git) => closedByMounts(git).flatMap((path) => withRoot({ path, isReadable: true }, git.path))),
          ].filter(({ path }) => pathEntryLstat(path)).concat(
            // Those are there.
            freeGits.flatMap(({ path, fixed }) => [{ path, isReadable: true, isFree: true }, ...fixed.map((one) => ({ path: one, isReadable: true }))].flatMap((one) => withRoot(one, path))),
          )
        : [];
      const missing = freeGits.flatMap((git) => git.missing.flatMap((path) => withRoot({ path }, git.path)));
      const list = helperList(
        helper ? mounts : [], closedFolders, watched, sharedCovers, helper?.canMove ? missing : [], helper?.canMake,
        !hasMountedSubmodules ? [] : [
          ...[...new Set(boundSubmodules.map(({ project }) => join(project, 'modules')))].map((path) => ({ source: path, path })),
          ...gitSettings.filter(({ path }) => path === SHOWN_AT),
        ],
      );
      const hasShell = Boolean(options.hasOwnTerminal || (helper?.language === 'bun' && standIns));
      const command = [
        ...(closedGit ? withFirst(CLOSED_GIT_AT, callsGit && join(CALLED_GIT_AT, basename(callsGit))) : []),
        ...(ownGit ? seatbeltStart(undefined, ownGit.env, closedGit ? undefined : ownGit.folder, []) : []),
        ...before,
        ...startOfCommand,
      ];
      const inSandbox = hasShell ? behindShell(command, Boolean(options.hasOwnTerminal)) : command;
      const start = helper && standIns
        ? helperStart(helper, { before: [bwrap, ...networkAndGroup], variables, file: standIns.keep(list.text), list, watched, cwd: realCwd }, inSandbox)
        : undefined;
      const { thoseLeft } = options;
      const started = thoseLeft === undefined || start ? inSandbox : thatWaits(inSandbox);
      const sandbox = start
        ? start.cmd
        : [
            bwrap,
            '--ro-bind', '/usr', '/usr',
            '--ro-bind', '/bin', '/bin',
            '--ro-bind-try', '/sbin', '/sbin',
            '--ro-bind', '/lib', '/lib',
            ...(existsSync('/lib64') ? ['--ro-bind', '/lib64', '/lib64'] : []),
            ...(existsSync('/opt') ? ['--ro-bind', '/opt', '/opt'] : []),
            ...(existsSync('/nix/store') ? ['--ro-bind', '/nix/store', '/nix/store'] : []),
            '--ro-bind', '/etc', '/etc',
            '--proc', '/proc',
            '--dev', '/dev',
            ...tmpArgs,
            ...variableArgs(variables),
            ...mounts.flatMap(mountArgs),
            ...closedFolders.flatMap((path) => ['--remount-ro', path]),
            ...networkAndGroup,
            '--chdir', realCwd,
            '--cap-drop', 'ALL',
            '--',
            ...withCheckedMounts(realCwd, mounts, options.isDetached ? inOwnSession(started) : started),
          ];

      return applyPostWrapResourceLimits(
        {
          ...(standIns || check || lfsHooks || ownSettings
            ? {
                finish: function* () {
                  if (worktrees && !check && !options.noOtherPrograms) openWorktrees(worktrees.folders, worktrees.rights);
                  const notes = standIns ? yield* standIns.finishInSteps() : check?.finish() ?? [];
                  return [...notes, ...(lfsHooks?.((git) => check?.hasSeenChange(git) !== false) ?? []), ...(ownSettings?.release() ?? [])];
                },
                keepFor: (pid: number) => standIns?.keepFor(pid),
              }
            : {}),
          ...(ownGit
            ? { pushes: ownGit.pushes, explain: (said: string) => explainRefusedSettings(boundGitFolders.map(settingsFileOf), realCwd, said, ownGit.savedErrors, true) }
            : {}),
          early: thoseLeft === undefined ? start?.early : undefined,
          cmd: thoseLeft === undefined ? sandbox : thatStaysBehind(thoseLeft, sandbox),
          sandboxedWithBwrap: true,
          processesAbove: (hasShell ? 3 : 2) + (thoseLeft === undefined ? 0 : SHELLS_AROUND_SANDBOX),
          sandboxBackend: 'bwrap',
          containmentStatus: 'active',
        },
        options.resourceLimits,
      );
    }
    const shownFolders = [realCwd, ...(options.extraRwBinds ?? []), ...(options.extraRoBinds ?? []), ...around];
    const keptIdentity = forGit?.settings ? null : gitIdentityFolder(realHome, shownFolders);
    const ownSettings = sessionFolder && !forGit?.settings ? globalSettings(keptIdentity, sessionFolder) : null;
    const gitIdentity = ownSettings?.folder ?? keptIdentity ?? undefined;
    // Git gives up when it can't open the person's own settings, so it gets others in their place.
    const gitSettingsFile = forGit?.settings ?? (gitIdentity ? join(gitIdentity, '0') : '/dev/null');
    const isSessionTmp = Boolean(sessionFolder && options.privateTmpDir === join(sessionFolder, 'tmp'));
    // Git saves which remote branch belongs to a branch in the settings, which are closed. So it gets a copy of them.
    const hasHelper = !seatbelt && Boolean(landlockHelper);
    const isAlone = !seatbelt && !hasHelper;
    // Where no helper decides what a command does with the worktrees of its repositories, GoodVibes looks after them.
    const worktrees = !hasHelper && (submodules.length > 0 || gitFolders.some((git) => git.writable)) ? findWorktrees() : null;
    /** Landlock alone closes these, and `GitSteps` does beside them what Git has to do there. */
    const others = isAlone ? (worktrees?.all ?? []).filter(({ isOfAnother }) => isOfAnother) : [];
    const closedTrees = others.map(({ folder }) => folder);
    const withClosedTrees = new Set(closedTrees.map((folder) => dirname(folder)));
    const isApart = (git: Submodule): boolean => withClosedTrees.has(worktreesOf(git));
    /** With the submodules that aren't open like all others. */
    const repositories: readonly GitFolder[] = withClosedTrees.size === 0 ? gitFolders : [...gitFolders, ...submodules.filter(isApart)];
    const together = withClosedTrees.size === 0 ? submodules : submodules.filter((git) => !isApart(git));
    const hasSecondFolders = (isOfSession || isAlone) && !options.noOtherPrograms;
    const writableGitFolders = hasSecondFolders ? repositories.filter((git) => git.writable) : [];
    const withSubmodules = hasHelper ? gitFolders.filter((git) => git.submoduleAt) : [];
    const gitCopies = (isAlone && !options.noOtherPrograms) || writableGitFolders.length > 0 || (hasSecondFolders && together.length > 0) || withSubmodules.length > 0 || (worktrees && !options.noOtherPrograms)
      ? StandInFolders.open(rawHome, []) : null;
    const check = worktrees && !options.noOtherPrograms
      ? new WorktreeCheck(worktrees, ({ isOwn, isOfAnother }) => (isOfAnother || (seatbelt && isOwn) ? 'all' : 'nothing'), Boolean(seatbelt))
      : null;
    if (check) gitCopies?.watchWorktrees(check);
    const decided = hasHelper && !options.noOtherPrograms ? gitFolders.filter((git) => git.writable).map(worktreesOf) : [];
    const rightsBefore = rightsOfWorktrees(decided);
    if (decided.length > 0) gitCopies?.noteWorktreeRights(decided, rightsBefore);
    const gitSettings = hasHelper ? gitCopies?.copyGitSettings(writableGitFolders) : undefined;
    const questions = gitCopies?.answerAbout(
      withSubmodules, isOfSession, unlessClosed((git, settings) => submoduleLines(git, settings?.folder)),
      withSubmodules.length > 0 || gitSettings?.size ? (settings) => settings.lookAndPutRealFirst() : undefined,
    );
    // Nothing can stand in the place of a closed file here. So what holds nothing that a command isn't told anyway stays open for
    // reading, and a Git that is started without the variables finds other settings by a script.
    const needsSettings = !hasHelper && !options.noOtherPrograms && realHome !== '';
    const openSettings = needsSettings ? openGitSettings(rawHome, shownFolders, [...shownFolders, ...ownFolders]) : new Set<string>();
    const closedSettings = needsSettings ? [...closedGitSettings(rawHome)].filter((file) => existsSync(file) && !openSettings.has(file)) : [];
    const ownGit = hasHelper ? undefined : gitCopies?.makeGitCommand(writableGitFolders.map((git) => ({
      real: git.path,
      top: git.top,
      never: closedNamesIn(git),
      hasOthers: withClosedTrees.has(worktreesOf(git)),
    })), hasSecondFolders ? together : [], gitSettingsFile, openSettings, isAlone);
    const script = ownGit || !needsSettings ? null : gitThatFindsSettings(rawHome, gitSettingsFile, { real: join(realCwd, '.git'), top: realCwd }, openSettings, ownSettings?.beside);
    const otherGit = ownGit ?? (script === null ? undefined : { folder: script, readable: [script], writable: [], env: {}, pushes: [] });
    const effectivePrivateTmpDir = options.privateTmpDir?.trim() || ensurePrivateSafeTmpCwd('goodvibes-sandbox-tmp');
    const callsGit = hasHelper && closedFiles.size > 0 ? libraryForCalledGit(rawHome) : null;
    const closedGit = gitForClosedFiles(
      rawHome, closedFiles, otherGit ? { folder: otherGit.folder, isAlone: Boolean(ownGit) && isAlone } : null, isAlone || callsGit ? { tmp: effectivePrivateTmpDir } : null,
    );
    const firstGit = closedGit === null
      ? otherGit
      : { folder: closedGit, writable: [], env: {}, pushes: [], ...otherGit, readable: [...(otherGit?.readable ?? []), closedGit, ...(callsGit ? [dirname(callsGit)] : [])] };
    const gitCommand = firstGit && {
      ...firstGit,
      env: forGit ? { ...firstGit.env, [GIT_FOLDER_VARIABLE]: firstGit.folder } : firstGit.env,
      // Git takes a worktree for broken if it can see its `.git` but not read it, and wants to write it again.
      readable: [...firstGit.readable, ...others.flatMap(({ pointer }) => pointer ?? [])],
    };
    const settingsCover = hasHelper && realHome !== '' ? gitSettingsCover(realHome, gitSettingsFile === '/dev/null' ? null : gitSettingsFile, ownSettings?.beside) : null;
    const named = ownProgram ? throughOwnBun(argv, ownProgram) : argv;
    const namedGit = closedGit ?? ownGit?.folder;
    const command = text.startOf(namedGit === undefined ? named : withNamedGits(named, { folder: namedGit }), { folder: effectivePrivateTmpDir });
    const start = closedGit ? [...withFirst(closedGit, callsGit), ...before] : before;
    gitCopies?.begin([], [], true);
    const shared = hasHelper && sessionFolder ? sharedTmp(sessionFolder) : undefined;
    const release = {
      ...(gitCopies || shared || check || lfsHooks || ownSettings || decided.length > 0
        ? {
            finish: function* (): Steps<readonly string[]> {
              openWorktrees(decided, rightsBefore);
              const notes = gitCopies ? yield* gitCopies.finishInSteps() : check?.finish() ?? [];
              return [...notes, ...(lfsHooks?.((git) => check?.hasSeenChange(git) !== false) ?? []), ...(ownSettings?.release() ?? []), ...(shared ? noteOnTaken(shared) : [])];
            },
          }
        : {}),
      ...(gitCopies ? { keepFor: (pid: number) => gitCopies.keepFor(pid) } : {}),
      ...(ownGit ? { pushes: ownGit.pushes } : {}),
      ...(closedSettings.length > 0 || ownGit
        ? {
            explain: (said: string) => [
              ...explainClosedSettings(closedSettings, said),
              ...(ownGit ? explainRefusedSettings(writableGitFolders.map(settingsFileOf), realCwd, said, ownGit.savedErrors) : []),
            ],
          }
        : {}),
    };
    if (seatbelt) {
      const seatbeltRoFiles: string[] = [];
      const firstArg = named[0];
      if (firstArg) {
        const resolvedBin = isAbsolute(firstArg) ? firstArg : Bun.which(firstArg);
        if (resolvedBin && existsSync(resolvedBin)) {
          seatbeltRoFiles.push(resolvedBin);
          const realBin = resolveRealOrParent(resolvedBin);
          if (realBin !== resolvedBin) seatbeltRoFiles.push(realBin);
        }
      }
      const programFolders: string[] = [];
      for (const { at, source } of options.noOtherPrograms ? [] : programPlacesOn(process.env['PATH'] ?? '')) {
        (statSync(source).isDirectory() ? programFolders : seatbeltRoFiles).push(at);
      }
      const id = options.id ?? randomUUID();
      gitCopies?.noteSandbox(id);
      const inTmp = sessionFolder ? tmpOnMac(id, sessionFolder, effectivePrivateTmpDir, shownFolders, argv) : undefined;
      const { args, end } = startSeatbelt(rawHome, buildSeatbeltRules(realCwd, Boolean(options.isolateNetwork), rawHome, effectivePrivateTmpDir, {
        id,
        extraRoBinds: [...(options.extraRoBinds ?? []), ...gitFolders.flatMap((git) => (git.writable ? closedIn(git) : []))],
        closedLinks: gitFolders.flatMap((git) => git.links),
        extraRwBinds: options.extraRwBinds,
        submodules,
        worktrees: worktrees?.all,
        neverLocked: [...(worktrees?.folders.map((folder) => dirname(folder)) ?? []), ...(gitCommand?.writable ?? [])],
        around,
        extraRoFiles: seatbeltRoFiles,
        programFolders,
        ownProgram,
        // A copy names the lists beside the first one.
        settingsFolders: [keptIdentity ?? undefined, options.settingsFolder, options.serversFolder],
        globalSettings: ownSettings?.folder,
        openSettings,
        forGit,
        gitCommand,
        ownFolders,
        ownHome,
        ownProfile,
        isSessionTmp,
        closedInTmp: inTmp?.closed,
        readOnlyCwd: options.readOnlyCwd,
      }));
      const endInTmp = inTmp?.begin();
      return applyPostWrapResourceLimits(
        {
          cmd: [
            seatbelt,
            ...args,
            '--',
            ...seatbeltStart(options.isCheckedCwd ? realCwd : undefined, {
              GIT_CONFIG_GLOBAL: gitSettingsFile, ...(ownHome ? {} : browserHome(effectivePrivateTmpDir, rawHome, effectivePrivateTmpDir)), ...gitCommand?.env, ...inTmp?.env,
            }, gitCommand?.folder, seatbeltRoFiles),
            ...start,
            ...command,
          ],
          ...release,
          finish: function* () {
            end();
            endInTmp?.();
            return release.finish ? yield* release.finish() : [];
          },
          ...(inTmp ? { explain: (said: string) => [...(release.explain?.(said) ?? []), ...inTmp.explain(said)] } : {}),
          id,
          sandboxedWithBwrap: false,
          sandboxBackend: 'seatbelt',
          containmentStatus: 'active',
        },
        options.resourceLimits,
      );
    }
    if (landlock) {
      const notToChange: FoldersNotToChange[] = [];
      const gitPaths = new Set([...gitFolders, ...submodules].map((git) => git.path));
      const cmd = buildLandlockWrappedCommand(command, {
        launcherPath: landlock.launcherPath,
        abiVersion: landlock.abiVersion,
        cwd: realCwd,
        isCheckedCwd: options.isCheckedCwd,
        isolateNetwork: options.isolateNetwork,
        privateTmpDir: effectivePrivateTmpDir,
        around,
        // Without the helper no new file can be made in a folder that holds something fixed, and Git has to make some
        // in the folder of the worktree. A repository without one can be read but not committed to.
        extraRoBinds: [
          ...(options.extraRoBinds ?? []),
          ...repositories.flatMap((git) => (landlockHelper ? (git.isInFixed ? [] : closedIn(git)) : [...git.fixed, ...(git.rebase ? [git.rebase] : [])].filter((path) => dirname(path) === git.path))),
          ...closedTrees,
        ],
        closedLinks: repositories.flatMap((git) => (landlockHelper && git.isInFixed ? [] : git.links)),
        helper: landlockHelper,
        beside: isAlone && !options.noOtherPrograms
          ? (rights) => gitCopies?.helpBesideClosed(
              rawHome, rights, gitPaths, namedGit === undefined ? [] : [...new Set([namedGit, ...(otherGit ? [otherGit.folder] : [])])],
            ) ?? null
          : undefined,
        // What a Git can't change in its own folder is told by `git-landlock-steps.ts`.
        tellFolders: ({ held, ...more }) => {
          notToChange.push({ ...more, held: new Map([...held].filter(([folder]) => !gitFolders.some((git) => isPathAtOrInside(folder, git.path)))) });
        },
        worktrees: new Map(landlockHelper ? gitFolders.filter((git) => git.writable).map((git) => [worktreesOf(git), ownWorktreeIn(git)] as const) : []),
        gitFoldersInFixed: repositories.flatMap((git) => (git.writable && git.isInFixed ? [{ path: git.path, fixed: [...closedIn(git), ...git.links, ...closedTrees] }] : [])),
        submodules: landlockHelper ? undefined : together,
        gitCommand,
        gitSettings,
        questions: questions === undefined ? undefined : new Map(withSubmodules.map((git) => [git.path, questions] as const)),
        shared,
        repositories: gitPaths,
        extraRwBinds: options.extraRwBinds,
        ownFolders,
        ownHome,
        ownProfile,
        before: start,
        isSessionTmp,
        sessionFolder,
        readOnlyCwd: options.readOnlyCwd,
        homeDir: rawHome,
        ownProgram,
        gitIdentity,
        isOwnIdentity: ownSettings !== null,
        settingsCover: settingsCover === null ? undefined : { file: settingsCover, places: closedGitSettings(realHome) },
        settingsFolders: [keptIdentity ?? undefined, options.settingsFolder, options.serversFolder],
        openSettings,
        forGit,
        noOtherPrograms: options.noOtherPrograms,
      });
      return applyPostWrapResourceLimits(
        {
          cmd,
          ...release,
          explain: (said: string) => [...(release.explain?.(said) ?? []), ...notToChange.flatMap((folders) => explainRefusedChanges(folders, argv, said))],
          sandboxedWithBwrap: false,
          processesAbove: landlockHelper ? processesOfHelper(landlockHelper, cmd) : 0,
          sandboxBackend: 'landlock',
          containmentStatus: 'active',
        },
        options.resourceLimits,
      );
    }
  }
  if (wantSandbox) {
    return applyPostWrapResourceLimits(
      {
        cmd: [...text.startOf(onHost)],
        sandboxedWithBwrap: false,
        sandboxBackend: 'none',
        containmentStatus: 'unavailable',
        containmentWarning: `There is no sandbox on this computer, so this runs without one. ${detectContainmentCapabilities().problem ?? ''}`,
      },
      options.resourceLimits,
    );
  }
  return applyPostWrapResourceLimits(
    { cmd: [...text.startOf(onHost)], sandboxedWithBwrap: false, sandboxBackend: 'none', containmentStatus: 'host' },
    options.resourceLimits,
  );
}
