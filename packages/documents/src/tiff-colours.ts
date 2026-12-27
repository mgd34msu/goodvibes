/** Makes red, green and blue of the kinds of colours a TIFF can have. */
import { first, tag, COLOURS, COMPRESSION, DECODE, INK_NAMES, SAMPLES, type Page } from './tiff-entries.ts';
import { FLOAT, type NumberKind } from './tiff-numbers.ts';

export const WHITE_IS_ZERO = 0;
export const BLACK_IS_ZERO = 1;
export const RGB = 2;
export const BY_PALETTE = 3;
/** Which part of another picture is seen: 1 for what is, which is shown white. */
const MASK = 4;
export const CMYK = 5;
export const YCBCR = 6;
/** Lightness, how far it is from green to red, and from blue to yellow. The three differ in how these are written. */
export const LAB = 8;
export const ICC_LAB = 9;
export const ITU_LAB = 10;
const LABS: ReadonlySet<number> = new Set([LAB, ICC_LAB, ITU_LAB]);
/** How strong the light is, alone and with its colour, for pictures with a wide range of it. */
export const LOG_L = 32_844;
export const LOG_LUV = 32_845;
/** How far away everything is, and to what it belongs. */
const DEPTH = 51_177;
const KIND_OF_THING = 52_527;

/** How many numbers a colour takes. */
const NUMBERS_OF: Readonly<Record<number, number>> = {
  [WHITE_IS_ZERO]: 1, [BLACK_IS_ZERO]: 1, [RGB]: 3, [BY_PALETTE]: 1, [MASK]: 1, [CMYK]: 4, [YCBCR]: 3, [LAB]: 3, [ICC_LAB]: 3, [ITU_LAB]: 3,
  [LOG_L]: 1, [LOG_LUV]: 3, [DEPTH]: 1, [KIND_OF_THING]: 1,
};

const FAX: ReadonlySet<number> = new Set([2, 3, 4, 32_771]);

/** What a page says its colours are. Programs leave it out when it is clear. */
export const coloursOf = (page: Page): number =>
  first(page, COLOURS, first(page, SAMPLES, 1) >= 3 ? RGB : FAX.has(first(page, COMPRESSION, 1)) ? WHITE_IS_ZERO : BLACK_IS_ZERO);

/** How many numbers of a pixel its colour takes; `undefined` for a kind that is not known. The lightness can stand alone. */
export const numbersOfColour = (colours: number, samples: number): number | undefined => (LABS.has(colours) && samples < 3 ? 1 : NUMBERS_OF[colours]);

export const isLab = (colours: number): boolean => LABS.has(colours);

/** An ink, as how much of red, green and blue it leaves where it is printed in full. */
export type Ink = readonly [number, number, number];

const CYAN: Ink = [0, 1, 1];
const MAGENTA: Ink = [1, 0, 1];
const YELLOW: Ink = [1, 1, 0];
const BLACK: Ink = [0, 0, 0];
const GRAY: Ink = [0.5, 0.5, 0.5];
const NONE: Ink = [1, 1, 1];
/** The inks that go by a word of their name. */
const INKS_BY_WORD: ReadonlyMap<string, Ink> = new Map<string, Ink>([
  ['cyan', CYAN], ['c', CYAN], ['magenta', MAGENTA], ['m', MAGENTA], ['yellow', YELLOW], ['y', YELLOW], ['black', BLACK], ['k', BLACK], ['key', BLACK],
  ['red', [1, 0, 0]], ['green', [0, 0.6, 0.2]], ['blue', [0, 0.2, 0.8]], ['orange', [1, 0.45, 0]], ['violet', [0.35, 0.1, 0.65]], ['purple', [0.5, 0, 0.5]],
  ['brown', [0.5, 0.3, 0.1]], ['gold', [0.7, 0.55, 0.25]], ['silver', [0.65, 0.65, 0.65]], ['gray', GRAY], ['grey', GRAY],
  ['white', NONE], ['varnish', NONE], ['clear', NONE],
]);
/** What inks without a name are, in their order. */
const USUAL_INKS: readonly Ink[] = [CYAN, MAGENTA, YELLOW, BLACK];

/** What a page is printed with. Nothing says how an ink looks whose name is only a number: it is shown gray, so that what is printed with it is there. */
export function inksOf(page: Page, count: number): readonly Ink[] {
  const names = Buffer.from(tag(page, INK_NAMES) ?? []).toString('latin1').split('\0').filter((name) => name !== '');
  return Array.from({ length: count }, (_, i) => {
    const name = names[i];
    if (name === undefined) return count === 1 ? BLACK : USUAL_INKS[i] ?? GRAY;
    // A letter behind others is a kind of paper.
    const words = (name.toLowerCase().match(/[a-z]+/g) ?? []).filter((word, _, all) => word.length > 1 || all.length === 1);
    const ink = INKS_BY_WORD.get(words.findLast((word) => INKS_BY_WORD.has(word)) ?? '') ?? (count === 1 ? BLACK : GRAY);
    return words.includes('light') ? [(ink[0] + 1) / 2, (ink[1] + 1) / 2, (ink[2] + 1) / 2] : ink;
  });
}

