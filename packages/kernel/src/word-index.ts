/** Looking up which rows of a table hold a word in their text, through an FTS5 index over the same rows. */
import type { Database, Statement } from 'bun:sqlite';
import { foldSearchText } from '@goodvibes/contracts';
import type { TableQuery } from './background-table-reads.ts';

const MAX_SEARCH_QUERY_CHARS = 2_000;
const MAX_SEARCH_WORDS = 24;
/** Thai, Lao, Burmese, Khmer, Japanese and Chinese. */
const WRITTEN_WITHOUT_SPACES_RE = /[\u0e00-\u0eff\u1000-\u109f\u1780-\u17ff\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]/;

export interface IndexedTexts {
  readonly table: string;
  /** The FTS5 table, whose rowids are those of `table`. */
  readonly index: string;
  /** The indexed text of a row, as SQL. */
  readonly text: string;
}

/** The different words of a search, as they were typed. */
export function searchedWords(query: string): string[] {
  const words = new Map<string, string>();
  for (const word of query.slice(0, MAX_SEARCH_QUERY_CHARS).split(/\s+/).filter(Boolean)) {
    if (!words.has(word.toLowerCase())) words.set(word.toLowerCase(), word);
    if (words.size >= MAX_SEARCH_WORDS) break;
  }
  return [...words.values()];
}

/** A character that `foldSearchText` changes, such as "É", "²" or "½", and what it becomes. */
interface FoldedSign {
  readonly sign: string;
  readonly folded: string;
}

/** The characters outside of these are Chinese, Korean or of scripts that are not written any more, and mean only themselves. */
const FOLDED_RANGES: readonly (readonly [number, number])[] = [[0x21, 0x33ff], [0xa000, 0xabff], [0xf900, 0xffff], [0x1d400, 0x1fbff]];

let foldedSigns: readonly FoldedSign[] | undefined;

/** All of them, in the order of the index. */
function signsThatFold(): readonly FoldedSign[] {
  if (foldedSigns) return foldedSigns;
  const signs = FOLDED_RANGES.flatMap(([first, last]) => Array.from({ length: last - first + 1 }, (_, i) => String.fromCodePoint(first + i)));
  const folded = foldSearchText(signs.join('\n')).split('\n');
  return foldedSigns = signs.flatMap((sign, i) => (folded[i] === sign ? [] : [{ sign, folded: folded[i]! }]));
}

/** A letter or digit that the index keeps as it is written, and what `foldSearchText` makes of it. */
interface KeptLetter {
  readonly letter: string;
  readonly plain: string;
  /** Another part of the letter stands before this one, as the 1 before the 2 of "½", so only a word that begins with the letter begins with it. */
  readonly isBehind: boolean;
}

let keptLetters: ReadonlyMap<string, readonly KeptLetter[]> | undefined;

/** Those that become something that begins with this character, in the order of the index. */
function lettersFor(first: string): readonly KeptLetter[] {
  if (!keptLetters) {
    const byFirst = new Map<string, KeptLetter[]>();
    for (const { sign, folded } of signsThatFold()) {
      if (!/[\p{L}\p{N}]/u.test(sign) || sign !== sign.toLowerCase()) continue;
      for (const { index } of folded.matchAll(/(?<![\p{L}\p{N}])[\p{L}\p{N}]/gu)) {
        const plain = folded.slice(index);
        const others = byFirst.get(plain.charAt(0));
        const letter = { letter: sign, plain, isBehind: index > 0 };
        if (others) others.push(letter);
        else byFirst.set(plain.charAt(0), [letter]);
      }
    }
    keptLetters = byFirst;
  }
  return keptLetters.get(first) ?? [];
}

/** Whether a word stands before another one in the index, which goes by whole characters and not by the halves of the later ones. */
function standsBefore(a: string, b: string): boolean {
  let at = 0;
  while (at < a.length && a[at] === b[at]) at += 1;
  return (a.codePointAt(at) ?? -1) < (b.codePointAt(at) ?? -1);
}

/** The first word of an index that is this one or comes after it. */
export type NextWord = (from: string) => string | undefined;

