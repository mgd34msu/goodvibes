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

/** `+(a|b)` and the like: one of these patterns or none (`?`), any number of them one after the other (`*`), at least one (`+`), one (`@`), or anything else (`!`). */
export interface PatternList {
  readonly kind: '?' | '*' | '+' | '@' | '!';
  readonly options: ReadonlyArray<readonly PatternPart[]>;
}
/** `*` by itself stands for anything. */
export type PatternPart = PatternPlace | '*' | PatternList;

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
/** So many places in a text are noted for a pattern with lists. */
const MOST_NOTED = 2_000_000;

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

const isPatternList = (part: PatternPart): part is PatternList => typeof part === 'object' && 'kind' in part;
/** Places in a text. */
type Places = ReadonlySet<number>;
const NOWHERE: Places = new Set();

/**
 * The same for a pattern with lists in it, which only stand for something with a setting (`extglob`). For each part of the pattern
 * it is noted where it can end, for all the places together where the one before it can, so nothing is gone through twice.
 */
export class PatternWithLists {
  /** It would take too long to tell. What was answered then means nothing. */
  isTooMuch = false;
  /** How many places were noted. */
  noted = 0;
  readonly hasClasses: boolean;
  /** Not every shell finds what it stands for, or not where something is replaced. */
  readonly canBeMissed: boolean;
  readonly canBeMissedWithin: boolean;
  private readonly canBeEmpty = new Map<PatternList, boolean>();

  constructor(private readonly parts: readonly PatternPart[], canBeMissed = false) {
    const isSome = (own: readonly PatternPart[], is: (part: PatternPart, at: number, all: readonly PatternPart[]) => boolean): boolean =>
      own.some((part, at) => is(part, at, own) || (isPatternList(part) && part.options.some((option) => isSome(option, is))));
    this.hasClasses = isSome(parts, (part) => typeof part === 'object' && !isPatternList(part) && part.classes.length > 0);
    // Behind a `*`, bash doesn't find at the end of the text what can stand for nothing at all.
    const isMissedBehind = (rest: readonly PatternPart[]): boolean => {
      const [first] = rest;
      return first !== undefined && isPatternList(first) && (first.kind === '!' || rest.every((one) => this.isNothing(one)));
    };
    const isSkipped = (part: PatternPart): boolean => part === '*' || part === 'any' || (isPatternList(part) && (part.kind === '?' || part.kind === '*'));
    const restFrom = (own: readonly PatternPart[]): readonly PatternPart[] => own.slice(own.findIndex((part) => !isSkipped(part)) >>> 0);
    this.canBeMissed = canBeMissed || isSome(parts, (part, at, all) => part === '*' && isMissedBehind(restFrom(all.slice(at + 1))));
    // Where it replaces something, it looks for it with a `*` in front.
    const rest = restFrom(parts);
    this.canBeMissedWithin = this.canBeMissed || (parts.slice(0, parts.length - rest.length).includes('any') && isMissedBehind(rest));
  }

  /** Where the shortest or the longest beginning that it stands for ends. */
  endOfStart(text: string, isLongest: boolean, from = 0): number | undefined {
    return this.furthest(this.behind(this.parts, new Set([from]), text, 1), isLongest);
  }

  /** Where the shortest or the longest end that it stands for starts. */
  startOfEnd(text: string, isLongest: boolean): number | undefined {
    return this.furthest(this.behind(this.parts, new Set([text.length]), text, -1), !isLongest);
  }

  /** What stands around the first, or around each, that it stands for, and what was found between these parts. */
  around(text: string, isEach: boolean): Around {
    const parts: string[] = [];
    const found: string[] = [];
    // In nothing at all only what begins with a `*` is found.
    const starts = text === '' && !this.beginsWithAny ? [] : [...this.behind(this.parts, this.allFrom(text.length, text, -1), text, -1)].sort((one, other) => one - other);
    let kept = 0;
    let at = 0;
    for (const start of starts) {
      if (start < at || (start === text.length && start > 0)) continue;
      const end = this.endOfStart(text, true, start);
      if (end === undefined) break;
      parts.push(text.slice(kept, start));
      found.push(text.slice(start, end));
      kept = end;
      // Behind nothing the next one isn't looked for at the same place.
      at = end > start || end >= text.length ? end : end + sizeOf(text.codePointAt(end)!);
      if (!isEach) break;
    }
    parts.push(text.slice(kept));
    return { parts, found };
  }

