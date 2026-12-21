import { createHash } from 'node:crypto';
import { win32 } from 'node:path';
import { dlopen, FFIType, ptr } from 'bun:ffi';
import type { ContainmentResourceLimits } from './backends.ts';
import { isDisallowedWindowsUncHostOrShare, matchesForbiddenSystemPath } from './paths.ts';

// ---------------------------------------------------------------------------
// Win32 Job Object Constants & Struct Layouts (64-bit Windows ABI)
// ---------------------------------------------------------------------------

/** `JOBOBJECTINFOCLASS::JobObjectExtendedLimitInformation` (9). */
export const JOB_OBJECT_INFO_CLASS_EXTENDED_LIMIT = 9;
/** `JOBOBJECTINFOCLASS::JobObjectCpuRateControlInformation` (15). */
export const JOB_OBJECT_INFO_CLASS_CPU_RATE_CONTROL = 15;

export const JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x0000_0008;
export const JOB_OBJECT_LIMIT_PROCESS_MEMORY = 0x0000_0100;
export const JOB_OBJECT_LIMIT_JOB_MEMORY = 0x0000_0200;
export const JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION = 0x0000_0400;
export const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x0000_2000;

export const JOB_OBJECT_CPU_RATE_CONTROL_ENABLE = 0x0000_0001;
export const JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP = 0x0000_0004;

export const WIN32_PROCESS_TERMINATE = 0x0001;
export const WIN32_PROCESS_SET_QUOTA = 0x0100;

/** Size of 64-bit Win32 `JOBOBJECT_EXTENDED_LIMIT_INFORMATION` in bytes. */
export const WIN64_JOB_EXTENDED_LIMIT_INFO_SIZE = 144;
/** Byte offset of `BasicLimitInformation.LimitFlags` (DWORD). */
export const WIN64_JOB_LIMIT_FLAGS_OFFSET = 16;
/** Byte offset of `BasicLimitInformation.ActiveProcessLimit` (DWORD). */
export const WIN64_JOB_ACTIVE_PROCESS_LIMIT_OFFSET = 40;
/** Byte offset of `ProcessMemoryLimit` (SIZE_T). */
export const WIN64_JOB_PROCESS_MEMORY_LIMIT_OFFSET = 112;
/** Byte offset of `JobMemoryLimit` (SIZE_T). */
export const WIN64_JOB_MEMORY_LIMIT_OFFSET = 120;

/** Size of Win32 `JOBOBJECT_CPU_RATE_CONTROL_INFORMATION` in bytes. */
export const WIN32_JOB_CPU_RATE_CONTROL_INFO_SIZE = 8;

// ---------------------------------------------------------------------------
// Windows AppContainer Constants & Struct Layouts (64-bit Windows ABI)
// ---------------------------------------------------------------------------

/** `PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES` = `ProcThreadAttributeValue(9, FALSE, TRUE, FALSE)`. */
export const PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES = 0x0002_0009;
/** Size of 64-bit Win32 `SECURITY_CAPABILITIES` in bytes. */
export const WIN64_SECURITY_CAPABILITIES_SIZE = 24;
/** Size of 64-bit Win32 `SID_AND_ATTRIBUTES` in bytes (`PSID` 8 + `DWORD Attributes` 4 + 4 pad). */
export const WIN64_SID_AND_ATTRIBUTES_SIZE = 16;
/** Win32 `SE_GROUP_ENABLED` attribute flag required on AppContainer capability entries. */
export const SE_GROUP_ENABLED = 0x0000_0004;
/**
 * Whether real Win32 AppContainer process spawning (`CreateProcessW` with
 * `CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT` + `PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES`
 * + `SetNamedSecurityInfoW` ACL grant) is wired into the spawn pipeline.
 *
 * Until a real kernel AppContainer spawner executes at spawn time, GoodVibes MUST fail closed
 * on Windows rather than advertising active AppContainer filesystem or network containment.
 */
export const WINDOWS_APPCONTAINER_SPAWN_IMPLEMENTED = false;
/** Well-known Win32 AppContainer capability SID for outbound internet client access. */
export const WELL_KNOWN_CAPABILITY_INTERNET_CLIENT_SID = 'S-1-15-3-1';
/** Well-known Win32 AppContainer capability SID for internet client/server access. */
export const WELL_KNOWN_CAPABILITY_INTERNET_CLIENT_SERVER_SID = 'S-1-15-3-2';
/** Well-known Win32 AppContainer capability SID for private network access. */
export const WELL_KNOWN_CAPABILITY_PRIVATE_NETWORK_SID = 'S-1-15-3-3';
/** HRESULT `ERROR_ALREADY_EXISTS` returned by `CreateAppContainerProfile` when profile exists. */
export const HRESULT_ERROR_ALREADY_EXISTS = -2147024713; // 0x800700B7 signed i32

export const GOODVIBES_APPCONTAINER_PROFILE_PREFIX = 'GoodVibes.Sandbox';

const NETWORK_CAPABILITY_SIDS = new Set([
  WELL_KNOWN_CAPABILITY_INTERNET_CLIENT_SID,
  WELL_KNOWN_CAPABILITY_INTERNET_CLIENT_SERVER_SID,
  WELL_KNOWN_CAPABILITY_PRIVATE_NETWORK_SID,
]);

