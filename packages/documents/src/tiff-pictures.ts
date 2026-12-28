/** Reads the parts of a TIFF that are pictures of their own, or whose compression is made for numbers of a certain kind. */
import { inflateSync, zstdDecompressSync } from 'node:zlib';
import { isJpeg2000Exact, readJpeg2000 } from './jpeg-2000.ts';
import { jpegIn, SCAN } from './jpeg-segments.ts';
import { readJpegXl } from './jpeg-xl.ts';
import { lercPart } from './lerc.ts';
import { isPhoto } from './picture-types.ts';
import { pixelsIn } from './pixels.ts';
import { BYTES_IN_LINES, logLuvPart, THREE_BYTES } from './log-luv.ts';
import { pixarLights } from './pixar-log.ts';
import { LOG_L, YCBCR } from './tiff-colours.ts';
import {
  first,
  JPEG_TABLES,
  LERC_OPTIONS,
  OLD_JPEG_AC,
  OLD_JPEG_AT,
  OLD_JPEG_DC,
  OLD_JPEG_PREDICTORS,
  OLD_JPEG_QUANTIZATION,
  OLD_JPEG_RESTART,
  OLD_JPEG_SHIFTS,
  OLD_JPEG_WAY,
  tag,
  type Page,
  type Part,
} from './tiff-entries.ts';
import { mixColours, olderPart, partWithTables, readJpeg, type JpegDecoder, type OlderJpeg } from './tiff-jpegs.ts';
import { FLOAT, type NumberKind, type PictureSamples } from './tiff-numbers.ts';

export const OLD_JPEG = 6;
/** What an older TIFF says of a JPEG that loses nothing. */
const EXACT_WAY = 14;
/** The second is that of cameras, the third one of microscopes. */
const JPEG: ReadonlySet<number> = new Set([7, 34_892, 33_007]);
/** Microscopes use the last three. In the first of these brightness is apart from the colours, whatever the page says. */
const BRIGHTNESS_APART = 33_003;
/** What libvips writes, which gives brightness and the differences to it to OpenJPEG as if they were red, green and blue. */
const WITH_LOSSES = 33_004;
const JPEG_2000: ReadonlySet<number> = new Set([34_712, BRIGHTNESS_APART, WITH_LOSSES, 33_005]);
/** The second is that of cameras. */
export const JPEG_XL: ReadonlySet<number> = new Set([50_002, 52_546]);
const WEBP: ReadonlySet<number> = new Set([50_001, 34_927]);
const LERC = 34_887;
/** How a part in LERC is compressed once more. */
const LERC_IN_DEFLATE = 1;
const LERC_IN_ZSTANDARD = 2;
const PIXAR_LOG = 32_909;
const LOG_LUV: ReadonlySet<number> = new Set([BYTES_IN_LINES, THREE_BYTES]);
/** With these each part of a page is read as a whole. */
export const PICTURES: ReadonlySet<number> = new Set([OLD_JPEG, ...JPEG, ...JPEG_2000, ...JPEG_XL, ...WEBP, LERC, PIXAR_LOG, ...LOG_LUV]);

/** Whether a part was made with losses, as photos are. */
export function isPhotoPart(compression: number, bytes: Uint8Array): boolean {
  if (WEBP.has(compression)) return isPhoto('image/webp', bytes);
  if (JPEG_2000.has(compression)) return bytes.length > 0 && !isJpeg2000Exact(bytes);
  return compression === OLD_JPEG || JPEG.has(compression) || JPEG_XL.has(compression);
}

/** The older way to put a JPEG into a TIFF. Often the whole of it stands in one piece. */
export function wholeOlderJpeg(file: Uint8Array, page: Page, parts: readonly Part[]): Uint8Array | undefined {
  for (const start of [first(page, OLD_JPEG_AT, -1), parts.length === 1 ? parts[0]!.start : -1]) {
    if (file[start] !== 0xff || file[start + 1] !== 0xd8) continue;
    const bytes = file.subarray(start);
    const { segments, end } = jpegIn(bytes);
    const pixelsAt = segments.find(({ marker }) => marker === SCAN)?.end;
    // It can also be only the head of one, with the pixels in the strips.
    if (pixelsAt !== undefined && end > pixelsAt && parts.every((part) => part.start >= start && part.start < start + end)) {
      return partWithTables(bytes, undefined);
    }
  }
  return undefined;
}

/** What a page says that its parts have in common. */
export interface PictureMeaning {
  readonly compression: number;
  readonly colours: number;
  /** How many numbers a pixel has in a part. */
  readonly perPixel: number;
  readonly kind: NumberKind;
  /** How many pixels share the numbers for the colour. */
  readonly across: number;
  readonly down: number;
}

