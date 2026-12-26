import { existsSync, readFileSync } from 'node:fs';
import { release } from 'node:os';
import { dlopen, FFIType } from 'bun:ffi';

export class ContainmentUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContainmentUnavailableError';
  }
}

export type SandboxBackend =
  | 'bwrap'
  | 'seatbelt'
  | 'landlock'
  | 'none';

export interface ContainmentResourceLimits {
  readonly maxMemoryBytes?: number | undefined;
  readonly maxCpuPercent?: number | undefined;
  readonly maxProcesses?: number | undefined;
  readonly requireResourceLimits?: boolean | undefined;
}

export interface LandlockBackendInfo {
  readonly launcherPath: string;
  readonly abiVersion: number;
}

export interface ContainmentCapabilities {
  readonly platform: NodeJS.Platform;
  readonly bubblewrapPath: string | null;
  readonly seatbeltPath: string | null;
  readonly landlockSupported: boolean;
  readonly available: boolean;
  readonly preferredBackend: SandboxBackend;
  /** Why there is no sandbox, or only the second best, and what helps. */
  readonly problem?: string | undefined;
}

interface ProbeOutput {
  readonly stdout: 'pipe' | 'ignore';
  readonly stderr: 'pipe' | 'ignore';
}

export type BackendSyncProbeRunner = (
  cmd: readonly string[],
  options: ProbeOutput,
) => { readonly exitCode: number; readonly stdout: Uint8Array; readonly stderr?: Uint8Array };

let syncProbeRunner: BackendSyncProbeRunner | undefined;

export function setBackendSyncProbeRunner(runner: BackendSyncProbeRunner): void {
  syncProbeRunner = runner;
}

export function runBackendSyncProbe(
  cmd: readonly string[],
  options: ProbeOutput,
): ReturnType<BackendSyncProbeRunner> {
  if (!syncProbeRunner) {
    throw new Error('Sandbox backend sync probe runner is not initialized; import via @goodvibes/sandbox');
  }
  return syncProbeRunner(cmd, options);
}

/** Starts a program that does something once GoodVibes has ended, however that happens: its input ends then. */
export type AfterEndStarter = (cmd: readonly string[]) => void;

let afterEndStarter: AfterEndStarter | undefined;

export function setAfterEndStarter(start: AfterEndStarter): void {
  afterEndStarter = start;
}

export function startForAfterEnd(cmd: readonly string[]): void {
  if (!afterEndStarter) throw new Error('Nothing can be started yet; import via @goodvibes/sandbox');
  afterEndStarter(cmd);
}

let cachedBwrapPath: string | null | undefined;
let cachedBwrapNetIsolated: boolean | undefined;
let cachedSeatbeltPath: string | null | undefined;
let cachedLandlockBackend: LandlockBackendInfo | null | undefined;

const LINUX_LIBC_CANDIDATES = [
  'libc.so.6',
  'libc.musl-x86_64.so.1',
  'libc.musl-aarch64.so.1',
  'libc.so',
] as const;

const SYS_LANDLOCK_CREATE_RULESET = 444n;
const LANDLOCK_CREATE_RULESET_VERSION = 1;

function probeLandlockAbiNative(): number | null {
  for (const libName of LINUX_LIBC_CANDIDATES) {
    try {
      const lib = dlopen(libName, {
        syscall: {
          args: [FFIType.i64, FFIType.ptr, FFIType.u64, FFIType.u32],
          returns: FFIType.i64,
        },
      });
      const abi = Number(
        lib.symbols.syscall(SYS_LANDLOCK_CREATE_RULESET, null, 0n, LANDLOCK_CREATE_RULESET_VERSION),
      );
      if (Number.isFinite(abi) && abi >= 1) {
        return abi;
      }
      return null;
    } catch {
      // Try next libc soname candidate
    }
  }
  return null;
}