const SENSITIVE_WINDOWS_SUBPATH_SEGMENTS = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.goodvibes',
  '.kube',
  '.docker',
  '.azure',
  '.password-store',
  '.npmrc',
  '.netrc',
  '.git-credentials',
  '.pypirc',
  'appdata',
]);

// ---------------------------------------------------------------------------
// Resource Limit Normalization & Pure Struct Builders (Cross-Platform)
// ---------------------------------------------------------------------------

export interface NormalizedContainmentResourceLimits {
  readonly maxMemoryBytes?: number | undefined;
  readonly maxCpuPercent?: number | undefined;
  readonly maxProcesses?: number | undefined;
  readonly requireResourceLimits: boolean;
}

export function hasActiveResourceLimits(limits?: ContainmentResourceLimits): boolean {
  if (!limits) return false;
  return (
    limits.maxMemoryBytes !== undefined
    || limits.maxCpuPercent !== undefined
    || limits.maxProcesses !== undefined
  );
}

export function normalizeContainmentResourceLimits(
  limits: ContainmentResourceLimits,
): NormalizedContainmentResourceLimits {
  let maxMemoryBytes: number | undefined;
  if (limits.maxMemoryBytes !== undefined) {
    if (!Number.isFinite(limits.maxMemoryBytes) || limits.maxMemoryBytes <= 0) {
      throw new RangeError(`resourceLimits.maxMemoryBytes must be a positive finite number (got ${limits.maxMemoryBytes})`);
    }
    maxMemoryBytes = Math.floor(limits.maxMemoryBytes);
  }

  let maxCpuPercent: number | undefined;
  if (limits.maxCpuPercent !== undefined) {
    if (!Number.isFinite(limits.maxCpuPercent) || limits.maxCpuPercent <= 0) {
      throw new RangeError(`resourceLimits.maxCpuPercent must be a positive finite number (got ${limits.maxCpuPercent})`);
    }
    maxCpuPercent = limits.maxCpuPercent;
  }

  let maxProcesses: number | undefined;
  if (limits.maxProcesses !== undefined) {
    if (!Number.isFinite(limits.maxProcesses) || limits.maxProcesses < 1) {
      throw new RangeError(`resourceLimits.maxProcesses must be a positive integer >= 1 (got ${limits.maxProcesses})`);
    }
    maxProcesses = Math.floor(limits.maxProcesses);
  }

  return {
    ...(maxMemoryBytes !== undefined ? { maxMemoryBytes } : {}),
    ...(maxCpuPercent !== undefined ? { maxCpuPercent } : {}),
    ...(maxProcesses !== undefined ? { maxProcesses } : {}),
    requireResourceLimits: Boolean(limits.requireResourceLimits),
  };
}

/**
 * Encode a JavaScript string as a null-terminated UTF-16LE buffer for Win32 `*W` APIs.
 */
export function encodeUtf16LeNullTerminated(value: string): Uint8Array {
  const buf = new Uint8Array((value.length + 1) * 2);
  const view = new DataView(buf.buffer);
  for (let i = 0; i < value.length; i += 1) {
    view.setUint16(i * 2, value.charCodeAt(i), true);
  }
  view.setUint16(value.length * 2, 0, true);
  return buf;
}

/**
 * Build a 144-byte 64-bit Win32 `JOBOBJECT_EXTENDED_LIMIT_INFORMATION` struct.
 * Always sets `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION`
 * so closing the job handle terminates the entire process tree.
 */
export function buildJobExtendedLimitInfoBuffer(limits?: ContainmentResourceLimits): Uint8Array {
  const normalized = limits ? normalizeContainmentResourceLimits(limits) : undefined;
  const buf = new Uint8Array(WIN64_JOB_EXTENDED_LIMIT_INFO_SIZE);
  const view = new DataView(buf.buffer);

  let flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;

  if (normalized?.maxProcesses !== undefined) {
    flags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
    const clampedProcs = Math.min(0xffff_ffff, normalized.maxProcesses);
    view.setUint32(WIN64_JOB_ACTIVE_PROCESS_LIMIT_OFFSET, clampedProcs, true);
  }

  if (normalized?.maxMemoryBytes !== undefined) {
    flags |= JOB_OBJECT_LIMIT_JOB_MEMORY | JOB_OBJECT_LIMIT_PROCESS_MEMORY;
    const memBig = BigInt(normalized.maxMemoryBytes);
    view.setBigUint64(WIN64_JOB_PROCESS_MEMORY_LIMIT_OFFSET, memBig, true);
    view.setBigUint64(WIN64_JOB_MEMORY_LIMIT_OFFSET, memBig, true);
  }

  view.setUint32(WIN64_JOB_LIMIT_FLAGS_OFFSET, flags >>> 0, true);
  return buf;
}

/**
 * Build an 8-byte Win32 `JOBOBJECT_CPU_RATE_CONTROL_INFORMATION` struct with hard cap enabled.
 * Win32 `CpuRate` is specified in 1/100th percent units in `[1, 10000]` (0.01%..100%).
 */
export function buildJobCpuRateControlBuffer(maxCpuPercent: number): Uint8Array {
  if (!Number.isFinite(maxCpuPercent) || maxCpuPercent <= 0) {
    throw new RangeError(`maxCpuPercent must be a positive finite number (got ${maxCpuPercent})`);
  }
  const buf = new Uint8Array(WIN32_JOB_CPU_RATE_CONTROL_INFO_SIZE);
  const view = new DataView(buf.buffer);
  const controlFlags = JOB_OBJECT_CPU_RATE_CONTROL_ENABLE | JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP;
  const cpuRate = Math.max(1, Math.min(10_000, Math.round(maxCpuPercent * 100)));
  view.setUint32(0, controlFlags >>> 0, true);
  view.setUint32(4, cpuRate >>> 0, true);
  return buf;
}

