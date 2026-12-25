/** The time limit of a turn. It does not run while OpenCode waits for the user's answer. */
import { unrefTimer } from '@goodvibes/contracts';

export class OpenCodeTurnClock {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private onExpire: (() => void) | undefined;
  private remainingMs = 0;
  private startedAt = 0;
  private waiting = 0;
  /** Which turn is timed, so an answer that comes after its turn changes nothing. */
  private turn = 0;

  start(limitMs: number, onExpire: () => void): void {
    this.stop();
    this.remainingMs = limitMs;
    this.onExpire = onExpire;
    this.run();
  }

  stop(): void {
    this.pause();
    this.onExpire = undefined;
    this.waiting = 0;
    this.turn += 1;
  }

  async whileWaiting<T>(answer: () => Promise<T>): Promise<T> {
    const turn = this.turn;
    if (this.waiting === 0 && this.timer) {
      this.remainingMs = Math.max(0, this.remainingMs - (Date.now() - this.startedAt));
      this.pause();
    }
    this.waiting += 1;
    try {
      return await answer();
    } finally {
      if (turn === this.turn) {
        this.waiting -= 1;
        if (this.waiting === 0) this.run();
      }
    }
  }

  private run(): void {
    if (!this.onExpire) return;
    this.startedAt = Date.now();
    this.timer = setTimeout(this.onExpire, this.remainingMs);
    unrefTimer(this.timer);
  }

  private pause(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
