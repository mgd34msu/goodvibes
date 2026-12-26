/** What tells who the owner is: the home folder, the user name and the values of the profile. */
import type { ExportRedactionContext } from './index.ts';
import type { RedactionSpan } from './spans.ts';

/** Next to one of these, a short value or a name is a part of another word, as in `/home/alice.old`. */
const WORD = '[\\p{L}\\p{N}_]';
const NAME = '[\\p{L}\\p{N}_.-]';
/** Stands for what is hidden already. No value has it, and next to it nothing is a part of a word. */
export const HIDDEN = '\0';

/** Places in a text between two parts that are shown apart, although no blank stands there. */
export type Breaks = ReadonlySet<number>;
const NO_BREAKS: Breaks = new Set();

interface Value {
  readonly text: string;
  readonly replacement: string;
  /** Finds it in upper and lower case, as paths may be written on macOS and Windows. */
  readonly pattern: RegExp;
  /** Without the difference between upper and lower case. */
  readonly folded: string;
  /** What may not stand in front of it. */
  readonly notAfter: RegExp | undefined;
  /** What may not follow it. */
  readonly notBefore: RegExp | undefined;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const fold = (text: string): string => text.toLowerCase().toUpperCase();

function hiding(text: string, replacement: string, { notAfter = '', notBefore = '' } = {}): Value {
  return {
    text,
    replacement,
    pattern: new RegExp(escapeRegExp(text), 'giu'),
    folded: fold(text),
    notAfter: notAfter ? new RegExp(`${notAfter}$`, 'u') : undefined,
    notBefore: notBefore ? new RegExp(`^${notBefore}`, 'u') : undefined,
  };
}

/** The ways a home folder is written, on Windows also with its backslashes doubled or turned. */
function homeFolders(folder: string): readonly Value[] {
  const home = folder.replace(/[\\/]+$/, '');
  const name = home.slice(Math.max(home.lastIndexOf('/'), home.lastIndexOf('\\')) + 1);
  if (name === home || name === '') return [];
  const ways = home.includes('\\') ? [home.replaceAll('\\', '\\\\'), home, home.replaceAll('\\', '/')] : [home];
  return ways.map((way) => hiding(way, `${way.slice(0, -name.length)}[REDACTED]`, { notBefore: NAME }));
}

export class Identity {
  /** It rarely changes, and is asked for with every line of a log and every piece of a reply. */
  private static latest: { readonly key: string; readonly identity: Identity } | undefined;

  /** In the order in which they are looked for: a longer one, such as an e-mail address, may have a shorter one in it. */
  private readonly values: readonly Value[];
  private readonly longest: number;
  /** Finds the first characters of all of them. */
  private readonly firsts: RegExp;

  static of(context: ExportRedactionContext): Identity {
    const key = JSON.stringify([context.homeDirectory, context.userName, context.profileValues]);
    if (Identity.latest?.key !== key) Identity.latest = { key, identity: new Identity(context) };
    return Identity.latest.identity;
  }

  private constructor({ homeDirectory, userName, profileValues = [] }: ExportRedactionContext) {
    const user = userName?.trim();
    this.values = [
      ...profileValues
        .filter((value) => value.length >= 2)
        .sort((a, b) => b.length - a.length)
        .map((value) => hiding(value, '[REDACTED_PROFILE]', value.length <= 4 ? { notAfter: WORD, notBefore: WORD } : {})),
      ...(homeDirectory ? homeFolders(homeDirectory) : []),
      ...(user ? [hiding(user, '[REDACTED]', { notAfter: NAME, notBefore: NAME })] : []),
    ];
    this.longest = Math.max(0, ...this.values.map(({ text }) => text.length));
    const firsts = this.values.map(({ text }) => escapeRegExp(String.fromCodePoint(text.codePointAt(0)!)));
    this.firsts = new RegExp(firsts.join('|') || '(?!)', 'giu');
  }

  /** Where in a text something of it stands, from a place on. At one of the `breaks` a word ends, whatever stands behind it. */
  find(text: string, from = 0, breaks: Breaks = NO_BREAKS): readonly RedactionSpan[] {
    const found: RedactionSpan[] = [];
    let left = text;
    for (const { pattern, replacement, notAfter, notBefore } of this.values) {
      let looked = '';
      let upTo = 0;
      pattern.lastIndex = from;
      for (let match = pattern.exec(left); match; match = pattern.exec(left)) {
        const end = match.index + match[0].length;
        const isInWord = (!breaks.has(match.index) && notAfter?.test(left.slice(Math.max(0, match.index - 2), match.index)))
          || (!breaks.has(end) && notBefore?.test(left.slice(end, end + 2)));
        if (isInWord) {
          pattern.lastIndex = match.index + (left.codePointAt(match.index)! > 0xffff ? 2 : 1);
          continue;
        }
        found.push({ start: match.index, end, replacement, priority: 0 });
        looked += left.slice(upTo, match.index) + HIDDEN.repeat(match[0].length);
        upTo = end;
      }
      if (upTo > 0) left = looked + left.slice(upTo);
    }
    return found.sort((a, b) => a.start - b.start);
  }

  /**
   * Up to where nothing that is written after a text can change what is hidden in it: nothing of the identity may begin
   * before that and end behind it, however the text goes on.
   */
  settledIn(text: string, from: number, breaks: Breaks = NO_BREAKS): number {
    let end = text.length;
    while (true) {
      const start = this.firstAcross(text, from, end, breaks);
      if (start === undefined) return end;
      end = start;
    }
  }

  /** Where the first value begins that may reach over `end`, or that ends there and is only hidden if what follows it is. */
  private firstAcross(text: string, from: number, end: number, breaks: Breaks): number | undefined {
    const window = Math.max(from, end - this.longest);
    for (const { index } of text.slice(window, end).matchAll(this.firsts)) {
      const start = window + index;
      const reaches = this.values.some((value, order) => {
        const valueEnd = start + value.text.length;
        if (valueEnd < end || !value.folded.startsWith(fold(text.slice(start, valueEnd)))) return false;
        if (valueEnd === end && (breaks.has(end) || !(end === text.length ? value.notBefore : value.notBefore?.test(text.slice(end, end + 2))))) return false;
        return this.mayBeginAt(text, start, order, breaks);
      });
      if (reaches) return start;
    }
    return undefined;
  }

  /** Whether a value may begin at a place: not in the middle of a word, unless what is in front of it is hidden before it is looked for. */
  private mayBeginAt(text: string, at: number, order: number, breaks: Breaks): boolean {
    if (breaks.has(at) || !this.values[order]!.notAfter?.test(text.slice(Math.max(0, at - 2), at))) return true;
    return this.values.slice(0, order).some((other, earlier) => {
      const start = at - other.text.length;
      return start >= 0
        && fold(text.slice(start, at)) === other.folded
        && !other.notBefore?.test(text.slice(at, at + 2))
        && this.mayBeginAt(text, start, earlier, breaks);
    });
  }
}
