/** Makes numbers of the bytes of a TIFF: of any size, with and without a point, and when each is the difference to one before it. */
import { UnreadablePicture } from './pixels.ts';

export type Numbers = Uint8Array | Uint8ClampedArray | Uint16Array | Uint32Array | Float32Array | Float64Array;

/** What a page says its numbers are. Everything else is whole, and counts as having no sign. */
export const FLOAT = 3;
/** Numbers of two parts, as radar pictures have them. What is shown is their size. */
const COMPLEX = 5;
const COMPLEX_FLOAT = 6;

export interface NumberKind {
  readonly bits: number;
  readonly format: number;
}

/** What a part of a page holds that is a picture of its own. The numbers of a pixel follow one another. */
export interface PictureSamples {
  readonly width: number;
  readonly height: number;
  readonly perPixel: number;
  readonly bits: number;
  /** Whole numbers, when it isn't there. */
  readonly format?: number;
  readonly numbers: Numbers;
  /** Whatever the file says, the numbers are red, green and blue. */
  readonly isRgb: boolean;
}

/** How a number was made smaller: as the difference to the one so many pixels before it, of the numbers or of their bytes. */
export interface Differences {
  readonly isOfBytes: boolean;
  readonly distance: number;
}

const SIZES: Readonly<Record<number, readonly number[]>> = { [FLOAT]: [16, 24, 32, 64], [COMPLEX]: [16, 32, 64], [COMPLEX_FLOAT]: [32, 64, 128] };

export const isNumberKnown = ({ bits, format }: NumberKind): boolean => SIZES[format]?.includes(bits) ?? (format <= 4 && bits >= 1 && bits <= 64);

/** What the numbers are once they are read: those of more than 32 bits lose what no picture shows, and the size of two parts is a number with a point. */
export function kindRead({ bits, format }: NumberKind): NumberKind {
  if (format === COMPLEX || format === COMPLEX_FLOAT) return { bits: 32, format: FLOAT };
  return format === FLOAT ? { bits, format } : { bits: Math.min(bits, 32), format };
}

/** How many bits of the short ones with a point come after it, and what is taken off the power of two. */
const SHORT_FLOATS: Readonly<Record<number, readonly [number, number]>> = { 16: [10, 15], 24: [16, 63] };

/** Makes a short number with a point of the bits it is made of. */
function shortFloat(number: number, bits: number, after: number, off: number): number {
  const one = 1 << after;
  const power = (number >> after) & (2 * off + 1);
  const part = number & (one - 1);
  const size = power === 0 ? part * 2 ** (1 - off - after)
    : power === 2 * off + 1 ? (part === 0 ? Infinity : 0) : (one + part) * 2 ** (power - off - after);
  return number >> (bits - 1) === 0 ? size : -size;
}

/** Turns the differences between neighbours into the numbers. Every line begins with whole ones. */
function undoDifferences(numbers: Numbers, perLine: number, distance: number, bits: number): void {
  if (bits === 64) {
    const whole = new BigUint64Array(numbers.buffer, numbers.byteOffset, numbers.length);
    for (let line = 0; line < whole.length; line += perLine) {
      for (let i = line + distance; i < line + perLine; i += 1) whole[i] = whole[i]! + whole[i - distance]!;
    }
    return;
  }
  const mask = bits === 32 ? -1 : (1 << bits) - 1;
  for (let line = 0; line < numbers.length; line += perLine) {
    for (let i = line + distance; i < line + perLine; i += 1) numbers[i] = (numbers[i]! + numbers[i - distance]!) & mask;
  }
}

/** The same for their bytes: in a line stand the highest bytes of all of them, then the next ones. Leaves the lowest byte first. */
function undoDifferencesOfBytes(data: Uint8Array, lineSize: number, distance: number, size: number): void {
  const count = lineSize / size;
  for (let line = 0; line + lineSize <= data.length; line += lineSize) {
    for (let i = line + distance; i < line + lineSize; i += 1) data[i] = data[i]! + data[i - distance]!;
    const sorted = data.slice(line, line + lineSize);
    for (let i = 0; i < count; i += 1) {
      for (let byte = 0; byte < size; byte += 1) data[line + i * size + byte] = sorted[(size - 1 - byte) * count + i]!;
    }
  }
}

/** The numbers in some lines. A line begins with a new byte. `perLine` counts all of them, and those of a pixel follow one another. */
export interface NumbersAsked {
  readonly data: Uint8Array;
  readonly perLine: number;
  readonly lines: number;
  /** What each number of a pixel is; one is enough when all are the same. */
  readonly kinds: readonly NumberKind[];
  readonly perPixel: number;
  readonly isLittleEndian: boolean;
  readonly differences?: Differences | undefined;
}