// ---------------------------------------------------------------------------
// Win32 Job Object FFI Layer (`kernel32.dll`)
// ---------------------------------------------------------------------------

export interface Win32JobFfi {
  CreateJobObjectW(lpJobAttributes: Uint8Array | null, lpName: Uint8Array | null): bigint;
  SetInformationJobObject(
    hJob: bigint,
    jobObjectInfoClass: number,
    lpJobObjectInfo: Uint8Array,
    cbJobObjectInfoLength: number,
  ): number;
  OpenProcess(dwDesiredAccess: number, bInheritHandle: number, dwProcessId: number): bigint;
  AssignProcessToJobObject(hJob: bigint, hProcess: bigint): number;
  TerminateJobObject(hJob: bigint, uExitCode: number): number;
  CloseHandle(hObject: bigint): number;
}

export interface WindowsJobHandle {
  readonly active: boolean;
  readonly limits: NormalizedContainmentResourceLimits;
  assignProcess(pid: number): boolean;
  terminate(exitCode?: number): boolean;
  close(): void;
}

let cachedWin32JobFfi: Win32JobFfi | null | undefined;

function loadWin32JobFfi(): Win32JobFfi | null {
  if (cachedWin32JobFfi !== undefined) return cachedWin32JobFfi;
  if (process.platform !== 'win32') {
    cachedWin32JobFfi = null;
    return null;
  }
  try {
    const lib = dlopen('kernel32.dll', {
      CreateJobObjectW: {
        args: [FFIType.ptr, FFIType.ptr],
        returns: FFIType.u64,
      },
      SetInformationJobObject: {
        args: [FFIType.u64, FFIType.u32, FFIType.ptr, FFIType.u32],
        returns: FFIType.i32,
      },
      OpenProcess: {
        args: [FFIType.u32, FFIType.i32, FFIType.u32],
        returns: FFIType.u64,
      },
      AssignProcessToJobObject: {
        args: [FFIType.u64, FFIType.u64],
        returns: FFIType.i32,
      },
      TerminateJobObject: {
        args: [FFIType.u64, FFIType.u32],
        returns: FFIType.i32,
      },
      CloseHandle: {
        args: [FFIType.u64],
        returns: FFIType.i32,
      },
    });
    cachedWin32JobFfi = {
      CreateJobObjectW: (attr, name) => lib.symbols.CreateJobObjectW(attr, name),
      SetInformationJobObject: (hJob, cls, info, len) =>
        lib.symbols.SetInformationJobObject(hJob, cls, info, len),
      OpenProcess: (access, inherit, pid) => lib.symbols.OpenProcess(access, inherit, pid),
      AssignProcessToJobObject: (hJob, hProc) => lib.symbols.AssignProcessToJobObject(hJob, hProc),
      TerminateJobObject: (hJob, code) => lib.symbols.TerminateJobObject(hJob, code),
      CloseHandle: (hObj) => lib.symbols.CloseHandle(hObj),
    };
    return cachedWin32JobFfi;
  } catch {
    cachedWin32JobFfi = null;
    return null;
  }
}

export function detectWindowsJobSupport(ffiOverride?: Win32JobFfi | null): boolean {
  if (ffiOverride !== undefined) return ffiOverride !== null;
  return loadWin32JobFfi() !== null;
}

/**
 * Create a Win32 Job Object configured with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` plus any
 * requested memory, active-process, and CPU-rate limits.
 * Returns `null` when kernel32 Job Object FFI is unavailable or setup fails.
 */
