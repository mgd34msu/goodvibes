/**
 * Reads from an AVIF what its decoder leaves out or can't do: how large the picture is, how it is to be cropped, turned and
 * mirrored, and the pieces a large one is made of, so that each can be decoded by itself.
 */
import { UnreadablePicture } from './pixels.ts';

interface Box {
  readonly type: string;
  readonly body: Buffer;
}

function* boxesIn(bytes: Buffer): Generator<Box> {
  for (let at = 0; at + 8 <= bytes.length;) {
    const size = bytes.readUInt32BE(at);
    const isLong = size === 1 && at + 16 <= bytes.length;
    const whole = isLong ? Number(bytes.readBigUInt64BE(at + 8)) : size === 0 ? bytes.length - at : size;
    const start = at + (isLong ? 16 : 8);
    if (whole < start - at) return;
    yield { type: bytes.toString('latin1', at + 4, at + 8), body: bytes.subarray(start, at + whole) };
    at += whole;
  }
}

const boxOf = (bytes: Buffer, type: string): Buffer | undefined => {
  for (const box of boxesIn(bytes)) if (box.type === type) return box.body;
  return undefined;
};

/** Reads one number after the other. */
class NumberReader {
  private at = 0;

  constructor(private readonly bytes: Buffer) {}

  /** The next one, which has so many bytes. Without any it is 0. */
  next(size: number): number {
    this.at += size;
    if (size === 0) return 0;
    if (size === 8) return Number(this.bytes.readBigUInt64BE(this.at - 8));
    return this.bytes.readUIntBE(this.at - size, size);
  }
}

/** What is said about a part of the file: its box, and whether a decoder has to understand it. */
interface Property {
  readonly box: Box;
  readonly isNeeded: boolean;
}

/** A piece of the file, such as a picture, a part of one, or how the parts lie beside one another. */
interface Item {
  readonly type: string;
  readonly properties: readonly Property[];
  /** Where it stands: in the file, or in the box for small things. `undefined` when it is put together from others. */
  readonly extents: readonly { readonly start: number; readonly size: number }[] | undefined;
  readonly isInMeta: boolean;
}

/** `from` belongs to `to`, in the way its type says. */
interface Link {
  readonly type: string;
  readonly from: number;
  readonly to: readonly number[];
}

interface AvifFile {
  readonly bytes: Buffer;
  readonly small: Buffer;
  readonly mainId: number;
  readonly items: ReadonlyMap<number, Item>;
  readonly links: readonly Link[];
}

function propertiesIn(about: Buffer): Map<number, Property[]> {
  const boxes = [...boxesIn(boxOf(about, 'ipco') ?? Buffer.alloc(0))];
  const found = new Map<number, Property[]>();
  const said = boxOf(about, 'ipma');
  if (!said) return found;
  const numbers = new NumberReader(said);
  const hasLongIds = numbers.next(1) !== 0;
  const size = (numbers.next(3) & 1) !== 0 ? 2 : 1;
  for (let left = numbers.next(4); left > 0; left -= 1) {
    const id = numbers.next(hasLongIds ? 4 : 2);
    const properties: Property[] = [];
    for (let count = numbers.next(1); count > 0; count -= 1) {
      const number = numbers.next(size);
      const mark = size === 2 ? 0x8000 : 0x80;
      const box = boxes[(number & (mark - 1)) - 1];
      if (box) properties.push({ box, isNeeded: (number & mark) !== 0 });
    }
    found.set(id, properties);
  }
  return found;
}

function typesIn(said: Buffer | undefined): Map<number, string> {
  const types = new Map<number, string>();
  if (!said) return types;
  for (const { type, body } of boxesIn(said.subarray(said[0] === 0 ? 6 : 8))) {
    if (type !== 'infe' || (body[0] !== 2 && body[0] !== 3)) continue;
    const at = body[0] === 2 ? 6 : 8;
    types.set(body.readUIntBE(4, at - 4), body.toString('latin1', at + 2, at + 6));
  }
  return types;
}

