/**
 * Linux bubblewrap (`bwrap`) argument-vector construction and resolver
 * configuration path lookup for the per-command exec sandbox.
 */
import { realpathSync, statSync } from 'node:fs';
import { SANDBOX_EGRESS_MOUNT_DIR } from './egress-proxy.js';
import {
  goodVibesStateCoverArgs,
  homeSecretsUnderBindsCoverArgs,
  sandboxHomeBindArgs,
  sandboxHomeCoverArgs,
  sandboxHomeView,
} from './sandbox-home.js';

/** Pure inputs for {@link buildBwrapArgv}. */
export interface BwrapArgvInput {
  readonly bwrapPath: string;
  /** Absolute workspace path, bound read-write (read-only with `readOnlyWorkspace`). */
  readonly workspaceDir: string;
  /** Bind the workspace read-only: a contained program that may change nothing (runtime/sandbox/contained-spawn.ts). */
  readonly readOnlyWorkspace?: boolean | undefined;
  /** Absolute working directory for the child (chdir'd into the boundary). */
  readonly cwd: string;
  /** Extra absolute paths bound read-write. */
  readonly writableExtras: readonly string[];
  /** When true, the child keeps host network; when false, `--unshare-net`. */
  readonly networkEnabled: boolean;
  /** When set, the home directory is masked with a tmpfs (hidden, not just read-only). */
  readonly maskHomeDir?: string | undefined;
  /** Extra absolute paths bound read-only, after the home mask (a program installed under $HOME). */
  readonly readOnlyExtras?: readonly string[] | undefined;
  /**
   * The command writes nothing it can keep: the home's caches are shown read-only as well (with `readOnlyWorkspace` and
   * no writable extras: a turn on someone else's input, tools/exec/containment.ts). Only /tmp is its scratch.
   */
  readonly writesNothing?: boolean | undefined;
  /** Resolved regular DNS configuration file when /etc/resolv.conf points into /run. */
  readonly resolverConfigPath?: string | undefined;
  /** Host temp directory containing the per-command egress proxy Unix socket + bridge script (mounted read-only). */
  readonly egressSocketDir?: string | undefined;
}

/**
 * Construct the bwrap argument vector to PREPEND to `['/bin/sh','-c',cmd]`.
 * With `maskHomeDir` it reads which toolchain directories exist under home
 * (sandbox-home.ts); otherwise it is pure.
 *
 * System executables, libraries and configuration are bound read-only; host
 * runtime directories and service sockets are absent. The workspace and any
 * writable extras are bound read-write. Network is
 * unshared unless explicitly enabled. The env is NOT set here, the caller hands
 * bwrap the already-credential-scrubbed environment, which bwrap passes through.
 */
export function buildBwrapArgv(input: BwrapArgvInput): string[] {
  const argv: string[] = [input.bwrapPath];
  // A read-only root still exposes connectable Unix sockets. Start with bwrap's
  // empty root and admit the system files needed to execute commands instead.
  // Mount `/nix/store` (never `/nix` or `/nix/var`) so NixOS binaries/Python3 run
  // inside the sandbox without exposing the Nix daemon socket.
  for (const path of ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc', '/nix/store']) {
    argv.push('--ro-bind-try', path, path);
  }
  argv.push('--dev', '/dev');
  argv.push('--proc', '/proc');
  // … isolated /tmp …
  argv.push('--tmpfs', '/tmp');
  argv.push('--tmpfs', '/run', '--dir', '/var', '--symlink', '/run', '/var/run', '--tmpfs', '/var/tmp');
  if (input.resolverConfigPath) argv.push('--ro-bind', input.resolverConfigPath, input.resolverConfigPath);
  // … optionally mask $HOME so its contents are hidden, not merely read-only,
  // then show its toolchain installs read-only and its caches writable
  // (sandbox-home.ts, the one policy every boundary uses) …
  const homeView = input.maskHomeDir ? sandboxHomeView(input.maskHomeDir) : undefined;
  if (input.maskHomeDir && homeView) {
    argv.push('--tmpfs', input.maskHomeDir);
    argv.push(...(input.writesNothing === true
      ? sandboxHomeBindArgs({ ...homeView, binds: homeView.binds.map((bind) => ({ ...bind, access: 'read' as const })) })
      : sandboxHomeBindArgs(homeView)));
  }
  for (const extra of input.readOnlyExtras ?? []) {
    argv.push('--ro-bind-try', extra, extra);
  }
  // … then carve the writable workspace + extras back in (bound LAST so they win).
  argv.push(input.readOnlyWorkspace === true ? '--ro-bind' : '--bind', input.workspaceDir, input.workspaceDir);
  for (const extra of input.writableExtras) {
    argv.push('--bind', extra, extra);
  }
  // … and cover the secrets inside any shown home folder or bound workspace/extra again, last, so no bind above exposes them.
  const overlayPaths = [...(input.readOnlyExtras ?? []), input.workspaceDir, ...input.writableExtras];
  const maskedDirs: string[] = [];
  if (homeView) argv.push(...sandboxHomeCoverArgs(homeView, overlayPaths, maskedDirs));
  if (input.maskHomeDir) {
    argv.push(...homeSecretsUnderBindsCoverArgs(
      input.maskHomeDir,
      overlayPaths,
      process.env,
      maskedDirs,
    ));
  }
  // … and the GoodVibes state and the daemon's home wherever they are (outside $HOME, inside the workspace or a bound
  // folder), keeping only the workspace and writable extras (never untrusted `input.cwd`).
  argv.push(...goodVibesStateCoverArgs(
    [input.workspaceDir, ...input.writableExtras],
    process.env,
    input.maskHomeDir,
    input.readOnlyExtras ?? [],
    maskedDirs,
  ));
  if (!input.networkEnabled) {
    if (input.egressSocketDir) {
      argv.push('--ro-bind', input.egressSocketDir, SANDBOX_EGRESS_MOUNT_DIR);
    }
    argv.push('--unshare-net');
  }
  argv.push('--unshare-pid');
  argv.push('--unshare-uts');
  argv.push('--unshare-ipc');
  argv.push('--die-with-parent');
  argv.push('--new-session');
  argv.push('--chdir', input.cwd);
  argv.push('--');
  return argv;
}

/**
 * The DNS configuration file to bind into a boundary that keeps the network:
 * /etc/resolv.conf often points into /run, which a boundary replaces with an
 * empty tmpfs. Undefined when it does not.
 */
export function runResolverConfigPath(): string | undefined {
  try {
    const path = realpathSync('/etc/resolv.conf');
    if (path.startsWith('/run/') && statSync(path).isFile()) return path;
  } catch { /* Hosts without resolv.conf keep their existing resolver behavior. */ }
  return undefined;
}
