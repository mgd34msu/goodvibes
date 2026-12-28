/** Reads the JPEGs in a TIFF. Each holds a part of a page, and some of what it needs can stand elsewhere in the file. */
import { numbersOfFrames } from './jpeg-frames.ts';
import {
  ADOBE,
  codesIn,
  COMMENT,
  END,
  EXACT_FRAME,
  FRAME,
  frameIn,
  HUFFMAN,
  isArithmetic,
  isExact,
  isFrame,
  jpegIn,
  QUANTIZATION,
  RESTART_INTERVAL,
  SCAN,
  segmentOf,
  SIZES,
  START,
  type Segment,
} from './jpeg-segments.ts';
import type { JpegFrame } from './jpeg-planes.ts';
import { checkSize, pixelsIn, UnreadablePicture } from './pixels.ts';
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

const damaged = (): UnreadablePicture => new UnreadablePicture('It is damaged.');

/** One JPEG of these pieces. Whoever still looks for pixels at its end comes upon the comment, which is an error. */
function joined(pieces: readonly Uint8Array[]): Uint8Array {
  return new Uint8Array(Buffer.concat([Uint8Array.of(0xff, START), ...pieces, segmentOf(COMMENT, []), Uint8Array.of(0xff, END)]));
}

const withoutStart = (bytes: Uint8Array): Uint8Array => bytes.subarray(bytes[0] === 0xff && bytes[1] === START ? 2 : 0, jpegIn(bytes).end);

/** The part of a page in `bytes`, with the tables that stand in the file for all of them. */
export function partWithTables(bytes: Uint8Array, tables: Uint8Array | undefined): Uint8Array {
  const { segments, end } = jpegIn(bytes);
  // The one who reads these fills up what is missing without a word.
  if (bytes[end + 1] !== END && segments.some(isArithmetic)) throw damaged();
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
  /** For one that loses nothing: how many bits a number has, which neighbours it goes by, and how many of its lowest bits were left out. */
  readonly exact: { readonly bits: number; readonly way: number; readonly shift: number } | undefined;
}

/** Makes a JPEG of a part of a page in an older TIFF. The part mostly has only the pixels. */
export function olderPart(file: Uint8Array, older: OlderJpeg, bytes: Uint8Array, width: number, height: number): Uint8Array {
  const { exact } = older;
  const huffman = (at: number, id: number): Uint8Array => {
    const count = file.subarray(at, at + 16).reduce((sum, codes) => sum + codes, 0);
    return segmentOf(HUFFMAN, [id, ...file.subarray(at, at + 16 + count)]);
  };
  const tables = [
    ...older.quantization.map((at, i) => segmentOf(QUANTIZATION, [i, ...file.subarray(at, at + 64)])),
    ...older.dc.map((at, i) => huffman(at, i)),
    ...older.ac.map((at, i) => huffman(at, 0x10 | i)),
    ...(older.restartInterval > 0 ? [segmentOf(RESTART_INTERVAL, [older.restartInterval >> 8, older.restartInterval & 0xff])] : []),
  ];
  const all = older.headAt === undefined ? [] : jpegIn(file.subarray(older.headAt)).segments;
  const scanAt = all.findIndex(({ marker }) => marker === SCAN);
  const head = scanAt === -1 ? all : all.slice(0, scanAt + 1);
  const own = bytes[0] === 0xff && bytes[1] !== 0 ? jpegIn(bytes).segments : [];
  // Some programs put a whole JPEG into each part.
  if (own.some(isFrame) && own.some(({ marker }) => marker === SCAN)) return joined([...tables, withoutStart(bytes)]);
  const known = [...head, ...own];
  const colours = Array.from({ length: older.samples }, (_, i) => i);
  const frame = known.findLast(isFrame)?.bytes.slice()
    ?? segmentOf(exact ? EXACT_FRAME : FRAME, [exact?.bits ?? 8, 0, 0, 0, 0, older.samples, ...colours.flatMap((i) => [i + 1, i === 0 ? older.across << 4 | older.down : 0x11, exact ? 0 : i])]);
  // What it says is the size of the whole page.
  frame.set([height >> 8, height & 0xff, width >> 8, width & 0xff], 5);
  // Two pairs of tables are for brightness and colour, three for a colour each.
  const pairs = older.dc.length || new Set(known.flatMap((segment) => codesIn(segment).map(({ id }) => id & 15))).size || 1;
  const scan = known.findLast(({ marker }) => marker === SCAN)?.bytes
    ?? segmentOf(SCAN, [older.samples, ...colours.flatMap((i) => [frame[10 + i * 3]!, Math.min(i, pairs - 1) * 0x11]), ...(exact ? [exact.way, 0, exact.shift] : [0, 63, 0])]);
  const isTable = (segment: Segment): boolean => segment.marker !== SCAN && !isFrame(segment);
  const pixels = own.length > 0 ? bytes.subarray(own.at(-1)!.end, jpegIn(bytes).end) : bytes;
  return joined([...tables, ...known.filter(isTable).map((segment) => segment.bytes), frame, scan, pixels]);
}

