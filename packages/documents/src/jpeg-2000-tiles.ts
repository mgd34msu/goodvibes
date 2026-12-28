/**
 * Reads the pieces of a tile of a JPEG 2000. Each has some bits for the blocks in one part of a copy of a colour, and its head
 * says for which ones, and how many.
 */
import { nextSegment, type BandKind, type Segment } from './jpeg-2000-blocks.ts';
import type { Colour, Frame, TileSaid, Turn } from './jpeg-2000-heads.ts';
import { heightOf, widthOf, type Area } from './jpeg-2000-waves.ts';
import { UnreadablePicture } from './pixels.ts';

const damaged = (): UnreadablePicture => new UnreadablePicture('It is damaged.');

export interface Block {
  /** Where its first number stands among those of the colour. */
  readonly at: number;
  readonly width: number;
  readonly height: number;
  readonly segments: Segment[];
  /** How many of the highest bits are zero in all of its numbers; `undefined` before its first piece. */
  missing: number | undefined;
  /** How many bits say how long the next piece is. */
  sizeBits: number;
}

/** What makes a copy finer in one way, or the smallest copy itself. */
export interface Band {
  readonly kind: BandKind;
  readonly area: Area;
  /** Where its first number stands among those of the colour. */
  readonly at: number;
  /** The most bits a number can have, and what the last one stands for. */
  readonly bits: number;
  readonly step: number;
  readonly blocks: Block[];
}

export interface TileColour {
  readonly area: Area;
  /** Its copies from the smallest to the colour itself. */
  readonly copies: readonly Area[];
  readonly bands: readonly Band[];
  readonly isExact: boolean;
  readonly style: number;
  /** By how many bits the numbers were raised that matter most. */
  readonly shift: number;
}

/** Numbers of which each stands for the least of up to four below it, so that few bits say how large they are. */
class Tree {
  private readonly above: Int32Array;
  private readonly least: Int32Array;
  private readonly isKnown: Uint8Array;

  constructor(across: number, down: number) {
    const above: number[] = [];
    for (let width = across, height = down, start = 0; ;) {
      const next = start + width * height;
      const isLast = width * height <= 1;
      for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) above.push(isLast ? -1 : next + (y >> 1) * ((width + 1) >> 1) + (x >> 1));
      if (isLast) break;
      start = next;
      width = (width + 1) >> 1;
      height = (height + 1) >> 1;
    }
    this.above = Int32Array.from(above);
    this.least = new Int32Array(above.length);
    this.isKnown = new Uint8Array(above.length);
  }

  /** Whether the number at a place is below a bound. */
  isBelow(place: number, bound: number, input: HeadBits): boolean {
    const path: number[] = [];
    for (let node = place; node !== -1; node = this.above[node]!) path.push(node);
    let least = 0;
    for (const node of path.reverse()) {
      least = Math.max(least, this.least[node]!);
      while (least < bound && this.isKnown[node] === 0) {
        if (input.bit() === 1) this.isKnown[node] = 1;
        else least += 1;
      }
      this.least[node] = least;
    }
    return this.isKnown[place] === 1 && least < bound;
  }
}

/** Reads the head of a piece. After a byte of ones comes one with only seven bits. */
class HeadBits {
  private byte = 0;
  private bitsLeft = 0;

  constructor(readonly bytes: Uint8Array, public at: number) {}

  bit(): number {
    if (this.bitsLeft === 0) {
      const next = this.bytes[this.at];
      if (next === undefined) throw damaged();
      this.bitsLeft = this.byte === 0xff ? 7 : 8;
      this.byte = next;
      this.at += 1;
    }
    this.bitsLeft -= 1;
    return (this.byte >> this.bitsLeft) & 1;
  }

  number(count: number): number {
    let number = 0;
    for (let i = 0; i < count; i += 1) number = number * 2 + this.bit();
    return number;
  }

  /** What follows begins with a new byte. */
  end(): void {
    if (this.byte === 0xff) this.at += 1;
    this.byte = 0;
    this.bitsLeft = 0;
  }

  /** Leaves out what marks the beginning or the end of a head. */
  skip(marker: number, size: number): void {
    if (this.bytes[this.at] === 0xff && this.bytes[this.at + 1] === marker) this.at += size;
  }
}

/** How many turns of its block a piece has. */
function turnsIn(input: HeadBits): number {
  if (input.bit() === 0) return 1;
  if (input.bit() === 0) return 2;
  const few = input.number(2);
  if (few < 3) return 3 + few;
  const more = input.number(5);
  return more < 31 ? 6 + more : 37 + input.number(7);
}

/** The blocks of a band in one of the parts its pieces are for. */
interface Group {
  readonly blocks: readonly Block[];
  readonly found: Tree;
  readonly missing: Tree;
}

/** A part of a copy, for which pieces come one after the other. */
interface Part {
  readonly colour: number;
  readonly copy: number;
  readonly nth: number;
  /** Where it begins, in the plane of all colours. */
  readonly x: number;
  readonly y: number;
  readonly groups: () => readonly Group[];
  piecesRead: number;
}

