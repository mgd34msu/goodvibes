import { existsSync, readFileSync } from 'node:fs';
import { release } from 'node:os';
import { detectLinuxCgroupStaticHint } from './linux-cgroup.ts';
import {
  detectWindowsAppContainerSupport,
  detectWindowsJobSupport,
  WINDOWS_APPCONTAINER_SPAWN_IMPLEMENTED,
} from './windows-sandbox.ts';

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
  | 'windows-appcontainer'
  | 'windows-job'
  | 'none';

export interface ContainmentResourceLimits {
  readonly maxMemoryBytes?: number | undefined;
  readonly maxCpuPercent?: number | undefined;
  readonly maxProcesses?: number | undefined;
  readonly requireResourceLimits?: boolean | undefined;
}

export interface LandlockBackendInfo {
  readonly python3Path: string;
  readonly abiVersion: number;
}

export interface ContainmentCapabilities {
  readonly platform: NodeJS.Platform;
  readonly bubblewrapPath: string | null;
  readonly seatbeltPath: string | null;
  readonly landlockSupported: boolean;
  readonly windowsAppContainerSupported: boolean;
  readonly windowsJobSupported: boolean;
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
  readonly windowsAppContainerProbe?: (() => boolean) | undefined;
  readonly windowsJobProbe?: (() => boolean) | undefined;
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

let cachedBwrapPath: string | null | undefined;
let cachedBwrapNetIsolated: boolean | undefined;
let cachedSeatbeltPath: string | null | undefined;
let cachedLandlockBackend: LandlockBackendInfo | null | undefined;

const LANDLOCK_ABI_PROBE_PY = [
  'import ctypes, sys',
  'libc = ctypes.CDLL(None, use_errno=True)',
  'libc.syscall.restype = ctypes.c_long',
  'ver = libc.syscall(ctypes.c_long(444), ctypes.c_void_p(0), ctypes.c_size_t(0), ctypes.c_uint32(1))',
  'if ver < 1: sys.exit(1)',
  'print(int(ver))',
].join('\n');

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
  const py = Bun.which('python3');
  if (!py || !existsSync(py)) {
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
  try {
    const probe = runBackendSyncProbe([py, '-I', '-c', LANDLOCK_ABI_PROBE_PY], {
      stdout: 'pipe',
      stderr: 'ignore',
    });
    if (probe.exitCode === 0) {
      const abi = Number.parseInt(new TextDecoder().decode(probe.stdout).trim(), 10);
      if (Number.isFinite(abi) && abi >= 1) {
        cachedLandlockBackend = { python3Path: py, abiVersion: abi };
        return cachedLandlockBackend;
      }
    }
  } catch {
    // Landlock probe failed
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
 * Windows AppContainer, Win32 Job Objects, Linux cgroup v2) safely without spawning any
 * child processes.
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
    || options?.windowsAppContainerProbe !== undefined
    || options?.windowsJobProbe !== undefined
    || options?.linuxCgroupProbe !== undefined,
  );
  const readFile = options?.readFile ?? readTextFileSafe;
  const fileExists = options?.fileExists ?? existsSync;
  const which = options?.which ?? ((bin: string) => Bun.which(bin));

