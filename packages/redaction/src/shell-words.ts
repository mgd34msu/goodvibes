import type { Interval } from './spans.ts';

/**
 * Reads a command the way a shell does: its words without their quotes, what is joined with `|`, and what is given to a
 * program as its input. Of each sign it is known where it stands in the text, so that a password can be hidden there.
 */

/** Stands in a word for what is only known when the command runs: `$(...)`, `$NAME`. No word can hold this sign itself. */
export const CODE = '\0';

interface Piece {
  /** Where it begins in the text that was read. */
  readonly at: number;
  /** Where it stands in the text it was read from. */
  readonly start: number;
  readonly end: number;
  /** Written there sign for sign. */
  readonly isExact: boolean;
}

/** A text, and where it stands in the one it was read from. */
export class SourceText {
  constructor(readonly text: string, private readonly pieces: readonly Piece[] = [], readonly parent?: SourceText) {}

  private pieceAt(at: number): Piece {
    let lo = 0;
    let hi = this.pieces.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (this.pieces[mid]!.at <= at) lo = mid;
      else hi = mid - 1;
    }
    return this.pieces[lo]!;
  }

  /** Where the signs from `start` to `end` stand in the text this one was read from. */
  inParent(start: number, end: number): Interval {
    if (this.parent === undefined || this.pieces.length === 0) return { start, end };
    const first = this.pieceAt(start);
    const last = this.pieceAt(Math.max(start, end - 1));
    return {
      start: first.isExact ? first.start + start - first.at : first.start,
      end: last.isExact ? last.start + end - last.at : last.end,
    };
  }

  /** Where they stand in the text that all of this was read from. */
  inWhole(start: number, end: number): Interval {
    let place: Interval = { start, end };
    for (let source: SourceText = this; source.parent !== undefined; source = source.parent) place = source.inParent(place.start, place.end);
    return place;
  }
}

/** A part of a word that stands in quotes or in none: `a` and `'b c'` in `a'b c'`. */
interface Segment {
  /** In the word without its quotes. */
  readonly from: number;
  readonly to: number;
  /** In the text of the command, with the quotes. */
  readonly start: number;
  readonly end: number;
  readonly isQuoted: boolean;
}

export interface Word {
  readonly value: SourceText;
  /** Where it stands in the text of the command. */
  readonly start: number;
  readonly end: number;
  readonly segments: readonly Segment[];
  /** What runs in it: `$(...)`, `<(...)`. */
  readonly lists: readonly CommandList[];
  /** Where `CODE` stands for something that runs, and not for a variable. */
  readonly runsAt: readonly number[];
}

export interface Command {
  readonly words: Word[];
  /** `{ ...; }`, `( ... )`, `while ...; done` */
  inner?: CommandList | undefined;
  /** What is written into it: `<<< word`, or the lines of `<<EOF`. */
  input?: Word | undefined;
  /** `< <(...)` */
  inputList?: CommandList | undefined;
  /** `< file` */
  readsFile?: boolean | undefined;
}

/** The commands that are joined with `|`. */
export type Pipeline = readonly Command[];
export type CommandList = readonly Pipeline[];

interface LinesToCome {
  readonly command: Command;
  readonly mark: string;
  readonly isIndented: boolean;
  /** `<<'EOF'`: no `$(...)` runs in them. */
  readonly isPlain: boolean;
}

