/* Whether a program gets on with what it does, however long that takes. */
import { readFileSync } from 'node:fs';

/** A program that has not got on for so long hangs. */
export const STUCK_AFTER_MS = 10 * 60_000;

/** The part of the time that a program at work uses the processor at the very least, also when it waits for a slow disk. One that hangs still wakes up now and then. */
const WORKING_SHARE = 1 / 600;

/** A program at work reads or writes far more than this meanwhile. One that only computes goes round in circles. */
const WORKING_BYTES = 1024 * 1024;

/** What a process has read and written so far, also from and to memory. Only Linux tells. */
export function bytesMoved(pid: number): number | undefined {
  try {
    const said = readFileSync(`/proc/${pid}/io`, 'latin1');
    const moved = Number(/^rchar: (\d+)$/m.exec(said)?.[1]) + Number(/^wchar: (\d+)$/m.exec(said)?.[1]);
    return Number.isFinite(moved) ? moved : undefined;
  } catch {
    return undefined;
  }
}

/** Follows one program by what it has used so far. */
export class Progress {
  /** The time from one look to the next. */
  readonly lookEveryMs: number;
  private used = 0;
  private moved = 0;
  private since = performance.now();
  private lastLook = this.since;

  constructor(private readonly stuckAfterMs: number) {
    this.lookEveryMs = stuckAfterMs / 20;
  }

  /** To be asked every `lookEveryMs`, with the processor time and the bytes of the whole program. */
  isStuck(processorMs: number, bytes: number | undefined): boolean {
    const now = performance.now();
    // The computer slept, or this program was held. Nobody knows what the other one could have done meanwhile.
    const isLate = now - this.lastLook > 2 * this.lookEveryMs;
    this.lastLook = now;
    const hasComputed = processorMs - this.used >= this.stuckAfterMs * WORKING_SHARE;
    const hasMoved = bytes === undefined || bytes - this.moved >= WORKING_BYTES;
    if (!isLate && (!hasComputed || !hasMoved)) return now - this.since >= this.stuckAfterMs;
    this.used = processorMs;
    this.moved = bytes ?? 0;
    this.since = now;
    return false;
  }
}