  let bubblewrapPath: string | null = null;
  let seatbeltPath: string | null = null;
  let landlockSupported = false;
  let landlockLauncherAvailable = false;
  let windowsAppContainerSupported = false;
  let windowsJobSupported = false;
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
        const py3 = which('python3');
        landlockLauncherAvailable = Boolean(py3 && fileExists(py3));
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
  } else if (platform === 'win32') {
    if (WINDOWS_APPCONTAINER_SPAWN_IMPLEMENTED) {
      if (options?.windowsAppContainerProbe !== undefined) {
        windowsAppContainerSupported = Boolean(options.windowsAppContainerProbe());
      } else if (process.platform === 'win32' && !hasCustomProbes) {
        windowsAppContainerSupported = detectWindowsAppContainerSupport();
      } else if (options?.fileExists !== undefined) {
        windowsAppContainerSupported = fileExists('C:\\Windows\\System32\\userenv.dll');
      } else {
        windowsAppContainerSupported = true;
      }
    } else {
      windowsAppContainerSupported = false;
    }

    if (options?.windowsJobProbe !== undefined) {
      windowsJobSupported = Boolean(options.windowsJobProbe());
    } else if (process.platform === 'win32' && !hasCustomProbes) {
      windowsJobSupported = detectWindowsJobSupport();
    } else if (options?.fileExists !== undefined) {
      windowsJobSupported = fileExists('C:\\Windows\\System32\\kernel32.dll');
    } else {
      windowsJobSupported = true;
    }

    if (!windowsAppContainerSupported && !windowsJobSupported) {
      unavailableReason = 'neither Windows AppContainer nor Win32 Job Object containment is available on win32 host';
    } else if (!windowsAppContainerSupported) {
      unavailableReason =
        'Windows AppContainer process isolation is not yet active on win32; only Win32 Job Object process/resource limits are available';
    }
  } else {
    unavailableReason = `no OS containment backend (bwrap/seatbelt/landlock/windows-appcontainer/windows-job) is available on platform "${platform}"`;
  }

  const preferredBackend: SandboxBackend = bubblewrapPath
    ? 'bwrap'
    : seatbeltPath
      ? 'seatbelt'
      : landlockLauncherAvailable
        ? 'landlock'
        : windowsAppContainerSupported
          ? 'windows-appcontainer'
          : windowsJobSupported
            ? 'windows-job'
            : 'none';
  const available = preferredBackend !== 'none' && preferredBackend !== 'windows-job';

  return {
    platform,
    bubblewrapPath,
    seatbeltPath,
    landlockSupported,
    windowsAppContainerSupported,
    windowsJobSupported,
    linuxCgroupSupported,
    available,
    preferredBackend,
    ...(!available && unavailableReason !== undefined ? { unavailableReason } : {}),
  };
}

/**
 * Return true when an OS filesystem/sandbox containment backend (`bwrap`, macOS Seatbelt,
 * Linux Landlock, or an active Windows AppContainer spawner) is verified available on this host.
 * Win32 Job Objects alone enforce process/resource limits only and do NOT count as OS containment.
 */
export function hasOsContainmentBackend(): boolean {
  return Boolean(
    detectBubblewrapPath()
    || detectSeatbeltPath()
    || detectLandlockBackend()
    || detectWindowsAppContainerSupport(),
  );
}

/**
 * Return true when an OS containment backend capable of full network isolation
 * (`bwrap --unshare-net`, macOS Seatbelt `(deny network*)`, or an active Windows AppContainer
 * spawner with zero `internetClient` capability) is available.
 *
 * CRITICAL SECURITY INVARIANT:
 * - Linux Landlock ABI v4 restricts TCP bind/connect only (leaving UDP/DNS/QUIC and
 *   abstract AF_UNIX sockets open) and therefore does NOT qualify.
 * - Win32 Job Objects (`'windows-job'`) enforce process/memory/CPU limits only and
 *   NEVER isolate network traffic, so `'windows-job'` alone MUST NEVER return `true`.
 * - Windows AppContainer returns `false` until real `CreateProcessW(EXTENDED_STARTUPINFO_PRESENT)`
 *   process creation is wired into the spawn pipeline.
 */
export function hasNetworkIsolationBackend(
  capabilities?: Pick<
    ContainmentCapabilities,
    'preferredBackend' | 'bubblewrapPath' | 'seatbeltPath' | 'windowsAppContainerSupported'
  > & { readonly bwrapNetworkIsolated?: boolean | undefined },
): boolean {
  if (capabilities) {
    if (capabilities.preferredBackend === 'bwrap') {
      return capabilities.bwrapNetworkIsolated !== false && Boolean(capabilities.bubblewrapPath);
    }
    if (capabilities.preferredBackend === 'seatbelt') {
      return Boolean(capabilities.seatbeltPath);
    }
    if (capabilities.preferredBackend === 'windows-appcontainer') {
      return WINDOWS_APPCONTAINER_SPAWN_IMPLEMENTED && capabilities.windowsAppContainerSupported;
    }
    return false;
  }
  return Boolean(
    detectBubblewrapNetworkIsolation()
    || detectSeatbeltPath() !== null
    || (WINDOWS_APPCONTAINER_SPAWN_IMPLEMENTED && detectWindowsAppContainerSupport()),
  );
}