/** Looks at the words of an index, through a table that only this connection has and that holds nothing itself. */
export function wordsOf(db: Database, index: string): NextWord {
  let next: Statement<{ term: string }, [string]> | undefined;
  return (from) => {
    if (!next) {
      db.run(`CREATE VIRTUAL TABLE IF NOT EXISTS temp.${index}_words USING fts5vocab('main', '${index}', 'instance')`);
      next = db.query<{ term: string }, [string]>(`SELECT term FROM temp.${index}_words WHERE term >= ? LIMIT 1`);
    }
    return next.get(from)?.term;
  };
}

/**
 * How a word without accents may be written in the index: "strasse" as "straße" too and "m2" as "m²", when it holds a word
 * that begins like that. With `mayGoOn` "stras" is "straß" as well.
 */
function writtenInIndex(next: NextWord, folded: string, mayGoOn: boolean): string[] {
  const ways: string[] = [];
  const follow = (begun: string, at: number): void => {
    if (at >= folded.length) {
      ways.push(begun);
      return;
    }
    // A long word that isn't in the index is not followed to its end
    if (at > 0 && at % 16 === 0 && !next(begun)?.startsWith(begun)) return;
    let term: string | undefined = '';
    for (const { plain, letter, isBehind } of lettersFor(folded.charAt(at))) {
      if (isBehind && at > 0) continue;
      if (!folded.startsWith(plain, at) && !(mayGoOn && folded.length - at < plain.length && plain.startsWith(folded.slice(at)))) continue;
      const written = begun + letter;
      // The word that was found last comes after this one, so there is none that begins like this
      if (!term.startsWith(written) && standsBefore(written, term)) continue;
      term = next(written);
      // The words are in the order of their letters: none of the later letters goes on from here either
      if (term === undefined || !term.startsWith(begun)) break;
      if (term.startsWith(written)) follow(written, at + plain.length);
    }
    follow(begun + folded.charAt(at), at + 1);
  };
  follow('', 0);
  return ways;
}

/** In so many ways the parts of a word such as "e-mail" are looked up one behind the other. */
const MOST_WAYS = 100;

/**
 * What the index is asked for the texts with a word, however its letters are written there, and unless
 * `mayGoOn` is false for those with a word that only begins like it.
 */
export function matchOfWord(words: NextWord, word: string, mayGoOn = true): string {
  const folded = foldSearchText(word);
  const anyOf = (ways: readonly string[], isLast = true): string =>
    [...new Set(ways)].map((way) => `"${way.replace(/"/g, '""')}"${mayGoOn && isLast ? '*' : ''}`).join(' OR ');
  const partsOf = (text: string): readonly string[] => text.match(/[\p{L}\p{N}]+/gu) ?? [];
  const parts = partsOf(folded);
  const written = parts.map((part, i) => writtenInIndex(words, part, mayGoOn && i === parts.length - 1));
  if (parts.length === 1) return anyOf([partsOf(word.toLowerCase()).join(''), ...parts, ...written.flat()]);
  const asTyped = [word.toLowerCase(), folded];
  if (written.every((ways) => ways.length === 1) || written.some((ways) => ways.length === 0)) return anyOf(asTyped);
  if (written.reduce((all, ways) => all * ways.length, 1) <= MOST_WAYS) {
    return anyOf([...asTyped, ...written.reduce<readonly string[]>((begun, ways) => begun.flatMap((text) => ways.map((way) => `${text} ${way}`)), [''])]);
  }
  return `${anyOf(asTyped)} OR (${written.map((ways, i) => `(${anyOf(ways, i === written.length - 1)})`).join(' AND ')})`;
}

/** What to ask for the rowids `r` of the texts in which a word begins like this one. */
export function queriesForWord({ table, index, text }: IndexedTexts, word: string): {
  readonly rows: TableQuery;
  /** Set when not all of these rows have to hold it: what to ask about the texts of some of them. */
  readonly holdingIt?: (rowids: readonly number[]) => TableQuery;
} {
  const ofThese = 'rowid IN (SELECT value FROM json_each(?))';
  // The index knows whole words of letters and digits: it has none for "++" and can't look inside
  // a sentence written without spaces.
  if (!/[\p{L}\p{N}]/u.test(word) || WRITTEN_WITHOUT_SPACES_RE.test(word)) {
    return {
      rows: { sql: `SELECT rowid AS r FROM ${table}`, params: [] },
      holdingIt: (rowids) => ({
        sql: `SELECT rowid AS r FROM ${table} WHERE ${ofThese} AND instr(${text}, ?) > 0`,
        params: [JSON.stringify(rowids), word],
      }),
    };
  }
  const rows = {
    sql: `SELECT rowid AS r FROM ${index} WHERE ${index} MATCH ?`,
    // After a letter the word may go on; "c#" is looked up as the whole word "c"
    match: { index, words: [word], mayGoOn: /[\p{L}\p{N}]$/u.test(word) },
    params: [],
  };
  if (/^[\p{L}\p{N}]+$/u.test(word)) return { rows };
  // The index leaves symbols out, so the text itself has to show that they are there
  const holding = [foldSearchText(word)];
  return {
    rows,
    holdingIt: (rowids) => ({
      sql: `SELECT rowid AS r, ${text} AS text FROM ${table} WHERE ${ofThese}`,
      params: [JSON.stringify(rowids)],
      holding,
    }),
  };
}

