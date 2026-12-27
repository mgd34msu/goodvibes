import { unrefTimer } from '@goodvibes/contracts';

/**
 * The time limit of a script. It stands still while a tool works that the script has called: that can be a long build, or a
 * call that waits for the user's approval.
 */
export class ScriptClock {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private startedAt = 0;
  private callsRunning = 0;

  constructor(private leftMs: number, private readonly onEnd: () => void) {
    this.run();
  }

  private run(): void {
    this.startedAt = performance.now();
    this.timer = setTimeout(this.onEnd, Math.max(1, this.leftMs));
    unrefTimer(this.timer);
  }

  callStarted(): void {
    this.callsRunning += 1;
    if (this.callsRunning > 1 || this.timer === undefined) return;
    clearTimeout(this.timer);
    this.leftMs -= performance.now() - this.startedAt;
  }

  callEnded(): void {
    this.callsRunning -= 1;
    if (this.callsRunning === 0 && this.timer !== undefined) this.run();
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}
