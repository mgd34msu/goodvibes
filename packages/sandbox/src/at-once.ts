import { availableParallelism } from 'node:os';

/** Then nobody is at work, or no longer with as many commands at the same time. */
export const NOT_NEEDED_AFTER_MS = 5 * 60_000;

/** How many commands have lately run at the same time, to have as much ready for the next ones. */
export class MostAtOnce {
  private count = 0;
  private at = 0;

  /** For every new one, with how many run now. */
  note(count: number): void {
    const now = Date.now();
    if (count < this.count && now - this.at <= NOT_NEEDED_AFTER_MS) return;
    this.count = count;
    this.at = now;
  }

  /** More than there are processors would not be done any sooner. */
  get lately(): number {
    return Math.min(this.count, availableParallelism());
  }
}
