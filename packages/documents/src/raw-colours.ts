/** Makes the red, green and blue of a screen of what the cells of a camera saw, by what the file says about its camera and the light. */
import { UnreadablePicture } from './pixels.ts';
import { curved } from './tiff-colours.ts';
import { first, tag, type Page } from './tiff-entries.ts';

/** From how the eye sees a colour to how the camera does, in the light of a certain kind. There can be two or three of them. */
const TO_CAMERA = [50_721, 50_722, 52_531] as const;
/** What makes this one camera different from others of its kind. */
const OF_THIS_ONE = [50_723, 50_724, 52_530] as const;
/** The other way round, for colours in which white is white already. */
const FROM_WHITE = [50_964, 50_965, 52_532] as const;
const KINDS_OF_LIGHT = [50_778, 50_779, 52_529] as const;
const BALANCE = 50_727;
const SEEN_WHITE = 50_728;
const WHITE_XY = 50_729;
const EXPOSURE = 50_730;
const EXPOSURE_OF_PROFILE = 51_109;
const TONES = 50_940;
const SIGNATURE = 50_931;
const SIGNATURE_OF_PROFILE = 50_932;

/** Nine numbers, one line of three after the other. */
type Matrix = readonly number[];
type Three = readonly [number, number, number];

const SAME: Matrix = [1, 0, 0, 0, 1, 0, 0, 0, 1];
/** The white of printing, and how much it has of what the eye sees. */
const PRINT_WHITE = [0.3457, 0.3585] as const;
const DAYLIGHT = [0.3127, 0.329] as const;
const TO_SCREEN: Matrix = [3.1338561, -1.6168667, -0.4906146, -0.9787684, 1.9161415, 0.033454, 0.0719453, -0.2289914, 1.4052427];
/** To the colours in which the eye gets used to another white (Bradford). */
const TO_CONES: Matrix = [0.8951, 0.2664, -0.1614, -0.7502, 1.7135, 0.0367, 0.0389, -0.0685, 1.0296];

/** How warm the kinds of light are that EXIF knows, in kelvins. */
const WARMTH: Readonly<Record<number, number>> = {
  1: 5_500, 2: 4_200, 3: 2_850, 4: 5_500, 9: 5_500, 10: 6_500, 11: 7_500, 12: 6_400, 13: 5_050, 14: 4_150, 15: 3_525, 17: 2_850, 18: 5_500, 19: 6_500, 20: 5_500, 21: 6_500, 22: 7_500, 23: 5_000, 24: 3_200,
};
const USUAL_WARMTH = 5_000;

const damaged = (): UnreadablePicture => new UnreadablePicture('It is damaged.');

const times = (a: Matrix, b: Matrix): Matrix =>
  Array.from({ length: 9 }, (_, i) => a[i - (i % 3)]! * b[i % 3]! + a[i - (i % 3) + 1]! * b[(i % 3) + 3]! + a[i - (i % 3) + 2]! * b[(i % 3) + 6]!);

const applied = (matrix: Matrix, [a, b, c]: Three): Three => [
  matrix[0]! * a + matrix[1]! * b + matrix[2]! * c, matrix[3]! * a + matrix[4]! * b + matrix[5]! * c, matrix[6]! * a + matrix[7]! * b + matrix[8]! * c,
];

const only = ([a, b, c]: Three): Matrix => [a, 0, 0, 0, b, 0, 0, 0, c];

function inverseOf(matrix: Matrix): Matrix {
  const [a, b, c, d, e, f, g, h, i] = matrix as readonly [number, number, number, number, number, number, number, number, number];
  const size = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  if (!Number.isFinite(1 / size)) throw damaged();
  return [e * i - f * h, c * h - b * i, b * f - c * e, f * g - d * i, a * i - c * g, c * d - a * f, d * h - e * g, b * g - a * h, a * e - b * d].map((part) => part / size);
}

type Xy = readonly [number, number];
const asSeen = ([x, y]: Xy): Three => [x / y, 1, (1 - x - y) / y];

/** How warm a light is that looks so, after McCamy. */
function warmthOf([x, y]: Xy): number {
  const n = (x - 0.332) / (0.1858 - y);
  return ((449 * n + 3_525) * n + 6_823.3) * n + 5_520.33;
}

const threeOf = (numbers: readonly number[] | undefined): Three | undefined => {
  const [a, b, c] = numbers ?? [];
  return a !== undefined && b !== undefined && c !== undefined ? [a, b, c] : undefined;
};

/** The numbers for the light a picture was made in, between those for the kinds of light the file has them for. */
function between(page: Page, tags: readonly [number, number, number], warmth: number): Matrix | undefined {
  const known = tags.flatMap((id, i) => {
    const numbers = tag(page, id);
    return numbers?.length === 9 ? [{ numbers, warmth: WARMTH[first(page, KINDS_OF_LIGHT[i]!, 0)] ?? USUAL_WARMTH }] : [];
  }).sort((a, b) => a.warmth - b.warmth);
  const above = known.findIndex((one) => one.warmth >= warmth);
  const after = known[above] ?? known.at(-1);
  const before = known[above - 1];
  if (!after || !before) return after?.numbers;
  const share = (1 / warmth - 1 / after.warmth) / (1 / before.warmth - 1 / after.warmth);
  return after.numbers.map((number, i) => before.numbers[i]! * share + number * (1 - share));
}

export interface CameraColours {
  /** How strong the camera saw each colour of what is white, with 1 for the strongest. */
  readonly white: Three;
  /** Red, green and blue of the screen from those of the camera, once white is white in them. */
  readonly toScreen: Matrix;
}

