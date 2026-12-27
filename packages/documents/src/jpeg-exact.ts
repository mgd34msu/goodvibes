/** Reads the JPEGs that lose nothing: each number is the difference to what its neighbours let expect. */
import { ArithmeticBits } from './arithmetic-bits.ts';
import { JpegBits, nextRestart } from './jpeg-bits.ts';
import { mostOf, type JpegFrame, type JpegPlane, type ScanTables } from './jpeg-planes.ts';
import { UnreadablePicture } from './pixels.ts';

const damaged = (): UnreadablePicture => new UnreadablePicture('It is damaged.');

/** A colour in the numbers of all pixels, or with numbers of its own when it has fewer. */
interface Plane {
  readonly id: number;
  readonly across: number;
  readonly down: number;
  readonly numbers: Uint8Array | Uint16Array | Int32Array;
  /** Where its first number stands, how far it is to the next, and to that of the next line. */
  readonly start: number;
  readonly step: number;
  readonly inLine: number;
  /** How many of its numbers are in the picture: in a scan of its own only these are there. */
  readonly columns: number;
  readonly lines: number;
}

/** One of the numbers that are stored together: one of each colour, or more. */
interface Read {
  readonly plane: Plane;
  readonly table: number;
  /** How many of its colour are stored together, and which of them it is. */
  readonly across: number;
  readonly down: number;
  readonly x: number;
  readonly y: number;
  /** Which one stands before it in its line: there, or at the end of those before. */
  readonly before: number;
  /** The differences in the line above. */
  readonly above: Int32Array;
}

/** The next difference, by what those beside and above it are. */
interface Reader {
  next(table: number, left: number, above: number): number;
  restart(): void;
}

function codedReader(bytes: Uint8Array, start: number, { codes }: ScanTables): Reader {
  const input = new JpegBits(bytes, start);
  const tables = Array.from({ length: 16 }, (_, table) => codes.get(table));
  return {
    next(table) {
      const known = tables[table];
      if (!known) throw damaged();
      const size = input.decode(known);
      if (size > 16) throw damaged();
      return size === 16 ? 0x8000 : input.signed(size);
    },
    restart() {
      input.restart();
    },
  };
}

/** Contexts for each pair of what the differences beside and above are like, and for the size of those below small and large ones. */
const CONTEXTS = 158;

function arithmeticReader(bytes: Uint8Array, start: number, { bounds }: ScanTables): Reader {
  const input = new ArithmeticBits(bytes, start);
  const all = Array.from({ length: 16 }, () => new Uint8Array(CONTEXTS));
  /** Which of five kinds a difference is of: none, small or large, each with a sign. */
  const kindOf = (difference: number, bound: number): number => {
    const size = Math.abs(difference);
    if (size <= (1 << (bound & 15)) >> 1) return 0;
    return (size > 1 << (bound >> 4) ? 3 : 1) + (difference < 0 ? 1 : 0);
  };
  return {
    next(table, left, above) {
      const contexts = all[table]!;
      const bound = bounds.get(table) ?? 0x10;
      const kindAbove = kindOf(above, bound);
      const at = (kindOf(left, bound) * 5 + kindAbove) * 4;
      if (input.bit(contexts, at) === 0) return 0;
      const sign = input.bit(contexts, at + 1);
      let place = at + 2 + sign;
      let size = input.bit(contexts, place);
      if (size !== 0) {
        for (place = kindAbove > 2 ? 129 : 100; input.bit(contexts, place) === 1; place += 1) {
          size <<= 1;
          if (size === 0x8000) throw damaged();
        }
      }
      for (let bit = size >> 1; bit > 0; bit >>= 1) if (input.bit(contexts, place + 14) === 1) size |= bit;
      return sign === 1 ? -size - 1 : size + 1;
    },
    restart() {
      input.restart(nextRestart(bytes, input.at));
      for (const contexts of all) contexts.fill(0);
    },
  };
}

export class ExactJpeg {
  private readonly colours: readonly Plane[];
  private readonly unitsInLine: number;
  private readonly unitLines: number;
  /** The numbers of all pixels, when every colour has as many. */
  readonly numbers: Uint8Array | Uint16Array | undefined;

