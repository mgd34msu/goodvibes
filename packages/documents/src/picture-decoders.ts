/** Reads the pictures `Bun.Image` does not read on every system. Loaded only by the worker that does it. */
import avifWasm from '@jsquash/avif/codec/dec/avif_dec.wasm' with { type: 'file' };
import heifWasm from 'libheif-js/libheif-wasm/libheif.wasm' with { type: 'file' };
import { whatAvifSays, type AvifPieces, type AvifSaid, type PicturePart } from './avif-file.ts';
import { heicPixels } from './heif.ts';
import { partOfProgram } from './packed-files.ts';
import type { Picture, PicturePage } from './pictures.ts';
import { doesWebpMove, isOfInks, isPhoto, orientationOf } from './picture-types.ts';
import { ANY_SIZE, checkSize, KeptPixels, keptOf, ofUnknownKind, TooLargePicture, UnreadablePicture, type Pixels } from './pixels.ts';
import { byteMaker, CMYK, toRgb } from './tiff-colours.ts';
import { partWithTables, readJpeg } from './tiff-jpegs.ts';
import { tiffPages, type TiffPage } from './tiff-pages.ts';
import { turned } from './image-orientation.ts';
import { bmpPixels, iconPicture } from './windows-pictures.ts';

const JPEG_QUALITY = 90;
/** What a pixel of an AVIF takes: what its decoder notes about it, how it is stored, how it is shown, and a copy of that. */
const AVIF_BYTES = 22;
/** The decoder can have 2 GB of memory. That is always enough for a piece with so many pixels; the format allows half as many. */
const MOST_IN_ONE_PIECE = 70_000_000;

/** The checksum of two parts out of that of each. */
function adlerOfBoth(a: number, b: number, lengthOfB: number): number {
  const base = 65_521;
  const rest = lengthOfB % base;
  const low = ((a & 0xffff) + (b & 0xffff) + base - 1) % base;
  const high = (((rest * (a & 0xffff)) % base) + (a >>> 16) + (b >>> 16) + base - rest) % base;
  return ((high << 16) | low) >>> 0;
}

/** A PNG without compression, which hands the pixels to `Bun.Image`: that takes a PNG on every system, but no pixels. */
export function plainPng({ width, height, rgba }: Pixels): Uint8Array {
  const line = width * 4;
  const maxPart = 65_535;
  /** Every line begins a part. Five bytes stand before each part, and one before the pixels of a line. */
  const partsOfLine = Math.ceil((line + 1) / maxPart);
  const dataSize = 2 + height * (line + 1 + partsOfLine * 5) + 4;
  const out = Buffer.allocUnsafe(8 + (13 + 12) + (dataSize + 12) + 12);
  let at = out.write('\x89PNG\r\n\x1a\n', 'latin1');
  const chunk = (type: string, size: number, fill: () => void): void => {
    at = out.writeUInt32BE(size, at);
    const start = at;
    at += out.write(type, at, 'latin1');
    fill();
    at = out.writeUInt32BE(Bun.hash.crc32(out.subarray(start, at)), at);
  };
  chunk('IHDR', 13, () => {
    at = out.writeUInt32BE(width, at);
    at = out.writeUInt32BE(height, at);
    at += out.write('\x08\x06\0\0\0', at, 'latin1');
  });
  chunk('IDAT', dataSize, () => {
    at += out.write('\x78\x01', at, 'latin1');
    const row = Buffer.alloc(line + 1);
    let sum = 1;
    for (let y = 0; y < height; y += 1) {
      row.set(rgba.subarray(y * line, (y + 1) * line), 1);
      sum = adlerOfBoth(sum, Bun.hash.adler32(row), row.length);
      for (let from = 0; from < row.length; from += maxPart) {
        const part = row.subarray(from, from + maxPart);
        const isLast = y === height - 1 && from + maxPart >= row.length;
        at = out.writeUInt8(isLast ? 1 : 0, at);
        at = out.writeUInt16LE(part.length, at);
        at = out.writeUInt16LE(part.length ^ 0xffff, at);
        out.set(part, at);
        at += part.length;
      }
    }
    at = out.writeUInt32BE(sum, at);
  });
  chunk('IEND', 0, () => {});
  return out;
}

