import type { Interface } from 'node:readline';
import { foldPaste, PASTE_FLOOD_WINDOW_MS, PASTE_INACTIVITY_TIMEOUT_MS, unfoldPastes, type PasteBlock } from '../tui/composer.ts';
import { PASTE_START, TERM_PASTE_DISABLE, TERM_PASTE_ENABLE, type TypingStdin } from '../tui/typed-ahead.ts';

/** Whether what came in one go has a line break with more text after it. */
const hasLinesTogether = (typed: string): boolean => /[\r\n][^\x00-\x08\x0a-\x1f\x7f]/.test(typed);

interface TypedKey {
  readonly name?: string | undefined;
  readonly sequence?: string | undefined;
}

/** Readline's own methods for a line that is being written, which its types leave out. */
interface LineEditor {
  _writeToOutput(text: string): void;
  _ttyWrite(text: string | undefined, key: TypedKey | undefined): void;
  _insertString(text: string): void;
  line: string;
  cursor: number;
  /** How many rows the line has above the cursor. */
  prevRows?: number;
}

export function isLineEditor(rl: object): rl is LineEditor {
  return ['_writeToOutput', '_ttyWrite', '_insertString'].every((name) => name in rl);
}

/** Keeps a paste in the line that is being written in `--inline`, until Enter sends it. Readline alone sends each line of it. */
export class PastesInLine {
  private readonly blocks = new Map<string, PasteBlock>();
  /** The paste that is coming in; the terminal marks the end of a marked one. */
  private paste: { text: string; readonly isMarked: boolean } | undefined;
  /** Whether this terminal marks its pastes. Where it doesn't, lines that come together are one. */
  private hasMarks = false;
  private pastedAt = -Infinity;
  private isTypedAhead = false;
  private endLost: ReturnType<typeof setTimeout> | undefined;

  /** `typedAheadBytes`: how much of the input was typed before the chat was open. It comes all at once. */
  constructor(
    private readonly rl: Interface & LineEditor,
    stdin: TypingStdin,
    private typedAheadBytes: number,
    write: (text: string) => void,
  ) {
    const takeKey = rl._ttyWrite.bind(rl);
    rl._ttyWrite = (text, key) => {
      if (key?.name === 'paste-start') this.begin(true);
      else if (key?.name === 'paste-end') this.finish();
      else if (this.paste) this.paste.text += key?.sequence ?? text ?? '';
      // Before the program has the keyboard, the lines of a paste end like this, and Enter was told from them.
      else if (this.isTypedAhead && key?.name === 'enter') rl._insertString('\n');
      else if (!this.removeToken(key?.name)) takeKey(text, key);
    };
    stdin.prependListener('data', this.onTyped);
    const mark = (): void => write(TERM_PASTE_ENABLE);
    const unmark = (): void => write(TERM_PASTE_DISABLE);
    // Whoever else gets the keyboard gets it without marks.
    rl.on('resume', mark);
    rl.on('pause', unmark);
    process.on('exit', unmark);
    rl.once('close', () => {
      stdin.off('data', this.onTyped);
      process.off('exit', unmark);
      clearTimeout(this.endLost);
    });
    mark();
  }

  /** While a paste comes in, its characters are no keys. */
  get isComing(): boolean {
    return this.paste !== undefined;
  }

  /** Puts a text into the line as a paste is, a large one as a short token. */
  insert(text: string): void {
    const { shown, block } = foldPaste(text, this.blocks.size + 1);
    if (block) this.blocks.set(block.token, block);
    if (shown) this.rl._insertString(shown);
  }

  /** A line with the texts its tokens stand for. */
  unfold(line: string): string {
    return unfoldPastes(line, this.blocks);
  }

  /** Backspace and Delete take away a whole token: a part of one would be sent as it is. */
  private removeToken(key: string | undefined): boolean {
    if (key !== 'backspace' && key !== 'delete') return false;
    const { rl } = this;
    const before = rl.line.slice(0, rl.cursor);
    const after = rl.line.slice(rl.cursor);
    const token = [...this.blocks.keys()].find((known) => (key === 'delete' ? after.startsWith(known) : before.endsWith(known)));
    if (token === undefined) return false;
    const kept = key === 'delete' ? before : before.slice(0, -token.length);
    rl.line = kept + (key === 'delete' ? after.slice(token.length) : after);
    rl.cursor = kept.length;
    rl.prompt(true);
    return true;
  }

  private begin(isMarked: boolean): void {
    this.paste = { text: this.paste?.text ?? '', isMarked };
    if (!isMarked) return;
    this.hasMarks = true;
    clearTimeout(this.endLost);
    this.endLost = setTimeout(this.finish, PASTE_INACTIVITY_TIMEOUT_MS);
    this.endLost.unref();
  }

  private readonly finish = (): void => {
    clearTimeout(this.endLost);
    const { paste } = this;
    if (!paste) return;
    this.paste = undefined;
    this.pastedAt = performance.now();
    this.insert(paste.text);
  };

  /** Lines without marks have no end but that of what came together. */
  private readonly finishUnmarked = (): void => {
    if (this.paste?.isMarked === false) this.finish();
  };

  /** Sees what comes before readline takes it apart into keys. */
  private readonly onTyped = (chunk: Buffer | string): void => {
    this.finishUnmarked();
    this.isTypedAhead = this.typedAheadBytes > 0;
    if (this.isTypedAhead) {
      this.typedAheadBytes -= Buffer.byteLength(chunk);
      return;
    }
    if (this.paste) {
      this.endLost?.refresh();
      return;
    }
    const typed = chunk.toString();
    this.hasMarks ||= typed.includes(PASTE_START);
    if (this.hasMarks) return;
    const isMoreOfIt = performance.now() - this.pastedAt < PASTE_FLOOD_WINDOW_MS && /[\r\n]/.test(typed);
    if (!isMoreOfIt && !hasLinesTogether(typed)) return;
    this.begin(false);
    process.nextTick(this.finishUnmarked);
  };
}

/**
 * Keeps lines that come together, in a terminal that shows and edits a line itself and hands it over when it is whole:
 * there a paste has no marks. They wait for the Enter that sends them, with what is typed after them.
 */
export class LinesTogether {
  private lines: string[] = [];
  /** The lines that are read now came together. */
  private isTogether = false;
  /** Runs while more of them may come. */
  private coming: ReturnType<typeof setTimeout> | undefined;

  constructor(stdin: TypingStdin, private readonly onAllThere: () => void) {
    stdin.prependListener('data', this.onTyped);
  }

  /** The message that a line completes, or nothing while it waits. */
  take(line: string): string | undefined {
    if (this.isTogether) {
      this.lines.push(line);
      return undefined;
    }
    const lines = line === '' && this.lines.length > 0 ? this.lines : [...this.lines, line];
    this.lines = [];
    return lines.join('\n');
  }

  /** Throws the lines away. Whether there were any. */
  drop(): boolean {
    clearTimeout(this.coming);
    this.coming = undefined;
    const hadLines = this.lines.length > 0;
    this.lines = [];
    return hadLines;
  }

  private readonly onTyped = (chunk: Buffer | string): void => {
    this.isTogether = this.coming !== undefined || hasLinesTogether(chunk.toString());
    if (!this.isTogether) return;
    clearTimeout(this.coming);
    this.coming = setTimeout(() => {
      this.coming = undefined;
      this.onAllThere();
    }, PASTE_FLOOD_WINDOW_MS);
  };
}
