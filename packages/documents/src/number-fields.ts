/** The fields of Word that number something inside of a paragraph, such as `LISTNUM \l 2`. Word stores no result for them. */
import { listNumber } from './list-numbers.ts';

/** How the numbers of a level are written: `%1` is the number of the first level, and so on. */
interface LevelLook {
  readonly way: string;
  readonly label: string;
}

const looks = (...levels: ReadonlyArray<readonly [way: string, label: string]>): readonly LevelLook[] => levels.map(([way, label]) => ({ way, label }));

const OUTLINE = looks(
  ['upperRoman', '%1.'], ['upperLetter', '%2.'], ['decimal', '%3.'], ['lowerLetter', '%4)'], ['decimal', '(%5)'], ['lowerLetter', '(%6)'], ['lowerRoman', '(%7)'], ['lowerLetter', '(%8)'],
  ['lowerRoman', '(%9)'],
);

/** The list of a field that names none, when nothing is numbered before it. */
export const USUAL_LIST = 'numberdefault';

/** The lists that Word has without a file describing them, by their names in small letters. */
export const LISTS_OF_WORD: ReadonlyMap<string, readonly LevelLook[]> = new Map([
  [USUAL_LIST, looks(
    ['decimal', '%1)'], ['lowerLetter', '%2)'], ['lowerRoman', '%3)'], ['decimal', '(%4)'], ['lowerLetter', '(%5)'], ['lowerRoman', '(%6)'], ['decimal', '%7.'], ['lowerLetter', '%8.'],
    ['lowerRoman', '%9.'],
  )],
  ['outlinedefault', OUTLINE],
  ['legaldefault', Array.from({ length: 9 }, (_, level) => ({ way: 'decimal', label: Array.from({ length: level + 1 }, (_, i) => `%${i + 1}.`).join('') }))],
]);

/** The fields for all paragraphs of a kind, each with a count of its own. */
type AutoKind = 'AUTONUM' | 'AUTONUMLGL' | 'AUTONUMOUT';

export interface ListField {
  readonly kind: 'LISTNUM';
  /** The name of a list, in small letters. */
  readonly list: string | undefined;
  /** From 0 on. */
  readonly level: number | undefined;
  readonly startsAt: number | undefined;
}

export interface AutoField {
  readonly kind: AutoKind;
  /** The names of the formats, as they are written there. */
  readonly formats: readonly string[];
  readonly separator: string;
  /** Nothing stands behind the number. */
  readonly isBare: boolean;
}

const KIND = /^\s*(LISTNUM|AUTONUMLGL|AUTONUMOUT|AUTONUM)(?![a-z\d])/i;
/** Far longer than any of these, whose longest part is the name of a list. */
const LONGEST = 10_000;

/** What a field says, if it is one of these. */
export function numberField(code: string): ListField | AutoField | undefined {
  const [start, kind] = KIND.exec(code) ?? [];
  if (start === undefined || kind === undefined || code.length > LONGEST) return undefined;
  let list: string | undefined;
  let level: number | undefined;
  let given: string | undefined;
  let isBare = false;
  const formats: string[] = [];
  /** What the next text is for. */
  let option = '';
  for (const [, named, quoted, plain = ''] of code.slice(start.length).replace(/[“”]/g, '"').matchAll(/\\(\*|[a-z])|"([^"]*)"|([^\s"\\]+)/gi)) {
    if (named !== undefined) {
      option = named.toLowerCase();
      if (option === 'e') isBare = true;
      continue;
    }
    const text = quoted ?? plain;
    if (option === 'l') level = Math.min(9, Math.max(1, Number.parseInt(text, 10) || 1)) - 1;
    else if (option === 's') given = text;
    else if (option === '*') formats.push(text);
    else list ??= text.toLowerCase();
    option = '';
  }
  const upper = kind.toUpperCase();
  if (upper !== 'LISTNUM') return { kind: upper as AutoKind, formats, separator: given ?? '.', isBare };
  const startsAt = Number.parseInt(given ?? '', 10);
  return { kind: 'LISTNUM', list: list || undefined, level, startsAt: startsAt >= 0 ? startsAt : undefined };
}

/** The ways to write a number, by the names that fields have for them. Those of words are in small letters there. */
const FORMATS: ReadonlyMap<string, string> = new Map([
  ['arabic', 'decimal'], ['ordinal', 'ordinal'], ['cardtext', 'cardinalText'], ['ordtext', 'ordinalText'], ['dollartext', 'dollarText'], ['hex', 'hex'], ['arabicdash', 'numberInDash'],
]);

function formatted(number: number, formats: readonly string[], language: string | undefined): string {
  let said = String(number);
  for (const format of formats) {
    const name = format.toLowerCase();
    const isLarge = /^[A-Z]/.test(format);
    const way = name === 'alphabetic' ? isLarge ? 'upperLetter' : 'lowerLetter' : name === 'roman' ? isLarge ? 'upperRoman' : 'lowerRoman' : FORMATS.get(name);
    if (way !== undefined) said = way.endsWith('Text') ? listNumber(number, way, language).toLowerCase() : listNumber(number, way, language);
    else if (name === 'upper') said = said.toUpperCase();
    else if (name === 'firstcap') said = said.replace(/^\p{L}/u, (letter) => letter.toUpperCase());
    else if (name === 'caps') said = said.replace(/(?<![\p{L}\p{N}])\p{L}/gu, (letter) => letter.toUpperCase());
  }
  return said;
}

/** Behind the nine levels of headings. */
const ORDINARY = 9;

/**
 * Counts the paragraphs of one text that have such a field: headings for themselves on each level, and ordinary ones, which
 * begin again behind each heading that has one too.
 */
export class AutoNumbers {
  private readonly counted = new Map<AutoKind, { readonly numbers: number[]; heading: number }>();

  /** `heading`: the level of the heading that the paragraph is, from 1 on, or 0. */
  next({ kind, formats, separator, isBare }: AutoField, heading: number, language: string | undefined): string {
    let now = this.counted.get(kind);
    if (!now) this.counted.set(kind, now = { numbers: [], heading: 0 });
    const { numbers } = now;
    const at = heading > 0 ? heading - 1 : ORDINARY;
    const number = (numbers[at] ?? 0) + 1;
    numbers[at] = number;
    numbers.length = at + 1;
    if (heading > 0) now.heading = heading;
    const look = kind === 'AUTONUMOUT' ? OUTLINE[at] : undefined;
    if (look) return look.label.replace(/%\d/, listNumber(number, look.way, language));
    if (kind === 'AUTONUMOUT') return `${number}.`;
    // The numbers of the headings above it, which are 1 where there was none.
    const above = kind === 'AUTONUMLGL' ? Array.from({ length: heading > 0 ? heading - 1 : now.heading }, (_, i) => numbers[i] ??= 1) : [];
    return `${[...above, number].map((one) => formatted(one, formats, language)).join(separator)}${kind === 'AUTONUMLGL' && isBare ? '' : separator}`;
  }
}
