/**
 * Reads LERC, which programs for maps use for heights and other measurements: each number is as exact as was asked for. They are
 * stored in small squares, by how far each is above the least one in its square. This is its second kind, the one in TIFFs.
 */
import { checkSize, ofUnknownKind, UnreadablePicture } from './pixels.ts';

type Numbers = Int8Array | Uint8Array | Int16Array | Uint16Array | Int32Array | Uint32Array | Float32Array | Float64Array;

/** The kinds of numbers in the order in which the format counts them, with how a single one is read. */
const KINDS = [
  { make: (size: number): Numbers => new Int8Array(size), read: 'getInt8', size: 1 },
  { make: (size: number): Numbers => new Uint8Array(size), read: 'getUint8', size: 1 },
  { make: (size: number): Numbers => new Int16Array(size), read: 'getInt16', size: 2 },
  { make: (size: number): Numbers => new Uint16Array(size), read: 'getUint16', size: 2 },
  { make: (size: number): Numbers => new Int32Array(size), read: 'getInt32', size: 4 },
  { make: (size: number): Numbers => new Uint32Array(size), read: 'getUint32', size: 4 },
  { make: (size: number): Numbers => new Float32Array(size), read: 'getFloat32', size: 4 },
  { make: (size: number): Numbers => new Float64Array(size), read: 'getFloat64', size: 8 },
] as const;
const BYTE = 1;
const INT = 4;
const FLOAT = 6;
/** The least number of a square is stored in fewer bytes when it fits: for each kind the ones it can have instead. */
const SMALLER_KINDS: readonly (readonly number[])[] = [[0], [1], [2, 1, 0], [3, 1], [4, 3, 2, 1], [5, 3, 1], [6, 2, 1], [7, 6, 4, 2]];

const damaged = (): UnreadablePicture => new UnreadablePicture('It is damaged.');

/** One of the pictures in a part. The numbers of a pixel follow one another. */
interface LercSamples {
  readonly width: number;
  readonly height: number;
  readonly perPixel: number;
  readonly numbers: Numbers;
  /** Which of the kinds above they are. */
  readonly kind: number;
  /** Which pixels have numbers, when not all of them do. */
  readonly isThere: Uint8Array | undefined;
  /** Where it ends. */
  readonly end: number;
}

/** Goes through the bytes of one picture. */
class Bytes {
  readonly view: DataView;

  constructor(readonly bytes: Uint8Array, public at: number) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  }

  number(kind: number): number {
    const { read, size } = KINDS[kind]!;
    this.at += size;
    return this.view[read](this.at - size, true);
  }

  /** Whole numbers of a few bits each. From version 3 on they begin with the lowest bit, before that with the highest one of each four bytes. */
  whole(count: number, bits: number, version: number): Uint32Array {
    const numbers = new Uint32Array(count);
    const size = Math.ceil((count * bits) / 8);
    const { bytes, at: start } = this;
    if (start + size > bytes.length) throw damaged();
    this.at += size;
    if (version >= 3) {
      for (let i = 0, held = 0, heldBits = 0, at = start; i < count; i += 1) {
        while (heldBits < bits) {
          held += bytes[at]! * 2 ** heldBits;
          heldBits += 8;
          at += 1;
        }
        const over = 2 ** bits;
        numbers[i] = held % over;
        held = Math.floor(held / over);
        heldBits -= bits;
      }
      return numbers;
    }
    // Of the last four bytes the ones that are not needed were left out, which are the lowest.
    const words = new Uint8Array(Math.ceil(size / 4) * 4);
    words.set(bytes.subarray(start, start + (size & ~3)));
    words.set(bytes.subarray(start + (size & ~3), start + size), (size & ~3) + ((4 - (size & 3)) & 3));
    const input = new WordBits(new DataView(words.buffer), 0);
    for (let i = 0; i < count; i += 1) numbers[i] = input.number(bits);
    return numbers;
  }

  /** The same with what stands before them: how many there are, how many bits each has, and sometimes the few that they are. */
  packed(most: number, version: number): Uint32Array {
    const head = this.number(BYTE);
    const count = this.number([5, 3, 1, 1][head >> 6]!);
    const bits = head & 31;
    if (count > most) throw damaged();
    if ((head & 32) === 0) return this.whole(count, bits, version);
    const known = Uint32Array.of(0, ...this.whole(this.number(BYTE) - 1, bits, version));
    return this.whole(count, 32 - Math.clz32(known.length - 1), version).map((place) => known[place] ?? 0);
  }
}

