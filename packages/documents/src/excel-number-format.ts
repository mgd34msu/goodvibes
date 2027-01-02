/** How the cells of an Excel file are shown: dates as dates, and numbers as Excel writes them, but with all their digits. */
import { dateStyle, shownDate, type DateStyle } from './dates.ts';

/** Excel shows and keeps no more. What comes after them in a file is only left over from calculating. */
const DIGITS = 15;

/**
 * The formats that files only have the number of, except dates. Excel writes those with a currency out, so one without its
 * format comes from a program that found its `$` in this list. Those from 59 on are of Thai Excel.
 */
const BUILT_IN: ReadonlyMap<number, string> = new Map([
  [1, '0'], [2, '0.00'], [3, '#,##0'], [4, '#,##0.00'],
  [5, '"$"#,##0;("$"#,##0)'], [6, '"$"#,##0;("$"#,##0)'], [7, '"$"#,##0.00;("$"#,##0.00)'], [8, '"$"#,##0.00;("$"#,##0.00)'],
  [9, '0%'], [10, '0.00%'],
  [37, '#,##0;(#,##0)'], [38, '#,##0;(#,##0)'], [39, '#,##0.00;(#,##0.00)'], [40, '#,##0.00;(#,##0.00)'],
  [41, '#,##0;(#,##0);"-"'], [42, '$* #,##0;$* (#,##0);$* "-"'], [43, '#,##0.00;(#,##0.00);"-"'], [44, '$* #,##0.00;$* (#,##0.00);$* "-"'],
  [59, '0'], [60, '0.00'], [61, '#,##0'], [62, '#,##0.00'], [67, '0%'], [68, '0.00%'],
]);

/** Where the digits of a number go. */
interface Digits {
  /** All of them as they are, as for powers of ten and fractions. */
  readonly isPlain: boolean;
  /** How many places stand before the point, and how many of them are filled with zeros. */
  readonly places: number;
  readonly leastWhole: number;
  readonly leastDecimals: number;
  /** A zero is left out. */
  readonly hidesZero: boolean;
  readonly isGrouped: boolean;
  /** So many places further left stands the point: 2 for percentages, -3 for thousands. */
  readonly shift: number;
  /** Texts between the places, by how many of these stand behind them. */
  readonly gaps: ReadonlyMap<number, string>;
}

interface Section {
  readonly before: string;
  /** Without them, only the text before is shown. */
  readonly digits?: Digits;
  readonly after: string;
  readonly fits?: (value: number) => boolean;
  /** The number is shown without its minus, because the section itself says that it is below zero. */
  readonly saysMinus: boolean;
}

interface NumberFormat {
  readonly kind: 'number';
  /** For numbers above and below zero, and zero; fewer have more to show. */
  readonly sections: readonly Section[];
  /** What stands around a text. */
  readonly text?: { readonly before: string; readonly after: string };
}

export type CellStyle = DateStyle | NumberFormat;

/** A quoted text, a sign that stands for itself, a blank as wide as a sign, one that fills the cell, a color, condition or currency, and the places. */
const TOKENS = /"([^"]*)"?|\\(.)|_(.)|\*(.)|\[([^\]]*)\]|(General)|([0#?]+)|([\s\S])/gi;
const CONDITION = /^(<=|>=|<>|<|>|=)\s*(-?[\d.]+(?:E[+-]?\d+)?)$/i;
/** A power of ten or a fraction, of which only the value is shown. */
const PLAIN_PLACES = /[0#?][0#?.,]*E[+-][0#?]+|(?:[0#?]+ +)?[0#?]+ *\/ *[0-9#?]+/i;
/** In these, no sign has the meaning it has elsewhere. */
const NO_PLACES = /"[^"]*"?|[\\_*][\s\S]|\[[^\]]*\]/g;

