/** What tells who the owner is: the home folder, the user name and the values of the profile. */
import type { ExportRedactionContext } from './index.ts';
import { isOrdinaryName } from './ordinary-names.ts';
import type { RedactionSpan } from './spans.ts';

/** Next to one of these, a short value or a name is a part of another word. */
const WORD = '[\\p{L}\\p{N}_]';
const WORD_BEHIND = new RegExp(`^${WORD}`, 'u');
const WORD_IN_FRONT = new RegExp(`${WORD}$`, 'u');
/** The name of a folder or a user is never longer, so more dots and hyphens than this are no part of one. */
const LONGEST_NAME = 255;
/** Stands for what is hidden already. No value has it, and next to it nothing is a part of a word. */
export const HIDDEN = '\0';

/** Places in a text between two parts that are shown apart, although no blank stands there. */
export type Breaks = ReadonlySet<number>;
const NO_BREAKS: Breaks = new Set();

/**
 * When a value is a part of a longer word that goes on next to it, and then isn't hidden: never, when it goes on right
 * there, or also with dots and hyphens in between, as in `/home/alice.old`, but not in `It is in /home/alice.`
 */
type Joins = 'never' | 'words' | 'names';

const isMark = (character: string | undefined): boolean => character === '.' || character === '-';

/**
 * Where a name would go on that ends at a place, or begins there and goes on in front of it: past the dots and hyphens.
 * Undefined when it can't, however the text goes on.
 */
function pastMarks(text: string, at: number, step: 1 | -1, breaks: Breaks): number | undefined {
  for (let to = at; !breaks.has(to) && Math.abs(to - at) <= LONGEST_NAME; to += step) {
    if (!isMark(text[step > 0 ? to : to - 1])) return to;
  }
  return undefined;
}

/** Where what stands behind a value decides whether it is a part of a longer word. */
function whereItGoesOn(text: string, end: number, joins: Joins, breaks: Breaks): number | undefined {
  if (joins === 'names') return pastMarks(text, end, 1, breaks);
  return joins === 'never' || breaks.has(end) ? undefined : end;
}

function whereItCameFrom(text: string, start: number, joins: Joins, breaks: Breaks): number | undefined {
  if (joins === 'names') return pastMarks(text, start, -1, breaks);
  return joins === 'never' || breaks.has(start) ? undefined : start;
}

const isWordBehind = (text: string, at: number | undefined): boolean => at !== undefined && WORD_BEHIND.test(text.slice(at, at + 2));
const isWordInFront = (text: string, at: number | undefined): boolean => at !== undefined && WORD_IN_FRONT.test(text.slice(Math.max(0, at - 2), at));

/** As much of the end of a text as tells whether something of the identity that comes next is a part of a longer word. */
export function endToKeep(text: string, end: number, breaks: Breaks): string {
  const last = pastMarks(text, end, -1, breaks);
  return last === undefined ? HIDDEN : text.slice(Math.max(0, last - 2), end);
}

interface Value {
  readonly text: string;
  readonly replacement: string;
  /** Finds it in upper and lower case, as paths may be written on macOS and Windows. */
  readonly pattern: RegExp;
  /** Without the difference between upper and lower case. */
  readonly folded: string;
  readonly joinsInFront: Joins;
  readonly joinsBehind: Joins;
  /** A name that can be an ordinary word as well, such as Will or Rose. It isn't meant where all of it is in small letters. */
  readonly isWordAsWell: boolean;
}