function isSeeThrough(rgba: Uint8Array): boolean {
  for (let i = 3; i < rgba.length; i += 4) if (rgba[i] !== 255) return true;
  return false;
}

/** The picture with no more than `maxSide` pixels a side. A photo becomes a JPEG, everything else and what one can see through a PNG. */
async function drawn(image: Bun.Image, longest: number, maxSide: number, isOfPhoto: boolean): Promise<Picture> {
  const sized = longest > maxSide ? image.resize(maxSide, maxSide, { fit: 'inside' }) : image;
  return isOfPhoto
    ? { mimeType: 'image/jpeg', bytes: await sized.jpeg({ quality: JPEG_QUALITY }).bytes() }
    : { mimeType: 'image/png', bytes: await sized.png().bytes() };
}

const pictureOf = async (pixels: Pixels, maxSide: number, isOfPhoto: boolean, orientation = 1): Promise<Picture> =>
  drawn(await turned(new Bun.Image(plainPng(pixels)), orientation), Math.max(pixels.width, pixels.height), maxSide, isOfPhoto && !isSeeThrough(pixels.rgba));

/** What `Bun.Image` takes to make a picture smaller. Of a JPEG it reads only a part of the pixels, when it is to become much smaller. */
function neededFor(type: string, width: number, height: number, maxSide: number): number {
  const longest = Math.max(width, height);
  const share = Math.min(1, maxSide / longest);
  if (type !== 'image/jpeg') return width * height * 8;
  return width * height * (4 / Math.min(8, Math.max(1, 1 / share / 1.5)) ** 2 + 12 * share ** 2);
}

async function largePicture(type: string, bytes: Uint8Array, maxSide: number, orientation: number): Promise<Picture> {
  const { width, height } = await new Bun.Image(bytes, ANY_SIZE).metadata();
  checkSize(width, height, neededFor(type, width, height, maxSide));
  return drawn(await turned(new Bun.Image(bytes, ANY_SIZE), orientation), Math.max(width, height), maxSide, isPhoto(type, bytes));
}

/** A large picture of a kind that `Bun.Image` reads by itself. Here it doesn't take the memory of the service. */
const large = (type: string) => async (bytes: Uint8Array, maxSide: number): Promise<Picture[]> =>
  // A JPEG is turned when it is read.
  [await largePicture(type, bytes, maxSide, type === 'image/jpeg' ? 1 : orientationOf(type, bytes))];

/** A JPEG in the four inks of printing. */
async function inkedJpeg(bytes: Uint8Array, maxSide: number): Promise<Picture[]> {
  const { default: UTIF } = await import('utif2');
  const { width, height, bits, numbers } = await readJpeg(UTIF.JpegDecoder, partWithTables(bytes, undefined), CMYK);
  const kept = new KeptPixels(width, height, { maxSide, otherBytes: numbers.byteLength });
  const byteOf = byteMaker({ bits, format: 1 }, false);
  for (let line = 0, at = 0; line < height; line += 1) {
    const pixels = kept.next(1);
    // In a JPEG of its own, every program writes how much of the paper an ink leaves free, and reads it so.
    for (let to = 0; to < pixels.length; to += 1, at += 1) pixels[to] = 255 - byteOf(numbers[at]!);
    toRgb(pixels, CMYK);
    for (let to = 3; to < pixels.length; to += 4) pixels[to] = 255;
    kept.add(pixels);
  }
  return [await pictureOf(kept.pixels, maxSide, true, orientationOf('image/jpeg', bytes))];
}

async function heic(bytes: Uint8Array, maxSide: number): Promise<Picture[]> {
  const { default: start } = await import('libheif-js/libheif-wasm/libheif.js');
  return [await pictureOf(heicPixels(await start({ wasmBinary: await partOfProgram(heifWasm) }), bytes, maxSide), maxSide, true)];
}