/** What the entries of an older TIFF say about the JPEGs of all numbers, or of the ones that are apart from the others. */
function olderJpegOf(file: Uint8Array, page: Page, { perPixel, kind, across, down }: PictureMeaning, plane: number | undefined): OlderJpeg {
  const own = (id: number): readonly number[] => {
    const all = tag(page, id) ?? [];
    return plane === undefined || all.length < 2 ? all : [all[Math.min(plane, all.length - 1)]!];
  };
  const headAt = first(page, OLD_JPEG_AT, -1);
  return {
    quantization: own(OLD_JPEG_QUANTIZATION),
    dc: own(OLD_JPEG_DC),
    ac: own(OLD_JPEG_AC),
    restartInterval: first(page, OLD_JPEG_RESTART, 0),
    samples: perPixel,
    across: perPixel === 1 ? 1 : across,
    down: perPixel === 1 ? 1 : down,
    headAt: file[headAt] === 0xff && file[headAt + 1] === 0xd8 ? headAt : undefined,
    exact: first(page, OLD_JPEG_WAY, 1) === EXACT_WAY ? { bits: kind.bits, way: own(OLD_JPEG_PREDICTORS)[0] ?? 1, shift: own(OLD_JPEG_SHIFTS)[0] ?? 0 } : undefined,
  };
}

/** Reads the parts of a page, which should have so many pixels. `plane` is which number of a pixel a part has when they are apart. */
export function pictureReaderOf(
  Decoder: JpegDecoder, file: Uint8Array, page: Page, meaning: PictureMeaning,
): (part: Part, columns: number, lines: number, plane?: number) => Promise<PictureSamples> {
  const { compression, colours, perPixel, kind } = meaning;
  const tables = tag(page, JPEG_TABLES);
  return async ({ start, size }, columns, lines, plane) => {
    const bytes = file.subarray(start, start + size);
    if (WEBP.has(compression)) {
      const { rgba: numbers, width, height } = await pixelsIn(bytes);
      return { width, height, perPixel: 4, bits: 8, numbers, isRgb: true };
    }
    if (JPEG_2000.has(compression)) {
      const { isShared, wasMixed, comments, ...picture } = readJpeg2000(bytes);
      const isMixedTwice = compression === WITH_LOSSES && comments.some((comment) => comment.includes('OpenJPEG'));
      const isBrightnessApart = picture.perPixel === 3 && (isMixedTwice || (!wasMixed && (isShared || compression === BRIGHTNESS_APART || colours === YCBCR)));
      if (isBrightnessApart) mixColours(picture.numbers, 3, picture.bits);
      return { ...picture, isRgb: isBrightnessApart || (wasMixed && colours === YCBCR) };
    }
    if (JPEG_XL.has(compression)) return { ...await readJpegXl(bytes), isRgb: false };
    if (compression === LERC) {
      const way = tag(page, LERC_OPTIONS)?.[1];
      // It is never larger than its numbers are with what it says about itself, and with a bit for each that says whether it is there.
      const options = { maxOutputLength: columns * lines * perPixel * (Math.ceil(kind.bits / 8) + 1) + 1_000_000 };
      const { isFloat, ...picture } = lercPart(way === LERC_IN_DEFLATE ? inflateSync(bytes, options) : way === LERC_IN_ZSTANDARD ? zstdDecompressSync(bytes, options) : bytes, perPixel);
      return { ...picture, format: isFloat ? FLOAT : 1, isRgb: false };
    }
    if (LOG_LUV.has(compression)) {
      const isAlone = colours === LOG_L;
      const numbers = logLuvPart(bytes, { compression, isAlone, columns, lines });
      return { width: columns, height: lines, perPixel: isAlone ? 1 : 3, bits: 8, numbers, isRgb: !isAlone };
    }
    if (compression === PIXAR_LOG) {
      const numbers = pixarLights(bytes, columns * perPixel, lines, perPixel, page.isLittleEndian);
      if (kind.format === FLOAT) return { width: columns, height: lines, perPixel, bits: 32, format: FLOAT, numbers, isRgb: false };
      return { width: columns, height: lines, perPixel, bits: 16, numbers: Uint16Array.from(numbers, (light) => Math.min(65_535, light * 65_535 + 0.5)), isRgb: false };
    }
    return readJpeg(Decoder, JPEG.has(compression)
      ? partWithTables(bytes, tables && Uint8Array.from(tables))
      : olderPart(file, olderJpegOf(file, page, meaning, plane), bytes, columns, lines), colours);
  };
}
