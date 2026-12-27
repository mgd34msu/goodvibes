/** Reads JPEGs with rounded numbers of the kinds other programs leave out: with more than 8 bits, more than four colours, or in arithmetic coding. */
import { ArithmeticBits, EVEN_STATE } from './arithmetic-bits.ts';
import { JpegBits, nextRestart } from './jpeg-bits.ts';
import { mostOf, type FrameColour, type JpegFrame, type JpegPlane, type ScanTables } from './jpeg-planes.ts';
import { UnreadablePicture } from './pixels.ts';

/** A colour with the numbers of its blocks, 64 each. */
interface Plane extends FrameColour {
  readonly blocks: Int16Array | Int32Array;
  readonly blocksInLine: number;
  /** How many of its numbers are in the picture. In a scan of its own only the blocks of these are there. */
  readonly columns: number;
  readonly lines: number;
  quantization: Uint16Array | undefined;
}

interface Scan {
  /** Which numbers of a block it has. */
  readonly from: number;
  readonly to: number;
  /** How many of the lowest bits come later. */
  readonly shift: number;
}

interface Read {
  readonly plane: Plane;
  /** The numbers of its tables. */
  readonly dc: number;
  readonly ac: number;
  /** The first number of the block before. */
  previous: number;
  /** What the change to it was like. */
  change: number;
}

