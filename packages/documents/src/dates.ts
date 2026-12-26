/** Excel keeps a date as a number, and only the format says that it is one. */

export type DateStyle = 'date' | 'time' | 'both';

/** How a number with this format is shown, if it is shown as a date. `code`: the format itself, where the file has its own for this id. */
export function dateStyle(id: number, code: string | undefined): DateStyle | undefined {
  if (code === undefined) {
    if (id >= 14 && id <= 17) return 'date';
    return id === 22 ? 'both' : (id >= 18 && id <= 21) || (id >= 45 && id <= 47) ? 'time' : undefined;
  }
  // Text in quotes, escapes, and colours or conditions in brackets are not the format itself.
  const plain = code.replace(/"[^"]*"|\\.|\[(?!h+\]|m+\]|s+\])[^\]]*\]/gi, '');
  const hasDate = /[yd]/i.test(plain);
  const hasTime = /[hs]/i.test(plain);
  return hasDate && hasTime ? 'both' : hasDate ? 'date' : hasTime ? 'time' : undefined;
}

export function shownDate(serial: number, style: DateStyle, startsIn1904: boolean): string {
  // Excel counts 29 February 1900, which did not exist.
  const days = startsIn1904 ? serial + 1462 : serial < 60 ? serial + 1 : serial;
  const at = new Date(Date.UTC(1899, 11, 30) + Math.round(days * 86_400) * 1000);
  if (Number.isNaN(at.getTime())) return String(serial);
  const [day, clock] = at.toISOString().split('T');
  const time = clock?.slice(0, 8) ?? '';
  if (style === 'time') return time;
  return style === 'both' ? `${day} ${time}` : day ?? '';
}
