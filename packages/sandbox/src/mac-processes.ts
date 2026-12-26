/** What macOS tells about a process through its library only. `ps` gives 0 as the session of every process, and names a program as it was called. */
import { dlopen, FFIType } from 'bun:ffi';

/** `PROC_PIDPATHINFO_MAXSIZE`; it takes no larger one. */
const MAX_PATH_BYTES = 4096;
/** `PROC_PGRP_ONLY` and `PROC_PPID_ONLY` */
const [OF_A_GROUP, OF_A_PARENT] = [2, 6];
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

function list(of: number, number: number): readonly number[] {
  const pids = new Int32Array(1024);
  const bytes = (calls ??= load()).proc_listpids(of, number, pids, pids.byteLength);
  return [...pids.subarray(0, Math.max(0, bytes) / pids.BYTES_PER_ELEMENT)].filter((pid) => pid > 0);
}

/** The processes of a process group. */
export const groupOnMac = (group: number): readonly number[] => list(OF_A_GROUP, group);

/** Those a process has started, as long as it runs. */
export const childrenOnMac = (parent: number): readonly number[] => list(OF_A_PARENT, parent);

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
