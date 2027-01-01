/** Makes a PNG or JPEG of a picture that is not taken as it is, or that lies on its side. */
import { inMediaWorker } from './media-worker.ts';
import { isLost, namedPages, type LostPage } from './pages.ts';
import { doesWebpMove, isOfInks, isPhoto, orientationOf, pictureTypeOf } from './picture-types.ts';
import { ANY_SIZE, MOST_KEPT } from './pixels.ts';
import { turned } from './image-orientation.ts';

export { COMMON_PICTURES, mediaTypeOf, orientationOf, pictureTypeOf } from './picture-types.ts';

export interface Picture {
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}

/** A page of a file that has several, or why it can't be shown. */
export type PicturePage = Picture | LostPage;

export interface PictureLimits {
  /** What can stay as it is beside PNG and JPEG. Without GIF, no picture that moves is taken. */
  readonly alsoTakes?: readonly ('image/webp' | 'image/gif')[] | undefined;
  /** The most pixels a side can have. */
  readonly maxSide?: number | undefined;
  readonly maxBytes?: number | undefined;
  /** Whether it is drawn anew even when it is within the limits, which leaves out what is odd about the file. */
  readonly isDrawnAnew?: boolean | undefined;
}

/** Whether the head of a PNG lets one see through some of it. */
function isSeeThrough({ mimeType, bytes }: Picture): boolean {
  const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const colours = file[25];
  return mimeType !== 'image/png' || (colours !== 0 && colours !== 2) || file.subarray(0, file.indexOf('IDAT')).includes('tRNS');
}

const png = async (image: Bun.Image): Promise<Picture> => ({ mimeType: 'image/png', bytes: await image.png().bytes() });
const jpeg = async (image: Bun.Image): Promise<Picture> => ({ mimeType: 'image/jpeg', bytes: await image.jpeg({ quality: 90 }).bytes() });

/** How large a picture is that `Bun.Image` reads. A large one is read in the process for pictures, not in the memory of the service. */
async function sizeOf(bytes: Uint8Array): Promise<{ readonly longest: number; readonly pixels: number; readonly isLarge: boolean }> {
  const { width, height } = await new Bun.Image(bytes, ANY_SIZE).metadata();
  return { longest: Math.max(width, height), pixels: width * height, isLarge: width * height > MOST_KEPT };
}

async function converted(type: string | undefined, bytes: Uint8Array, { maxSide = Infinity }: PictureLimits, signal?: AbortSignal): Promise<readonly PicturePage[]> {
  if (type === 'image/webp' || type === 'image/gif' || type === 'image/bmp') {
    const size = await sizeOf(bytes).catch(() => undefined);
    const picture = size && !size.isLarge
      ? await turned(new Bun.Image(bytes), orientationOf(type, bytes))
        .then((image) => (size.longest > maxSide ? image.resize(maxSide, maxSide, { fit: 'inside' }) : image))
        .then(isPhoto(type, bytes) ? jpeg : png)
        .catch(() => undefined)
      : undefined;
    if (picture) return [picture];
  }
  return inMediaWorker('pictures', { mimeType: type ?? '', bytes, maxSide }, signal);
}

