/** Reads what a TIFF says about its pages: for each a list of entries, with numbers in them or the place where those stand. */
import { UnreadablePicture } from './pixels.ts';

/** Where the entries of a page stand in the file. */
export interface Page {
  readonly view: DataView;
  readonly isLittleEndian: boolean;
  /** Whether it is of the kind for files of more than 4 GB, in which places and counts have eight bytes. */
  readonly isBig: boolean;
  readonly start: number;
  readonly count: number;
}

/** The numbers the format has for what is used here. */
export const KIND = 254;
export const WIDTH = 256;
export const HEIGHT = 257;
export const BITS = 258;
export const COMPRESSION = 259;
export const COLOURS = 262;
export const FILL_ORDER = 266;
export const STRIPS = 273;
export const ORIENTATION = 274;
export const SAMPLES = 277;
export const ROWS_PER_STRIP = 278;
export const STRIP_SIZES = 279;
export const PLANES = 284;
export const FAX_OPTIONS = 292;
export const PREDICTOR = 317;
export const PALETTE = 320;
export const TILE_WIDTH = 322;
export const TILE_HEIGHT = 323;
const TILES = 324;
const TILE_SIZES = 325;
const SUB_PAGES = 330;
export const INKS = 332;
export const INK_NAMES = 333;
export const INK_COUNT = 334;
export const EXTRA_SAMPLES = 338;
export const SAMPLE_FORMAT = 339;
export const INDEXED = 346;
export const JPEG_TABLES = 347;
export const DECODE = 433;
export const OLD_JPEG_WAY = 512;
export const OLD_JPEG_AT = 513;
export const OLD_JPEG_SIZE = 514;
export const OLD_JPEG_RESTART = 515;
export const OLD_JPEG_PREDICTORS = 517;
export const OLD_JPEG_SHIFTS = 518;
export const OLD_JPEG_QUANTIZATION = 519;
export const OLD_JPEG_DC = 520;
export const OLD_JPEG_AC = 521;
export const SUBSAMPLING = 530;
export const LERC_OPTIONS = 50_674;

type Reader = 'getUint8' | 'getUint16' | 'getUint32' | 'getBigUint64' | 'getInt8' | 'getInt16' | 'getInt32' | 'getFloat32' | 'getFloat64';

/** How many bytes a number of each kind of entry takes, and how it is read. A text comes as its bytes. */
const KINDS: Readonly<Record<number, readonly [number, Reader]>> = {
  1: [1, 'getUint8'], 2: [1, 'getUint8'], 3: [2, 'getUint16'], 4: [4, 'getUint32'], 5: [4, 'getUint32'], 6: [1, 'getInt8'], 7: [1, 'getUint8'], 8: [2, 'getInt16'],
  9: [4, 'getInt32'], 10: [4, 'getInt32'], 11: [4, 'getFloat32'], 12: [8, 'getFloat64'], 13: [4, 'getUint32'], 16: [8, 'getBigUint64'], 18: [8, 'getBigUint64'],
};
/** The kinds that hold fractions: two numbers each, of which the second divides the first. */
const FRACTIONS: ReadonlySet<number> = new Set([5, 10]);

/** How many bytes each takes: the count of a page's entries, an entry, and what it holds. */
const SMALL = { count: 2, entry: 12, value: 4 } as const;
const BIG = { count: 8, entry: 20, value: 8 } as const;

const isBigTiff = (view: DataView, isLittleEndian: boolean): boolean => view.getUint16(2, isLittleEndian) === 43;

/**
 * Goes through the pages, each named once: a damaged file can lead back to one that has been there. Their entries never lie
 * over one another. Where they do, a small file can name so many that they are never read to the end, so it ends once they are
 * larger together than the file.
 */
class PagesOnce {
  private readonly seen = new Set<number>();
  private left: number;

  constructor(private readonly view: DataView, private readonly isLittleEndian: boolean, private readonly isBig: boolean) {
    this.left = view.byteLength;
  }