const wholeOf = ({ width, height }: Pick<Pixels, 'width' | 'height'>): PicturePart => ({ left: 0, top: 0, width, height });

/** Reads what is to be seen of a large AVIF, which is made of pieces, one row of them after the other. */
async function avifOfPieces(said: AvifSaid & { readonly pieces: AvifPieces }, decode: (file: Uint8Array) => Promise<Pixels>, maxSide: number): Promise<Pixels> {
  const { columns, pieceWidth, pieceHeight, file } = said.pieces;
  const { left, top, width, height } = said.cropped ?? wholeOf(said);
  const [right, bottom] = [left + width, top + height];
  const kept = new KeptPixels(width, height, { maxSide, otherBytes: pieceWidth * pieceHeight * AVIF_BYTES + width * pieceHeight * 4 });
  for (let row = Math.floor(top / pieceHeight); row * pieceHeight < bottom; row += 1) {
    const above = row * pieceHeight;
    const [first, end] = [Math.max(top, above), Math.min(bottom, above + pieceHeight)];
    const lines = kept.next(end - first);
    for (let column = Math.floor(left / pieceWidth); column * pieceWidth < right; column += 1) {
      const piece = await decode(file(row * columns + column));
      if (piece.width !== pieceWidth || piece.height !== pieceHeight) throw new UnreadablePicture('It is damaged.');
      const before = column * pieceWidth;
      const from = Math.max(left, before);
      const size = (Math.min(right, before + pieceWidth) - from) * 4;
      for (let y = first; y < end; y += 1) {
        const at = ((y - above) * pieceWidth + from - before) * 4;
        lines.set(piece.rgba.subarray(at, at + size), ((y - first) * width + from - left) * 4);
      }
    }
    kept.add(lines);
  }
  return kept.pixels;
}

function partOf(all: Pixels, { left, top, width, height }: PicturePart): Pixels {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const at = ((top + y) * all.width + left) * 4;
    rgba.set(all.rgba.subarray(at, at + width * 4), y * width * 4);
  }
  return { width, height, rgba };
}

async function avif(bytes: Uint8Array, maxSide: number): Promise<Picture[]> {
  const { default: decode, init } = await import('@jsquash/avif/decode.js');
  await init(await WebAssembly.compile(await partOfProgram(avifWasm)));
  const read = async (file: Uint8Array): Promise<Pixels> => {
    const picture = await decode(file.slice().buffer);
    if (!picture) throw new UnreadablePicture('It is damaged.');
    const { width, height, data } = picture;
    return { width, height, rgba: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) };
  };
  const said: AvifSaid = whatAvifSays(bytes) ?? { width: 1, height: 1, orientation: 1 };
  const { pieces } = said;
  if (pieces) return [await pictureOf(await avifOfPieces({ ...said, pieces }, read, maxSide), maxSide, true, said.orientation)];
  checkSize(said.width, said.height, said.width * said.height * AVIF_BYTES);
  const whole = await read(bytes).catch((err: unknown) => {
    if (said.width * said.height <= MOST_IN_ONE_PIECE) throw err;
    throw new UnreadablePicture(`It has ${said.width.toLocaleString('en-US')} x ${said.height.toLocaleString('en-US')} pixels in one piece, more than can be read of an AVIF.`, { cause: err });
  });
  const seen = said.cropped && whole.width === said.width && whole.height === said.height ? partOf(whole, said.cropped) : whole;
  return [await pictureOf(keptOf(seen, { maxSide }), maxSide, true, said.orientation)];
}

const reasonOf = (err: unknown): string => (err instanceof UnreadablePicture ? err.message : 'It is damaged.');

const pictureOfPage = (page: TiffPage, maxSide: number): Promise<Picture> => ('jpeg' in page
  // One that says itself how it is to be turned is turned when it is read.
  ? largePicture('image/jpeg', page.jpeg, maxSide, orientationOf('image/jpeg', page.jpeg) === 1 ? page.orientation : 1)
  : pictureOf(page.pixels, maxSide, page.isPhoto, page.orientation));

