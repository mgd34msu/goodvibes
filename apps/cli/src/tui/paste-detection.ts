import { PASTE_FLOOD_WINDOW_MS } from './composer.ts';
import { PASTE_START } from './key-input-buffer.ts';

/** Whether what came in one go has a line break with more text after it. */
export const hasLinesTogether = (typed: string): boolean => /[\r\n][^\x00-\x08\x0a-\x1f\x7f]/.test(typed);

/** Nobody types as much in one go. Mouse moves can come like that, but as escape sequences. */
export const isMoreThanTyped = (typed: string): boolean => typed.length >= 1_000 && !typed.includes('\x1b');

/**
 * Tells a paste in a terminal that doesn't mark it: lines that come together are one. A long one comes in pieces right after each
 * other, so it is over when something else is typed or nothing has come for `PASTE_FLOOD_WINDOW_MS`.
 */
export class UnmarkedPastes {
  /** Whether this terminal marks its pastes. One that marks one marks all of them. */
  hasMarks = false;
  private pastedAt = -Infinity;

  /** Whether what came in one go is a paste without marks, or a piece of one. */
  isPaste(typed: string): boolean {
    this.hasMarks ||= typed.includes(PASTE_START);
    if (this.hasMarks) return false;
    const isMoreOfIt = performance.now() - this.pastedAt < PASTE_FLOOD_WINDOW_MS && /[\r\n]/.test(typed);
    if (!isMoreOfIt && !hasLinesTogether(typed) && !isMoreThanTyped(typed)) return false;
    this.pastedAt = performance.now();
    return true;
  }
}