/** The picture upright, and as large as the limits let it be. */
async function within(picture: Picture, limits: PictureLimits, signal: AbortSignal | undefined): Promise<PicturePage> {
  const { maxSide = Infinity, maxBytes = Infinity } = limits;
  const orientation = orientationOf(picture.mimeType, picture.bytes);
  const isDrawnAnew = limits.isDrawnAnew || orientation !== 1;
  if (!isDrawnAnew && maxSide === Infinity && picture.bytes.length <= maxBytes) return picture;
  const { longest, pixels, isLarge } = await sizeOf(picture.bytes);
  let side = Math.min(longest, maxSide);
  if (!isDrawnAnew && side === longest && picture.bytes.length <= maxBytes) return picture;
  if (isLarge || isOfInks(picture.mimeType, picture.bytes)) {
    const most = Math.min(side, Math.floor(longest * Math.sqrt(MOST_KEPT / pixels)));
    try {
      const [smaller] = await inMediaWorker('pictures', { ...picture, maxSide: most }, signal);
      return !smaller || isLost(smaller) ? smaller ?? { problem: 'It is damaged.' } : within(smaller, limits, signal);
    } catch (err) {
      signal?.throwIfAborted();
      if (!isLarge) throw err;
      // No provider takes one that is so large.
      return { problem: err instanceof Error ? err.message : String(err) };
    }
  }
  const drawnAs = async (draw: typeof png): Promise<Picture> => {
    // A JPEG is turned when it is read.
    const image = await turned(new Bun.Image(picture.bytes), picture.mimeType === 'image/jpeg' ? 1 : orientation);
    return draw(image.resize(side, side, { fit: 'inside', withoutEnlargement: true }));
  };
  const draw = isPhoto(picture.mimeType, picture.bytes) || (picture.bytes.length > maxBytes && !isSeeThrough(picture)) ? jpeg : png;
  let smaller = await drawnAs(draw);
  while (smaller.bytes.length > maxBytes && side > 64) {
    side = Math.floor(side * Math.min(0.9, Math.sqrt(maxBytes / smaller.bytes.length)));
    smaller = await drawnAs(draw);
  }
  return smaller;
}

export interface EncodedPicture {
  readonly mimeType: string;
  readonly dataBase64: string;
}

/** Like `picturesWithin`, for a picture in base64. */
export async function encodedPictures(dataBase64: string, limits: PictureLimits, signal?: AbortSignal): Promise<ReadonlyArray<EncodedPicture | LostPage>> {
  const bytes = Buffer.from(dataBase64, 'base64');
  const pictures = await picturesWithin(bytes, limits, signal);
  return pictures.map((picture) => (isLost(picture) ? picture : {
    mimeType: picture.mimeType,
    dataBase64: picture.bytes === bytes ? dataBase64 : Buffer.from(picture.bytes).toString('base64'),
  }));
}

/** Why there is nothing to show. */
function problemOf(lost: readonly LostPage[]): string {
  const problems = [...new Set(lost.map(({ problem }) => problem))];
  if (problems.length <= 1) return problems[0] ?? 'There is no picture in it.';
  return problems.map((problem) => {
    const pages = namedPages(lost.flatMap((page, i) => (page.problem === problem ? [i + 1] : [])));
    return `P${pages.slice(1)}: ${problem}`;
  }).join(' ');
}

/**
 * The picture in a kind and size that is taken: more than one when the file has pages, with the reason in the place of a
 * page that can't be shown. Fails when none can.
 */
export async function picturesWithin(bytes: Uint8Array, limits: PictureLimits, signal?: AbortSignal): Promise<readonly PicturePage[]> {
  const type = pictureTypeOf(bytes);
  const alsoTakes = limits.isDrawnAnew ? [] : limits.alsoTakes ?? [];
  const isTaken = type === 'image/png' || type === 'image/jpeg'
    || (type === 'image/gif' && alsoTakes.includes(type))
    || (type === 'image/webp' && alsoTakes.includes(type) && (!doesWebpMove(bytes) || alsoTakes.includes('image/gif')));
  const pictures = isTaken ? [{ mimeType: type, bytes }] : await converted(type, bytes, limits, signal);
  const pages = await Promise.all(pictures.map((picture): PicturePage | Promise<PicturePage> => (isLost(picture) ? picture
    // The provider may still read it.
    : within(picture, limits, signal).catch(() => (limits.isDrawnAnew ? { problem: 'It is damaged.' } : picture)))));
  signal?.throwIfAborted();
  const lost = pages.filter(isLost);
  if (lost.length === pages.length) throw new Error(problemOf(lost));
  return pages;
}
