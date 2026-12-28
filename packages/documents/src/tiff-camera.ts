/**
 * Finds the picture in a raw file of a camera. Besides what the cells of the camera saw, such a file mostly holds copies of the
 * finished picture, in some of them only a small one for lists.
 */
import { frameIn, isFrame, jpegIn } from './jpeg-segments.ts';
import type { Pixels } from './pixels.ts';
import { BLACK_IS_ZERO, coloursOf, RGB, YCBCR } from './tiff-colours.ts';
import { COMPRESSION, first, HEIGHT, JPEG_TABLES, KIND, ORIENTATION, partsOf, SAMPLES, tag, TILE_WIDTH, WIDTH, type Page, type Pages } from './tiff-entries.ts';
import { partWithTables } from './tiff-jpegs.ts';
import { meaningOf, whyUnknown } from './tiff-meaning.ts';
import { OLD_JPEG, wholeOlderJpeg } from './tiff-pictures.ts';
import { developed, isRaw, saysColours, sizeOfRaw } from './tiff-raw.ts';
import type { Utif } from './tiff-unpack.ts';

const NEW_JPEG = 7;
/** What a page is besides a picture: a smaller copy of another one, or the mask for it. */
const COPY = 1;
const MASK = 4;
/** The finished pictures. The others are what programs want to know of them, such as how far away everything is. */
const FINISHED: ReadonlySet<number> = new Set([BLACK_IS_ZERO, RGB, YCBCR]);
/** A copy with fewer pixels a side is only for lists. */
const LEAST_SIDE = 1_000;

/** A copy of the finished picture. */
interface Finished {
  readonly page: Page;
  readonly longest: number;
  /** The file it is, when it is one. */
  readonly jpeg: Uint8Array | undefined;
}

/** What is shown: the pixels, or a JPEG as it stands in the file. */
export type CameraPicture = ({ readonly pixels: Pixels; readonly isPhoto: true } | { readonly jpeg: Uint8Array }) & { readonly orientation: number };

/** The JPEG a page is, when it is one of the usual kind. */
function jpegOf(file: Uint8Array, page: Page): { readonly jpeg: Uint8Array; readonly longest: number } | undefined {
  const parts = partsOf(page, tag(page, TILE_WIDTH) !== undefined, file.length);
  const [part] = parts;
  const isOne = part !== undefined && parts.length === 1 && [OLD_JPEG, NEW_JPEG].includes(first(page, COMPRESSION, 0)) && file[part.start] === 0xff && file[part.start + 1] === 0xd8;
  const tables = tag(page, JPEG_TABLES);
  const jpeg = wholeOlderJpeg(file, page, parts) ?? (isOne ? partWithTables(file.subarray(part.start, part.start + part.size), tables && Uint8Array.from(tables)) : undefined);
  const frames = jpeg ? jpegIn(jpeg).segments.filter(isFrame) : [];
  const [frame] = frames;
  if (!jpeg || !frame || frames.length > 1 || frame.marker > 0xc2) return undefined;
  const { width, height, bits, colours } = frameIn(frame);
  return bits === 8 && (colours.length === 1 || colours.length === 3) ? { jpeg, longest: Math.max(width, height) } : undefined;
}

function finishedOf(file: Uint8Array, page: Page): readonly Finished[] {
  if (isRaw(page) || (first(page, KIND, 0) & MASK) !== 0) return [];
  const found = jpegOf(file, page);
  if (found) return [{ page, ...found }];
  const isWhole = tag(page, WIDTH) !== undefined && tag(page, HEIGHT) !== undefined && tag(page, SAMPLES) !== undefined && partsOf(page, tag(page, TILE_WIDTH) !== undefined, file.length).length > 0;
  if (!isWhole || !FINISHED.has(coloursOf(page)) || whyUnknown(meaningOf(page)) !== undefined) return [];
  return [{ page, longest: Math.max(first(page, WIDTH, 0), first(page, HEIGHT, 0)), jpeg: undefined }];
}

/** Canon writes its letters behind the start, and says nowhere else what the page with the cells is. */
const isOfCanon = (file: Uint8Array): boolean => file[8] === 0x43 && file[9] === 0x52;
/** Who made the camera, and that it is a raw file of the kind that is the same for all of them. */
const OF_CAMERAS = [271, 50_706] as const;

/**
 * Reads the picture of a raw file, when it is one. `read` reads a page as it is. What the camera has finished is taken when it
 * is as large as is asked, and when nothing says how the cells see colours; else the picture is made of these.
 */
export function cameraPicture(utif: Utif, file: Uint8Array<ArrayBuffer>, { pages, subPages }: Pages, maxSide: number, read: (page: Page) => Promise<Pixels>): (() => Promise<CameraPicture>) | undefined {
  const all = pages.flatMap((page) => [page, ...subPages(page)]);
  const raws = all.filter(isRaw).sort((a, b) => (first(a, KIND, 0) & COPY) - (first(b, KIND, 0) & COPY) || sizeOfRaw(b).width - sizeOfRaw(a).width);
  const [raw] = raws;
  const [main] = pages;
  const isOfCamera = isOfCanon(file) || (raw !== undefined && pages.some((page) => OF_CAMERAS.some((id) => tag(page, id))));
  // Else its pages are read one by one, since they can be of different pictures.
  if (!main || (!isOfCamera && pages.some((page) => tag(page, WIDTH)))) return undefined;
  const largestCopy = (): Finished | undefined => all.flatMap((page) => finishedOf(file, page)).sort((a, b) => b.longest - a.longest)[0];
  const orientation = first(main, ORIENTATION, raw ? first(raw, ORIENTATION, 1) : 1);
  const ofCopy = async ({ page, jpeg }: Finished): Promise<CameraPicture> => (jpeg ? { jpeg, orientation } : { pixels: await read(page), isPhoto: true, orientation });
  if (!raw) {
    const copy = largestCopy();
    return copy && (() => ofCopy(copy));
  }
  return async () => {
    const copy = largestCopy();
    const { width, height } = sizeOfRaw(raw);
    if (copy && copy.longest >= (saysColours(raw, main) ? Math.min(maxSide, Math.max(width, height)) : LEAST_SIDE)) return ofCopy(copy);
    try {
      return { pixels: await developed(utif, file, raw, main, maxSide), isPhoto: true, orientation };
    } catch (err) {
      if (!copy) throw err;
      return ofCopy(copy);
    }
  };
}
