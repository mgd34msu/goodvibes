/** Excel keeps a date as a number, and only the format says that it is one. */

export interface DateStyle {
  /** A `length` of time goes on after 24 hours. */
  readonly kind: 'date' | 'time' | 'both' | 'length';
  /** So many digits stand after the seconds. */
  readonly digits: number;
}

/** In seconds. */
const DAY = 86_400;
/** Excel counts them up to the end of the year 9999. */
const DAYS = 2_958_466;

/** How a number with this format is shown, if it is shown as a date. `code`: the format itself, where the file has its own for this id. */
export function dateStyle(id: number, code: string | undefined): DateStyle | undefined {
  if (code === undefined) {
    if (id >= 14 && id <= 17) return { kind: 'date', digits: 0 };
    if (id === 22) return { kind: 'both', digits: 0 };
    if (id === 46) return { kind: 'length', digits: 0 };
    return (id >= 18 && id <= 21) || id === 45 || id === 47 ? { kind: 'time', digits: id === 47 ? 1 : 0 } : undefined;
  }
  // Text in quotes, escapes, and colours or conditions in brackets are not the format itself.
  const plain = code.replace(/"[^"]*"|\\.|\[(?!h+\]|m+\]|s+\])[^\]]*\]/gi, '');
  const digits = Math.min(3, /s\]?\.(0+)/i.exec(plain)?.[1]?.length ?? 0);
  if (/\[[hms]+\]/i.test(plain)) return { kind: 'length', digits };
  const hasDate = /[yd]/i.test(plain);
  const hasTime = /[hs]/i.test(plain);
  return hasDate || hasTime ? { kind: hasDate && hasTime ? 'both' : hasDate ? 'date' : 'time', digits } : undefined;
}

/** `days`: how long, 1.5 for 36 hours. */
function shownLength(days: number, digits: number): string {
  const seconds = Math.round(Math.abs(days) * DAY * 10 ** digits) / 10 ** digits;
  const two = (count: number): string => String(count).padStart(2, '0');
  const parts = [two(Math.floor(seconds / 3600)), two(Math.floor(seconds / 60) % 60), (seconds % 60).toFixed(digits).padStart(digits === 0 ? 2 : digits + 3, '0')];
  return `${days < 0 && seconds > 0 ? '-' : ''}${parts.join(':')}`;
}

export function shownDate(serial: number, { kind, digits }: DateStyle, startsIn1904: boolean): string {
  if (!Number.isSafeInteger(Math.round(serial * DAY * 1000))) return String(serial);
  // Excel shows a time before the first day only as a length.
  if (kind === 'length' || (kind === 'time' && serial < 0)) return shownLength(serial, digits);
  // Excel counts 29 February 1900, which did not exist.
  const days = startsIn1904 ? serial + 1462 : serial < 60 ? serial + 1 : serial;
  if (serial < 0 || days >= DAYS) return String(serial);
  const at = new Date(Date.UTC(1899, 11, 30) + Math.round((Math.round(days * DAY * 10 ** digits) / 10 ** digits) * 1000));
  const [day, clock] = at.toISOString().split('T');
  const time = clock?.slice(0, digits === 0 ? 8 : 9 + digits) ?? '';
  if (kind === 'time') return time;
  return kind === 'both' ? `${day} ${time}` : day ?? '';
}