/** A colour of a tile with everything that is known before its pieces are read. */
interface Layout extends TileColour {
  /** How many parts its copies have. */
  readonly partCount: number;
  parts(): readonly Part[];
}

function layoutOf(tile: Area, { bits, across, down }: Colour, said: TileSaid['colours'][number], nth: number): Layout {
  const { making: { steps, blockWidth, blockHeight, parts: partSizes, isExact, style }, rounding, shift } = said;
  const up = Math.ceil;
  const area: Area = { left: up(tile.left / across), top: up(tile.top / down), right: up(tile.right / across), bottom: up(tile.bottom / down) };
  const smaller = (times: number, besideBy = 0, belowBy = 0): Area => ({
    left: up((area.left - besideBy) / times), top: up((area.top - belowBy) / times), right: up((area.right - besideBy) / times), bottom: up((area.bottom - belowBy) / times),
  });
  const copies = Array.from({ length: steps + 1 }, (_, copy) => smaller(2 ** (steps - copy)));
  const inLine = widthOf(area);
  const bandOf = (copy: number, kind: BandKind): Band => {
    const place = copy === 0 ? 0 : 3 * (copy - 1) + kind;
    const { exponent = 0, fraction = 0 } = rounding.bands[rounding.isDerived ? 0 : place] ?? {};
    const own = rounding.isDerived ? exponent - Math.max(0, copy - 1) : exponent;
    if (own < 0 || (!rounding.isDerived && place >= rounding.bands.length)) throw damaged();
    const [isRight, isBelow] = [kind & 1, kind >> 1];
    const times = 2 ** (copy === 0 ? steps : steps - copy + 1);
    const before = copies[copy - 1];
    return {
      kind, blocks: [],
      area: smaller(times, isRight * times / 2, isBelow * times / 2),
      at: before ? isBelow * heightOf(before) * inLine + isRight * widthOf(before) : 0,
      bits: rounding.spareBits + own - 1 + shift,
      step: isExact ? 1 : 2 ** (bits + isRight + isBelow - own) * (1 + fraction),
    };
  };
  const bandsOf = copies.map((_, copy) => (copy === 0 ? [bandOf(0, 0)] : [bandOf(copy, 1), bandOf(copy, 2), bandOf(copy, 3)]));
  /** How many parts of a copy there are, and which one is the first in the plane of the copy. */
  const grids = copies.map((copy, i) => {
    const [width, height] = [2 ** partSizes[i]![0], 2 ** partSizes[i]![1]];
    const [column, row] = [Math.floor(copy.left / width), Math.floor(copy.top / height)];
    const isEmpty = widthOf(copy) <= 0 || heightOf(copy) <= 0;
    return { width, height, column, row, columns: isEmpty ? 0 : up(copy.right / width) - column, rows: isEmpty ? 0 : up(copy.bottom / height) - row };
  });

  const groupOf = (copy: number, band: Band, column: number, row: number): Group => {
    const { width, height } = grids[copy]!;
    const share = copy === 0 ? 1 : 2;
    if (width < share || height < share) throw damaged();
    const { area: own } = band;
    const [left, top] = [Math.max(own.left, column * width / share), Math.max(own.top, row * height / share)];
    const [right, bottom] = [Math.min(own.right, (column + 1) * width / share), Math.min(own.bottom, (row + 1) * height / share)];
    const [across, down] = [Math.min(2 ** blockWidth, width / share), Math.min(2 ** blockHeight, height / share)];
    const isEmpty = right <= left || bottom <= top;
    const [fromColumn, fromRow] = [Math.floor(left / across), Math.floor(top / down)];
    const [columns, rows] = isEmpty ? [0, 0] : [up(right / across) - fromColumn, up(bottom / down) - fromRow];
    const blocks: Block[] = [];
    for (let y = fromRow; y < fromRow + rows; y += 1) {
      for (let x = fromColumn; x < fromColumn + columns; x += 1) {
        const [x0, y0] = [Math.max(left, x * across), Math.max(top, y * down)];
        blocks.push({
          at: band.at + (y0 - own.top) * inLine + x0 - own.left, width: Math.min(right, (x + 1) * across) - x0, height: Math.min(bottom, (y + 1) * down) - y0,
          segments: [], missing: undefined, sizeBits: 3,
        });
      }
    }
    band.blocks.push(...blocks);
    return { blocks, found: new Tree(columns, rows), missing: new Tree(columns, rows) };
  };

  return {
    area, copies, isExact, style, shift, bands: bandsOf.flat(),
    partCount: grids.reduce((sum, { columns, rows }) => sum + columns * rows, 0),
    parts: () => grids.flatMap(({ width, height, column, row, columns, rows }, copy) => Array.from({ length: columns * rows }, (_, place): Part => {
      const [x, y] = [column + (place % columns), row + Math.floor(place / columns)];
      let made: readonly Group[] | undefined;
      return {
        colour: nth, copy, nth: place, piecesRead: 0,
        x: Math.max(tile.left, x * width * 2 ** (steps - copy) * across),
        y: Math.max(tile.top, y * height * 2 ** (steps - copy) * down),
        groups: () => made ??= bandsOf[copy]!.map((band) => groupOf(copy, band, x, y)),
      };
    })),
  };
}

