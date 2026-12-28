/** Reads what a JPEG 2000 says about itself: how large it is, how it is made, and where its tiles stand. */
import { UnreadablePicture } from './pixels.ts';

const SIZES = 0xff51;
const MAKING = 0xff52;
const MAKING_OF_COLOUR = 0xff53;
const STEPS = 0xff5c;
const STEPS_OF_COLOUR = 0xff5d;
const SHIFT = 0xff5e;
const ORDERS = 0xff5f;
const HEADS_OF_ALL = 0xff60;
const HEADS_OF_TILE = 0xff61;
const COMMENT = 0xff64;
const TILE = 0xff90;
const TILE_DATA = 0xff93;
const END = 0xffd9;

export interface Colour {
  readonly bits: number;
  readonly isSigned: boolean;
  /** How far apart its numbers are, in the plane that all colours go by. */
  readonly across: number;
  readonly down: number;
}

/** Where the picture lies in that plane, and its tiles, of which the first one can begin before it. */
export interface Frame {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly tileLeft: number;
  readonly tileTop: number;
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly colours: readonly Colour[];
}

/** In which order the pieces of a tile come, how many there are for the same place, and whether the first three colours are mixed. */
export interface Making {
  readonly order: number;
  readonly layers: number;
  readonly isMixed: boolean;
}

/** How a colour is made. Sizes are powers of two, of which only the exponent stands here. */
export interface ColourMaking {
  /** How often it is made finer. */
  readonly steps: number;
  readonly blockWidth: number;
  readonly blockHeight: number;
  readonly style: number;
  readonly isExact: boolean;
  /** For each copy, from the smallest one, how large the parts are whose pieces come one by one. */
  readonly parts: readonly (readonly [number, number])[];
}

/** How far apart the numbers of a band are that can be told from one another. */
export interface Rounding {
  /** Whether only the first is there, from which the others follow. */
  readonly isDerived: boolean;
  /** How many bits there are for numbers that come out larger than expected. */
  readonly spareBits: number;
  readonly bands: readonly { readonly exponent: number; readonly fraction: number }[];
}

/** Which pieces come next, and in which order. */
export interface Turn {
  readonly order: number;
  readonly fromCopy: number;
  readonly toCopy: number;
  readonly fromColour: number;
  readonly toColour: number;
  readonly layers: number;
}

const damaged = (): UnreadablePicture => new UnreadablePicture('It is damaged.');

/** What stands before the tiles, or before the pieces of one. */
class Said {
  making: Making | undefined;
  ofColours: ColourMaking | undefined;
  readonly ofColour = new Map<number, ColourMaking>();
  rounding: Rounding | undefined;
  readonly roundingOf = new Map<number, Rounding>();
  readonly shifts = new Map<number, number>();
  readonly turns: Turn[] = [];
  /** Heads of the pieces, when they stand apart from them, with the number that says which comes first. */
  readonly heads: (readonly [number, Uint8Array])[] = [];
  readonly comments: string[] = [];

  take(marker: number, bytes: Uint8Array, colourCount: number): void {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    const wide = colourCount > 256 ? 2 : 1;
    const colourAt = (at: number): number => (wide === 2 ? view.getUint16(at) : view.getUint8(at));
    if (marker === MAKING) {
      this.making = { order: view.getUint8(1), layers: view.getUint16(2), isMixed: view.getUint8(4) !== 0 };
      this.ofColours = colourMaking(bytes.subarray(5), (view.getUint8(0) & 1) !== 0);
    } else if (marker === MAKING_OF_COLOUR) {
      this.ofColour.set(colourAt(0), colourMaking(bytes.subarray(wide + 1), (view.getUint8(wide) & 1) !== 0));
    } else if (marker === STEPS) {
      this.rounding = roundingOf(bytes);
    } else if (marker === STEPS_OF_COLOUR) {
      this.roundingOf.set(colourAt(0), roundingOf(bytes.subarray(wide)));
    } else if (marker === SHIFT) {
      this.shifts.set(colourAt(0), view.getUint8(wide + 1));
    } else if (marker === ORDERS) {
      const size = 5 + 2 * wide;
      for (let at = 0; at + size <= bytes.length; at += size) {
        this.turns.push({
          fromCopy: view.getUint8(at), fromColour: colourAt(at + 1), layers: view.getUint16(at + 1 + wide),
          toCopy: view.getUint8(at + 3 + wide), toColour: colourAt(at + 4 + wide) || 256, order: view.getUint8(at + 4 + 2 * wide),
        });
      }
    } else if (marker === COMMENT) {
      this.comments.push(Buffer.from(bytes.subarray(2)).toString('latin1'));
    } else if (marker === HEADS_OF_ALL || marker === HEADS_OF_TILE) {
      this.heads.push([view.getUint8(0), bytes.subarray(1)]);
    }
  }
}