/** One page after another, since a page can be large. */
async function tiff(bytes: Uint8Array, maxSide: number): Promise<PicturePage[]> {
  const { default: UTIF } = await import('utif2');
  const made: PicturePage[] = [];
  for (const read of tiffPages(UTIF, bytes, maxSide)) {
    made.push(await read().then((page) => pictureOfPage(page, maxSide)).catch((err: unknown) => ({ problem: reasonOf(err) })));
  }
  const [first] = made;
  if (!first) throw new UnreadablePicture('There is no picture in it.');
  if (!('problem' in first)) return made;
  // macOS and Windows perhaps read it.
  const image = await new Bun.Image(bytes).png().bytes().catch(() => undefined);
  return image ? [{ mimeType: 'image/png', bytes: image }, ...made.slice(1)] : made;
}

async function icon(bytes: Uint8Array, maxSide: number): Promise<Picture[]> {
  const picture = iconPicture(bytes, maxSide);
  return ['png' in picture ? { mimeType: 'image/png', bytes: picture.png } : await pictureOf(picture, maxSide, false)];
}

/** The first picture of a WebP that moves, which `Bun.Image` does not read on every system. */
async function movingWebp(bytes: Uint8Array, maxSide: number): Promise<Picture[]> {
  const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let at = 12; at + 8 <= file.length;) {
    const size = file.readUInt32LE(at + 4);
    if (file.toString('latin1', at, at + 4) !== 'ANMF') {
      at += 8 + size + (size & 1);
      continue;
    }
    const frame = file.subarray(at + 8, at + 8 + size);
    const isLossy = frame.toString('latin1', 16, 20) === 'VP8 ';
    const head = Buffer.from('RIFF\0\0\0\0WEBPVP8X\x0a\0\0\0\0\0\0\0\0\0\0\0\0\0', 'latin1');
    head.writeUInt32LE(head.length - 8 + frame.length - 16, 4);
    head[20] = isLossy ? 0 : 0x10;
    head.set(frame.subarray(6, 12), 24);
    return large('image/webp')(Buffer.concat([head, frame.subarray(16)]), maxSide);
  }
  throw new UnreadablePicture('It is damaged.');
}

const DECODERS: Readonly<Record<string, (bytes: Uint8Array, maxSide: number) => Promise<PicturePage[]>>> = {
  'image/png': large('image/png'),
  'image/jpeg': (bytes, maxSide) => (isOfInks('image/jpeg', bytes) ? inkedJpeg : large('image/jpeg'))(bytes, maxSide),
  'image/gif': large('image/gif'),
  'image/heic': heic,
  'image/avif': avif,
  'image/tiff': tiff,
  'image/x-icon': icon,
  'image/bmp': async (bytes, maxSide) => [await pictureOf(bmpPixels(bytes, maxSide), maxSide, false)],
  'image/webp': async (bytes, maxSide) => (doesWebpMove(bytes) ? movingWebp : large('image/webp'))(bytes, maxSide),
};

/**
 * The pictures in a file, as PNG or JPEG: more than one when it has pages, with the reason in the place of one that can't be
 * read. None has more than `maxSide` pixels a side.
 */
export async function decodePictures(mimeType: string, bytes: Uint8Array, maxSide: number): Promise<PicturePage[]> {
  try {
    const decode = DECODERS[mimeType];
    if (!decode) throw ofUnknownKind();
    return await decode(bytes, maxSide);
  } catch (err) {
    if (err instanceof TooLargePicture) throw err;
    // macOS and Windows read some kinds themselves.
    const image = await new Bun.Image(bytes).png().bytes().catch(() => undefined);
    if (image) return [{ mimeType: 'image/png', bytes: image }];
    throw err instanceof UnreadablePicture ? err : new UnreadablePicture('It is damaged.', { cause: err });
  }
}
