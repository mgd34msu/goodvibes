/** Reads JPEGs with 12 bits for each number, as medical and scientific pictures have them. */
import { JpegBits } from './jpeg-bits.ts';
import { UnreadablePicture } from './pixels.ts';

/** What stands before a scan. */
export interface ScanTables {
  readonly quantization: ReadonlyMap<number, Uint16Array>;
  /** By the number of the table; those for all but the first number of a block have 16 more. */
  readonly codes: ReadonlyMap<number, Uint16Array>;
  readonly restartInterval: number;
}

/** The colours of a picture as they stand in its frame. */
export interface FrameColour {
  readonly id: number;
  readonly across: number;
  readonly down: number;
  readonly table: number;
}

/** A colour with the numbers of its blocks, 64 each. */
interface Plane extends FrameColour {
  readonly blocks: Int16Array;
  readonly blocksInLine: number;
  /** How many blocks have a part of the picture in them: in a scan of its own only these are there. */
  readonly columns: number;
  readonly lines: number;
  quantization: Uint16Array | undefined;
}

interface Read {
  readonly plane: Plane;
  readonly dc: Uint16Array | undefined;
  readonly ac: Uint16Array | undefined;
  previous: number;
}

const damaged = (): UnreadablePicture => new UnreadablePicture('It is damaged.');

/** Where each number of a block goes, in the order they are stored. */
const ORDER = Uint8Array.of(
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
);

/** How much each of eight waves is in each of eight pixels. */
const WAVES = Float64Array.from({ length: 64 }, (_, i) =>
  (i % 8 === 0 ? Math.SQRT1_2 : 1) / 2 * Math.cos(((2 * (i >> 3) + 1) * (i % 8) * Math.PI) / 16));

export class TwelveBitJpeg {
  private readonly planes: readonly Plane[];
  private readonly across: number;
  private readonly down: number;

  constructor(private readonly width: number, private readonly height: number, colours: readonly FrameColour[]) {
    if (colours.some(({ across, down }) => !(across >= 1 && across <= 4 && down >= 1 && down <= 4))) throw damaged();
    this.across = Math.max(...colours.map(({ across }) => across));
    this.down = Math.max(...colours.map(({ down }) => down));
    this.planes = colours.map((colour) => {
      const blocksInLine = this.unitsInLine * colour.across;
      return {
        ...colour,
        blocksInLine,
        blocks: new Int16Array(blocksInLine * this.unitLines * colour.down * 64),
        columns: Math.ceil(Math.ceil((width * colour.across) / this.across) / 8),
        lines: Math.ceil(Math.ceil((height * colour.down) / this.down) / 8),
        quantization: undefined,
      };
    });
  }

  private get unitsInLine(): number {
    return Math.ceil(this.width / (this.across * 8));
  }

  private get unitLines(): number {
    return Math.ceil(this.height / (this.down * 8));
  }