const sectionsIn = (code: string): readonly string[] =>
  code.replace(/("[^"]*"?|[\\_*][\s\S]|\[[^\]]*\])|;/g, (_sign, other?: string) => other ?? '\0').split('\0');

const conditions: Readonly<Record<string, (value: number, limit: number) => boolean>> = {
  '<': (value, limit) => value < limit,
  '<=': (value, limit) => value <= limit,
  '>': (value, limit) => value > limit,
  '>=': (value, limit) => value >= limit,
  '=': (value, limit) => value === limit,
  '<>': (value, limit) => value !== limit,
};

/** `isForNegatives`: whether only numbers below zero come here as long as it has no condition. */
function readSection(code: string, isForNegatives: boolean): Section {
  const plain = PLAIN_PLACES.exec(code.replace(NO_PLACES, (text) => '\0'.repeat(text.length)));
  const written = plain ? `${code.slice(0, plain.index)}General${code.slice(plain.index + plain[0].length)}` : code;
  let before = '';
  let after = '';
  let fits: Section['fits'];
  let saysMinus = isForNegatives;
  let whole = '';
  let decimals = '';
  let isPlain = false;
  let isBehindPoint = false;
  let isGrouped = false;
  let shift = 0;
  /** Commas since the last place. */
  let commas = 0;
  /** What was written since the last place, and how many places stand before it. */
  const between: { at: number; text: string }[] = [];
  const write = (text: string): void => {
    if (isPlain || isBehindPoint) after += text;
    else if (whole === '') before += text;
    else between.push({ at: whole.length, text });
  };
  for (const token of written.matchAll(TOKENS)) {
    const [, quoted, escaped, blank, filling, bracket, general, places, other] = token;
    if (places !== undefined) {
      if (isPlain) continue;
      if (commas > 0 && !isBehindPoint) isGrouped = true;
      commas = 0;
      if (isBehindPoint) decimals += places;
      else whole += places;
    } else if (general !== undefined) isPlain = true;
    else if (bracket !== undefined) {
      const condition = CONDITION.exec(bracket);
      if (bracket.startsWith('$')) write(/^\$([^-]*)/.exec(bracket)?.[1] ?? '');
      else if (condition) {
        const limit = Number(condition[2]);
        const holds = conditions[condition[1]!]!;
        fits = (value) => holds(value, limit);
        saysMinus = condition[1]!.startsWith('<') && condition[1] !== '<>' && (limit < 0 || (limit === 0 && condition[1] === '<'));
      }
    } else if (other === ',' && (whole !== '' || decimals !== '') && !isPlain) commas += 1;
    else if (other === '.' && !isBehindPoint && !isPlain && (whole !== '' || /[0#?]/.test(written[token.index + 1] ?? ''))) {
      isBehindPoint = true;
      shift -= 3 * commas;
      commas = 0;
    } else if (other === '%') {
      shift += 2;
      write('%');
    } else if (blank !== undefined) write(' ');
    // A minus can stand at the other side of the cell, and belongs to the number.
    else if (filling !== undefined) write(filling.trim() === '' && !before.trimEnd().endsWith('-') ? ' ' : '');
    else write(quoted ?? escaped ?? other ?? '');
  }
  shift -= 3 * commas;
  const gaps = new Map<number, string>();
  for (const { at, text } of between.toReversed()) {
    if (at === whole.length) after = text + after;
    else gaps.set(whole.length - at, text + (gaps.get(whole.length - at) ?? ''));
  }
  const hasDigits = isPlain || whole !== '' || decimals !== '';
  const firstZero = whole.indexOf('0');
  return {
    before: before.replace(/\s+/g, ' ').trimStart(),
    after: after.replace(/\s+/g, ' ').trimEnd(),
    saysMinus,
    ...(fits ? { fits } : {}),
    ...(hasDigits ? {
      digits: {
        isPlain,
        places: whole.length,
        leastWhole: firstZero === -1 ? 0 : whole.length - firstZero,
        leastDecimals: decimals.lastIndexOf('0') + 1,
        hidesZero: /^\?+$/.test(whole + decimals),
        isGrouped,
        shift,
        gaps,
      },
    } : {}),
  };
}

const looksOf = ({ before, digits, after }: Section): string => JSON.stringify([before, after, ...(digits?.gaps ?? [])]);

function numberFormat(code: string): NumberFormat | undefined {
  const written = sectionsIn(code);
  const isOfText = (section: string): boolean => section.replace(NO_PLACES, '').includes('@');
  const textAt = written.length > 3 ? 3 : written.findIndex(isOfText);
  const sections: Section[] = [];
  for (const section of (textAt === -1 ? written : written.slice(0, textAt)).slice(0, 3)) {
    const takes = sections[0]?.fits ?? ((value: number) => value >= 0);
    sections.push(readSection(section, sections.length === 1 && takes(Number.MIN_VALUE) && !takes(-Number.MIN_VALUE)));
  }
  const [first, second] = sections;
  // Some only change the color of numbers below zero, which can't be seen here.
  if (first && second && second.saysMinus && second.digits && looksOf(first) === looksOf(second)) sections[1] = { ...second, saysMinus: false };

  const ofText = textAt === -1 || !isOfText(written[textAt] ?? '') ? undefined
    : readSection(written[textAt]!.replace(/("[^"]*"?|[\\_*][\s\S]|\[[^\]]*\])|@/g, (_sign, other?: string) => other ?? 'General'), false);
  const text = ofText && (ofText.before.trim() !== '' || ofText.after !== '') ? { before: ofText.before, after: ofText.after } : undefined;
  const isGeneral = sections.every(({ before, digits, after }) => before === '' && after === '' && digits?.isPlain && digits.shift === 0);
  return isGeneral && !text ? undefined : { kind: 'number', sections: isGeneral ? [] : sections, ...(text ? { text } : {}) };
}

/** How a cell with this format is shown, if it says more than the number. `code`: the format itself, where the file has its own for this id. */
export function cellStyle(id: number, code: string | undefined): CellStyle | undefined {
  const written = code ?? BUILT_IN.get(id);
  return dateStyle(id, code) ?? (written === undefined ? undefined : numberFormat(written));
}

/** Whole numbers can be longer than Excel knows them when another program wrote them, such as those of accounts. */
const isExact = (raw: string): boolean => (raw.length <= DIGITS ? /^-?\d+(?:\.\d+)?$/ : /^-?\d+$/).test(raw);

function exactly(value: number): string {
  const rounded = Number(value.toPrecision(DIGITS));
  return String(Number.isFinite(rounded) ? rounded : value).replace('e', 'E');
}

/** `number`: digits without a minus, with a point or none. */
function inPlaces(number: string, { places, leastWhole, leastDecimals, hidesZero, isGrouped, shift, gaps }: Digits): string {
  const point = number.indexOf('.');
  let whole = point === -1 ? number : number.slice(0, point);
  let decimals = point === -1 ? '' : number.slice(point + 1);
  if (shift > 0) {
    whole += decimals.slice(0, shift).padEnd(shift, '0');
    decimals = decimals.slice(shift);
  } else if (shift < 0) {
    decimals = `${whole.slice(shift).padStart(-shift, '0')}${decimals}`;
    whole = whole.slice(0, shift);
  }
  if (decimals.endsWith('0')) decimals = decimals.replace(/0+$/, '');
  if (whole.startsWith('0')) whole = whole.replace(/^0+/, '');
  whole = whole.padStart(leastWhole, '0');
  decimals = decimals.padEnd(leastDecimals, '0');
  if (whole === '' && !(hidesZero && decimals === '')) whole = '0';
  if (gaps.size > 0) {
    let shown = '';
    for (let behind = 0; behind < Math.max(whole.length, places); behind += 1) {
      if (isGrouped && behind > 0 && behind % 3 === 0 && behind < whole.length) shown = `,${shown}`;
      shown = `${whole[whole.length - 1 - behind] ?? ''}${gaps.get(behind) ?? ''}${shown}`;
    }
    whole = shown;
  } else if (isGrouped) {
    for (let at = whole.length - 3; at > 0; at -= 3) whole = `${whole.slice(0, at)},${whole.slice(at)}`;
  }
  return decimals === '' ? whole : `${whole}.${decimals}`;
}

function sectionFor(value: number, sections: readonly Section[]): Section | undefined {
  const [first, second, third] = sections;
  if (first?.fits || second?.fits) {
    return first && (first.fits ?? ((one: number) => one > 0))(value) ? first : second && (!second.fits || second.fits(value)) ? second : third;
  }
  return value < 0 ? second ?? first : value === 0 ? third ?? first : first;
}

function inFormat(raw: string, value: number, format: NumberFormat): string | undefined {
  const section = sectionFor(value, format.sections);
  if (!section) return undefined;
  const { before, digits, after, saysMinus } = section;
  if (!digits) return before.trim() || undefined;
  const number = isExact(raw) ? raw.replace('-', '') : exactly(Math.abs(value));
  const shown = digits.isPlain || number.includes('E')
    ? digits.shift === 0 ? number : exactly(Math.abs(value) * 10 ** digits.shift)
    : inPlaces(number, digits);
  return `${value < 0 && !saysMinus ? '-' : ''}${before}${shown}${after}`.trim() || undefined;
}

/** `raw`: the number as it stands in the file. One that Excel would hide is shown as it is. */
export function shownNumber(raw: string, style: CellStyle | undefined, startsIn1904: boolean): string {
  if (style === undefined && (raw.length <= DIGITS ? !/e/i.test(raw) : /^-?\d+$/.test(raw))) return raw;
  const value = Number(raw);
  if (raw === '' || !Number.isFinite(value)) return raw;
  const shown = style?.kind === 'number' ? inFormat(raw, value, style) : style && shownDate(value, style, startsIn1904);
  return shown ?? (isExact(raw) ? raw : exactly(value));
}

/** A text with what its format puts around it. */
export function shownText(text: string, style: CellStyle | undefined): string {
  return style?.kind === 'number' && style.text && text !== '' ? `${style.text.before}${text}${style.text.after}` : text;
}
