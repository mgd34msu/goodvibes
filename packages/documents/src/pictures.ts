/** Tells the kind of a picture, and makes a PNG or JPEG of one that is not taken as it is. */
import { inMediaWorker } from './media-worker.ts';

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

const latin1 = (bytes: Uint8Array, start: number, end: number): string =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1', start, end);

/** What a file in the format of MP4 says it is, for the kinds that hold pictures. */
function isoType(bytes: Buffer): string | undefined {
  if (bytes.toString('latin1', 4, 8) !== 'ftyp') return undefined;
  const brands = bytes.toString('latin1', 8, Math.min(bytes.length, bytes.readUInt32BE(0), 128)).match(/.{4}/gs) ?? [];
  if (brands.some((brand) => brand === 'avif' || brand === 'avis')) return 'image/avif';
  return brands.some((brand) => /^(?:hei[cxms]|hev[cx]|mif1|msf1)$/.test(brand)) ? 'image/heic' : undefined;
}

/** The kind of picture the first bytes of a file say it is; `undefined` for anything else. */
export function pictureTypeOf(file: Uint8Array): string | undefined {
  const bytes = Buffer.from(file.buffer, file.byteOffset, Math.min(file.byteLength, 128));
  if (bytes.length < 16) return undefined;
  const start = bytes.toString('latin1', 0, 12);
  if (start.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (start.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (start.startsWith('GIF87a') || start.startsWith('GIF89a')) return 'image/gif';
  if (start.startsWith('RIFF') && start.endsWith('WEBP')) return 'image/webp';
  if (start.startsWith('II*\0') || start.startsWith('MM\0*')) return 'image/tiff';
  // A text can begin with these letters; the size of the head after them cannot be one.
  if (start.startsWith('BM') && bytes.length >= 18 && [12, 40, 52, 56, 64, 108, 124].includes(bytes.readUInt32LE(14))) return 'image/bmp';
  if (start.startsWith('\0\0\x01\0') && bytes.readUInt16LE(4) > 0 && bytes[9] === 0) return 'image/x-icon';
  return isoType(bytes);
}

/** The kinds of picture nearly every model reads, and the programs that hand them on. */
export const COMMON_PICTURES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** The same for PDFs too: what a model is to look at. */
export function mediaTypeOf(file: Uint8Array): string | undefined {
  return latin1(file, 0, 5) === '%PDF-' ? 'application/pdf' : pictureTypeOf(file);
}

/** Whether a picture was made with losses and has nothing to see through. */
function isPhoto(type: string, bytes: Uint8Array): boolean {
  return type === 'image/jpeg' || (type === 'image/webp' && latin1(bytes, 12, 16) === 'VP8 ');
}

const doesMove = (webp: Uint8Array): boolean => latin1(webp, 12, 16) === 'VP8X' && ((webp[20] ?? 0) & 2) !== 0;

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
    const picture = await (isPhoto(type, bytes) ? jpeg : png)(new Bun.Image(bytes)).catch(() => undefined);
    if (picture) return [picture];
  }
  return inMediaWorker('pictures', { mimeType: type ?? '', bytes }, signal);
}

/** The picture as large as the limits let it be. */
async function within(picture: Picture, limits: PictureLimits): Promise<Picture> {
  const { maxSide = Infinity, maxBytes = Infinity, isDrawnAnew = false } = limits;
  if (!isDrawnAnew && maxSide === Infinity && picture.bytes.length <= maxBytes) return picture;
  const { width, height } = await new Bun.Image(picture.bytes).metadata();
  const longest = Math.max(width, height);
  let side = Math.min(longest, maxSide);
  if (!isDrawnAnew && side === longest && picture.bytes.length <= maxBytes) return picture;
  const drawnAs = (draw: typeof png): Promise<Picture> =>
    draw(new Bun.Image(picture.bytes).resize(side, side, { fit: 'inside', withoutEnlargement: true }));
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
    || (type === 'image/webp' && alsoTakes.includes(type) && (!doesMove(bytes) || alsoTakes.includes('image/gif')));
  const pictures = isTaken ? [{ mimeType: type, bytes }] : await converted(type, bytes, signal);
  return Promise.all(pictures.map((picture) => within(picture, limits).catch(() => {
    if (limits.isDrawnAnew) throw new Error('It is damaged.');
    // The provider may still read it.
    return picture;
  })));
}
