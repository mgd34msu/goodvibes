import type { Interval } from './spans.ts';
import type { TextScan } from './text-scan.ts';

/**
 * Where a password in a command ends because something begins there that a shell runs: `--password "$(...)"`,
 * `-psecret;...`. The decision model judges what runs, so that has to stay in its sight.
 */

/** A single quote in a command that stands in single quotes: `bash -c 'tool --password '\''...'\'''` */
export const QUOTE_IN_QUOTES = "'\\''";

/** What may be code, or end the value. Most values have none of it. */
const MAY_BE_CODE_RE = /[\s;|&<>()`"']/;
const ENDS_WORD_RE = /[\s;|&<>()]/;
const CODE_RE = /`|\$\(/;
const CODE_HERE_RE = /`|\$\(/y;
/** In quotes: `\"` stands inside of others. */
const QUOTES = ['\\"', '"', "'"] as const;

/** What stands between a quote and a value that both belong to one word: nothing, the name of a login or an option, or that of a header. */
const IN_WORD_RE = /^(?:[^\s=]*|--?[\w-]+=)$/;
const HEADER_RE = /(?:^|\n|\\[nr])[\w-]+:\s*$/;
/** `-e "NAME=..."` and `export "NAME=..."`, but not `bash -c "NAME=...; ..."` */
const ASSIGNED_RE = /^[\w.-]+=$/;
const BEHIND_OPTION_RE = /(?:^|\s)(?:-(?![a-z]*c\s)[\w-]+[\s=]+|(?:export|env)\s+)$/;
const LOOKBACK_CHARS = 200;

const LINE_START_RE = /(?:^|[\r\n])[ \t]*$/;
/** `Bearer ` in front of what is secret in a header. */
const SCHEME_RE = /[ \t]*(?:(?:Bearer|Basic|Digest|Token|ApiKey|Negotiate)[ \t]+)?/iy;

/** Lines that go into a file as they are: `cat > .env <<EOF`. A script written like this is one that may run. */
const WRITES_LINES_RE = /\b(?:cat|tee)\b(?!.*\|)/;
const NAMES_SHELL_RE = /\b(?:sh|bash|zsh|dash|ksh|fish|eval|source)\b/;
const HERE_MARK_RE = /(?<!<)<<(-?)[ \t]*(["'\\]?)([\w.-]+)/;

const isDouble = (quote: string): boolean => quote.endsWith('"');
const isSingle = (quote: string | undefined): boolean => quote === "'" || quote === QUOTE_IN_QUOTES;

interface WrittenLines {
  readonly start: number;
  readonly end: number;
  /** `<<'EOF'`: no `$(...)` runs in them. */
  readonly isPlain: boolean;
  /** Where something runs in them, and the last of these places that was asked about. */
  code?: readonly Interval[] | undefined;
  lastCode: number;
}

export class ShellCode {
  private written: readonly WrittenLines[] | undefined;
  private lastWritten = 0;

  constructor(private readonly scan: TextScan) {}

  private quotesAround(at: number): readonly string[] {
    const around = QUOTES.filter((quote) => this.scan.isInQuotes(quote, at));
    return around.includes('"') ? around : around.filter((quote) => quote !== '\\"');
  }

  private isCode(at: number): boolean {
    CODE_HERE_RE.lastIndex = at;
    return CODE_HERE_RE.test(this.scan.text);
  }

  private firstCode(start: number, end: number): number {
    const at = this.scan.text.slice(start, end).search(CODE_RE);
    return at === -1 ? end : start + at;
  }

  /** The end of a value in lines that are only written into a file, or `undefined` when it stands elsewhere. */
  private endInWrittenLines(start: number, end: number): number | undefined {
    const written = this.written ??= readWrittenLines(this.scan.text);
    // Values are asked about from front to back mostly.
    if (start < (written[this.lastWritten]?.start ?? 0)) this.lastWritten = 0;
    while (this.lastWritten < written.length && written[this.lastWritten]!.end <= start) this.lastWritten += 1;
    const lines = written[this.lastWritten];
    if (lines === undefined || start < lines.start) return undefined;
    if (lines.isPlain) return end;
    // `$(...)` in the lines is a command like any other.
    const code = (lines.code ??= readCodeIn(this.scan.text, lines.start, lines.end));
    if (start < (code[lines.lastCode]?.start ?? 0)) lines.lastCode = 0;
    while (lines.lastCode < code.length && code[lines.lastCode]!.end <= start) lines.lastCode += 1;
    return start >= (code[lines.lastCode]?.start ?? Infinity) ? undefined : this.firstCode(start, end);
  }

  /** The end of a value from `start` to `end` that isn't a word of the command (`<password>...</password>`), or the first code in it. */
  endOfText(start: number, end: number): number {
    const at = this.firstCode(start, end);
    return at === end ? end : this.endInWrittenLines(start, end) ?? at;
  }

  /** The end of the header whose name stands at `nameStart` and whose value goes from `start` to `end`, or the first code in it. */
  endOfHeader(nameStart: number, start: number, end: number): number {
    const { text } = this.scan;
    const written = this.endInWrittenLines(start, end);
    if (written !== undefined) return written;
    if (LINE_START_RE.test(text.slice(Math.max(0, nameStart - LOOKBACK_CHARS), nameStart))) {
      return Math.min(this.firstCode(start, end), endOfUnpairedQuote(text, start, end));
    }
    SCHEME_RE.lastIndex = start;
    SCHEME_RE.test(text);
    return this.endOfWord(start, end, Math.min(end, SCHEME_RE.lastIndex));
  }

  /**
   * The end of a value from `start` to `end` that is a word of the command or the end of one, or the first code in it.
   * What stands in front of `from` belongs to the value in any case.
   */
  endOfWord(start: number, end: number, from = start): number {
    const { text } = this.scan;
    if (!MAY_BE_CODE_RE.test(text.slice(start, end))) return end;
    const written = this.endInWrittenLines(start, end);
    if (written !== undefined) return written;
    const around = this.quotesAround(start);
    const isInDouble = around.some(isDouble);
    const isInSingle = around.includes("'");
    const outer = this.quoteOfValue(start, around);
    // The command is given to another shell, which runs `\$(...)` as well.
    const isNested = around.some((one) => one !== outer);
    const isInText = around.includes('"') && outer !== '"';
    let quote: string | undefined = outer;
    for (let at = from; at < end;) {
      const ch = text[at]!;
      if ((!isSingle(quote) || isInDouble) && this.isCode(at)) return at;
      if (isNested && ch === '\\' && this.isCode(at + 1)) return at;
      if (quote !== undefined) {
        if (!text.startsWith(quote, at)) {
          at += ch === '\\' && !isSingle(quote) ? this.escaped(at, isInText) : 1;
          continue;
        }
        const behind = at + quote.length;
        if (quote === outer && (behind >= text.length || ENDS_WORD_RE.test(text[behind]!))) return at;
        quote = undefined;
        at = behind;
        continue;
      }
      if (ENDS_WORD_RE.test(ch)) return at;
      const opening = isInSingle && text.startsWith(QUOTE_IN_QUOTES, at)
        ? QUOTE_IN_QUOTES
        : QUOTES.find((one) => text.startsWith(one, at) && (one !== '\\"' || around.includes('"')));
      if (opening === undefined) {
        at += ch === '\\' ? this.escaped(at, isInText) : 1;
        continue;
      }
      // It closes what the whole command stands in.
      if (opening !== outer && around.includes(opening)) return at;
      quote = opening;
      at += opening.length;
    }
    return end;
  }

  /** How many signs belong to the backslash at `at`. `isInText`: in `bash -c "..."` the inner shell reads `\\;` as `\;` and `\\\"` as `\"`. */
  private escaped(at: number, isInText: boolean): number {
    const { text } = this.scan;
    if (!isInText || text[at + 1] !== '\\' || text[at + 2] === '"' || this.isCode(at + 2) || this.isCode(at + 3)) return 2;
    return text[at + 2] === '\\' ? 4 : 3;
  }

  /** The quote that ends the value, when it opened right in front of it or of its name. */
  private quoteOfValue(start: number, around: readonly string[]): string | undefined {
    const { text } = this.scan;
    let quote: string | undefined;
    let from = -1;
    for (const one of around) {
      let at = text.lastIndexOf(one, start - one.length);
      while (one.length === 1 && at > 0 && (text[at - 1] === '\\' || (one === "'" && /[A-Za-z]'[A-Za-z]/.test(text.slice(at - 1, at + 2))))) at = text.lastIndexOf(one, at - 1);
      if (at > from) [quote, from] = [one, at];
    }
    if (quote === undefined) return undefined;
    const first = from + quote.length;
    if (quote === "'" && text.startsWith(QUOTE_IN_QUOTES, first - QUOTE_IN_QUOTES.length)) quote = QUOTE_IN_QUOTES;
    const between = text.slice(Math.max(first, start - LOOKBACK_CHARS), start);
    if (HEADER_RE.test(between)) return quote;
    if (start - first > LOOKBACK_CHARS) return undefined;
    if (IN_WORD_RE.test(between)) return quote;
    return ASSIGNED_RE.test(between) && BEHIND_OPTION_RE.test(text.slice(Math.max(0, from - LOOKBACK_CHARS), from)) ? quote : undefined;
  }
}

/** Where a quote closes on a line on which it doesn't open: `"Name: value\nAuthorization: ..." | ...`, or the end of the line. */
function endOfUnpairedQuote(text: string, start: number, end: number): number {
  const line = text.slice(start, end);
  let first = end;
  for (const quoteRe of [/(?<!\\)"/g, /(?<!\\)'/g]) {
    const places = [...line.matchAll(quoteRe)].map(({ index }) => index);
    if (places.length % 2 === 0) continue;
    const closing = places.find((at) => at + 1 >= line.length || ENDS_WORD_RE.test(line[at + 1]!));
    if (closing !== undefined) first = Math.min(first, start + closing);
  }
  return first;
}

function readWrittenLines(text: string): readonly WrittenLines[] {
  const found: WrittenLines[] = [];
  for (let at = text.indexOf('<<'); at !== -1;) {
    const lineEnd = text.indexOf('\n', at);
    if (lineEnd === -1) break;
    const line = text.slice(text.lastIndexOf('\n', at) + 1, lineEnd);
    const mark = WRITES_LINES_RE.test(line) && !NAMES_SHELL_RE.test(line) ? HERE_MARK_RE.exec(line) : null;
    let next = lineEnd;
    if (mark !== null) {
      const [, dash = '', quote = '', word = ''] = mark;
      next = endOfWrittenLines(text, lineEnd, word, dash !== '');
      found.push({ start: lineEnd + 1, end: next, isPlain: quote !== '', lastCode: 0 });
    }
    at = text.indexOf('<<', next);
  }
  return found;
}

/** `$(...)` and what stands in backticks from `start` to `end`. */
function readCodeIn(text: string, start: number, end: number): readonly Interval[] {
  const found: Interval[] = [];
  const signs = /[()`]/g;
  signs.lastIndex = start;
  let from = -1;
  let open = 0;
  for (let sign = signs.exec(text); sign !== null && sign.index < end; sign = signs.exec(text)) {
    const { index } = sign;
    if (from === -1) {
      if (sign[0] === '`' || (sign[0] === '(' && text[index - 1] === '$')) [from, open] = [index, sign[0] === '`' ? 0 : 1];
      continue;
    }
    if (open === 0 ? sign[0] !== '`' : sign[0] === '`') continue;
    if (open > 0) open += sign[0] === '(' ? 1 : -1;
    if (open > 0) continue;
    found.push({ start: from, end: index + 1 });
    from = -1;
  }
  if (from !== -1) found.push({ start: from, end });
  return found;
}

/** Where the line stands that holds nothing but `word`, or the end of the text. */
function endOfWrittenLines(text: string, from: number, word: string, isIndented: boolean): number {
  for (let at = text.indexOf(word, from); at !== -1; at = text.indexOf(word, at + 1)) {
    const end = at + word.length;
    if (end < text.length && !/[\r\n]/.test(text[end]!)) continue;
    let start = at;
    while (isIndented && text[start - 1] === '\t') start -= 1;
    if (text[start - 1] === '\n') return start;
  }
  return text.length;
}
