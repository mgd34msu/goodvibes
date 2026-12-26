/**
 * One key press does one thing. What has just come to stand under a key, such as the next question after one was
 * answered, isn't decided by that key while it is still held down, or before anybody could have looked at it.
 */
import { unrefTimer } from '@goodvibes/contracts';

/** What came up less than this ago has not been read yet. */
export const JUST_SHOWN_MS = 600;
/** For what asks for the same key a second time: that press is meant, but not when it comes with the first. */
export const PRESS_AGAIN_MS = 250;
/** A key that is held down comes again sooner than this. A terminal doesn't tell it from one that is pressed again. */
const REPEATS_WITHIN_MS = 150;
/** Mostly much sooner. Nobody presses a key twice within less than this. */
const PRESSES_APART_MS = 80;

export class OnePress {
  private key: string | undefined;
  private at = -Infinity;
  /** Set once the last key has done its one thing. */
  private countsFrom: number | undefined;
  /** The key came again after a while, as it does when it is held down. */
  private isMaybeHeld = false;
  private waiting: { readonly timer: ReturnType<typeof setTimeout>; readonly run: () => void } | undefined;

  /** Another window, or none, came up. What was pressed to get there does nothing in it as well; Esc goes on leaving. */
  enter(): void {
    if (this.key !== 'escape') this.spend(PRESS_AGAIN_MS);
  }

  /**
   * The key that is being handled has decided something, or something to decide stands under it now: it counts again only
   * after `quietMs`, and not while it is held down. What it returns says the same once more, for when the next thing to
   * decide comes up later.
   */
  spend(quietMs = JUST_SHOWN_MS): () => void {
    const { key } = this;
    const again = (): void => {
      if (this.key === key) this.countsFrom = Math.max(this.countsFrom ?? 0, Date.now() + quietMs);
    };
    again();
    return again;
  }

  /** Whether this key was the last one and has done its one thing. */
  isSpent(key: string): boolean {
    return key === this.key && this.countsFrom !== undefined;
  }

  /**
   * Whether a key press counts. Where only a moment tells whether the key is held down, it doesn't at first, and
   * `later` runs when it turns out to be a press of its own.
   */
  admits(key: string, later: () => void): boolean {
    if (key !== this.key) {
      this.begin(key);
      return true;
    }
    this.stopWaiting();
    const now = Date.now();
    const gap = now - this.at;
    this.at = now;
    if (this.countsFrom === undefined) return true;
    const isTooSoon = now < this.countsFrom;
    if (gap < REPEATS_WITHIN_MS && !this.isMaybeHeld && !isTooSoon) {
      this.countsFrom = undefined;
      return true;
    }
    this.isMaybeHeld = true;
    if (gap < PRESSES_APART_MS || isTooSoon) return false;
    const run = (): void => {
      this.waiting = undefined;
      if (Date.now() < (this.countsFrom ?? 0)) return;
      this.countsFrom = undefined;
      this.isMaybeHeld = false;
      later();
    };
    const timer = setTimeout(run, REPEATS_WITHIN_MS);
    unrefTimer(timer);
    this.waiting = { timer, run };
    return false;
  }

  /** Another key, or one that only types: it counts at once and as often as it comes. A press that was still waiting goes first. */
  begin(key: string): void {
    const { waiting } = this;
    this.stopWaiting();
    waiting?.run();
    this.key = key;
    this.at = Date.now();
    this.countsFrom = undefined;
    this.isMaybeHeld = false;
  }

  /** The same for a click, which nobody holds down: another one there right after belongs to the first. */
  admitsClick(place: string): boolean {
    if (place === this.key && Date.now() < (this.countsFrom ?? 0)) return false;
    this.begin(place);
    return true;
  }

  stopWaiting(): void {
    if (this.waiting) clearTimeout(this.waiting.timer);
    this.waiting = undefined;
  }
}
