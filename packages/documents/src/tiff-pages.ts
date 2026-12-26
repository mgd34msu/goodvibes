/** Reads the pages of a TIFF. A library undoes the compression; what the numbers mean is worked out here. */
import { checkSize, ofUnknownKind, UnreadablePicture, type Pixels } from './pixels.ts';

/** What the library is told about a page. It adds the unpacked `data`. */
interface Tags {
  [tag: string]: string[] | number[] | number | Uint8Array | undefined;
  data?: Uint8Array;
}

interface Utif {
  decodeImage(file: ArrayBuffer, page: Tags): void;
}

/** Where the entries of a page stand in the file, twelve bytes each. */
interface Page {
  readonly view: DataView;
  readonly isLittleEndian: boolean;
  readonly start: number;
  readonly count: number;
}

type Numbers = Uint8Array | Uint16Array | Uint32Array | Float32Array | Float64Array;

export interface TiffPage {
  readonly pixels: Pixels;
  readonly isPhoto: boolean;
  /** As `turned` takes it. */
  readonly orientation: number;
}

/** The numbers the format has for what is used here. */
const WIDTH = 256;
const HEIGHT = 257;
const BITS = 258;
const COMPRESSION = 259;
const COLOURS = 262;
const FILL_ORDER = 266;
const STRIPS = 273;
const ORIENTATION = 274;
const SAMPLES = 277;
const ROWS_PER_STRIP = 278;
const STRIP_SIZES = 279;
const PLANES = 284;
const FAX_OPTIONS = 292;
const PREDICTOR = 317;
const PALETTE = 320;
const TILE_WIDTH = 322;
const TILE_HEIGHT = 323;
const TILES = 324;
const TILE_SIZES = 325;
const INKS = 332;
const EXTRA_SAMPLES = 338;
const SAMPLE_FORMAT = 339;
const JPEG_TABLES = 347;
const OLD_JPEG_AT = 513;
const SUBSAMPLING = 530;

const FAX: ReadonlySet<number> = new Set([2, 3, 4]);
const OLD_JPEG = 6;
const JPEG = 7;
/** LZW and the two of Deflate: only with these can a number be the difference to the one before it. */
const PREDICTABLE: ReadonlySet<number> = new Set([5, 8, 32_946]);
const COMPRESSIONS: ReadonlySet<number> = new Set([1, ...FAX, OLD_JPEG, JPEG, 32_773, ...PREDICTABLE]);

const WHITE_IS_ZERO = 0;
const BLACK_IS_ZERO = 1;
const RGB = 2;
const BY_PALETTE = 3;
const CMYK = 5;
const YCBCR = 6;
/** How many numbers a colour takes. */
const NUMBERS_OF: Readonly<Record<number, number>> = {
  [WHITE_IS_ZERO]: 1, [BLACK_IS_ZERO]: 1, [RGB]: 3, [BY_PALETTE]: 1, [CMYK]: 4, [YCBCR]: 3,
};

const FLOAT = 3;

const REVERSED = Uint8Array.from({ length: 256 }, (_, byte) => {
  let reversed = 0;
  for (let bit = 0; bit < 8; bit += 1) if ((byte & (1 << bit)) !== 0) reversed |= 0x80 >> bit;
  return reversed;
});

/** How many bytes a number of each kind of entry takes, and how it is read. The kinds that hold text or fractions are not needed. */
const KINDS: Readonly<Record<number, readonly [number, 'getUint8' | 'getUint16' | 'getUint32' | 'getInt8' | 'getInt16' | 'getInt32']>> = {
  1: [1, 'getUint8'], 3: [2, 'getUint16'], 4: [4, 'getUint32'], 6: [1, 'getInt8'], 7: [1, 'getUint8'], 8: [2, 'getInt16'], 9: [4, 'getInt32'], 13: [4, 'getUint32'],
};

