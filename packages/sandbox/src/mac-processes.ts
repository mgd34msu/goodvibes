/** What macOS tells about a process through its library only. `ps` gives 0 as the session of every process, and names a program as it was called. */
import { dlopen, FFIType } from 'bun:ffi';

/** `PROC_PIDPATHINFO_MAXSIZE`; it takes no larger one. */
const MAX_PATH_BYTES = 4096;

function load() {
  return dlopen('/usr/lib/libSystem.B.dylib', {
    getsid: { args: [FFIType.i32], returns: FFIType.i32 },
    proc_pidpath: { args: [FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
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