  get beginsWithAny(): boolean {
    const [first] = this.parts;
    return first === '*' || (first !== undefined && isPatternList(first) && first.kind === '*');
  }

  private furthest(places: Places, isLast: boolean): number | undefined {
    let furthest: number | undefined;
    for (const place of places) if (furthest === undefined || (isLast ? place > furthest : place < furthest)) furthest = place;
    return furthest;
  }

  private note(places: Places): Places {
    this.noted += places.size + 1;
    this.isTooMuch ||= this.noted > MOST_NOTED;
    return this.isTooMuch ? NOWHERE : places;
  }

  /** This place and all those after it, or before it. */
  private allFrom(from: number, text: string, step: 1 | -1): Places {
    const all = new Set<number>([from]);
    for (let at = from; !this.isTooMuch && (step > 0 ? at < text.length : at > 0);) {
      at += step * sizeOf(step > 0 ? text.codePointAt(at)! : charBefore(text, at));
      all.add(at);
      if (this.noted + all.size > MOST_NOTED) this.isTooMuch = true;
    }
    return this.note(all);
  }

  /** Where all these parts together can end when they begin at one of these places. Backwards it is the other way round. */
  private behind(parts: readonly PatternPart[], from: Places, text: string, step: 1 | -1): Places {
    let places = from;
    for (let i = 0; i < parts.length && places.size > 0; i += 1) places = this.behindOne(parts[step > 0 ? i : parts.length - 1 - i]!, places, text, step);
    return places;
  }

  private behindOne(part: PatternPart, from: Places, text: string, step: 1 | -1): Places {
    if (part === '*') return this.allFrom(this.furthest(from, step < 0)!, text, step);
    if (!isPatternList(part)) {
      const places = new Set<number>();
      for (const at of from) {
        if (step > 0 ? at >= text.length : at <= 0) continue;
        const char = step > 0 ? text.codePointAt(at)! : charBefore(text, at);
        if (isAt(part, char)) places.add(at + step * sizeOf(char));
      }
      return this.note(places);
    }
    if (part.kind === '!') return this.behindAnythingElse(part, from, text, step);
    const places = new Set<number>(part.kind === '?' || part.kind === '*' ? from : []);
    let next = from;
    do {
      const more = new Set<number>();
      for (const option of part.options) {
        for (const place of this.behind(option, next, text, step)) {
          if (places.has(place)) continue;
          places.add(place);
          more.add(place);
        }
      }
      next = this.note(more);
    } while (next.size > 0 && (part.kind === '*' || part.kind === '+'));
    return this.isTooMuch ? NOWHERE : places;
  }

  /** `!(a|b)`: every place that can't be told by one of these patterns, from one of the places at least. */
  private behindAnythingElse(part: PatternList, from: Places, text: string, step: 1 | -1): Places {
    const starts = [...from].sort((one, other) => step * (one - other));
    const [first] = starts;
    if (first === undefined) return NOWHERE;
    const behindIt = (start: number): Places => new Set(part.options.flatMap((option) => [...this.behind(option, new Set([start]), text, step)]));
    const missing = new Set(behindIt(first));
    // Nothing at all is something else as well.
    if (!this.canBeNothing(part)) for (const start of starts) missing.delete(start);
    for (const start of starts.slice(1)) {
      const open = [...missing].filter((place) => step * (place - start) >= 0);
      this.note(missing);
      if (open.length === 0 || this.isTooMuch) break;
      const own = behindIt(start);
      for (const place of open) if (!own.has(place)) missing.delete(place);
    }
    const places = new Set(this.allFrom(first, text, step));
    for (const place of missing) places.delete(place);
    return this.isTooMuch ? NOWHERE : places;
  }

  /** Whether one of its patterns stands for nothing at all. */
  private canBeNothing(list: PatternList): boolean {
    const known = this.canBeEmpty.get(list);
    if (known !== undefined) return known;
    const canBe = list.options.some((option) => option.every((part) => this.isNothing(part)));
    this.canBeEmpty.set(list, canBe);
    return canBe;
  }

  /** Whether this can stand for nothing at all. */
  private isNothing(part: PatternPart): boolean {
    if (!isPatternList(part)) return part === '*';
    return part.kind === '*' || part.kind === '?' || (part.kind === '!' ? !this.canBeNothing(part) : this.canBeNothing(part));
  }
}
