/**
 * Reads the blocks a JPEG 2000 is made of. Their numbers come bit by bit, from the highest bits to the lowest ones, and each
 * bit goes by what is known of the numbers around it already.
 */
import { UnreadablePicture } from './pixels.ts';

/** For each state how likely the less likely bit is, the state after the likely one and after the other one. The last says that it turns round which is which. */
const STATES: readonly (readonly [number, number, number, 0 | 1])[] = [
  [0x5601, 1, 1, 1], [0x3401, 2, 6, 0], [0x1801, 3, 9, 0], [0x0ac1, 4, 12, 0], [0x0521, 5, 29, 0], [0x0221, 38, 33, 0], [0x5601, 7, 6, 1], [0x5401, 8, 14, 0],
  [0x4801, 9, 14, 0], [0x3801, 10, 14, 0], [0x3001, 11, 17, 0], [0x2401, 12, 18, 0], [0x1c01, 13, 20, 0], [0x1601, 29, 21, 0], [0x5601, 15, 14, 1], [0x5401, 16, 14, 0],
  [0x5101, 17, 15, 0], [0x4801, 18, 16, 0], [0x3801, 19, 17, 0], [0x3401, 20, 18, 0], [0x3001, 21, 19, 0], [0x2801, 22, 19, 0], [0x2401, 23, 20, 0], [0x2201, 24, 21, 0],
  [0x1c01, 25, 22, 0], [0x1801, 26, 23, 0], [0x1601, 27, 24, 0], [0x1401, 28, 25, 0], [0x1201, 29, 26, 0], [0x1101, 30, 27, 0], [0x0ac1, 31, 28, 0], [0x09c1, 32, 29, 0],
  [0x08a1, 33, 30, 0], [0x0521, 34, 31, 0], [0x0441, 35, 32, 0], [0x02a1, 36, 33, 0], [0x0221, 37, 34, 0], [0x0141, 38, 35, 0], [0x0111, 39, 36, 0], [0x0085, 40, 37, 0],
  [0x0049, 41, 38, 0], [0x0025, 42, 39, 0], [0x0015, 43, 40, 0], [0x0009, 44, 41, 0], [0x0005, 45, 42, 0], [0x0001, 45, 43, 0], [0x5601, 46, 46, 0],
];
/** A context holds the number of its state, and 64 more when 1 is the likely bit. These have what follows for both. */
const CHANCES = Uint16Array.from({ length: 128 }, (_, state) => STATES[state & 63]?.[0] ?? 0);
const AFTER_LIKELY = Uint8Array.from({ length: 128 }, (_, state) => (state & 64) | (STATES[state & 63]?.[1] ?? 0));
const AFTER_UNLIKELY = Uint8Array.from({ length: 128 }, (_, state) => {
  const [, , next = 0, turns = 0] = STATES[state & 63] ?? [];
  return (state & 64) ^ (turns << 6) | next;
});

/** What is known of a number: which of its neighbours are more than zero, and which of those beside, above and below it are negative. */
const NORTH_EAST = 0x01;
const SOUTH_EAST = 0x02;
const SOUTH_WEST = 0x04;
const NORTH_WEST = 0x08;
const NORTH = 0x10;
const EAST = 0x20;
const SOUTH = 0x40;
const WEST = 0x80;
const ANY_NEIGHBOUR = 0xff;
const NORTH_NEGATIVE = 0x100;
const EAST_NEGATIVE = 0x200;
const SOUTH_NEGATIVE = 0x400;
const WEST_NEGATIVE = 0x800;
/** And of itself: that it is more than zero, that it is negative, that it got a bit after its first one, and that it had its turn for these bits. */
const FOUND = 0x1000;
const NEGATIVE = 0x2000;
const REFINED = 0x4000;
const DONE = 0x8000;

/** Which way the numbers of a band show what is fine: across, down, both, or neither. */
export type BandKind = 0 | 1 | 2 | 3;

const count = (flags: number, ...which: readonly number[]): number => which.filter((flag) => (flags & flag) !== 0).length;

