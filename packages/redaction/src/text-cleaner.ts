import { openEscapeIn, stripAnsiSequences } from './ansi.ts';
import { endToKeep, HIDDEN, Identity, type Breaks } from './identity.ts';
import type { ExportRedactionContext } from './index.ts';
import { applySpans, placeAfterSpans } from './spans.ts';

const endsInHalf = (text: string): boolean => (text.charCodeAt(text.length - 1) & 0xfc00) === 0xd800;

/** A place in a text, counted in what a `TextCleaner` gives out. */
export interface CleanedPlace {
  /** Is there as soon as all that stands in front of the place was given out. When something hidden goes over it, it is behind that. */
  at?: number;
}

/**
 * Takes who the owner is out of a text that is still being written, piece by piece. All pieces together give what
 * `redactExportText` makes of the whole text, only without colours and other escape sequences. The end of a piece is held
 * back as long as it may be the beginning of something that is hidden, and no longer.
 */
export class TextCleaner {
  private held = '';
  /** The beginning of an escape sequence, after that. */
  private escape = '';
  /** What stands in front of both: the end of what was given out, as much as counts for what comes next. */
  private before = '';
  private hides = false;
  private givenChars = 0;
  /** The places that are not known yet, with how much of what is held back stands in front of each. */
  private openPlaces: readonly { readonly place: CleanedPlace; readonly inFront: number }[] = [];

  /** As it was written, the end that has not been given out yet. */
  get heldBack(): string {
    return this.held + this.escape;
  }

  /** Whether something was hidden so far. */
  get hasHidden(): boolean {
    return this.hides;
  }

  /** The place between what has come so far and what comes next. Both are shown apart, so a word ends here. */
  placeHere(): CleanedPlace {
    if (!this.held) {
      this.before = HIDDEN;
      return { at: this.givenChars };
    }
    const last = this.openPlaces.at(-1);
    if (last?.inFront === this.held.length) return last.place;
    const place: CleanedPlace = {};
    this.openPlaces = [...this.openPlaces, { place, inFront: this.held.length }];
    return place;
  }

  /** Goes on from here on its own with the same text. A place that is not known yet is known as soon as one of both comes there. */
  copy(): TextCleaner {
    const copy = new TextCleaner();
    copy.held = this.held;
    copy.escape = this.escape;
    copy.before = this.before;
    copy.hides = this.hides;
    copy.givenChars = this.givenChars;
    copy.openPlaces = this.openPlaces;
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
      const { out, hasHidden } = this.giveOut(text, identity.settledIn(whole, this.before.length, this.breaks()), identity);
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

  /** Where in `before` and what is held back the places are that are not known yet. */
  private breaks(): Breaks {
    return new Set(this.openPlaces.map(({ inFront }) => this.before.length + inFront));
  }

  private giveOut(text: string, end: number, identity: Identity): { readonly out: string; readonly hasHidden: boolean } {
    const from = this.before.length;
    const breaks = this.breaks();
    this.held = text.slice(end);
    if (end === from) return { out: '', hasHidden: false };
    // Whether the last word is hidden may be decided by what follows it.
    const spans = identity.find(text, from, breaks).filter((span) => span.end <= end);
    if (spans.length > 0) this.hides = true;
    const lastHidden = spans.at(-1);
    this.before = endToKeep(text, end, lastHidden ? new Set([...breaks, lastHidden.end]) : breaks);
    const out = applySpans(text.slice(0, end), spans).slice(from);
    if (this.openPlaces.length > 0) {
      const passed = end - from;
      for (const { place, inFront } of this.openPlaces) {
        if (inFront <= passed) place.at = this.givenChars + placeAfterSpans(from + inFront, spans) - from;
      }
      this.openPlaces = this.openPlaces.flatMap(({ place, inFront }) => (inFront > passed ? [{ place, inFront: inFront - passed }] : []));
    }
    this.givenChars += out.length;
    return { out, hasHidden: spans.length > 0 };
  }
}