/** Whole numbers of 8, 16, 24, 32 or 64 bits, all of the same size, with the bytes as this computer has them. */
function sameWhole(data: Uint8Array, bits: number, isLittleEndian: boolean): Numbers {
  if (bits === 8) return data;
  if (bits === 24) {
    const numbers = new Uint32Array(Math.floor(data.length / 3));
    const [low, high] = isLittleEndian ? [0, 2] : [2, 0];
    for (let i = 0, at = 0; i < numbers.length; i += 1, at += 3) numbers[i] = data[at + low]! | data[at + 1]! << 8 | data[at + high]! << 16;
    return numbers;
  }
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.length - (data.length % (bits / 8)));
  if (bits === 16) {
    if (!isLittleEndian) bytes.swap16();
    return new Uint16Array(data.buffer, data.byteOffset, bytes.length / 2);
  }
  if (bits === 32) {
    if (!isLittleEndian) bytes.swap32();
    return new Uint32Array(data.buffer, data.byteOffset, bytes.length / 4);
  }
  if (!isLittleEndian) bytes.swap64();
  return new Float64Array(data.buffer, data.byteOffset, bytes.length / 8);
}

/** Whole numbers of up to 16 bits, beside one another without regard to where a byte ends. */
function smallWhole({ data, perLine, lines, kinds }: NumbersAsked): Numbers {
  const numbers = kinds.every(({ bits }) => bits < 8) ? new Uint8Array(perLine * lines) : new Uint16Array(perLine * lines);
  const lineSize = data.length / lines;
  for (let y = 0; y < lines; y += 1) {
    let at = y * lineSize;
    let held = 0;
    let heldBits = 0;
    for (let i = 0; i < perLine; i += 1) {
      const depth = kinds[i % kinds.length]!.bits;
      while (heldBits < depth) {
        held = (held << 8) | (data[at] ?? 0);
        heldBits += 8;
        at += 1;
      }
      heldBits -= depth;
      numbers[y * perLine + i] = held >>> heldBits;
      held &= (1 << heldBits) - 1;
    }
  }
  return numbers;
}

/** Reads the bits of one number after the other. */
class Bits {
  /** Counted in bits. */
  at = 0;

  constructor(private readonly data: Uint8Array, private readonly isTurned: boolean) {}

  /** The next number of up to 32 bits. When it is turned, it has whole bytes, the lowest one first. */
  small(count: number): number {
    let number = 0;
    if (this.isTurned) {
      for (let i = count - 8; i >= 0; i -= 8) number = number * 256 + (this.data[(this.at + i) >> 3] ?? 0);
      this.at += count;
      return number;
    }
    for (let left = count; left > 0;) {
      const free = 8 - (this.at & 7);
      const taken = Math.min(free, left);
      number = number * 2 ** taken + (((this.data[this.at >> 3] ?? 0) >> (free - taken)) & ((1 << taken) - 1));
      this.at += taken;
      left -= taken;
    }
    return number;
  }

  any(count: number): bigint {
    let number = 0n;
    for (let done = 0; done < count;) {
      const taken = Math.min(32, count - done);
      const part = BigInt(this.small(taken));
      number = this.isTurned ? number | part << BigInt(done) : number << BigInt(taken) | part;
      done += taken;
    }
    return number;
  }
}

const words = new DataView(new ArrayBuffer(8));

/** What a number is that is made of these bits, of which it has up to 32. */
function smallValueOf(raw: number, kind: NumberKind): number {
  const { bits, format } = kind;
  if (format === COMPLEX || format === COMPLEX_FLOAT) return valueOf(BigInt(raw), kind);
  if (format !== FLOAT) return raw;
  const [after, off] = SHORT_FLOATS[bits] ?? [];
  if (after !== undefined && off !== undefined) return shortFloat(raw, bits, after, off);
  words.setUint32(0, raw);
  return words.getFloat32(0);
}

function valueOf(raw: bigint, { bits, format }: NumberKind): number {
  if (format === COMPLEX || format === COMPLEX_FLOAT) {
    const half = bits / 2;
    const [real, other] = [raw >> BigInt(half), BigInt.asUintN(half, raw)].map((part) =>
      (format === COMPLEX ? Number(BigInt.asIntN(half, part)) / (2 ** (half - 1) - 1) : valueOf(part, { bits: half, format: FLOAT })));
    return Math.hypot(real!, other!);
  }
  if (format !== FLOAT) return Number(raw >> BigInt(Math.max(0, bits - 32)));
  if (bits <= 32) return smallValueOf(Number(raw), { bits, format });
  words.setBigUint64(0, raw);
  return words.getFloat64(0);
}