/** What a JPEG says of its colours itself: 0 for as they are, 1 for brightness and two differences to it, 2 for these and black. */
function adobeColours(segments: readonly Segment[]): number | undefined {
  const { bytes } = segments.findLast((segment) => segment.marker === ADOBE && Buffer.from(segment.bytes).toString('latin1', 4, 9) === 'Adobe') ?? {};
  return bytes?.[15];
}

/** Whether three colours are brightness and two differences to it, or four these and black. `colours` is what the page says they are. */
function hasBrightness(segments: readonly Segment[], frame: JpegFrame, colours: number): boolean {
  if (frame.colours.length < 3 || frame.colours.length > 4 || [LAB, ICC_LAB, ITU_LAB].includes(colours)) return false;
  const said = adobeColours(segments);
  if (said !== undefined || frame.colours.length === 4) return (said ?? 0) !== 0;
  const names = frame.colours.map(({ id }) => id).join(' ');
  // Red, green and blue go by their letters. Programs that write whatever they are given count from 0.
  return names !== '82 71 66' && !(names === '0 1 2' && colours === RGB);
}

/** Makes red, green and blue of brightness and the two differences to it, or the three inks that go with black. */
export function mixColours(numbers: Uint8Array | Uint16Array | Uint32Array, perPixel: number, bits: number): void {
  const most = 2 ** bits - 1;
  const middle = 2 ** (bits - 1);
  const inRange = (number: number): number => {
    const rounded = Math.min(most, Math.max(0, Math.round(number)));
    return perPixel === 4 ? most - rounded : rounded;
  };
  for (let i = 0; i < numbers.length; i += perPixel) {
    const light = numbers[i]!;
    const blue = numbers[i + 1]! - middle;
    const red = numbers[i + 2]! - middle;
    numbers[i] = inRange(light + 1.402 * red);
    numbers[i + 1] = inRange(light - 0.344136 * blue - 0.714136 * red);
    numbers[i + 2] = inRange(light + 1.772 * blue);
  }
}

/**
 * Reads one of those that `partWithTables` and `olderPart` make. Three colours with brightness apart become red, green and
 * blue. `colours` is what the page says they are.
 */
export async function readJpeg(Decoder: JpegDecoder, bytes: Uint8Array, colours: number): Promise<JpegSamples> {
  const { segments } = jpegIn(bytes);
  const frames = segments.filter(isFrame);
  const sizes = segments.find(({ marker }) => marker === SIZES);
  const [first] = frames;
  if (!first || !segments.some(({ marker }) => marker === SCAN)) throw damaged();
  const frame = frameIn(sizes ?? first);
  const { width, height, bits } = frame;
  const perPixel = frame.colours.length;
  // The numbers its blocks are made of have two bytes each, and stay until the pixels are made.
  checkSize(width, height, width * height * perPixel * (bits > 8 ? 4 : 3));
  if (frames.every(isExact)) return { width, height, perPixel, bits, numbers: numbersOfFrames(segments, bytes, frame), isRgb: false };
  const isBrightnessApart = hasBrightness(segments, frame, colours);
  const isRgb = perPixel === 3 && (isBrightnessApart || ![LAB, ICC_LAB, ITU_LAB].includes(colours));
  if (sizes || bits !== 8 || perPixel > 4 || (frame.isArithmetic && perPixel % 2 === 0)) {
    const numbers = numbersOfFrames(segments, bytes, frame);
    if (isBrightnessApart) mixColours(numbers, perPixel, bits);
    return { width, height, perPixel, bits, numbers, isRgb };
  }
  if (frame.isArithmetic) {
    // The reader goes by this when it stands there.
    const said = adobeColours(segments) === undefined ? [segmentOf(ADOBE, [...Buffer.from('Adobe'), 0, 100, 0, 0, 0, 0, isBrightnessApart ? 1 : 0])] : [];
    const { rgba } = await pixelsIn(joined([...said, withoutStart(bytes)]));
    return { width, height, perPixel: 4, bits, numbers: rgba, isRgb };
  }
  const decoder = new Decoder(perPixel === 3 && !isBrightnessApart ? { w: 0 } : {});
  decoder.parse(bytes);
  const numbers = decoder.getData({ width, height, forceRGB: false, isSourcePDF: true });
  return { width, height, perPixel, bits, numbers, isRgb };
}
