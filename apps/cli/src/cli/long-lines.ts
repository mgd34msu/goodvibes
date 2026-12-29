/** For `--accessible` and terminals that only show plain text, where a line is typed as in any program that reads lines. */
import { closeSync, constants, openSync, readSync } from 'node:fs';
import { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { terminalLine, type TerminalLine } from '@goodvibes/sandbox';
import { PASTE_FLOOD_WINDOW_MS } from '../tui/composer.ts';
import { isMoreThanTyped } from '../tui/unmarked-pastes.ts';
import { deleteLastCodePoint, getDisplayWidth } from '../tui/width.ts';

/** What has come from the terminal and nobody has read. It doesn't wait for more. */
export function readWaiting(): Buffer {
  let waiting: Buffer = Buffer.alloc(0);
  let terminal: number | undefined;
  try {
    terminal = openSync('/dev/tty', constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY);
    const part = Buffer.alloc(4_096);
    for (let bytes = readSync(terminal, part); bytes > 0; bytes = readSync(terminal, part)) {
      waiting = Buffer.concat([waiting, part.subarray(0, bytes)]);
    }
  } catch {
    // That was all, or there is no terminal of its own.
  } finally {
    if (terminal !== undefined) closeSync(terminal);
  }
  return waiting;
}

const PIECES = /[^\x00-\x1f\x7f]+|[^]/g;
const CONTROL_RE = /[\x00-\x1f\x7f]/g;
const isControl = (key: string): boolean => /^[\x00-\x1f\x7f]$/.test(key);
/** As terminals show such a key: `^A`. */
const shownKey = (key: string): string => (key === '\t' ? key : `^${String.fromCharCode(key.charCodeAt(0) ^ 0x40)}`);
const IN_WORD_RE = /[\p{L}\p{N}\p{M}\p{Cs}_]/u;
/** More than that is not wiped off the screen character by character. */
const WIPED_CHARS = 500;
const ENDS = ['end', 'close', 'error'] as const;
const ENDED_BY = ['SIGINT', 'SIGQUIT', 'SIGTERM', 'SIGHUP'] as const;

/** The line without its last word, and what comes after that. */
function withoutLastWord(line: string): string {
  let end = line.length;
  while (end > 0 && !IN_WORD_RE.test(line[end - 1]!)) end -= 1;
  while (end > 0 && IN_WORD_RE.test(line[end - 1]!)) end -= 1;
  return line.slice(0, end);
}

/**
 * Stands in the place of `process.stdin` and does what a terminal does with a line: shows what is typed, lets it be
 * corrected, and hands it over at Enter. The terminal itself keeps 4,095 bytes of a line, on macOS 1,024, and drops the
 * rest without a word. It tells of everything that is typed with `typed`, also before the line is whole.
 */
export class LongLines extends Readable {
  readonly isTTY = true;
  private line = '';
  private isNextAsItIs = false;
  private isRaw = false;
  private readonly decoder = new StringDecoder('utf8');
  /** Whole lines that were not handed over yet. */
  private held = '';
  private holding: ReturnType<typeof setTimeout> | undefined;
  private cameTogetherAt = -Infinity;

  constructor(
    private readonly terminal: NodeJS.ReadStream,
    private readonly mode: TerminalLine,
    private readonly write: (text: string) => void,
  ) {
    super({ read: () => {} });
    mode.take();
    // The terminal has shown this already.
    this.type(this.decoder.write(readWaiting()), false);
    terminal.on('data', this.onData);
    for (const end of ENDS) terminal.on(end, this.onEnd);
    process.on('exit', this.giveBack);
    process.on('SIGTSTP', this.onStop);
    process.on('SIGCONT', this.onGoOn);
    for (const signal of ENDED_BY) process.on(signal, this.onSignal);
  }

  /** What stands in the line and was not entered yet. */
  get begun(): string {
    return this.line;
  }

  /** Whether nothing was typed that nobody has got yet. */
  get isEmpty(): boolean {
    return this.line === '' && this.held === '';
  }

  /** Takes what stands in the line out of it. */
  takeLine(): string {
    const { line } = this;
    this.line = '';
    return line;
  }

  /** Puts a text into the line, as if it had been typed. */
  put(text: string): void {
    this.line += text;
    this.show(text);
  }

  /** Shows what stands in the line once more, below what was written meanwhile. */
  showAgain(): void {
    this.show(this.line);
  }

  private show(text: string): void {
    if (text && this.mode.shows) this.write(text.replace(CONTROL_RE, shownKey));
  }

  /** For who reads keys instead of lines. */
  setRawMode(isRaw: boolean): this {
    this.handOver();
    this.isRaw = isRaw;
    if (isRaw) this.mode.giveBack();
    this.terminal.setRawMode(isRaw);
    if (!isRaw) this.mode.take();
    return this;
  }

  /** The terminal is as it was before. */
  private readonly giveBack = (): void => {
    this.terminal.off('data', this.onData);
    process.off('exit', this.giveBack);
    process.off('SIGTSTP', this.onStop);
    process.off('SIGCONT', this.onGoOn);
    for (const signal of ENDED_BY) process.off(signal, this.onSignal);
    if (this.isRaw) this.terminal.setRawMode(false);
    this.mode.giveBack();
  };

  private readonly onEnd = (): void => {
    this.handOver();
    if (!this.readableEnded) this.push(null);
  };

  private readonly onData = (chunk: Buffer | string): void => {
    if (this.isRaw) this.push(chunk);
    else this.type(typeof chunk === 'string' ? chunk : this.decoder.write(chunk), this.mode.shows);
  };

  private type(typed: string, isShown: boolean): void {
    if (typed === '') return;
    const { keys } = this.mode;
    let shown = '';
    let hasEnded = false;
    for (const [piece] of typed.matchAll(PIECES)) {
      const key = this.isNextAsItIs || !isControl(piece) ? undefined : piece;
      this.isNextAsItIs = false;
      if (key === '\n') {
        this.held += `${this.takeLine()}\n`;
        shown += '\n';
      } else if (key !== undefined && (key === keys.erase || key === '\x7f' || key === '\b')) {
        shown += this.cutTo(deleteLastCodePoint(this.line));
      } else if (key !== undefined && key === keys.eraseWord) {
        shown += this.cutTo(withoutLastWord(this.line));
      } else if (key !== undefined && key === keys.eraseLine) {
        shown += this.cutTo('');
      } else if (key !== undefined && key === keys.showAgain) {
        shown += `${shownKey(key)}\n${this.line.replace(CONTROL_RE, shownKey)}`;
      } else if (key !== undefined && key === keys.asItIs) {
        this.isNextAsItIs = true;
      } else if (key !== undefined && key === keys.end) {
        // In an empty line it ends the input, otherwise it only hands over what is there.
        hasEnded = this.line === '' && (this.held === '' || this.held.endsWith('\n'));
        if (hasEnded) break;
        this.held += this.takeLine();
      } else if (key !== undefined && key === keys.stop) {
        if (isShown && shown) this.write(shown);
        shown = '';
        this.onStop();
      } else {
        this.line += piece;
        shown += isControl(piece) ? shownKey(piece) : piece;
      }
    }
    if (isShown && shown) this.write(shown);
    if (hasEnded) {
      this.onEnd();
      return;
    }
    clearTimeout(this.holding);
    this.holding = undefined;
    // A paste comes in pieces, and one may end with a line although others follow.
    if (this.comesTogether(typed) && this.line === '') this.holding = setTimeout(this.handOver, PASTE_FLOOD_WINDOW_MS);
    else this.handOver();
    this.emit('typed');
  }

  /** Whether that came faster than anybody types. */
  private comesTogether(typed: string): boolean {
    if (typed.length === 1) return false;
    const before = this.cameTogetherAt;
    this.cameTogetherAt = performance.now();
    return isMoreThanTyped(typed) || this.cameTogetherAt - before < PASTE_FLOOD_WINDOW_MS;
  }

  private readonly handOver = (): void => {
    clearTimeout(this.holding);
    this.holding = undefined;
    const { held } = this;
    this.held = '';
    if (held) this.push(held);
  };

  /** Shortens the line. Returns what takes the rest off the screen, or shows what is left once more below it. */
  private cutTo(left: string): string {
    const gone = this.line.slice(left.length);
    this.line = left;
    if (gone.length > WIPED_CHARS || gone.includes('\t')) return `\n${left.replace(CONTROL_RE, shownKey)}`;
    return '\b \b'.repeat(getDisplayWidth(gone.replace(CONTROL_RE, shownKey)));
  }

  /** The terminal drops what is in its line with these keys. */
  private readonly onSignal = (signal: NodeJS.Signals): void => {
    if (signal === 'SIGINT' && !this.isRaw) {
      this.line = '';
      if (this.mode.shows) this.write('^C');
    }
    if (process.listenerCount(signal) > 1) return;
    // Nobody else does anything with it, so it ends the program.
    this.giveBack();
    process.kill(process.pid, signal);
  };

  /** Stops everything the shell started with this line, as the terminal does with Ctrl+Z, and goes on after `fg`. */
  private readonly onStop = (): void => {
    this.line = '';
    if (this.mode.shows) this.write('^Z');
    if (this.isRaw) this.terminal.setRawMode(false);
    this.mode.giveBack();
    // While nobody here listens to it, the signal stops the program.
    process.off('SIGTSTP', this.onStop);
    process.kill(0, 'SIGTSTP');
    process.on('SIGTSTP', this.onStop);
    this.onGoOn();
  };

  private readonly onGoOn = (): void => {
    if (this.isRaw) this.terminal.setRawMode(true);
    else this.mode.take();
  };
}

/** The keyboard of `takeLongLines`. */
export const longLinesOf = (stdin: object): LongLines | undefined => (stdin instanceof LongLines ? stdin : undefined);

/** From now on a line in this terminal can be as long as it likes. Where nobody types, everything stays as it is. */
export function takeLongLines(): void {
  const { stdin, stdout } = process;
  const mode = longLinesOf(stdin) || !stdin.isTTY || !stdout.isTTY ? undefined : terminalLine(stdin.fd);
  if (!mode) return;
  const lines = new LongLines(stdin, mode, (text) => { stdout.write(text); });
  Object.defineProperty(process, 'stdin', { value: lines, configurable: true, enumerable: true });
}
