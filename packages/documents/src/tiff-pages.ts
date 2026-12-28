/** Reads the pages of a TIFF. Others undo the compression; what the numbers mean is worked out here. */
import { logLuvBytes } from './log-luv.ts';
import { checkSize, KeptPixels, ofUnknownKind, UnreadablePicture, type Pixels } from './pixels.ts';
import {
  BLACK_IS_ZERO,
  BY_PALETTE,
  byteMaker,
  CMYK,
  coloursOf,
  inksOf,
  isLab,
  labByteMaker,
  LOG_L,
  LOG_LUV,
  numbersOfColour,
  RGB,
  toRgb,
  YCBCR,
  type Ink,
} from './tiff-colours.ts';
import {
  BITS,
  COMPRESSION,
  EXTRA_SAMPLES,
  first,
  HEIGHT,
  INK_COUNT,
  INKS,
  KIND,
  ORIENTATION,
  pagesIn,
  PALETTE,
  partsOf,
  PLANES,
  PREDICTOR,
  ROWS_PER_STRIP,
  SAMPLE_FORMAT,
  SAMPLES,
  SUBSAMPLING,
  tag,
  TILE_HEIGHT,
  TILE_WIDTH,
  WIDTH,
  type Page,
  type Part,
} from './tiff-entries.ts';
import { readJpeg } from './tiff-jpegs.ts';
import { FLOAT, isNumberKnown, kindRead, numbersOf, type Differences, type NumberKind, type Numbers, type PictureSamples } from './tiff-numbers.ts';
import { isPhotoPart, OLD_JPEG, pictureReaderOf, PICTURES, wholeOlderJpeg } from './tiff-pictures.ts';
import { OF_BYTES, PLAIN, PREDICTABLE, unpackerOf, type Utif } from './tiff-unpack.ts';

export interface TiffPage {
  readonly pixels: Pixels;
  readonly isPhoto: boolean;
  /** As `turned` takes it. */
  readonly orientation: number;
}

const DIFFERENCES: Readonly<Record<number, Differences>> = {
  2: { isOfBytes: false, distance: 1 }, 34_892: { isOfBytes: false, distance: 2 }, 34_893: { isOfBytes: false, distance: 4 },
  3: { isOfBytes: true, distance: 1 }, 34_894: { isOfBytes: true, distance: 2 }, 34_895: { isOfBytes: true, distance: 4 },
};

/** As the light fell on its cells, each of which sees one colour, and with all of them for each pixel. */
const CAMERA: ReadonlySet<number> = new Set([32_803, 34_892]);

const damaged = (): UnreadablePicture => new UnreadablePicture('It is damaged.');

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
  /** How much red, green and blue the inks leave that are printed on it, when it isn't only the usual four. */
  readonly left: Float32Array | undefined;
}

