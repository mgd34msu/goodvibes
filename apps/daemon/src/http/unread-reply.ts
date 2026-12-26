/** How much of a text goes out as one part at most, and how much of it is kept beside the reply itself. */
const PART_CHARS = 65_536;

/** Where to cut a part: after its last space or line end, so that no word is cut in two, as a password in it would be. */
function cutOf(part: string): number {
  const afterSpace = Math.max(part.lastIndexOf(' '), part.lastIndexOf('\n')) + 1;
  if (afterSpace > 0) return afterSpace;
  const last = part.charCodeAt(part.length - 1);
  // Not between the two halves of a character.
  return last >= 0xd800 && last < 0xdc00 ? part.length - 1 : part.length;
}

/**
 * What a program has not read yet of the reply it asked for, which may be written faster than it reads. The text is not
 * collected here: only how far it was handed over is kept, and the rest is taken from the reply when the program reads on.
 */
export class UnreadReply<Line> {
  private handedOver = 0;
  private length = 0;
  private whole: () => string = () => '';
  /**
   * The text not handed over, while that is little. Most programs read as fast as the reply is written, and to cut each
   * piece out of the whole text would copy that each time.
   */
  private newest: string | undefined = '';
  /** What else is to be said, each after the text that was there before it. */
  private lines: { readonly after: number; readonly line: Line }[] = [];

  get isEmpty(): boolean {
    return this.handedOver === this.length && this.lines.length === 0;
  }

  /** The reply has got longer by a piece. `whole` gives all of it. */
  addText(piece: string, whole: () => string): void {
    this.whole = whole;
    this.length += piece.length;
    if (this.newest !== undefined) this.newest += piece;
    if (this.length - this.handedOver > PART_CHARS) this.newest = undefined;
  }

  addLine(line: Line): void {
    this.lines.push({ after: this.length, line });
  }

  take(): { readonly text: string } | { readonly line: Line } | undefined {
    const [next] = this.lines;
    if (next && next.after <= this.handedOver) {
      this.lines.shift();
      return { line: next.line };
    }
    const end = next?.after ?? this.length;
    if (end === this.handedOver) return undefined;
    const upTo = Math.min(end, this.handedOver + PART_CHARS);
    const part = this.newest?.slice(0, upTo - this.handedOver) ?? this.whole().slice(this.handedOver, upTo);
    const text = upTo < end ? part.slice(0, cutOf(part)) : part;
    this.handedOver += text.length;
    this.newest = this.handedOver === this.length ? '' : this.newest?.slice(text.length);
    return { text };
  }

  clear(): void {
    this.lines = [];
    this.handedOver = this.length;
    this.whole = () => '';
    this.newest = '';
  }
}