  /** `isApart` keeps the colours apart in any case. */
  constructor(private readonly frame: JpegFrame, isApart: boolean) {
    const { width, height, bits, colours, isDifference } = frame;
    if (bits < 2 || bits > 16) throw damaged();
    const most = mostOf(colours);
    this.unitsInLine = Math.ceil(width / most.across);
    this.unitLines = Math.ceil(height / most.down);
    const count = colours.length;
    const make = (size: number): Uint8Array | Uint16Array => (bits <= 8 ? new Uint8Array(size) : new Uint16Array(size));
    const together = most.across === 1 && most.down === 1 && !isApart ? make(width * height * count) : undefined;
    this.numbers = together;
    this.colours = colours.map(({ id, across, down }, place): Plane => {
      const inLine = this.unitsInLine * across;
      const size = inLine * this.unitLines * down;
      return {
        id, across, down,
        ...(together ? { numbers: together, start: place, step: count, inLine: width * count } : { numbers: isDifference ? new Int32Array(size) : make(size), start: 0, step: 1, inLine }),
        columns: Math.ceil((width * across) / most.across),
        lines: Math.ceil((height * down) / most.down),
      };
    });
  }

  addScan(head: Uint8Array, bytes: Uint8Array, from: number, tables: ScanTables): void {
    const { frame: { bits, isArithmetic, isDifference } } = this;
    const { restartInterval } = tables;
    const count = head[4] ?? 0;
    // Which neighbours are gone by, and how many of the lowest bits were left out.
    const [way = 0, , said = 0] = head.subarray(5 + count * 2);
    const shift = said & 15;
    if (shift >= bits || (isDifference ? way !== 0 : way < 1 || way > 7)) throw damaged();
    const planes = Array.from({ length: count }, (_, i): Plane => {
      const plane = this.colours.find(({ id }) => id === head[5 + i * 2]);
      if (!plane) throw damaged();
      return plane;
    });
    const [only] = planes;
    if (!only) throw damaged();
    const isAlone = count === 1;
    const read: Read[] = [];
    planes.forEach((plane, i) => {
      const [across, down] = isAlone ? [1, 1] : [plane.across, plane.down];
      const above = new Int32Array(this.unitsInLine * plane.across);
      for (let y = 0; y < down; y += 1) {
        for (let x = 0; x < across; x += 1) {
          read.push({ plane, table: (head[6 + i * 2] ?? 0) >> 4, across, down, x, y, before: x > 0 ? read.length - 1 : read.length + across - 1, above });
        }
      }
    });
    const reader = (isArithmetic ? arithmeticReader : codedReader)(bytes, from, tables);
    const inLine = isAlone ? only.columns : this.unitsInLine;
    const rows = isAlone ? only.lines : this.unitLines;
    const middle = 1 << (bits - shift - 1);
    let untilRestart = restartInterval;
    let firstRow = 0;
    /** The last differences. */
    const last = new Int32Array(read.length);
    for (let row = 0; row < rows; row += 1) {
      last.fill(0);
      for (let unit = 0; unit < inLine; unit += 1) {
        if (restartInterval > 0 && untilRestart === 0) {
          reader.restart();
          untilRestart = restartInterval;
          firstRow = row;
          last.fill(0);
          for (const { above } of read) above.fill(0);
        }
        untilRestart -= 1;
        for (let i = 0; i < read.length; i += 1) {
          const one = read[i]!;
          const { plane, above } = one;
          const { numbers, step, inLine: line } = plane;
          const x = unit * one.across + one.x;
          const difference = reader.next(one.table, last[one.before]!, above[x]!);
          last[i] = difference;
          above[x] = difference;
          const to = plane.start + (row * one.down + one.y) * line + x * step;
          let expected = middle;
          if (isDifference) {
            expected = 0;
          } else if (row === firstRow && one.y === 0) {
            if (x > 0) expected = numbers[to - step]!;
          } else if (x === 0) {
            expected = numbers[to - line]!;
          } else {
            const left = numbers[to - step]!;
            const higher = numbers[to - line]!;
            const corner = numbers[to - line - step]!;
            expected = way === 1 ? left : way === 2 ? higher : way === 3 ? corner
              : way === 4 ? left + higher - corner : way === 5 ? left + ((higher - corner) >> 1)
                : way === 6 ? higher + ((left - corner) >> 1) : (left + higher) >> 1;
          }
          numbers[to] = expected + difference;
        }
      }
    }
    if (shift > 0) for (const { numbers, start, step } of planes) for (let i = start; i < numbers.length; i += step) numbers[i] = numbers[i]! << shift;
  }

  /** Not for one with all numbers in `numbers`. */
  planes(): readonly JpegPlane[] {
    return this.colours;
  }
}
