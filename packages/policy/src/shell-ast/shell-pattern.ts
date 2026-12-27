/**
 * Finds what a pattern of the shell stands for in a text, the first and the longest or shortest as bash does. The text is walked
 * over once for each piece between two `*`, without trying the lengths of a `*` or the places of a piece one after the other, so
 * the time grows with the text alone.
 */

/** What stands in brackets: characters from one to another (from, to, from, to, …), and classes. */
export interface PatternSet {
  readonly isNot: boolean;
  readonly ranges: readonly number[];
  readonly classes: readonly RegExp[];
}
/** One character: this one, one of a set, or any. */
export type PatternPlace = number | PatternSet | 'any';

/** What `[:…:]` can name. */
export const CLASSES: Readonly<Record<string, RegExp | undefined>> = {
  alnum: /[\p{L}\p{N}]/u,
  alpha: /\p{L}/u,
  ascii: /[\0-\x7f]/,
  blank: /[\t \u1680\u2000-\u2006\u2008-\u200a\u205f\u3000]/,
  cntrl: /\p{Cc}/u,
  digit: /[0-9]/,
  graph: /[^\p{Z}\p{C}]/u,
  lower: /\p{Ll}/u,
  print: /[^\p{Zl}\p{Zp}\p{C}]/u,
  punct: /[\p{P}\p{S}]/u,
  space: /[\t-\r \u1680\u2000-\u2006\u2008-\u200a\u2028\u2029\u205f\u3000]/,
  upper: /\p{Lu}/u,
  word: /[\p{L}\p{N}_]/u,
  xdigit: /[0-9A-Fa-f]/,
};

/** What stands between two `*`. */
interface Piece {
  readonly places: readonly PatternPlace[];
  /** When every place is a character. */
  readonly text: string | undefined;
}
interface Found {
  readonly start: number;
  readonly end: number;
}
/** What stands around what was found, and that itself, one less. */
export interface Around {
  readonly parts: readonly string[];
  readonly found: readonly string[];
}

/** Only a piece of thousands of places that nearly fits everywhere in a very long text comes to that. */
const MOST_STEPS = 200_000_000;

const sizeOf = (char: number): number => (char > 0xffff ? 2 : 1);

function charBefore(text: string, end: number): number {
  const last = text.charCodeAt(end - 1);
  if (last < 0xdc00 || last > 0xdfff || end < 2) return last;
  const both = text.codePointAt(end - 2)!;
  return both > 0xffff ? both : last;
}

function isAt(place: PatternPlace, char: number): boolean {
  if (place === 'any') return true;
  if (typeof place === 'number') return place === char;
  for (let i = 0; i < place.ranges.length; i += 2) {
    if (char >= place.ranges[i]! && char <= place.ranges[i + 1]!) return !place.isNot;
  }
  return place.classes.length > 0 && place.classes.some((one) => one.test(String.fromCodePoint(char))) ? !place.isNot : place.isNot;
}

export class ShellPattern {
  /** It would take too long to tell. What was answered then means nothing. */
  isTooMuch = false;
  private steps = 0;
  readonly hasClasses: boolean;
  private readonly pieces: readonly Piece[];

  /** The pieces of the pattern between its `*`. As a text, one stands only for itself. `canBeMissed`: not every shell finds what it stands for. */
  constructor(pieces: readonly (readonly PatternPlace[] | string)[], readonly canBeMissed = false) {
    this.hasClasses = pieces.some((places) => typeof places !== 'string' && places.some((place) => typeof place === 'object' && place.classes.length > 0));
    this.pieces = pieces.map((places) => {
      if (typeof places === 'string') return { places: [], text: places };
      const chars = places.filter((place) => typeof place === 'number');
      return { places, text: chars.length < places.length ? undefined : chars.map((char) => String.fromCodePoint(char)).join('') };
    });
  }

  /** Where the shortest or the longest beginning that it stands for ends. */
  endOfStart(text: string, isLongest: boolean, from = 0): number | undefined {
    let end = this.endAt(this.pieces[0]!, text, from);
    for (let i = 1; i < this.pieces.length && end !== undefined; i += 1) {
      const isLast = i === this.pieces.length - 1;
      end = (isLast && isLongest ? this.last(this.pieces[i]!, text, end, text.length) : this.first(this.pieces[i]!, text, end, text.length))?.end;
    }
    return end;
  }

