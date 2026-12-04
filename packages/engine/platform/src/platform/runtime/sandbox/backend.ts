import { spawn } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, resolve, sep } from 'node:path';
import { buildBwrapArgv, buildSeatbeltArgv, hostSandboxAvailability, runResolverConfigPath } from '../../tools/exec/sandbox.js';
import { ContainmentUnavailableError } from './contained-spawn.js';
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
 * of its link target), and every absolute path argument (a script or a data
 * directory). Bound read-only. A program on the system paths needs none.
 *
 * A path argument inside the home directory the boundary hides is never bound:
 * an argument such as ~/.ssh/id_rsa would otherwise expose its directory to a
 * boundary that promises $HOME private. Such a path is seen only when it lies
 * in the workspace or in sandbox.workspaceWritable, which the boundary binds
 * itself.
 */
export function programReadOnlyPaths(command: string, args: readonly string[], workspaceRoot: string, home: string = homedir()): string[] {
  const paths = new Set<string>();
  const add = (path: string): void => {
    if (path === '/' || within(home, path)) return;
    if (SYSTEM_ROOTS.some((root) => within(path, root)) || within(path, workspaceRoot)) return;
    paths.add(path);
  };
  let resolvedHome: string | undefined;
  const realHome = (): string => {
    if (resolvedHome === undefined) {
      try { resolvedHome = realpathSync(home); } catch { resolvedHome = home; }
    }
    return resolvedHome;
  };
  const executable = isAbsolute(command) ? command : Bun.which(command);
  if (executable) {
    add(installRoot(executable, home));
    try { add(installRoot(realpathSync(executable), home)); } catch { /* a dangling link starts nothing; the spawn reports it */ }
  }
  for (const arg of args) {
    if (!isAbsolute(arg) || within(resolve(arg), home) || !existsSync(arg)) continue;
    try {
      // A link outside home that leads into it would bind its target.
      const target = realpathSync(arg);
      if ((within(target, home) || within(target, realHome())) && !within(target, workspaceRoot)) continue;
      add(statSync(arg).isDirectory() ? arg : dirname(arg));
    } catch { /* unreadable: the program reports it */ }
  }
  return [...paths];
}

export interface SandboxWrapperOverrides {
  readonly extraWritable?: readonly string[] | undefined;
  readonly extraReadOnly?: readonly string[] | undefined;
  readonly network?: 'enabled' | 'disabled' | undefined;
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
  /** Absolute working directory; bound read-write only when it is in `writable`. */
  readonly cwd: string;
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
  const writable = input.writable.filter((path) => isAbsolute(path)).map((path) => resolve(path));
  const readOnlyExtras = [
    ...input.readOnly.filter((path) => isAbsolute(path)).map((path) => resolve(path)),
    ...programReadOnlyPaths(input.command, input.args, cwd, home),
  ];
  if (input.backend === 'seatbelt' && input.seatbeltPath) {
    return [
      ...buildSeatbeltArgv({
        seatbeltPath: input.seatbeltPath,
        workspaceDir: cwd,
        readOnlyWorkspace: !writable.includes(cwd),
        writableExtras: writable.filter((path) => path !== cwd),
        ...(readOnlyExtras.length > 0 ? { readOnlyExtras } : {}),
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
      workspaceDir: cwd,
      readOnlyWorkspace: !writable.includes(cwd),
      cwd,
      writableExtras: writable.filter((path) => path !== cwd),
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
  const baseEnv = options.inheritHostEnv === false ? {} : process.env;
  const wrapper = sandboxCommandWrapper(launchPlan, command, args, options.cwd);
  const [program, ...programArgs] = wrapper.length > 0 ? [...wrapper, command, ...args] : [command, ...args];
  // Asynchronous so a slow command does not freeze the caller's event loop (the terminal UI).
  return new Promise((resolveResult) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (status: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveResult(Object.freeze({ status, stdout, stderr }));
    };
    const child = spawn(program!, programArgs, {
      // Inside a boundary the working directory is set by the wrapper (--chdir).
      cwd: wrapper.length > 0 ? launchPlan.workspaceRoot : options.cwd ?? launchPlan.workspaceRoot,
      env: { ...baseEnv, ...options.env },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    // A timed-out command is killed and reported with no exit status.
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish(null); }, options.timeoutMs ?? 5000);
    child.stdout.setEncoding('utf-8');
    child.stderr.setEncoding('utf-8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.stdin.on('error', () => { /* the command exited before reading its input */ });
    child.on('error', (error) => { stderr = stderr || error.message; finish(null); });
    child.on('close', (code) => finish(code));
    child.stdin.end(options.input);
  });
}