/** A part of a page whose compression is undone. What stands beside the page is left out. */
interface OpenPart {
  readonly x: number;
  readonly columns: number;
  /** The place of its first number among those of a pixel. */
  readonly plane: number;
  readonly perLine: number;
  readonly perPixel: number;
  /** How many of them are those of the page. */
  readonly used: number;
  /** What each number of a pixel is, or one for all of them. */
  readonly kinds: readonly NumberKind[];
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

/** What a page says about its numbers. */
interface Meaning {
  readonly compression: number;
  readonly colours: number;
  readonly samples: number;
  /** What each number of a pixel is. */
  readonly kinds: readonly NumberKind[];
  /** The number for how they were made smaller. */
  readonly predictor: number;
  /** Whether each number of a pixel has parts of its own. */
  readonly isApart: boolean;
  /** How many pixels share the numbers for the colour. */
  readonly across: number;
  readonly down: number;
  /** What it is printed with, when it isn't only the usual four. */
  readonly inks: readonly Ink[] | undefined;
}

function meaningOf(page: Page): Meaning {
  const compression = first(page, COMPRESSION, PLAIN);
  const samples = first(page, SAMPLES, 1);
  const colours = coloursOf(page);
  const [across = 2, down = 2] = colours === YCBCR ? tag(page, SUBSAMPLING) ?? [] : [1, 1];
  const predictor = PREDICTABLE.has(compression) ? first(page, PREDICTOR, 1) : 1;
  const bits = tag(page, BITS) ?? [1];
  // Differences of bytes are only for numbers with a point. Some programs don't say more.
  const formats = tag(page, SAMPLE_FORMAT) ?? [DIFFERENCES[predictor]?.isOfBytes ? FLOAT : 1];
  const inkCount = first(page, INK_COUNT, samples - (tag(page, EXTRA_SAMPLES)?.length ?? 0));
  return {
    compression,
    colours,
    samples,
    kinds: Array.from({ length: Math.min(samples, 0xffff) }, (_, i) => ({ bits: bits[i] ?? bits[0]!, format: formats[i] ?? formats[0]! })),
    predictor,
    isApart: samples > 1 && first(page, PLANES, 1) === 2,
    across: Math.max(1, across),
    down: Math.max(1, down),
    inks: colours === CMYK && first(page, INKS, 1) !== 1 ? inksOf(page, Math.min(samples, Math.max(1, inkCount))) : undefined,
  };
}

/** Why a page can't be read, so that it goes after "It is"; `undefined` when it can. */
function whyUnknown({ compression, colours, samples, kinds, predictor }: Meaning): string | undefined {
  if (!OF_BYTES.has(compression) && !PICTURES.has(compression)) return `compressed in an unusual way (number ${compression})`;
  if (numbersOfColour(colours, samples) === undefined) return CAMERA.has(colours) ? 'the raw picture of a camera' : `in unusual colours (number ${colours})`;
  if (predictor !== 1 && !DIFFERENCES[predictor]) return `compressed in an unusual way (predictor ${predictor})`;
  const unknown = kinds.find((kind) => !isNumberKnown(kind));
  return unknown && !PICTURES.has(compression) ? `made of an unusual kind of numbers with ${unknown.bits} bits` : undefined;
}

async function pixelsOf(utif: Utif, file: Uint8Array<ArrayBuffer>, page: Page, maxSide: number): Promise<Pixels> {
  checkSize(first(page, WIDTH, 0), first(page, HEIGHT, 0), 0);
  const meaning = meaningOf(page);
  const { compression, colours, samples, kinds, isApart, across, down, inks } = meaning;
  const why = whyUnknown(meaning);
  if (why !== undefined) throw ofUnknownKind(why);
  const [kind] = kinds;
  if (!kind) throw damaged();
  const differences = DIFFERENCES[meaning.predictor];
  const isPicture = PICTURES.has(compression);
  const isEven = kinds.every(({ bits, format }) => bits === kind.bits && format === kind.format);
  const needed = inks?.length ?? numbersOfColour(colours, samples)!;
  const isShared = !isPicture && !isApart && across * down > 1 && samples === 3;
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
  const rowBytes = whole ? 0 : besideOneAnother * partWidth * partHeight * samples * Math.max(...kinds.map(({ bits }) => bits)) / 8;
  const kept = new KeptPixels(width, height, { maxSide, otherBytes: rowBytes * 2 });

  const unpacked = unpackerOf(utif, file, page, compression);
  const pictureOf = pictureReaderOf(utif.JpegDecoder, file, page, { compression, colours, perPixel: isApart ? 1 : samples, kind, across, down });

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
  const makerOf = (kind: NumberKind, place: number, isAlpha: boolean): ((number: number) => number) => {
    const key = `${kind.bits} ${kind.format} ${isAlpha ? 'alpha' : place}`;
    const made = makers.get(key);
    if (made) return made;
    const isSmall = kind.format !== FLOAT && kind.bits <= 16;
    const count = isSmall ? 2 ** kind.bits : Math.floor(palette.length / 3);
    const isByPalette = meant === BY_PALETTE && !isAlpha;
    if (isByPalette && (count === 0 || palette.length < count * 3)) throw damaged();
    const maker = isByPalette ? (number: number) => palette[(isSmall ? number : Math.max(0, Math.min(count - 1, Math.floor(number)))) + place * count]! >> shift
      : isLab(meant) && !isAlpha ? labByteMaker(page, meant, kind, place) : byteMaker(kind, meant === RGB && !isAlpha);
    makers.set(key, maker);
    return maker;
  };

  /** Puts numbers of a part in their places. */
  const show = ({ from, to, rgba, seen, left }: Lines, part: OpenPart): void => {
    const { x, columns, plane, perLine, perPixel, kinds } = part;
    const firstLine = Math.floor(from / part.down);
    const numbers = part.numbers(firstLine, Math.ceil(to / part.down));
    const count = inks?.length ?? numbersOfColour(meant, samples) ?? 0;
    // A part that is a picture of its own can leave out how much of it is seen.
    if (seen && !isApart && alpha >= part.used) for (let at = x; at < seen.length; at += width) seen.fill(255, at, at + columns);
    for (let nth = 0; nth < part.used; nth += 1) {
      const sample = plane + nth;
      const kind = kinds[nth % kinds.length]!;
      const ink = inks?.[sample];
      if (left && ink) {
        const toByte = makerOf(kind, 0, false);
        for (let line = from; line < to; line += 1) {
          const start = (Math.floor(line / part.down) - firstLine) * perLine + nth;
          for (let column = 0, at = ((line - from) * width + x) * 3; column < columns; column += 1, at += 3) {
            const share = toByte(numbers[start + column * perPixel]!) / 255;
            for (let place = 0; place < 3; place += 1) left[at + place]! *= 1 - share * (1 - ink[place]!);
          }
        }
        continue;
      }
      const [into, step] = seen && sample === alpha ? [seen, 1] : [rgba, 4];
      for (const place of into === seen ? [0] : sample >= count ? [] : count === 1 ? [0, 1, 2] : [sample]) {
        const toByte = makerOf(kind, place, into === seen);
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
      const picture: PictureSamples = whole ?? await pictureOf(part, smallWidth, smallLines, isApart ? plane : undefined);
      const isSmaller = canBeSmaller && (picture.width < partWidth || picture.height < lines);
      const share = isSmaller ? { across, down } : { across: 1, down: 1 };
      if (picture.width < Math.ceil(columns / share.across) || picture.height < Math.ceil(shownLines / share.down)) throw damaged();
      if (!isApart) meant = picture.isRgb ? RGB : picture.perPixel >= needed ? colours : BLACK_IS_ZERO;
      const { perPixel, bits, format = 1, numbers } = picture;
      const perLine = picture.width * perPixel;
      return { x, columns, plane, perLine, perPixel, used: isApart ? 1 : perPixel, kinds: [{ bits, format }], ...share, numbers: (from, to) => numbers.subarray(from * perLine, to * perLine) };
    }
    if (isShared) return { x, columns, ...unitsOf(part, lines) };
    const perPixel = isApart ? 1 : samples;
    const ownKinds = isApart ? [kinds[plane]!] : isEven ? [kind] : kinds;
    const bitsIn = (columns: number): number => (ownKinds.length === 1 ? columns * perPixel * ownKinds[0]!.bits : columns * ownKinds.reduce((sum, one) => sum + one.bits, 0));
    const fullLine = Math.ceil(bitsIn(partWidth) / 8);
    const smallLine = Math.ceil(bitsIn(smallWidth) / 8);
    const smallSize = smallLine * smallLines;
    // Some programs fill up the last strip.
    const whatThereIs = compression === PLAIN && canBeSmaller && part.size < fullLine * lines
      ? unpacked({ part, bitsInLine: bitsIn(smallWidth), lines: smallLines, needed: smallSize })
      : unpacked({ part, bitsInLine: bitsIn(partWidth), lines: partHeight, needed: compression !== PLAIN && canBeSmaller ? smallSize : fullLine * lines });
    const isSmaller = canBeSmaller && !whatThereIs.subarray(smallSize).some((byte) => byte !== 0);
    const lineSize = isSmaller ? smallLine : fullLine;
    const perLine = (isSmaller ? smallWidth : partWidth) * perPixel;
    return {
      x, columns, plane, perLine, perPixel, used: perPixel, kinds: ownKinds.map(kindRead), across: isSmaller ? across : 1, down: isSmaller ? down : 1,
      numbers: (from, to) => numbersOf({
        data: whatThereIs.subarray(from * lineSize, to * lineSize), perLine, lines: to - from, kinds: ownKinds, perPixel, isLittleEndian: page.isLittleEndian, differences,
      }),
    };
  };

  /** The brightness of some pixels, and then their colour, as bytes. */
  const unitsOf = (part: Part, lines: number): { readonly units: Uint8Array; readonly unitsInLine: number } => {
    const unitsInLine = Math.ceil(partWidth / across);
    const inLine = unitsInLine * (across * down + 2);
    const count = inLine * Math.ceil(lines / down);
    const lineSize = Math.ceil((inLine * kind.bits) / 8);
    const data = unpacked({ part, bitsInLine: lineSize * 8, lines: count / inLine, needed: lineSize * (count / inLine) });
    // A line of differences ends before the pixels of a line do. That is how the programs do it that write them.
    const perLine = differences ? isTiled ? partWidth * 3 : inLine / down : inLine;
    if (count % perLine !== 0) throw damaged();
    const numbers = numbersOf({ data, perLine, lines: count / perLine, kinds: [kind], perPixel: 3, isLittleEndian: page.isLittleEndian, differences });
    return { unitsInLine, units: kind.bits === 8 && numbers instanceof Uint8Array ? numbers : Uint8Array.from(numbers, makerOf(kindRead(kind), 0, false)) };
  };

  const isLogLuv = !isPicture && (colours === LOG_L || colours === LOG_LUV);
  if (isLogLuv) meant = colours === LOG_L ? BLACK_IS_ZERO : RGB;
  /** What the lights of LogLuv look like. Its three numbers are read together, also when they have parts of their own. */
  const seenLights = (parts: readonly OpenPart[]): OpenPart => {
    const [part] = parts;
    const readKind = part?.kinds[0];
    if (!part || !readKind || (isApart && parts.length < samples)) throw damaged();
    const perPixel = isApart ? parts.length : part.perPixel;
    const perLine = (part.perLine / part.perPixel) * perPixel;
    return {
      ...part, perLine, perPixel, used: perPixel, kinds: [{ bits: 8, format: 1 }],
      numbers: (from, to) => {
        const [own, ...others] = parts.map((one) => one.numbers(from, to));
        if (!own || others.length === 0) return logLuvBytes(own ?? new Uint8Array(0), readKind, perPixel);
        const all = new Float64Array(own.length * perPixel);
        [own, ...others].forEach((numbers, place) => {
          for (let i = 0; i < own.length; i += 1) all[i * perPixel + place] = numbers[i]!;
        });
        return logLuvBytes(all, readKind, perPixel);
      },
    };
  };

  const isDarkened = tag(page, EXTRA_SAMPLES)?.[extra] === 1;
  const finish = ({ rgba, seen, left }: Lines): void => {
    if (left) for (let i = 0, from = 0; i < rgba.length; i += 4, from += 3) for (let place = 0; place < 3; place += 1) rgba[i + place] = left[from + place]! * 255 + 0.5;
    else toRgb(rgba, meant);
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
    const shown = isLogLuv
      ? [...new Set(parts.map(({ x }) => x))].map((x) => seenLights(parts.filter((part): part is OpenPart => 'plane' in part && part.x === x)))
      : parts;
    for (let from = 0; from < lines; from += atOnce) {
      const to = Math.min(from + atOnce, lines);
      const count = (to - from) * width;
      const made: Lines = {
        from, to, width, rgba: kept.next(to - from), seen: alpha === -1 ? undefined : new Uint8Array(count), left: inks && meant === CMYK ? new Float32Array(count * 3).fill(1) : undefined,
      };
      for (const part of shown) {
        if ('units' in part) fillShared(made, part, across, down);
        else show(made, part);
      }
      finish(made);
      kept.add(made.rgba);
    }
  }
  return kept.pixels;
}

/** The pages. Each is read only when it is asked for, since one can be large, and fails without the others when it can't be read. */
export function tiffPages(utif: Utif, bytes: Uint8Array, maxSide: number): ReadonlyArray<() => Promise<TiffPage>> {
  const file = new Uint8Array(bytes);
  const pictures = pagesIn(new DataView(file.buffer)).pages.filter((page) => tag(page, WIDTH) && tag(page, HEIGHT));
  // The file can hold small copies of its pages, and masks for them.
  const pages = pictures.filter((page) => (first(page, KIND, 0) & 5) === 0);
  return (pages.length > 0 ? pages : pictures).map((page) => async () => {
    // Some programs leave out what is empty.
    const { start, size } = partsOf(page, tag(page, TILE_WIDTH) !== undefined, file.length).find((part) => part.size > 0) ?? { start: 0, size: 0 };
    return {
      pixels: await pixelsOf(utif, file, page, maxSide),
      isPhoto: isPhotoPart(first(page, COMPRESSION, PLAIN), file.subarray(start, start + size)),
      orientation: first(page, ORIENTATION, 1),
    };
  });
}