type Key = 'colour' | 'copy' | 'nth' | 'x' | 'y';
/** What the pieces go by when all of those for a part follow one another. */
const ORDERS: Readonly<Record<number, readonly Key[]>> = {
  2: ['copy', 'y', 'x', 'colour', 'nth'],
  3: ['y', 'x', 'colour', 'copy', 'nth'],
  4: ['colour', 'y', 'x', 'copy', 'nth'],
};
const PLAIN_ORDER: readonly Key[] = ['copy', 'colour', 'nth'];

/** The parts in the order in which a piece for each comes next. */
function* inOrder(all: readonly Part[], { order, fromCopy, toCopy, fromColour, toColour, layers }: Turn): Generator<Part> {
  const keys = ORDERS[order] ?? PLAIN_ORDER;
  if (order > 4) throw damaged();
  const parts = all.filter(({ copy, colour }) => copy >= fromCopy && copy < toCopy && colour >= fromColour && colour < toColour)
    .sort((a, b) => keys.reduce((found, key) => found || a[key] - b[key], 0));
  if (order > 1) {
    for (const part of parts) while (part.piecesRead < layers) yield part;
    return;
  }
  for (const same of order === 0 ? [parts] : [...new Set(parts.map(({ copy }) => copy))].map((copy) => parts.filter((part) => part.copy === copy))) {
    // Some of them can have come before.
    for (let layer = 0; layer < layers; layer += 1) for (const part of same) if (part.piecesRead === layer) yield part;
  }
}

/** The colours of a tile, with what is there of each block. */
export function coloursOfTile(frame: Frame, said: TileSaid): readonly TileColour[] {
  const { left, top, right, bottom, tileLeft, tileTop, tileWidth, tileHeight, colours } = frame;
  const inRow = Math.ceil((right - tileLeft) / tileWidth);
  const x = tileLeft + (said.nth % inRow) * tileWidth;
  const y = tileTop + Math.floor(said.nth / inRow) * tileHeight;
  const tile: Area = { left: Math.max(left, x), top: Math.max(top, y), right: Math.min(right, x + tileWidth), bottom: Math.min(bottom, y + tileHeight) };
  const layouts = colours.map((colour, i) => layoutOf(tile, colour, said.colours[i]!, i));
  const { data, heads, making } = said;
  // Each piece takes a byte at least. A small file that says it has very many would never be read to its end.
  if (layouts.reduce((sum, { partCount }) => sum + partCount, 0) > data.length + (heads?.length ?? 0)) throw damaged();
  const parts = layouts.flatMap((layout) => layout.parts());
  const input = new HeadBits(heads ?? data, 0);
  let at = 0;
  const turns = said.turns.length > 0 ? said.turns : [{ order: making.order, fromCopy: 0, toCopy: Infinity, fromColour: 0, toColour: Infinity, layers: Infinity }];
  for (const turn of turns) {
    for (const part of inOrder(parts, { ...turn, layers: Math.min(turn.layers, making.layers) })) {
      // The last ones can be left out.
      if (input.at >= input.bytes.length) return layouts;
      if (heads && data[at] === 0xff && data[at + 1] === 0x91) at += 6;
      if (!heads) input.skip(0x91, 6);
      const read = readHead(input, part, said.colours[part.colour]!.making.style);
      input.end();
      input.skip(0x92, 2);
      if (!heads) at = input.at;
      for (const [segment, size] of read) {
        if (at + size > data.length) throw damaged();
        segment.pieces.push(data.subarray(at, at + size));
        at += size;
      }
      if (!heads) input.at = at;
      part.piecesRead += 1;
    }
  }
  return layouts;
}

/** What a piece has for the blocks of its part: how many bytes for which segment. */
function readHead(input: HeadBits, part: Part, style: number): readonly (readonly [Segment, number])[] {
  const read: (readonly [Segment, number])[] = [];
  if (input.bit() === 0) return read;
  for (const { blocks, found, missing } of part.groups()) {
    for (const [place, block] of blocks.entries()) {
      if (block.missing !== undefined) {
        if (input.bit() === 0) continue;
      } else {
        if (!found.isBelow(place, part.piecesRead + 1, input)) continue;
        let bound = 1;
        while (!missing.isBelow(place, bound, input)) bound += 1;
        block.missing = bound - 1;
      }
      let turns = turnsIn(input);
      while (input.bit() === 1) block.sizeBits += 1;
      if (block.sizeBits > 32) throw damaged();
      while (turns > 0) {
        let segment = block.segments.at(-1);
        if (!segment || segment.turns === segment.most) {
          segment = nextSegment(style, segment);
          block.segments.push(segment);
        }
        const taken = Math.min(turns, segment.most - segment.turns);
        read.push([segment, input.number(block.sizeBits + Math.floor(Math.log2(taken)))]);
        segment.turns += taken;
        turns -= taken;
      }
    }
  }
  return read;
}