/** The context for whether a number is more than zero, by the kind of its band and by its neighbours. */
const FOUND_CONTEXTS: readonly Uint8Array[] = ([0, 1, 2, 3] as const).map((kind) => Uint8Array.from({ length: 256 }, (_, flags) => {
  const beside = count(flags, EAST, WEST);
  const above = count(flags, NORTH, SOUTH);
  const corners = count(flags, NORTH_EAST, SOUTH_EAST, SOUTH_WEST, NORTH_WEST);
  if (kind === 3) {
    const straight = Math.min(2, beside + above);
    return corners >= 3 ? 8 : corners === 2 ? 6 + Math.min(1, straight) : corners * 3 + straight;
  }
  const [along, across] = kind === 1 ? [above, beside] : [beside, above];
  if (along === 2) return 8;
  if (along === 1) return across > 0 ? 7 : corners > 0 ? 6 : 5;
  return across > 0 ? 2 + across : Math.min(2, corners);
}));

/** The context for its sign, by its neighbours: 32 more when the bit is to be turned round. */
const SIGN_CONTEXTS = Uint8Array.from({ length: 256 }, (_, flags) => {
  // Four bits for which ones are more than zero, and four for which of them are negative.
  const side = (first: number, second: number): number => {
    const sign = (place: number): number => ((flags >> place) & 1) * (1 - 2 * ((flags >> (place + 4)) & 1));
    return Math.sign(sign(first) + sign(second));
  };
  const above = side(0, 2);
  const beside = side(1, 3);
  const isTurned = beside < 0 || (beside === 0 && above < 0);
  const context = beside === 0 ? 9 + Math.abs(above) : 12 + beside * above;
  return context | (isTurned ? 32 : 0);
});
const FIRST_REFINED = 14;
const RUN = 17;
const EVEN = 18;
const CONTEXTS = 19;

/** What a block can say about how it is made. */
const HAS_BARE_BITS = 0x01;
const BEGINS_ANEW = 0x02;
const ENDS_EACH = 0x04;
const LOOKS_NOT_DOWN = 0x08;
const HAS_MARKS = 0x20;
export const IS_FAST = 0x40;
/** After so many turns some bits can stand there as they are. */
const TURNS_BEFORE_BARE = 10;

/** Some turns of a block whose bits belong together. */
export interface Segment {
  turns: number;
  /** How many it can have. */
  readonly most: number;
  /** They come in several pieces. */
  readonly pieces: Uint8Array[];
}

export function nextSegment(style: number, before: Segment | undefined): Segment {
  const most = (style & ENDS_EACH) !== 0 ? 1 : (style & HAS_BARE_BITS) === 0 ? Infinity : !before ? TURNS_BEFORE_BARE : before.most === 2 ? 1 : 2;
  return { turns: 0, most, pieces: [] };
}

export interface CodedBlock {
  readonly width: number;
  readonly height: number;
  readonly segments: readonly Segment[];
  /** How many bits its largest number can have. */
  readonly bits: number;
}

/** Reads one block after the other. */
export class BlockReader {
  /** Twice the size of each number of the block: the last bit is for the half that a number has which was cut off. */
  sizes = new Int32Array(0);
  private flags = new Uint16Array(0);
  private readonly contexts = new Uint8Array(CONTEXTS);
  private bytes = new Uint8Array(0);
  private at = 0;
  private range = 0;
  private code = 0;
  private bitsLeft = 0;
  private width = 0;
  private height = 0;
  private looksDown = true;

  constructor(private readonly kind: BandKind, private readonly style: number) {}

  isNegative(x: number, y: number): boolean {
    return (this.flags[(y + 1) * (this.width + 2) + x + 1]! & NEGATIVE) !== 0;
  }

