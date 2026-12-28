/** What a page of a TIFF says about its numbers, and whether they can be read. */
import { CMYK, coloursOf, inksOf, numbersOfColour, YCBCR, type Ink } from './tiff-colours.ts';
import {
  BITS,
  COMPRESSION,
  EXTRA_SAMPLES,
  first,
  INK_COUNT,
  INKS,
  PLANES,
  PREDICTOR,
  SAMPLE_FORMAT,
  SAMPLES,
  SUBSAMPLING,
  tag,
  type Page,
} from './tiff-entries.ts';
import { FLOAT, isNumberKnown, type Differences, type NumberKind } from './tiff-numbers.ts';
import { PICTURES } from './tiff-pictures.ts';
import { OF_BYTES, PLAIN, PREDICTABLE } from './tiff-unpack.ts';

const DIFFERENCES: Readonly<Record<number, Differences>> = {
  2: { isOfBytes: false, distance: 1 }, 34_892: { isOfBytes: false, distance: 2 }, 34_893: { isOfBytes: false, distance: 4 },
  3: { isOfBytes: true, distance: 1 }, 34_894: { isOfBytes: true, distance: 2 }, 34_895: { isOfBytes: true, distance: 4 },
};

/** What cameras for films mean by the number that is JBIG elsewhere: VC-5. */
const OF_FILMS = 9;

export interface Meaning {
  readonly compression: number;
  readonly colours: number;
  readonly samples: number;
  /** What each number of a pixel is. */
  readonly kinds: readonly NumberKind[];
  /** The number for how they were made smaller. */
  readonly predictor: number;
  /** What it stands for, when it is known. */
  readonly differences: Differences | undefined;
  /** Whether each number of a pixel has parts of its own. */
  readonly isApart: boolean;
  /** How many pixels share the numbers for the colour. */
  readonly across: number;
  readonly down: number;
  /** What it is printed with, when it isn't only the usual four. */
  readonly inks: readonly Ink[] | undefined;
}

export function meaningOf(page: Page): Meaning {
  const compression = first(page, COMPRESSION, PLAIN);
  const samples = first(page, SAMPLES, 1);
  const colours = coloursOf(page);
  const [across = 2, down = 2] = colours === YCBCR ? tag(page, SUBSAMPLING) ?? [] : [1, 1];
  const predictor = PREDICTABLE.has(compression) ? first(page, PREDICTOR, 1) : 1;
  const differences = DIFFERENCES[predictor];
  const bits = tag(page, BITS) ?? [1];
  // Differences of bytes are only for numbers with a point. Some programs don't say more.
  const formats = tag(page, SAMPLE_FORMAT) ?? [differences?.isOfBytes ? FLOAT : 1];
  const inkCount = first(page, INK_COUNT, samples - (tag(page, EXTRA_SAMPLES)?.length ?? 0));
  return {
    compression,
    colours,
    samples,
    kinds: Array.from({ length: Math.min(samples, 0xffff) }, (_, i) => ({ bits: bits[i] ?? bits[0]!, format: formats[i] ?? formats[0]! })),
    predictor,
    differences,
    isApart: samples > 1 && first(page, PLANES, 1) === 2,
    across: Math.max(1, across),
    down: Math.max(1, down),
    inks: colours === CMYK && first(page, INKS, 1) !== 1 ? inksOf(page, Math.min(samples, Math.max(1, inkCount))) : undefined,
  };
}

/**
 * Why a page can't be read, so that it goes after "It is"; `undefined` when it can. `isRaw` is for what the cells of a camera
 * saw, which has no colours yet.
 */
export function whyUnknown({ compression, colours, samples, kinds, predictor, differences }: Meaning, isRaw = false): string | undefined {
  const isPicture = PICTURES.has(compression);
  if ((!isPicture && !OF_BYTES.has(compression)) || (isRaw && compression === OF_FILMS)) return `compressed in an unusual way (number ${compression})`;
  if (!isRaw && numbersOfColour(colours, samples) === undefined) return `in unusual colours (number ${colours})`;
  if (predictor !== 1 && !differences) return `compressed in an unusual way (predictor ${predictor})`;
  const unknown = kinds.find((kind) => !isNumberKnown(kind));
  return unknown && !isPicture ? `made of an unusual kind of numbers with ${unknown.bits} bits` : undefined;
}
