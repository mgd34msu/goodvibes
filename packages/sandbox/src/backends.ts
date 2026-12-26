import { existsSync, readFileSync } from 'node:fs';
import { release } from 'node:os';
import { dlopen, FFIType } from 'bun:ffi';
import { detectLinuxCgroupStaticHint } from './linux-cgroup.ts';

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
  readonly linuxCgroupSupported: boolean;
  readonly available: boolean;
  readonly preferredBackend: SandboxBackend;
  readonly unavailableReason?: string | undefined;
}

export interface DetectContainmentCapabilitiesOptions {
  readonly platform?: NodeJS.Platform | undefined;
  readonly readFile?: ((path: string) => string | null) | undefined;
  readonly fileExists?: ((path: string) => boolean) | undefined;
  readonly which?: ((bin: string) => string | null) | undefined;
  readonly kernelRelease?: string | undefined;
  readonly linuxCgroupProbe?: (() => boolean) | undefined;
}

export type BackendSyncProbeRunner = (
  cmd: readonly string[],
  options: { readonly stdout: 'pipe' | 'ignore'; readonly stderr: 'ignore' },
) => { readonly exitCode: number; readonly stdout: Uint8Array };

let syncProbeRunner: BackendSyncProbeRunner | undefined;

export function setBackendSyncProbeRunner(runner: BackendSyncProbeRunner): void {
  syncProbeRunner = runner;
}

export function runBackendSyncProbe(
  cmd: readonly string[],
  options: { readonly stdout: 'pipe' | 'ignore'; readonly stderr: 'ignore' },
): { readonly exitCode: number; readonly stdout: Uint8Array } {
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
    const probeNet = runBackendSyncProbe(
      [found, '--ro-bind', '/', '/', '--proc', '/proc', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-net', '--new-session', '--cap-drop', 'ALL', '--', 'true'],
      { stdout: 'ignore', stderr: 'ignore' },
    );
    if (probeNet.exitCode === 0) {
      cachedBwrapPath = found;
      cachedBwrapNetIsolated = true;
      return cachedBwrapPath;
    }
    const probe = runBackendSyncProbe(
      [found, '--ro-bind', '/', '/', '--proc', '/proc', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--new-session', '--cap-drop', 'ALL', '--', 'true'],
      { stdout: 'ignore', stderr: 'ignore' },
    );
    cachedBwrapPath = probe.exitCode === 0 ? found : null;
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
 * Inspect host OS containment capabilities (`bwrap`, macOS Seatbelt, Linux Landlock ABI,
 * Linux cgroup v2) safely without spawning any child processes.
 */
export function detectContainmentCapabilities(
  options?: DetectContainmentCapabilitiesOptions,
): ContainmentCapabilities {
  const platform = options?.platform ?? process.platform;
  const hasCustomProbes = Boolean(
    options?.platform !== undefined
    || options?.readFile !== undefined
    || options?.fileExists !== undefined
    || options?.which !== undefined
    || options?.kernelRelease !== undefined
    || options?.linuxCgroupProbe !== undefined,
  );
  const readFile = options?.readFile ?? readTextFileSafe;
  const fileExists = options?.fileExists ?? existsSync;
  const which = options?.which ?? ((bin: string) => Bun.which(bin));

  let bubblewrapPath: string | null = null;
  let seatbeltPath: string | null = null;
  let landlockSupported = false;
  let landlockLauncherAvailable = false;
  let linuxCgroupSupported = false;
  let unavailableReason: string | undefined;

  if (platform === 'linux') {
    // Check Landlock via kernel LSM list first; fall back to /proc/self/status + kernel ABI >= 5.13
    const lsmList = readFile('/sys/kernel/security/lsm');
    if (lsmList !== null) {
      landlockSupported = lsmList
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .includes('landlock');
    } else {
      const procStatus = readFile('/proc/self/status');
      const ver = parseLinuxKernelMinor(options?.kernelRelease ?? release());
      landlockSupported =
        procStatus !== null
        && ver !== null
        && (ver.major > 5 || (ver.major === 5 && ver.minor >= 13));
    }

    if (!hasCustomProbes && cachedBwrapPath !== undefined) {
      bubblewrapPath = cachedBwrapPath;
      if (!bubblewrapPath) {
        unavailableReason = 'bwrap is missing or unprivileged user namespaces are unavailable on this Linux host';
      }
    } else {
      const found = which('bwrap');
      const usernsClone = readFile('/proc/sys/kernel/unprivileged_userns_clone')?.trim();
      const usernsDisabled = usernsClone === '0';
      if (usernsDisabled) {
        bubblewrapPath = null;
        unavailableReason = 'unprivileged user namespaces are disabled (/proc/sys/kernel/unprivileged_userns_clone=0)';
      } else if (found && fileExists(found)) {
        bubblewrapPath = found;
      } else {
        bubblewrapPath = null;
        unavailableReason = 'bwrap executable not found in PATH';
      }
    }

    if (!bubblewrapPath && landlockSupported) {
      if (!hasCustomProbes && cachedLandlockBackend !== undefined) {
        landlockLauncherAvailable = cachedLandlockBackend !== null;
      } else {
        landlockLauncherAvailable = Boolean(process.execPath && fileExists(process.execPath));
      }
    }

    linuxCgroupSupported = options?.linuxCgroupProbe !== undefined
      ? Boolean(options.linuxCgroupProbe())
      : detectLinuxCgroupStaticHint({
          platform: 'linux',
          which,
          fileExists,
          readFile,
          hasCustomProbes,
        });
  } else if (platform === 'darwin') {
    const sb = '/usr/bin/sandbox-exec';
    if (fileExists(sb)) {
      seatbeltPath = sb;
    } else {
      unavailableReason = '/usr/bin/sandbox-exec not found on macOS host';
    }
  } else {
    unavailableReason = `no OS containment backend (bwrap/seatbelt/landlock) is available on platform "${platform}" (Linux, macOS, and Windows via WSL2 are supported)`;
  }

  const preferredBackend: SandboxBackend = bubblewrapPath
    ? 'bwrap'
    : seatbeltPath
      ? 'seatbelt'
      : landlockLauncherAvailable
        ? 'landlock'
        : 'none';
  const available = preferredBackend !== 'none';

  return {
    platform,
    bubblewrapPath,
    seatbeltPath,
    landlockSupported,
    linuxCgroupSupported,
    available,
    preferredBackend,
    ...(!available && unavailableReason !== undefined ? { unavailableReason } : {}),
  };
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
