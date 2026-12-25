/** Reads the pictures `Bun.Image` does not read on every system. Loaded only by the worker that does it. */
import avifWasm from '@jsquash/avif/codec/dec/avif_dec.wasm' with { type: 'file' };
import heifWasm from 'libheif-js/libheif-wasm/libheif.wasm' with { type: 'file' };
import type { IFD } from 'utif2';
import type { Picture } from './pictures.ts';
import { bmpPixels, iconPicture, type Pixels } from './windows-pictures.ts';

const JPEG_QUALITY = 90;
/** While it is read, a pixel takes about ten bytes of memory. */
const MAX_PIXELS = 150_000_000;

class UnreadablePicture extends Error {}

function checkSize(width: number, height: number): void {
  if (!(width > 0 && height > 0)) throw new UnreadablePicture('It is damaged.');
  if (width * height > MAX_PIXELS) throw new UnreadablePicture(`It is too large: ${width} x ${height} pixels.`);
}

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

function upright(image: Bun.Image, orientation: number): Bun.Image {
  switch (orientation) {
    case 2: return image.flop();
    case 3: return image.rotate(180);
    case 4: return image.flip();
    case 6: return image.rotate(90);
    case 8: return image.rotate(270);
    default: return image;
  }
}

/**
 * A photo becomes a JPEG, everything else and what one can see through a PNG.
 * @param orientation how it is to be turned to stand upright, as TIFF counts it; 1 is not at all
 */
async function pictureOf(pixels: Pixels, isPhoto: boolean, orientation = 1): Promise<Picture> {
  let image = new Bun.Image(plainPng(pixels));
  // These two are mirrored as well, and `Bun.Image` turns before it mirrors.
  if (orientation === 5 || orientation === 7) image = new Bun.Image(await image.flop().png({ compressionLevel: 1 }).bytes());
  const turned = upright(image, orientation === 5 ? 8 : orientation === 7 ? 6 : orientation);
  return isPhoto && !isSeeThrough(pixels.rgba)
    ? { mimeType: 'image/jpeg', bytes: await turned.jpeg({ quality: JPEG_QUALITY }).bytes() }
    : { mimeType: 'image/png', bytes: await turned.png().bytes() };
}

async function heic(bytes: Uint8Array): Promise<Picture[]> {
  const { default: start } = await import('libheif-js/libheif-wasm/libheif.js');
  const { HeifDecoder } = await start({ wasmBinary: await Bun.file(heifWasm).arrayBuffer() });
  const images = new HeifDecoder().decode(bytes);
  const image = images.find((one) => one.is_primary()) ?? images[0];
  if (!image) throw new UnreadablePicture('There is no picture in it.');
  const width = image.get_width();
  const height = image.get_height();
  checkSize(width, height);
  const shown = await new Promise<Uint8ClampedArray>((resolve, reject) => {
    image.display({ data: new Uint8ClampedArray(width * height * 4), width, height }, (done) => {
      if (done) resolve(done.data);
      else reject(new UnreadablePicture('It is damaged.'));
    });
  });
  return [await pictureOf({ width, height, rgba: new Uint8Array(shown.buffer) }, true)];
}

async function avif(bytes: Uint8Array): Promise<Picture[]> {
  const { default: decode, init } = await import('@jsquash/avif/decode.js');
  await init(await WebAssembly.compile(await Bun.file(avifWasm).arrayBuffer()));
  const image = await decode(bytes.slice().buffer);
  if (!image) throw new UnreadablePicture('It is damaged.');
  const { width, height, data } = image;
  checkSize(width, height);
  return [await pictureOf({ width, height, rgba: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) }, true)];
}

const JPEG_IN_TIFF = 7;
/** None, fax, LZW, JPEG, Deflate and PackBits. */
const TIFF_COMPRESSIONS: ReadonlySet<number> = new Set([1, 2, 3, 4, 5, 6, JPEG_IN_TIFF, 8, 32_773, 32_946]);
/** Grey in both directions, RGB, palette, CMYK and YCbCr. */
const TIFF_COLOURS: ReadonlySet<number> = new Set([0, 1, 2, 3, 5, 6]);
const CMYK = 5;

function fromCmyk(data: Uint8Array, samples: number): Uint8Array {
  const area = Math.floor(data.length / samples);
  const rgba = new Uint8Array(area * 4).fill(255);
  for (let i = 0; i < area; i += 1) {
    const at = i * samples;
    const light = 255 - (data[at + 3] ?? 0);
    for (let c = 0; c < 3; c += 1) rgba[i * 4 + c] = Math.round(((255 - (data[at + c] ?? 0)) * light) / 255);
  }
  return rgba;
}