function placesIn(said: Buffer | undefined): Map<number, Pick<Item, 'extents' | 'isInMeta'>> {
  const places = new Map<number, Pick<Item, 'extents' | 'isInMeta'>>();
  if (!said) return places;
  const numbers = new NumberReader(said);
  const version = numbers.next(1);
  numbers.next(3);
  const sizes = numbers.next(2);
  const [startSize, lengthSize, baseSize] = [sizes >> 12, (sizes >> 8) & 15, (sizes >> 4) & 15];
  const indexSize = version === 0 ? 0 : sizes & 15;
  for (let left = numbers.next(version < 2 ? 2 : 4); left > 0; left -= 1) {
    const id = numbers.next(version < 2 ? 2 : 4);
    const way = version === 0 ? 0 : numbers.next(2) & 15;
    const isElsewhere = numbers.next(2) !== 0;
    const base = numbers.next(baseSize);
    const extents = Array.from({ length: numbers.next(2) }, () => {
      numbers.next(indexSize);
      return { start: base + numbers.next(startSize), size: numbers.next(lengthSize) };
    });
    places.set(id, { extents: way > 1 || isElsewhere ? undefined : extents, isInMeta: way === 1 });
  }
  return places;
}

function linksIn(said: Buffer | undefined): Link[] {
  if (!said) return [];
  const size = said[0] === 0 ? 2 : 4;
  return [...boxesIn(said.subarray(4))].map(({ type, body }) => {
    const numbers = new NumberReader(body);
    const from = numbers.next(size);
    return { type, from, to: Array.from({ length: numbers.next(2) }, () => numbers.next(size)) };
  });
}

function avifFileOf(file: Uint8Array): AvifFile {
  const bytes = Buffer.from(file.buffer, file.byteOffset, file.byteLength);
  // Such a box begins with its version and three bytes of flags.
  const meta = (boxOf(bytes, 'meta') ?? Buffer.alloc(4)).subarray(4);
  const main = boxOf(meta, 'pitm') ?? Buffer.alloc(6);
  const properties = propertiesIn(boxOf(meta, 'iprp') ?? Buffer.alloc(0));
  const places = placesIn(boxOf(meta, 'iloc'));
  const items = new Map([...typesIn(boxOf(meta, 'iinf'))].map(([id, type]) =>
    [id, { type, properties: properties.get(id) ?? [], extents: undefined, isInMeta: false, ...places.get(id) }]));
  return {
    bytes,
    small: boxOf(meta, 'idat') ?? Buffer.alloc(0),
    mainId: main[0] === 0 ? main.readUInt16BE(4) : main.readUInt32BE(4),
    items,
    links: linksIn(boxOf(meta, 'iref')),
  };
}

/** By quarter turns against the clock: not mirrored after it, top and bottom changed, left and right changed. */
const ORIENTATIONS = [[1, 4, 2], [8, 5, 7], [3, 2, 4], [6, 7, 5]] as const;

function orientationOf(properties: readonly Property[]): number {
  let turns = 0;
  let mirrored = 0;
  for (const { box: { type, body } } of properties) {
    if (type === 'irot') turns = (body[0] ?? 0) & 3;
    if (type === 'imir') mirrored = 1 + ((body[0] ?? 0) & 1);
  }
  return ORIENTATIONS[turns]?.[mirrored] ?? 1;
}

/** The picture is made of rows of pieces, all of one size. What stands beside it on the right and below is left out. */
export interface AvifPieces {
  readonly columns: number;
  readonly rows: number;
  readonly pieceWidth: number;
  readonly pieceHeight: number;
  /** A piece as a file of its own, counted from left to right and from above. */
  file(nth: number): Buffer;
}