/** The pages, each named once: a damaged file can lead back to one that has been there. */
function pagesIn(view: DataView): readonly Page[] {
  const isLittleEndian = view.getUint8(0) === 0x49;
  const pages = new Map<number, Page>();
  for (let at = view.getUint32(4, isLittleEndian); at !== 0 && at + 2 <= view.byteLength && !pages.has(at);) {
    const start = at + 2;
    const count = view.getUint16(at, isLittleEndian);
    pages.set(at, { view, isLittleEndian, start, count });
    const end = start + count * 12;
    at = end + 4 <= view.byteLength ? view.getUint32(end, isLittleEndian) : 0;
  }
  return [...pages.values()];
}

/** The numbers of an entry, as far as the file has them: it can say that there are billions. */
function tag({ view, isLittleEndian, start, count }: Page, id: number): readonly number[] | undefined {
  for (let at = start; at < start + count * 12 && at + 12 <= view.byteLength; at += 12) {
    if (view.getUint16(at, isLittleEndian) !== id) continue;
    const [size, read] = KINDS[view.getUint16(at + 2, isLittleEndian)] ?? [];
    if (!size || !read) return undefined;
    const claimed = view.getUint32(at + 4, isLittleEndian);
    const from = claimed * size <= 4 ? at + 8 : view.getUint32(at + 8, isLittleEndian);
    const length = Math.min(claimed, Math.floor((view.byteLength - from) / size));
    return length > 0 ? Array.from({ length }, (_, i) => view[read](from + i * size, isLittleEndian)) : undefined;
  }
  return undefined;
}

const first = (page: Page, id: number, otherwise: number): number => tag(page, id)?.[0] ?? otherwise;

interface Part {
  readonly start: number;
  readonly size: number;
}

/** Where the strips or tiles of a page stand in the file. */
function partsOf(page: Page, isTiled: boolean, fileSize: number): readonly Part[] {
  const starts = tag(page, isTiled ? TILES : STRIPS) ?? [];
  const sizes = tag(page, isTiled ? TILE_SIZES : STRIP_SIZES);
  return starts.map((start, i) => {
    const next = starts[i + 1] ?? 0;
    // Old programs left the sizes out.
    const size = sizes?.[i] ?? (next > start ? next : fileSize) - start;
    return { start, size: Math.max(0, Math.min(size, fileSize - start)) };
  });
}

/** The older way to put a JPEG into a TIFF: the whole of it stands in one piece. */
function olderJpeg(file: Uint8Array, page: Page, parts: readonly Part[]): Part | undefined {
  return [first(page, OLD_JPEG_AT, -1), parts.length === 1 ? parts[0]!.start : -1]
    .filter((at) => file[at] === 0xff && file[at + 1] === 0xd8)
    .map((start) => ({ start, size: file.length - start }))[0];
}

/** The numbers of a page, of which `perLine` stand in a line. A line begins with a new byte. */
function numbersOf(data: Uint8Array, perLine: number, lines: number, bits: number, format: number, isLittleEndian: boolean): Numbers {
  const count = perLine * lines;
  if (bits === 8) return data;
  // The library puts the lower half first.
  if (bits === 16) return new Uint16Array(data.buffer, data.byteOffset, data.length >> 1);
  if (bits >= 32) {
    const view = new DataView(data.buffer, data.byteOffset, data.length - (data.length % (bits / 8)));
    const numbers = bits === 64 ? new Float64Array(count) : format === FLOAT ? new Float32Array(count) : new Uint32Array(count);
    const known = Math.min(count, view.byteLength / (bits / 8));
    for (let i = 0; i < known; i += 1) {
      numbers[i] = bits === 64 ? view.getFloat64(i * 8, isLittleEndian)
        : format === FLOAT ? view.getFloat32(i * 4, isLittleEndian) : view.getUint32(i * 4, isLittleEndian);
    }
    return numbers;
  }
  const numbers = bits < 8 ? new Uint8Array(count) : new Uint16Array(count);
  const lineSize = Math.ceil((perLine * bits) / 8);
  for (let y = 0; y < lines; y += 1) {
    let at = y * lineSize;
    let held = 0;
    let heldBits = 0;
    for (let i = y * perLine; i < (y + 1) * perLine; i += 1) {
      while (heldBits < bits) {
        held = (held << 8) | (data[at] ?? 0);
        heldBits += 8;
        at += 1;
      }
      heldBits -= bits;
      numbers[i] = held >>> heldBits;
      held &= (1 << heldBits) - 1;
    }
  }
  return numbers;
}

