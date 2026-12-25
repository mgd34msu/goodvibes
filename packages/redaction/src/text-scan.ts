interface Stretch {
  readonly from: number;
  readonly to: number;
}

export const HEADER_END_RE = /[\r\n]/g;
const SPACE_RE = /\s/g;
/** Values are short nearly always. Only for longer ones it pays to work out all ends in a stretch at once. */
const MAX_WALK_CHARS = 1_000;

export function isLetter(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z]/.test(ch);
}

/**
 * A text that is looked through from front to back, one name after the other. What was found far ahead or far behind is
 * remembered, so that a long line or a long value is not read again for each name in it: the time grows with the text and
 * not with its square.
 */
export class TextScan {
  private found: Map<RegExp, Stretch> | undefined;
  private quotes: Map<string, { readonly at: number; readonly count: number }> | undefined;
  private levels: (Stretch & { readonly ends: Int32Array }) | undefined;

  /** In a log, a closing quote behind a hidden value stays. */
  constructor(readonly text: string, readonly isLog = false) {}

  /** Where `re` (with the flag `g`) is found next from `at` on, or the length of the text. */
  next(re: RegExp, at: number): number {
    const last = this.found?.get(re);
    if (last && at >= last.from && at <= last.to) return last.to;
    re.lastIndex = at;
    const to = re.exec(this.text)?.index ?? this.text.length;
    (this.found ??= new Map()).set(re, { from: at, to });
    return to;
  }

  /** Whether an odd number of these quotes (`"`, `'` or, escaped, `\"`) stands on its line in front of `at`, so that it stands in them. */
  isInQuotes(quote: string, at: number): boolean {
    const { text } = this;
    const isQuote = (i: number): boolean =>
      !(quote.length === 1 && text[i - 1] === '\\') && !(quote === "'" && isLetter(text[i - 1]) && isLetter(text[i + 1]));
    const last = this.quotes?.get(quote);
    const goesOn = last !== undefined && last.at <= at;
    const from = goesOn ? last.at : text.lastIndexOf('\n', at - 1) + 1;
    const part = text.slice(from, at);
    const lineBreak = part.lastIndexOf('\n');
    let count = goesOn && lineBreak === -1 ? last.count : 0;
    for (let i = part.indexOf(quote, lineBreak + 1); i !== -1; i = part.indexOf(quote, i + 1)) {
      if (isQuote(from + i)) count += 1;
    }
    (this.quotes ??= new Map()).set(quote, { at, count });
    return count % 2 === 1;
  }

  /** The value from `at` to `end`, without the quote behind it that closes the text its name stands in (`"password: secret"`). */
  endInQuotes(nameStart: number, at: number, end: number): number {
    const { text } = this;
    let from = end;
    while (from > at + 1 && /[)\]},;.:!?>"'`\\]/.test(text[from - 1]!)) from -= 1;
    for (let i = from; i < end; i += 1) {
      const quote = /^\\?["'`]/.exec(text.slice(i, i + 2))?.[0];
      if (quote === undefined) continue;
      if (this.isInQuotes(quote, nameStart)) return i;
      i += quote.length - 1;
    }
    return end;
  }

  /** From `at` on, the first space, or the first comma, semicolon or closing bracket that is not inside brackets opened after `at`. */
  endInBrackets(at: number): number {
    const { text, levels } = this;
    if (levels && at >= levels.from && at <= levels.to) return levels.ends[at - levels.from]!;
    let depth = 0;
    for (let i = at; i < text.length; i += 1) {
      if (i - at > MAX_WALK_CHARS) return this.readLevels(at);
      const ch = text[i]!;
      if (/\s/.test(ch)) return i;
      if (ch === '{' || ch === '[') depth += 1;
      else if (ch === '}' || ch === ']' || ch === ',' || ch === ';') {
        if (depth === 0) return i;
        if (ch === '}' || ch === ']') depth -= 1;
      }
    }
    return text.length;
  }

  /** Works out `endInBrackets` for every place from `from` up to the next space. */
  private readLevels(from: number): number {
    const { text } = this;
    const to = this.next(SPACE_RE, from);
    const ends = new Int32Array(to - from + 1);
    ends[to - from] = to;
    const closing: number[] = [];
    for (let i = to - 1; i >= from; i -= 1) {
      const ch = text[i]!;
      let end = ends[i + 1 - from]!;
      if (ch === '{' || ch === '[') {
        const close = closing.pop();
        end = close === undefined ? to : ends[close + 1 - from]!;
      } else if (ch === '}' || ch === ']' || ch === ',' || ch === ';') {
        end = i;
        if (ch === '}' || ch === ']') closing.push(i);
      }
      ends[i - from] = end;
    }
    this.levels = { from, to, ends };
    return ends[0]!;
  }
}