/** Reads bits from the highest to the lowest one of each four bytes, which themselves begin with the lowest. */
class WordBits {
  private bit = 0;

  constructor(private readonly view: DataView, public at: number) {}

  /** Up to 32 bits without going on. Behind the end there are only zeros. */
  ahead(count: number): number {
    if (count === 0) return 0;
    const word = (at: number): number => (at + 4 <= this.view.byteLength ? this.view.getUint32(at, true) : 0);
    const first = word(this.at) << this.bit;
    return (this.bit === 0 ? first : first | word(this.at + 4) >>> (32 - this.bit)) >>> (32 - count);
  }

  skip(count: number): void {
    this.bit += count;
    this.at += (this.bit >> 5) * 4;
    this.bit &= 31;
  }

  number(count: number): number {
    const number = this.ahead(count);
    this.skip(count);
    return number;
  }

  /** What follows begins with four new bytes. */
  end(): number {
    return this.at + (this.bit > 0 ? 4 : 0);
  }
}

/** So many bits of a code are looked up at once. */
const LOOKED_UP = 12;

/** Reads the codes of single bytes, and gives how to read the next one. */
function codeReader(input: Bytes, version: number): () => number {
  const [, size = 0, from = 0, to = 0] = [input.number(INT), input.number(INT), input.number(INT), input.number(INT)];
  if (size > 256 || from < 0 || to <= from || to - from > size) throw damaged();
  const lengths = input.packed(to - from, version);
  const bits = new WordBits(input.view, input.at);
  /** By the first bits of a code: what it stands for, and how long it is. Longer ones are looked for among all. */
  const short = new Uint16Array(2 ** LOOKED_UP);
  const long: { readonly code: number; readonly length: number; readonly means: number }[] = [];
  lengths.forEach((length, i) => {
    if (length === 0) return;
    if (length > 32) throw damaged();
    const means = (from + i) % size;
    const code = bits.number(length);
    if (length > LOOKED_UP) long.push({ code, length, means });
    else short.fill(length << 8 | means, code << (LOOKED_UP - length), (code + 1) << (LOOKED_UP - length));
  });
  const coded = new WordBits(input.view, bits.end());
  return () => {
    if (coded.at >= input.bytes.length) throw damaged();
    const known = short[coded.ahead(LOOKED_UP)]!;
    if (known !== 0) {
      coded.skip(known >> 8);
      return known & 255;
    }
    const found = long.find(({ code, length }) => coded.ahead(length) === code);
    if (!found) throw damaged();
    coded.skip(found.length);
    return found.means;
  };
}

/** Which pixels have numbers: a bit for each, of which the same bytes were put together. */
function maskIn(input: Bytes, size: number, count: number): Uint8Array {
  const end = input.at + size;
  const bits = new Uint8Array(Math.ceil(count / 8));
  for (let to = 0; to < bits.length && input.at < end;) {
    const length = input.number(2);
    if (length > 0) {
      bits.set(input.bytes.subarray(input.at, input.at + length).subarray(0, bits.length - to), to);
      input.at += length;
    } else {
      bits.fill(input.number(BYTE), to, to - length);
    }
    to += Math.abs(length);
  }
  input.at = end;
  return Uint8Array.from({ length: count }, (_, i) => (bits[i >> 3]! >> (7 - (i & 7))) & 1);
}

/** The checksum a file has of itself. */
function checksum(bytes: Uint8Array): number {
  let [low, high] = [0xffff, 0xffff];
  for (let at = 0; at < bytes.length;) {
    for (const end = Math.min(at + 718, bytes.length); at < end; at += 2) {
      low += bytes[at]! * 256 + (bytes[at + 1] ?? 0);
      high += low;
    }
    low = (low & 0xffff) + (low >>> 16);
    high = (high & 0xffff) + Math.floor(high / 0x10000);
  }
  low = (low & 0xffff) + (low >>> 16);
  high = (high & 0xffff) + (high >>> 16);
  return (high << 16 | low) >>> 0;
}