/** A part of a picture, in pixels. */
export interface PicturePart {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/** What is left of a picture that was cropped. Nothing when that is all of it, or can't be. */
function croppedTo(properties: readonly Property[], width: number, height: number): PicturePart | undefined {
  const said = properties.find((property) => property.box.type === 'clap')?.box.body;
  if (!said || said.length < 32) return undefined;
  const number = (at: number): number => said.readInt32BE(at) / said.readUInt32BE(at + 4);
  const [across, down] = [Math.round(number(0)), Math.round(number(8))];
  // It says how far the middle of the part is from that of the picture.
  const [left, top] = [Math.round((width - across) / 2 + number(16)), Math.round((height - down) / 2 + number(24))];
  const isPart = across > 0 && down > 0 && left >= 0 && top >= 0 && left + across <= width && top + down <= height;
  return isPart && (across < width || down < height) ? { left, top, width: across, height: down } : undefined;
}

export interface AvifSaid {
  /** Before it is cropped and turned. */
  readonly width: number;
  readonly height: number;
  /** Only this part of it is to be seen. */
  readonly cropped?: PicturePart;
  /** How the picture is to be turned to stand upright, as EXIF counts it; 1 is not at all. */
  readonly orientation: number;
  /** Without it the picture is one piece, or its pieces are put together in an unusual way. */
  readonly pieces?: AvifPieces;
}

const box = (type: string, ...parts: readonly Uint8Array[]): Buffer => {
  const body = Buffer.concat([Buffer.alloc(4), Buffer.from(type, 'latin1'), ...parts]);
  body.writeUInt32BE(body.length);
  return body;
};
/** Numbers of two bytes. */
const words = (...numbers: readonly number[]): Buffer => {
  const bytes = Buffer.alloc(numbers.length * 2);
  numbers.forEach((number, i) => bytes.writeUInt16BE(number, i * 2));
  return bytes;
};
const long = (number: number): Buffer => words(number >>> 16, number & 0xffff);
const NO_FLAGS = long(0);
/** The whole picture is turned, mirrored and cut, not its pieces. */
const OF_THE_WHOLE = new Set(['irot', 'imir', 'clap']);

interface Piece {
  readonly properties: readonly Property[];
  readonly data: Buffer;
}

/** A file with one picture in it, and how much of it is seen, when that is said. */
function fileWith(items: readonly Piece[], isDarkened: boolean): Buffer {
  const properties = items.flatMap((item) => item.properties);
  const links = items.length === 1 ? [] : [box('iref', NO_FLAGS, box('auxl', words(2, 1, 1)), ...(isDarkened ? [box('prem', words(1, 1, 2))] : []))];
  let number = 0;
  const about = box('iprp',
    box('ipco', ...properties.map(({ box: { type, body } }) => box(type, body))),
    box('ipma', NO_FLAGS, long(items.length), ...items.map((item, i) =>
      Buffer.concat([words(i + 1), Buffer.from([item.properties.length, ...item.properties.map(({ isNeeded }) => (number += 1) | (isNeeded ? 0x80 : 0))])]))));
  const kind = box('ftyp', Buffer.from('avif\0\0\0\0avifmif1miaf', 'latin1'));
  const metaWith = (starts: readonly number[]): Buffer => box('meta', NO_FLAGS,
    box('hdlr', NO_FLAGS, NO_FLAGS, Buffer.from('pict', 'latin1'), Buffer.alloc(13)),
    box('pitm', NO_FLAGS, words(1)),
    box('iloc', NO_FLAGS, words(0x4400, items.length), ...items.flatMap(({ data }, i) => [words(i + 1, 0, 1), long(starts[i] ?? 0), long(data.length)])),
    box('iinf', NO_FLAGS, words(items.length), ...items.map((_, i) => box('infe', long(0x02000000), words(i + 1, 0), Buffer.from('av01\0', 'latin1')))),
    ...links,
    about);
  let start = kind.length + metaWith([]).length + 8;
  const starts = items.map(({ data }) => (start += data.length) - data.length);
  return Buffer.concat([kind, metaWith(starts), box('mdat', ...items.map(({ data }) => data))]);
}

const sizeOf = (properties: readonly Property[]): readonly [number, number] => {
  const said = properties.find((property) => property.box.type === 'ispe')?.box.body;
  return said ? [said.readUInt32BE(4), said.readUInt32BE(8)] : [0, 0];
};

const isAlpha = (item: Item | undefined): boolean =>
  item?.properties.some(({ box: { type, body } }) => type === 'auxC' && /:alpha\0|:auxid:1\0/.test(body.toString('latin1', 4))) ?? false;

function dataOf({ bytes, small }: AvifFile, { extents, isInMeta }: Item): Buffer | undefined {
  if (!extents) return undefined;
  const from = isInMeta ? small : bytes;
  const parts = extents.map(({ start, size }) => from.subarray(start, size === 0 ? from.length : start + size));
  if (extents.some(({ size }, i) => parts[i]!.length < size)) throw new UnreadablePicture('It is damaged.');
  return parts.length === 1 ? parts[0] : Buffer.concat(parts);
}

/** How the pieces of a picture lie beside one another, and which they are. */
function gridOf(file: AvifFile, id: number): { readonly columns: number; readonly rows: number; readonly width: number; readonly height: number; readonly pieces: readonly number[] } | undefined {
  const item = file.items.get(id);
  const said = item?.type === 'grid' ? dataOf(file, item) : undefined;
  const pieces = file.links.find(({ type, from }) => type === 'dimg' && from === id)?.to;
  if (!said || !pieces?.every((piece) => file.items.get(piece)?.type === 'av01')) return undefined;
  const numbers = new NumberReader(said);
  numbers.next(1);
  const size = (numbers.next(1) & 1) !== 0 ? 4 : 2;
  const [rows, columns, width, height] = [numbers.next(1) + 1, numbers.next(1) + 1, numbers.next(size), numbers.next(size)];
  return pieces.length === rows * columns ? { columns, rows, width, height, pieces } : undefined;
}

/** For each picture what says how much of it is seen. */
const alphasIn = ({ items, links }: AvifFile): Map<number, number> =>
  new Map(links.filter(({ type, from }) => type === 'auxl' && isAlpha(items.get(from))).flatMap(({ from, to }) => to.map((id) => [id, from] as const)));

function piecesOf(file: AvifFile, width: number, height: number): AvifPieces | undefined {
  const { items, links, mainId } = file;
  const propertiesOf = (id: number | undefined, isWanted: (type: string) => boolean): readonly Property[] =>
    (id === undefined ? undefined : items.get(id))?.properties.filter((property) => isWanted(property.box.type)) ?? [];
  const grid = gridOf(file, mainId);
  const [pieceWidth, pieceHeight] = sizeOf(propertiesOf(grid?.pieces[0], () => true));
  if (!grid || grid.width !== width || grid.height !== height || pieceWidth * grid.columns < width || pieceHeight * grid.rows < height) return undefined;
  const alphas = alphasIn(file);
  const darkened = new Set(links.filter(({ type }) => type === 'prem').map(({ from }) => from));
  const alpha = alphas.get(mainId);
  const seen = alpha === undefined ? undefined : gridOf(file, alpha);
  if (alpha !== undefined && (seen?.columns !== grid.columns || seen.rows !== grid.rows)) return undefined;
  const pieceFrom = (id: number, others: readonly Property[]): Piece => {
    const item = items.get(id);
    const data = item && dataOf(file, item);
    if (!data) throw new UnreadablePicture('It is damaged.');
    // Its own colours count only when the whole picture says nothing about them.
    return { data, properties: [...propertiesOf(id, (type) => !OF_THE_WHOLE.has(type) && !others.some((other) => other.box.type === type)), ...others] };
  };
  const colours = propertiesOf(mainId, (type) => type === 'colr');
  const kindOfAlpha = propertiesOf(alpha, (type) => type === 'auxC');
  return {
    columns: grid.columns, rows: grid.rows, pieceWidth, pieceHeight,
    file: (nth) => {
      const id = grid.pieces[nth]!;
      // Some programs say it for each piece.
      const alphaId = seen ? seen.pieces[nth] : alphas.get(id);
      return fileWith([pieceFrom(id, colours), ...(alphaId === undefined ? [] : [pieceFrom(alphaId, kindOfAlpha)])], darkened.has(seen ? mainId : id));
    },
  };
}

/** What a file says about its main picture; `undefined` when it ends before what it says is in it. */
export function whatAvifSays(bytes: Uint8Array): AvifSaid | undefined {
  try {
    const file = avifFileOf(bytes);
    const properties = file.items.get(file.mainId)?.properties ?? [];
    const [width, height] = sizeOf(properties);
    const pieces = piecesOf(file, width, height);
    const cropped = croppedTo(properties, width, height);
    return { width, height, orientation: orientationOf(properties), ...(cropped ? { cropped } : {}), ...(pieces ? { pieces } : {}) };
  } catch {
    return undefined;
  }
}
