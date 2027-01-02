/**
 * What a terminal has put out, for whoever opens it later. The newest part is kept as it came. What is older goes into a screen
 * that is kept beside it, so that nothing of what can still be seen is missing, nor what a program said only once at its start.
 */
import { TerminalScreen } from './terminal-screen.ts';

/** So much is kept as it came, and as much again of the lines above the screen. */
const KEPT_CHARS = 128 * 1024;
/** Not after every line. */
const OVER_CHARS = 32 * 1024;

export class TerminalOutput {
  /** The newest part. */
  text = '';
  /** How much there was in all. */
  totalChars = 0;
  private screen: TerminalScreen | undefined;
  /** The sizes it got, with how much there was by then. */
  private sizes: { readonly after: number; readonly cols: number; readonly rows: number }[] = [];

  /** @param breaksAtEnd a new line begins at the left by itself, as without a real terminal */
  constructor(private firstSize: { readonly cols: number; readonly rows: number }, private readonly breaksAtEnd: boolean) {}

  /** Takes what `stripDangerousTerminalEscapesStreaming` has let through. */
  add(chunk: string): void {
    this.text += chunk;
    this.totalChars += chunk.length;
    if (this.text.length > KEPT_CHARS + OVER_CHARS) this.putAway();
  }

  resize(cols: number, rows: number): void {
    if (this.totalChars === 0) {
      this.firstSize = { cols, rows };
      return;
    }
    if (this.sizes.at(-1)?.after === this.totalChars) this.sizes.pop();
    this.sizes.push({ after: this.totalChars, cols, rows });
  }

  /** What an empty terminal has to be given to show the same. */
  replay(): string {
    return `${this.screen?.text() ?? ''}${this.text}`;
  }

  private putAway(): void {
    const { text } = this;
    const before = this.totalChars - text.length;
    const upTo = text.length - KEPT_CHARS;
    const screen = this.screen ??= new TerminalScreen(this.firstSize, KEPT_CHARS, this.breaksAtEnd);
    let done = 0;
    const take = (end: number): void => { if (end > done) done += screen.take(text.slice(done, end)); };
    for (let size = this.sizes[0]; size && size.after - before <= upTo; size = this.sizes[0]) {
      take(size.after - before);
      screen.resize(size.cols, size.rows);
      this.sizes.shift();
    }
    take(upTo);
    // "The last character so many times more" has to come right after that one.
    const again = /^\x1b\[\d*b/.exec(text.slice(done, done + 16));
    if (again) take(done + again[0].length);
    this.text = text.slice(done);
  }
}
