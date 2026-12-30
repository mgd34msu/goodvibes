/** Web addresses that stand in a text as they are, so that a click opens them. */
import { safeTerminalLink } from './ansi-sanitize.ts';
import type { Line } from './cell-grid.ts';

export interface WebAddress {
  readonly start: number;
  readonly end: number;
  readonly url: string;
}

/** What may be an address, with all that stands behind it without a space. Chinese and Japanese have none before it, but marks of their own after it. */
export const ADDRESS_LIKE = '(?<![A-Za-z0-9])(?:https?:\\/\\/|www\\.(?=[\\p{L}\\p{N}]))[^\\s<>"\'`“”«»、。，；：！？（）「」『』【】《》〈〉\\p{Cc}]+';
const ADDRESS_LIKE_RE = new RegExp(ADDRESS_LIKE, 'giu');
const MAY_HOLD_ONE_RE = /:\/\/|www\./i;
const CLOSING = ')]}';
const OPENING = '([{';
const ENDS_A_SENTENCE = '.,;:!?*_~…|\\';

/** The address in what looks like one: what ends the sentence or closes a bracket before it doesn't belong to it. */
export function addressIn(like: string): string {
  // The name of a link is an address too.
  const address = like.split('](', 1)[0]!;
  /** How many more brackets of each kind are closed than opened. */
  const extra = [0, 0, 0];
  for (const char of address) {
    if (CLOSING.includes(char)) extra[CLOSING.indexOf(char)]! += 1;
    else if (OPENING.includes(char)) extra[OPENING.indexOf(char)]! -= 1;
  }
  let end = address.length;
  for (; end > 0; end -= 1) {
    const last = address[end - 1]!;
    const kind = CLOSING.indexOf(last);
    if (kind >= 0 && extra[kind]! > 0) extra[kind]! -= 1;
    else if (!ENDS_A_SENTENCE.includes(last)) break;
  }
  return address.slice(0, end);
}

/** Where an address leads, or nothing when it is none. */
export const urlOf = (address: string): string | undefined => {
  if (/^(?:https?:\/\/|www\.)$/i.test(address)) return undefined;
  return safeTerminalLink(/^www\./i.test(address) ? `http://${address}` : address);
};

export function webAddresses(text: string): WebAddress[] {
  if (!MAY_HOLD_ONE_RE.test(text)) return [];
  return [...text.matchAll(ADDRESS_LIKE_RE)].flatMap(({ 0: like, index }) => {
    const address = addressIn(like);
    const url = urlOf(address);
    return url === undefined ? [] : [{ start: index, end: index + address.length, url }];
  });
}

/** One line in cells, before it is divided into rows. */
export function linkedCells(cells: Line): Line {
  // The second half of a wide letter has none of its own.
  const text = cells.map(({ char }) => char).join('');
  const addresses = webAddresses(text);
  if (addresses.length === 0) return cells;
  let at = 0;
  let next = 0;
  return cells.map((cell) => {
    const from = at;
    at += cell.char.length;
    while (next < addresses.length && addresses[next]!.end <= from) next += 1;
    const address = addresses[next];
    return address && from >= address.start && cell.link === undefined ? { ...cell, link: address.url, underline: true } : cell;
  });
}

const PART_RE = /\x1b\]8;[^;\x07\x1b]*;([^\x07\x1b]*)(?:\x07|\x1b\\)|\x1b\[[0-9;:]*m|[^\x1b]+|\x1b/g;

/** The same for a line that has its colors in it, and maybe links already. */
export function linkedText(line: string): string {
  if (!MAY_HOLD_ONE_RE.test(line)) return line;
  let plain = '';
  /** Where each letter of `plain` stands in the line. */
  const places: number[] = [];
  let isInLink = false;
  for (const { 0: part, 1: target, index } of line.matchAll(PART_RE)) {
    if (target !== undefined) {
      isInLink = target !== '';
      plain += ' ';
      places.push(index);
    } else if (!part.startsWith('\x1b')) {
      plain += isInLink ? ' '.repeat(part.length) : part;
      for (let i = 0; i < part.length; i += 1) places.push(index + i);
    }
  }
  let out = '';
  let done = 0;
  for (const { start, end, url } of webAddresses(plain)) {
    const from = places[start]!;
    const to = places[end - 1]! + 1;
    out += `${line.slice(done, from)}\x1b]8;;${url}\x1b\\\x1b[4m${line.slice(from, to)}\x1b[24m\x1b]8;;\x1b\\`;
    done = to;
  }
  return out + line.slice(done);
}
