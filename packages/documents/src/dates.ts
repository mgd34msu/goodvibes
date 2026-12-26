/** Excel keeps a date as a number, and only the format says that it is one. */

export interface DateStyle {
  /** A `length` of time goes on after 24 hours. With `either`, the number says whether it is a date or a time. */
  readonly kind: 'date' | 'time' | 'both' | 'length' | 'either';
  /** So many digits stand after the seconds. */
  readonly digits: number;
}

/**
 * The formats that files only have the number of. From 27 to 58 those of Japanese, Chinese and Korean Excel, some of which are
 * dates in one language and times in another, and from 71 on those of Thai Excel.
 */
const BUILT_IN: ReadonlyArray<readonly [from: number, to: number, kind: DateStyle['kind'], digits?: number]> = [
  [14, 17, 'date'], [18, 21, 'time'], [22, 22, 'both'], [45, 45, 'time'], [46, 46, 'length'], [47, 47, 'time', 1],
  [27, 31, 'date'], [32, 33, 'time'], [34, 35, 'either'], [36, 36, 'date'],
  [50, 51, 'date'], [52, 53, 'either'], [54, 54, 'date'], [55, 56, 'either'], [57, 58, 'date'],
  [71, 74, 'date'], [75, 76, 'time'], [77, 77, 'both'], [78, 78, 'time'], [79, 79, 'length'], [80, 80, 'time', 1], [81, 81, 'date'],
];

/** In seconds. */
const DAY = 86_400;
/** Excel counts them up to the end of the year 9999. */
const DAYS = 2_958_466;

/** A format without texts in quotes, escapes, blanks as wide as a letter, and colours or conditions in brackets. */
export const formatOnly = (code: string): string => code.replace(/"[^"]*"|[\\_*].|\[(?!h+\]|m+\]|s+\])[^\]]*\]/gi, '');

/** How a number with this format is shown, if it is shown as a date. `code`: the format itself, where the file has its own for this id. */
export function dateStyle(id: number, code: string | undefined): DateStyle | undefined {
  if (code === undefined) {
    const [, , kind, digits = 0] = BUILT_IN.find(([from, to]) => id >= from && id <= to) ?? [];
    return kind && { kind, digits };
  }
  const plain = formatOnly(code);
  const digits = Math.min(3, /s\]?\.(0+)/i.exec(plain)?.[1]?.length ?? 0);
  if (/\[[hms]+\]/i.test(plain)) return { kind: 'length', digits };
  const hasTime = /[hs]/i.test(plain);
  // One or two `m` are the minutes in a time, and a unit beside the places for digits.
  const hasDate = /[yd]|mmm/i.test(plain) || (!hasTime && /m/i.test(plain) && !/[0#?]/.test(plain));
  return hasDate || hasTime ? { kind: hasDate && hasTime ? 'both' : hasDate ? 'date' : 'time', digits } : undefined;
}

/** `days`: how long, 1.5 for 36 hours. */
function shownLength(days: number, digits: number): string {
  const seconds = Math.round(Math.abs(days) * DAY * 10 ** digits) / 10 ** digits;
  const two = (count: number): string => String(count).padStart(2, '0');
  const parts = [two(Math.floor(seconds / 3600)), two(Math.floor(seconds / 60) % 60), (seconds % 60).toFixed(digits).padStart(digits === 0 ? 2 : digits + 3, '0')];
  return `${days < 0 && seconds > 0 ? '-' : ''}${parts.join(':')}`;
}

/** Nothing when there is no such date in Excel. */
export function shownDate(serial: number, { kind, digits }: DateStyle, startsIn1904: boolean): string | undefined {
  if (!Number.isSafeInteger(Math.round(serial * DAY * 1000))) return undefined;
  // Excel shows a time before the first day only as a length.
  if (kind === 'length' || (kind === 'time' && serial < 0)) return shownLength(serial, digits);
  // Excel counts 29 February 1900, which did not exist.
  const days = startsIn1904 ? serial + 1462 : serial < 60 ? serial + 1 : serial;
  if (serial < 0 || days >= DAYS) return undefined;
  const at = new Date(Date.UTC(1899, 11, 30) + Math.round((Math.round(days * DAY * 10 ** digits) / 10 ** digits) * 1000));
  const [day, clock] = at.toISOString().split('T');
  const time = clock?.slice(0, digits === 0 ? 8 : 9 + digits) ?? '';
  if (kind === 'time' || (kind === 'either' && serial < 1)) return time;
  return kind === 'both' || (kind === 'either' && !Number.isInteger(serial)) ? `${day} ${time}` : day ?? '';
}
