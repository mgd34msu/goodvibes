/** Reads the pages of a TIFF. Libraries undo the compression; what the numbers mean is worked out here. */
import { inflateRawSync, zstdDecompressSync } from 'node:zlib';
import { isPhoto } from './picture-types.ts';
import { checkSize, KeptPixels, ofUnknownKind, pixelsIn, UnreadablePicture, type Pixels } from './pixels.ts';
import {
  BLACK_IS_ZERO,
  BY_PALETTE,
  byteMaker,
  CMYK,
  coloursOf,
  FLOAT,
  isLab,
  labByteMaker,
  numbersOfColour,
  RGB,
  toRgb,
  YCBCR,
} from './tiff-colours.ts';
import {
  BITS,
  COLOURS,
  COMPRESSION,
  EXTRA_SAMPLES,
  FAX_OPTIONS,
  FILL_ORDER,
  first,
  HEIGHT,
  INKS,
  JPEG_TABLES,
  OLD_JPEG_AC,
  OLD_JPEG_AT,
  OLD_JPEG_DC,
  OLD_JPEG_QUANTIZATION,
  OLD_JPEG_RESTART,
  OLD_JPEG_WAY,
  ORIENTATION,
  pagesIn,
  PALETTE,
  partsOf,
  PLANES,
  PREDICTOR,
  ROWS_PER_STRIP,
  SAMPLE_FORMAT,
  SAMPLES,
  STRIP_SIZES,
  STRIPS,
  SUBSAMPLING,
  tag,
  TILE_HEIGHT,
  TILE_WIDTH,
  WIDTH,
  type Page,
  type Part,
} from './tiff-entries.ts';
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

type Numbers = Uint8Array | Uint8ClampedArray | Uint16Array | Uint32Array | Float32Array | Float64Array;

export interface TiffPage {
  readonly pixels: Pixels;
  readonly isPhoto: boolean;
  /** As `turned` takes it. */
  readonly orientation: number;
}

const PLAIN = 1;
const FAX: ReadonlySet<number> = new Set([2, 3, 4]);
const OLD_JPEG = 6;
const JPEG = 7;
const ZSTANDARD = 50_000;
const WEBP = 50_001;
const DEFLATE: ReadonlySet<number> = new Set([8, 32_946]);
/** The first is LZW. Only with these can a number be the difference to the one before it. */
const PREDICTABLE: ReadonlySet<number> = new Set([5, ...DEFLATE, ZSTANDARD]);
const COMPRESSIONS: ReadonlySet<number> = new Set([PLAIN, ...FAX, OLD_JPEG, JPEG, 32_773, WEBP, ...PREDICTABLE]);
/** With these each part of a page is a picture of its own. */
const PICTURES: ReadonlySet<number> = new Set([OLD_JPEG, JPEG, WEBP]);
const OTHER_COMPRESSIONS: Readonly<Record<number, string>> = {
  34_661: 'JBIG', 34_676: 'SGILog', 34_677: 'SGILog', 34_712: 'JPEG 2000', 34_887: 'LERC', 34_925: 'LZMA', 50_002: 'JPEG XL', 52_546: 'JPEG XL',
};
const OTHER_COLOURS: Readonly<Record<number, string>> = {
  4: 'a mask', 32_803: 'the raw picture of a camera', 32_844: 'in the colours of LogLuv', 32_845: 'in the colours of LogLuv', 34_892: 'the raw picture of a camera',
};

const DIFFERENCES = 2;
const DIFFERENCES_OF_BYTES = 3;

/** How many bits of the short ones come after the point, and what is taken off the power of two. */
const SHORT_FLOATS: Readonly<Record<number, readonly [number, number]>> = { 16: [10, 15], 24: [16, 63] };

const REVERSED = Uint8Array.from({ length: 256 }, (_, byte) => {
  let reversed = 0;
  for (let bit = 0; bit < 8; bit += 1) if ((byte & (1 << bit)) !== 0) reversed |= 0x80 >> bit;
  return reversed;
});

const damaged = (): UnreadablePicture => new UnreadablePicture('It is damaged.');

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

/** So many lines of a page are made at a time: a strip can be the whole page. */
const LINES_AT_ONCE = 64;

/** Lines of a page while they are made. */
interface Lines {
  /** Which ones, counted in the row of parts they are in. */
  readonly from: number;
  readonly to: number;
  readonly width: number;
  readonly rgba: Uint8Array;
  /** How much of each pixel is seen, when the page says so. */
  readonly seen: Uint8Array | undefined;
}

