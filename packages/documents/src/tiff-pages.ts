/** Reads the pages of a TIFF. A library undoes the compression; what the numbers mean is worked out here. */
import { checkSize, ofUnknownKind, UnreadablePicture, type Pixels } from './pixels.ts';
import { jpegIn, olderPart, partWithTables, readJpeg, SCAN, type JpegDecoder, type JpegSamples, type OlderJpeg } from './tiff-jpegs.ts';

/** What the library is told about a part of a page. It adds the unpacked `data`. */
interface Tags {
  [tag: string]: string[] | number[] | number | Uint8Array | undefined;
  data?: Uint8Array;
}

export interface Utif {
  decodeImage(file: ArrayBuffer, page: Tags): void;
  readonly JpegDecoder: JpegDecoder;
}

/** Where the entries of a page stand in the file, twelve bytes each. */
interface Page {
  readonly view: DataView;
  readonly isLittleEndian: boolean;
  readonly start: number;
  readonly count: number;
}

type Numbers = Uint8Array | Uint8ClampedArray | Uint16Array | Uint32Array | Float32Array | Float64Array;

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
const OLD_JPEG_WAY = 512;
const OLD_JPEG_AT = 513;
const OLD_JPEG_RESTART = 515;
const OLD_JPEG_QUANTIZATION = 519;
const OLD_JPEG_DC = 520;
const OLD_JPEG_AC = 521;
const SUBSAMPLING = 530;

const PLAIN = 1;
const FAX: ReadonlySet<number> = new Set([2, 3, 4]);
const OLD_JPEG = 6;
const JPEG = 7;
/** LZW and the two of Deflate: only with these can a number be the difference to the one before it. */
const PREDICTABLE: ReadonlySet<number> = new Set([5, 8, 32_946]);
const COMPRESSIONS: ReadonlySet<number> = new Set([PLAIN, ...FAX, OLD_JPEG, JPEG, 32_773, ...PREDICTABLE]);

const DIFFERENCES = 2;
const DIFFERENCES_OF_BYTES = 3;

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
/** How many bits of the short ones come after the point, and what is taken off the power of two. */
const SHORT_FLOATS: Readonly<Record<number, readonly [number, number]>> = { 16: [10, 15], 24: [16, 63] };

const REVERSED = Uint8Array.from({ length: 256 }, (_, byte) => {
  let reversed = 0;
  for (let bit = 0; bit < 8; bit += 1) if ((byte & (1 << bit)) !== 0) reversed |= 0x80 >> bit;
  return reversed;
});

/** How many bytes a number of each kind of entry takes, and how it is read. The kinds that hold text or fractions are not needed. */
const KINDS: Readonly<Record<number, readonly [number, 'getUint8' | 'getUint16' | 'getUint32' | 'getInt8' | 'getInt16' | 'getInt32']>> = {
  1: [1, 'getUint8'], 3: [2, 'getUint16'], 4: [4, 'getUint32'], 6: [1, 'getInt8'], 7: [1, 'getUint8'], 8: [2, 'getInt16'], 9: [4, 'getInt32'], 13: [4, 'getUint32'],
};

const damaged = (): UnreadablePicture => new UnreadablePicture('It is damaged.');

/**
 * The pages, each named once: a damaged file can lead back to one that has been there. Their entries never lie over one
 * another. Where they do, a small file can name so many that they are never read to the end, so it ends once they are larger
 * together than the file.
 */
