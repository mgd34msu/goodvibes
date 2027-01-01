/**
 * Some services and many servers on a computer of one's own leave what a model thinks in the answer, as a block between
 * `<think>` and `</think>` that the answer begins with. Here the two are taken apart while the answer comes in.
 */
const BEGIN = '<think>';
const END = '</think>';

export interface SplitText {
  readonly thinking: string;
  readonly text: string;
}

/** From where on the end of a text could be the beginning of a tag, or the empty space before one. */
function heldFrom(text: string, tag: string): number {
  let from = text.length;
  for (let length = Math.min(tag.length - 1, text.length); length > 0; length--) {
    if (text.endsWith(tag.slice(0, length))) {
      from = text.length - length;
      break;
    }
  }
  return text.slice(0, from).trimEnd().length;
}

export class ThinkingInText {
  #where: 'before' | 'in the block' | 'after it' | 'in the answer' = 'before';
  /** What came and isn't given on yet. */
  #held = '';
  #thought = '';
  /** The block as it came, with the empty space around it. */
  #block = '';

  take(piece: string): SplitText {
    if (this.#where === 'in the answer') return { thinking: '', text: piece };
    this.#held += piece;
    let thinking = '';
    if (this.#where === 'before') {
      const said = this.#held.trimStart();
      if (!said.startsWith(BEGIN)) return BEGIN.startsWith(said) ? { thinking, text: '' } : { thinking, text: this.#answer() };
      this.#where = 'in the block';
      this.#pass(this.#held.length - said.length + BEGIN.length);
    }
    if (this.#where === 'in the block') {
      if (!this.#thought) this.#pass(this.#held.length - this.#held.trimStart().length);
      const end = this.#held.indexOf(END);
      const upTo = end < 0 ? heldFrom(this.#held, END) : this.#held.slice(0, end).trimEnd().length;
      thinking = this.#held.slice(0, upTo);
      this.#thought += thinking;
      this.#pass(upTo);
      if (end < 0) return { thinking, text: '' };
      this.#pass(end - upTo + END.length);
      this.#where = 'after it';
    }
    this.#pass(this.#held.length - this.#held.trimStart().length);
    return { thinking, text: this.#held ? this.#answer() : '' };
  }

  /** What is left at the end. A block that was never closed is the answer where there is no other. */
  rest({ isAll }: { readonly isAll: boolean }): SplitText {
    const held = this.#held;
    this.#held = '';
    if (this.#where !== 'in the block') return { thinking: '', text: held };
    return { thinking: held, text: isAll ? `${this.#thought}${held}`.trim() : '' };
  }

  /** The block that has to stand before the answer again when it goes back. */
  get block(): string {
    return this.#where === 'after it' || this.#where === 'in the answer' ? this.#block : '';
  }

  #pass(length: number): void {
    this.#block += this.#held.slice(0, length);
    this.#held = this.#held.slice(length);
  }

  #answer(): string {
    const text = this.#held;
    this.#held = '';
    this.#where = 'in the answer';
    return text;
  }
}