/** Whether a page says how the camera sees colours. */
export const isDescribed = (page: Page): boolean => tag(page, TO_CAMERA[0])?.length === 9;

/** What a file says about the colours; `undefined` when it says nothing, as those of most makers. */
export function coloursOfCamera(page: Page): CameraColours | undefined {
  if (!isDescribed(page)) return undefined;
  const signature = [SIGNATURE, SIGNATURE_OF_PROFILE].map((id) => Buffer.from(tag(page, id) ?? []).toString('latin1'));
  const balance = only(threeOf(tag(page, BALANCE)) ?? [1, 1, 1]);
  const ofThisOne = (warmth: number): Matrix => times(balance, (signature[0] === signature[1] ? between(page, OF_THIS_ONE, warmth) : undefined) ?? SAME);
  const toCamera = (white: Xy): Matrix => times(ofThisOne(warmthOf(white)), between(page, TO_CAMERA, warmthOf(white)) ?? SAME);

  const seenWhite = threeOf(tag(page, SEEN_WHITE));
  const [givenX, givenY] = tag(page, WHITE_XY) ?? [];
  let white: Xy = givenX && givenY ? [givenX, givenY] : seenWhite ? PRINT_WHITE : DAYLIGHT;
  // How warm the light is says which numbers count, and these say how warm it is.
  for (let turn = 0; seenWhite && turn < 30; turn += 1) {
    const [x, y, z] = applied(inverseOf(toCamera(white)), seenWhite);
    const next: Xy = [x / (x + y + z), y / (x + y + z)];
    if (!next.every((part) => part > 0 && part < 1)) break;
    const isThere = Math.abs(next[0] - white[0]) + Math.abs(next[1] - white[1]) < 1e-6;
    white = next;
    if (isThere) break;
  }
  const seen = seenWhite ?? applied(toCamera(white), asSeen(white));
  const strongest = Math.max(...seen);
  if (!seen.every((part) => part > 0 && Number.isFinite(part))) throw damaged();
  const whiteOfCamera: Three = [seen[0] / strongest, seen[1] / strongest, seen[2] / strongest];

  const fromWhite = between(page, FROM_WHITE, warmthOf(white));
  let toEye: Matrix;
  if (fromWhite) {
    const own = inverseOf(ofThisOne(warmthOf(white)));
    toEye = times(times(fromWhite, inverseOf(only(applied(own, whiteOfCamera)))), own);
  } else {
    const [from, to] = [applied(TO_CONES, asSeen(white)), applied(TO_CONES, asSeen(PRINT_WHITE))];
    const used = times(inverseOf(TO_CONES), times(only([to[0] / from[0], to[1] / from[1], to[2] / from[2]]), TO_CONES));
    toEye = times(used, inverseOf(toCamera(white)));
  }
  const all = times(TO_SCREEN, times(toEye, only(whiteOfCamera)));
  // What is white for the camera is to be that on the screen too, whatever was lost in counting.
  const sums = [0, 3, 6].map((line) => all[line]! + all[line + 1]! + all[line + 2]!);
  if (!sums.every((sum) => sum > 0 && Number.isFinite(sum))) throw damaged();
  return { white: whiteOfCamera, toScreen: all.map((part, i) => part / sums[Math.floor(i / 3)]!) };
}

/** From how strong a light is to how strong it is shown, for a picture with the usual contrast of a photo. */
const USUAL_TONES: readonly number[] = [0, 0, 1, 1];

/** A curve through points, each given as the light it is for and what becomes of it. */
function curveThrough(points: readonly number[]): (light: number) => number {
  const count = Math.floor(points.length / 2);
  const steepness = (i: number): number => {
    const [before, after] = [Math.max(0, i - 1), Math.min(count - 1, i + 1)];
    const width = points[after * 2]! - points[before * 2]!;
    return width > 0 ? (points[after * 2 + 1]! - points[before * 2 + 1]!) / width : 0;
  };
  let at = 0;
  return (light) => {
    while (at > 0 && points[at * 2]! > light) at -= 1;
    while (at < count - 2 && points[at * 2 + 2]! < light) at += 1;
    const [x, y, nextX, nextY] = [points[at * 2]!, points[at * 2 + 1]!, points[at * 2 + 2]!, points[at * 2 + 3]!];
    const width = nextX - x;
    if (!(width > 0)) return y;
    const t = Math.min(1, Math.max(0, (light - x) / width));
    return y + (nextY - y) * t * t * (3 - 2 * t) + width * t * (1 - t) * (steepness(at) * (1 - t) - steepness(at + 1) * t);
  };
}

export const LIGHTS = 65_535;

/** Makes a light so many times as strong. When that is less, only what is darker than a quarter is, and white stays white. */
function exposed(light: number, by: number): number {
  if (by >= 1 || light <= 1 / 4) return Math.min(1, light * by);
  const bend = (16 / 9) * (1 - by);
  return (bend * light + by - bend / 2) * light + 1 - by - bend / 2;
}

/** The byte for a screen of each light, from none to all of it. */
export function shownLights(page: Page): Uint8Array {
  const by = 2 ** (first(page, EXPOSURE, 0) + first(page, EXPOSURE_OF_PROFILE, 0));
  const tones = tag(page, TONES) ?? [];
  const tone = curveThrough(tones.length >= 4 ? tones : USUAL_TONES);
  return Uint8Array.from({ length: LIGHTS + 1 }, (_, i) => Math.round(255 * curved(Math.min(1, Math.max(0, tone(exposed(i / LIGHTS, by)))))));
}