  placeAt(at: number): number {
    return this.isBig ? Number(this.view.getBigUint64(at, this.isLittleEndian)) : this.view.getUint32(at, this.isLittleEndian);
  }

  /** The page at a place and those that follow it. */
  from(place: number): readonly Page[] {
    const { view, isLittleEndian, isBig } = this;
    const size = isBig ? BIG : SMALL;
    const pages: Page[] = [];
    for (let at = place; at !== 0 && at + size.count <= view.byteLength && this.left > 0 && !this.seen.has(at);) {
      this.seen.add(at);
      const start = at + size.count;
      const count = isBig ? Number(view.getBigUint64(at, isLittleEndian)) : view.getUint16(at, isLittleEndian);
      pages.push({ view, isLittleEndian, isBig, start, count });
      const end = start + count * size.entry;
      this.left -= end + size.value - at;
      at = end + size.value <= view.byteLength ? this.placeAt(end) : 0;
    }
    return pages;
  }
}

export interface Pages {
  /** Those that follow one another. */
  readonly pages: readonly Page[];
  /** Those that belong to one of them, such as the picture of a camera behind a small copy of it. Can be asked once for each. */
  subPages(page: Page): readonly Page[];
}

export function pagesIn(view: DataView): Pages {
  const isLittleEndian = view.getUint8(0) === 0x49;
  const isBig = isBigTiff(view, isLittleEndian);
  if (isBig && view.getUint16(4, isLittleEndian) !== 8) throw new UnreadablePicture('It is damaged.');
  const once = new PagesOnce(view, isLittleEndian, isBig);
  return {
    pages: once.from(once.placeAt(isBig ? 8 : 4)),
    subPages: (page) => (tag(page, SUB_PAGES) ?? []).flatMap((place) => once.from(place)),
  };
}

/** The numbers of an entry, as far as the file has them: it can say that there are billions. */
export function tag({ view, isLittleEndian, isBig, start, count }: Page, id: number): readonly number[] | undefined {
  const { entry, value } = isBig ? BIG : SMALL;
  for (let at = start; at < start + count * entry && at + entry <= view.byteLength; at += entry) {
    if (view.getUint16(at, isLittleEndian) !== id) continue;
    const kind = view.getUint16(at + 2, isLittleEndian);
    const isFraction = FRACTIONS.has(kind);
    const [size, read] = KINDS[kind] ?? [];
    if (!size || !read) return undefined;
    const claimed = (isBig ? Number(view.getBigUint64(at + 4, isLittleEndian)) : view.getUint32(at + 4, isLittleEndian)) * (isFraction ? 2 : 1);
    const valueAt = at + entry - value;
    const from = claimed * size <= value ? valueAt : isBig ? Number(view.getBigUint64(valueAt, isLittleEndian)) : view.getUint32(valueAt, isLittleEndian);
    const length = Math.min(claimed, Math.floor((view.byteLength - from) / size));
    if (length <= 0) return undefined;
    const numbers = Array.from({ length }, (_, i) => Number(view[read](from + i * size, isLittleEndian)));
    return isFraction ? Array.from({ length: length >> 1 }, (_, i) => numbers[i * 2]! / numbers[i * 2 + 1]!) : numbers;
  }
  return undefined;
}

export const first = (page: Page, id: number, otherwise: number): number => tag(page, id)?.[0] ?? otherwise;

export interface Part {
  readonly start: number;
  /** As far as the file has it. */
  readonly size: number;
  readonly isCut: boolean;
}

/** Where the strips or tiles of a page stand in the file. */
export function partsOf(page: Page, isTiled: boolean, fileSize: number): readonly Part[] {
  const starts = tag(page, isTiled ? TILES : STRIPS) ?? [];
  const sizes = tag(page, isTiled ? TILE_SIZES : STRIP_SIZES);
  return starts.map((start, i) => {
    const next = starts[i + 1] ?? 0;
    // Old programs left the sizes out.
    const size = sizes?.[i] ?? (next > start ? next : fileSize) - start;
    return { start, size: Math.max(0, Math.min(size, fileSize - start)), isCut: start + size > fileSize };
  });
}