  read({ width, height, segments, bits }: CodedBlock): void {
    if (bits > 30) throw new UnreadablePicture('It is damaged.');
    if (this.sizes.length < width * height) this.sizes = new Int32Array(width * height);
    else this.sizes.fill(0, 0, width * height);
    const flagCount = (width + 2) * (height + 2);
    if (this.flags.length < flagCount) this.flags = new Uint16Array(flagCount);
    else this.flags.fill(0, 0, flagCount);
    this.width = width;
    this.height = height;
    this.looksDown = (this.style & LOOKS_NOT_DOWN) === 0;
    this.forget();
    let nth = 0;
    for (const { turns, pieces } of segments) {
      if (turns === 0) continue;
      this.take(pieces);
      // The first turn is one of the third kind.
      const isBare = (this.style & HAS_BARE_BITS) !== 0 && nth >= TURNS_BEFORE_BARE && nth % 3 !== 0;
      if (isBare) this.beginBare(); else this.begin();
      for (let i = 0; i < turns; i += 1, nth += 1) {
        const bit = bits - 1 - Math.floor((nth + 2) / 3);
        if (bit < 0) throw new UnreadablePicture('It is damaged.');
        if (nth % 3 === 1) this.findBeside(bit, isBare);
        else if (nth % 3 === 2) this.refine(bit, isBare);
        else this.findOthers(bit);
        if ((this.style & BEGINS_ANEW) !== 0) this.forget();
      }
    }
  }

  private forget(): void {
    this.contexts.fill(0);
    this.contexts[0] = 4;
    this.contexts[RUN] = 3;
    this.contexts[EVEN] = 46;
  }

  /** Puts the bytes of a segment together. Behind them there are only bits that are 1. */
  private take(pieces: readonly Uint8Array[]): void {
    const size = pieces.reduce((sum, piece) => sum + piece.length, 0);
    if (this.bytes.length < size + 2) this.bytes = new Uint8Array(size * 2 + 2);
    let at = 0;
    for (const piece of pieces) {
      this.bytes.set(piece, at);
      at += piece.length;
    }
    this.bytes.fill(0xff, size, size + 2);
  }

  private begin(): void {
    this.at = 0;
    this.code = this.bytes[0]! << 16;
    this.nextByte();
    this.code <<= 7;
    this.bitsLeft -= 7;
    this.range = 0x8000;
  }

  private nextByte(): void {
    const next = this.bytes[this.at + 1]!;
    if (this.bytes[this.at] !== 0xff) {
      this.at += 1;
      this.code = (this.code + (next << 8)) | 0;
      this.bitsLeft = 8;
    } else if (next > 0x8f) {
      this.code = (this.code + 0xff00) | 0;
      this.bitsLeft = 8;
    } else {
      this.at += 1;
      this.code = (this.code + (next << 9)) | 0;
      this.bitsLeft = 7;
    }
  }

  private bit(place: number): number {
    const { contexts } = this;
    const state = contexts[place]!;
    const chance = CHANCES[state]!;
    let range = this.range - chance;
    let isLikely: boolean;
    if (this.code >>> 16 < chance) {
      isLikely = range < chance;
      range = chance;
    } else {
      this.code = (this.code - (chance << 16)) | 0;
      if (range >= 0x8000) {
        this.range = range;
        return state >> 6;
      }
      isLikely = range >= chance;
    }
    contexts[place] = isLikely ? AFTER_LIKELY[state]! : AFTER_UNLIKELY[state]!;
    do {
      if (this.bitsLeft === 0) this.nextByte();
      range <<= 1;
      this.code <<= 1;
      this.bitsLeft -= 1;
    } while (range < 0x8000);
    this.range = range;
    return isLikely ? state >> 6 : 1 - (state >> 6);
  }

  private beginBare(): void {
    this.at = -1;
    this.code = 0;
    this.bitsLeft = 0;
  }

  /** The next bit that stands there as it is. After a byte of ones comes one with only seven. */
  private bareBit(): number {
    if (this.bitsLeft === 0) {
      const isAfterOnes = this.code === 0xff;
      this.at += 1;
      this.code = this.bytes[this.at] ?? 0xff;
      this.bitsLeft = isAfterOnes ? 7 : 8;
    }
    this.bitsLeft -= 1;
    return (this.code >> this.bitsLeft) & 1;
  }