function readTextFileSafe(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function parseLinuxKernelMinor(rel: string): { readonly major: number; readonly minor: number } | null {
  const m = /^(\d+)\.(\d+)/.exec(rel.trim());
  if (!m?.[1] || !m[2]) return null;
  const major = Number.parseInt(m[1], 10);
  const minor = Number.parseInt(m[2], 10);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return null;
  return { major, minor };
}

export function detectLandlockBackend(): LandlockBackendInfo | null {
  if (cachedLandlockBackend !== undefined) return cachedLandlockBackend;
  if (process.platform !== 'linux') {
    cachedLandlockBackend = null;
    return null;
  }
  const launcherPath = process.execPath;
  if (!launcherPath || !existsSync(launcherPath)) {
    cachedLandlockBackend = null;
    return null;
  }
  const lsmList = readTextFileSafe('/sys/kernel/security/lsm');
  const lsmHasLandlock = lsmList !== null
    ? lsmList.split(',').map((s) => s.trim().toLowerCase()).includes('landlock')
    : (() => {
        const ver = parseLinuxKernelMinor(release());
        return ver !== null && (ver.major > 5 || (ver.major === 5 && ver.minor >= 13));
      })();
  if (!lsmHasLandlock) {
    cachedLandlockBackend = null;
    return null;
  }
  const abi = probeLandlockAbiNative();
  if (abi !== null && abi >= 1) {
    cachedLandlockBackend = { launcherPath, abiVersion: abi };
    return cachedLandlockBackend;
  }
  cachedLandlockBackend = null;
  return null;
}

function tryBubblewrap(bwrap: string, more: readonly string[]): { readonly exitCode: number; readonly stderr: string } {
  const { exitCode, stderr } = runBackendSyncProbe(
    [bwrap, '--ro-bind', '/', '/', '--proc', '/proc', '--unshare-pid', '--unshare-ipc', '--unshare-uts', ...more, '--new-session', '--cap-drop', 'ALL', '--', 'true'],
    { stdout: 'ignore', stderr: 'pipe' },
  );
  return { exitCode, stderr: new TextDecoder().decode(stderr) };
}

export function detectBubblewrapPath(): string | null {
  if (cachedBwrapPath !== undefined) return cachedBwrapPath;
  if (process.platform !== 'linux') {
    cachedBwrapPath = null;
    cachedBwrapNetIsolated = false;
    return null;
  }
  const found = Bun.which('bwrap');
  if (!found || !existsSync(found)) {
    cachedBwrapPath = null;
    cachedBwrapNetIsolated = false;
    return null;
  }
  // Probe whether user namespaces AND --proc /proc + --unshare-pid/ipc/uts + --new-session + --cap-drop ALL are actually permitted on this Linux host
  try {
    if (tryBubblewrap(found, ['--unshare-net']).exitCode === 0) {
      cachedBwrapPath = found;
      cachedBwrapNetIsolated = true;
      return cachedBwrapPath;
    }
    cachedBwrapPath = tryBubblewrap(found, []).exitCode === 0 ? found : null;
    cachedBwrapNetIsolated = false;
  } catch {
    cachedBwrapPath = null;
    cachedBwrapNetIsolated = false;
  }
  return cachedBwrapPath;
}

export function detectBubblewrapNetworkIsolation(): boolean {
  detectBubblewrapPath();
  return cachedBwrapNetIsolated === true;
}

export function detectSeatbeltPath(): string | null {
  if (cachedSeatbeltPath !== undefined) return cachedSeatbeltPath;
  if (process.platform !== 'darwin') {
    cachedSeatbeltPath = null;
    return null;
  }
  const seatbelt = '/usr/bin/sandbox-exec';
  cachedSeatbeltPath = existsSync(seatbelt) ? seatbelt : null;
  return cachedSeatbeltPath;
}

/**
 * Settings of Linux that forbid user namespaces, without which bubblewrap can't do anything. Each has a file of its own,
 * so that allowing one doesn't take back another. For the last one, it is that of Ubuntu's release notes for 24.04.
 */
const FORBIDS_NAMESPACES: ReadonlyArray<readonly [name: string, forbids: string, allows: string, who: string, file: string]> = [
  ['kernel.unprivileged_userns_clone', '0', '1', 'this system', '60-user-namespaces.conf'],
  ['user.max_user_namespaces', '0', '15000', 'this system', '60-max-user-namespaces.conf'],
  ['kernel.apparmor_restrict_unprivileged_userns', '1', '0', 'AppArmor', '60-apparmor-namespace.conf'],
];

/** Why bubblewrap is not used on this Linux, and what helps when that is known. */
function explainNoBubblewrap(): readonly [why: string, help?: string] {
  const found = Bun.which('bwrap');
  if (!found) return ['Bubblewrap is not installed', 'Install the package "bubblewrap", then restart GoodVibes.'];
  for (const [name, forbids, allows, who, file] of FORBIDS_NAMESPACES) {
    if (readTextFileSafe(`/proc/sys/${name.replace('.', '/')}`)?.trim() !== forbids) continue;
    return [
      `Bubblewrap is installed, but ${who} forbids it user namespaces`,
      `To allow them, run this and restart GoodVibes: echo ${name}=${allows} | sudo tee /etc/sysctl.d/${file} && sudo sysctl -p /etc/sysctl.d/${file}`,
    ];
  }
  const said = tryBubblewrap(found, []).stderr.trim().split('\n').at(-1);
  return [`Bubblewrap is installed, but does not work here${said ? ` ("${said}")` : ''}`];
}

function explainNoSandbox(isLandlockThere: boolean): string {
  if (process.platform === 'darwin') return 'The program /usr/bin/sandbox-exec, which belongs to macOS, is missing.';
  if (process.platform !== 'linux') return `GoodVibes has a sandbox only for Linux, macOS and WSL2, not for ${process.platform}.`;
  const [why, help] = explainNoBubblewrap();
  return `${why}${isLandlockThere ? '' : ', and Landlock does not work here either'}.${help ? ` ${help}` : ''}`;
}

let cachedCapabilities: ContainmentCapabilities | undefined;

/** What programs are confined with on this computer: found out by trying, once, and the same that `wrapContainedCommand` uses. */
export function detectContainmentCapabilities(): ContainmentCapabilities {
  if (cachedCapabilities) return cachedCapabilities;
  const bubblewrapPath = detectBubblewrapPath();
  const seatbeltPath = detectSeatbeltPath();
  const landlockSupported = detectLandlockBackend() !== null;
  const preferredBackend = bubblewrapPath ? 'bwrap' : seatbeltPath ? 'seatbelt' : landlockSupported ? 'landlock' : 'none';
  cachedCapabilities = {
    platform: process.platform,
    bubblewrapPath,
    seatbeltPath,
    landlockSupported,
    available: preferredBackend !== 'none',
    preferredBackend,
    ...(bubblewrapPath || seatbeltPath ? {} : { problem: explainNoSandbox(landlockSupported) }),
  };
  return cachedCapabilities;
}

/**
 * Return true when an OS filesystem/sandbox containment backend (`bwrap`, macOS Seatbelt,
 * or Linux Landlock) is verified available on this host.
 */
export function hasOsContainmentBackend(): boolean {
  return Boolean(
    detectBubblewrapPath()
    || detectSeatbeltPath()
    || detectLandlockBackend(),
  );
}

/**
 * Return true when an OS containment backend capable of full network isolation
 * (`bwrap --unshare-net` or macOS Seatbelt `(deny network*)`) is available.
 *
 * CRITICAL SECURITY INVARIANT:
 * - Linux Landlock ABI v4 restricts TCP bind/connect only (leaving UDP/DNS/QUIC and
 *   abstract AF_UNIX sockets open) and therefore does NOT qualify.
 */
export function hasNetworkIsolationBackend(
  capabilities?: Pick<
    ContainmentCapabilities,
    'preferredBackend' | 'bubblewrapPath' | 'seatbeltPath'
  > & { readonly bwrapNetworkIsolated?: boolean | undefined },
): boolean {
  if (capabilities) {
    if (capabilities.preferredBackend === 'bwrap') {
      return capabilities.bwrapNetworkIsolated !== false && Boolean(capabilities.bubblewrapPath);
    }
    if (capabilities.preferredBackend === 'seatbelt') {
      return Boolean(capabilities.seatbeltPath);
    }
    return false;
  }
  return Boolean(
    detectBubblewrapNetworkIsolation()
    || detectSeatbeltPath() !== null,
  );
}