/** Reads what a scan has of a block. */
interface Reader {
  /** All numbers, or some of them. */
  read(one: Read, at: number): void;
  /** One more bit of those that are there. */
  refine(one: Read, at: number): void;
  /** Goes on after a marker. */
  restart(): void;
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

/** Reads blocks whose numbers stand as codes. */
function codedReader(bytes: Uint8Array, start: number, { codes }: ScanTables, { from, to, shift }: Scan): Reader {
  const input = new JpegBits(bytes, start);
  /** How many blocks have nothing more in this scan. */
  let empty = 0;
  const tableOf = (id: number): Uint16Array => {
    const table = codes.get(id);
    if (!table) throw damaged();
    return table;
  };

  const readRest = (table: Uint16Array, blocks: Plane['blocks'], at: number, first: number): void => {
    if (empty > 0) {
      empty -= 1;
      return;
    }
    for (let i = first; i <= to; i += 1) {
      const code = input.decode(table);
      const size = code & 15;
      const zeros = code >> 4;
      if (size === 0 && zeros < 15) {
        empty = (1 << zeros) - 1 + input.take(zeros);
        return;
      }
      i += zeros;
      if (size === 0) continue;
      if (i > to) throw damaged();
      blocks[at + ORDER[i]!] = input.signed(size) << shift;
    }
  };

  const refineRest = (table: Uint16Array, blocks: Plane['blocks'], at: number, first: number): void => {
    const one = 1 << shift;
    const addBit = (place: number): void => {
      const known = blocks[place]!;
      if (input.take(1) === 1 && (Math.abs(known) & one) === 0) blocks[place] = known + (known > 0 ? one : -one);
    };
    let i = first;
    if (empty === 0) {
      while (i <= to) {
        const code = input.decode(table);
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

  return {
    read(one, at) {
      const { blocks } = one.plane;
      if (from === 0) {
        one.previous += input.signed(input.decode(tableOf(one.dc)));
        blocks[at] = one.previous << shift;
      }
      if (to > 0) readRest(tableOf(one.ac), blocks, at, Math.max(1, from));
    },
    refine(one, at) {
      const { blocks } = one.plane;
      if (from === 0) blocks[at] = blocks[at]! | input.take(1) << shift;
      if (to > 0) refineRest(tableOf(one.ac), blocks, at, Math.max(1, from));
    },
    restart() {
      input.restart();
      empty = 0;
    },
  };
}

/** How many contexts a table has for the first number of a block, and for the others. */
const FIRST_CONTEXTS = 64;
const OTHER_CONTEXTS = 256;

/** The same for arithmetic coding. */
function arithmeticReader(bytes: Uint8Array, start: number, { bounds }: ScanTables, { from, to, shift }: Scan): Reader {
  const input = new ArithmeticBits(bytes, start);
  const even = Uint8Array.of(EVEN_STATE);
  const firsts = Array.from({ length: 16 }, () => new Uint8Array(FIRST_CONTEXTS));
  const others = Array.from({ length: 16 }, () => new Uint8Array(OTHER_CONTEXTS));

  /** How large a number is, once its highest bit is known. */
  const sizeOf = (contexts: Uint8Array, highest: number, at: number): number => {
    let size = highest;
    for (let bit = highest >> 1; bit > 0; bit >>= 1) if (input.bit(contexts, at + 14) === 1) size |= bit;
    return size + 1;
  };

  const readFirst = (one: Read): void => {
    const contexts = firsts[one.dc]!;
    const at = one.change;
    if (input.bit(contexts, at) === 0) {
      one.change = 0;
      return;
    }
    const sign = input.bit(contexts, at + 1);
    let place = at + 2 + sign;
    let highest = input.bit(contexts, place);
    if (highest !== 0) {
      for (place = 20; input.bit(contexts, place) === 1; place += 1) {
        highest <<= 1;
        if (highest === 0x8000) throw damaged();
      }
    }
    const said = bounds.get(one.dc) ?? 0x10;
    // What is small and what is large was agreed on; everything between them is a kind of its own.
    if (highest < (1 << (said & 15)) >> 1) one.change = 0;
    else one.change = (highest > (1 << (said >> 4)) >> 1 ? 12 : 4) + sign * 4;
    const size = sizeOf(contexts, highest, place);
    one.previous = (one.previous + (sign === 1 ? -size : size)) << 16 >> 16;
  };

  const readRest = (one: Read, at: number, first: number): void => {
    const contexts = others[one.ac & 15]!;
    const { blocks } = one.plane;
    const bound = bounds.get(one.ac) ?? 5;
    for (let i = first; i <= to; i += 1) {
      let place = 3 * (i - 1);
      if (input.bit(contexts, place) === 1) return;
      while (input.bit(contexts, place + 1) === 0) {
        place += 3;
        i += 1;
        if (i > to) throw damaged();
      }
      const sign = input.bit(even, 0);
      place += 2;
      let highest = input.bit(contexts, place);
      if (highest !== 0 && input.bit(contexts, place) === 1) {
        highest = 2;
        for (place = i <= bound ? 189 : 217; input.bit(contexts, place) === 1; place += 1) {
          highest <<= 1;
          if (highest === 0x8000) throw damaged();
        }
      }
      const size = sizeOf(contexts, highest, place);
      blocks[at + ORDER[i]!] = (sign === 1 ? -size : size) << shift;
    }
  };

  const refineRest = (one: Read, at: number, first: number): void => {
    const contexts = others[one.ac & 15]!;
    const { blocks } = one.plane;
    const bit = 1 << shift;
    // Up to the last one that is there already, the end of the block isn't asked for.
    let known = to;
    while (known > 0 && blocks[at + ORDER[known]!] === 0) known -= 1;
    for (let i = first; i <= to; i += 1) {
      let place = 3 * (i - 1);
      if (i > known && input.bit(contexts, place) === 1) return;
      for (; ; i += 1, place += 3) {
        if (i > to) throw damaged();
        const into = at + ORDER[i]!;
        const number = blocks[into]!;
        if (number !== 0) {
          if (input.bit(contexts, place + 2) === 1) blocks[into] = number + (number < 0 ? -bit : bit);
          break;
        }
        if (input.bit(contexts, place + 1) === 1) {
          blocks[into] = input.bit(even, 0) === 1 ? -bit : bit;
          break;
        }
      }
    }
  };

  return {
    read(one, at) {
      if (from === 0) {
        readFirst(one);
        one.plane.blocks[at] = one.previous << shift;
      }
      if (to > 0) readRest(one, at, Math.max(1, from));
    },
    refine(one, at) {
      const { blocks } = one.plane;
      if (from === 0) blocks[at] = blocks[at]! | input.bit(even, 0) << shift;
      if (to > 0) refineRest(one, at, Math.max(1, from));
    },
    restart() {
      input.restart(nextRestart(bytes, input.at));
      for (const contexts of [...firsts, ...others]) contexts.fill(0);
    },
  };
}

export class WaveJpeg {
  private readonly colours: readonly Plane[];
  private readonly unitsInLine: number;
  private readonly unitLines: number;

  constructor(private readonly frame: JpegFrame) {
    const { width, height, bits, colours, isDifference } = frame;
    const most = mostOf(colours);
    this.unitsInLine = Math.ceil(width / (most.across * 8));
    this.unitLines = Math.ceil(height / (most.down * 8));
    this.colours = colours.map((colour) => {
      const blocksInLine = this.unitsInLine * colour.across;
      const size = blocksInLine * this.unitLines * colour.down * 64;
      return {
        ...colour,
        blocksInLine,
        blocks: isDifference || bits > 12 ? new Int32Array(size) : new Int16Array(size),
        columns: Math.ceil((width * colour.across) / most.across),
        lines: Math.ceil((height * colour.down) / most.down),
        quantization: undefined,
      };
    });
  }

  /** Takes in what one scan has: all numbers of the blocks, or some, or a further bit of some. */
  addScan(head: Uint8Array, bytes: Uint8Array, start: number, tables: ScanTables): void {
    const count = head[4] ?? 0;
    const [from = 0, to = 0, bits = 0] = head.subarray(5 + count * 2);
    const read = Array.from({ length: count }, (_, i): Read => {
      const plane = this.colours.find(({ id }) => id === head[5 + i * 2]);
      if (!plane) throw damaged();
      plane.quantization ??= tables.quantization.get(plane.table);
      const said = head[6 + i * 2] ?? 0;
      return { plane, dc: said >> 4, ac: 0x10 | (said & 15), previous: 0, change: 0 };
    });
    const [only] = read;
    if (to > 63 || from > to || !only || (from > 0 && count > 1)) throw damaged();
    const { frame: { isArithmetic, isDifference } } = this;
    const reader = (isArithmetic ? arithmeticReader : codedReader)(bytes, start, tables, { from, to, shift: bits & 15 });
    const isFurther = bits >> 4 > 0;
    const readBlock = (one: Read, block: number): void => {
      if (isFurther) reader.refine(one, block * 64);
      else reader.read(one, block * 64);
      // In a difference each block stands for itself.
      if (isDifference) one.previous = 0;
    };

    const isAlone = count === 1;
    const inLine = isAlone ? Math.ceil(only.plane.columns / 8) : this.unitsInLine;
    const units = inLine * (isAlone ? Math.ceil(only.plane.lines / 8) : this.unitLines);
    for (let unit = 0; unit < units; unit += 1) {
      if (tables.restartInterval > 0 && unit > 0 && unit % tables.restartInterval === 0) {
        reader.restart();
        for (const one of read) {
          one.previous = 0;
          one.change = 0;
        }
      }
      const x = unit % inLine;
      const y = Math.floor(unit / inLine);
      if (isAlone) {
        readBlock(only, y * only.plane.blocksInLine + x);
        continue;
      }
      for (const one of read) {
        const { across, down, blocksInLine } = one.plane;
        for (let line = 0; line < down; line += 1) {
          for (let column = 0; column < across; column += 1) readBlock(one, (y * down + line) * blocksInLine + x * across + column);
        }
      }
    }
  }

  /** One is made after the other: each takes as much room as the picture. */
  *planes(): Generator<JpegPlane> {
    const { bits, isDifference } = this.frame;
    for (const plane of this.colours) {
      const { id, blocksInLine, columns, lines } = plane;
      yield { id, columns, lines, inLine: blocksInLine * 8, numbers: pixelsOf(plane, bits, isDifference) };
    }
  }
}

/** Turns the waves of each block into pixels. */
function pixelsOf({ blocks, blocksInLine, quantization }: Plane, bits: number, isDifference: boolean): Uint16Array | Int32Array {
  if (!quantization) throw damaged();
  const pixels = isDifference ? new Int32Array(blocks.length) : new Uint16Array(blocks.length);
  // What is behind the point is dropped when it is stored.
  const middle = isDifference ? 0 : 2 ** (bits - 1) + 0.5;
  const [least, most] = isDifference ? [-Infinity, Infinity] : [0, 2 ** bits - 1];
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
        let sum = middle;
        for (let v = 0; v < 8; v += 1) sum += half[v * 8 + x]! * WAVES[y * 8 + v]!;
        pixels[to + y * lineSize + x] = isDifference ? Math.round(sum) : Math.min(most, Math.max(least, sum));
      }
    }
  }
  return pixels;
}