const PLAIN_RE = /[^ \t\r\n;|&<>()\\'"`$]+/y;
const PLAIN_IN_DOUBLE_RE = /[^"\\`$]+/y;
const PLAIN_IN_LINES_RE = /[^\\`$\n]*\n|[^\\`$\n]+/y;
const PLAIN_IN_DEFAULT_RE = /[^"'\\`$}]+/y;
const BLANK_RE = /(?:[ \t\r]|\\\r?\n)+/y;
const VARIABLE_RE = /\$(?:[A-Za-z_]\w*|[0-9@*#?$!-])/y;
/** `${NAME:-`, `${NAME=`: what stands behind it is used when the variable is empty. */
const DEFAULT_RE = /\$\{!?\w+(?:\[[^\]\n]{0,80}\])?:?[-=+]/y;
const LETTERS_RE = /^[A-Za-z]{1,40}$/;

/** What ends the commands that stand behind such a word. */
const CLOSING_WORDS: ReadonlyMap<string, string> = new Map([['{', '}'], ['if', 'fi'], ['while', 'done'], ['until', 'done'], ['for', 'done'], ['select', 'done'], ['case', 'esac']]);
const PASSED_WORDS: ReadonlySet<string> = new Set(['then', 'do', 'else', 'elif', '!', 'time', 'coproc']);

const ESCAPED_SIGNS: Readonly<Record<string, string>> = { n: '\n', r: '\r', t: '\t' };

/** No command that somebody wrote is nested this deeply. What is deeper is read as plain text. */
const MAX_DEPTH = 120;

class ValueBuilder {
  text = '';
  readonly pieces: Piece[] = [];
  readonly segments: Segment[] = [];
  readonly lists: CommandList[] = [];
  readonly runsAt: number[] = [];

  /** Notes what runs where `CODE` is added next. */
  runs(lists: readonly CommandList[]): void {
    if (lists.length === 0) return;
    for (const list of lists) this.lists.push(list);
    this.runsAt.push(this.text.length);
  }

  add(text: string, start: number, end: number, isExact: boolean): void {
    if (text === '') return;
    this.pieces.push({ at: this.text.length, start, end, isExact });
    this.text += text;
  }

  /** Notes that what was added since `from` stands from `start` to `end`. */
  segment(from: number, start: number, end: number, isQuoted: boolean): void {
    this.segments.push({ from, to: this.text.length, start, end, isQuoted });
  }

  build(source: SourceText, start: number, end: number): Word {
    return { value: new SourceText(this.text, this.pieces, source), start, end, segments: this.segments, lists: this.lists, runsAt: this.runsAt };
  }
}

export interface ShellOptions {
  /**
   * A shell runs the text. Otherwise it is one that may hold a command, such as a sentence or a line of code: a quote that
   * doesn't close is a sign like others there, and a string may stand in quotes that belong to another language.
   */
  readonly isSure: boolean;
  readonly depth?: number | undefined;
}

export class ShellReader {
  private readonly text: string;
  private readonly isSure: boolean;
  private depth: number;
  private at = 0;
  private isLine = false;
  /** Where the line ends that is read. */
  private lineEnd = -1;
  /** Whether a `)` ends one of the lists that are being read. */
  private openBrackets = 0;
  private toCome: LinesToCome[] = [];

  constructor(private readonly source: SourceText, { isSure, depth = 0 }: ShellOptions) {
    this.text = source.text;
    this.isSure = isSure;
    this.depth = depth;
  }

  /** All commands in the text. */
  readAll(): CommandList {
    return this.readList(undefined, Infinity);
  }

  /** The commands from `at` on, up to the end of the line on which `until` stands. A quote closes on its line. */
  readLine(at: number, until: number): { readonly list: CommandList; readonly end: number } {
    this.at = at;
    this.isLine = true;
    const list = this.readList(undefined, until);
    return { list, end: this.at };
  }

  private skip(re: RegExp): boolean {
    re.lastIndex = this.at;
    if (!re.test(this.text)) return false;
    this.at = re.lastIndex;
    return true;
  }

  private readList(closing: string | undefined, until: number): CommandList {
    const { text } = this;
    const list: Command[][] = [];
    let stages: Command[] = [];
    let command: Command = { words: [] };
    let isJoined = false;
    /** The next word is the name of a function. */
    let isNamed = false;
    const isEmpty = (one: Command): boolean => one.words.length === 0 && one.inner === undefined && one.input === undefined;
    const endCommand = (): void => {
      if (!isEmpty(command)) stages.push(command);
      command = { words: [] };
    };
    const endPipeline = (): void => {
      endCommand();
      if (stages.length > 0) list.push(stages);
      stages = [];
      isJoined = false;
    };
    this.depth += 1;
    if (closing === ')') this.openBrackets += 1;
    const finish = (): CommandList => {
      endPipeline();
      this.depth -= 1;
      if (closing === ')') this.openBrackets -= 1;
      return list;
    };
    for (;;) {
      this.skip(BLANK_RE);
      if (this.at >= text.length) return finish();
      const ch = text[this.at]!;
      if (ch === '\n') {
        this.at += 1;
        if (!isJoined || !isEmpty(command)) endPipeline();
        this.readLinesToCome();
        if (this.at > until) return finish();
        continue;
      }
      if (ch === '#' && this.isSure) {
        const end = text.indexOf('\n', this.at);
        this.at = end === -1 ? text.length : end;
        continue;
      }
      if (ch === ';') {
        this.at += 1;
        endPipeline();
        continue;
      }
      if (ch === '&' && text[this.at + 1] !== '>') {
        this.at += text[this.at + 1] === '&' ? 2 : 1;
        endPipeline();
        isJoined = text[this.at - 2] === '&';
        continue;
      }
      if (ch === '|') {
        if (text[this.at + 1] === '|') {
          this.at += 2;
          endPipeline();
        } else {
          this.at += text[this.at + 1] === '&' ? 2 : 1;
          endCommand();
        }
        isJoined = true;
        continue;
      }
      if (ch === ')') {
        if (closing === ')') {
          this.at += 1;
          return finish();
        }
        // `$( { ... )`, but not `case x in a) ...`
        if (closing !== undefined && closing !== 'esac' && this.openBrackets > 0) return finish();
        this.at += 1;
        command = { words: [] };
        continue;
      }
      if (ch === '(') {
        this.at += 1;
        if (text[this.at] === ')') {
          this.at += 1;
          command = { words: [] };
        } else if (this.depth < MAX_DEPTH) {
          const inner = this.readList(')', Infinity);
          if (isEmpty(command)) command.inner = inner;
          else for (const pipeline of inner) list.push([...pipeline]);
        }
        continue;
      }
      if (ch === '<' || ch === '>' || ch === '&') {
        if (text[this.at + 1] !== '(' || ch === '&') {
          this.readRedirection(command);
          continue;
        }
      }
      const word = this.readWord();
      const isPlain = word.segments.length === 1 && !word.segments[0]!.isQuoted;
      if (isPlain && /^[<>]/.test(text.slice(this.at, this.at + 1)) && /^\d+$/.test(word.value.text)) {
        // `2>&1`, `0<file`
        this.readRedirection(word.value.text === '0' ? command : { words: [] });
        continue;
      }
      if (isNamed) {
        isNamed = false;
        continue;
      }
      if (isPlain && isEmpty(command)) {
        const written = word.value.text;
        if (written === closing) return finish();
        if (PASSED_WORDS.has(written)) continue;
        if (written === 'function') {
          isNamed = true;
          continue;
        }
        const end = CLOSING_WORDS.get(written);
        if (end !== undefined && this.depth < MAX_DEPTH) {
          command.inner = this.readList(end, Infinity);
          continue;
        }
      }
      command.words.push(word);
    }
  }

  /** `> file`, `<<< word`, `<<EOF`, `2>&1` */
  private readRedirection(command: Command): void {
    const { text } = this;
    const from = this.at;
    while (this.at < text.length && this.at - from < 3 && /[<>&|]/.test(text[this.at]!)) {
      // `> <(...)`
      if (this.at > from && text[this.at] === '<' && text[this.at + 1] === '(') break;
      if (this.at > from && text[from] === '>' && text[this.at] === '<') break;
      this.at += 1;
    }
    const sign = text.slice(from, this.at);
    const isIndented = sign === '<<' && text[this.at] === '-';
    if (isIndented) this.at += 1;
    this.skip(BLANK_RE);
    if (this.at >= text.length || /[\n;|&)]/.test(text[this.at]!)) return;
    if (/[<>]/.test(text[this.at]!) && text[this.at + 1] !== '(') return;
    if (text[this.at] === '(') return;
    const word = this.readWord();
    if (sign === '<<<') [command.input, command.inputList] = [word, undefined];
    else if (sign === '<<') {
      this.toCome.push({ command, mark: word.value.text, isIndented, isPlain: word.segments.some((segment) => segment.isQuoted) });
    } else if (sign === '<') {
      command.input = undefined;
      command.inputList = word.value.text === CODE ? word.lists[0] : undefined;
      command.readsFile = command.inputList === undefined;
    }
  }

  /** The lines behind the one with `<<EOF`. */
  private readLinesToCome(): void {
    const lines = this.toCome;
    this.toCome = [];
    for (const { command, mark, isIndented, isPlain } of lines) {
      const start = this.at;
      const { end, next } = this.endOfLines(mark, isIndented);
      const value = new ValueBuilder();
      if (isPlain) value.add(this.text.slice(start, end), start, end, true);
      else this.readText(value, PLAIN_IN_LINES_RE, end);
      value.segment(0, start, end, false);
      command.input = value.build(this.source, start, end);
      command.inputList = undefined;
      this.at = Math.max(this.at, next);
    }
  }

  private endOfLines(mark: string, isIndented: boolean): { readonly end: number; readonly next: number } {
    const { text } = this;
    for (let at = this.at; at < text.length;) {
      const close = text.indexOf('\n', at);
      const end = close === -1 ? text.length : close;
      let from = at;
      while (isIndented && text[from] === '\t') from += 1;
      if (end - from <= mark.length + 1 && text.slice(from, end).replace(/\r$/, '') === mark) return { end: at, next: Math.min(text.length, end + 1) };
      at = end + 1;
    }
    return { end: text.length, next: text.length };
  }

  private readWord(): Word {
    const { text } = this;
    const start = this.at;
    const value = new ValueBuilder();
    while (this.at < text.length) {
      const at = this.at;
      const from = value.text.length;
      if (this.skip(PLAIN_RE)) {
        value.add(text.slice(at, this.at), at, this.at, true);
        value.segment(from, at, this.at, false);
        continue;
      }
      const ch = text[at]!;
      if (ch === '"') {
        if (!this.isSure && this.closingQuote(at + 1, '"') === -1) this.takeSign(value);
        else {
          this.at += 1;
          this.readText(value, PLAIN_IN_DOUBLE_RE, text.length, '"');
          value.segment(from, at, this.at, true);
        }
        continue;
      }
      if (ch === "'") {
        // `don't`, `O'Brien`
        const isApostrophe = !this.isSure && LETTERS_RE.test(value.text) && LETTERS_RE.test(text[at + 1] ?? '');
        const close = isApostrophe ? -1 : this.closingQuote(at + 1, "'");
        if (close === -1 && !this.isSure) this.takeSign(value);
        else {
          const end = close === -1 ? text.length : close;
          value.add(text.slice(at + 1, end), at + 1, end, true);
          this.at = Math.min(text.length, end + 1);
          value.segment(from, at, this.at, true);
        }
        continue;
      }
      if (ch === '\\') {
        const next = text[at + 1];
        // The word goes on in the next line.
        if (next === '\n' || (next === '\r' && text[at + 2] === '\n')) {
          this.at += next === '\n' ? 2 : 3;
          continue;
        }
        this.at = Math.min(text.length, at + 2);
        value.add(next ?? '\\', at, this.at, false);
        value.segment(from, at, this.at, true);
        continue;
      }
      if (ch === '$' && (text[at + 1] === "'" || text[at + 1] === '"')) {
        this.at += 1;
        if (text[this.at] === '"') continue;
        this.readEscapedText(value);
        value.segment(from, at, this.at, true);
        continue;
      }
      if (ch === '$' || ch === '`') {
        this.readCode(value, ch, false);
        value.segment(from, at, this.at, false);
        continue;
      }
      if ((ch === '<' || ch === '>') && at === start && text[at + 1] === '(' && this.depth < MAX_DEPTH) {
        this.at += 2;
        value.runs([this.readList(')', Infinity)]);
        value.add(CODE, at, this.at, false);
        value.segment(from, at, this.at, false);
        continue;
      }
      break;
    }
    // So that reading always goes on
    if (this.at === start) this.takeSign(value);
    return value.build(this.source, start, this.at);
  }

  private takeSign(value: ValueBuilder): void {
    const { at } = this;
    this.at += 1;
    value.add(this.text[at]!, at, this.at, true);
    value.segment(value.text.length - 1, at, this.at, false);
  }

  /** Where a quote closes, or -1. A single one closes at the next one, whatever stands in front of it. */
  private closingQuote(from: number, quote: string): number {
    const { text } = this;
    if (this.isLine && from > this.lineEnd) {
      const lineEnd = text.indexOf('\n', from);
      this.lineEnd = lineEnd === -1 ? text.length : lineEnd;
    }
    for (let at = text.indexOf(quote, from); at !== -1; at = text.indexOf(quote, at + 1)) {
      if (this.isLine && at > this.lineEnd) return -1;
      let backslashes = 0;
      while (quote !== "'" && text[at - 1 - backslashes] === '\\') backslashes += 1;
      if (backslashes % 2 === 0) return at;
    }
    return -1;
  }

  /** What stands in double quotes, in lines for a program or behind `${NAME:-`, up to `closing` or `end`. */
  private readText(value: ValueBuilder, plainRe: RegExp, end: number, closing?: string): void {
    const { text } = this;
    const isInQuotes = closing === '"';
    const mayBeForeign = isInQuotes && !this.isSure && this.openBrackets === 0;
    /** In a string of another language, `\"$(...)\"` is read when the string itself is. */
    const isForeign = mayBeForeign && this.holdsEscapedQuotes(end);
    while (this.at < end) {
      const at = this.at;
      if (this.skip(plainRe)) {
        this.at = Math.min(end, this.at);
        value.add(text.slice(at, this.at), at, this.at, true);
        continue;
      }
      const ch = text[at]!;
      if (ch === closing) {
        this.at += 1;
        return;
      }
      if (ch === '\\') {
        const next = text[at + 1] ?? '';
        const sign = mayBeForeign ? ESCAPED_SIGNS[next] : undefined;
        const isEscape = sign !== undefined || next === '\\' || next === '$' || next === '`' || next === '\n' || (next === '"' && closing !== undefined) || (closing === '}' && next !== '');
        this.at = Math.min(text.length, at + (isEscape ? 2 : 1));
        if (next !== '\n') value.add(sign ?? (isEscape ? next : '\\'), at, this.at, !isEscape);
        continue;
      }
      if ((ch === '$' || ch === '`') && !isForeign) {
        this.readCode(value, ch, isInQuotes);
        continue;
      }
      this.at += 1;
      // `"${NAME:-"a b"}"`
      if (closing === '}' && (ch === '"' || ch === "'")) continue;
      value.add(ch, at, this.at, true);
    }
  }

  private holdsEscapedQuotes(end: number): boolean {
    const quote = this.text.indexOf('"', this.at);
    let backslashes = 0;
    while (this.text[quote - 1 - backslashes] === '\\') backslashes += 1;
    return quote !== -1 && quote < end && backslashes % 2 === 1;
  }

  /** `$'...'` */
  private readEscapedText(value: ValueBuilder): void {
    const { text } = this;
    this.at += 1;
    while (this.at < text.length && text[this.at] !== "'") {
      const at = this.at;
      const isEscape = text[at] === '\\' && at + 1 < text.length;
      this.at += isEscape ? 2 : 1;
      value.add(isEscape ? ESCAPED_SIGNS[text[at + 1]!] ?? text[at + 1]! : text[at]!, at, this.at, !isEscape);
    }
    this.at = Math.min(text.length, this.at + 1);
  }

  /** `$(...)`, `${...}`, `$NAME` or what stands in backticks. */
  private readCode(value: ValueBuilder, ch: string, isInQuotes: boolean): void {
    const { text } = this;
    const { at } = this;
    const isDeep = this.depth >= MAX_DEPTH;
    if (ch === '`') {
      const close = isDeep ? -1 : this.closingQuote(at + 1, '`');
      if (close === -1 && (isDeep || !this.isSure)) {
        this.at += 1;
        value.add(ch, at, this.at, true);
        return;
      }
      const end = close === -1 ? text.length : close;
      const written = new ValueBuilder();
      for (let from = at + 1; from < end;) {
        const next = text[from + 1] ?? '';
        const isEscape = text[from] === '\\' && (next === '\\' || next === '$' || next === '`' || (isInQuotes && next === '"'));
        const following = text.indexOf('\\', from + 1);
        const to = isEscape ? from + 2 : following === -1 ? end : Math.min(end, following);
        written.add(isEscape ? next : text.slice(from, to), from, to, !isEscape);
        from = to;
      }
      value.runs([new ShellReader(new SourceText(written.text, written.pieces, this.source), { isSure: this.isSure, depth: this.depth + 1 }).readAll()]);
      this.at = Math.min(text.length, end + 1);
      value.add(CODE, at, this.at, false);
      return;
    }
    if (text.startsWith('$((', at) && !isDeep) {
      this.at += 3;
      this.skipCalculation(value);
      value.add(CODE, at, this.at, false);
      return;
    }
    if (text[at + 1] === '(' && !isDeep) {
      this.at += 2;
      value.runs([this.readList(')', Infinity)]);
      value.add(CODE, at, this.at, false);
      return;
    }
    if (text[at + 1] === '{' && !isDeep) {
      const hasDefault = this.skip(DEFAULT_RE);
      if (!hasDefault) this.at += 2;
      this.depth += 1;
      const inner = hasDefault ? value : new ValueBuilder();
      if (hasDefault) value.add(CODE, at, this.at, false);
      this.readText(inner, PLAIN_IN_DEFAULT_RE, text.length, '}');
      this.depth -= 1;
      if (hasDefault) value.add(CODE, this.at - 1, this.at, false);
      else {
        value.runs(inner.lists);
        value.add(CODE, at, this.at, false);
      }
      return;
    }
    if (this.skip(VARIABLE_RE)) {
      value.add(CODE, at, this.at, false);
      return;
    }
    this.at += 1;
    value.add(ch, at, this.at, true);
  }

  /** `$((...))`, in which only what stands in `$(...)` and backticks runs. */
  private skipCalculation(value: ValueBuilder): void {
    const { text } = this;
    const unused = new ValueBuilder();
    for (let open = 2; open > 0 && this.at < text.length;) {
      const ch = text[this.at]!;
      if (ch === '$' || ch === '`') {
        this.depth += 1;
        this.readCode(unused, ch, false);
        this.depth -= 1;
        continue;
      }
      if (ch === '(') open += 1;
      else if (ch === ')') open -= 1;
      this.at += 1;
    }
    value.runs(unused.lists);
  }
}
