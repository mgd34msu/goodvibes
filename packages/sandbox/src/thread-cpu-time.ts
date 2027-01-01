import { dlopen, FFIType } from 'bun:ffi';
import { unrefTimer } from '@goodvibes/contracts';
import { LIBRARIES } from './connection-checks.ts';

const isMac = process.platform === 'darwin';
/** CLOCK_THREAD_CPUTIME_ID */
const THREAD_CLOCK = isMac ? 16 : 3;
/** CLOCK_UPTIME_RAW on macOS, CLOCK_MONOTONIC on Linux */
const AWAKE_CLOCK = isMac ? 8 : 1;

function openClock(id: number): () => number {
  for (const library of process.platform === 'win32' ? [] : LIBRARIES) {
    try {
      const { clock_gettime: readClock } = dlopen(library, {
        clock_gettime: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
      }).symbols;
      const time = new BigInt64Array(2);
      if (readClock(id, time) !== 0) continue;
      return () => {
        readClock(id, time);
        return Number(time[0]) * 1e3 + Number(time[1]) / 1e6;
      };
    } catch {
      // Not the library of this system.
    }
  }
  return () => performance.now();
}

let threadClock: (() => number) | undefined;
let awakeClock: (() => number) | undefined;

/**
 * For how many milliseconds this thread has computed, to compare with a later answer. The time it waits, also for a busy
 * computer, isn't in it. Where the system doesn't tell, all time counts.
 */
export function computingTime(): number {
  threadClock ??= openClock(THREAD_CLOCK);
  return threadClock();
}

/**
 * A time in milliseconds, to compare with a later answer. It stands still while the computer sleeps. `performance.now` goes
 * on then on Linux, and Bun's timers do on Macs and on many computers with Linux. Where the system doesn't tell, all time counts.
 */
export function awakeTime(): number {
  awakeClock ??= openClock(AWAKE_CLOCK);
  return awakeClock();
}

/** The longest time a timer takes. */
const LONGEST_TIMER_MS = 2 ** 31 - 1;

/** Calls `onEnd` once the computer was awake for so many milliseconds. What it gives back calls that off. */
export function afterAwake(ms: number, onEnd: () => void): () => void {
  const end = awakeTime() + ms;
  let timer: ReturnType<typeof setTimeout>;
  const wait = (leftMs: number): void => {
    timer = setTimeout(() => {
      const stillLeftMs = end - awakeTime();
      if (stillLeftMs > 0) wait(stillLeftMs);
      else onEnd();
    }, Math.min(Math.max(1, Math.ceil(leftMs)), LONGEST_TIMER_MS));
    unrefTimer(timer);
  };
  wait(ms);
  return () => clearTimeout(timer);
}
