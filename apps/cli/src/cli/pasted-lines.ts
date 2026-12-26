import type { Interface } from 'node:readline';
import { foldPaste, PASTE_FLOOD_WINDOW_MS, PASTE_INACTIVITY_TIMEOUT_MS, unfoldPastes, type PasteBlock } from '../tui/composer.ts';
import { TERM_PASTE_DISABLE, TERM_PASTE_ENABLE, type TypingStdin } from '../tui/typed-ahead.ts';
import { hasLinesTogether, UnmarkedPastes } from '../tui/unmarked-pastes.ts';

interface TypedKey {
  readonly name?: string | undefined;
  readonly sequence?: string | undefined;
  readonly ctrl?: boolean | undefined;
  readonly meta?: boolean | undefined;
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
  /** The lines that the up arrow brings back, the newest first. */
  history?: string[];
}

export function isLineEditor(rl: object): rl is LineEditor {
  return ['_writeToOutput', '_ttyWrite', '_insertString'].every((name) => name in rl);
}

/** Keeps a paste in the line that is being written in `--inline`, until Enter sends it. Readline alone sends each line of it. */
export class PastesInLine {
  private readonly blocks = new Map<string, PasteBlock>();
  /** The paste that is coming in; the terminal marks the end of a marked one. */
  private paste: { text: string; readonly isMarked: boolean } | undefined;
  private readonly unmarked = new UnmarkedPastes();
  private isTypedAhead = false;
  private hasFoldedEarlier = false;
  /** Runs until nothing more of the paste is awaited. */
  private end: ReturnType<typeof setTimeout> | undefined;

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
      else if (!key || !this.removeToken(key)) {
        if (key?.name === 'up' || (key?.ctrl && key.name === 'p')) this.foldEarlier();
        const from = rl.cursor;
        takeKey(text, key);
        this.leaveToken(from);
      }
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
      clearTimeout(this.end);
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

  /** What was sent in earlier chats comes back as it was typed, with a short token for a long text. */
  private foldEarlier(): void {
    const { history } = this.rl;
    if (this.hasFoldedEarlier || !history) return;
    this.hasFoldedEarlier = true;
    for (const [i, line] of history.entries()) {
      // One that was sent in this chat has its tokens already.
      const { shown, block } = foldPaste(line, this.blocks.size + 1);
      if (!block) continue;
      this.blocks.set(block.token, block);
      history[i] = shown;
    }
  }

  /** A line with the texts its tokens stand for. */
  unfold(line: string): string {
    return unfoldPastes(line, this.blocks);
  }

  /** What is deleted by a character or a word takes a whole token with it: a part of one would be sent as it is. */
  private removeToken({ name, ctrl = false, meta = false }: TypedKey): boolean {
    const isBack = name === 'backspace' || (ctrl && (name === 'w' || name === 'h'));
    if (!isBack && name !== 'delete' && !((ctrl || meta) && name === 'd')) return false;
    const isWord = name === 'w' || meta || (ctrl && (name === 'backspace' || name === 'delete'));
    const { rl } = this;
    const before = rl.line.slice(0, rl.cursor);
    const after = rl.line.slice(rl.cursor);
    // The spaces between go with a word.
    const left = isWord ? before.trimEnd() : before;
    const right = isWord ? after.trimStart() : after;
    const token = [...this.blocks.keys()].find((known) => (isBack ? left.endsWith(known) : right.startsWith(known)));
    if (token === undefined) return false;
    const kept = isBack ? left.slice(0, -token.length) : before;
    rl.line = kept + (isBack ? after : right.slice(token.length));
    rl.cursor = kept.length;
    rl.prompt(true);
    return true;
  }

  /** The cursor goes over a token as over one character. */
  private leaveToken(from: number): void {
    const { rl } = this;
    for (const token of this.blocks.keys()) {
      for (let start = rl.line.indexOf(token); start !== -1; start = rl.line.indexOf(token, start + 1)) {
        const end = start + token.length;
        if (start >= rl.cursor || rl.cursor >= end) continue;
        rl.cursor = rl.cursor < from ? start : end;
        rl.prompt(true);
        return;
      }
    }
  }

  private begin(isMarked: boolean): void {
    this.paste = { text: this.paste?.text ?? '', isMarked };
    this.unmarked.hasMarks ||= isMarked;
    clearTimeout(this.end);
    this.end = setTimeout(this.finish, isMarked ? PASTE_INACTIVITY_TIMEOUT_MS : PASTE_FLOOD_WINDOW_MS);
  }

  private readonly finish = (): void => {
    clearTimeout(this.end);
    const { paste } = this;
    if (!paste) return;
    this.paste = undefined;
    this.insert(paste.text);
  };

  /** Sees what comes before readline takes it apart into keys. */
  private readonly onTyped = (chunk: Buffer | string): void => {
    this.isTypedAhead = this.typedAheadBytes > 0;
    if (this.isTypedAhead) this.typedAheadBytes -= Buffer.byteLength(chunk);
    else if (this.paste?.isMarked) this.end?.refresh();
    else if (this.unmarked.isPaste(chunk.toString())) this.begin(false);
    else this.finish();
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
