/** Reads the JPEGs in a TIFF. Each holds a part of a page, and some of what it needs can stand elsewhere in the file. */
import { checkSize, ofUnknownKind, UnreadablePicture } from './pixels.ts';

/** The decoder of the library, for the kinds with rounded numbers. */
export type JpegDecoder = new () => {
  parse(bytes: Uint8Array): void;
  getData(wanted: { readonly width: number; readonly height: number; readonly forceRGB: boolean; readonly isSourcePDF: boolean }): Uint8ClampedArray;
};

export interface JpegSamples {
  readonly width: number;
  readonly height: number;
  readonly perPixel: number;
  readonly bits: number;
  readonly numbers: Uint8Array | Uint8ClampedArray | Uint16Array;
  /** Whatever the file says, the numbers are red, green and blue. */
  readonly isRgb: boolean;
}

const START = 0xd8;
const END = 0xd9;
const QUANTIZATION = 0xdb;
const HUFFMAN = 0xc4;
const RESTART_INTERVAL = 0xdd;
const FRAME = 0xc0;
/** Begins the pixels. */
export const SCAN = 0xda;
const COMMENT = 0xfe;

const damaged = (): UnreadablePicture => new UnreadablePicture('It is damaged.');

const isFrame = (marker: number): boolean => marker >= 0xc0 && marker <= 0xcf && ![HUFFMAN, 0xc8, 0xcc].includes(marker);

interface Segment {
  readonly marker: number;
  /** With its marker, and for a scan without what comes after its head. */
  readonly bytes: Uint8Array;
  /** Where what comes after it begins. */
  readonly end: number;
}

export interface Jpeg {
  readonly segments: readonly Segment[];
  /** Where it ends, without the marker for that. */
  readonly end: number;
}

/** Takes a JPEG, or the pieces of one, apart. It can go on after the end. */
export function jpegIn(bytes: Uint8Array): Jpeg {
  const segments: Segment[] = [];
  let at = 0;
  while (at + 1 < bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1]!;
    if (marker === 0xff) {
      at += 1;
    } else if (marker === START) {
      at += 2;
    } else if (marker === 0 || marker === END) {
      break;
    } else {
      const end = at + 2 + ((bytes[at + 2] ?? 0) << 8 | (bytes[at + 3] ?? 0));
      segments.push({ marker, bytes: bytes.subarray(at, end), end });
      at = Math.min(end, bytes.length);
      if (marker !== SCAN) continue;
      // The pixels go on until a marker that is not one of theirs.
      for (at = bytes.indexOf(0xff, at); at !== -1; at = bytes.indexOf(0xff, at + 1)) {
        const next = bytes[at + 1] ?? 0;
        if (next !== 0 && (next < 0xd0 || next > 0xd7)) break;
      }
      if (at === -1) at = bytes.length;
    }
  }
  return { segments, end: at };
}

const bytesOf = (marker: number, content: readonly number[]): Uint8Array =>
  Uint8Array.from([0xff, marker, (content.length + 2) >> 8, (content.length + 2) & 0xff, ...content]);

/** One JPEG of these pieces. Whoever still looks for pixels at its end comes upon the comment, which is an error. */
function joined(pieces: readonly Uint8Array[]): Uint8Array {
  return new Uint8Array(Buffer.concat([Uint8Array.of(0xff, START), ...pieces, bytesOf(COMMENT, []), Uint8Array.of(0xff, END)]));
}

const withoutStart = (bytes: Uint8Array): Uint8Array => bytes.subarray(bytes[0] === 0xff && bytes[1] === START ? 2 : 0, jpegIn(bytes).end);

/** The tables of codes a piece has: for each how many codes there are of each length, and what they stand for. */
function codesIn({ marker, bytes }: Segment): readonly { readonly id: number; readonly lengths: Uint8Array; readonly values: Uint8Array }[] {
  if (marker !== HUFFMAN) return [];
  const tables = [];
  for (let at = 4; at + 17 <= bytes.length;) {
    const lengths = bytes.subarray(at + 1, at + 17);
    const end = at + 17 + lengths.reduce((sum, count) => sum + count, 0);
    tables.push({ id: bytes[at]!, lengths, values: bytes.subarray(at + 17, end) });
    at = end;
  }
  return tables;
}

/** The part of a page in `bytes`, with the tables that stand in the file for all of them. */
export const partWithTables = (bytes: Uint8Array, tables: Uint8Array | undefined): Uint8Array =>
  joined([...(tables ? [withoutStart(tables)] : []), withoutStart(bytes)]);

/** What the entries of an older TIFF say about its JPEG, with places in the file where the tables stand. */
export interface OlderJpeg {
  readonly quantization: readonly number[];
  readonly dc: readonly number[];
  readonly ac: readonly number[];
  readonly restartInterval: number;
  readonly samples: number;
  readonly across: number;
  readonly down: number;
  /** Where a JPEG stands that has the tables, but not the pixels. */
  readonly headAt: number | undefined;
}

