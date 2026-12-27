import { afterAwake, awakeTime } from '@goodvibes/sandbox';

/** A shorter sleep makes no difference to a script. */
const SLEEP_MS = 1_000;

/**
 * The time limit of a script. It stands still while the computer sleeps, and while a tool works that the script has called:
 * that can be a long build, or a call that waits for the user's approval. The script counts its time itself and says it with
 * each call: when many of them run at once, it takes a while until a call gets here.
 */
export class ScriptClock {
  private callOff: (() => void) | undefined;
  private callsRunning = 0;
  /** How long the script had run when it last said so. */
  private saidMs = 0;
  /** By how much `performance.now` was ahead then because of the time the computer has slept. */
  private asleepMs: number;
  /** When it said so, or got an answer after that. */
  private sinceMs = awakeTime();

  constructor(private leftMs: number, private readonly onEnd: () => void) {
    this.asleepMs = performance.now() - this.sinceMs;
    this.run();
  }

  private run(): void {
    this.callOff = afterAwake(this.leftMs, this.onEnd);
  }

  /** `ranMs` is how long the script has run, as it says itself: it may have counted a sleep with it. Gives how long it still may run. */
  hasRun(ranMs: number): number {
    const now = awakeTime();
    const asleepMs = performance.now() - now;
    const countedMs = ranMs - this.saidMs;
    this.leftMs -= asleepMs - this.asleepMs > SLEEP_MS ? Math.min(countedMs, now - this.sinceMs) : countedMs;
    this.saidMs = ranMs;
    this.asleepMs = asleepMs;
    this.sinceMs = now;
    return this.leftMs;
  }

  /** `ranMs` as above, until the script made the call. */
  callStarted(ranMs: number): void {
    this.hasRun(ranMs);
    this.callsRunning += 1;
    this.callOff?.();
  }

  callEnded(): void {
    this.callsRunning -= 1;
    this.sinceMs = awakeTime();
    if (this.callsRunning === 0 && this.callOff !== undefined) this.run();
  }

  stop(): void {
    this.callOff?.();
    this.callOff = undefined;
  }
}
