import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { inheritedEnvWithoutCredentials } from '../../tools/exec/credential-env.js';
import { buildBwrapArgv, buildSeatbeltArgv, hostSandboxAvailability, runResolverConfigPath } from '../../tools/exec/sandbox.js';
import { goodVibesStateRoots } from '../../tools/exec/sandbox-home.js';
import { ContainmentUnavailableError } from './errors.js';
import type {
  SandboxBackendProbe,
  SandboxLaunchPlan,
  SandboxProfile,
} from './types.js';

/**
 * The boundary a sandbox session can use on this host: bubblewrap when the
 * exec sandbox's host probe passed (the same one value the exec tool acts on),
 * otherwise host processes with no boundary.
 */
export function probeSandboxBackends(): SandboxBackendProbe {
  const availability = hostSandboxAvailability();
  const resolvedBackend = availability.available && availability.backend !== 'none'
    ? availability.backend
    : 'host';
  return Object.freeze({
    resolvedBackend,
    backends: [
      Object.freeze({
        id: 'bubblewrap' as const,
        available: availability.available && availability.backend === 'bubblewrap',
        detail: availability.backend === 'bubblewrap' ? availability.reason : 'Linux bubblewrap backend',
      }),
      Object.freeze({
        id: 'seatbelt' as const,
        available: availability.available && availability.backend === 'seatbelt',
        detail: availability.backend === 'seatbelt' ? availability.reason : 'macOS Seatbelt (sandbox-exec) backend',
      }),
      Object.freeze({ id: 'host' as const, available: true, detail: 'runs the process directly on the host, with no boundary' }),
    ],
    warnings: availability.available ? [] : [`processes cannot be contained on this host: ${availability.reason}`],
  });
}

/**
 * The launch plan for a session of this profile. Nothing is spawned here; each
 * process the session runs is wrapped with {@link sandboxCommandWrapper}.
 *
 * A session is contained or it is not started: with no boundary on this host,
 * or a profile with network off on a host whose boundary cannot take the
 * network away, it throws ContainmentUnavailableError naming why and what to
 * do. A host session (no boundary, host network) is planned only when the
 * person asked for one (`host: true`, `--host`), and its summary says so.
 */
export function buildSandboxLaunchPlan(
  profile: SandboxProfile,
  workspaceRoot: string,
  writableExtras: readonly string[] = [],
  options: { readonly host?: boolean | undefined } = {},
): SandboxLaunchPlan {
  const root = resolve(workspaceRoot);
  if (options.host === true) {
    return Object.freeze({
      backend: 'host',
      workspaceRoot: root,
      writableExtras: [],
      network: 'enabled',
      summary: `host process in ${root}, asked for with --host: no boundary, host network shared${profile.network === 'disabled' ? ' (the profile\'s network off does not apply)' : ''}`,
    });
  }
  const availability = hostSandboxAvailability();
  const hasBwrap = availability.available && availability.backend === 'bubblewrap' && Boolean(availability.bwrapPath);
  const hasSeatbelt = availability.available && availability.backend === 'seatbelt' && Boolean(availability.seatbeltPath);
  if (!hasBwrap && !hasSeatbelt) {
    throw new ContainmentUnavailableError(
      `A ${profile.id} sandbox session was not started: no boundary is available on this host (${availability.reason}).`,
      'Install bubblewrap (bwrap) on Linux/WSL or use macOS Seatbelt (sandbox-exec), or start a session with no boundary and the host network on purpose: "Start a sandbox session", Boundary "On this machine, with no boundary".');
  }
  if (profile.network === 'disabled' && !availability.networkIsolationGuaranteed) {
    throw new ContainmentUnavailableError(
      `A ${profile.id} sandbox session was not started: its profile has network off, and this host's boundary cannot take the network away.`,
      'Allow user namespaces with network isolation on this host, or start a session with no boundary on purpose: "Start a sandbox session", Boundary "On this machine, with no boundary".');
  }
  const extras = writableExtras.filter((path) => isAbsolute(path));
  if (hasSeatbelt) {
    return Object.freeze({
      backend: 'seatbelt',
      seatbeltPath: availability.seatbeltPath,
      workspaceRoot: root,
      writableExtras: extras,
      network: profile.network,
      summary: `seatbelt: workspace ${root} writable${extras.length > 0 ? ` (and ${extras.join(', ')})` : ''}, system read-only, sensitive $HOME secrets denied, `
        + (profile.network === 'enabled' ? 'host network shared' : 'network off'),
    });
  }
  return Object.freeze({
    backend: 'bubblewrap',
    bwrapPath: availability.bwrapPath,
    workspaceRoot: root,
    writableExtras: extras,
    network: profile.network,
    summary: `bubblewrap: workspace ${root} writable${extras.length > 0 ? ` (and ${extras.join(', ')})` : ''}, system read-only, $HOME private except its toolchain installs (read-only) and caches (writable), /tmp private, `
      + (profile.network === 'enabled' ? 'host network shared' : 'network off'),
  });
}