/** Makes a byte of a number: 0 for the least one it can be, 255 for the most. */
export function byteMaker({ bits, format }: NumberKind, isLinear: boolean): (number: number) => number {
  if (format === FLOAT) {
    return (number) => {
      const light = Math.min(1, Math.max(0, number));
      return Math.round((isLinear ? curved(light) : light) * 255);
    };
  }
  if (bits === 32) return (number) => number >>> 24;
  const most = 2 ** bits - 1;
  if (bits > 16) return (number) => Math.round((number * 255) / most);
  const bytes = Uint8Array.from({ length: most + 1 }, (_, number) => Math.round((number * 255) / most));
  return (number) => bytes[number]!;
}

/** The same for one of the three numbers of a Lab colour. Of the last two, 128 is the middle. */
export function labByteMaker(page: Page, colours: number, { bits, format }: NumberKind, place: number): (number: number) => number {
  // The lightness stands alone.
  if (place > 0 && first(page, SAMPLES, 1) < 3) return () => 128;
  const inRange = (number: number): number => Math.round(Math.min(255, Math.max(0, number)));
  // With a point it is what it says.
  if (format === FLOAT) return place === 0 ? (number) => inRange(number * 2.55) : (number) => inRange(number + 128);
  const most = 2 ** bits - 1;
  const inByte = 2 ** (bits - 8);
  const half = 2 ** (bits - 1);
  const range = colours === ITU_LAB ? tag(page, DECODE) ?? [0, 100, -85, 85, -75, 125] : [];
  const least = range[place * 2] ?? 0;
  const greatest = range[place * 2 + 1] ?? 0;
  const byteOf = (number: number): number => {
    if (colours === ITU_LAB) {
      const value = least + (number / most) * (greatest - least);
      return place === 0 ? value * 2.55 : value + 128;
    }
    if (colours === ICC_LAB) return number / inByte;
    // Here the last two have a sign.
    return place === 0 ? (number * 255) / most : ((number + half) % (most + 1)) / inByte;
  };
  if (bits > 16) return (number) => inRange(byteOf(number));
  const bytes = Uint8ClampedArray.from({ length: most + 1 }, (_, number) => byteOf(number));
  return (number) => bytes[number]!;
}

/** From how strong a light is to how it is stored for a screen. */
export const curved = (light: number): number => (light < 0.0031308 ? 12.92 * light : 1.055 * light ** (1 / 2.4) - 0.055);

/** Makes red, green and blue of what stands in their places. */
export function toRgb(pixels: Uint8Array, colours: number): void {
  const rgba = new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.length);
  if (LABS.has(colours)) labToRgb(rgba);
  if (![WHITE_IS_ZERO, CMYK, YCBCR].includes(colours)) return;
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

const LIGHTS = 16_384;
/** The byte of each light, from none to all of it. Made when it is needed. */
let shownLights: Uint8Array | undefined;

/** Makes bytes for a screen of how strong a light is, with 1 for the strongest one. */
export function lightMaker(): (light: number) => number {
  const shown = shownLights ??= Uint8Array.from({ length: LIGHTS + 1 }, (_, light) => Math.round(curved(light / LIGHTS) * 255));
  return (light) => shown[Math.round(Math.min(1, Math.max(0, light)) * LIGHTS)]!;
}

function labToRgb(rgba: Uint8ClampedArray): void {
  const byteOf = lightMaker();
  const lightOf = (root: number): number => (root > 6 / 29 ? root ** 3 : (root - 4 / 29) * (108 / 841));
  for (let i = 0; i < rgba.length; i += 4) {
    const middle = (rgba[i]! / 2.55 + 16) / 116;
    // White is that of printing (D50), and becomes that of screens.
    const x = 0.9642 * lightOf(middle + (rgba[i + 1]! - 128) / 500);
    const y = lightOf(middle);
    const z = 0.8249 * lightOf(middle - (rgba[i + 2]! - 128) / 200);
    rgba[i] = byteOf(3.1338561 * x - 1.6168667 * y - 0.4906146 * z);
    rgba[i + 1] = byteOf(-0.9787684 * x + 1.9161415 * y + 0.033454 * z);
    rgba[i + 2] = byteOf(0.0719453 * x - 0.2289914 * y + 1.4052427 * z);
  }
}