const MAGIC = 'Lerc2 ';
const isLercAt = (bytes: Uint8Array, at: number): boolean => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString('latin1', at, at + MAGIC.length) === MAGIC;

/** What a part of a page holds. Whole numbers count as having no sign, as everywhere in a TIFF. */
export interface LercPart {
  readonly width: number;
  readonly height: number;
  readonly perPixel: number;
  readonly bits: number;
  readonly isFloat: boolean;
  readonly numbers: Uint8Array | Uint16Array | Uint32Array | Float32Array | Float64Array;
}

/**
 * Reads a part of a page, whose pixels have so many numbers. They come in one picture, or in one for each when not the same
 * pixels have all of them. How much is seen of a pixel is left out when it is all or nothing: then it is seen when its other
 * numbers are there. Everywhere else a number that isn't there is 0, or none when it has a point.
 */
export function lercPart(bytes: Uint8Array, perPixel: number): LercPart {
  const pictures = [readLerc(bytes, 0)];
  const first = pictures[0]!;
  let count = first.perPixel;
  for (let { end } = first; count < perPixel && isLercAt(bytes, end);) {
    const next = readLerc(bytes, end, pictures.at(-1));
    if (next.width !== first.width || next.height !== first.height || next.kind !== first.kind) throw damaged();
    pictures.push(next);
    count += next.perPixel;
    end = next.end;
  }
  const { width, height, kind, isThere } = first;
  const isFloat = kind >= FLOAT;
  const bits = KINDS[kind]!.size * 8;
  const isSeenLeftOut = count === perPixel - 1 && isThere !== undefined;
  const inPixel = isSeenLeftOut ? perPixel : count;
  const all = inPixel === first.perPixel ? first.numbers : KINDS[kind]!.make(width * height * inPixel);
  let place = 0;
  for (const { numbers, perPixel: own, isThere: areOwnThere } of pictures) {
    for (let nth = 0; nth < own; nth += 1, place += 1) {
      if (all !== numbers) for (let from = nth, to = place; from < numbers.length; from += own, to += inPixel) all[to] = numbers[from]!;
      if (isFloat && areOwnThere) for (let i = 0, to = place; i < areOwnThere.length; i += 1, to += inPixel) if (areOwnThere[i] === 0) all[to] = NaN;
    }
  }
  // All bits of a whole number make the most it can be.
  if (isSeenLeftOut) for (let i = 0, to = place; i < isThere.length; i += 1, to += inPixel) all[to] = isThere[i] === 0 ? 0 : isFloat ? 1 : -1;
  const { buffer } = all;
  return {
    width, height, bits, isFloat, perPixel: inPixel,
    numbers: all instanceof Float32Array || all instanceof Float64Array ? all : bits === 8 ? new Uint8Array(buffer) : bits === 16 ? new Uint16Array(buffer) : new Uint32Array(buffer),
  };
}