function colourMaking(bytes: Uint8Array, saysParts: boolean): ColourMaking {
  const [steps = 0, blockWidth = 0, blockHeight = 0, style = 0, way = 0] = bytes;
  if (bytes.length < 5 + (saysParts ? steps + 1 : 0) || steps > 32 || blockWidth > 8 || blockHeight > 8 || blockWidth + blockHeight > 8) throw damaged();
  return {
    steps, blockWidth: blockWidth + 2, blockHeight: blockHeight + 2, style, isExact: way === 1,
    parts: Array.from({ length: steps + 1 }, (_, i) => (saysParts ? [bytes[5 + i]! & 15, bytes[5 + i]! >> 4] as const : [15, 15] as const)),
  };
}

function roundingOf(bytes: Uint8Array): Rounding {
  const kind = bytes[0]! & 31;
  const view = new DataView(bytes.buffer, bytes.byteOffset + 1, bytes.length - 1);
  return {
    isDerived: kind === 1,
    spareBits: bytes[0]! >> 5,
    bands: kind === 0
      ? Array.from(bytes.subarray(1), (byte) => ({ exponent: byte >> 3, fraction: 0 }))
      : Array.from({ length: (bytes.length - 1) >> 1 }, (_, i) => ({ exponent: view.getUint16(i * 2) >> 11, fraction: (view.getUint16(i * 2) & 0x7ff) / 0x800 })),
  };
}

export interface TileSaid {
  readonly nth: number;
  readonly making: Making;
  readonly turns: readonly Turn[];
  readonly colours: ReadonlyArray<{ readonly making: ColourMaking; readonly rounding: Rounding; readonly shift: number }>;
  readonly data: Uint8Array;
  /** When the heads of the pieces stand apart from them. */
  readonly heads: Uint8Array | undefined;
}

/** Where the picture itself begins in a file that also says other things about it. */
function pictureIn(file: Uint8Array): Uint8Array {
  const view = new DataView(file.buffer, file.byteOffset, file.length);
  if (file.length < 12 || view.getUint32(4) !== 0x6a502020) return file;
  for (let at = 0; at + 8 <= file.length;) {
    const said = view.getUint32(at);
    const start = at + (said === 1 ? 16 : 8);
    const end = said === 0 ? file.length : at + (said === 1 && at + 16 <= file.length ? Number(view.getBigUint64(at + 8)) : said);
    if (view.getUint32(at + 4) === 0x6a703263) return file.subarray(start, end);
    if (end < start) throw damaged();
    at = end;
  }
  throw damaged();
}

const sorted = (heads: readonly (readonly [number, Uint8Array])[]): Uint8Array => Buffer.concat(heads.toSorted(([a], [b]) => a - b).map(([, bytes]) => bytes));

export interface Jpeg2000Said {
  readonly frame: Frame;
  readonly tiles: readonly TileSaid[];
  readonly tileCount: number;
  /** In which programs mostly name themselves. */
  readonly comments: readonly string[];
}

