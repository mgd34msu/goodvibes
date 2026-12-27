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
/** `-e "NAME=..."`, but not `bash -c "NAME=...; ..."` */
const ASSIGNED_RE = /^[\w.-]+=$/;
const BEHIND_OPTION_RE = /(?:^|\s)-(?![a-z]*c\s)[\w-]+[\s=]+$/;
const LOOKBACK_CHARS = 200;

const isDouble = (quote: string): boolean => quote.endsWith('"');
const isSingle = (quote: string | undefined): boolean => quote === "'" || quote === QUOTE_IN_QUOTES;

export class ShellCode {
  constructor(private readonly scan: TextScan) {}

  private quotesAround(at: number): readonly string[] {
    const around = QUOTES.filter((quote) => this.scan.isInQuotes(quote, at));
    return around.includes('"') ? around : around.filter((quote) => quote !== '\\"');
  }

  private isCode(at: number): boolean {
    CODE_HERE_RE.lastIndex = at;
    return CODE_HERE_RE.test(this.scan.text);
  }

  /** The end of a value from `start` to `end` that isn't a word of the command (`<password>...</password>`), or the first code in it. */
  endOfText(start: number, end: number): number {
    const at = this.scan.text.slice(start, end).search(CODE_RE);
    if (at === -1) return end;
    const around = this.quotesAround(start);
    return around.includes("'") && !around.some(isDouble) ? end : start + at;
  }

  /** The end of a value from `start` to `end` that is a word of the command or the end of one, or the first code in it. */
  endOfWord(start: number, end: number): number {
    const { text } = this.scan;
    if (!MAY_BE_CODE_RE.test(text.slice(start, end))) return end;
    const around = this.quotesAround(start);
    const isInDouble = around.some(isDouble);
    const isInSingle = around.includes("'");
    const outer = this.quoteOfValue(start, around);
    // The command is given to another shell, which runs `\$(...)` as well.
    const isNested = around.some((one) => one !== outer);
    let quote: string | undefined = outer;
    for (let at = start; at < end;) {
      const ch = text[at]!;
      if ((!isSingle(quote) || isInDouble) && this.isCode(at)) return at;
      if (isNested && ch === '\\' && this.isCode(at + 1)) return at;
      if (quote !== undefined) {
        if (!text.startsWith(quote, at)) {
          at += ch === '\\' && !isSingle(quote) ? 2 : 1;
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
        at += ch === '\\' ? 2 : 1;
        continue;
      }
      // It closes what the whole command stands in.
      if (opening !== outer && around.includes(opening)) return at;
      quote = opening;
      at += opening.length;
    }
    return end;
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