/** Reads the picture that begins at a place. `before` is the one before it, which has the same pixels when nothing else is said. */
function readLerc(bytes: Uint8Array, start: number, before?: LercSamples): LercSamples {
  if (!isLercAt(bytes, start)) throw damaged();
  const input = new Bytes(bytes, start + MAGIC.length);
  const version = input.number(INT);
  if (version > 5) throw ofUnknownKind('compressed with a newer kind of LERC');
  const sum = version >= 3 ? input.number(5) : 0;
  const summedFrom = input.at;
  const [height, width] = [input.number(INT), input.number(INT)];
  const perPixel = version >= 4 ? input.number(INT) : 1;
  const [thereCount, square, size, kind] = [input.number(INT), input.number(INT), input.number(INT), input.number(INT)];
  const [error, least, greatest] = [input.number(7), input.number(7), input.number(7)];
  const known = KINDS[kind];
  const count = width * height;
  if (!known || perPixel < 1 || thereCount < 0 || thereCount > count || square < 1 || square > 32 || size < input.at - start || start + size > bytes.length) throw damaged();
  if (version >= 3 && checksum(bytes.subarray(summedFrom, start + size)) !== sum) throw damaged();
  checkSize(width, height, count * perPixel * known.size);
  const maskSize = input.number(INT);
  const isThere = thereCount === count ? undefined : maskSize > 0 ? maskIn(input, maskSize, count) : thereCount === 0 ? new Uint8Array(count) : before?.isThere;
  if (thereCount !== count && isThere?.length !== count) throw damaged();
  const numbers = known.make(count * perPixel);
  const samples: LercSamples = { width, height, perPixel, numbers, kind, isThere, end: start + size };
  if (thereCount === 0) return samples;

  /** Gives each pixel with numbers its own, by its place and the number's among those of the pixel. */
  const fill = (numberOf: (pixel: number, nth: number) => number): LercSamples => {
    for (let pixel = 0, to = 0; pixel < count; pixel += 1) {
      for (let nth = 0; nth < perPixel; nth += 1, to += 1) if (!isThere || isThere[pixel] === 1) numbers[to] = numberOf(pixel, nth);
    }
    return samples;
  };
  if (least === greatest) return fill(() => least);
  const ends = version >= 4 ? [0, 1].map(() => Array.from({ length: perPixel }, () => input.number(kind))) : [[least], [greatest]];
  const [leastOnes = [], greatestOnes = []] = ends;
  if (version >= 4 && leastOnes.every((one, i) => one === greatestOnes[i])) return fill((_, nth) => leastOnes[nth]!);
  if (input.number(BYTE) !== 0) return fill(() => input.number(kind));
  if (version >= 2 && kind <= BYTE && error === 0.5) {
    const way = input.number(BYTE);
    if (way > 2 || (way === 2 && version < 4)) throw damaged();
    if (way !== 0) {
      const next = codeReader(input, version);
      const middle = kind === BYTE ? 0 : 128;
      if (way === 2) return fill(() => next() - middle);
      for (let nth = 0; nth < perPixel; nth += 1) {
        let last = 0;
        for (let pixel = 0; pixel < count; pixel += 1) {
          if (isThere && isThere[pixel] === 0) continue;
          const isBeside = pixel % width > 0 && (!isThere || isThere[pixel - 1] === 1);
          const goesByAbove = !isBeside && pixel >= width && (!isThere || isThere[pixel - width] === 1);
          numbers[pixel * perPixel + nth] = next() - middle + (goesByAbove ? numbers[(pixel - width) * perPixel + nth]! : last);
          last = numbers[pixel * perPixel + nth]!;
        }
      }
      return samples;
    }
  }

  for (let top = 0; top < height; top += square) {
    for (let left = 0; left < width; left += square) {
      const pixels: number[] = [];
      const [right, bottom] = [Math.min(width, left + square), Math.min(height, top + square)];
      for (let y = top; y < bottom; y += 1) for (let x = left; x < right; x += 1) if (!isThere || isThere[y * width + x] === 1) pixels.push(y * width + x);
      for (let nth = 0; nth < perPixel; nth += 1) {
        const head = input.number(BYTE);
        // From version 5 on it can be the difference to the number before it.
        const isDifference = version >= 5 && (head & 4) !== 0;
        const marks = version >= 5 ? 14 : 15;
        if (((head >> 2) & marks) !== ((left >> 3) & marks) || (isDifference && nth === 0)) throw damaged();
        const put = (numberOf: (i: number) => number): void => pixels.forEach((pixel, i) => {
          const to = pixel * perPixel + nth;
          numbers[to] = Math.min(numberOf(i) + (isDifference ? numbers[to - 1]! : 0), greatestOnes[nth] ?? greatest);
        });
        const way = head & 3;
        if (way === 2) put(() => 0);
        else if (way === 0) {
          if (isDifference) throw damaged();
          for (const pixel of pixels) numbers[pixel * perPixel + nth] = input.number(kind);
        } else {
          const offsetKind = SMALLER_KINDS[isDifference && kind < FLOAT ? INT : kind]?.[head >> 6];
          if (offsetKind === undefined) throw damaged();
          const offset = input.number(offsetKind);
          if (way === 3) put(() => offset);
          else {
            const above = input.packed(square * square, version);
            if (above.length < pixels.length) throw damaged();
            put((i) => offset + above[i]! * 2 * error);
          }
        }
      }
    }
  }
  return samples;
}