/** A part of a page whose compression is undone. What stands beside the page is left out. */
interface OpenPart {
  readonly x: number;
  readonly columns: number;
  /** The place of its first number among those of a pixel. */
  readonly plane: number;
  readonly perLine: number;
  readonly perPixel: number;
  readonly depths: readonly number[];
  /** How many pixels beside and below one another share a number, when it is a colour of its own. */
  readonly across: number;
  readonly down: number;
  /** The numbers of some of its lines. Each line can be asked for once. */
  numbers(from: number, to: number): Numbers;
}

/** The same for a page whose pixels share the parts of the colours, and have all of them side by side. */
interface SharedPart {
  readonly x: number;
  readonly columns: number;
  readonly units: Uint8Array;
  readonly unitsInLine: number;
}

/** Puts the parts of the colours where red, green and blue go, for a picture whose pixels share some of them. */
function fillShared({ from, to, width, rgba }: Lines, { x, columns, units, unitsInLine }: SharedPart, across: number, down: number): void {
  const inUnit = across * down;
  for (let line = from; line < to; line += 1) {
    for (let column = 0; column < columns; column += 1) {
      const unit = (Math.floor(line / down) * unitsInLine + Math.floor(column / across)) * (inUnit + 2);
      const at = ((line - from) * width + x + column) * 4;
      rgba[at] = units[unit + (line % down) * across + (column % across)]!;
      rgba[at + 1] = units[unit + inUnit]!;
      rgba[at + 2] = units[unit + inUnit + 1]!;
    }
  }
}

function isNumberKnown(bits: number, format: number): boolean {
  if (format === FLOAT) return [16, 24, 32, 64].includes(bits);
  return format <= 4 && ((bits >= 1 && bits <= 16) || bits === 32);
}

/** What a page says about its numbers. */
interface Meaning {
  readonly compression: number;
  readonly colours: number;
  readonly samples: number;
  readonly format: number;
  /** How many bits a number has, for each number of a pixel. */
  readonly bits: readonly number[];
  readonly predictor: number;
  /** Whether each number of a pixel has parts of its own. */
  readonly isApart: boolean;
  /** How many pixels share the numbers for the colour. */
  readonly across: number;
  readonly down: number;
}

function meaningOf(page: Page): Meaning {
  const compression = first(page, COMPRESSION, PLAIN);
  const samples = first(page, SAMPLES, 1);
  const colours = coloursOf(page);
  const [across = 2, down = 2] = colours === YCBCR ? tag(page, SUBSAMPLING) ?? [] : [1, 1];
  return {
    compression,
    colours,
    samples,
    format: first(page, SAMPLE_FORMAT, 1),
    bits: tag(page, BITS) ?? [1],
    predictor: PREDICTABLE.has(compression) ? first(page, PREDICTOR, 1) : 1,
    isApart: samples > 1 && first(page, PLANES, 1) === 2,
    across: Math.max(1, across),
    down: Math.max(1, down),
  };
}

/** Why a page can't be read, so that it goes after "It is"; `undefined` when it can. */
function whyUnknown(page: Page, { compression, colours, samples, format, bits, predictor, isApart, across, down }: Meaning): string | undefined {
  const most = Math.max(...bits);
  const isEven = new Set(bits).size === 1;
  const isPicture = PICTURES.has(compression);
  if (!COMPRESSIONS.has(compression)) {
    const name = OTHER_COMPRESSIONS[compression];
    return name ? `compressed with ${name}` : `compressed in an unusual way (number ${compression})`;
  }
  if (numbersOfColour(colours, samples) === undefined) return OTHER_COLOURS[colours] ?? `in unusual colours (number ${colours})`;
  if (predictor !== 1 && predictor !== DIFFERENCES && !(predictor === DIFFERENCES_OF_BYTES && format === FLOAT)) return `compressed in an unusual way (predictor ${predictor})`;
  if (!bits.every((one) => isNumberKnown(one, format)) || (isLab(colours) && (format === FLOAT || most > 16))) return `made of an unusual kind of numbers with ${most} bits`;
  if (!isEven && !isApart && (format === FLOAT || predictor !== 1 || most > 16)) return 'made of numbers of different sizes';
  if (FAX.has(compression) && (most !== 1 || (samples !== 1 && !isApart))) return 'compressed as a fax without being black and white';
  if (colours === BY_PALETTE && (isPicture || most > 16 || format === FLOAT)) return 'a picture with a palette of an unusual kind';
  if (colours === CMYK && first(page, INKS, 1) !== 1) return 'made for other inks than cyan, magenta, yellow and black';
  if (compression === WEBP && isApart) return 'a WebP with its colours apart';
  if (across * down > 1 && !isPicture && !isApart && (samples !== 3 || !isEven || most !== 8 || predictor !== 1)) return 'in colours several pixels share, in an unusual form';
  if (compression === OLD_JPEG && first(page, OLD_JPEG_WAY, 1) !== 1) return 'a JPEG with exact numbers in the older form';
  return undefined;
}

