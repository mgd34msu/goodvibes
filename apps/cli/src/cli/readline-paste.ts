import type { Interface } from 'node:readline';
import { StringDecoder } from 'node:string_decoder';
import type { EarlierPrompt } from '../prompt-history.ts';
import { foldPaste, PASTE_FLOOD_WINDOW_MS, PASTE_INACTIVITY_TIMEOUT_MS, unfoldPastes, type PasteBlock } from '../tui/composer.ts';
import { TERM_PASTE_DISABLE, TERM_PASTE_ENABLE, type TypedKeys, type TypingStdin } from '../tui/key-input-buffer.ts';
import { hasLinesTogether, UnmarkedPastes } from '../tui/paste-detection.ts';
import { longLinesOf, readWaiting } from './plain-line-input.ts';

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
  /** Which of them is in the line, -1 for none. */
  historyIndex?: number;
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
  /** Runs until nothing more of the paste is awaited. */
  private end: ReturnType<typeof setTimeout> | undefined;

  /** `typedAheadBytes`: how much of the input was typed before the chat was open. It comes all at once. */
  constructor(
    private readonly rl: Interface & LineEditor,
    stdin: TypingStdin,
    private typedAheadBytes: number,
    write: (text: string) => void,
    /** What was sent in earlier chats. The up arrow brings it back as it was typed, with a short token for a long text. */
    earlier: readonly EarlierPrompt[] = [],
  ) {
    rl.history?.push(...earlier.map(this.fold));
    const takeKey = rl._ttyWrite.bind(rl);
    rl._ttyWrite = (text, key) => {
      if (key?.name === 'paste-start') this.begin(true);
      else if (key?.name === 'paste-end') this.finish();
      else if (this.paste) this.paste.text += key?.sequence ?? text ?? '';
      // Before the program has the keyboard, the lines of a paste end like this, and Enter was told from them.
      else if (this.isTypedAhead && key?.name === 'enter') rl._insertString('\n');
      else if (!key || !this.removeToken(key)) {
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
    const shown = this.fold(text);
    if (shown) this.rl._insertString(shown);
  }

  private readonly fold = (text: EarlierPrompt): string => {
    const { shown, block } = foldPaste(text, this.blocks.size + 1);
    if (block) this.blocks.set(block.token, block);
    return shown;
  };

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
 * Keeps lines that come together, where a line is read once it is whole: there a paste has no marks. They wait for the
 * Enter that sends them, with what is typed after them.
 */
export class LinesTogether {
  private lines: string[] = [];
  /** The lines that are read now came together. */
  private isTogether = false;
  /** Runs while more of them may come. */
  private coming: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly stdin: NodeJS.EventEmitter, private readonly onAllThere: () => void) {
    stdin.prependListener('data', this.onLines);
    stdin.on('typed', this.onTyped);
  }

  /** Keeps lines that were pasted before. */
  keep(pasted: string): void {
    this.lines = [...this.lines, ...pasted.split('\n')];
    this.onAllThere();
  }

  /** Nothing more is read here. */
  end(): void {
    this.stdin.off('data', this.onLines);
    this.stdin.off('typed', this.onTyped);
    this.drop();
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

  /** Takes the lines that wait out of here without sending them. */
  takeWaiting(): string {
    const waiting = this.lines.join('\n');
    this.drop();
    return waiting;
  }

  /** Throws the lines away. Whether there were any. */
  drop(): boolean {
    clearTimeout(this.coming);
    this.coming = undefined;
    const hadLines = this.lines.length > 0;
    this.lines = [];
    return hadLines;
  }

  /** A long line can take longer than the wait for the next one. */
  private readonly onTyped = (): void => void this.coming?.refresh();

  private readonly onLines = (chunk: Buffer | string): void => {
    this.isTogether = this.coming !== undefined || hasLinesTogether(`${chunk.toString()}${longLinesOf(this.stdin)?.begun ?? ''}`);
    if (!this.isTogether) return;
    clearTimeout(this.coming);
    this.coming = setTimeout(() => {
      this.coming = undefined;
      this.onAllThere();
    }, PASTE_FLOOD_WINDOW_MS);
  };
}

type TerminalInput = NodeJS.ReadableStream & { readonly isTTY?: boolean; setRawMode?(isRaw: boolean): unknown };

/**
 * Takes what stands in the line and was not entered yet, as when the last line of a paste has no line break. A terminal that
 * edits the line itself hands that over only while keys are read one by one.
 */
export function takeTerminalLine(stdin: TerminalInput): string {
  const longLines = longLinesOf(stdin);
  if (longLines) return longLines.takeLine();
  if (!stdin.isTTY || !stdin.setRawMode) return '';
  stdin.setRawMode(true);
  try {
    return readWaiting().toString();
  } finally {
    stdin.setRawMode(false);
  }
}

/**
 * What is typed before the chat is open, where a line is read once it is whole. What is for the chat waits here for it.
 */
export class TypedLines implements TypedKeys {
  /** Each was sent with Enter. */
  readonly messages: string[] = [];
  /** Lines that were pasted, and that nobody has sent yet. */
  pasted = '';

  constructor(private readonly stdin: TerminalInput) {}

  read(take: (typed: string, isAhead: boolean) => void, onEnd: () => void): (rest: string) => void {
    const { stdin } = this;
    const ends = ['end', 'close', 'error'] as const;
    const decoder = new StringDecoder('utf8');
    // The terminal hands over at once what it has kept until now. Nobody has read the question by then.
    let isAhead = true;
    const ahead = setTimeout(() => { isAhead = false; }, PASTE_FLOOD_WINDOW_MS);
    const onData = (chunk: Buffer | string): void => take(typeof chunk === 'string' ? chunk : decoder.write(chunk), isAhead);
    const onTyped = (): void => take('', isAhead);
    stdin.on('data', onData);
    stdin.on('typed', onTyped);
    for (const end of ends) stdin.once(end, onEnd);
    stdin.resume();
    return (rest) => {
      clearTimeout(ahead);
      stdin.off('data', onData);
      stdin.off('typed', onTyped);
      for (const end of ends) stdin.off(end, onEnd);
      stdin.pause();
      if (rest) stdin.unshift(Buffer.from(rest));
    };
  }

  echo(): void {}

  /** What stands in the line and was not entered yet, where that can be told while it is typed. */
  get begun(): string {
    return longLinesOf(this.stdin)?.begun ?? '';
  }

  /** Takes it out of the line. */
  takeLine(): string {
    return takeTerminalLine(this.stdin);
  }
}
