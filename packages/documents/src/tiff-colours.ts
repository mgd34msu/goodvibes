/** Makes red, green and blue of the kinds of colours a TIFF can have. */
import { first, tag, COLOURS, COMPRESSION, DECODE, SAMPLES, type Page } from './tiff-entries.ts';

export const WHITE_IS_ZERO = 0;
export const BLACK_IS_ZERO = 1;
export const RGB = 2;
export const BY_PALETTE = 3;
export const CMYK = 5;
export const YCBCR = 6;
/** Lightness, how far it is from green to red, and from blue to yellow. The three differ in how these are written. */
export const LAB = 8;
export const ICC_LAB = 9;
export const ITU_LAB = 10;
const LABS: ReadonlySet<number> = new Set([LAB, ICC_LAB, ITU_LAB]);

/** How many numbers a colour takes. */
const NUMBERS_OF: Readonly<Record<number, number>> = {
  [WHITE_IS_ZERO]: 1, [BLACK_IS_ZERO]: 1, [RGB]: 3, [BY_PALETTE]: 1, [CMYK]: 4, [YCBCR]: 3, [LAB]: 3, [ICC_LAB]: 3, [ITU_LAB]: 3,
};

const FAX: ReadonlySet<number> = new Set([2, 3, 4]);
export const FLOAT = 3;

/** What a page says its colours are. Programs leave it out when it is clear. */
export const coloursOf = (page: Page): number =>
  first(page, COLOURS, first(page, SAMPLES, 1) >= 3 ? RGB : FAX.has(first(page, COMPRESSION, 1)) ? WHITE_IS_ZERO : BLACK_IS_ZERO);

/** How many numbers of a pixel its colour takes; `undefined` for a kind that is not known. The lightness can stand alone. */
export const numbersOfColour = (colours: number, samples: number): number | undefined => (LABS.has(colours) && samples < 3 ? 1 : NUMBERS_OF[colours]);

export const isLab = (colours: number): boolean => LABS.has(colours);

/** Makes a byte of a number: 0 for the least one it can be, 255 for the most. */
export function byteMaker(bits: number, format: number, isLinear: boolean): (number: number) => number {
  if (format === FLOAT) {
    return (number) => {
      const light = Math.min(1, Math.max(0, number));
      return Math.round((isLinear ? curved(light) : light) * 255);
    };
  }
  if (bits === 32) return (number) => number >>> 24;
  const most = 2 ** bits - 1;
  const bytes = Uint8Array.from({ length: most + 1 }, (_, number) => Math.round((number * 255) / most));
  return (number) => bytes[number]!;
}

/** The same for one of the three numbers of a Lab colour. Of the last two, 128 is the middle. */
export function labByteMaker(page: Page, colours: number, bits: number, place: number): (number: number) => number {
  // The lightness stands alone.
  if (place > 0 && first(page, SAMPLES, 1) < 3) return () => 128;
  const most = 2 ** bits - 1;
  const inByte = 2 ** (bits - 8);
  const half = 2 ** (bits - 1);
  const range = colours === ITU_LAB ? tag(page, DECODE) ?? [0, 100, -85, 85, -75, 125] : [];
  const least = range[place * 2] ?? 0;
  const greatest = range[place * 2 + 1] ?? 0;
  const bytes = Uint8ClampedArray.from({ length: most + 1 }, (_, number) => {
    if (colours === ITU_LAB) {
      const value = least + (number / most) * (greatest - least);
      return place === 0 ? value * 2.55 : value + 128;
    }
    if (colours === ICC_LAB) return number / inByte;
    // Here the last two have a sign.
    return place === 0 ? (number * 255) / most : ((number + half) & most) / inByte;
  });
  return (number) => bytes[number]!;
}

/** From how strong a light is to how it is stored for a screen. */
const curved = (light: number): number => (light < 0.0031308 ? 12.92 * light : 1.055 * light ** (1 / 2.4) - 0.055);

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

function labToRgb(rgba: Uint8ClampedArray): void {
  const shown = shownLights ??= Uint8Array.from({ length: LIGHTS + 1 }, (_, light) => Math.round(curved(light / LIGHTS) * 255));
  const byteOf = (light: number): number => shown[Math.round(Math.min(1, Math.max(0, light)) * LIGHTS)]!;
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