export function whatJpeg2000Says(file: Uint8Array): Jpeg2000Said {
  const bytes = pictureIn(file);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  if (bytes.length < 4 || view.getUint16(0) !== 0xff4f || view.getUint16(2) !== SIZES) throw damaged();
  const main = new Said();
  let frame: Frame | undefined;
  interface Pieces { readonly said: Said; readonly data: Uint8Array[]; readonly parts: number[] }
  const pieces = new Map<number, Pieces>();
  let partCount = 0;
  /** Reads what stands from a place to the given marker, and gives the place of that. */
  const headTo = (start: number, last: number, said: Said): number => {
    let at = start;
    while (at + 4 <= bytes.length && view.getUint16(at) !== last) {
      const marker = view.getUint16(at);
      const end = at + 2 + view.getUint16(at + 2);
      if (marker < 0xff00 || end > bytes.length || end < at + 4) throw damaged();
      if (marker === SIZES) frame = frameIn(bytes.subarray(at + 4, end));
      else said.take(marker, bytes.subarray(at + 4, end), frame?.colours.length ?? 0);
      at = end;
    }
    return at;
  };
  let at = headTo(2, TILE, main);
  while (at + 12 <= bytes.length && view.getUint16(at) === TILE) {
    const nth = view.getUint16(at + 4);
    const size = view.getUint32(at + 6);
    const end = size === 0 ? bytes.length - (view.getUint16(bytes.length - 2) === END ? 2 : 0) : at + size;
    const tile: Pieces = pieces.get(nth) ?? { said: new Said(), data: [], parts: [] };
    pieces.set(nth, tile);
    const dataAt = headTo(at + 12, TILE_DATA, tile.said) + 2;
    if (dataAt > end || end > bytes.length) throw damaged();
    tile.data.push(bytes.subarray(dataAt, end));
    tile.parts.push(partCount);
    partCount += 1;
    at = end;
  }
  const { making, ofColours, rounding } = main;
  if (!frame) throw damaged();
  const { colours, left, top, right, bottom, tileLeft, tileTop, tileWidth, tileHeight } = frame;
  if (!(tileWidth > 0 && tileHeight > 0 && right > left && bottom > top && tileLeft <= left && tileTop <= top)) throw damaged();
  const headsOfParts = main.heads.length > 0 ? headsIn(sorted(main.heads)) : undefined;
  return {
    frame,
    comments: main.comments,
    tileCount: Math.ceil((right - tileLeft) / tileWidth) * Math.ceil((bottom - tileTop) / tileHeight),
    tiles: Array.from(pieces, ([nth, { said, data, parts }]): TileSaid => {
      const heads = headsOfParts ? Buffer.concat(parts.map((part) => headsOfParts[part] ?? new Uint8Array(0))) : said.heads.length > 0 ? sorted(said.heads) : undefined;
      const own = said.making ?? making;
      if (!own) throw damaged();
      return {
        nth, making: own, heads,
        turns: said.turns.length > 0 ? said.turns : main.turns,
        data: data.length === 1 ? data[0]! : Buffer.concat(data),
        colours: colours.map((_, i) => {
          const ownMaking = said.ofColour.get(i) ?? said.ofColours ?? main.ofColour.get(i) ?? ofColours;
          const ownRounding = said.roundingOf.get(i) ?? said.rounding ?? main.roundingOf.get(i) ?? rounding;
          if (!ownMaking || !ownRounding) throw damaged();
          return { making: ownMaking, rounding: ownRounding, shift: said.shifts.get(i) ?? main.shifts.get(i) ?? 0 };
        }),
      };
    }),
  };
}

function frameIn(bytes: Uint8Array): Frame {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const [right = 0, bottom = 0, left = 0, top = 0, tileWidth = 0, tileHeight = 0, tileLeft = 0, tileTop = 0] = Array.from({ length: 8 }, (_, i) => view.getUint32(2 + i * 4));
  const colours = Array.from({ length: view.getUint16(34) }, (_, i): Colour => {
    const [said, across, down] = [view.getUint8(36 + i * 3), view.getUint8(37 + i * 3), view.getUint8(38 + i * 3)];
    if (across === 0 || down === 0) throw damaged();
    return { bits: (said & 0x7f) + 1, isSigned: said >= 0x80, across, down };
  });
  if (colours.length === 0) throw damaged();
  return { left, top, right, bottom, tileLeft, tileTop, tileWidth, tileHeight, colours };
}

/** The heads for each part of the file that holds pieces of a tile, each with its size before it. */
function headsIn(bytes: Uint8Array): readonly Uint8Array[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const heads: Uint8Array[] = [];
  for (let at = 0; at + 4 <= bytes.length;) {
    const end = at + 4 + view.getUint32(at);
    heads.push(bytes.subarray(at + 4, end));
    at = end;
  }
  return heads;
}
