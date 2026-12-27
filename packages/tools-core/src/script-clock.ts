import { unrefTimer } from '@goodvibes/contracts';

/**
 * The time limit of a script. It stands still while a tool works that the script has called: that can be a long build, or a
 * call that waits for the user's approval. The script counts its time itself and says it with each call: when many of them
 * run at once, it takes a while until a call gets here.
 */
export class ScriptClock {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private callsRunning = 0;

  constructor(private leftMs: number, private readonly onEnd: () => void) {
    this.run();
  }

  private run(): void {
    this.timer = setTimeout(this.onEnd, Math.max(1, this.leftMs));
    unrefTimer(this.timer);
  }

  /** `leftMs` is what the script had left when it made the call. */
  callStarted(leftMs: number): void {
    this.callsRunning += 1;
    this.leftMs = leftMs;
    clearTimeout(this.timer);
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