/** Makes a JPEG of a part of a page in an older TIFF. The part mostly has only the pixels. */
export function olderPart(file: Uint8Array, older: OlderJpeg, bytes: Uint8Array, width: number, height: number): Uint8Array {
  const huffman = (at: number, id: number): Uint8Array => {
    const count = file.subarray(at, at + 16).reduce((sum, codes) => sum + codes, 0);
    return bytesOf(HUFFMAN, [id, ...file.subarray(at, at + 16 + count)]);
  };
  const tables = [
    ...older.quantization.map((at, i) => bytesOf(QUANTIZATION, [i, ...file.subarray(at, at + 64)])),
    ...older.dc.map((at, i) => huffman(at, i)),
    ...older.ac.map((at, i) => huffman(at, 0x10 | i)),
    ...(older.restartInterval > 0 ? [bytesOf(RESTART_INTERVAL, [older.restartInterval >> 8, older.restartInterval & 0xff])] : []),
  ];
  const all = older.headAt === undefined ? [] : jpegIn(file.subarray(older.headAt)).segments;
  const scanAt = all.findIndex(({ marker }) => marker === SCAN);
  const head = scanAt === -1 ? all : all.slice(0, scanAt + 1);
  const own = bytes[0] === 0xff && bytes[1] !== 0 ? jpegIn(bytes).segments : [];
  // Some programs put a whole JPEG into each part.
  if (own.some(({ marker }) => isFrame(marker)) && own.some(({ marker }) => marker === SCAN)) return joined([...tables, withoutStart(bytes)]);
  const known = [...head, ...own];
  const colours = Array.from({ length: older.samples }, (_, i) => i);
  const frame = known.findLast(({ marker }) => isFrame(marker))?.bytes.slice()
    ?? bytesOf(FRAME, [8, 0, 0, 0, 0, older.samples, ...colours.flatMap((i) => [i + 1, i === 0 ? older.across << 4 | older.down : 0x11, i])]);
  // What it says is the size of the whole page.
  frame.set([height >> 8, height & 0xff, width >> 8, width & 0xff], 5);
  // Two pairs of tables are for brightness and colour, three for a colour each.
  const pairs = older.dc.length || new Set(known.flatMap((segment) => codesIn(segment).map(({ id }) => id & 15))).size || 1;
  const scan = known.findLast(({ marker }) => marker === SCAN)?.bytes
    ?? bytesOf(SCAN, [older.samples, ...colours.flatMap((i) => [frame[10 + i * 3]!, Math.min(i, pairs - 1) * 0x11]), 0, 63, 0]);
  const isTable = ({ marker }: Segment): boolean => marker !== SCAN && !isFrame(marker);
  const pixels = own.length > 0 ? bytes.subarray(own.at(-1)!.end, jpegIn(bytes).end) : bytes;
  return joined([...tables, ...known.filter(isTable).map((segment) => segment.bytes), frame, scan, pixels]);
}

/** Reads one of those that `partWithTables` and `olderPart` make. Three colours with brightness apart become red, green and blue. */
export function readJpeg(Decoder: JpegDecoder, bytes: Uint8Array): JpegSamples {
  const { segments } = jpegIn(bytes);
  const { marker, bytes: frame } = segments.find((segment) => isFrame(segment.marker)) ?? {};
  if (marker === undefined || !frame || frame.length < 13 || !segments.some((segment) => segment.marker === SCAN)) throw damaged();
  const view = new DataView(frame.buffer, frame.byteOffset, frame.length);
  const bits = view.getUint8(4);
  const height = view.getUint16(5);
  const width = view.getUint16(7);
  const perPixel = view.getUint8(9);
  checkSize(width, height);
  if (marker === 0xc3) {
    return { width, height, perPixel, bits, numbers: exactNumbers(segments, bytes, { frame, width, height, perPixel, bits }), isRgb: false };
  }
  if (marker > 0xc2 || bits !== 8 || perPixel > 4) throw ofUnknownKind();
  const decoder = new Decoder();
  decoder.parse(bytes);
  const numbers = decoder.getData({ width, height, forceRGB: false, isSourcePDF: true });
  return { width, height, perPixel, bits, numbers, isRgb: perPixel === 3 };
}

interface ExactFrame {
  readonly frame: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly perPixel: number;
  readonly bits: number;
}

/** Codes of up to 16 bits: for each value of the next 16 bits how long the code is, and what it stands for. */
function codesOf(lengths: Uint8Array, values: Uint8Array): Uint16Array {
  const codes = new Uint16Array(0x1_0000);
  let from = 0;
  let next = 0;
  lengths.forEach((count, i) => {
    for (let n = 0; n < count; n += 1) {
      const to = from + (0x8000 >> i);
      codes.fill((i + 1) << 8 | (values[next] ?? 0), from, to);
      from = to;
      next += 1;
    }
  });
  return codes;
}

