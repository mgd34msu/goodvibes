/** What the readers of the rarer kinds of JPEG have in common: colours that each have lines of their own, some with fewer numbers than others. */
import { UnreadablePicture } from './pixels.ts';

/** What stands before a scan. */
export interface ScanTables {
  readonly quantization: ReadonlyMap<number, Uint16Array>;
  /** By the number of the table; those for all but the first number of a block have 16 more. */
  readonly codes: ReadonlyMap<number, Uint16Array>;
  /** The same for arithmetic coding: from where on a number counts as small, and as large. */
  readonly bounds: ReadonlyMap<number, number>;
  readonly restartInterval: number;
}

/** A colour as it stands in the frame of a picture. */
export interface FrameColour {
  readonly id: number;
  /** How many numbers it has where the one with the most has as many as it says. */
  readonly across: number;
  readonly down: number;
  /** The number of its table of quantization. */
  readonly table: number;
}

export interface JpegFrame {
  readonly width: number;
  readonly height: number;
  readonly bits: number;
  readonly colours: readonly FrameColour[];
  readonly isArithmetic: boolean;
  /** Whether it is what is to be added to a smaller picture that came before it. */
  readonly isDifference: boolean;
}

/** The numbers of a colour, line by line. */
export interface JpegPlane {
  readonly id: number;
  readonly columns: number;
  readonly lines: number;
  /** How far it is from a line to the next: the last block of one can go on after the picture. */
  readonly inLine: number;
  readonly numbers: Uint8Array | Uint16Array | Int32Array;
}

const damaged = (): UnreadablePicture => new UnreadablePicture('It is damaged.');

export const mostOf = (colours: readonly FrameColour[]): { readonly across: number; readonly down: number } => {
  if (colours.some(({ across, down }) => !(across >= 1 && across <= 4 && down >= 1 && down <= 4))) throw damaged();
  return { across: Math.max(...colours.map(({ across }) => across)), down: Math.max(...colours.map(({ down }) => down)) };
};

/** The numbers of all pixels, those of one pixel beside one another. */
export function besideOneAnother(planes: Iterable<JpegPlane>, { width, height, bits, colours }: JpegFrame): Uint8Array | Uint16Array {
  const count = colours.length;
  const numbers = bits <= 8 ? new Uint8Array(width * height * count) : new Uint16Array(width * height * count);
  const most = mostOf(colours);
  const highest = 2 ** bits - 1;
  for (const { id, columns, lines, inLine, numbers: own } of planes) {
    const place = colours.findIndex((colour) => colour.id === id);
    const { across, down } = colours[place] ?? { across: 0, down: 0 };
    const from = Uint32Array.from({ length: width }, (_, x) => Math.floor((x * across) / most.across));
    if (place === -1 || from.at(-1)! >= columns || Math.floor(((height - 1) * down) / most.down) >= lines) throw damaged();
    for (let y = 0; y < height; y += 1) {
      const line = Math.floor((y * down) / most.down) * inLine;
      for (let x = 0, to = y * width * count + place; x < width; x += 1, to += count) numbers[to] = Math.min(highest, Math.max(0, own[line + from[x]!]!));
    }
  }
  return numbers;
}
