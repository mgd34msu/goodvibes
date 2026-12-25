/** Makes a PNG or JPEG of a picture that is not taken as it is, or that lies on its side. */
import { inMediaWorker } from './media-worker.ts';
import { doesWebpMove, isPhoto, orientationOf, pictureTypeOf } from './picture-types.ts';
import { turned } from './turned-pictures.ts';

export { COMMON_PICTURES, mediaTypeOf, orientationOf, pictureTypeOf } from './picture-types.ts';

export interface Picture {
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}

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

async function converted(type: string | undefined, bytes: Uint8Array, signal?: AbortSignal): Promise<readonly Picture[]> {
  if (type === 'image/webp' || type === 'image/gif' || type === 'image/bmp') {
    const picture = await turned(new Bun.Image(bytes), orientationOf(type, bytes)).then(isPhoto(type, bytes) ? jpeg : png).catch(() => undefined);
    if (picture) return [picture];
  }
  return inMediaWorker('pictures', { mimeType: type ?? '', bytes }, signal);
}

/** The picture upright, and as large as the limits let it be. */
async function within(picture: Picture, limits: PictureLimits): Promise<Picture> {
  const { maxSide = Infinity, maxBytes = Infinity } = limits;
  const orientation = orientationOf(picture.mimeType, picture.bytes);
  const isDrawnAnew = limits.isDrawnAnew || orientation !== 1;
  if (!isDrawnAnew && maxSide === Infinity && picture.bytes.length <= maxBytes) return picture;
  const { width, height } = await new Bun.Image(picture.bytes).metadata();
  const longest = Math.max(width, height);
  let side = Math.min(longest, maxSide);
  if (!isDrawnAnew && side === longest && picture.bytes.length <= maxBytes) return picture;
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
export async function encodedPictures(dataBase64: string, limits: PictureLimits, signal?: AbortSignal): Promise<readonly EncodedPicture[]> {
  const bytes = Buffer.from(dataBase64, 'base64');
  const pictures = await picturesWithin(bytes, limits, signal);
  return pictures.map((picture) => ({
    mimeType: picture.mimeType,
    dataBase64: picture.bytes === bytes ? dataBase64 : Buffer.from(picture.bytes).toString('base64'),
  }));
}

/** The picture in a kind and size that is taken: more than one when the file has pages. Fails when it cannot be read. */
export async function picturesWithin(bytes: Uint8Array, limits: PictureLimits, signal?: AbortSignal): Promise<readonly Picture[]> {
  const type = pictureTypeOf(bytes);
  const alsoTakes = limits.isDrawnAnew ? [] : limits.alsoTakes ?? [];
  const isTaken = type === 'image/png' || type === 'image/jpeg'
    || (type === 'image/gif' && alsoTakes.includes(type))
    || (type === 'image/webp' && alsoTakes.includes(type) && (!doesWebpMove(bytes) || alsoTakes.includes('image/gif')));
  const pictures = isTaken ? [{ mimeType: type, bytes }] : await converted(type, bytes, signal);
  return Promise.all(pictures.map((picture) => within(picture, limits).catch(() => {
    if (limits.isDrawnAnew) throw new Error('It is damaged.');
    // The provider may still read it.
    return picture;
  })));
}
