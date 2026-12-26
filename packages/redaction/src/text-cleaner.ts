import { openEscapeIn, stripAnsiSequences } from './ansi.ts';
import { HIDDEN, Identity } from './identity.ts';
import type { ExportRedactionContext } from './index.ts';
import { applySpans } from './spans.ts';

const endsInHalf = (text: string): boolean => (text.charCodeAt(text.length - 1) & 0xfc00) === 0xd800;

/**
 * Takes who the owner is out of a text that is still being written, piece by piece. All pieces together give what
 * `redactExportText` makes of the whole text, only without colours and other escape sequences. The end of a piece is held
 * back as long as it may be the beginning of something that is hidden, and no longer.
 */
export class TextCleaner {
  private held = '';
  /** The beginning of an escape sequence, after that. */
  private escape = '';
  /** What stands in front of both: the character given out last. */
  private before = '';
  private hides = false;

  /** As it was written, the end that has not been given out yet. */
  get heldBack(): string {
    return this.held + this.escape;
  }

  /** Whether something was hidden so far. */
  get hasHidden(): boolean {
    return this.hides;
  }

  copy(): TextCleaner {
    const copy = new TextCleaner();
    copy.held = this.held;
    copy.escape = this.escape;
    copy.before = this.before;
    copy.hides = this.hides;
    return copy;
  }

  next(piece: string, context: ExportRedactionContext): string {
    const written = this.escape + piece;
    const open = openEscapeIn(written);
    this.escape = written.slice(open);
    this.held += stripAnsiSequences(written.slice(0, open));
    const identity = Identity.of(context);
    let given = '';
    while (true) {
      const text = this.before + this.held;
      const whole = this.held && endsInHalf(text) ? text.slice(0, -1) : text;
      const { out, hasHidden } = this.giveOut(text, identity.settledIn(whole, this.before.length), identity);
      given += out;
      // Nothing can begin in what is hidden now, so more may be settled.
      if (!hasHidden) return given;
    }
  }

  /** What is still held back, once it does not go on. */
  rest(context: ExportRedactionContext): string {
    const text = this.before + this.held + stripAnsiSequences(this.escape);
    this.escape = '';
    return this.giveOut(text, text.length, Identity.of(context)).out;
  }

  private giveOut(text: string, end: number, identity: Identity): { readonly out: string; readonly hasHidden: boolean } {
    const from = this.before.length;
    this.held = text.slice(end);
    if (end === from) return { out: '', hasHidden: false };
    // Whether the last word is hidden may be decided by what follows it.
    const spans = identity.find(text, from).filter((span) => span.end <= end);
    if (spans.length > 0) this.hides = true;
    this.before = spans.at(-1)?.end === end ? HIDDEN : text.slice(end - (endsInHalf(text.slice(0, end - 1)) ? 2 : 1), end);
    return { out: applySpans(text.slice(0, end), spans).slice(from), hasHidden: spans.length > 0 };
  }
}
