/** How the numbers of an Excel file are shown: as dates and percentages where they are such, else as exactly as Excel does. */
import { dateStyle, formatOnly, shownDate, type DateStyle } from './dates.ts';

export type NumberStyle = DateStyle | 'percentage';

/** Excel shows and keeps no more. What comes after them in a file is only left over from calculating. */
const DIGITS = 15;

/** The formats that files only have the number of. The last two are those of Thai Excel. */
const PERCENTAGES: readonly number[] = [9, 10, 67, 68];

/** What a number with this format is. `code`: the format itself, where the file has its own for this id. */
export function numberStyle(id: number, code: string | undefined): NumberStyle | undefined {
  const isPercentage = code === undefined ? PERCENTAGES.includes(id) : formatOnly(code).includes('%');
  return dateStyle(id, code) ?? (isPercentage ? 'percentage' : undefined);
}

function exactly(value: number): string {
  const rounded = Number(value.toPrecision(DIGITS));
  return String(Number.isFinite(rounded) ? rounded : value).replace('e', 'E');
}

/** `raw`: the number as it stands in the file. */
export function shownNumber(raw: string, style: NumberStyle | undefined, startsIn1904: boolean): string {
  // Whole numbers can be longer when another program wrote them, such as those of accounts.
  if (style === undefined && (raw.length <= DIGITS ? !/e/i.test(raw) : /^-?\d+$/.test(raw))) return raw;
  const value = Number(raw);
  if (raw === '' || !Number.isFinite(value)) return raw;
  if (style === 'percentage') return `${exactly(value * 100)}%`;
  return (style && shownDate(value, style, startsIn1904)) ?? exactly(value);
}
