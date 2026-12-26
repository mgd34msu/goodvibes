import { standsOutAsSecret } from './credential-names.ts';
import { isMadeUpName, readTalk, sentenceEnd, valuesIn } from './sentences.ts';
import type { Interval } from './spans.ts';
import { HEADER_END_RE, type TextScan } from './text-scan.ts';

/**
 * What a log hides behind a credential's name besides the first word, where a value stands without quotes in a text:
 * the key in `API key: set <key> in the settings`, all of `password: correct horse battery staple`, and what YAML writes
 * over a whole line or several.
 */

/** A further word of a passphrase. What an address, a time or the next name is made of ends it. */
const PHRASE_WORD_RE = /[^\S\r\n]+[\p{L}\p{M}\p{N}'’!?&#$%*+@^~_-]+(?=[\s,;"'`)\]}\\]|\.(?:\W|$)|$)/uy;
/** Where another matter begins: `API key: not set, request 8f3a2bc9d1 failed`, `token: set user: dan` */
const CLAUSE_END_RE = /[,;.](?=\s|$)|\s[\w.-]{1,64}["']?\s?[:=]/;
const SECOND_WORD_RE = /^[^\S\r\n]+([^\s"'`,;)\]}]+)/;

const MARKER_BEHIND_RE = /[^\S\r\n]+["'`(*]*\[REDACTED/y;

/** So many words where code may stand too: `password: string or null`. */
const LEAST_WORDS_AFTER_CODE = 4;

export interface TextSite {
  readonly scan: TextScan;
  readonly name: string;
  readonly nameStart: number;
  /** Where the first word behind the name starts and ends. */
  readonly at: number;
  readonly wordEnd: number;
  /** The first word may be code too, and is not hidden by itself. */
  readonly isCode: boolean;
}

export function secretsInText({ scan, name, nameStart, at, wordEnd, isCode }: TextSite): Interval[] {
  const { text } = scan;
  const end = Math.max(wordEnd, sentenceEnd(scan, nameStart, at));
  const isMadeUp = isMadeUpName(name);
  const talk = readTalk(text, nameStart, at, end);
  const values = readValues(text, talk.isSentence, { at, wordEnd, end, isCode, isMadeUp });
  // What stands out is the password, and the words around it are none: `password: <password> from 10.0.0.1`
  const isFound = (talk.isSentence && values.length > 0) || standsOutAsSecret(text.slice(at, wordEnd));
  if (!isMadeUp || isFound || text[wordEnd - 1] === '.') return values;
  let phraseEnd = wordEnd;
  let words = 1;
  for (PHRASE_WORD_RE.lastIndex = wordEnd; phraseEnd < end && PHRASE_WORD_RE.test(text); words += 1) phraseEnd = Math.min(end, PHRASE_WORD_RE.lastIndex);
  // Hidden before: `password: not the old one but [REDACTED]`
  MARKER_BEHIND_RE.lastIndex = phraseEnd;
  return !MARKER_BEHIND_RE.test(text) && words >= (isCode ? LEAST_WORDS_AFTER_CODE : 2) && !talk.isAboutPassword(isCode) ? [{ start: at, end: phraseEnd }] : values;
}

/** The passwords and keys among the words, which show by themselves that they are one. */
function readValues(
  text: string,
  isSentence: boolean,
  { at, wordEnd, end, isCode, isMadeUp }: Omit<TextSite, 'scan' | 'name' | 'nameStart'> & { readonly end: number; readonly isMadeUp: boolean },
): Interval[] {
  const rest = text.slice(wordEnd, end);
  if (isCode && !isSentence) {
    const second = SECOND_WORD_RE.exec(rest);
    if (!second || !standsOutAsSecret(second[1]!)) return [];
    const secondEnd = wordEnd + second[0].length;
    return [{ start: secondEnd - second[1]!.length, end: secondEnd }];
  }
  const part = isSentence && !isCode ? text.slice(at, end) : text.slice(at, wordEnd) + rest.slice(0, CLAUSE_END_RE.exec(rest)?.index);
  return [...valuesIn(part, isMadeUp && !isCode)].map((value) => withSigns(text, at + value.start, at + value.end, end));
}

/** Signs next to a password may belong to it: `use Swordfish!` */
function withSigns(text: string, start: number, end: number, textEnd: number): Interval {
  let [first, last] = [start, end];
  while (text[first - 1] === '*') first -= 1;
  while (last < textEnd && /[*!?]/.test(text[last]!)) last += 1;
  return { start: first, end: last };
}

/** The end of a line of YAML, also of one in quotes, where it is written `\n`. */
const QUOTED_LINE_END_RE = /[\r\n]|(?:\\r)?\\n|\\?["'](?=[\s,}\]]|$)|\\"(?=")/g;
const COMMENT_RE = /[ \t]#/g;
const LINE_BREAK_RE = /\r?\n|(?:\\r)?\\n/y;
const BLOCK_START_RE = /[|>][+\d-]{0,2}[ \t]*(?=\r?\n|(?:\\r)?\\n)/y;

function yamlLineEndAt(scan: TextScan, nameStart: number): (at: number) => number {
  const isQuoted = ['"', '\'', '\\"'].some((quote) => scan.isInQuotes(quote, nameStart));
  return (at) => scan.next(isQuoted ? QUOTED_LINE_END_RE : HEADER_END_RE, at);
}

/** `password: |` and the lines below it that stand further in than its name. */
export function yamlBlockAt(scan: TextScan, nameStart: number, at: number): Interval | undefined {
  const { text } = scan;
  BLOCK_START_RE.lastIndex = at;
  if (!BLOCK_START_RE.test(text)) return undefined;
  let lineBreak = BLOCK_START_RE.lastIndex;
  const before = /(?:^|[\r\n]|\\n)([ \t]*(?:- +)*)["']?$/.exec(text.slice(Math.max(0, nameStart - 200), nameStart));
  const indent = before?.[1]!.length ?? 0;
  const endOf = yamlLineEndAt(scan, nameStart);
  let block: Interval | undefined;
  for (;;) {
    LINE_BREAK_RE.lastIndex = lineBreak;
    if (!LINE_BREAK_RE.test(text)) break;
    let start = LINE_BREAK_RE.lastIndex;
    const lineStart = start;
    while (text[start] === ' ' || text[start] === '\t') start += 1;
    const end = endOf(start);
    if (end > start) {
      if (start - lineStart <= indent) break;
      block = { start: block?.start ?? start, end };
    }
    lineBreak = end;
  }
  return block;
}

/** The end of a value in YAML that goes to the end of its line. */
export function yamlValueEnd(scan: TextScan, nameStart: number, at: number): number {
  let end = Math.min(yamlLineEndAt(scan, nameStart)(at), scan.next(COMMENT_RE, at));
  while (end > at && /\s/.test(scan.text[end - 1]!)) end -= 1;
  return end;
}
