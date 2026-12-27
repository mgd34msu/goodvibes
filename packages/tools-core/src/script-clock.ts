import { afterAwake } from '@goodvibes/sandbox';

/**
 * The time limit of a script. It stands still while the computer sleeps, and while a tool works that the script has called:
 * that can be a long build, or a call that waits for the user's approval. The script counts its time itself and says it with
 * each call: when many of them run at once, it takes a while until a call gets here.
 */
export class ScriptClock {
  private pause: (() => void) | undefined;
  private callsRunning = 0;

  constructor(private leftMs: number, private readonly onEnd: () => void) {
    this.run();
  }

  private run(): void {
    this.pause = afterAwake(this.leftMs, this.onEnd);
  }

  /** `leftMs` is what the script had left when it made the call. */
  callStarted(leftMs: number): void {
    this.callsRunning += 1;
    this.leftMs = leftMs;
    this.pause?.();
  }

  callEnded(): void {
    this.callsRunning -= 1;
    if (this.callsRunning === 0 && this.pause !== undefined) this.run();
  }

  stop(): void {
    this.pause?.();
    this.pause = undefined;
  }
}