/** Paths the boundary already binds read-only from the host. */
const SYSTEM_ROOTS = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc'];

/**
 * Isolated runtime/virtual host subtrees that must NEVER be auto-bound from
 * untrusted command arguments or executable paths (doing so would overmount
 * bubblewrap's private --tmpfs /run, --proc /proc, --dev /dev, or host /sys).
 */
const BLOCKED_AUTO_BIND_SUBTREES = [
  '/run',
  '/var/run',
  '/private/var/run',
  '/var/log',
  '/private/var/log',
  '/var/lib',
  '/var/spool',
  '/var/db',
  '/var/cache',
  '/private/var/db',
  '/private/var/root',
  '/proc',
  '/dev',
  '/sys',
  '/root',
  '/boot',
  '/System',
  '/Library',
  '/mnt',
  '/media',
  '/Volumes',
  '/srv',
  '/home',
  '/Users',
  '/var/home',
];

const SENSITIVE_HOME_SUBDIRS_FOR_AUTOBIND = [
  '.goodvibes',
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
  '.kube',
  '.docker',
  '.config',
  'Library/Keychains',
];

/** Exact host roots that must never be auto-bound whole. */
const BLOCKED_AUTO_BIND_EXACT = new Set([
  '/',
  '/tmp',
  '/var/tmp',
  '/private/tmp',
  '/private/var/tmp',
  '/var',
  '/private/var',
  '/private',
]);

/** Temp roots whose subtrees are isolated by `--tmpfs` and must not be auto-bound from untrusted args. */
const ISOLATED_TEMP_ROOTS = ['/tmp', '/var/tmp', '/private/tmp', '/private/var/tmp'];

/** Dynamic-linker / libc hijack variables stripped whenever spawning a sandbox wrapper. */
const DYNAMIC_LINKER_ENV_RE = /^(?:LD_|DYLD_|GCONV_PATH$|LOCPATH$|GETCONF_DIR$|HOSTALIASES$|RES_OPTIONS$|NLSPATH$|GLIBC_TUNABLES$|RESOLV_HOST_CONF$|LOCALDOMAIN$|TZDIR$)/i;

const MAX_SPECIAL_NODE_SCAN_DEPTH = 4;
const MAX_SPECIAL_NODE_SCAN_ENTRIES = 1024;
const INSTALL_ROOT_RUNTIME_SUBDIRS = ['run', 'var', 'tmp', 'sockets'];
const INSTALL_ROOT_SAFE_TOOLCHAIN_SUBDIRS = ['bin', 'lib', 'lib64', 'libexec', 'share', 'include'];
const INSTALL_ROOT_STRICT_SUBDIRS = new Set(['bin', 'libexec']);
const TRUSTED_OPT_TOOLCHAIN_PREFIXES = ['/opt/homebrew', '/opt/local'];
const TRUSTED_SYSTEM_TOOLCHAIN_PREFIXES = ['/opt/homebrew', '/opt/local', '/usr/local', '/nix/store', '/gnu/store', '/usr'];

