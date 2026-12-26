/** Reads the pictures `Bun.Image` does not read on every system. Loaded only by the worker that does it. */
import avifWasm from '@jsquash/avif/codec/dec/avif_dec.wasm' with { type: 'file' };
import heifWasm from 'libheif-js/libheif-wasm/libheif.wasm' with { type: 'file' };
import { avifOrientation } from './avif-orientation.ts';
import { partOfProgram } from './packed-files.ts';
import type { Picture, PicturePage } from './pictures.ts';
import { latin1 } from './picture-types.ts';
import { checkSize, ofUnknownKind, UnreadablePicture, type Pixels } from './pixels.ts';
import { tiffPages } from './tiff-pages.ts';
import { turned } from './turned-pictures.ts';
import { bmpPixels, iconPicture } from './windows-pictures.ts';

const JPEG_QUALITY = 90;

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

/** A photo becomes a JPEG, everything else and what one can see through a PNG. */
async function pictureOf(pixels: Pixels, isPhoto: boolean, orientation = 1): Promise<Picture> {
  const image = await turned(new Bun.Image(plainPng(pixels)), orientation);
  return isPhoto && !isSeeThrough(pixels.rgba)
    ? { mimeType: 'image/jpeg', bytes: await image.jpeg({ quality: JPEG_QUALITY }).bytes() }
    : { mimeType: 'image/png', bytes: await image.png().bytes() };
}

/** Says that a HEIF holds H.264, H.266, a JPEG, JPEG 2000 or bare pixels: a phone writes H.265. */
const OTHER_HEIF = /infe.{8,10}(?:avc1|vvc1|jpeg|j2k1|unci)/s;

async function heic(bytes: Uint8Array): Promise<Picture[]> {
  const { default: start } = await import('libheif-js/libheif-wasm/libheif.js');
  const { HeifDecoder } = await start({ wasmBinary: await partOfProgram(heifWasm) });
  const images = new HeifDecoder().decode(bytes);
  const image = images.find((one) => one.is_primary()) ?? images[0];
  if (!image) throw new UnreadablePicture('There is no picture in it.');
  const width = image.get_width();
  const height = image.get_height();
  checkSize(width, height);
  const shown = await new Promise<Uint8ClampedArray>((resolve, reject) => {
    image.display({ data: new Uint8ClampedArray(width * height * 4), width, height }, (done) => {
      if (done) resolve(done.data);
      else reject(OTHER_HEIF.test(latin1(bytes, 0, 4_096)) ? ofUnknownKind() : new UnreadablePicture('It is damaged.'));
    });
  });
  return [await pictureOf({ width, height, rgba: new Uint8Array(shown.buffer) }, true)];
}

async function avif(bytes: Uint8Array): Promise<Picture[]> {
  const { default: decode, init } = await import('@jsquash/avif/decode.js');
  await init(await WebAssembly.compile(await partOfProgram(avifWasm)));
  const image = await decode(bytes.slice().buffer);
  if (!image) throw new UnreadablePicture('It is damaged.');
  const { width, height, data } = image;
  checkSize(width, height);
  return [await pictureOf({ width, height, rgba: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) }, true, avifOrientation(bytes))];
}

const reasonOf = (err: unknown): string => (err instanceof UnreadablePicture ? err.message : 'It is damaged.');

/** One page after another, since a page can be large. */
async function tiff(bytes: Uint8Array): Promise<PicturePage[]> {
  const { default: UTIF } = await import('utif2');
  const made: PicturePage[] = [];
  for (const read of tiffPages(UTIF, bytes)) {
    made.push(await read().then(({ pixels, isPhoto, orientation }) => pictureOf(pixels, isPhoto, orientation)).catch((err: unknown) => ({ problem: reasonOf(err) })));
  }
  const [first] = made;
  if (!first) throw new UnreadablePicture('There is no picture in it.');
  if (!('problem' in first)) return made;
  // macOS and Windows perhaps read it.
  const image = await new Bun.Image(bytes).png().bytes().catch(() => undefined);
  return image ? [{ mimeType: 'image/png', bytes: image }, ...made.slice(1)] : made;
}

async function icon(bytes: Uint8Array): Promise<Picture[]> {
  const picture = iconPicture(bytes);
  return ['png' in picture ? { mimeType: 'image/png', bytes: picture.png } : await pictureOf(picture, false)];
}

/** The first picture of a WebP that moves, which `Bun.Image` does not read on every system. */
async function movingWebp(bytes: Uint8Array): Promise<Picture[]> {
  const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let at = 12; at + 8 <= file.length;) {
    const size = file.readUInt32LE(at + 4);
    if (file.toString('latin1', at, at + 4) !== 'ANMF') {
      at += 8 + size + (size & 1);
      continue;
    }
    const frame = file.subarray(at + 8, at + 8 + size);
    const isPhoto = frame.toString('latin1', 16, 20) === 'VP8 ';
    const head = Buffer.from('RIFF\0\0\0\0WEBPVP8X\x0a\0\0\0\0\0\0\0\0\0\0\0\0\0', 'latin1');
    head.writeUInt32LE(head.length - 8 + frame.length - 16, 4);
    head[20] = isPhoto ? 0 : 0x10;
    head.set(frame.subarray(6, 12), 24);
    const image = new Bun.Image(Buffer.concat([head, frame.subarray(16)]));
    return [isPhoto
      ? { mimeType: 'image/jpeg', bytes: await image.jpeg({ quality: JPEG_QUALITY }).bytes() }
      : { mimeType: 'image/png', bytes: await image.png().bytes() }];
  }
  throw new UnreadablePicture('It is damaged.');
}

const DECODERS: Readonly<Record<string, (bytes: Uint8Array) => Promise<PicturePage[]>>> = {
  'image/heic': heic,
  'image/avif': avif,
  'image/tiff': tiff,
  'image/x-icon': icon,
  'image/bmp': async (bytes) => [await pictureOf(bmpPixels(bytes), false)],
  'image/webp': movingWebp,
};

/** The pictures in a file, as PNG or JPEG: more than one when it has pages, with the reason in the place of one that can't be read. */
export async function decodePictures(mimeType: string, bytes: Uint8Array): Promise<PicturePage[]> {
  try {
    const decode = DECODERS[mimeType];
    if (!decode) throw ofUnknownKind();
    return await decode(bytes);
  } catch (err) {
    // macOS and Windows read some kinds themselves.
    const image = await new Bun.Image(bytes).png().bytes().catch(() => undefined);
    if (image) return [{ mimeType: 'image/png', bytes: image }];
    throw err instanceof UnreadablePicture ? err : new UnreadablePicture('It is damaged.', { cause: err });
  }
}
