/** Makes a picture of what the cells of a camera saw, as they are stored in its raw files. */
import { checkSize, KeptPixels, ofUnknownKind, UnreadablePicture, type Pixels } from './pixels.ts';
import { coloursOfCamera, isDescribed, LIGHTS, shownLights, type CameraColours } from './raw-colours.ts';
import { lightsOf, type RawCells } from './raw-light.ts';
import { colourOf, mosaicColours, type Mosaic } from './raw-mosaic.ts';
import { COLOURS, first, HEIGHT, partsOf, ROWS_PER_STRIP, SAMPLES, tag, TILE_HEIGHT, TILE_WIDTH, WIDTH, type Page, type Part } from './tiff-entries.ts';
import { meaningOf, whyUnknown, type Meaning } from './tiff-meaning.ts';
import { FLOAT, kindRead, numbersOf, type Numbers } from './tiff-numbers.ts';
import { JPEG_XL, pictureReaderOf, PICTURES } from './tiff-pictures.ts';
import { unpackerOf, type Utif } from './tiff-unpack.ts';

const FILTERS_SIZE = 33_421;
const FILTERS = 33_422;
/** Each cell sees one colour. */
const ONE_COLOUR = 32_803;
/** The camera or a program has worked out the others already. */
const ALL_COLOURS = 34_892;
const FILTERS_LAYOUT = 50_711;
const IN_PICTURE = 50_829;
const SHOWN_AT = 50_719;
const SHOWN_SIZE = 50_720;
/** Every so many lines or columns stand together, first all of the first ones. */
const LINES_APART = 50_975;
const COLUMNS_APART = 52_547;
/** How the filters lie when nothing says so. */
const USUAL_FILTERS: Mosaic = { across: 2, down: 2, cells: [0, 1, 1, 2] };

const damaged = (): UnreadablePicture => new UnreadablePicture('It is damaged.');

/** Whether a page holds what the cells of a camera saw. Some makers say only how its filters lie. */
export const isRaw = (page: Page): boolean =>
  [ONE_COLOUR, ALL_COLOURS].includes(first(page, COLOURS, 0)) || (tag(page, FILTERS) !== undefined && first(page, SAMPLES, 1) === 1);

/** Whether the file says how the cells see colours, or the numbers are lights without filters. `main` is its first page. */
export const saysColours = (page: Page, main: Page): boolean => isDescribed(main) || isDescribed(page) || first(page, COLOURS, 0) === ALL_COLOURS;