/** Turns the differences between neighbours into the numbers. Every tile begins with a whole one. */
function undoDifferences(numbers: Numbers, perLine: number, perPixel: number, bits: number, tileWidth: number): void {
  const mask = bits === 32 ? -1 : (1 << bits) - 1;
  for (let line = 0; line < numbers.length; line += perLine) {
    for (let tile = line; tile < line + perLine; tile += tileWidth * perPixel) {
      const end = Math.min(tile + tileWidth * perPixel, line + perLine);
      for (let i = tile + perPixel; i < end; i += 1) numbers[i] = (numbers[i]! + numbers[i - perPixel]!) & mask;
    }
  }
}

/** Makes a byte of a number: 0 for the least one it can be, 255 for the most. */
function byteMaker(bits: number, format: number, isLinear: boolean): (number: number) => number {
  if (format === FLOAT) {
    return (number) => {
      const light = Math.min(1, Math.max(0, number));
      const shown = !isLinear ? light : light < 0.0031308 ? 12.92 * light : 1.055 * light ** (1 / 2.4) - 0.055;
      return Math.round(shown * 255);
    };
  }
  if (bits === 32) return (number) => number >>> 24;
  const most = 2 ** bits - 1;
  const bytes = Uint8Array.from({ length: most + 1 }, (_, number) => Math.round((number * 255) / most));
  return (number) => bytes[number]!;
}

/** Puts the parts of the colours where red, green and blue go, for a picture whose pixels share some of them. */
function fillShared(rgba: Uint8Array, data: Uint8Array, width: number, height: number, across: number, down: number, rows: number): void {
  const inUnit = across * down;
  const unitsInLine = Math.ceil(width / across);
  for (let y = 0; y < height; y += 1) {
    const strip = Math.floor(y / rows) * rows;
    for (let x = 0; x < width; x += 1) {
      const unit = strip * width * 3 + (Math.floor((y - strip) / down) * unitsInLine + Math.floor(x / across)) * (inUnit + 2);
      const to = (y * width + x) * 4;
      rgba[to] = data[unit + ((y - strip) % down) * across + (x % across)] ?? 0;
      rgba[to + 1] = data[unit + inUnit] ?? 0;
      rgba[to + 2] = data[unit + inUnit + 1] ?? 0;
    }
  }
}

/** Makes red, green and blue of what stands in their places. */
function toRgb(pixels: Uint8Array, colours: number): void {
  const rgba = new Uint8ClampedArray(pixels.buffer);
  for (let i = 0; i < rgba.length; i += 4) {
    const a = rgba[i]!;
    const b = rgba[i + 1]!;
    const c = rgba[i + 2]!;
    if (colours === WHITE_IS_ZERO) {
      rgba[i] = 255 - a;
      rgba[i + 1] = 255 - b;
      rgba[i + 2] = 255 - c;
    } else if (colours === CMYK) {
      const light = (255 - rgba[i + 3]!) / 255;
      rgba[i] = (255 - a) * light;
      rgba[i + 1] = (255 - b) * light;
      rgba[i + 2] = (255 - c) * light;
    } else {
      rgba[i] = a + 1.402 * (c - 128);
      rgba[i + 1] = a - 0.344136 * (b - 128) - 0.714136 * (c - 128);
      rgba[i + 2] = a + 1.772 * (b - 128);
    }
  }
}

