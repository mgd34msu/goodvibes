import { StringDecoder } from 'node:string_decoder';

export const TERM_PASTE_ENABLE = '\x1b[?2004h';
export const TERM_PASTE_DISABLE = '\x1b[?2004l';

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
};

const ENDS = ['end', 'error'] as const;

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
  private readonly decoder = new StringDecoder('utf8');

  constructor(
    private readonly stdin: TypingStdin,
    private readonly write: (text: string) => void,
    private readonly marksPastes: boolean,
  ) {
    stdin.setRawMode?.(true);
    if (marksPastes) write(TERM_PASTE_ENABLE);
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

  /** Leaves the keyboard to the chat, and gives what was typed until now. */
  handOver(): string {
    if (this.hasLetGo) return '';
    this.hasLetGo = true;
    this.stdin.off('data', this.onData);
    for (const end of ENDS) this.stdin.off(end, this.onStdinEnd);
    process.off('exit', this.giveBack);
    this.stdin.pause();
    return this.typed;
  }

  /** No chat opens: the terminal is as it was before. */
  readonly giveBack = (): void => {
    if (this.hasLetGo) return;
    const typed = this.handOver();
    if (typed) this.stdin.unshift(Buffer.from(typed));
    if (this.marksPastes) this.write(TERM_PASTE_DISABLE);
    this.stdin.setRawMode?.(false);
  };

  private readonly onData = (chunk: Buffer | string): void => {
    let typed = typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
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

  private readonly onStdinEnd = (): void => this.onEnd?.();
}

/** Keeps what is typed from now on, in a terminal that can show the chat. Only the full screen has its pastes marked. */
export function takeKeyboard(marksPastes: boolean): TypedAhead | undefined {
  if (!process.stdin.isTTY || !process.stdout.isTTY || process.env['TERM'] === 'dumb') return undefined;
  return new TypedAhead(process.stdin, (text) => { process.stdout.write(text); }, marksPastes);
}

/** The same before the command line has been read, when it plainly opens the full screen. */
export function takeKeyboardAtOnce(argv: readonly string[]): TypedAhead | undefined {
  const isPlainly = (argv[0] === undefined || argv[0].startsWith('-'))
    && !argv.some((arg) => ['--inline', '--no-alt-screen', '--accessible'].includes(arg));
  return isPlainly ? takeKeyboard(true) : undefined;
}