/** Whether a word can begin, end or lie within what a character becomes, or the other way around: "12" and the "12." of "⒓". */
function canShare(folded: string, word: string): boolean {
  if (word.includes(folded) || folded.includes(word)) return true;
  for (let chars = 1; chars < Math.min(folded.length, word.length); chars += 1) {
    if (folded.endsWith(word.slice(0, chars)) || folded.startsWith(word.slice(-chars))) return true;
  }
  return false;
}

/** Letters outside of ASCII can go together with what stands behind them. */
const STANDS_ALONE_RE = /^[\x21-\x7e\p{S}\p{P}\p{N}]{1,64}$/u;

/** One of these characters, as a pattern without the flag `u`, which takes several times as long. */
function anySign(signs: readonly string[]): string {
  const half = (sign: string, at: number): string => `\\u${sign.charCodeAt(at).toString(16).padStart(4, '0')}`;
  const short = signs.filter((sign) => sign.length === 1).map((sign) => half(sign, 0));
  const long = signs.filter((sign) => sign.length === 2);
  const byFirst = [...new Set(long.map((sign) => half(sign, 0)))]
    .map((first) => `${first}[${long.filter((sign) => half(sign, 0) === first).map((sign) => half(sign, 1)).join('')}]`);
  return `(?:${[...(short.length > 0 ? [`[${short.join('')}]`] : []), ...byFirst].join('|')})`;
}

/** Whether a text holds a word. `folded` gives the text as `foldSearchText` makes it, for when that is needed. */
type Holder = (text: string, folded: () => string) => boolean;

function lookFor(word: string): Holder {
  const isFolded: Holder = (_text, folded) => folded().includes(word);
  if (!STANDS_ALONE_RE.test(word)) return isFolded;
  const signs = signsThatFold();
  const marks = signs.filter(({ sign, folded }) => folded === '' && sign.length === 1).map(({ sign }) => sign).join('');
  const written = [...word].map((char) => anySign([char, ...signs.flatMap(({ sign, folded }) => (folded === char ? [sign] : []))])).join(`[${marks}]*`);
  const isWritten = new RegExp(written);
  const several = signs.flatMap(({ sign, folded }) => ([...folded].length > 1 && canShare(folded, word) ? [sign] : []));
  if (several.length === 0) return (text) => isWritten.test(text);
  // A single class is gone through several times as fast as anything with a choice in it
  const canHaveOne = new RegExp(`[${[...new Set(several.map((sign) => sign.charAt(0)))].join('')}]`);
  const hasOne = new RegExp(anySign(several));
  return (text, folded) => isWritten.test(text) || (canHaveOne.test(text) && hasOne.test(text) && isFolded(text, folded));
}

/** Those of the words that were looked for last. The texts come a few hundred at a time. */
const holders = new Map<string, Holder>();

/**
 * Tells how many of these words, which are already folded, a text holds, also inside of longer ones. Folding a long text
 * takes many times as long as to look for all that becomes a word, so it is done once and only when a word needs it.
 */
export function wordCounter(words: readonly string[]): (text: string) => number {
  const all = words.map((word) => {
    const isIn = holders.get(word) ?? lookFor(word);
    holders.delete(word);
    holders.set(word, isIn);
    return isIn;
  });
  for (const word of holders.keys()) {
    if (holders.size <= MAX_SEARCH_WORDS) break;
    holders.delete(word);
  }
  return (text) => {
    let whole: string | undefined;
    const folded = (): string => whole ??= foldSearchText(text);
    return all.filter((isIn) => isIn(text, folded)).length;
  };
}