  /** Reads the sign of a number that is more than zero, and tells its neighbours. */
  private find(at: number, place: number, y: number, size: number, isBare: boolean): void {
    const { flags } = this;
    const known = flags[at]!;
    let isNegative: number;
    if (isBare) {
      isNegative = this.bareBit();
    } else {
      const context = SIGN_CONTEXTS[known >> 4 & 0xff]!;
      isNegative = this.bit(context & 31) ^ (context >> 5);
    }
    this.sizes[place] = size;
    flags[at] = known | FOUND | (isNegative ? NEGATIVE : 0);
    const line = this.width + 2;
    flags[at - 1]! |= EAST | (isNegative ? EAST_NEGATIVE : 0);
    flags[at + 1]! |= WEST | (isNegative ? WEST_NEGATIVE : 0);
    flags[at + line - 1]! |= NORTH_EAST;
    flags[at + line]! |= NORTH | (isNegative ? NORTH_NEGATIVE : 0);
    flags[at + line + 1]! |= NORTH_WEST;
    // Lines go four by four, and those above can be kept from knowing of the ones below.
    if (this.looksDown || (y & 3) !== 0) {
      flags[at - line - 1]! |= SOUTH_EAST;
      flags[at - line]! |= SOUTH | (isNegative ? SOUTH_NEGATIVE : 0);
      flags[at - line + 1]! |= SOUTH_WEST;
    }
  }

  /** The turn of those that are zero so far and have a neighbour that isn't. */
  private findBeside(bit: number, isBare: boolean): void {
    const { width, height, flags } = this;
    const contexts = FOUND_CONTEXTS[this.kind]!;
    const line = width + 2;
    const size = 3 << bit;
    for (let top = 0; top < height; top += 4) {
      const end = Math.min(top + 4, height);
      for (let x = 0; x < width; x += 1) {
        for (let y = top, at = (top + 1) * line + x + 1; y < end; y += 1, at += line) {
          const known = flags[at]!;
          if ((known & ANY_NEIGHBOUR) === 0 || (known & FOUND) !== 0) continue;
          if ((isBare ? this.bareBit() : this.bit(contexts[known & ANY_NEIGHBOUR]!)) === 1) this.find(at, y * width + x, y, size, isBare);
          flags[at]! |= DONE;
        }
      }
    }
  }

  /** The next bit of those that were found before. */
  private refine(bit: number, isBare: boolean): void {
    const { width, height, flags, sizes } = this;
    const line = width + 2;
    const half = 1 << bit;
    for (let top = 0; top < height; top += 4) {
      const end = Math.min(top + 4, height);
      for (let x = 0; x < width; x += 1) {
        for (let y = top, at = (top + 1) * line + x + 1; y < end; y += 1, at += line) {
          const known = flags[at]!;
          if ((known & (FOUND | DONE)) !== FOUND) continue;
          const one = isBare ? this.bareBit() : this.bit(FIRST_REFINED + ((known & REFINED) !== 0 ? 2 : (known & ANY_NEIGHBOUR) !== 0 ? 1 : 0));
          sizes[y * width + x]! += one === 1 ? half : -half;
          flags[at] = known | REFINED;
        }
      }
    }
  }

  /** The turn of all others. Four of them below one another that have no neighbour can be zero together. */
  private findOthers(bit: number): void {
    const { width, height, flags } = this;
    const contexts = FOUND_CONTEXTS[this.kind]!;
    const line = width + 2;
    const size = 3 << bit;
    for (let top = 0; top < height; top += 4) {
      const end = Math.min(top + 4, height);
      for (let x = 0; x < width; x += 1) {
        const first = (top + 1) * line + x + 1;
        let y = top;
        let isFound = false;
        if (top + 4 <= height && ((flags[first]! | flags[first + line]! | flags[first + 2 * line]! | flags[first + 3 * line]!) & (ANY_NEIGHBOUR | FOUND | DONE)) === 0) {
          if (this.bit(RUN) === 0) continue;
          y += this.bit(EVEN) << 1;
          y += this.bit(EVEN);
          isFound = true;
        }
        for (let at = first + (y - top) * line; y < end; y += 1, at += line) {
          const known = flags[at]!;
          if (isFound || ((known & (FOUND | DONE)) === 0 && this.bit(contexts[known & ANY_NEIGHBOUR]!) === 1)) this.find(at, y * width + x, y, size, false);
          isFound = false;
        }
        for (let at = first, i = top; i < end; i += 1, at += line) flags[at]! &= ~DONE;
      }
    }
    if ((this.style & HAS_MARKS) !== 0) for (let i = 0; i < 4; i += 1) this.bit(EVEN);
  }
}