async function pixelsOf(utif: Utif, file: Uint8Array<ArrayBuffer>, page: Page, maxSide: number): Promise<Pixels> {
  checkSize(first(page, WIDTH, 0), first(page, HEIGHT, 0), 0);
  const meaning = meaningOf(page);
  const { compression, colours, samples, format, bits: said, predictor, isApart, across, down } = meaning;
  const why = whyUnknown(page, meaning);
  if (why !== undefined) throw ofUnknownKind(why);
  const isPicture = PICTURES.has(compression);
  const isEven = new Set(said).size === 1;
  const needed = numbersOfColour(colours, samples)!;
  const isShared = !isPicture && !isApart && across * down > 1;
  const isTiled = tag(page, TILE_WIDTH) !== undefined;
  if (samples < needed && !isPicture) throw damaged();

  const known = partsOf(page, isTiled, file.length);
  const wholeJpeg = compression === OLD_JPEG ? wholeOlderJpeg(file, page, known) : undefined;
  const whole = wholeJpeg && await readJpeg(utif.JpegDecoder, wholeJpeg, colours);
  const width = whole?.width ?? first(page, WIDTH, 0);
  const height = whole?.height ?? first(page, HEIGHT, 0);
  const planes = isApart && !whole ? samples : 1;
  const isOnePart = whole !== undefined || (!isTiled && known.length <= planes);
  const partWidth = isTiled && !whole ? first(page, TILE_WIDTH, 0) : width;
  const partHeight = isOnePart ? height : isTiled ? first(page, TILE_HEIGHT, 0) : Math.min(first(page, ROWS_PER_STRIP, height), height) || height;
  const besideOneAnother = Math.ceil(width / partWidth);
  const rows = Math.ceil(height / partHeight);
  const inPlane = besideOneAnother * rows;
  if (!whole && known.length < inPlane * planes) throw damaged();
  /** What a row of parts takes when it is unpacked. While that is done, it can be there twice. */
  const rowBytes = whole ? 0 : besideOneAnother * partWidth * partHeight * samples * Math.max(...said) / 8;
  const kept = new KeptPixels(width, height, { maxSide, otherBytes: rowBytes * 2 });

  const isReversed = first(page, FILL_ORDER, 1) === 2 && !isPicture && !FAX.has(compression);
  /** Undoes the compression of a part. `needed` is how many bytes of it the page can't do without. */
  const unpacked = ({ start, size, isCut }: Part, bitsInLine: number, lines: number, neededSize: number): Uint8Array => {
    // How long a part is that is not compressed is known without what the file says.
    const taken = compression === PLAIN ? neededSize : size;
    if (compression === PLAIN ? start + neededSize > file.length : isCut) throw damaged();
    if (isReversed) for (let at = start; at < start + taken; at += 1) file[at] = REVERSED[file[at]!]!;
    if (compression === ZSTANDARD || DEFLATE.has(compression)) {
      const length = Math.ceil(bitsInLine / 8) * lines;
      const packed = file.subarray(start, start + taken);
      // A part can hold more than belongs to the page.
      const options = { maxOutputLength: length * 2 };
      const all = compression === ZSTANDARD ? zstdDecompressSync(packed, options) : inflateRawSync(packed.subarray(2), options);
      if (all.length < neededSize) throw damaged();
      // Numbers of several bytes are read where they stand, so they have to begin at a round place.
      if (all.length >= length && all.byteOffset % 8 === 0) return new Uint8Array(all.buffer, all.byteOffset, length);
      const data = new Uint8Array(length);
      data.set(all.subarray(0, length));
      return data;
    }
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
  /** Reads a part that is a picture of its own, which should have so many pixels. */
  const pictureOf = async ({ start, size }: Part, columns: number, lines: number): Promise<JpegSamples> => {
    const bytes = file.subarray(start, start + size);
    if (compression === WEBP) {
      const { rgba: numbers, ...sides } = await pixelsIn(bytes);
      return { ...sides, perPixel: 4, bits: 8, numbers, isRgb: true };
    }
    return readJpeg(utif.JpegDecoder, compression === JPEG
      ? partWithTables(bytes, tables && Uint8Array.from(tables))
      : olderPart(file, older, bytes, columns, lines), colours);
  };

  /** What the numbers of a pixel are, which a JPEG knows better than the entries of the page: brightness is no longer apart in it. */
  let meant = isPicture && !isApart && colours === YCBCR ? RGB : colours;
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
    const maker = isByPalette ? (number: number) => palette[number + place * count]! >> shift
      : isLab(meant) && !isAlpha ? labByteMaker(page, meant, bits, place) : byteMaker(bits, format, meant === RGB && !isAlpha);
    makers.set(key, maker);
    return maker;
  };

  /** Puts numbers of a part in their places. */
  const show = ({ from, to, rgba, seen }: Lines, part: OpenPart): void => {
    const { x, columns, plane, perLine, perPixel, depths } = part;
    const firstLine = Math.floor(from / part.down);
    const numbers = part.numbers(firstLine, Math.ceil(to / part.down));
    const count = numbersOfColour(meant, samples) ?? 0;
    for (let nth = 0; nth < perPixel; nth += 1) {
      const sample = plane + nth;
      const [into, step] = seen && sample === alpha ? [seen, 1] : [rgba, 4];
      for (const place of into === seen ? [0] : sample >= count ? [] : count === 1 ? [0, 1, 2] : [sample]) {
        const toByte = makerOf(depths[nth % depths.length]!, place, into === seen);
        for (let line = from; line < to; line += 1) {
          let at = ((line - from) * width + x) * step + place;
          const start = (Math.floor(line / part.down) - firstLine) * perLine + nth;
          if (part.across > 1) {
            for (let column = 0; column < columns; column += 1, at += step) into[at] = toByte(numbers[start + Math.floor(column / part.across)]!);
          } else {
            for (let i = start, end = start + columns * perPixel; i < end; i += perPixel, at += step) into[at] = toByte(numbers[i]!);
          }
        }
      }
    }
  };

  /** Undoes the compression of a part. `shownLines` is how many of its lines are on the page. */
  const opened = async (part: Part, plane: number, x: number, shownLines: number): Promise<OpenPart | SharedPart> => {
    const columns = Math.min(partWidth, width - x);
    const lines = isTiled ? partHeight : shownLines;
    // Apart from the others, the numbers for the colour make a smaller picture. Some programs write a full one all the same.
    const canBeSmaller = isApart && across * down > 1 && (plane === 1 || plane === 2);
    const smallWidth = canBeSmaller ? Math.ceil(partWidth / across) : partWidth;
    const smallLines = canBeSmaller ? Math.ceil(lines / down) : lines;
    if (isPicture) {
      const picture = whole ?? await pictureOf(part, smallWidth, smallLines);
      const isSmaller = canBeSmaller && (picture.width < partWidth || picture.height < lines);
      const share = isSmaller ? { across, down } : { across: 1, down: 1 };
      if (picture.width < Math.ceil(columns / share.across) || picture.height < Math.ceil(shownLines / share.down) || (isSmaller && picture.perPixel !== 1)) throw damaged();
      if (!isApart) meant = picture.isRgb ? RGB : picture.perPixel >= needed ? colours : BLACK_IS_ZERO;
      const { perPixel, bits, numbers } = picture;
      const perLine = picture.width * perPixel;
      return { x, columns, plane, perLine, perPixel, depths: [bits], ...share, numbers: (from, to) => numbers.subarray(from * perLine, to * perLine) };
    }
    if (isShared) {
      const unitsInLine = Math.ceil(partWidth / across);
      const size = unitsInLine * Math.ceil(lines / down) * (across * down + 2);
      return { x, columns, units: unpacked(part, size * 8, 1, size), unitsInLine };
    }
    const perPixel = isApart ? 1 : samples;
    const depths = isEven ? [said[0]!] : isApart ? [said[plane] ?? said[0]!] : Array.from({ length: samples }, (_, i) => said[i] ?? said[0]!);
    const [bits = 0] = depths;
    const bitsIn = (columns: number): number => (depths.length === 1 ? columns * perPixel * bits : columns * depths.reduce((sum, one) => sum + one, 0));
    const fullLine = Math.ceil(bitsIn(partWidth) / 8);
    const smallLine = Math.ceil(bitsIn(smallWidth) / 8);
    const smallSize = smallLine * smallLines;
    // Some programs fill up the last strip.
    const whatThereIs = compression === PLAIN && canBeSmaller && part.size < fullLine * lines
      ? unpacked(part, bitsIn(smallWidth), smallLines, smallSize)
      : unpacked(part, bitsIn(partWidth), partHeight, compression !== PLAIN && canBeSmaller ? smallSize : fullLine * lines);
    const isSmaller = canBeSmaller && !whatThereIs.subarray(smallSize).some((byte) => byte !== 0);
    const lineSize = isSmaller ? smallLine : fullLine;
    const perLine = (isSmaller ? smallWidth : partWidth) * perPixel;
    return {
      x, columns, plane, perLine, perPixel, depths, across: isSmaller ? across : 1, down: isSmaller ? down : 1,
      numbers: (from, to) => {
        const data = whatThereIs.subarray(from * lineSize, to * lineSize);
        if (predictor === DIFFERENCES_OF_BYTES) undoDifferencesOfBytes(data, lineSize, perPixel, bits / 8);
        const numbers = numbersOf(data, perLine, to - from, depths, file[0] === 0x49 || predictor === DIFFERENCES_OF_BYTES);
        if (predictor === DIFFERENCES) undoDifferences(numbers, perLine, perPixel, bits);
        return format === FLOAT ? floatsOf(numbers, bits) : numbers;
      },
    };
  };

  const isDarkened = tag(page, EXTRA_SAMPLES)?.[extra] === 1;
  const finish = (rgba: Uint8Array, seen: Uint8Array | undefined): void => {
    toRgb(rgba, meant);
    for (let i = 0; i < rgba.length; i += 4) {
      const share = seen ? seen[i >> 2]! : 255;
      rgba[i + 3] = share;
      if (isDarkened && share > 0 && share < 255) for (let part = i; part < i + 3; part += 1) rgba[part] = Math.min(255, Math.round((rgba[part]! * 255) / share));
    }
  };

  // Pixels that share a colour are made together.
  const atOnce = Math.ceil(LINES_AT_ONCE / down) * down;
  for (let row = 0; row < rows; row += 1) {
    const lines = Math.min(partHeight, height - row * partHeight);
    const parts: (OpenPart | SharedPart)[] = [];
    for (let plane = 0; plane < planes; plane += 1) {
      for (let column = 0; column < besideOneAnother; column += 1) {
        const part = known[plane * inPlane + row * besideOneAnother + column] ?? { start: 0, size: 0, isCut: false };
        // Some programs leave out what is empty.
        if (whole || part.start !== 0 || part.size !== 0) parts.push(await opened(part, plane, column * partWidth, lines));
      }
    }
    for (let from = 0; from < lines; from += atOnce) {
      const to = Math.min(from + atOnce, lines);
      const made: Lines = { from, to, width, rgba: kept.next(to - from), seen: alpha === -1 ? undefined : new Uint8Array((to - from) * width) };
      for (const part of parts) {
        if ('units' in part) fillShared(made, part, across, down);
        else show(made, part);
      }
      finish(made.rgba, made.seen);
      kept.add(made.rgba);
    }
  }
  return kept.pixels;
}

/** The pages. Each is read only when it is asked for, since one can be large, and fails without the others when it can't be read. */
export function tiffPages(utif: Utif, bytes: Uint8Array, maxSide: number): ReadonlyArray<() => Promise<TiffPage>> {
  const file = new Uint8Array(bytes);
  const pictures = pagesIn(new DataView(file.buffer)).filter((page) => tag(page, WIDTH) && tag(page, HEIGHT));
  // The file can hold small copies of its pages, and masks for them.
  const pages = pictures.filter((page) => (first(page, 254, 0) & 5) === 0);
  return (pages.length > 0 ? pages : pictures).map((page) => async () => {
    const compression = first(page, COMPRESSION, PLAIN);
    const [part] = compression === WEBP ? partsOf(page, tag(page, TILE_WIDTH) !== undefined, file.length) : [];
    return {
      pixels: await pixelsOf(utif, file, page, maxSide),
      isPhoto: part ? isPhoto('image/webp', file.subarray(part.start, part.start + part.size)) : PICTURES.has(compression),
      orientation: first(page, ORIENTATION, 1),
    };
  });
}