interface Place {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/** What of the cells lies in the picture. The others are beside it, where no light falls. */
function inPictureOf(page: Page, width: number, height: number): Place {
  const [top = 0, left = 0, bottom = height, right = width] = tag(page, IN_PICTURE) ?? [];
  const isInside = top >= 0 && left >= 0 && top < bottom && left < right && bottom <= height && right <= width;
  return isInside ? { left, top, width: right - left, height: bottom - top } : { left: 0, top: 0, width, height };
}

/** What of these is shown. At the edges a program has too little to work the colours out by. */
function shownOf(page: Page, inPicture: Place): Place {
  const [left = 0, top = 0] = (tag(page, SHOWN_AT) ?? []).map(Math.round);
  const [width = inPicture.width, height = inPicture.height] = (tag(page, SHOWN_SIZE) ?? []).map(Math.round);
  const isInside = left >= 0 && top >= 0 && width > 0 && height > 0 && left + width <= inPicture.width && top + height <= inPicture.height;
  return isInside ? { left, top, width, height } : { left: 0, top: 0, width: inPicture.width, height: inPicture.height };
}

/** How large the picture is that is made of it. */
export function sizeOfRaw(page: Page): { readonly width: number; readonly height: number } {
  return shownOf(page, inPictureOf(page, first(page, WIDTH, 0), first(page, HEIGHT, 0)));
}

/** All the numbers of a page, those of a pixel after one another. */
async function numbersIn(utif: Utif, file: Uint8Array<ArrayBuffer>, page: Page, meaning: Meaning): Promise<Uint16Array | Float32Array> {
  const { compression, colours, samples, kinds, differences, isApart, across, down } = meaning;
  const [kind] = kinds;
  if (!kind || kinds.some(({ bits, format }) => bits !== kind.bits || format !== kind.format)) throw damaged();
  const [width, height] = [first(page, WIDTH, 0), first(page, HEIGHT, 0)];
  const read = kindRead(kind);
  const isSmall = read.format !== FLOAT && read.bits <= 16;
  const isTiled = tag(page, TILE_WIDTH) !== undefined;
  const known = partsOf(page, isTiled, file.length);
  const [planes, perPixel] = isApart ? [samples, 1] : [1, samples];
  const partWidth = isTiled ? first(page, TILE_WIDTH, 0) : width;
  const partHeight = isTiled ? first(page, TILE_HEIGHT, 0) : known.length <= planes ? height : Math.min(first(page, ROWS_PER_STRIP, height), height) || height;
  const besideOneAnother = Math.ceil(width / partWidth);
  const rows = Math.ceil(height / partHeight);
  const partBytes = partWidth * partHeight * perPixel * Math.ceil(kind.bits / 8);
  checkSize(width, height, width * height * samples * (isSmall ? 2 : 4) + partBytes * 3);
  if (!(partBytes > 0) || known.length < besideOneAnother * rows * planes) throw damaged();
  const all = isSmall ? new Uint16Array(width * height * samples) : new Float32Array(width * height * samples);

  const isPicture = PICTURES.has(compression);
  const unpacked = unpackerOf(utif, file, page, compression);
  const pictureOf = pictureReaderOf(utif.JpegDecoder, file, page, { compression, colours, perPixel, kind, across, down });
  const perPart = partWidth * perPixel;
  const linesOf = async (part: Part, plane: number, lines: number): Promise<{ readonly numbers: Numbers; readonly perLine: number }> => {
    const partLines = isTiled ? partHeight : lines;
    if (isPicture) {
      const picture = await pictureOf(part, partWidth, partLines, isApart ? plane : undefined);
      const isOfSize = picture.perPixel === perPixel && picture.width >= partWidth && picture.height >= lines;
      // Cameras give the cells to a JPEG in other lines than they lie in, such as every second one as another colour, or two lines as one.
      const perLine = isOfSize ? picture.width * perPixel : perPart;
      if (picture.numbers.length < perLine * lines) throw damaged();
      const most = 2 ** kind.bits - 1;
      const isOfRange = !JPEG_XL.has(compression) || picture.bits === kind.bits;
      return { numbers: isOfRange ? picture.numbers : Float32Array.from(picture.numbers, (number) => Math.round((number * most) / (2 ** picture.bits - 1))), perLine };
    }
    const bitsInLine = perPart * kind.bits;
    const lineSize = Math.ceil(bitsInLine / 8);
    const data = unpacked({ part, bitsInLine, lines: partHeight, needed: lineSize * partLines }).subarray(0, lineSize * partLines);
    return { numbers: numbersOf({ data, perLine: perPart, lines: partLines, kinds: [kind], perPixel, isLittleEndian: page.isLittleEndian, differences }), perLine: perPart };
  };
  for (let nth = 0; nth < planes * rows * besideOneAnother; nth += 1) {
    const plane = Math.floor(nth / (rows * besideOneAnother));
    const row = Math.floor(nth / besideOneAnother) % rows;
    const left = (nth % besideOneAnother) * partWidth;
    const lines = Math.min(partHeight, height - row * partHeight);
    const { numbers, perLine } = await linesOf(known[nth]!, plane, lines);
    const count = Math.min(partWidth, width - left) * perPixel;
    for (let line = 0; line < lines; line += 1) {
      const from = line * perLine;
      const to = ((row * partHeight + line) * width + left) * samples + plane;
      if (!isApart) all.set(numbers.subarray(from, from + count), to);
      else for (let i = 0; i < count; i += 1) all[to + i * samples] = numbers[from + i]!;
    }
  }
  return all;
}

/** Where a line or column stands of which every so many stand together. */
function placesApart(size: number, apart: number): Uint32Array | undefined {
  if (apart <= 1) return undefined;
  const places = new Uint32Array(size);
  for (let field = 0, at = 0; field < apart; field += 1) for (let i = field; i < size; i += apart, at += 1) places[i] = at;
  return places;
}

/** How strong each colour is in the whole picture, with 1 for the strongest. Most pictures are gray when all is taken together. */
function averageOf(cells: RawCells, lights: (y: number) => Float32Array): CameraColours['white'] {
  const sums = [0, 0, 0];
  const counts = [0, 0, 0];
  const { width, height, perPixel } = cells;
  const every = 4 * Math.max(1, Math.floor(height / 1_000)) + 1;
  for (let y = 0; y < height; y += every) {
    const line = lights(y);
    for (let i = 0; i < line.length; i += 1) {
      // Where it was too bright for the camera, nothing says which colour it had.
      if (line[i]! >= 0.95) continue;
      const colour = cells.colourAt(Math.floor(i / perPixel), y, i % perPixel);
      sums[colour] = sums[colour]! + line[i]!;
      counts[colour] = counts[colour]! + 1;
    }
  }
  const [red, green, blue] = sums.map((sum, colour) => sum / Math.max(1, counts[colour]!));
  const strongest = Math.max(red!, green!, blue!);
  return red! > 0 && green! > 0 && blue! > 0 && width > 0 ? [red! / strongest, green! / strongest, blue! / strongest] : [1, 1, 1];
}

/** Makes the picture. `main` is the first page of the file, which says how the camera sees colours. */
export async function developed(utif: Utif, file: Uint8Array<ArrayBuffer>, page: Page, main: Page, maxSide: number): Promise<Pixels> {
  const meaning = meaningOf(page);
  const why = whyUnknown(meaning, true);
  if (why !== undefined) throw ofUnknownKind(why);
  const { samples, colours } = meaning;
  const [kind] = meaning.kinds;
  if (!kind) throw damaged();
  const isMosaic = colours !== ALL_COLOURS;
  const [filtersDown = 2, filtersAcross = 2] = tag(page, FILTERS_SIZE) ?? [];
  const filters = tag(page, FILTERS);
  const mosaic = filters ? { across: filtersAcross, down: filtersDown, cells: filters } : USUAL_FILTERS;
  if (isMosaic && (mosaic.cells.some((colour) => colour > 2) || first(page, FILTERS_LAYOUT, 1) !== 1)) throw ofUnknownKind('from a camera with unusual filters');
  const perPixel = isMosaic || samples < 3 ? 1 : 3;

  const [width, height] = [first(page, WIDTH, 0), first(page, HEIGHT, 0)];
  const numbers = await numbersIn(utif, file, page, meaning);
  const inPicture = inPictureOf(page, width, height);
  const shown = shownOf(page, inPicture);
  const linePlaces = placesApart(height, first(page, LINES_APART, 1));
  const columnPlaces = placesApart(width, first(page, COLUMNS_APART, 1));
  const isAsStored = !columnPlaces && samples === perPixel;
  const line = numbers instanceof Float32Array ? new Float32Array(inPicture.width * perPixel) : new Uint16Array(inPicture.width * perPixel);
  const cells: RawCells = {
    width: inPicture.width,
    height: inPicture.height,
    perPixel,
    kind: kindRead(kind),
    line: (y) => {
      const start = (linePlaces?.[y + inPicture.top] ?? y + inPicture.top) * width;
      if (isAsStored) return numbers.subarray((start + inPicture.left) * samples, (start + inPicture.left + inPicture.width) * samples);
      for (let i = 0; i < line.length; i += 1) {
        const x = Math.floor(i / perPixel) + inPicture.left;
        line[i] = numbers[(start + (columnPlaces?.[x] ?? x)) * samples + (i % perPixel)]!;
      }
      return line;
    },
    colourAt: (x, y, place) => (isMosaic ? colourOf(mosaic, x, y) : place),
  };
  const lights = lightsOf(page, cells);
  const said = coloursOfCamera(main) ?? coloursOfCamera(page);
  const isGray = !isMosaic && perPixel === 1;
  const white = said?.white ?? (isGray ? [1, 1, 1] as const : averageOf(cells, lights));
  /** The lights of a line, with white as strong in all three colours. */
  const balanced = (y: number): Float32Array => {
    const own = lights(y);
    if (isGray) return own;
    const every = isMosaic ? mosaic.across : 3;
    for (let start = 0; start < Math.min(every, own.length); start += 1) {
      const by = 1 / white[isMosaic ? colourOf(mosaic, start, y) : start]!;
      for (let i = start; i < own.length; i += every) own[i] = Math.min(1, own[i]! * by);
    }
    return own;
  };
  const coloursIn = isMosaic ? mosaicColours(mosaic, inPicture.width, inPicture.height, balanced) : balanced;
  const bytes = shownLights(main);
  const byteOf = (light: number): number => bytes[light > 0 ? Math.min(LIGHTS, Math.round(light * LIGHTS)) : 0]!;
  const [a, b, c, d, e, f, g, h, i] = (said?.toScreen ?? [1, 0, 0, 0, 1, 0, 0, 0, 1]) as readonly [number, number, number, number, number, number, number, number, number];
  const kept = new KeptPixels(shown.width, shown.height, { maxSide, otherBytes: numbers.byteLength });
  for (let y = 0; y < shown.height; y += 1) {
    const from = coloursIn(y + shown.top);
    const rgba = kept.next(1);
    for (let to = 0, at = shown.left * (isGray ? 1 : 3); to < rgba.length; to += 4) {
      if (isGray) {
        rgba.fill(byteOf(from[at]!), to, to + 3);
        at += 1;
      } else {
        const [red, green, blue] = [from[at]!, from[at + 1]!, from[at + 2]!];
        rgba[to] = byteOf(a * red + b * green + c * blue);
        rgba[to + 1] = byteOf(d * red + e * green + f * blue);
        rgba[to + 2] = byteOf(g * red + h * green + i * blue);
        at += 3;
      }
      rgba[to + 3] = 255;
    }
    kept.add(rgba);
  }
  return kept.pixels;
}