async function tiff(bytes: Uint8Array): Promise<Picture[]> {
  const { default: UTIF } = await import('utif2');
  const buffer = bytes.slice().buffer;
  const decoded = UTIF.decode(buffer);
  const tag = (page: IFD, id: number): readonly number[] | undefined => {
    const value = page[`t${id}`];
    return typeof value === 'object' ? Array.from<string | number, number>(value, Number) : undefined;
  };
  const first = (page: IFD, id: number, otherwise: number): number => tag(page, id)?.[0] ?? otherwise;

  const pixels = (page: IFD): Uint8Array => {
    UTIF.decodeImage(buffer, page);
    // Set only for a picture that was read.
    if (!page.data) throw new UnreadablePicture('It is damaged.');
    return page.data;
  };
  /** The colours of a picture that has each in a part of its own. */
  const joined = (page: IFD, samples: number): Uint8Array => {
    const [offsets, sizes] = tag(page, 322) ? [324, 325] : [273, 279];
    const starts = tag(page, offsets) ?? [];
    const lengths = tag(page, sizes) ?? [];
    const parts = Math.floor(starts.length / samples);
    const width = first(page, 258, 8) / 8;
    const planes = Array.from({ length: samples }, (_, i) => pixels({
      ...page,
      t277: [1],
      t284: [1],
      [`t${offsets}`]: starts.slice(i * parts, (i + 1) * parts),
      [`t${sizes}`]: lengths.slice(i * parts, (i + 1) * parts),
    }));
    const all = new Uint8Array(planes.reduce((sum, plane) => sum + plane.length, 0));
    for (const [i, plane] of planes.entries()) {
      for (let at = 0; at < plane.length; at += 1) {
        all[(Math.floor(at / width) * samples + i) * width + (at % width)] = plane[at]!;
      }
    }
    return all;
  };

  const read = (given: IFD): Pixels => {
    const page = { ...given };
    const compression = first(page, 259, 1);
    const colours = first(page, 262, 2);
    const bits = first(page, 258, 1);
    const samples = first(page, 277, 1);
    const isFloat = first(page, 339, 1) === 3;
    const isJpeg = compression === JPEG_IN_TIFF;
    checkSize(first(page, 256, 0), first(page, 257, 0));
    if (!TIFF_COMPRESSIONS.has(compression) || !TIFF_COLOURS.has(colours)) throw new UnreadablePicture('It is a TIFF of a rare kind.');
    if (![1, 2, 4, 8, 16].includes(bits) && !(bits === 32 && isFloat)) throw new UnreadablePicture('It is a TIFF of a rare kind.');
    if (isJpeg) {
      if (samples !== 1 && samples !== 3) throw new UnreadablePicture('It is a TIFF of a rare kind.');
      // The JPEGs in it are read as RGB, grey ones too.
      Object.assign(page, { t258: [8, 8, 8], t277: [3], t262: [2] });
    }
    page.data = !isJpeg && samples > 1 && first(page, 284, 1) === 2 ? joined(page, samples) : pixels(page);
    page.width = first(page, 256, 0);
    page.height = first(page, 257, 0);
    if (bits === 16 && !isFloat) {
      // The upper half of every value: the lower one comes first by now.
      page.data = page.data.filter((_, i) => i % 2 === 1);
      page['t258'] = Array.from({ length: samples }, () => 8);
    }
    if (bits === 4 && colours === 1) {
      const packed = page.data;
      page.data = Uint8Array.from({ length: page.width * page.height }, (_, i) => {
        const x = i % page.width;
        const both = packed[Math.floor(i / page.width) * Math.ceil(page.width / 2) + (x >> 1)] ?? 0;
        return ((x & 1) === 0 ? both >> 4 : both & 15) * 17;
      });
      page['t258'] = [8];
    }
    const rgba = colours === CMYK ? fromCmyk(page.data, samples) : new Uint8Array(UTIF.toRGBA8(page));
    // What stands beside the colours is only sometimes how much one sees through.
    if (samples > 3 && colours === 2 && ![1, 2].includes(first(page, 338, 0))) for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
    return { width: page.width, height: page.height, rgba };
  };

  const pictures = decoded.filter((page) => tag(page, 256) && tag(page, 257));
  // The file can hold small copies of its pages.
  const pages = pictures.filter((page) => (first(page, 254, 0) & 1) === 0);
  const made: Picture[] = [];
  for (const page of pages.length > 0 ? pages : pictures) {
    made.push(await pictureOf(read(page), [6, JPEG_IN_TIFF].includes(first(page, 259, 1)), first(page, 274, 1)));
  }
  if (made.length === 0) throw new UnreadablePicture('There is no picture in it.');
  return made;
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

const DECODERS: Readonly<Record<string, (bytes: Uint8Array) => Promise<Picture[]>>> = {
  'image/heic': heic,
  'image/avif': avif,
  'image/tiff': tiff,
  'image/x-icon': icon,
  'image/bmp': async (bytes) => [await pictureOf(bmpPixels(bytes), false)],
  'image/webp': movingWebp,
};

/** The pictures in a file, as PNG or JPEG: more than one when it has pages. */
export async function decodePictures(mimeType: string, bytes: Uint8Array): Promise<Picture[]> {
  try {
    const decode = DECODERS[mimeType];
    if (!decode) throw new UnreadablePicture('It is not of a kind that can be read here.');
    return await decode(bytes);
  } catch (err) {
    // macOS and Windows read some kinds themselves.
    const image = await new Bun.Image(bytes).png().bytes().catch(() => undefined);
    if (image) return [{ mimeType: 'image/png', bytes: image }];
    throw err instanceof UnreadablePicture ? err : new UnreadablePicture('It is damaged.', { cause: err });
  }
}
