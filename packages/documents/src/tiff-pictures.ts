/** Reads the parts of a TIFF that are pictures of their own, or whose compression is made for numbers of a certain kind. */
import { jpegIn, SCAN } from './jpeg-segments.ts';
import { isPhoto } from './picture-types.ts';
import { pixelsIn } from './pixels.ts';
import { BYTES_IN_LINES, logLuvPart, THREE_BYTES } from './log-luv.ts';
import { pixarLights } from './pixar-log.ts';
import { LOG_L } from './tiff-colours.ts';
import {
  first,
  JPEG_TABLES,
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
import { olderPart, partWithTables, readJpeg, type JpegDecoder, type OlderJpeg } from './tiff-jpegs.ts';
import { FLOAT, type NumberKind, type PictureSamples } from './tiff-numbers.ts';

export const OLD_JPEG = 6;
/** What an older TIFF says of a JPEG that loses nothing. */
const EXACT_WAY = 14;
/** The second is that of cameras. */
const JPEG: ReadonlySet<number> = new Set([7, 34_892]);
const WEBP: ReadonlySet<number> = new Set([50_001, 34_927]);
const PIXAR_LOG = 32_909;
const LOG_LUV: ReadonlySet<number> = new Set([BYTES_IN_LINES, THREE_BYTES]);
/** With these each part of a page is read as a whole. */
export const PICTURES: ReadonlySet<number> = new Set([OLD_JPEG, ...JPEG, ...WEBP, PIXAR_LOG, ...LOG_LUV]);

/** Whether a part was made with losses, as photos are. */
export const isPhotoPart = (compression: number, bytes: Uint8Array): boolean =>
  (WEBP.has(compression) ? isPhoto('image/webp', bytes) : compression === OLD_JPEG || JPEG.has(compression));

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
