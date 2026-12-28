import { dlopen, FFIType, read } from 'bun:ffi';
import { LIBRARIES } from './connection-checks.ts';

/** `F_SETSIG` and `F_SETLEASE`. */
const [SIGNAL_WITH, LEASE] = [10, 1024];
/** `F_WRLCK` and `F_UNLCK`. */
const [ALONE, OVER] = [1, 2];
/** The system tells when another program comes. This signal, `SIGURG`, does nothing, but the usual one would end GoodVibes. */
const TOLD_BY = 23;
/** `EAGAIN` */
const IS_OPEN = 11;

function load() {
  if (process.platform !== 'linux') return null;
  for (const library of LIBRARIES) {
    try {
      return dlopen(library, {
        fcntl: { args: [FFIType.i32, FFIType.i32, FFIType.i64], returns: FFIType.i32 },
        __errno_location: { args: [], returns: FFIType.ptr },
      }).symbols;
    } catch {
      // Not the library of this system.
    }
  }
  return null;
}

let calls: ReturnType<typeof load> | undefined;

/**
 * Lets every other program that opens the file wait until `use` is done, so that has to be over at once. `open`, without calling
 * it: another program has the file open. Undefined where the system can't do this: only Linux can, and not on every drive.
 */
export function whileUnopened<T>(file: number, use: () => T): T | 'open' | undefined {
  if (calls === undefined) calls = load();
  if (!calls || calls.fcntl(file, SIGNAL_WITH, TOLD_BY) !== 0) return undefined;
  if (calls.fcntl(file, LEASE, ALONE) !== 0) {
    const place = calls.__errno_location();
    return place && read.i32(place, 0) === IS_OPEN ? 'open' : undefined;
  }
  try {
    return use();
  } finally {
    calls.fcntl(file, LEASE, OVER);
  }
}
