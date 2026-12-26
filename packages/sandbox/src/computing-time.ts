import { dlopen, FFIType } from 'bun:ffi';
import { LIBRARIES } from './connection-checks.ts';

/** CLOCK_THREAD_CPUTIME_ID */
const THREAD_CLOCK = process.platform === 'darwin' ? 16 : 3;

let clock: (() => number) | undefined;

function threadClock(): () => number {
  for (const library of process.platform === 'win32' ? [] : LIBRARIES) {
    try {
      const { clock_gettime: readClock } = dlopen(library, {
        clock_gettime: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
      }).symbols;
      const time = new BigInt64Array(2);
      if (readClock(THREAD_CLOCK, time) !== 0) continue;
      return () => {
        readClock(THREAD_CLOCK, time);
        return Number(time[0]) * 1e3 + Number(time[1]) / 1e6;
      };
    } catch {
      // Not the library of this system.
    }
  }
  return () => performance.now();
}

/**
 * For how many milliseconds this thread has computed, to compare with a later answer. The time it waits, also for a busy
 * computer, isn't in it. Where the system doesn't tell, all time counts.
 */
export function computingTime(): number {
  clock ??= threadClock();
  return clock();
}