export function createWindowsJobSandbox(
  limits?: ContainmentResourceLimits,
  ffiOverride?: Win32JobFfi | null,
): WindowsJobHandle | null {
  const normalized = normalizeContainmentResourceLimits(limits ?? {});
  const ffi = ffiOverride !== undefined ? ffiOverride : loadWin32JobFfi();
  if (!ffi) return null;

  let hJob = 0n;
  try {
    hJob = ffi.CreateJobObjectW(null, null);
    if (hJob === 0n) return null;

    const extBuf = buildJobExtendedLimitInfoBuffer(normalized);
    const extOk = ffi.SetInformationJobObject(
      hJob,
      JOB_OBJECT_INFO_CLASS_EXTENDED_LIMIT,
      extBuf,
      extBuf.byteLength,
    );
    if (extOk === 0) {
      ffi.CloseHandle(hJob);
      return null;
    }

    if (normalized.maxCpuPercent !== undefined) {
      const cpuBuf = buildJobCpuRateControlBuffer(normalized.maxCpuPercent);
      const cpuOk = ffi.SetInformationJobObject(
        hJob,
        JOB_OBJECT_INFO_CLASS_CPU_RATE_CONTROL,
        cpuBuf,
        cpuBuf.byteLength,
      );
      if (cpuOk === 0) {
        ffi.CloseHandle(hJob);
        return null;
      }
    }
  } catch {
    if (hJob !== 0n) {
      try { ffi.CloseHandle(hJob); } catch { /* ignore */ }
    }
    return null;
  }

  let closed = false;
  return {
    get active(): boolean {
      return !closed && hJob !== 0n;
    },
    limits: normalized,
    assignProcess(pid: number): boolean {
      if (closed || hJob === 0n || !Number.isInteger(pid) || pid <= 0) return false;
      let hProc = 0n;
      try {
        hProc = ffi.OpenProcess(WIN32_PROCESS_SET_QUOTA | WIN32_PROCESS_TERMINATE, 0, pid);
        if (hProc === 0n) return false;
        return ffi.AssignProcessToJobObject(hJob, hProc) !== 0;
      } catch {
        return false;
      } finally {
        if (hProc !== 0n) {
          try { ffi.CloseHandle(hProc); } catch { /* ignore */ }
        }
      }
    },
    terminate(exitCode = 1): boolean {
      if (closed || hJob === 0n) return false;
      try {
        return ffi.TerminateJobObject(hJob, exitCode >>> 0) !== 0;
      } catch {
        return false;
      }
    },
    close(): void {
      if (closed || hJob === 0n) return;
      closed = true;
      const handle = hJob;
      hJob = 0n;
      try {
        ffi.CloseHandle(handle);
      } catch {
        // Ignore close errors during teardown
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Windows AppContainer Capability Detection & Attribute Builder (`userenv.dll`)
// ---------------------------------------------------------------------------

export interface Win32AppContainerFfi {
  CreateAppContainerProfile(
    pszAppContainerName: Uint8Array,
    pszDisplayName: Uint8Array,
    pszDescription: Uint8Array,
    pCapabilities: Uint8Array | null,
    dwCapabilityCount: number,
    ppSidAppContainerSid: BigUint64Array,
  ): number;
  DeriveAppContainerSidFromAppContainerName(
    pszAppContainerName: Uint8Array,
    ppSidAppContainerSid: BigUint64Array,
  ): number;
  FreeSid(pSid: bigint): bigint;
}

export interface SecurityCapabilitiesDescriptor {
  /** 24-byte 64-bit Win32 `SECURITY_CAPABILITIES` struct ready for `UpdateProcThreadAttribute`. */
  readonly buffer: Uint8Array;
  /** Optional `SID_AND_ATTRIBUTES[]` backing buffer kept alive for FFI callers when capabilities are granted. */
  readonly capabilitiesArrayBuffer?: Uint8Array | undefined;
  /** `PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES` constant. */
  readonly attributeType: number;
  /** Number of capability SIDs granted (`0` whenever `isolateNetwork` is true). */
  readonly capabilityCount: number;
  /** Capability SID strings requested (empty when `isolateNetwork` is true). */
  readonly capabilitySids: readonly string[];
  /** True when zero network capabilities (`internetClient` etc.) are granted. */
  readonly networkIsolated: boolean;
  /** Raw `PSID` pointer value embedded at offset 0 of `buffer`. */
  readonly appContainerSidPtr: bigint;
}

export interface WindowsWorkspaceAclGrant {
  readonly path: string;
  readonly sid: string;
  readonly access: 'read-write' | 'read-only';
  /** Equivalent `icacls` rights token (`(OI)(CI)(RX,W)` or `(OI)(CI)(RX)`). */
  readonly icaclsRights: string;
}

export interface WindowsAppContainerLaunchSpec {
  readonly profileName: string;
  readonly appContainerSidPtr: bigint;
  readonly securityCapabilities: SecurityCapabilitiesDescriptor;
  readonly workspaceAclGrants: readonly WindowsWorkspaceAclGrant[];
  releaseSid(): void;
}

let cachedWin32AppContainerFfi: Win32AppContainerFfi | null | undefined;

function loadWin32AppContainerFfi(): Win32AppContainerFfi | null {
  if (cachedWin32AppContainerFfi !== undefined) return cachedWin32AppContainerFfi;
  if (process.platform !== 'win32') {
    cachedWin32AppContainerFfi = null;
    return null;
  }
  try {
    const userenv = dlopen('userenv.dll', {
      CreateAppContainerProfile: {
        args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr],
        returns: FFIType.i32,
      },
      DeriveAppContainerSidFromAppContainerName: {
        args: [FFIType.ptr, FFIType.ptr],
        returns: FFIType.i32,
      },
    });
    const advapi32 = dlopen('advapi32.dll', {
      FreeSid: {
        args: [FFIType.u64],
        returns: FFIType.u64,
      },
    });
    cachedWin32AppContainerFfi = {
      CreateAppContainerProfile: (name, display, desc, caps, count, outSid) =>
        userenv.symbols.CreateAppContainerProfile(name, display, desc, caps, count, outSid),
      DeriveAppContainerSidFromAppContainerName: (name, outSid) =>
        userenv.symbols.DeriveAppContainerSidFromAppContainerName(name, outSid),
      FreeSid: (pSid) => advapi32.symbols.FreeSid(pSid),
    };
    return cachedWin32AppContainerFfi;
  } catch {
    cachedWin32AppContainerFfi = null;
    return null;
  }
}

/**
 * Return true ONLY when real Windows AppContainer process creation is both supported by the
 * host OS and actually executed at process spawn time.
 */
export function detectWindowsAppContainerSupport(ffiOverride?: Win32AppContainerFfi | null): boolean {
  if (!WINDOWS_APPCONTAINER_SPAWN_IMPLEMENTED) return false;
  if (ffiOverride !== undefined) return ffiOverride !== null;
  return loadWin32AppContainerFfi() !== null;
}

/**
 * Derive a deterministic Windows AppContainer profile name (<= 64 chars, Win32-safe)
 * scoped to the workspace directory and network isolation posture.
 */
export function deriveAppContainerProfileName(cwd: string, isolateNetwork: boolean): string {
  const normalized = cwd.trim().replaceAll('/', '\\').toLowerCase();
  const digest = createHash('sha256').update(normalized).digest('hex').slice(0, 16);
  const mode = isolateNetwork ? 'Iso' : 'Net';
  return `${GOODVIBES_APPCONTAINER_PROFILE_PREFIX}.${mode}.${digest}`;
}

/**
 * Build a 24-byte 64-bit Win32 `SECURITY_CAPABILITIES` structure for
 * `UpdateProcThreadAttribute(..., PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, ...)`.
 *
 * Security invariant: when `isolateNetwork: true`, `CapabilityCount` is strictly `0` and
 * `Capabilities` is `NULL` (`0n`) — granting zero `internetClient` (`S-1-15-3-1`),
 * `internetClientServer` (`S-1-15-3-2`), or `privateNetworkClientServer` (`S-1-15-3-3`)
 * capabilities so the AppContainer has full OS-level network isolation.
 */
export function buildSecurityCapabilitiesDescriptor(options: {
  readonly appContainerSidPtr: bigint;
  readonly isolateNetwork: boolean;
  readonly capabilitySids?: readonly string[] | undefined;
  readonly capabilitySidPointers?: readonly bigint[] | undefined;
  readonly capabilitiesArrayPtr?: bigint | undefined;
}): SecurityCapabilitiesDescriptor {
  if (options.appContainerSidPtr === 0n) {
    throw new RangeError('appContainerSidPtr must be a non-null Win32 PSID pointer');
  }
  const effectiveSids: readonly string[] = options.isolateNetwork
    ? []
    : (options.capabilitySids ?? [WELL_KNOWN_CAPABILITY_INTERNET_CLIENT_SID]);

  const networkIsolated =
    options.isolateNetwork
    || !effectiveSids.some((sid) => NETWORK_CAPABILITY_SIDS.has(sid));

  let capabilitiesArrayBuffer: Uint8Array | undefined;
  let capabilitiesPtr = 0n;
  let capabilityCount = 0;

  if (!options.isolateNetwork && effectiveSids.length > 0) {
    if (options.capabilitySidPointers !== undefined) {
      if (options.capabilitySidPointers.length !== effectiveSids.length) {
        throw new RangeError(
          `capabilitySidPointers length (${options.capabilitySidPointers.length}) must match capabilitySids length (${effectiveSids.length})`,
        );
      }
      capabilitiesArrayBuffer = new Uint8Array(effectiveSids.length * WIN64_SID_AND_ATTRIBUTES_SIZE);
      const capView = new DataView(capabilitiesArrayBuffer.buffer);
      for (let i = 0; i < options.capabilitySidPointers.length; i += 1) {
        const sidPtr = options.capabilitySidPointers[i]!;
        if (sidPtr === 0n) {
          throw new RangeError(`capabilitySidPointers[${i}] must be a non-null Win32 PSID pointer`);
        }
        const offset = i * WIN64_SID_AND_ATTRIBUTES_SIZE;
        capView.setBigUint64(offset, sidPtr, true);
        capView.setUint32(offset + 8, SE_GROUP_ENABLED, true);
        capView.setUint32(offset + 12, 0, true);
      }
      capabilitiesPtr =
        options.capabilitiesArrayPtr !== undefined && options.capabilitiesArrayPtr !== 0n
          ? options.capabilitiesArrayPtr
          : BigInt(ptr(capabilitiesArrayBuffer));
      capabilityCount = effectiveSids.length;
    } else if (options.capabilitiesArrayPtr !== undefined && options.capabilitiesArrayPtr !== 0n) {
      capabilitiesPtr = options.capabilitiesArrayPtr;
      capabilityCount = effectiveSids.length;
    } else {
      throw new RangeError(
        'Non-isolated AppContainer SECURITY_CAPABILITIES requires capabilitySidPointers or a non-null capabilitiesArrayPtr',
      );
    }
  }

  const buf = new Uint8Array(WIN64_SECURITY_CAPABILITIES_SIZE);
  const view = new DataView(buf.buffer);
  view.setBigUint64(0, options.appContainerSidPtr, true);
  view.setBigUint64(8, capabilitiesPtr, true);
  view.setUint32(16, capabilityCount >>> 0, true);
  view.setUint32(20, 0, true); // Reserved

  return {
    buffer: buf,
    ...(capabilitiesArrayBuffer !== undefined ? { capabilitiesArrayBuffer } : {}),
    attributeType: PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
    capabilityCount,
    capabilitySids: options.isolateNetwork ? [] : effectiveSids,
    networkIsolated,
    appContainerSidPtr: options.appContainerSidPtr,
  };
}

function stripWinDevicePrefix(rawPath: string): string {
  const slashNorm = rawPath.trim().replaceAll('/', '\\');
  if (/^\\\\[?.]\\unc\\/i.test(slashNorm)) {
    return `\\\\${slashNorm.slice(8)}`;
  }
  if (/^\\\\[?.]\\/.test(slashNorm)) {
    return slashNorm.slice(4);
  }
  return slashNorm;
}

function stripWinSegmentAdsAndTrailingDotsSpaces(seg: string): string {
  if (seg === '.' || seg === '..') return seg;
  return seg.replace(/:.*$/, '').replace(/[. ]+$/, '');
}

function isSensitiveWindowsGrantPath(rawPath: string): boolean {
  const cleaned = stripWinDevicePrefix(rawPath);
  const withoutDrive = /^[a-zA-Z]:/.test(cleaned) ? cleaned.slice(2) : cleaned;
  const segments = withoutDrive
    .split('\\')
    .filter(Boolean)
    .map((s) => stripWinSegmentAdsAndTrailingDotsSpaces(s).toLowerCase())
    .filter(Boolean);
  return segments.some((seg) => SENSITIVE_WINDOWS_SUBPATH_SEGMENTS.has(seg));
}

function normalizeWinAclCompare(rawPath: string): string {
  const cleaned = stripWinDevicePrefix(rawPath);
  const normalized = win32.normalize(cleaned);
  let root = '';
  let rest = normalized;
  const uncMatch = /^(\\\\[^\\]+\\[^\\]+)(?:\\(.*))?$/.exec(normalized);
  if (uncMatch?.[1]) {
    root = uncMatch[1];
    rest = uncMatch[2] ?? '';
  } else {
    const driveMatch = /^([a-zA-Z]:\\?)(.*)$/.exec(normalized);
    if (driveMatch?.[1]) {
      root = driveMatch[1];
      rest = driveMatch[2] ?? '';
    } else if (normalized.startsWith('\\')) {
      root = '\\';
      rest = normalized.slice(1);
    }
  }
  const segs = rest
    .split('\\')
    .filter(Boolean)
    .map((s) => stripWinSegmentAdsAndTrailingDotsSpaces(s))
    .filter(Boolean);
  let rebuilt: string;
  if (root) {
    if (segs.length === 0) {
      rebuilt = root;
    } else {
      rebuilt = root.endsWith('\\') ? `${root}${segs.join('\\')}` : `${root}\\${segs.join('\\')}`;
    }
  } else {
    rebuilt = segs.join('\\');
  }
  const renorm = win32.normalize(rebuilt);
  const stripped = /^[a-zA-Z]:\\$/.test(renorm) || renorm === '\\'
    ? renorm
    : renorm.replace(/\\+$/, '');
  return stripped.toLowerCase();
}

const WIN32_SHORT_NAME_SEGMENT_RE = /~\d+/;
const WIN_USER_PROFILE_ROOT_RE = /^[a-z]:\\users\\[^\\]+$/;
const WIN_USER_APPDATA_RE = /^[a-z]:\\users\\[^\\]+\\appdata(?:\\|$)/;

function isDisallowedWindowsGrantPath(rawPath: string): boolean {
  const slashNorm = rawPath.trim().replaceAll('/', '\\');
  if (!slashNorm || /[\x00-\x1f]/.test(slashNorm)) return true;
  if (/^\\\\[?.]\\/.test(slashNorm)) {
    // Only allow Win32 extended drive-letter (`\\?\C:\...`) or UNC (`\\?\UNC\server\share\...`) paths
    // with at least one subpath segment. Reject all NT device/object-manager paths (`GLOBALROOT`, `Volume{...}`, etc.).
    const isDriveExtended = /^\\\\[?.]\\[a-zA-Z]:\\.+/.test(slashNorm);
    const isUncExtended = /^\\\\[?.]\\unc\\[^\\]+\\[^\\]+\\.+/i.test(slashNorm);
    if (!isDriveExtended && !isUncExtended) {
      return true;
    }
  }
  const cleaned = stripWinDevicePrefix(rawPath);
  // Strict fail-closed allowlist: after optional `\\?\` / `\\.\` / `\\?\UNC\` unwrapping,
  // `cleaned` MUST be either a drive-letter absolute path (`^[a-zA-Z]:\\.+`) or a UNC path
  // with non-empty server, share, and subpath (`^\\\\[^\\]+\\[^\\]+\\.+`).
  // Rejects `\`, `/`, `\Windows`, `\Users`, `.`, `..`, `C:Windows`, `\??\...`, `\Device\...`,
  // bare drive roots (`C:`, `C:\`), and bare UNC server/share roots (`\\server\share`).
  const isDriveAbsWithSubpath = /^[a-zA-Z]:\\.+$/.test(cleaned);
  const isUncWithSubpath = /^\\\\[^\\]+\\[^\\]+\\.+$/.test(cleaned);
  if (!isDriveAbsWithSubpath && !isUncWithSubpath) {
    return true;
  }
  // Reject any non-drive-letter `:` (NTFS Alternate Data Streams such as `:$DATA`, `::$INDEX_ALLOCATION`).
  const hasNonDriveColon = isDriveAbsWithSubpath
    ? cleaned.slice(2).includes(':')
    : cleaned.includes(':');
  if (hasNonDriveColon) {
    return true;
  }
  // Reject any `..` traversal segment, invalid UNC server/share dots, or Win32 8.3 short-name (`~\d+`) segment.
  let rawSubpathSegments: string[];
  if (isDriveAbsWithSubpath) {
    rawSubpathSegments = cleaned.slice(3).split('\\').filter(Boolean);
  } else {
    const uncParts = cleaned.slice(2).split('\\').filter(Boolean);
    const serverSeg = uncParts[0] ?? '';
    const shareSeg = uncParts[1] ?? '';
    const serverNorm = stripWinSegmentAdsAndTrailingDotsSpaces(serverSeg);
    const shareNorm = stripWinSegmentAdsAndTrailingDotsSpaces(shareSeg);
    if (
      !serverNorm || !shareNorm
      || serverSeg === '.' || serverSeg === '..'
      || shareSeg === '.' || shareSeg === '..'
      || isDisallowedWindowsUncHostOrShare(serverSeg, shareSeg)
      || WIN32_SHORT_NAME_SEGMENT_RE.test(serverSeg)
      || WIN32_SHORT_NAME_SEGMENT_RE.test(shareSeg)
    ) {
      return true;
    }
    rawSubpathSegments = uncParts.slice(2);
  }
  if (rawSubpathSegments.length === 0) {
    return true;
  }
  for (const seg of rawSubpathSegments) {
    const trimmedTrailingSpaces = seg.replace(/ +$/, '');
    const strippedSeg = stripWinSegmentAdsAndTrailingDotsSpaces(seg);
    if (seg === '..' || trimmedTrailingSpaces === '..' || strippedSeg === '') return true;
    if (WIN32_SHORT_NAME_SEGMENT_RE.test(seg) || WIN32_SHORT_NAME_SEGMENT_RE.test(strippedSeg)) {
      return true;
    }
  }
  if (isSensitiveWindowsGrantPath(rawPath)) {
    return true;
  }
  const normalizedCompare = normalizeWinAclCompare(rawPath);
  if (!normalizedCompare) {
    return true;
  }
  // Re-verify post-normalization allowlist so dot/space-only subpaths (e.g. `C:\.`, `C:\...`, `\\srv\sh\.`) are rejected.
  if (!/^[a-z]:\\.+$/.test(normalizedCompare) && !/^\\\\[^\\]+\\[^\\]+\\.+$/.test(normalizedCompare)) {
    return true;
  }
  // Reject user profile roots (`C:\Users\<user>`) and `AppData` subtrees.
  if (WIN_USER_PROFILE_ROOT_RE.test(normalizedCompare) || WIN_USER_APPDATA_RE.test(normalizedCompare)) {
    return true;
  }
  // Reject `$USERPROFILE` / `$HOME` (when configured as a Windows path) and any ancestor thereof.
  for (const envKey of ['USERPROFILE', 'HOME'] as const) {
    const rawEnvHome = process.env[envKey]?.trim();
    if (!rawEnvHome) continue;
    const envCleaned = stripWinDevicePrefix(rawEnvHome);
    if (!/^[a-zA-Z]:\\.+$/.test(envCleaned) && !/^\\\\[^\\]+\\[^\\]+\\.+$/.test(envCleaned)) {
      continue;
    }
    const envHomeNorm = normalizeWinAclCompare(rawEnvHome);
    if (envHomeNorm && isWinPathAtOrInside(envHomeNorm, normalizedCompare)) {
      return true;
    }
  }
  if (
    matchesForbiddenSystemPath(cleaned, true)
    || matchesForbiddenSystemPath(normalizedCompare, true)
  ) {
    return true;
  }
  return false;
}

function isWinPathAtOrInside(candidate: string, ancestor: string): boolean {
  const cand = normalizeWinAclCompare(candidate);
  const anc = normalizeWinAclCompare(ancestor);
  if (!cand || !anc) return false;
  if (cand === anc) return true;
  const prefix = anc.endsWith('\\') ? anc : `${anc}\\`;
  return cand.startsWith(prefix);
}

/**
 * Compute explicit workspace ACL grants for an AppContainer SID, refusing any sensitive
 * credential/product-home paths (`.ssh`, `.aws`, `.goodvibes`, etc.), NTFS ADS, NT device
 * paths (`\\?\GLOBALROOT`, `\\?\Volume{...}`), and forbidden Windows system paths, while
 * enforcing read-only dominance over read-write grants.
 */
export function buildAppContainerWorkspaceAclSpec(options: {
  readonly workspacePath: string;
  readonly appContainerSid: string;
  readonly extraRoBinds?: readonly string[] | undefined;
  readonly extraRwBinds?: readonly string[] | undefined;
  readonly readOnlyCwd?: boolean | undefined;
}): readonly WindowsWorkspaceAclGrant[] {
  const validRoPaths: string[] = [];
  const seenRoKeys = new Set<string>();
  for (const ro of options.extraRoBinds ?? []) {
    const trimmed = ro.trim();
    if (!trimmed || isDisallowedWindowsGrantPath(trimmed)) continue;
    const key = normalizeWinAclCompare(trimmed);
    if (!key || seenRoKeys.has(key)) continue;
    seenRoKeys.add(key);
    validRoPaths.push(trimmed);
  }

  const workspaceTrimmed = options.workspacePath.trim();
  const workspaceValid = Boolean(workspaceTrimmed) && !isDisallowedWindowsGrantPath(workspaceTrimmed);
  const workspaceIsReadOnly =
    Boolean(options.readOnlyCwd)
    || (workspaceValid && validRoPaths.some((ro) => isWinPathAtOrInside(workspaceTrimmed, ro)));
  const effectiveRoRoots = workspaceValid && workspaceIsReadOnly
    ? [...validRoPaths, workspaceTrimmed]
    : [...validRoPaths];

  const grants: WindowsWorkspaceAclGrant[] = [];
  const seen = new Set<string>();
  const addGrant = (rawPath: string, access: 'read-write' | 'read-only'): void => {
    const trimmed = rawPath.trim();
    if (!trimmed || isDisallowedWindowsGrantPath(trimmed)) return;
    const key = normalizeWinAclCompare(trimmed);
    if (!key || seen.has(key)) return;
    seen.add(key);
    grants.push({
      path: trimmed,
      sid: options.appContainerSid,
      access,
      icaclsRights: access === 'read-write' ? '(OI)(CI)(RX,W,DC)' : '(OI)(CI)(RX)',
    });
  };

  if (workspaceValid) {
    // Because NTFS `(OI)(CI)(RX,W,DC)` ACEs inherit downward, never grant RW to a workspace
    // that is read-only or contains a nested RO root.
    const workspaceMustBeRo =
      workspaceIsReadOnly
      || effectiveRoRoots.some((ro) => isWinPathAtOrInside(ro, workspaceTrimmed));
    addGrant(workspaceTrimmed, workspaceMustBeRo ? 'read-only' : 'read-write');
  }
  for (const rw of options.extraRwBinds ?? []) {
    const trimmed = rw.trim();
    if (!trimmed || isDisallowedWindowsGrantPath(trimmed)) continue;
    // RO always dominates RW: exclude any RW grant at/inside an RO root or an ancestor whose
    // inherited `(OI)(CI)` write ACE would make a nested RO root or read-only cwd writable.
    if (effectiveRoRoots.some((ro) => isWinPathAtOrInside(trimmed, ro) || isWinPathAtOrInside(ro, trimmed))) {
      continue;
    }
    addGrant(trimmed, 'read-write');
  }
  for (const ro of validRoPaths) {
    addGrant(ro, 'read-only');
  }
  return grants;
}

/**
 * Prepare a Windows AppContainer profile, derive its AppContainer SID via `userenv.dll`,
 * construct the `SECURITY_CAPABILITIES` attribute buffer (with 0 `internetClient` capability
 * when `isolateNetwork: true`), and build the workspace ACL grant plan.
 */
export function prepareWindowsAppContainerLaunch(options: {
  readonly cwd: string;
  readonly isolateNetwork: boolean;
  readonly extraRoBinds?: readonly string[] | undefined;
  readonly extraRwBinds?: readonly string[] | undefined;
  readonly readOnlyCwd?: boolean | undefined;
  readonly appContainerSidLabel?: string | undefined;
  readonly capabilitySids?: readonly string[] | undefined;
  readonly capabilitySidPointers?: readonly bigint[] | undefined;
  readonly capabilitiesArrayPtr?: bigint | undefined;
  readonly ffiOverride?: Win32AppContainerFfi | null | undefined;
}): WindowsAppContainerLaunchSpec | null {
  const ffi = options.ffiOverride !== undefined ? options.ffiOverride : loadWin32AppContainerFfi();
  if (!ffi) return null;
  if (
    !options.isolateNetwork
    && options.capabilitySidPointers === undefined
    && (options.capabilitiesArrayPtr === undefined || options.capabilitiesArrayPtr === 0n)
  ) {
    return null;
  }

  const profileName = deriveAppContainerProfileName(options.cwd, options.isolateNetwork);
  const nameBuf = encodeUtf16LeNullTerminated(profileName);
  const displayBuf = encodeUtf16LeNullTerminated('GoodVibes Sandbox AppContainer');
  const descBuf = encodeUtf16LeNullTerminated(
    options.isolateNetwork
      ? 'GoodVibes isolated AppContainer (no network capability)'
      : 'GoodVibes workspace AppContainer',
  );
  const outSid = new BigUint64Array(1);

  try {
    const hrCreate = ffi.CreateAppContainerProfile(nameBuf, displayBuf, descBuf, null, 0, outSid);
    if (hrCreate !== 0) {
      // Profile already exists (0x800700B7) or creation returned an error: derive existing SID.
      outSid[0] = 0n;
      const hrDerive = ffi.DeriveAppContainerSidFromAppContainerName(nameBuf, outSid);
      if (hrDerive !== 0 || outSid[0] === 0n) {
        return null;
      }
    }
    const sidPtr = outSid[0] ?? 0n;
    if (sidPtr === 0n) return null;

    const securityCapabilities = buildSecurityCapabilitiesDescriptor({
      appContainerSidPtr: sidPtr,
      isolateNetwork: options.isolateNetwork,
      capabilitySids: options.capabilitySids,
      capabilitySidPointers: options.capabilitySidPointers,
      capabilitiesArrayPtr: options.capabilitiesArrayPtr,
    });
    const workspaceAclGrants = buildAppContainerWorkspaceAclSpec({
      workspacePath: options.cwd,
      appContainerSid: options.appContainerSidLabel ?? profileName,
      extraRoBinds: options.extraRoBinds,
      extraRwBinds: options.extraRwBinds,
      readOnlyCwd: options.readOnlyCwd,
    });

    let freed = false;
    return {
      profileName,
      appContainerSidPtr: sidPtr,
      securityCapabilities,
      workspaceAclGrants,
      releaseSid(): void {
        if (freed) return;
        freed = true;
        try {
          ffi.FreeSid(sidPtr);
        } catch {
          // Ignore FreeSid cleanup errors
        }
      },
    };
  } catch {
    return null;
  }
}