function pagesIn(view: DataView): readonly Page[] {
  const isLittleEndian = view.getUint8(0) === 0x49;
  const pages = new Map<number, Page>();
  let left = view.byteLength;
  for (let at = view.getUint32(4, isLittleEndian); at !== 0 && at + 2 <= view.byteLength && left > 0 && !pages.has(at);) {
    const start = at + 2;
    const count = view.getUint16(at, isLittleEndian);
    pages.set(at, { view, isLittleEndian, start, count });
    const end = start + count * 12;
    left -= end + 4 - at;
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
  /** As far as the file has it. */
  readonly size: number;
  readonly isCut: boolean;
}

/** Where the strips or tiles of a page stand in the file. */
function partsOf(page: Page, isTiled: boolean, fileSize: number): readonly Part[] {
  const starts = tag(page, isTiled ? TILES : STRIPS) ?? [];
  const sizes = tag(page, isTiled ? TILE_SIZES : STRIP_SIZES);
  return starts.map((start, i) => {
    const next = starts[i + 1] ?? 0;
    // Old programs left the sizes out.
    const size = sizes?.[i] ?? (next > start ? next : fileSize) - start;
    return { start, size: Math.max(0, Math.min(size, fileSize - start)), isCut: start + size > fileSize };
  });
}

/** The older way to put a JPEG into a TIFF. Often the whole of it stands in one piece. */
function wholeOlderJpeg(file: Uint8Array, page: Page, parts: readonly Part[]): Uint8Array | undefined {
  for (const start of [first(page, OLD_JPEG_AT, -1), parts.length === 1 ? parts[0]!.start : -1]) {
    if (file[start] !== 0xff || file[start + 1] !== 0xd8) continue;
    const bytes = file.subarray(start);
    const { segments, end } = jpegIn(bytes);
    const pixelsAt = segments.find(({ marker }) => marker === SCAN)?.end;
    // It can also be only the head of one, with the pixels in the strips.
    if (pixelsAt !== undefined && end > pixelsAt && parts.every((part) => part.start >= start && part.start < start + end)) {
      return partWithTables(bytes, undefined);
    }
  }
  return undefined;
}

/** The numbers of a part, of which `perLine` stand in a line. A line begins with a new byte. Those with a point come as the bits they are made of, except the longest. */
function numbersOf(data: Uint8Array, perLine: number, lines: number, depths: readonly number[], isLittleEndian: boolean): Numbers {
  const [bits = 0] = depths;
  const isEven = depths.every((depth) => depth === bits);
  if (isEven && bits === 8) return data;
  if (isEven && [16, 32, 64].includes(bits)) {
    const bytes = Buffer.from(data.buffer, data.byteOffset, data.length - (data.length % (bits / 8)));
    if (bits === 16) {
      if (!isLittleEndian) bytes.swap16();
      return new Uint16Array(data.buffer, data.byteOffset, bytes.length / 2);
    }
    if (bits === 32) {
      if (!isLittleEndian) bytes.swap32();
      return new Uint32Array(data.buffer, data.byteOffset, bytes.length / 4);
    }
    if (!isLittleEndian) bytes.swap64();
    return new Float64Array(data.buffer, data.byteOffset, bytes.length / 8);
  }
  // A pixel of 5, 6 and 5 bits is one number of 16, with the bytes in the order of the file.
  const inPixel = isEven ? 0 : depths.reduce((sum, depth) => sum + depth, 0);
  if (isLittleEndian && inPixel === 16) Buffer.from(data.buffer, data.byteOffset, data.length).swap16();
  if (isLittleEndian && inPixel === 32) Buffer.from(data.buffer, data.byteOffset, data.length).swap32();
  if (isEven && bits === 24) {
    const numbers = new Uint32Array(perLine * lines);
    const [low, high] = isLittleEndian ? [0, 2] : [2, 0];
    for (let i = 0, at = 0; i < numbers.length; i += 1, at += 3) numbers[i] = data[at + low]! | data[at + 1]! << 8 | data[at + high]! << 16;
    return numbers;
  }
  const numbers = Math.max(...depths) < 8 ? new Uint8Array(perLine * lines) : new Uint16Array(perLine * lines);
  const lineSize = data.length / lines;
  for (let y = 0; y < lines; y += 1) {
    let at = y * lineSize;
    let held = 0;
    let heldBits = 0;
    for (let i = 0; i < perLine; i += 1) {
      const depth = depths[i % depths.length]!;
      while (heldBits < depth) {
        held = (held << 8) | (data[at] ?? 0);
        heldBits += 8;
        at += 1;
      }
      heldBits -= depth;
      numbers[y * perLine + i] = held >>> heldBits;
      held &= (1 << heldBits) - 1;
    }
  }
  return numbers;
}

/** Makes numbers with a point of the bits they are made of. */
function floatsOf(numbers: Numbers, bits: number): Numbers {
  const [after, off] = SHORT_FLOATS[bits] ?? [];
  if (after === undefined || off === undefined) return bits === 32 ? new Float32Array(numbers.buffer, numbers.byteOffset, numbers.length) : numbers;
  const one = 1 << after;
  return Float32Array.from(numbers, (number) => {
    const power = (number >> after) & (2 * off + 1);
    const part = number & (one - 1);
    const size = power === 0 ? part * 2 ** (1 - off - after)
      : power === 2 * off + 1 ? (part === 0 ? Infinity : 0) : (one + part) * 2 ** (power - off - after);
    return number >> (bits - 1) === 0 ? size : -size;
  });
}

/** Turns the differences between neighbours into the numbers. Every line of a part begins with a whole one. */
function undoDifferences(numbers: Numbers, perLine: number, perPixel: number, bits: number): void {
  if (bits === 64) {
    const whole = new BigUint64Array(numbers.buffer, numbers.byteOffset, numbers.length);
    for (let line = 0; line < whole.length; line += perLine) {
      for (let i = line + perPixel; i < line + perLine; i += 1) whole[i] = whole[i]! + whole[i - perPixel]!;
    }
    return;
  }
  const mask = bits === 32 ? -1 : (1 << bits) - 1;
  for (let line = 0; line < numbers.length; line += perLine) {
    for (let i = line + perPixel; i < line + perLine; i += 1) numbers[i] = (numbers[i]! + numbers[i - perPixel]!) & mask;
  }
}

/** The same for numbers with a point: in a line stand the highest bytes of all of them, then the next ones. Leaves the lowest byte first. */
function undoDifferencesOfBytes(data: Uint8Array, lineSize: number, perPixel: number, size: number): void {
  const count = lineSize / size;
  for (let line = 0; line + lineSize <= data.length; line += lineSize) {
    for (let i = line + perPixel; i < line + lineSize; i += 1) data[i] = data[i]! + data[i - perPixel]!;
    const sorted = data.slice(line, line + lineSize);
    for (let i = 0; i < count; i += 1) {
      for (let byte = 0; byte < size; byte += 1) data[line + i * size + byte] = sorted[(size - 1 - byte) * count + i]!;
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

/** Where a part of a page goes. What stands beside the page is left out. */
interface Place {
  readonly rgba: Uint8Array;
  readonly width: number;
  readonly x: number;
  readonly y: number;
  readonly columns: number;
  readonly lines: number;
}

/** Puts the parts of the colours where red, green and blue go, for a picture whose pixels share some of them. */
function fillShared({ rgba, width, x, y, columns, lines }: Place, data: Uint8Array, unitsInLine: number, across: number, down: number): void {
  const inUnit = across * down;
  for (let line = 0; line < lines; line += 1) {
    for (let column = 0; column < columns; column += 1) {
      const unit = (Math.floor(line / down) * unitsInLine + Math.floor(column / across)) * (inUnit + 2);
      const to = ((y + line) * width + x + column) * 4;
      rgba[to] = data[unit + (line % down) * across + (column % across)]!;
      rgba[to + 1] = data[unit + inUnit]!;
      rgba[to + 2] = data[unit + inUnit + 1]!;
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

function isNumberKnown(bits: number, format: number): boolean {
  if (format === FLOAT) return [16, 24, 32, 64].includes(bits);
  return format <= 4 && ((bits >= 1 && bits <= 16) || bits === 32);
}

function pixelsOf(utif: Utif, file: Uint8Array<ArrayBuffer>, page: Page): Pixels {
  checkSize(first(page, WIDTH, 0), first(page, HEIGHT, 0));
  const compression = first(page, COMPRESSION, PLAIN);
  const isJpeg = compression === JPEG || compression === OLD_JPEG;
  const samples = first(page, SAMPLES, 1);
  const format = first(page, SAMPLE_FORMAT, 1);
  const said = tag(page, BITS) ?? [1];
  const isEven = new Set(said).size === 1;
  const colours = first(page, COLOURS, samples >= 3 ? RGB : FAX.has(compression) ? WHITE_IS_ZERO : BLACK_IS_ZERO);
  const needed = NUMBERS_OF[colours];
  const predictor = PREDICTABLE.has(compression) ? first(page, PREDICTOR, 1) : 1;
  const isApart = samples > 1 && first(page, PLANES, 1) === 2;
  const isTiled = tag(page, TILE_WIDTH) !== undefined;
  const [across = 2, down = 2] = colours === YCBCR ? tag(page, SUBSAMPLING) ?? [] : [1, 1];
  const isShared = !isJpeg && across * down > 1;

  const most = Math.max(...said);
  const isPredictorKnown = predictor === 1 || predictor === DIFFERENCES || (predictor === DIFFERENCES_OF_BYTES && format === FLOAT);

  if (!COMPRESSIONS.has(compression) || needed === undefined || !isPredictorKnown || !said.every((bits) => isNumberKnown(bits, format))
    || (!isEven && !isApart && (format === FLOAT || predictor !== 1 || most > 16))
    || (FAX.has(compression) && (most !== 1 || (samples !== 1 && !isApart)))
    || (colours === BY_PALETTE && (isJpeg || most > 16 || format === FLOAT))
    || (colours === CMYK && first(page, INKS, 1) !== 1)
    || (colours === YCBCR && isApart && across * down > 1)
    || (isShared && (samples !== 3 || !isEven || most !== 8 || predictor !== 1))
    || (compression === OLD_JPEG && first(page, OLD_JPEG_WAY, 1) !== 1)) throw ofUnknownKind();
  if (samples < needed && !isJpeg) throw damaged();

  const known = partsOf(page, isTiled, file.length);
  const wholeJpeg = compression === OLD_JPEG ? wholeOlderJpeg(file, page, known) : undefined;
  const whole = wholeJpeg && readJpeg(utif.JpegDecoder, wholeJpeg);
  const width = whole?.width ?? first(page, WIDTH, 0);
  const height = whole?.height ?? first(page, HEIGHT, 0);
  const planes = isApart && !whole ? samples : 1;
  const isOnePart = whole !== undefined || (!isTiled && known.length <= planes);
  const partWidth = isTiled && !whole ? first(page, TILE_WIDTH, 0) : width;
  const partHeight = isOnePart ? height : isTiled ? first(page, TILE_HEIGHT, 0) : Math.min(first(page, ROWS_PER_STRIP, height), height) || height;
  const besideOneAnother = Math.ceil(width / partWidth);
  const inPlane = besideOneAnother * Math.ceil(height / partHeight);
  if (!whole && known.length < inPlane * planes) throw damaged();
  checkSize(besideOneAnother * partWidth, Math.ceil(height / partHeight) * partHeight);

  const isReversed = first(page, FILL_ORDER, 1) === 2 && !isJpeg && !FAX.has(compression);
  /** Undoes the compression of a part. */
  const unpacked = ({ start, size, isCut }: Part, bitsInLine: number, lines: number, plainSize: number): Uint8Array => {
    // How long a part is that is not compressed is known without what the file says.
    const taken = compression === PLAIN ? plainSize : size;
    if (compression === PLAIN ? start + plainSize > file.length : isCut) throw damaged();
    if (isReversed) for (let at = start; at < start + taken; at += 1) file[at] = REVERSED[file[at]!]!;
    const options = tag(page, FAX_OPTIONS);
    const given: Tags = {
      [`t${WIDTH}`]: [bitsInLine],
      [`t${HEIGHT}`]: [lines],
      // What the bits mean is worked out here.
      [`t${BITS}`]: [1],
      [`t${SAMPLES}`]: [1],
      [`t${COMPRESSION}`]: [compression],
      [`t${COLOURS}`]: [BLACK_IS_ZERO],
      [`t${FILL_ORDER}`]: [first(page, FILL_ORDER, 1)],
      [`t${ROWS_PER_STRIP}`]: [lines],
      [`t${STRIPS}`]: [start],
      [`t${STRIP_SIZES}`]: [taken],
      ...(options ? { [`t${FAX_OPTIONS}`]: [...options] } : {}),
    };
    utif.decodeImage(file.buffer, given);
    // Set only for a part that was read.
    if (!given.data) throw damaged();
    return given.data;
  };

  const tables = tag(page, JPEG_TABLES);
  const headAt = first(page, OLD_JPEG_AT, -1);
  const older: OlderJpeg = {
    quantization: tag(page, OLD_JPEG_QUANTIZATION) ?? [],
    dc: tag(page, OLD_JPEG_DC) ?? [],
    ac: tag(page, OLD_JPEG_AC) ?? [],
    restartInterval: first(page, OLD_JPEG_RESTART, 0),
    samples: isApart ? 1 : samples,
    across: samples === 1 || isApart ? 1 : across,
    down: samples === 1 || isApart ? 1 : down,
    headAt: file[headAt] === 0xff && file[headAt + 1] === 0xd8 ? headAt : undefined,
  };
  const jpegOf = ({ start, size }: Part, lines: number): JpegSamples => {
    const bytes = file.subarray(start, start + size);
    return readJpeg(utif.JpegDecoder, compression === JPEG
      ? partWithTables(bytes, tables && Uint8Array.from(tables))
      : olderPart(file, older, bytes, partWidth, lines));
  };

  /** What the numbers of a pixel are, which a JPEG knows better than the entries of the page. */
  let meant = colours;
  /** Which number says how much one sees through. What stands beside the colours is only sometimes that: 1 when the colours are darker by it, 2 when not. */
  const extra = isShared ? -1 : (tag(page, EXTRA_SAMPLES) ?? []).findIndex((kind) => kind === 1 || kind === 2);
  const alpha = extra === -1 || needed + extra >= samples ? -1 : needed + extra;
  const palette = colours === BY_PALETTE ? tag(page, PALETTE) ?? [] : [];
  // The colours have 16 bits; some programs write 8.
  const shift = palette.every((part) => part < 256) ? 0 : 8;
  const makers = new Map<string, (number: number) => number>();
  /** What a number becomes in one of the places a pixel has. */
  const makerOf = (bits: number, place: number, isAlpha: boolean): ((number: number) => number) => {
    const key = `${bits} ${isAlpha ? 'alpha' : place}`;
    const made = makers.get(key);
    if (made) return made;
    const count = 2 ** bits;
    const isByPalette = meant === BY_PALETTE && !isAlpha;
    if (isByPalette && palette.length < count * 3) throw damaged();
    const maker = isByPalette ? (number: number) => palette[number + place * count]! >> shift : byteMaker(bits, format, meant === RGB && !isAlpha);
    makers.set(key, maker);
    return maker;
  };

  const rgba = new Uint8Array(width * height * 4);
  const seen = alpha === -1 ? undefined : new Uint8Array(width * height);
  /** Puts the numbers of a part in their places. `plane` says which of a pixel's these are when each has a part of its own. */
  const show = (at: Place, numbers: Numbers, perLine: number, perPixel: number, depths: readonly number[], plane: number): void => {
    const count = NUMBERS_OF[meant] ?? 0;
    for (let from = 0; from < perPixel; from += 1) {
      const sample = plane + from;
      const [into, step] = seen && sample === alpha ? [seen, 1] : [rgba, 4];
      for (const place of into === seen ? [0] : sample >= count ? [] : count === 1 ? [0, 1, 2] : [sample]) {
        const toByte = makerOf(depths[from % depths.length]!, place, into === seen);
        for (let line = 0; line < at.lines; line += 1) {
          let to = ((at.y + line) * width + at.x) * step + place;
          for (let i = line * perLine + from, end = i + at.columns * perPixel; i < end; i += perPixel, to += step) into[to] = toByte(numbers[i]!);
        }
      }
    }
  };

  for (let index = 0; index < inPlane * planes; index += 1) {
    const plane = Math.floor(index / inPlane);
    const x = (index % besideOneAnother) * partWidth;
    const y = Math.floor((index % inPlane) / besideOneAnother) * partHeight;
    const at: Place = { rgba, width, x, y, columns: Math.min(partWidth, width - x), lines: Math.min(partHeight, height - y) };
    const lines = isTiled ? partHeight : at.lines;
    const part = known[index] ?? { start: 0, size: 0, isCut: false };
    // Some programs leave out what is empty.
    if (!whole && part.start === 0 && part.size === 0) continue;
    if (isJpeg) {
      const jpeg = whole ?? jpegOf(part, lines);
      if (jpeg.width < at.columns || jpeg.height < at.lines) throw damaged();
      if (!isApart) meant = jpeg.isRgb ? RGB : jpeg.perPixel >= needed ? colours : BLACK_IS_ZERO;
      show(at, jpeg.numbers, jpeg.width * jpeg.perPixel, jpeg.perPixel, [jpeg.bits], plane);
      continue;
    }
    if (isShared) {
      const unitsInLine = Math.ceil(partWidth / across);
      const size = unitsInLine * Math.ceil(lines / down) * (across * down + 2);
      fillShared(at, unpacked(part, size * 8, 1, size), unitsInLine, across, down);
      continue;
    }
    const perPixel = isApart ? 1 : samples;
    const depths = isEven ? [said[0]!] : isApart ? [said[plane] ?? said[0]!] : Array.from({ length: samples }, (_, i) => said[i] ?? said[0]!);
    const perLine = partWidth * perPixel;
    const bitsInLine = depths.length === 1 ? perLine * depths[0]! : partWidth * depths.reduce((sum, bits) => sum + bits, 0);
    const lineSize = Math.ceil(bitsInLine / 8);
    // Some programs fill up the last strip.
    const data = unpacked(part, bitsInLine, partHeight, lineSize * lines).subarray(0, lineSize * lines);
    const [bits = 0] = depths;
    if (predictor === DIFFERENCES_OF_BYTES) undoDifferencesOfBytes(data, lineSize, perPixel, bits / 8);
    const numbers = numbersOf(data, perLine, lines, depths, file[0] === 0x49 || predictor === DIFFERENCES_OF_BYTES);
    if (predictor === DIFFERENCES) undoDifferences(numbers, perLine, perPixel, bits);
    show(at, format === FLOAT ? floatsOf(numbers, bits) : numbers, perLine, perPixel, depths, plane);
  }
  if ([WHITE_IS_ZERO, CMYK, YCBCR].includes(meant)) toRgb(rgba, meant);

  const isDarkened = tag(page, EXTRA_SAMPLES)?.[extra] === 1;
  for (let i = 0; i < rgba.length; i += 4) {
    const share = seen ? seen[i >> 2]! : 255;
    rgba[i + 3] = share;
    if (isDarkened && share > 0 && share < 255) for (let part = i; part < i + 3; part += 1) rgba[part] = Math.min(255, Math.round((rgba[part]! * 255) / share));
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
