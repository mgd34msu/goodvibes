/** What a picture says about itself in its first parts. Runs in browsers too. */

/** The part as text, with one letter for each byte. */
export const latin1 = (bytes: Uint8Array, start: number, end: number): string =>
  String.fromCharCode(...bytes.subarray(start, Math.min(end, bytes.length)));

const viewOf = (bytes: Uint8Array): DataView => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** What a file in the format of MP4 says it is, for the kinds that hold pictures. */
function isoType(bytes: Uint8Array): string | undefined {
  if (latin1(bytes, 4, 8) !== 'ftyp') return undefined;
  const brands = latin1(bytes, 8, Math.min(viewOf(bytes).getUint32(0), 128)).match(/.{4}/gs) ?? [];
  if (brands.some((brand) => brand === 'avif' || brand === 'avis')) return 'image/avif';
  return brands.some((brand) => /^(?:hei[cxms]|hev[cx]|mif1|msf1)$/.test(brand)) ? 'image/heic' : undefined;
}

/** The kind of picture the first bytes of a file say it is; `undefined` for anything else. */
export function pictureTypeOf(file: Uint8Array): string | undefined {
  const bytes = file.subarray(0, 128);
  if (bytes.length < 16) return undefined;
  const start = latin1(bytes, 0, 12);
  if (start.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (start.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (start.startsWith('GIF87a') || start.startsWith('GIF89a')) return 'image/gif';
  if (start.startsWith('RIFF') && start.endsWith('WEBP')) return 'image/webp';
  // With a plus it is the kind for files of more than 4 GB.
  if (/^(?:II[*+]\0|MM\0[*+])/.test(start)) return 'image/tiff';
  // A text can begin with these letters; the size of the head after them cannot be one.
  if (start.startsWith('BM') && bytes.length >= 18 && [12, 40, 52, 56, 64, 108, 124].includes(viewOf(bytes).getUint32(14, true))) return 'image/bmp';
  if (start.startsWith('\0\0\x01\0') && viewOf(bytes).getUint16(4, true) > 0 && bytes[9] === 0) return 'image/x-icon';
  return isoType(bytes);
}

/** The kinds of picture nearly every model reads, and the programs that hand them on. */
export const COMMON_PICTURES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** The same for PDFs too: what a model is to look at. */
export function mediaTypeOf(file: Uint8Array): string | undefined {
  return latin1(file, 0, 5) === '%PDF-' ? 'application/pdf' : pictureTypeOf(file);
}

/** What one part of a WebP holds, by its name of four letters. */
function partOfWebp(bytes: Uint8Array, name: string): Uint8Array | undefined {
  for (let at = 12; at + 8 <= bytes.length;) {
    const size = viewOf(bytes).getUint32(at + 4, true);
    if (latin1(bytes, at, at + 4) === name) return bytes.subarray(at + 8, at + 8 + size);
    at += 8 + size + (size & 1);
  }
  return undefined;
}

const flagsOfWebp = (bytes: Uint8Array): number => (latin1(bytes, 12, 16) === 'VP8X' ? bytes[20] ?? 0 : 0);

export const doesWebpMove = (bytes: Uint8Array): boolean => (flagsOfWebp(bytes) & 0x02) !== 0;

/** Whether a picture was made with losses and has nothing to see through. */
export function isPhoto(type: string, bytes: Uint8Array): boolean {
  return type === 'image/jpeg'
    || (type === 'image/webp' && (flagsOfWebp(bytes) & 0x10) === 0 && partOfWebp(bytes, 'VP8 ') !== undefined);
}

/** The parts of a JPEG before the picture itself, each with its marker and its size. */
function* partsOfJpeg(bytes: Uint8Array): Generator<Uint8Array> {
  const view = viewOf(bytes);
  for (let at = 2; at + 4 <= bytes.length && bytes[at] === 0xff;) {
    const marker = bytes[at + 1]!;
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0xda) return;
    const end = at + 2 + view.getUint16(at + 2);
    yield bytes.subarray(at, end);
    at = end;
  }
}

/** Whether it is a JPEG in the four inks of printing, which `Bun.Image` does not read. */
export function isOfInks(type: string, bytes: Uint8Array): boolean {
  if (type !== 'image/jpeg') return false;
  for (const part of partsOfJpeg(bytes)) {
    const marker = part[1]!;
    // The others with these numbers hold tables.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return part[9] === 4;
  }
  return false;
}

/** The EXIF data of a photo, which begins like a TIFF. */
function exifOf(type: string | undefined, bytes: Uint8Array): Uint8Array | undefined {
  const view = viewOf(bytes);
  if (type === 'image/jpeg') {
    for (const part of partsOfJpeg(bytes)) {
      if (part[1] === 0xe1 && latin1(part, 4, 10) === 'Exif\0\0') return part.subarray(10);
    }
  } else if (type === 'image/png') {
    for (let at = 8; at + 8 <= bytes.length;) {
      const end = at + 8 + view.getUint32(at);
      if (latin1(bytes, at + 4, at + 8) === 'eXIf') return bytes.subarray(at + 8, end);
      at = end + 4;
    }
  } else if (type === 'image/webp' && (flagsOfWebp(bytes) & 0x08) !== 0) {
    const exif = partOfWebp(bytes, 'EXIF');
    return exif && latin1(exif, 0, 6) === 'Exif\0\0' ? exif.subarray(6) : exif;
  }
  return undefined;
}

/**
 * How a JPEG, PNG or WebP is to be turned to stand upright, as EXIF counts it from 1 to 8; 1 is not at all.
 * A WebP that moves would stop moving, and stays as it is.
 */
export function orientationOf(type: string | undefined, bytes: Uint8Array): number {
  const exif = type === 'image/webp' && doesWebpMove(bytes) ? undefined : exifOf(type, bytes);
  if (!exif || exif.length < 14) return 1;
  const isLittle = latin1(exif, 0, 2) === 'II';
  const view = viewOf(exif);
  const start = view.getUint32(4, isLittle);
  if (start + 2 > exif.length) return 1;
  const count = view.getUint16(start, isLittle);
  for (let at = start + 2; at + 12 <= Math.min(exif.length, start + 2 + count * 12); at += 12) {
    if (view.getUint16(at, isLittle) !== 0x0112) continue;
    const orientation = view.getUint16(at + 8, isLittle);
    return orientation >= 1 && orientation <= 8 ? orientation : 1;
  }
  return 1;
}