/** Numbers of any kind, also of different ones in a pixel. Slower than what is done for the usual ones. */
function anyNumbers({ data, perLine, lines, kinds, perPixel, isLittleEndian, differences }: NumbersAsked): Numbers {
  const lineSize = data.length / lines;
  const numbers = new Float64Array(perLine * lines);
  const distance = (differences?.distance ?? Infinity) * perPixel;
  const input = new Bits(data, isLittleEndian && kinds.every(({ bits }) => bits % 8 === 0));
  if (kinds.every(({ bits }) => bits <= 32)) {
    const line = new Float64Array(perLine);
    for (let y = 0; y < lines; y += 1) {
      input.at = y * lineSize * 8;
      for (let i = 0; i < perLine; i += 1) {
        const kind = kinds[i % kinds.length]!;
        const raw = input.small(kind.bits);
        line[i] = i < distance ? raw : (raw + line[i - distance]!) % 2 ** kind.bits;
        numbers[y * perLine + i] = smallValueOf(line[i]!, kind);
      }
    }
    return numbers;
  }
  const line = new Array<bigint>(perLine).fill(0n);
  for (let y = 0; y < lines; y += 1) {
    input.at = y * lineSize * 8;
    for (let i = 0; i < perLine; i += 1) {
      const kind = kinds[i % kinds.length]!;
      const raw = input.any(kind.bits);
      line[i] = i < distance ? raw : BigInt.asUintN(kind.bits, raw + line[i - distance]!);
      numbers[y * perLine + i] = valueOf(line[i]!, kind);
    }
  }
  return numbers;
}

/** The numbers, of the kind that `kindRead` says. Works in the bytes it is given. */
export function numbersOf(asked: NumbersAsked): Numbers {
  const { data, perLine, lines, kinds, perPixel, isLittleEndian, differences } = asked;
  const { bits, format } = kinds[0]!;
  const isSame = kinds.every((kind) => kind.bits === bits && kind.format === format);
  if (differences?.isOfBytes) {
    if (!isSame || bits % 8 !== 0) throw new UnreadablePicture('It is damaged.');
    undoDifferencesOfBytes(data, data.length / lines, differences.distance * perPixel, bits / 8);
    return numbersOf({ ...asked, isLittleEndian: true, differences: undefined });
  }
  const isCommon = isSame && [8, 16, 24, 32, 64].includes(bits);
  if (!isCommon) {
    // A pixel of 5, 6 and 5 bits is one number of 16, with the bytes in the order of the file.
    const isOfWholeBytes = kinds.every((kind) => kind.bits % 8 === 0);
    const inPixel = isSame || isOfWholeBytes ? 0 : kinds.reduce((sum, kind) => sum + kind.bits, 0);
    if (isLittleEndian && inPixel === 16) Buffer.from(data.buffer, data.byteOffset, data.length).swap16();
    if (isLittleEndian && inPixel === 32) Buffer.from(data.buffer, data.byteOffset, data.length).swap32();
    const isSmall = kinds.every((kind) => kind.format <= 4 && kind.format !== FLOAT && kind.bits <= 16);
    if (!isSmall || (!isSame && (differences || (isLittleEndian && isOfWholeBytes)))) return anyNumbers(asked);
    const numbers = smallWhole(asked);
    if (differences) undoDifferences(numbers, perLine, differences.distance * perPixel, bits);
    return numbers;
  }
  const numbers = sameWhole(data, bits, isLittleEndian);
  if (differences) undoDifferences(numbers, perLine, differences.distance * perPixel, bits);
  if (format === COMPLEX || format === COMPLEX_FLOAT) return sizesOf(numbers, bits / 2, format);
  if (format !== FLOAT) {
    if (bits !== 64) return numbers;
    const parts = new Uint32Array(numbers.buffer, numbers.byteOffset, numbers.length * 2);
    return Uint32Array.from({ length: numbers.length }, (_, i) => parts[i * 2 + 1]!);
  }
  const [after, off] = SHORT_FLOATS[bits] ?? [];
  if (after !== undefined && off !== undefined) return Float32Array.from(numbers, (number) => shortFloat(number, bits, after, off));
  return bits === 32 ? new Float32Array(numbers.buffer, numbers.byteOffset, numbers.length) : numbers;
}

/** The size of each number of two parts, which have so many bits. */
function sizesOf({ buffer, byteOffset, byteLength }: Numbers, half: number, format: number): Numbers {
  const count = byteLength / (half / 8);
  const parts = format === COMPLEX_FLOAT
    ? half === 16 ? Float32Array.from(new Uint16Array(buffer, byteOffset, count), (number) => shortFloat(number, 16, 10, 15)) : new Float32Array(buffer, byteOffset, count)
    : half === 8 ? new Int8Array(buffer, byteOffset, count) : half === 16 ? new Int16Array(buffer, byteOffset, count) : new Int32Array(buffer, byteOffset, count);
  const most = format === COMPLEX_FLOAT ? 1 : 2 ** (half - 1) - 1;
  return Float32Array.from({ length: count / 2 }, (_, i) => Math.hypot(parts[i * 2]!, parts[i * 2 + 1]!) / most);
}