const ONE_WORD = /^[\p{L}\p{M}'’]+$/u;
const isInSmallLetters = (text: string): boolean => text === text.toLowerCase();

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const fold = (text: string): string => text.toLowerCase().toUpperCase();

function hiding(text: string, replacement: string, joinsInFront: Joins, joinsBehind: Joins, isWordAsWell = false): Value {
  return { text, replacement, pattern: new RegExp(escapeRegExp(text), 'giu'), folded: fold(text), joinsInFront, joinsBehind, isWordAsWell };
}

/** The ways a home folder is written, on Windows also with its backslashes doubled or turned. */
function homeFolders(folder: string): readonly Value[] {
  const home = folder.replace(/[\\/]+$/, '');
  const name = home.slice(Math.max(home.lastIndexOf('/'), home.lastIndexOf('\\')) + 1);
  if (name === home || name === '') return [];
  const ways = home.includes('\\') ? [home.replaceAll('\\', '\\\\'), home, home.replaceAll('\\', '/')] : [home];
  return ways.map((way) => hiding(way, `${way.slice(0, -name.length)}[REDACTED]`, 'never', 'names'));
}

/** In front of the name of a user, in a path or a setting. */
const IN_FRONT_OF_USER = ['/home/', '/Users/', '\\\\Users\\\\', '\\Users\\', '/media/', 'USERNAME=', 'LOGNAME=', 'USER=', '~'];

/** One that is an everyday word is only hidden where it can't be anything else than the name of a user. */
function userNames(name: string): readonly Value[] {
  const hidden = '[REDACTED]';
  if (!isOrdinaryName(name)) return [hiding(name, hidden, 'names', 'names')];
  return [
    ...IN_FRONT_OF_USER.map((front) => hiding(`${front}${name}`, `${front}${hidden}`, 'never', 'names')),
    hiding(`${name}@`, `${hidden}@`, 'names', 'never'),
    // Whose a file is, as `ls` and `chown` write it
    ...[' ', ':'].map((between) => hiding(`${name}${between}${name}`, `${hidden}${between}${hidden}`, 'names', 'names')),
    hiding(`${name}  staff`, `${hidden}  staff`, 'names', 'names'),
  ];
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
        .map((value) => {
          const joins = value.length <= 4 ? 'words' : 'never';
          return hiding(value, '[REDACTED_PROFILE]', joins, joins, ONE_WORD.test(value) && !isInSmallLetters(value));
        }),
      ...(homeDirectory ? homeFolders(homeDirectory) : []),
      ...(user ? userNames(user) : []),
    ];
    this.longest = Math.max(0, ...this.values.map(({ text }) => text.length));
    const firsts = this.values.map(({ text }) => escapeRegExp(String.fromCodePoint(text.codePointAt(0)!)));
    this.firsts = new RegExp(firsts.join('|') || '(?!)', 'giu');
  }

  /** Where in a text something of it stands, from a place on. At one of the `breaks` a word ends, whatever stands behind it. */
  find(text: string, from = 0, breaks: Breaks = NO_BREAKS): readonly RedactionSpan[] {
    const found: RedactionSpan[] = [];
    let left = text;
    for (const { pattern, replacement, joinsInFront, joinsBehind, isWordAsWell } of this.values) {
      let looked = '';
      let upTo = 0;
      pattern.lastIndex = from;
      for (let match = pattern.exec(left); match; match = pattern.exec(left)) {
        const end = match.index + match[0].length;
        const isOther = (isWordAsWell && isInSmallLetters(match[0]))
          || isWordInFront(left, whereItCameFrom(left, match.index, joinsInFront, breaks))
          || isWordBehind(left, whereItGoesOn(left, end, joinsBehind, breaks));
        if (isOther) {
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

  /** Where the first value begins that may reach over `end`, or that ends before it and is only hidden if what stands there is, or isn't a word. */
  private firstAcross(text: string, from: number, end: number, breaks: Breaks): number | undefined {
    let marks = 0;
    while (marks <= LONGEST_NAME && isMark(text[end - marks - 1])) marks += 1;
    const window = Math.max(from, end - marks - this.longest);
    for (const { index } of text.slice(window, end).matchAll(this.firsts)) {
      const start = window + index;
      const reaches = this.values.some((value, order) => {
        const valueEnd = start + value.text.length;
        if (valueEnd < end - marks || !value.folded.startsWith(fold(text.slice(start, valueEnd)))) return false;
        if (valueEnd <= end) {
          const goesOnAt = whereItGoesOn(text, valueEnd, value.joinsBehind, breaks);
          if (goesOnAt === undefined || goesOnAt < end || (goesOnAt < text.length && !isWordBehind(text, goesOnAt))) return false;
        }
        return this.mayBeginAt(text, start, order, breaks);
      });
      if (reaches) return start;
    }
    return undefined;
  }

  /** Whether a value may begin at a place: not in the middle of a word, unless what is in front of it is hidden before it is looked for. */
  private mayBeginAt(text: string, at: number, order: number, breaks: Breaks): boolean {
    const cameFrom = whereItCameFrom(text, at, this.values[order]!.joinsInFront, breaks);
    if (cameFrom === undefined || !isWordInFront(text, cameFrom)) return true;
    return this.values.slice(0, order).some((other, earlier) => {
      for (let end = cameFrom; end <= at; end += 1) {
        const start = end - other.text.length;
        if (start >= 0
          && fold(text.slice(start, end)) === other.folded
          && !isWordBehind(text, whereItGoesOn(text, end, other.joinsBehind, breaks))
          && this.mayBeginAt(text, start, earlier, breaks)) return true;
      }
      return false;
    });
  }
}