/**
 * Breadth-first scan for Unix sockets, FIFOs, and device nodes so shallow
 * (depth-0) sockets are always inspected completely before any deep sibling
 * directory can exhaust the entry budget.
 */
function scanDirectorySpecialNodes(dir: string, maxDepth = MAX_SPECIAL_NODE_SCAN_DEPTH): 'clean' | 'found' | 'limit' {
  let visited = 0;
  let hitLimit = false;
  const queue: Array<{ readonly path: string; readonly depth: number }> = [{ path: dir, depth: 0 }];
  for (let head = 0; head < queue.length; head++) {
    const current = queue[head]!;
    let entries;
    try {
      entries = readdirSync(current.path, { withFileTypes: true });
    } catch {
      // Fail closed if any directory cannot be inspected.
      return 'found';
    }
    for (const entry of entries) {
      visited += 1;
      if (entry.isSocket() || entry.isFIFO() || entry.isCharacterDevice() || entry.isBlockDevice()) {
        return 'found';
      }
      // Always finish checking all depth-0 entries before applying the entry budget to deeper levels.
      if (current.depth > 0 && visited > MAX_SPECIAL_NODE_SCAN_ENTRIES) {
        hitLimit = true;
        break;
      }
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        if (current.depth >= maxDepth) {
          hitLimit = true;
          continue;
        }
        if (visited > MAX_SPECIAL_NODE_SCAN_ENTRIES) {
          hitLimit = true;
          continue;
        }
        queue.push({ path: resolve(current.path, entry.name), depth: current.depth + 1 });
      }
    }
    if (hitLimit && current.depth > 0 && visited > MAX_SPECIAL_NODE_SCAN_ENTRIES) {
      break;
    }
  }
  return hitLimit ? 'limit' : 'clean';
}

/**
 * Strip dynamic-linker and libc injection variables before invoking an
 * unprivileged sandbox wrapper (`bwrap` or `sandbox-exec`) so untrusted
 * child environment variables cannot hijack the wrapper process itself.
 */
export function stripDynamicLinkerEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const clean: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (DYNAMIC_LINKER_ENV_RE.test(key)) continue;
    clean[key] = value;
  }
  return clean;
}