  /** Where the shortest or the longest end that it stands for starts. */
  startOfEnd(text: string, isLongest: boolean): number | undefined {
    let start = this.startAt(this.pieces.at(-1)!, text, text.length);
    for (let i = this.pieces.length - 2; i >= 0 && start !== undefined; i -= 1) {
      start = (i === 0 && isLongest ? this.first(this.pieces[i]!, text, 0, start) : this.last(this.pieces[i]!, text, 0, start))?.start;
    }
    return start;
  }

  /** What stands around the first, or around each, that it stands for, and what was found between these parts. */
  around(text: string, isEach: boolean): Around {
    const parts: string[] = [];
    const found: string[] = [];
    let at = 0;
    do {
      const start = this.first(this.pieces[0]!, text, at, text.length)?.start;
      // When the rest isn't behind the first place, it isn't behind a later one.
      const end = start === undefined ? undefined : this.endOfStart(text, true, start);
      if (start === undefined || end === undefined) break;
      parts.push(text.slice(at, start));
      found.push(text.slice(start, end));
      at = end;
    } while (isEach && at < text.length);
    parts.push(text.slice(at));
    return { parts, found };
  }

  private endAt({ places, text: wanted }: Piece, text: string, from: number): number | undefined {
    if (wanted !== undefined) return text.startsWith(wanted, from) ? from + wanted.length : undefined;
    let at = from;
    for (const place of places) {
      if (at >= text.length) return undefined;
      const char = text.codePointAt(at)!;
      if (!isAt(place, char)) return undefined;
      at += sizeOf(char);
    }
    return at;
  }

  private startAt({ places, text: wanted }: Piece, text: string, end: number): number | undefined {
    if (wanted !== undefined) return text.endsWith(wanted, end) ? end - wanted.length : undefined;
    let at = end;
    for (let i = places.length - 1; i >= 0; i -= 1) {
      if (at <= 0) return undefined;
      const char = charBefore(text, at);
      if (!isAt(places[i]!, char)) return undefined;
      at -= sizeOf(char);
    }
    return at;
  }

  private first(piece: Piece, text: string, from: number, to: number): Found | undefined {
    if (piece.text !== undefined) {
      const start = text.indexOf(piece.text, from);
      return start < 0 || start + piece.text.length > to ? undefined : { start, end: start + piece.text.length };
    }
    const end = this.walk(piece.places, text, from, to);
    const start = end === undefined ? undefined : this.startAt(piece, text, end);
    return start === undefined || end === undefined ? undefined : { start, end };
  }

  private last(piece: Piece, text: string, from: number, to: number): Found | undefined {
    if (piece.text !== undefined) {
      const start = to - piece.text.length < from ? -1 : text.lastIndexOf(piece.text, to - piece.text.length);
      return start < from ? undefined : { start, end: start + piece.text.length };
    }
    const start = this.walk(piece.places.toReversed(), text, to, from);
    const end = start === undefined ? undefined : this.endAt(piece, text, start);
    return start === undefined || end === undefined ? undefined : { start, end };
  }

  /** From one end to the other, up to behind the first that all places fit. How many of them fit so far is kept for each beginning at once, a bit for each. */
  private walk(places: readonly PatternPlace[], text: string, from: number, to: number): number | undefined {
    const isBack = to < from;
    const lastWord = (places.length - 1) >> 5;
    const lastBit = 1 << ((places.length - 1) & 31);
    const fits: number[] = [];
    /** The last of `fits` with something in it. */
    let top = 0;
    const known = new Map<number, number[]>();
    for (let at = from; isBack ? at > to : at < to;) {
      const char = isBack ? charBefore(text, at) : text.codePointAt(at)!;
      at += isBack ? -sizeOf(char) : sizeOf(char);
      let masks = known.get(char);
      if (!masks) known.set(char, (masks = []));
      let newTop = 0;
      let carried = 1;
      for (let word = 0; word <= lastWord && (word <= top || carried !== 0); word += 1) {
        const before = fits[word] ?? 0;
        let mask = masks[word];
        if (mask === undefined) {
          mask = places.slice(word * 32, word * 32 + 32).reduce<number>((bits, place, i) => (isAt(place, char) ? bits | (1 << i) : bits), 0);
          masks[word] = mask;
          this.steps += 32;
        }
        const after = ((before << 1) | carried) & mask;
        fits[word] = after;
        if (after !== 0) newTop = word;
        carried = before >>> 31;
        this.steps += 1;
      }
      top = newTop;
      if (top === lastWord && (fits[top]! & lastBit) !== 0) return at;
      if (this.steps > MOST_STEPS) {
        this.isTooMuch = true;
        return undefined;
      }
    }
    return undefined;
  }
}