function pixelsOf(utif: Utif, file: Uint8Array<ArrayBuffer>, page: Page): Pixels {
  const width = first(page, WIDTH, 0);
  const height = first(page, HEIGHT, 0);
  checkSize(width, height);
  const compression = first(page, COMPRESSION, 1);
  const isJpeg = compression === JPEG || compression === OLD_JPEG;
  const samples = first(page, SAMPLES, 1);
  const bits = first(page, BITS, 1);
  const format = first(page, SAMPLE_FORMAT, 1);
  const colours = first(page, COLOURS, samples >= 3 ? RGB : FAX.has(compression) ? WHITE_IS_ZERO : BLACK_IS_ZERO);
  const needed = NUMBERS_OF[colours];
  const predictor = PREDICTABLE.has(compression) ? first(page, PREDICTOR, 1) : 1;
  const isApart = samples > 1 && first(page, PLANES, 1) === 2;
  const isTiled = tag(page, TILE_WIDTH) !== undefined;
  const [across = 2, down = 2] = colours === YCBCR && !isJpeg ? tag(page, SUBSAMPLING) ?? [] : [1, 1];
  const isShared = across * down > 1;

  const isNumberKnown = format === FLOAT ? bits === 32 || bits === 64 : (bits >= 1 && bits <= 16) || bits === 32;
  if (!COMPRESSIONS.has(compression) || needed === undefined || !isNumberKnown || new Set(tag(page, BITS)).size > 1
    || predictor > 2 || (predictor === 2 && format === FLOAT)
    || (colours === BY_PALETTE && (isJpeg || bits > 16 || format !== 1))
    || (colours === CMYK && first(page, INKS, 1) !== 1)
    || (isShared && (samples !== 3 || bits !== 8 || isApart || isTiled || predictor !== 1))
    || (isJpeg && (isApart || bits !== 8 || (samples !== 1 && samples !== 3)))) throw ofUnknownKind();
  if (samples < needed) throw new UnreadablePicture('It is damaged.');

  const known = partsOf(page, isTiled, file.length);
  const older = compression === OLD_JPEG ? olderJpeg(file, page, known) : undefined;
  if (compression === OLD_JPEG && !older) throw ofUnknownKind();
  const parts = older ? [older] : known;
  if (first(page, FILL_ORDER, 1) === 2 && !isJpeg && !FAX.has(compression)) {
    for (const { start, size } of parts) {
      for (let at = start; at < Math.min(start + size, file.length); at += 1) file[at] = REVERSED[file[at]!]!;
    }
  }
  const rows = older || isTiled ? height : Math.min(first(page, ROWS_PER_STRIP, height), height) || height;
  // The JPEGs in it are read as RGB, grey ones too.
  const perPixel = isJpeg ? 3 : isApart ? 1 : samples;

  const unpacked = (some: readonly Part[]): Uint8Array => {
    const given: Tags = {
      [`t${WIDTH}`]: [width],
      // Some programs fill up the last strip.
      [`t${HEIGHT}`]: [Math.ceil(height / rows) * rows],
      [`t${BITS}`]: [bits],
      [`t${COMPRESSION}`]: [isJpeg ? JPEG : compression],
      [`t${COLOURS}`]: [isJpeg ? RGB : colours],
      [`t${FILL_ORDER}`]: [first(page, FILL_ORDER, 1)],
      [`t${SAMPLES}`]: [perPixel],
      [`t${ROWS_PER_STRIP}`]: [rows],
      [`t${isTiled ? TILES : STRIPS}`]: some.map(({ start }) => start),
      [`t${isTiled ? TILE_SIZES : STRIP_SIZES}`]: some.map(({ size }) => size),
    };
    for (const id of older ? [] : [FAX_OPTIONS, TILE_WIDTH, TILE_HEIGHT, JPEG_TABLES]) {
      const value = tag(page, id);
      if (value) given[`t${id}`] = [...value];
    }
    try {
      utif.decodeImage(file.buffer, given);
    } catch (err) {
      const said = err instanceof Object && 'message' in err ? String(err.message) : '';
      // The kinds of JPEG that only a few programs write, and none a browser shows.
      throw isJpeg && /unknown marker: ffc|Unsupported color mode|single frame/.test(said) ? ofUnknownKind() : err;
    }
    // Set only for a picture that was read.
    if (!given.data) throw new UnreadablePicture('It is damaged.');
    return given.data;
  };
  const isLittleEndian = file[0] === 0x49;
  const read = (some: readonly Part[]): Numbers => {
    const numbers = numbersOf(unpacked(some), width * perPixel, height, bits, format, isLittleEndian);
    if (predictor === 2) undoDifferences(numbers, width * perPixel, perPixel, bits, first(page, TILE_WIDTH, width));
    return numbers;
  };

  const rgba = new Uint8Array(width * height * 4);
  const inPlane = Math.floor(parts.length / samples);
  const planes = isShared ? [] : isApart
    ? Array.from({ length: samples }, (_, i) => read(parts.slice(i * inPlane, (i + 1) * inPlane)))
    : [read(parts)];
  const toByte = byteMaker(bits, format, colours === RGB);
  /** Puts one number of every pixel in one of the four places it has in the end. */
  const put = (sample: number, place: number): void => {
    const numbers = isApart ? planes[sample]! : planes[0]!;
    for (let to = place, from = isApart ? 0 : sample; to < rgba.length; to += 4, from += perPixel) rgba[to] = toByte(numbers[from] ?? 0);
  };

  if (isShared) {
    fillShared(rgba, unpacked(parts), width, height, across, down, rows);
  } else if (colours === BY_PALETTE) {
    const palette = tag(page, PALETTE) ?? [];
    const size = 2 ** bits;
    if (palette.length < size * 3) throw new UnreadablePicture('It is damaged.');
    // The colours have 16 bits; some programs write 8.
    const shift = palette.every((part) => part < 256) ? 0 : 8;
    const numbers = planes[0]!;
    for (let to = 0, from = 0; to < rgba.length; to += 4, from += perPixel) {
      const number = numbers[from] ?? 0;
      for (let part = 0; part < 3; part += 1) rgba[to + part] = palette[number + part * size]! >> shift;
    }
  } else {
    const isGrey = !isJpeg && needed === 1;
    for (let part = 0; part < 3; part += 1) put(isGrey ? 0 : part, part);
    if (colours === CMYK) put(3, 3);
  }
  if (colours === WHITE_IS_ZERO || colours === CMYK || (colours === YCBCR && !isJpeg)) toRgb(rgba, colours);

  // What stands beside the colours is only sometimes how much one sees through: 1 when the colours are darker by it, 2 when not.
  const extra = isJpeg || isShared ? -1 : (tag(page, EXTRA_SAMPLES) ?? []).findIndex((kind) => kind === 1 || kind === 2);
  if (extra === -1 || needed + extra >= samples) {
    for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
    return { width, height, rgba };
  }
  put(needed + extra, 3);
  if (tag(page, EXTRA_SAMPLES)?.[extra] === 1) {
    for (let i = 0; i < rgba.length; i += 4) {
      const alpha = rgba[i + 3]!;
      if (alpha > 0) for (let part = i; part < i + 3; part += 1) rgba[part] = Math.min(255, Math.round((rgba[part]! * 255) / alpha));
    }
  }
  return { width, height, rgba };
}

/** One after another, since a page can be large. */
export function* tiffPages(utif: Utif, bytes: Uint8Array): Generator<TiffPage> {
  const file = new Uint8Array(bytes);
  const pictures = pagesIn(new DataView(file.buffer)).filter((page) => tag(page, WIDTH) && tag(page, HEIGHT));
  // The file can hold small copies of its pages, and masks for them.
  const pages = pictures.filter((page) => (first(page, 254, 0) & 5) === 0);
  for (const page of pages.length > 0 ? pages : pictures) {
    yield {
      pixels: pixelsOf(utif, file, page),
      isPhoto: [OLD_JPEG, JPEG].includes(first(page, COMPRESSION, 1)),
      orientation: first(page, ORIENTATION, 1),
    };
  }
}