function within(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/** `.../prefix/bin/tool` → `.../prefix`, so the tool's own libraries come with it. */
function installRoot(executable: string, home: string): string {
  const dir = dirname(executable);
  const root = basename(dir) === 'bin' ? dirname(dir) : dir;
  // Never re-expose the whole home directory the boundary hides.
  return within(home, root) ? dir : root;
}

/**
 * The host paths a program needs to start inside the boundary that the
 * boundary does not already provide: the install root of the executable (and
 * of its link target), and absolute path arguments that fall inside a trusted
 * system toolchain prefix (`TRUSTED_SYSTEM_TOOLCHAIN_PREFIXES`) or a synthetic
 * temp sibling directory alongside an isolated test `$HOME`. Bound read-only.
 * A program on the system paths needs none.
 *
 * Arbitrary host directories, paths inside `$HOME` (or symlinks leading into
 * `$HOME`), ancestors of `$HOME` (such as `/home` or `/Users`), isolated
 * runtime/virtual roots (`/run`, `/proc`, `/dev`, `/sys`), and exact root/temp
 * roots (`/`, `/tmp`, `/var/tmp`) are never auto-bound.
 */
export function programReadOnlyPaths(command: string, args: readonly string[], workspaceRoot: string, home: string = homedir()): string[] {
  const paths = new Set<string>();
  const resolvedHomeLexical = resolve(home);
  const resolvedWorkspaceLexical = resolve(workspaceRoot);
  let resolvedHomeReal: string | undefined;
  const realHome = (): string => {
    if (resolvedHomeReal === undefined) {
      try { resolvedHomeReal = realpathSync(resolvedHomeLexical); } catch { resolvedHomeReal = resolvedHomeLexical; }
    }
    return resolvedHomeReal;
  };
  let resolvedWorkspaceReal: string | undefined;
  const realWorkspace = (): string => {
    if (resolvedWorkspaceReal === undefined) {
      try { resolvedWorkspaceReal = realpathSync(resolvedWorkspaceLexical); } catch { resolvedWorkspaceReal = resolvedWorkspaceLexical; }
    }
    return resolvedWorkspaceReal;
  };
  const syntheticTempRoots = (() => {
    const roots = new Set<string>(ISOLATED_TEMP_ROOTS);
    const hostTmp = resolve(tmpdir());
    roots.add(hostTmp);
    try { roots.add(realpathSync(hostTmp)); } catch { /* ignore */ }
    return [...roots];
  })();
  const isSyntheticTempSibling = (candidate: string): boolean => {
    const homeCandidates = [resolvedHomeLexical, realHome()];
    return homeCandidates.some((homePath) => {
      const homeParent = dirname(homePath);
      return syntheticTempRoots.some((tmpRoot) =>
        within(candidate, tmpRoot)
        && homeParent !== tmpRoot
        && within(homePath, tmpRoot)
        && within(candidate, homeParent),
      );
    });
  };
  const isAllowedArgAutoBindDir = (candidate: string): boolean =>
    TRUSTED_SYSTEM_TOOLCHAIN_PREFIXES.some((prefix) => within(candidate, prefix))
    || isSyntheticTempSibling(candidate);
  const isBlockedCandidate = (candidate: string): boolean => {
    if (BLOCKED_AUTO_BIND_EXACT.has(candidate)) return true;
    const inWorkspace = within(candidate, resolvedWorkspaceLexical) || within(candidate, realWorkspace());
    if (BLOCKED_AUTO_BIND_SUBTREES.some((root) => within(candidate, root))) return true;
    // Never auto-bind arbitrary `/opt/...` trees; allow only explicitly trusted toolchain prefixes.
    if (!inWorkspace && within(candidate, '/opt') && !TRUSTED_OPT_TOOLCHAIN_PREFIXES.some((prefix) => within(candidate, prefix))) {
      return true;
    }
    // Never bind `$HOME` itself or any ancestor of `$HOME` (e.g. `/home`, `/Users`).
    if (within(resolvedHomeLexical, candidate) || within(realHome(), candidate)) return true;
    // Never auto-bind inside `$HOME` unless inside the workspace.
    const inHome = within(candidate, resolvedHomeLexical) || within(candidate, realHome());
    if (inHome && !inWorkspace) return true;
    // Never auto-bind host `/tmp` or `/var/tmp` subtrees (which would punch through
    // bubblewrap's `--tmpfs /tmp` and expose tmux/X11/ssh-agent/egress sockets),
    // except inside a dedicated synthetic home parent created by unit tests.
    for (const tmpRoot of ISOLATED_TEMP_ROOTS) {
      if (within(candidate, tmpRoot) && !inWorkspace) {
        if (!isSyntheticTempSibling(candidate)) return true;
      }
    }
    // Reject symlinked targets (and ancestors of targets) of strictly sensitive `$HOME` directories.
    const homeBase = realHome();
    for (const sensitive of SENSITIVE_HOME_SUBDIRS_FOR_AUTOBIND) {
      try {
        const target = realpathSync(resolve(homeBase, sensitive));
        if (within(candidate, target) || within(target, candidate)) return true;
      } catch {
        // Non-existent sensitive dir; nothing to block.
      }
    }
    // Reject relocated GOODVIBES_HOME / GOODVIBES_DAEMON_HOME state roots and their ancestors/subdirectories.
    for (const stateRoot of goodVibesStateRoots(process.env, homeBase, { includeAbsent: true })) {
      const lexicalState = resolve(stateRoot);
      if (within(candidate, lexicalState) || within(lexicalState, candidate)) return true;
      try {
        const realState = realpathSync(lexicalState);
        if (realState !== lexicalState && (within(candidate, realState) || within(realState, candidate))) return true;
      } catch { /* absent root */ }
    }
    // Reject symlinked targets of personal user folders when outside the workspace.
    if (!inWorkspace) {
      for (const userFolder of ['Documents', 'Desktop', 'Downloads']) {
        try {
          const target = realpathSync(resolve(homeBase, userFolder));
          if (within(candidate, target) || within(target, candidate)) return true;
        } catch {
          // Non-existent user folder; nothing to block.
        }
      }
    }
    return false;
  };
  const normalizeSafeCandidate = (rawPath: string): string | null => {
    const lexical = resolve(rawPath);
    if (isBlockedCandidate(lexical)) return null;
    let canonical: string;
    try {
      canonical = realpathSync(lexical);
    } catch {
      return null;
    }
    if (isBlockedCandidate(canonical)) return null;
    if (
      SYSTEM_ROOTS.some((root) => within(canonical, root))
      || within(canonical, resolvedWorkspaceLexical)
      || within(canonical, realWorkspace())
    ) {
      return null;
    }
    return canonical;
  };
  const add = (rawPath: string): void => {
    const canonical = normalizeSafeCandidate(rawPath);
    if (!canonical) return;
    // Never auto-bind a directory containing Unix sockets, FIFOs, or device nodes (fail closed on limit).
    if (scanDirectorySpecialNodes(canonical) !== 'clean') return;
    paths.add(canonical);
  };
  const addInstallRoot = (rawRoot: string, execDir: string): void => {
    const canonical = normalizeSafeCandidate(rawRoot);
    if (!canonical) return;
    const scan = scanDirectorySpecialNodes(canonical);
    if (scan === 'clean') {
      paths.add(canonical);
      return;
    }
    if (scan === 'found') return;
    // Large toolchain prefix (e.g. /opt/homebrew): reject if executable dir or runtime subdirs hold sockets,
    // otherwise bind only clean standard toolchain subdirectories rather than the whole prefix.
    const canonicalExecDir = normalizeSafeCandidate(execDir);
    if (canonicalExecDir && scanDirectorySpecialNodes(canonicalExecDir, 1) === 'found') return;
    for (const rtSub of INSTALL_ROOT_RUNTIME_SUBDIRS) {
      const candidateSub = resolve(canonical, rtSub);
      if (existsSync(candidateSub) && scanDirectorySpecialNodes(candidateSub, 2) === 'found') return;
    }
    let addedAny = false;
    if (basename(execDir) === 'bin' && canonical !== canonicalExecDir) {
      const isTrustedSystemPrefix = TRUSTED_SYSTEM_TOOLCHAIN_PREFIXES.some((prefix) => within(canonical, prefix));
      for (const safeSub of INSTALL_ROOT_SAFE_TOOLCHAIN_SUBDIRS) {
        const candidateSub = resolve(canonical, safeSub);
        if (!existsSync(candidateSub)) continue;
        const safeCanonical = normalizeSafeCandidate(candidateSub);
        if (!safeCanonical) continue;
        const subScan = scanDirectorySpecialNodes(safeCanonical, 2);
        const allowed = (INSTALL_ROOT_STRICT_SUBDIRS.has(safeSub) || !isTrustedSystemPrefix)
          ? subScan === 'clean'
          : subScan !== 'found';
        if (allowed) {
          paths.add(safeCanonical);
          addedAny = true;
        }
      }
    }
    // Fail closed on non-toolchain directories when the scan hits its depth/entry limit.
    if (!addedAny && canonicalExecDir && scanDirectorySpecialNodes(canonicalExecDir, 1) === 'clean') {
      paths.add(canonicalExecDir);
    }
  };
  const executable = isAbsolute(command) ? command : Bun.which(command);
  if (executable) {
    addInstallRoot(installRoot(executable, resolvedHomeLexical), dirname(executable));
    try {
      const realExec = realpathSync(executable);
      addInstallRoot(installRoot(realExec, realHome()), dirname(realExec));
    } catch { /* a dangling link starts nothing; the spawn reports it */ }
  }
  for (const arg of args) {
    if (!isAbsolute(arg)) continue;
    const lexicalArg = resolve(arg);
    if (within(lexicalArg, resolvedHomeLexical) || !existsSync(lexicalArg)) continue;
    try {
      // A link outside home that leads into it would bind its target.
      const target = realpathSync(lexicalArg);
      if ((within(target, resolvedHomeLexical) || within(target, realHome()))
        && !within(target, resolvedWorkspaceLexical) && !within(target, realWorkspace())) {
        continue;
      }
      const st = statSync(target);
      // Never auto-bind Unix sockets, FIFOs, or device nodes.
      if (!st.isDirectory() && !st.isFile()) continue;
      const bindDir = st.isDirectory() ? target : dirname(target);
      if (!isAllowedArgAutoBindDir(bindDir)) continue;
      add(bindDir);
    } catch { /* unreadable: the program reports it */ }
  }
  return [...paths];
}

export interface SandboxWrapperOverrides {
  readonly extraWritable?: readonly string[] | undefined;
  readonly extraReadOnly?: readonly string[] | undefined;
  readonly network?: 'enabled' | 'disabled' | undefined;
  readonly privateTmpDir?: string | undefined;
}

/**
 * The argv to start `command` through so it runs inside the plan's boundary,
 * or an empty list for a host plan. `cwd` is resolved against the workspace.
 */
export function sandboxCommandWrapper(
  plan: SandboxLaunchPlan,
  command: string,
  args: readonly string[],
  cwd?: string | undefined,
  overrides?: SandboxWrapperOverrides | undefined,
): readonly string[] {
  const home = homedir();
  const networkEnabled = (overrides?.network ?? plan.network) === 'enabled';
  const writableExtras = [
    ...plan.writableExtras,
    ...(overrides?.extraWritable ?? []).filter((p) => isAbsolute(p)).map((p) => resolve(p)),
  ];
  const extraReadOnly = [
    ...(overrides?.extraReadOnly ?? []).filter((p) => isAbsolute(p)).map((p) => resolve(p)),
    ...programReadOnlyPaths(command, args, plan.workspaceRoot, home),
  ];
  if (plan.backend === 'seatbelt' && plan.seatbeltPath) {
    return buildSeatbeltArgv({
      seatbeltPath: plan.seatbeltPath,
      workspaceDir: plan.workspaceRoot,
      writableExtras,
      ...(extraReadOnly.length > 0 ? { readOnlyExtras: extraReadOnly } : {}),
      ...(overrides?.privateTmpDir ? { privateTmpDir: overrides.privateTmpDir } : {}),
      networkEnabled,
      maskHomeDir: home,
    });
  }
  if (plan.backend !== 'bubblewrap' || !plan.bwrapPath) return [];
  const resolverConfigPath = networkEnabled ? runResolverConfigPath() : undefined;
  return buildBwrapArgv({
    bwrapPath: plan.bwrapPath,
    workspaceDir: plan.workspaceRoot,
    cwd: cwd ? resolve(plan.workspaceRoot, cwd) : plan.workspaceRoot,
    writableExtras,
    networkEnabled,
    maskHomeDir: home,
    readOnlyExtras: extraReadOnly,
    ...(resolverConfigPath ? { resolverConfigPath } : {}),
  });
}

/** What a contained program is given: where it runs, what it may write and read, and whether it has a network. */
export interface ContainedArgvInput {
  readonly backend?: 'bubblewrap' | 'seatbelt' | undefined;
  readonly bwrapPath?: string | undefined;
  readonly seatbeltPath?: string | undefined;
  readonly command: string;
  readonly args: readonly string[];
  /** Trusted workspace root (defaults to `cwd`); kept separate from an untrusted read-only `cwd` so state-root covers never carve out `cwd`. */
  readonly workspaceDir?: string | undefined;
  /** Absolute working directory; bound read-write only when it is in `writable`. */
  readonly cwd: string;
  /** Optional per-invocation private temp dir for macOS Seatbelt so host `/tmp` is not writable. */
  readonly privateTmpDir?: string | undefined;
  readonly writable: readonly string[];
  readonly readOnly: readonly string[];
  readonly network: 'off' | 'on';
}

/**
 * The full argv that runs one program inside a Linux bubblewrap or macOS Seatbelt
 * boundary, with only the paths in `writable` writable. Shared by sessions and `runContained`.
 */
export function containedArgv(input: ContainedArgvInput): string[] {
  const home = homedir();
  const cwd = resolve(input.cwd);
  const workspaceDir = input.workspaceDir ? resolve(input.workspaceDir) : cwd;
  const writable = input.writable.filter((path) => isAbsolute(path)).map((path) => resolve(path));
  const readOnlyExtras = [
    ...input.readOnly.filter((path) => isAbsolute(path)).map((path) => resolve(path)),
    ...(cwd !== workspaceDir && !writable.includes(cwd) ? [cwd] : []),
    ...programReadOnlyPaths(input.command, input.args, workspaceDir, home),
  ];
  if (input.backend === 'seatbelt' && input.seatbeltPath) {
    return [
      ...buildSeatbeltArgv({
        seatbeltPath: input.seatbeltPath,
        workspaceDir,
        readOnlyWorkspace: !writable.includes(workspaceDir),
        writableExtras: writable.filter((path) => path !== workspaceDir),
        ...(readOnlyExtras.length > 0 ? { readOnlyExtras } : {}),
        ...(input.privateTmpDir ? { privateTmpDir: input.privateTmpDir } : {}),
        networkEnabled: input.network === 'on',
        maskHomeDir: home,
      }),
      input.command,
      ...input.args,
    ];
  }
  const resolverConfigPath = input.network === 'on' ? runResolverConfigPath() : undefined;
  return [
    ...buildBwrapArgv({
      bwrapPath: input.bwrapPath ?? 'bwrap',
      workspaceDir,
      readOnlyWorkspace: !writable.includes(workspaceDir),
      cwd,
      writableExtras: writable.filter((path) => path !== workspaceDir),
      networkEnabled: input.network === 'on',
      maskHomeDir: home,
      readOnlyExtras,
      ...(resolverConfigPath ? { resolverConfigPath } : {}),
    }),
    input.command,
    ...input.args,
  ];
}

export interface SandboxCommandResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export function executeSandboxCommand(
  launchPlan: SandboxLaunchPlan,
  command: string,
  args: readonly string[],
  options: {
    readonly cwd?: string | undefined;
    readonly env?: NodeJS.ProcessEnv | undefined;
    readonly inheritHostEnv?: boolean | undefined;
    readonly timeoutMs?: number | undefined;
    readonly input?: string | undefined;
  } = {},
): Promise<SandboxCommandResult> {
  const baseEnv = options.inheritHostEnv === false ? {} : inheritedEnvWithoutCredentials();
  const seatbeltTmpDir = launchPlan.backend === 'seatbelt' && launchPlan.seatbeltPath
    ? mkdtempSync(join(tmpdir(), 'goodvibes-sandbox-tmp-'))
    : undefined;
  let cleanedUp = false;
  const cleanupSeatbeltTmp = (): void => {
    if (cleanedUp || !seatbeltTmpDir) return;
    try {
      rmSync(seatbeltTmpDir, { recursive: true, force: true });
      cleanedUp = true;
    } catch { /* retry on post-exit close event */ }
  };
  let wrapper: readonly string[];
  try {
    wrapper = sandboxCommandWrapper(
      launchPlan,
      command,
      args,
      options.cwd,
      seatbeltTmpDir ? { privateTmpDir: seatbeltTmpDir } : undefined,
    );
  } catch (error) {
    cleanupSeatbeltTmp();
    throw error;
  }
  const [program, ...programArgs] = wrapper.length > 0 ? [...wrapper, command, ...args] : [command, ...args];
  const SANDBOX_EXEC_OUTPUT_CAP_CHARS = 4 * 1024 * 1024;
  // Asynchronous so a slow command does not freeze the caller's event loop (the terminal UI).
  return new Promise((resolveResult) => {
    let stdout = '';
    let stderr = '';
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (status: number | null): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      cleanupSeatbeltTmp();
      const finalStdout = stdoutTruncated
        ? `${stdout}\n[output truncated at ${SANDBOX_EXEC_OUTPUT_CAP_CHARS} characters]`
        : stdout;
      const finalStderr = stderrTruncated
        ? `${stderr}\n[output truncated at ${SANDBOX_EXEC_OUTPUT_CAP_CHARS} characters]`
        : stderr;
      resolveResult(Object.freeze({ status, stdout: finalStdout, stderr: finalStderr }));
    };
    const mergedEnv = {
      ...baseEnv,
      ...options.env,
      ...(seatbeltTmpDir ? { TMPDIR: seatbeltTmpDir, TEMP: seatbeltTmpDir, TMP: seatbeltTmpDir } : {}),
    };
    const useProcessGroup = process.platform !== 'win32';
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(program!, programArgs, {
        // Bubblewrap sets the working directory via --chdir; Seatbelt and host inherit spawn cwd.
        cwd: launchPlan.backend === 'bubblewrap' && wrapper.length > 0
          ? launchPlan.workspaceRoot
          : (options.cwd ? resolve(launchPlan.workspaceRoot, options.cwd) : launchPlan.workspaceRoot),
        env: wrapper.length > 0 ? stripDynamicLinkerEnv(mergedEnv) : mergedEnv,
        detached: useProcessGroup,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      stderr = error instanceof Error ? error.message : String(error);
      finish(null);
      return;
    }
    const killTree = (): void => {
      if (useProcessGroup && typeof child.pid === 'number' && child.pid > 0) {
        try {
          process.kill(-child.pid, 'SIGKILL');
          return;
        } catch { /* fall through to direct kill */ }
      }
      try { child.kill('SIGKILL'); } catch { /* already exited */ }
    };
    // A timed-out command is killed and reported with no exit status.
    timer = setTimeout(() => { killTree(); finish(null); }, options.timeoutMs ?? 5000);
    (timer as unknown as { unref?: () => void }).unref?.();
    child.stdout?.setEncoding('utf-8');
    child.stderr?.setEncoding('utf-8');
    child.stdout?.on('data', (chunk: string) => {
      if (stdoutTruncated) return;
      const room = SANDBOX_EXEC_OUTPUT_CAP_CHARS - stdout.length;
      if (room <= 0) { stdoutTruncated = true; return; }
      if (chunk.length <= room) { stdout += chunk; }
      else { stdout += chunk.slice(0, room); stdoutTruncated = true; }
    });
    child.stderr?.on('data', (chunk: string) => {
      if (stderrTruncated) return;
      const room = SANDBOX_EXEC_OUTPUT_CAP_CHARS - stderr.length;
      if (room <= 0) { stderrTruncated = true; return; }
      if (chunk.length <= room) { stderr += chunk; }
      else { stderr += chunk.slice(0, room); stderrTruncated = true; }
    });
    child.stdin?.on('error', () => { /* the command exited before reading its input */ });
    child.on('error', (error) => { stderr = stderr || error.message; cleanupSeatbeltTmp(); finish(null); });
    child.on('close', (code) => { cleanupSeatbeltTmp(); finish(code); });
    child.stdin?.end(options.input);
  });
}
