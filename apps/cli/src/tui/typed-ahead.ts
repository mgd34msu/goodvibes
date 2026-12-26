export const TERM_PASTE_ENABLE = '\x1b[?2004h';
export const TERM_PASTE_DISABLE = '\x1b[?2004l';
/** What a terminal that marks its pastes puts before and after one. */
export const PASTE_START = '\x1b[200~';
export const PASTE_END = '\x1b[201~';

/** Before a program takes the keyboard, Enter comes as a line feed. One at the very end was Enter; more may be a paste. */
const withEnter = (typed: string): string => (/^[^\r\n]*\n$/.test(typed) ? `${typed.slice(0, -1)}\r` : typed);

/** What is typed at a question before the chat is open. */
export interface TypedKeys {
  /** Gives `take` what is typed; the function it returns stops that, and leaves `rest` for whoever reads next. */
  read(take: (typed: string, isAhead: boolean) => void, onEnd: () => void): (rest: string) => void;
  /** Shows what is typed. The terminal does that itself as long as nobody has taken the keyboard. */
  echo(text: string): void;
}

export type TypingStdin = NodeJS.ReadableStream & {
  setRawMode?(isRaw: boolean): unknown;
  unshift(chunk: Buffer): void;
  readonly readableEnded?: boolean;
};

const ENDS = ['end', 'error'] as const;

/** How many bytes at the end belong to a character that has not come whole yet. */
function bytesOfHalfCharacter(typed: Buffer): number {
  for (let bytes = 1; bytes <= Math.min(3, typed.length); bytes += 1) {
    const byte = typed[typed.length - bytes]!;
    if ((byte & 0xc0) === 0x80) continue;
    const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return bytes < length ? bytes : 0;
  }
  return 0;
}

/**
 * Has the keyboard while the program starts, and hands on in order what was typed. Without it the terminal takes some
 * keys for itself, cuts off a long line, and makes Enter and the lines of a paste look the same.
 */
export class TypedAhead implements TypedKeys {
  private typed = '';
  private isFirst = true;
  private hasLetGo = false;
  private take: ((typed: string, isAhead: boolean) => void) | undefined;
  private onEnd: (() => void) | undefined;
  /** The first bytes of a character whose others have not come yet. */
  private half: Buffer = Buffer.alloc(0);

  constructor(
    private readonly stdin: TypingStdin,
    private readonly write: (text: string) => void,
  ) {
    stdin.setRawMode?.(true);
    write(TERM_PASTE_ENABLE);
    stdin.on('data', this.onData);
    for (const end of ENDS) stdin.on(end, this.onStdinEnd);
    process.on('exit', this.giveBack);
  }

  read(take: (typed: string, isAhead: boolean) => void, onEnd: () => void): (rest: string) => void {
    this.take = take;
    this.onEnd = onEnd;
    const ahead = this.typed;
    this.typed = '';
    if (ahead) take(ahead, true);
    return (rest) => {
      this.take = undefined;
      this.onEnd = undefined;
      this.typed = withEnter(rest);
    };
  }

  echo(text: string): void {
    this.write(text);
  }

  /** Leaves the keyboard to the chat, and gives what was typed until now. Half a character stays there for the rest of it. */
  handOver(): string {
    if (this.hasLetGo) return '';
    this.hasLetGo = true;
    this.stdin.off('data', this.onData);
    for (const end of ENDS) this.stdin.off(end, this.onStdinEnd);
    process.off('exit', this.giveBack);
    this.stdin.pause();
    if (this.half.length > 0 && !this.stdin.readableEnded) this.stdin.unshift(this.half);
    return this.typed;
  }

  /** No chat opens: the terminal is as it was before. */
  readonly giveBack = (): void => {
    if (this.hasLetGo) return;
    const typed = this.handOver();
    if (typed) this.stdin.unshift(Buffer.from(typed));
    this.write(TERM_PASTE_DISABLE);
    this.stdin.setRawMode?.(false);
  };

  private readonly onData = (chunk: Buffer | string): void => {
    let typed = typeof chunk === 'string' ? chunk : this.wholeCharacters(chunk);
    if (this.isFirst) typed = withEnter(typed);
    this.isFirst = false;
    if (typed.includes('\x03')) {
      // Ends the program, as it does while the terminal has the keyboard.
      this.giveBack();
      process.kill(process.pid, 'SIGINT');
    } else if (this.take) {
      this.take(typed, false);
    } else {
      this.typed += typed;
    }
  };

  private wholeCharacters(chunk: Buffer): string {
    const bytes = Buffer.concat([this.half, chunk]);
    const end = bytes.length - bytesOfHalfCharacter(bytes);
    this.half = bytes.subarray(end);
    return bytes.toString('utf8', 0, end);
  }

  private readonly onStdinEnd = (): void => this.onEnd?.();
}

/** Keeps what is typed from now on, in a terminal that can show the chat. */
export function takeKeyboard(): TypedAhead | undefined {
  if (!process.stdin.isTTY || !process.stdout.isTTY || process.env['TERM'] === 'dumb') return undefined;
  return new TypedAhead(process.stdin, (text) => { process.stdout.write(text); });
}

/** The same before the command line has been read, when it plainly opens the full screen. */
export function takeKeyboardAtOnce(argv: readonly string[]): TypedAhead | undefined {
  const isPlainly = (argv[0] === undefined || argv[0].startsWith('-'))
    && !argv.some((arg) => ['--inline', '--no-alt-screen', '--accessible'].includes(arg));
  return isPlainly ? takeKeyboard() : undefined;
}