  /** Takes in what one scan has: all numbers of the blocks, or some, or a further bit of some. */
  addScan(head: Uint8Array, bytes: Uint8Array, start: number, { quantization, codes, restartInterval }: ScanTables): void {
    const count = head[4] ?? 0;
    const [from = 0, to = 0, bits = 0] = head.subarray(5 + count * 2);
    const read = Array.from({ length: count }, (_, i): Read => {
      const plane = this.planes.find(({ id }) => id === head[5 + i * 2]);
      if (!plane) throw damaged();
      plane.quantization ??= quantization.get(plane.table);
      const tables = head[6 + i * 2] ?? 0;
      return { plane, dc: codes.get(tables >> 4), ac: codes.get(0x10 | (tables & 15)), previous: 0 };
    });
    if (to > 63 || from > to) throw damaged();
    const [only] = read;
    if (!only || (from > 0 && count > 1)) throw damaged();
    const shift = bits & 15;
    const isFurther = bits >> 4 > 0;
    const input = new JpegBits(bytes, start);
    /** How many blocks have nothing more in this scan. */
    let empty = 0;

    const readBlock = (one: Read, at: number): void => {
      const { blocks } = one.plane;
      let i = from;
      if (i === 0) {
        if (isFurther) {
          blocks[at] = blocks[at]! | input.take(1) << shift;
        } else {
          if (!one.dc) throw damaged();
          one.previous += input.signed(input.decode(one.dc));
          blocks[at] = one.previous << shift;
        }
        i = 1;
      }
      if (i > to) return;
      if (!one.ac) throw damaged();
      if (isFurther) {
        refine(one.ac, blocks, at, i);
        return;
      }
      if (empty > 0) {
        empty -= 1;
        return;
      }
      while (i <= to) {
        const code = input.decode(one.ac);
        const size = code & 15;
        const zeros = code >> 4;
        if (size === 0 && zeros < 15) {
          empty = (1 << zeros) - 1 + input.take(zeros);
          return;
        }
        i += zeros;
        if (size > 0) {
          if (i > to) throw damaged();
          blocks[at + ORDER[i]!] = input.signed(size) << shift;
        }
        i += 1;
      }
    };

    /** Adds a bit to the numbers there are, and brings in those that begin with it. */
    const refine = (ac: Uint16Array, blocks: Int16Array, at: number, first: number): void => {
      const one = 1 << shift;
      const addBit = (place: number): void => {
        const known = blocks[place]!;
        if (input.take(1) === 1 && (Math.abs(known) & one) === 0) blocks[place] = known + (known > 0 ? one : -one);
      };
      let i = first;
      if (empty === 0) {
        while (i <= to) {
          const code = input.decode(ac);
          let zeros = code >> 4;
          let begins = 0;
          if ((code & 15) !== 0) {
            begins = input.take(1) === 1 ? one : -one;
          } else if (zeros < 15) {
            empty = (1 << zeros) + input.take(zeros);
            break;
          }
          for (; i <= to; i += 1) {
            const place = at + ORDER[i]!;
            if (blocks[place] !== 0) {
              addBit(place);
            } else if (zeros === 0) {
              blocks[place] = begins;
              i += 1;
              break;
            } else {
              zeros -= 1;
            }
          }
        }
      }
      if (empty === 0) return;
      for (; i <= to; i += 1) {
        const place = at + ORDER[i]!;
        if (blocks[place] !== 0) addBit(place);
      }
      empty -= 1;
    };

    const isAlone = count === 1;
    const inLine = isAlone ? only.plane.columns : this.unitsInLine;
    const units = inLine * (isAlone ? only.plane.lines : this.unitLines);
    for (let unit = 0; unit < units; unit += 1) {
      if (restartInterval > 0 && unit > 0 && unit % restartInterval === 0) {
        input.restart();
        empty = 0;
        for (const one of read) one.previous = 0;
      }
      const x = unit % inLine;
      const y = Math.floor(unit / inLine);
      if (isAlone) {
        readBlock(only, (y * only.plane.blocksInLine + x) * 64);
        continue;
      }
      for (const one of read) {
        const { across, down, blocksInLine } = one.plane;
        for (let line = 0; line < down; line += 1) {
          for (let column = 0; column < across; column += 1) readBlock(one, ((y * down + line) * blocksInLine + x * across + column) * 64);
        }
      }
    }
  }

  /** The numbers of all pixels, those of one pixel beside one another. */
  numbers(): Uint16Array {
    const { width, height, planes } = this;
    const numbers = new Uint16Array(width * height * planes.length);
    planes.forEach((plane, place) => {
      const lineSize = plane.blocksInLine * 8;
      const pixels = pixelsOf(plane);
      const columns = Uint32Array.from({ length: width }, (_, x) => Math.floor((x * plane.across) / this.across));
      for (let y = 0; y < height; y += 1) {
        const line = Math.floor((y * plane.down) / this.down) * lineSize;
        for (let x = 0, to = y * width * planes.length + place; x < width; x += 1, to += planes.length) numbers[to] = pixels[line + columns[x]!]!;
      }
    });
    return numbers;
  }
}

/** Turns the waves of each block into pixels. */
function pixelsOf({ blocks, blocksInLine, quantization }: Plane): Uint16Array {
  if (!quantization) throw damaged();
  const pixels = new Uint16Array(blocks.length);
  const lineSize = blocksInLine * 8;
  const table = new Float64Array(64);
  ORDER.forEach((place, i) => { table[place] = quantization[i]!; });
  const half = new Float64Array(64);
  for (let block = 0; block < blocks.length / 64; block += 1) {
    const at = block * 64;
    half.fill(0);
    for (let v = 0; v < 8; v += 1) {
      for (let u = 0; u < 8; u += 1) {
        const number = blocks[at + v * 8 + u]!;
        if (number === 0) continue;
        const wave = number * table[v * 8 + u]!;
        for (let x = 0; x < 8; x += 1) half[v * 8 + x] = half[v * 8 + x]! + wave * WAVES[x * 8 + u]!;
      }
    }
    const to = Math.floor(block / blocksInLine) * 8 * lineSize + (block % blocksInLine) * 8;
    for (let y = 0; y < 8; y += 1) {
      for (let x = 0; x < 8; x += 1) {
        let sum = 2048.5;
        for (let v = 0; v < 8; v += 1) sum += half[v * 8 + x]! * WAVES[y * 8 + v]!;
        pixels[to + y * lineSize + x] = Math.min(4095, Math.max(0, sum));
      }
    }
  }
  return pixels;
}
