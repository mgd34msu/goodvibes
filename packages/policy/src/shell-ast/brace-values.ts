/**
 * What a word with `{…}` comes to, as far as it has to be looked at. As many as anybody writes are all there. Of a range of still more
 * numbers there are the first ones, which stand for all that are like them, and each number that makes something else of the path:
 * one that a name that is looked for goes on with there, and one that is a link on the disk or leads through one.
 */
import { readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { firstChars } from '@goodvibes/contracts';
import { expandShellBraces, type NumberRange } from './braces-and-globs.ts';
import { lookAtDisk } from './disk-lookups.ts';
import { remembered } from './judgment-cache.ts';
import { resolvePathFollowSymlinks } from './walk-paths.ts';

const MOST_VALUES = 4_096;
/** So many of the first numbers of a range are taken, and fewer when several ranges in one word come to too many that way. */
const FIRST_NUMBERS = [16, 2] as const;
/** Folders of the system with a number in their names. */
const SYSTEM_FOLDERS = ['/lib32', '/lib64', '/libx32'];

export interface BraceValues {
  readonly values: readonly string[];
  /** Not all of them are there. The others are like these for everything but a rule that names one of them. */
  readonly isShortened: boolean;
  /** Not all of them are there, and what the others are can't be told. */
  readonly isUnclear: boolean;
}

export interface BraceOptions {
  /** Where a relative path in it begins. Without it nothing is looked up on the disk. */
  readonly cwd?: string | undefined;
  readonly quoteAware?: boolean | undefined;
  /** Paths and names that matter where it is used, beside the home folder and the folder it begins in. */
  readonly names?: readonly string[] | undefined;
}

export const hasBraces = (word: string): boolean => word.includes('{') && word.includes('}');

/** The option `names` for reading a command. Only with a range in it do they make a difference, and it is read again for them. */
export const namesFor = (command: string, names: readonly string[]): { readonly names?: readonly string[] } =>
  (names.length > 0 && /\{[^{}]*\d\.\.-?\d[^{}]*\}/.test(command) ? { names } : {});

const TOO_MANY = 'stands for too many names to check each of them.';
/** Said to the person when it `isUnclear`. */
export const tooManyValues = (word: string): string => `"${firstChars(word, 80)}" ${TOO_MANY}`;
export const isAboutTooManyValues = (reason: string): boolean => reason.endsWith(TOO_MANY);

export function braceValues(word: string, options: BraceOptions = {}): BraceValues {
  const { quoteAware } = options;
  const all = expandShellBraces(word, MOST_VALUES, { quoteAware });
  if (!all.truncated) return { values: all.values, isShortened: false, isUnclear: false };
  let { values } = all;
  for (const first of FIRST_NUMBERS) {
    let isShortened = false;
    const some = expandShellBraces(word, MOST_VALUES, {
      quoteAware,
      choose: (range, front, back) => {
        if (range.count <= first * 2) return undefined;
        isShortened = true;
        return [...new Set([...Array.from({ length: first }, (_, place) => range.item(place)), ...numbersThatMatter(range, front, back, options)])];
      },
    });
    if (!isShortened) break;
    if (!some.truncated) return { values: some.values, isShortened, isUnclear: false };
    values = some.values;
  }
  return { values, isShortened: false, isUnclear: true };
}

interface NumberIn {
  /** The character in front of it. `/` for the beginning of a name. */
  readonly before: string;
  readonly text: string;
}

const IN_A_NAME_RE = /[\w.-]/;
const endOf = (text: string): string => {
  const last = text.at(-1)?.toLowerCase() ?? '/';
  return IN_A_NAME_RE.test(last) ? last : '/';
};

/** Every number that is in these texts or in one of their numbers: a word can go on behind the braces. */
const numbersIn = (texts: readonly string[]): readonly NumberIn[] => remembered('numbers in', texts.join('\0'), () => {
  const numbers: NumberIn[] = [];
  for (const text of texts) {
    for (const { 0: digits, index } of text.matchAll(/\d+/g)) {
      const front = text.slice(0, index);
      for (let from = 0; from < digits.length; from += 1) {
        for (let to = from + 1; to <= Math.min(digits.length, from + 15); to += 1) {
          numbers.push({ before: from === 0 ? endOf(front) : digits[from - 1]!, text: digits.slice(from, to) });
          if (from === 0 && front.endsWith('-')) numbers.push({ before: endOf(front.slice(0, -1)), text: `-${digits.slice(0, to)}` });
        }
      }
    }
  }
  return numbers;
});

const withoutQuotes = (text: string): string => text.replace(/["'\\]/g, '');

function numbersThatMatter(range: NumberRange, front: string, back: string, { cwd, names = [] }: BraceOptions): string[] {
  const home = process.env['HOME']?.trim() || homedir();
  const begun = withoutQuotes(front).replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/)/, home);
  const before = endOf(begun);
  const isAnywhere = /[$`]/.test(begun);
  const matter = numbersIn([home, ...SYSTEM_FOLDERS, ...cwd === undefined ? [] : [cwd], ...names]).filter((number) => (isAnywhere || number.before === before) && range.has(number.text)).map(({ text }) => text);
  if (cwd === undefined || isAnywhere) return matter;
  // A path can stand behind an option or a name: `--file=links/`, `-Tlinks/`, `host:links/`.
  const begins = new Set([begun, begun.replace(/^.*[=:,]/, ''), ...begun.startsWith('-') ? [begun.slice(2)] : []]);
  return [...matter, ...[...begins].flatMap((path) => numbersOnDisk(range, path, withoutQuotes(back), cwd))];
}

/** What stands in a folder and could be meant by a number: links, and other folders. */
const entriesOf = lookAtDisk('entries with numbers', (folder): ReadonlyArray<{ readonly name: string; readonly isLink: boolean }> => {
  try {
    return readdirSync(folder, { withFileTypes: true })
      .filter((entry) => /\d/.test(entry.name) && (entry.isSymbolicLink() || entry.isDirectory()))
      .map((entry) => ({ name: entry.name, isLink: entry.isSymbolicLink() }));
  } catch {
    return [];
  }
});

/** The numbers with which it comes to a link there or, further on in the path, goes through one. */
function numbersOnDisk(range: NumberRange, begun: string, back: string, cwd: string): string[] {
  const at = begun.lastIndexOf('/') + 1;
  const start = begun.slice(at);
  const folder = resolve(cwd, begun.slice(0, at));
  const numbers: string[] = [];
  for (const { name, isLink } of entriesOf(folder)) {
    const digits = name.startsWith(start) ? /^-?\d+/.exec(name.slice(start.length))?.[0] ?? '' : '';
    for (let end = 1; end <= digits.length; end += 1) {
      const number = digits.slice(0, end);
      if (!range.has(number)) continue;
      const path = `${start}${number}${back}`;
      if (isLink || (back.includes('/') && (hasBraces(back) || resolvePathFollowSymlinks(folder, path) !== resolve(resolvePathFollowSymlinks('/', folder), path)))) numbers.push(number);
    }
  }
  return numbers;
}
