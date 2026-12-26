/** Reads the JPEGs in a TIFF. Each holds a part of a page, and some of what it needs can stand elsewhere in the file. */
import { TwelveBitJpeg } from './jpeg-12-bits.ts';
import { codesOf, JpegBits } from './jpeg-bits.ts';
import { checkSize, ofUnknownKind, pixelsIn, UnreadablePicture } from './pixels.ts';
import { ICC_LAB, ITU_LAB, LAB, RGB } from './tiff-colours.ts';

/** The decoder of the library, for the kinds with rounded numbers of 8 bits. With 0 as `w` it leaves three colours as they are. */
export type JpegDecoder = new (options?: { readonly w?: 0 }) => {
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
const ADOBE = 0xee;

/** Each begins the frame of another kind. The first three have rounded numbers, the fourth exact ones. */
const PROGRESSIVE = 0xc2;
const EXACT = 0xc3;
const ARITHMETIC: ReadonlySet<number> = new Set([0xc9, 0xca]);
const EXACT_ARITHMETIC = 0xcb;
/** Of a picture that is stored in several sizes, each as the difference to the smaller one. */
const HIERARCHICAL: ReadonlySet<number> = new Set([0xc5, 0xc6, 0xc7, 0xcd, 0xce, 0xcf, 0xde]);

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
export function partWithTables(bytes: Uint8Array, tables: Uint8Array | undefined): Uint8Array {
  const { segments, end } = jpegIn(bytes);
  // The one who reads these fills up what is missing without a word.
  if (bytes[end + 1] !== END && segments.some(({ marker }) => ARITHMETIC.has(marker))) throw damaged();
  return joined([...(tables ? [withoutStart(tables)] : []), withoutStart(bytes)]);
}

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

/** What a JPEG says of its colours itself: 0 for as they are, 1 for brightness and two differences to it, 2 for these and black. */
function adobeColours(segments: readonly Segment[]): number | undefined {
  const { bytes } = segments.findLast((segment) => segment.marker === ADOBE && Buffer.from(segment.bytes).toString('latin1', 4, 9) === 'Adobe') ?? {};
  return bytes?.[15];
}

/** Whether three colours are brightness and two differences to it. `colours` is what the page says they are. */
function hasBrightness(segments: readonly Segment[], frame: Uint8Array, colours: number): boolean {
  if ([LAB, ICC_LAB, ITU_LAB].includes(colours)) return false;
  const said = adobeColours(segments);
  if (said !== undefined) return said !== 0;
  const names = [frame[10], frame[13], frame[16]].join(' ');
  // Red, green and blue go by their letters. Programs that write whatever they are given count from 0.
  return names !== '82 71 66' && !(names === '0 1 2' && colours === RGB);
}

/** The tables that stand before the pixels of a scan. */
function tablesBefore(segments: readonly Segment[], scan: number): Parameters<TwelveBitJpeg['addScan']>[3] {
  const quantization = new Map<number, Uint16Array>();
  const codes = new Map<number, Uint16Array>();
  let restartInterval = 0;
  for (const segment of segments.slice(0, scan)) {
    const { marker, bytes } = segment;
    if (marker === RESTART_INTERVAL) restartInterval = (bytes[4] ?? 0) << 8 | (bytes[5] ?? 0);
    for (const { id, lengths, values } of codesIn(segment)) codes.set(id, codesOf(lengths, values));
    if (marker !== QUANTIZATION) continue;
    for (let at = 4; at < bytes.length;) {
      const size = bytes[at]! >> 4 === 0 ? 1 : 2;
      const from = at + 1;
      quantization.set(bytes[at]! & 15, Uint16Array.from({ length: 64 }, (_, i) =>
        (size === 1 ? bytes[from + i] ?? 0 : (bytes[from + i * 2] ?? 0) << 8 | (bytes[from + i * 2 + 1] ?? 0))));
      at = from + 64 * size;
    }
  }
  return { quantization, codes, restartInterval };
}

function twelveBitNumbers(segments: readonly Segment[], bytes: Uint8Array, { frame, width, height, perPixel }: ExactFrame, isBrightnessApart: boolean): Uint16Array {
  const jpeg = new TwelveBitJpeg(width, height, Array.from({ length: perPixel }, (_, i) => {
    const [id = 0, shares = 0, table = 0] = frame.subarray(10 + i * 3);
    return { id, across: shares >> 4, down: shares & 15, table };
  }));
  segments.forEach(({ marker, bytes: head, end }, i) => {
    if (marker === SCAN) jpeg.addScan(head, bytes, end, tablesBefore(segments, i));
  });
  const numbers = jpeg.numbers();
  if (!isBrightnessApart) return numbers;
  const inRange = (number: number): number => Math.min(4095, Math.max(0, Math.round(number)));
  for (let i = 0; i < numbers.length; i += 3) {
    const light = numbers[i]!;
    const blue = numbers[i + 1]! - 2048;
    const red = numbers[i + 2]! - 2048;
    numbers[i] = inRange(light + 1.402 * red);
    numbers[i + 1] = inRange(light - 0.344136 * blue - 0.714136 * red);
    numbers[i + 2] = inRange(light + 1.772 * blue);
  }
  return numbers;
}

/**
 * Reads one of those that `partWithTables` and `olderPart` make. Three colours with brightness apart become red, green and
 * blue. `colours` is what the page says they are.
 */
export async function readJpeg(Decoder: JpegDecoder, bytes: Uint8Array, colours: number): Promise<JpegSamples> {
  const { segments } = jpegIn(bytes);
  if (segments.some((segment) => HIERARCHICAL.has(segment.marker))) throw ofUnknownKind('a hierarchical JPEG');
  const { marker, bytes: frame } = segments.find((segment) => isFrame(segment.marker)) ?? {};
  if (marker === undefined || !frame || frame.length < 13 || !segments.some((segment) => segment.marker === SCAN)) throw damaged();
  const view = new DataView(frame.buffer, frame.byteOffset, frame.length);
  const bits = view.getUint8(4);
  const height = view.getUint16(5);
  const width = view.getUint16(7);
  const perPixel = view.getUint8(9);
  // The numbers its blocks are made of have two bytes each, and stay until the pixels are made.
  checkSize(width, height, width * height * perPixel * (bits > 8 ? 4 : 3));
  const exact: ExactFrame = { frame, width, height, perPixel, bits };
  if (marker === EXACT) return { width, height, perPixel, bits, numbers: exactNumbers(segments, bytes, exact), isRgb: false };
  if (marker === EXACT_ARITHMETIC) throw ofUnknownKind('a JPEG with exact numbers in arithmetic coding');
  if (perPixel > 4) throw ofUnknownKind(`a JPEG with ${perPixel} colours`);
  const isBrightnessApart = perPixel === 3 && hasBrightness(segments, frame, colours);
  const isRgb = isBrightnessApart || (perPixel === 3 && ![LAB, ICC_LAB, ITU_LAB].includes(colours));
  if (ARITHMETIC.has(marker)) {
    if (bits !== 8 || perPixel === 4) throw ofUnknownKind(`a JPEG in arithmetic coding with ${bits === 8 ? 'four colours' : `${bits} bits`}`);
    // The reader goes by this when it stands there.
    const said = adobeColours(segments) === undefined ? [bytesOf(ADOBE, [...Buffer.from('Adobe'), 0, 100, 0, 0, 0, 0, isBrightnessApart ? 1 : 0])] : [];
    const { rgba } = await pixelsIn(joined([...said, withoutStart(bytes)]));
    return { width, height, perPixel: 4, bits, numbers: rgba, isRgb };
  }
  if (bits === 12) {
    if (perPixel === 4 && adobeColours(segments) === 2) throw ofUnknownKind('a JPEG with 12 bits and black apart');
    return { width, height, perPixel, bits, numbers: twelveBitNumbers(segments, bytes, exact, isBrightnessApart), isRgb };
  }
  if (marker > PROGRESSIVE || bits !== 8) throw ofUnknownKind(`a JPEG with ${bits} bits`);
  const decoder = new Decoder(perPixel === 3 && !isBrightnessApart ? { w: 0 } : {});
  decoder.parse(bytes);
  const numbers = decoder.getData({ width, height, forceRGB: false, isSourcePDF: true });
  return { width, height, perPixel, bits, numbers, isRgb };
}

interface ExactFrame {
  readonly frame: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly perPixel: number;
  readonly bits: number;
}

/** The kind that loses nothing: each number is the difference to what its neighbours let expect. */
function exactNumbers(segments: readonly Segment[], bytes: Uint8Array, { frame, width, height, perPixel, bits }: ExactFrame): Uint8Array | Uint16Array {
  const colours = Array.from({ length: perPixel }, (_, i) => ({ id: frame[10 + i * 3], shares: frame[11 + i * 3] }));
  if (bits < 2 || bits > 16) throw damaged();
  if (colours.some(({ shares }) => shares !== 0x11)) throw ofUnknownKind('a JPEG with exact numbers and fewer of them for some colours');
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
  const input = new JpegBits(bytes, start);
  const line = width * perPixel;
  const middle = 1 << (bits - shift - 1);
  let untilRestart = restartInterval;
  let firstLine = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (restartInterval > 0 && untilRestart === 0) {
        input.restart();
        untilRestart = restartInterval;
        firstLine = y;
      }
      untilRestart -= 1;
      for (const { place, codes } of read) {
        if (!codes || place === -1) throw damaged();
        const to = y * line + x * perPixel + place;
        const size = input.decode(codes);
        if (size > 16) throw damaged();
        const difference = size === 16 ? 0x8000 : input.signed(size);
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
