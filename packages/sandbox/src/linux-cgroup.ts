import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type BackendSyncProbeRunner,
  ContainmentUnavailableError,
  type ContainmentResourceLimits,
  runBackendSyncProbe,
} from './backends.ts';
import {
  hasActiveResourceLimits,
  normalizeContainmentResourceLimits,
} from './windows-sandbox.ts';

export interface LinuxCgroupCapability {
  readonly available: boolean;
  readonly systemdRunPath: string | null;
  readonly cgroupV2Mounted: boolean;
  readonly userScopeDelegated: boolean;
  readonly unavailableReason?: string | undefined;
}

export interface DetectLinuxCgroupOptions {
  readonly platform?: NodeJS.Platform | undefined;
  readonly which?: ((bin: string) => string | null) | undefined;
  readonly fileExists?: ((path: string) => boolean) | undefined;
  readonly readFile?: ((path: string) => string | null) | undefined;
  readonly runProbe?: BackendSyncProbeRunner | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

export interface WrapWithLinuxCgroupOptions extends DetectLinuxCgroupOptions {}

export interface LinuxCgroupWrapResult {
  readonly cmd: string[];
  readonly applied: boolean;
  readonly reason?: string | undefined;
}

let cachedLinuxCgroupCapability: LinuxCgroupCapability | undefined;

function readTextFileSafe(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Check whether the host has a unified cgroup v2 hierarchy (`/sys/fs/cgroup/cgroup.controllers`)
 * and user systemd bus/delegation hints WITHOUT spawning any child process.
 */
export function detectLinuxCgroupStaticHint(options?: {
  readonly platform?: NodeJS.Platform | undefined;
  readonly which?: ((bin: string) => string | null) | undefined;
  readonly fileExists?: ((path: string) => boolean) | undefined;
  readonly readFile?: ((path: string) => string | null) | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly hasCustomProbes?: boolean | undefined;
}): boolean {
  const platform = options?.platform ?? process.platform;
  if (platform !== 'linux') return false;

  if (!options?.hasCustomProbes && cachedLinuxCgroupCapability !== undefined) {
    return cachedLinuxCgroupCapability.available;
  }

  const which = options?.which ?? ((bin: string) => Bun.which(bin));
  const fileExists = options?.fileExists ?? existsSync;
  const readFile = options?.readFile ?? readTextFileSafe;
  const env = options?.env ?? process.env;

  const systemdRunPath = which('systemd-run');
  if (!systemdRunPath || !fileExists(systemdRunPath)) return false;

  const controllers = readFile('/sys/fs/cgroup/cgroup.controllers');
  if (controllers === null || controllers.trim().length === 0) return false;

  if (options?.hasCustomProbes) {
    return true;
  }

  const dbusAddr = env['DBUS_SESSION_BUS_ADDRESS']?.trim();
  if (dbusAddr) return true;
  const xdgRuntime = env['XDG_RUNTIME_DIR']?.trim();
  if (xdgRuntime && fileExists(join(xdgRuntime, 'bus'))) return true;
  return false;
}

/**
 * Probe Linux cgroup v2 + `systemd-run --user --scope` availability using the sandbox's
 * injected sync probe runner (or a custom test probe). Result is cached for live host calls.
 */
export function detectLinuxCgroupAvailability(
  options?: DetectLinuxCgroupOptions,
): LinuxCgroupCapability {
  const hasCustomProbes = Boolean(
    options?.platform !== undefined
    || options?.which !== undefined
    || options?.fileExists !== undefined
    || options?.readFile !== undefined
    || options?.runProbe !== undefined
    || options?.env !== undefined,
  );
  if (!hasCustomProbes && cachedLinuxCgroupCapability !== undefined) {
    return cachedLinuxCgroupCapability;
  }

  const platform = options?.platform ?? process.platform;
  if (platform !== 'linux') {
    const cap: LinuxCgroupCapability = {
      available: false,
      systemdRunPath: null,
      cgroupV2Mounted: false,
      userScopeDelegated: false,
      unavailableReason: `Linux cgroup v2 resource limits are not available on platform "${platform}"`,
    };
    if (!hasCustomProbes) cachedLinuxCgroupCapability = cap;
    return cap;
  }

  const which = options?.which ?? ((bin: string) => Bun.which(bin));
  const fileExists = options?.fileExists ?? existsSync;
  const readFile = options?.readFile ?? readTextFileSafe;
  const probeRunner = options?.runProbe ?? runBackendSyncProbe;

  const controllers = readFile('/sys/fs/cgroup/cgroup.controllers');
  const cgroupV2Mounted = controllers !== null && controllers.trim().length > 0;

  const systemdRunPath = which('systemd-run');
  if (!systemdRunPath || !fileExists(systemdRunPath)) {
    const cap: LinuxCgroupCapability = {
      available: false,
      systemdRunPath: null,
      cgroupV2Mounted,
      userScopeDelegated: false,
      unavailableReason: 'systemd-run executable not found in PATH',
    };
    if (!hasCustomProbes) cachedLinuxCgroupCapability = cap;
    return cap;
  }

  if (!cgroupV2Mounted) {
    const cap: LinuxCgroupCapability = {
      available: false,
      systemdRunPath,
      cgroupV2Mounted: false,
      userScopeDelegated: false,
      unavailableReason: 'cgroup v2 unified hierarchy (/sys/fs/cgroup/cgroup.controllers) is not mounted',
    };
    if (!hasCustomProbes) cachedLinuxCgroupCapability = cap;
    return cap;
  }

  try {
    const probe = probeRunner(
      [systemdRunPath, '--user', '--scope', '--quiet', '--', 'true'],
      { stdout: 'ignore', stderr: 'ignore' },
    );
    if (probe.exitCode === 0) {
      const cap: LinuxCgroupCapability = {
        available: true,
        systemdRunPath,
        cgroupV2Mounted: true,
        userScopeDelegated: true,
      };
      if (!hasCustomProbes) cachedLinuxCgroupCapability = cap;
      return cap;
    }
    const cap: LinuxCgroupCapability = {
      available: false,
      systemdRunPath,
      cgroupV2Mounted: true,
      userScopeDelegated: false,
      unavailableReason: `systemd-run --user --scope probe exited with code ${probe.exitCode} (systemd user bus or cgroup delegation unavailable)`,
    };
    if (!hasCustomProbes) cachedLinuxCgroupCapability = cap;
    return cap;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const cap: LinuxCgroupCapability = {
      available: false,
      systemdRunPath,
      cgroupV2Mounted: true,
      userScopeDelegated: false,
      unavailableReason: `systemd-run --user --scope probe failed: ${msg}`,
    };
    if (!hasCustomProbes) cachedLinuxCgroupCapability = cap;
    return cap;
  }
}

export function formatSystemdCpuQuota(maxCpuPercent: number): string {
  if (!Number.isFinite(maxCpuPercent) || maxCpuPercent <= 0) {
    throw new RangeError(`maxCpuPercent must be a positive finite number (got ${maxCpuPercent})`);
  }
  const rounded = Math.round(maxCpuPercent * 100) / 100;
  return `${rounded}%`;
}

/**
 * Construct a `systemd-run --user --scope --quiet -p ... -- <argv...>` command vector
 * enforcing cgroup v2 `MemoryMax`, `CPUQuota`, and `TasksMax` limits.
 */
export function buildSystemdRunScopeArgv(
  argv: readonly string[],
  limits: ContainmentResourceLimits,
  systemdRunPath = 'systemd-run',
): string[] {
  if (argv.length === 0) {
    throw new Error('buildSystemdRunScopeArgv requires a non-empty argv');
  }
  const normalized = normalizeContainmentResourceLimits(limits);
  const props: string[] = [];
  if (normalized.maxMemoryBytes !== undefined) {
    props.push('-p', `MemoryMax=${normalized.maxMemoryBytes}`);
  }
  if (normalized.maxCpuPercent !== undefined) {
    props.push('-p', `CPUQuota=${formatSystemdCpuQuota(normalized.maxCpuPercent)}`);
  }
  if (normalized.maxProcesses !== undefined) {
    props.push('-p', `TasksMax=${normalized.maxProcesses}`);
  }
  if (props.length === 0) {
    return [...argv];
  }
  return [systemdRunPath, '--user', '--scope', '--quiet', ...props, '--', ...argv];
}

/**
 * Wrap `argv` in a Linux `systemd-run --user --scope` cgroup v2 scope when resource limits
 * are requested and available. Gracefully degrades in containers/CI without a systemd user
 * bus unless `limits.requireResourceLimits === true`, in which case `ContainmentUnavailableError`
 * is thrown.
 */
export function wrapWithLinuxCgroup(
  argv: readonly string[],
  limits?: ContainmentResourceLimits,
  options?: WrapWithLinuxCgroupOptions,
): LinuxCgroupWrapResult {
  if (!limits || !hasActiveResourceLimits(limits)) {
    return { cmd: [...argv], applied: false };
  }
  const normalized = normalizeContainmentResourceLimits(limits);
  const cap = detectLinuxCgroupAvailability(options);
  if (cap.available && cap.systemdRunPath) {
    return {
      cmd: buildSystemdRunScopeArgv(argv, normalized, cap.systemdRunPath),
      applied: true,
    };
  }
  const reason = cap.unavailableReason ?? 'systemd-run --user --scope is unavailable on this host';
  if (normalized.requireResourceLimits) {
    throw new ContainmentUnavailableError(
      `Refused to run with requireResourceLimits=true because Linux cgroup v2 resource limits are unavailable (${reason}).`,
    );
  }
  return {
    cmd: [...argv],
    applied: false,
    reason,
  };
}