/** The kind that loses nothing: each number is the difference to what its neighbours let expect. */
function exactNumbers(segments: readonly Segment[], bytes: Uint8Array, { frame, width, height, perPixel, bits }: ExactFrame): Uint8Array | Uint16Array {
  const colours = Array.from({ length: perPixel }, (_, i) => ({ id: frame[10 + i * 3], shares: frame[11 + i * 3] }));
  if (colours.some(({ shares }) => shares !== 0x11) || bits < 2 || bits > 16) throw ofUnknownKind();
  const numbers = bits === 8 ? new Uint8Array(width * height * perPixel) : new Uint16Array(width * height * perPixel);
  const tables = new Map<number, Uint16Array>();
  let restartInterval = 0;
  for (const piece of segments) {
    const { marker, bytes: segment, end } = piece;
    if (marker === RESTART_INTERVAL) restartInterval = (segment[4] ?? 0) << 8 | (segment[5] ?? 0);
    for (const { id, lengths, values } of codesIn(piece)) tables.set(id, codesOf(lengths, values));
    if (marker !== SCAN) continue;
    const count = segment[4] ?? 0;
    const [way = 0, , shift = 0] = segment.subarray(5 + count * 2);
    const read = Array.from({ length: count }, (_, i) => ({
      place: colours.findIndex(({ id }) => id === segment[5 + i * 2]),
      codes: tables.get((segment[6 + i * 2] ?? 0) >> 4),
    }));
    if (way < 1 || way > 7) throw damaged();
    readScan(numbers, { width, height, perPixel, bits, restartInterval, way, shift: shift & 15 }, read, bytes, end);
  }
  return numbers;
}

interface ExactScan {
  readonly width: number;
  readonly height: number;
  readonly perPixel: number;
  readonly bits: number;
  readonly restartInterval: number;
  /** Which neighbours are gone by. */
  readonly way: number;
  /** How many of the lowest bits were left out. */
  readonly shift: number;
}

function readScan(
  numbers: Uint8Array | Uint16Array,
  { width, height, perPixel, bits, restartInterval, way, shift }: ExactScan,
  read: readonly { readonly place: number; readonly codes: Uint16Array | undefined }[],
  bytes: Uint8Array,
  start: number,
): void {
  let at = start;
  let held = 0;
  let heldBits = 0;
  /** Bits that were made up after the end, of which none may be used. */
  let madeUp = 0;
  const next = (count: number): number => {
    while (heldBits < count) {
      const byte = bytes[at] ?? 0xff;
      if (byte === 0xff && bytes[at + 1] !== 0) {
        held <<= 8;
        madeUp += 8;
      } else {
        held = held << 8 | byte;
        at += byte === 0xff ? 2 : 1;
      }
      heldBits += 8;
    }
    return (held >>> (heldBits - count)) & ((1 << count) - 1);
  };
  const skip = (count: number): void => {
    heldBits -= count;
    if (heldBits < madeUp) throw damaged();
  };
  const line = width * perPixel;
  const middle = 1 << (bits - shift - 1);
  let untilRestart = restartInterval;
  let firstLine = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (restartInterval > 0 && untilRestart === 0) {
        while (bytes[at] === 0xff && bytes[at + 1] === 0xff) at += 1;
        if (bytes[at] !== 0xff || ((bytes[at + 1] ?? 0) & 0xf8) !== 0xd0) throw damaged();
        at += 2;
        held = 0;
        heldBits = 0;
        madeUp = 0;
        untilRestart = restartInterval;
        firstLine = y;
      }
      untilRestart -= 1;
      for (const { place, codes } of read) {
        if (!codes || place === -1) throw damaged();
        const to = y * line + x * perPixel + place;
        const code = codes[next(16)]!;
        const size = code & 0xff;
        if (code === 0 || size > 16) throw damaged();
        skip(code >> 8);
        let difference = 0;
        if (size === 16) {
          difference = 0x8000;
        } else if (size > 0) {
          difference = next(size);
          skip(size);
          if (difference < 1 << (size - 1)) difference -= (1 << size) - 1;
        }
        let expected = middle;
        if (y === firstLine) {
          if (x > 0) expected = numbers[to - perPixel]!;
        } else if (x === 0) {
          expected = numbers[to - line]!;
        } else {
          const left = numbers[to - perPixel]!;
          const above = numbers[to - line]!;
          const across = numbers[to - line - perPixel]!;
          expected = way === 1 ? left : way === 2 ? above : way === 3 ? across
            : way === 4 ? left + above - across : way === 5 ? left + ((above - across) >> 1)
              : way === 6 ? above + ((left - across) >> 1) : (left + above) >> 1;
        }
        numbers[to] = expected + difference;
      }
    }
  }
  if (shift > 0) for (const { place } of read) for (let i = place; i < numbers.length; i += perPixel) numbers[i] = numbers[i]! << shift;
}
