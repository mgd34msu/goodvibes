/** Stands between the beginning of an answer that broke off and the whole one. */
export const ANSWER_BEGINS_ANEW = 'The answer broke off here and begins anew:';

export interface GivenPiece {
  readonly text: string;
  /** The text is an answer from its beginning, and another one than what was given before. */
  readonly isAnew: boolean;
}

const NOTHING: GivenPiece = { text: '', isAnew: false };

/**
 * The text of an answer for whoever can't take back what was given, such as a terminal, a stream or a voice. When the model
 * is lost in the middle of its answer, the reply begins anew. While that says the same once more nothing is given, so an
 * answer in the same words just goes on.
 */
export class GivenText {
  private given = '';
  /** So much of the answer that has begun anew is the same as what was given. */
  private same: number | undefined;

  /** Where the next piece belongs in the answer. */
  get end(): number {
    return this.same ?? this.given.length;
  }

  beginsAnew(): void {
    if (this.given) this.same = 0;
  }

  /** What is to be given of the next piece. */
  next(piece: string): GivenPiece {
    const { given, same } = this;
    if (same === undefined) {
      this.given += piece;
      return { text: piece, isAnew: false };
    }
    const before = given.slice(same, same + piece.length);
    if (!piece.startsWith(before)) return this.anew(given.slice(0, same) + piece);
    if (before.length === piece.length) {
      this.same = same + piece.length;
      return NOTHING;
    }
    this.same = undefined;
    const text = piece.slice(before.length);
    this.given += text;
    return { text, isAnew: false };
  }

  /** What is still to be given when `whole` is all of it so far. `mayBeAnother` when nobody has told whether it has begun anew. */
  rest(whole: string, mayBeAnother = false): GivenPiece {
    const { given, same } = this;
    if (whole.startsWith(given)) {
      this.given = whole;
      this.same = undefined;
      return { text: whole.slice(given.length), isAnew: false };
    }
    if (same === undefined && (!mayBeAnother || given.startsWith(whole.trimEnd()))) return NOTHING;
    return whole.trimEnd() === given.trimEnd() ? NOTHING : this.anew(whole);
  }

  private anew(text: string): GivenPiece {
    this.given = text;
    this.same = undefined;
    return { text, isAnew: true };
  }
}
