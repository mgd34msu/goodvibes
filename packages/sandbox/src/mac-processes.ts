/** What macOS tells about a process through its library only. `ps` gives 0 as the session of every process, and names a program as it was called. */
import { lstatSync } from 'node:fs';
import { dlopen, FFIType } from 'bun:ffi';

/** `PROC_PIDPATHINFO_MAXSIZE`; it takes no larger one. */
const MAX_PATH_BYTES = 4096;
const [PROC_ALL_PIDS, PROC_UID_ONLY, PROC_PPID_ONLY] = [1, 4, 6];
/** `RUSAGE_INFO_V2` and what its struct holds: the time in programs and in the system, and the bytes written to the disk. */
const RUSAGE = { version: 2, bytes: 160, userTime: 16, systemTime: 24, written: 152 };
/** Apple's own processors count 24 million ticks a second, those of Intel more. */
const TICKS_IN_A_HUNDREDTH = 240_000n;

function load() {
  return dlopen('/usr/lib/libSystem.B.dylib', {
    getsid: { args: [FFIType.i32], returns: FFIType.i32 },
    proc_pidpath: { args: [FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    proc_listpids: { args: [FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    proc_pid_rusage: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
  }).symbols;
}

let calls: ReturnType<typeof load> | undefined;

/** The session a process belongs to, which has the number of the process that began it. */
export function sessionOnMac(pid: number): number | undefined {
  const session = (calls ??= load()).getsid(pid);
  return session > 0 ? session : undefined;
}

/** The file a process runs, under the name the file has now. */
export function programOnMac(pid: number): string | undefined {
  const path = new Uint8Array(MAX_PATH_BYTES);
  const length = (calls ??= load()).proc_pidpath(pid, path, path.length);
  return length > 0 ? new TextDecoder().decode(path.subarray(0, length)) : undefined;
}

function listOnMac(kind: number, which: number): readonly number[] {
  for (let room = 1024; ; room *= 4) {
    const pids = new Int32Array(room);
    const bytes = (calls ??= load()).proc_listpids(kind, which, pids, pids.byteLength);
    // It says nothing of those that there was no room for.
    if (bytes < pids.byteLength) return [...pids.subarray(0, Math.max(0, bytes) / pids.BYTES_PER_ELEMENT)].filter((pid) => pid > 0);
  }
}

/** Those a process has started, as long as it runs. */
export const childrenOnMac = (parent: number): readonly number[] => listOnMac(PROC_PPID_ONLY, parent);

/** All of this user. */
export const ownOnMac = (): readonly number[] => listOnMac(PROC_UID_ONLY, process.getuid?.() ?? 0);

export const allOnMac = (): readonly number[] => listOnMac(PROC_ALL_PIDS, 0);

/** All in the session that this process began, also when it has ended itself. */
export const inSessionOnMac = (first: number): readonly number[] => allOnMac().filter((pid) => sessionOnMac(pid) === first);

/** `struct sockaddr_un`: its length, `AF_UNIX`, and the path, which ends with a zero. */
const ADDRESS = { bytes: 106, path: 2 };
const [AF_UNIX, SOCK_STREAM] = [1, 1];

function loadSockets() {
  return dlopen('/usr/lib/libSystem.B.dylib', {
    socket: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    connect: { args: [FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    close: { args: [FFIType.i32], returns: FFIType.i32 },
  }).symbols;
}

let sockets: ReturnType<typeof loadSockets> | undefined;

/** False as well when it lies in a folder that a command has closed to everybody. */
const isSocket = (path: string): boolean => {
  try {
    return lstatSync(path).isSocket();
  } catch {
    return false;
  }
};

/** Whether a program listens at this socket. Its file can be left from one that has ended. */
export function listensOnMac(path: string): boolean {
  const place = new TextEncoder().encode(path);
  if (place.length >= ADDRESS.bytes - ADDRESS.path || !isSocket(path)) return false;
  const address = new Uint8Array(ADDRESS.bytes);
  address.set([ADDRESS.bytes, AF_UNIX]);
  address.set(place, ADDRESS.path);
  const { socket, connect, close } = (sockets ??= loadSockets());
  const fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return false;
  try {
    return connect(fd, address, address.length) === 0;
  } finally {
    close(fd);
  }
}

/** `CTL_KERN`, `KERN_PROC` and `KERN_PROC_PID`, and what `struct kinfo_proc` holds: the number of the process, and a bit for each signal it ignores. */
const ABOUT_PROCESS = { name: [1, 14, 1], bytes: 648, pid: 40, ignored: 232 };

function loadAbout() {
  return dlopen('/usr/lib/libSystem.B.dylib', {
    sysctl: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
  }).symbols;
}

let askAbout: ReturnType<typeof loadAbout> | undefined;

/** The signals a process ignores, the first in the lowest bit. */
export function ignoredOnMac(pid: number): number {
  const about = new Uint8Array(ABOUT_PROCESS.bytes);
  const length = new BigUint64Array([BigInt(about.length)]);
  const name = new Int32Array([...ABOUT_PROCESS.name, pid]);
  if ((askAbout ??= loadAbout()).sysctl(name, name.length, about, length, null, 0) !== 0) return 0;
  const numbers = new DataView(about.buffer);
  return numbers.getInt32(ABOUT_PROCESS.pid, true) === pid ? numbers.getUint32(ABOUT_PROCESS.ignored, true) : 0;
}

/** `PROC_PIDUNIQIDENTIFIERINFO` and what its struct holds: the number of the process and that of the one that has started it. */
const NUMBERS = { kind: 17, bytes: 56, own: 16, parent: 24 };

let askNumbers: ((pid: number, kind: number, more: number, into: Uint8Array, bytes: number) => number) | null | undefined;

function loadNumbers(): NonNullable<typeof askNumbers> | null {
  try {
    return dlopen('/usr/lib/libSystem.B.dylib', {
      proc_pidinfo: { args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    }).symbols.proc_pidinfo;
  } catch {
    return null;
  }
}

/**
 * The number the system has given a process, which no other ever gets, and that of the one that has started it, even when that
 * one has ended. It also tells them of a process that has ended itself, until its parent has taken note of that.
 */
export function numbersOnMac(pid: number): { readonly own: bigint; readonly parent: bigint } | undefined {
  askNumbers ??= loadNumbers();
  const info = new Uint8Array(NUMBERS.bytes);
  // 1: also when it has ended.
  if (askNumbers?.(pid, NUMBERS.kind, 1, info, info.length) !== info.length) return undefined;
  const numbers = new DataView(info.buffer);
  return { own: numbers.getBigUint64(NUMBERS.own, true), parent: numbers.getBigUint64(NUMBERS.parent, true) };
}

/** `PROC_PIDCOALITIONINFO`, whose struct begins with the number of the job. */
const JOB = { kind: 20, bytes: 40 };

/** The job of launchd that a process is in: a service, or an app with all that runs in its windows. Nothing it starts leaves it. */
export function jobOnMac(pid: number): bigint | undefined {
  askNumbers ??= loadNumbers();
  const info = new Uint8Array(JOB.bytes);
  return askNumbers?.(pid, JOB.kind, 0, info, info.length) === info.length ? new DataView(info.buffer).getBigUint64(0, true) : undefined;
}

/** `SANDBOX_FILTER_GLOBAL_NAME` with `SANDBOX_CHECK_NO_REPORT`: a refusal isn't written into the log of the computer. */
const BY_NAME_QUIETLY = 2 | 0x4000_0000;
/** No rules allow this one. */
const ALLOWED_NOWHERE = 'goodvibes.sandbox.none';
const cString = (text: string): Uint8Array => new TextEncoder().encode(`${text}\0`);
const LOOKUP = cString('mach-lookup');

let askSandbox: ((pid: number, name: Uint8Array) => number) | null | undefined;

function loadSandbox(): NonNullable<typeof askSandbox> | null {
  const { i32, i64, ptr } = FFIType;
  try {
    // The name is one of any number of arguments. Apple's own processors look for those behind the eight that have a register.
    if (process.arch === 'arm64') {
      const { sandbox_check: check } = dlopen('/usr/lib/libSystem.B.dylib', {
        sandbox_check: { args: [i32, ptr, i32, i64, i64, i64, i64, i64, ptr], returns: i32 },
      }).symbols;
      return (pid, name) => check(pid, LOOKUP, BY_NAME_QUIETLY, 0, 0, 0, 0, 0, name);
    }
    const { sandbox_check: check } = dlopen('/usr/lib/libSystem.B.dylib', { sandbox_check: { args: [i32, ptr, i32, ptr], returns: i32 } }).symbols;
    return (pid, name) => check(pid, LOOKUP, BY_NAME_QUIETLY, name);
  } catch {
    return null;
  }
}

/** Whether the rules a process runs under allow it to look for a service of this name. Without any rules, everything is allowed. */
export function mayLookFor(pid: number, name: string = ALLOWED_NOWHERE): boolean {
  askSandbox ??= loadSandbox();
  return !askSandbox || askSandbox(pid, cString(name)) === 0;
}

/**
 * How long a process has worked and what it has written so far, to tell whether that goes on. The time is rounded to a
 * hundredth of a second, as Linux gives it, since one that only looks at the clock now and then does not work.
 */
export function workOnMac(pid: number): string {
  const usage = new Uint8Array(RUSAGE.bytes);
  if ((calls ??= load()).proc_pid_rusage(pid, RUSAGE.version, usage) !== 0) return '';
  const numbers = new DataView(usage.buffer);
  const time = numbers.getBigUint64(RUSAGE.userTime, true) + numbers.getBigUint64(RUSAGE.systemTime, true);
  return `${time / TICKS_IN_A_HUNDREDTH} ${numbers.getBigUint64(RUSAGE.written, true)}`;
}
