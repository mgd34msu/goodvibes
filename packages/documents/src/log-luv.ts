/**
 * Reads pictures with a wide range of light, which TIFF names LogL and LogLuv: a number for how strong the light is, as a
 * power of two, and mostly one or two for its colour. What is as strong as white, or stronger, is shown white.
 */
import { UnreadablePicture } from './pixels.ts';
import { lightMaker } from './tiff-colours.ts';
import { FLOAT, type NumberKind, type Numbers } from './tiff-numbers.ts';

const damaged = (): UnreadablePicture => new UnreadablePicture('It is damaged.');

/** In lines, first the highest bytes of all numbers. The other kind has three bytes for each pixel, one after the other. */
export const BYTES_IN_LINES = 34_676;
export const THREE_BYTES = 34_677;

/** The colours one sees, in rows of small squares: where each row begins, in millionths, and how many it has. From libtiff, see `licenses/libtiff.txt`. */
export const ROW_STARTS: readonly number[] = [
  247663, 243779, 241684, 237874, 235906, 232153, 228352, 226259, 222371, 220410, 214710, 212714, 210721, 204976, 202986, 199245,
  195525, 193560, 189878, 186216, 186216, 182592, 179003, 175466, 172001, 172001, 168612, 168612, 163575, 158642, 158642, 158642,
  153815, 153815, 149097, 149097, 142746, 142746, 142746, 138270, 138270, 138270, 132166, 132166, 126204, 126204, 126204, 120381,
  120381, 120381, 120381, 112962, 112962, 112962, 107450, 107450, 107450, 107450, 100343, 100343, 100343, 95126, 95126, 95126,
  95126, 88276, 88276, 88276, 88276, 81523, 81523, 81523, 81523, 74861, 74861, 74861, 74861, 68290, 68290, 68290,
  68290, 63573, 63573, 63573, 63573, 57219, 57219, 57219, 57219, 50985, 50985, 50985, 50985, 50985, 44859, 44859,
  44859, 44859, 40571, 40571, 40571, 40571, 36339, 36339, 36339, 36339, 32139, 32139, 32139, 32139, 27947, 27947,
  27947, 23739, 23739, 23739, 23739, 19504, 19504, 19504, 16976, 16976, 16976, 16976, 12639, 12639, 12639, 9991,
  9991, 9991, 9016, 9016, 9016, 6217, 6217, 5097, 5097, 5097, 3909, 3909, 2340, 2389, 1068, 1653,
  717, 1614, 270, 484, 1103, 1242, 1188, 1011, 709, 301, 2416, 3251, 3246, 4141, 5963, 8839,
  10490, 16994, 23659,
];
export const ROW_COUNTS: readonly number[] = [
  4, 6, 7, 9, 10, 12, 14, 15, 17, 18, 21, 22, 23, 26, 27, 29, 31, 32, 34, 36, 36, 38, 40, 42, 44, 44, 46, 46, 49, 52, 52, 52,
  55, 55, 58, 58, 62, 62, 62, 65, 65, 65, 69, 69, 73, 73, 73, 77, 77, 77, 77, 82, 82, 82, 86, 86, 86, 86, 91, 91, 91, 95, 95, 95,
  95, 100, 100, 100, 100, 105, 105, 105, 105, 110, 110, 110, 110, 115, 115, 115, 115, 119, 119, 119, 119, 124, 124, 124, 124, 129, 129, 129, 129, 129, 134, 134,
  134, 134, 138, 138, 138, 138, 142, 142, 142, 142, 146, 146, 146, 146, 150, 150, 150, 154, 154, 154, 154, 158, 158, 158, 161, 161, 161, 161, 165, 165, 165, 168,
  168, 168, 170, 170, 170, 173, 173, 175, 175, 175, 177, 177, 177, 170, 164, 157, 150, 143, 136, 129, 123, 115, 109, 103, 97, 89, 82, 76, 69, 62, 55, 47,
  40, 31, 21,
];
const SQUARE = 0.0035;
const FIRST_ROW = 0.01694;
/** What stands for a colour outside of it. */
const NO_COLOUR = [0.210526316, 0.473684211] as const;

/** For each square its place in the plane of the colours. */
const squares = (): readonly (readonly [number, number])[] => ROW_COUNTS.flatMap((count, row) =>
  Array.from({ length: count }, (_, i) => [ROW_STARTS[row]! / 1e6 + (i + 0.5) * SQUARE, FIRST_ROW + (row + 0.5) * SQUARE] as const));

/** How strong the light is by a number of 16 bits, of which the first is the sign: what is below zero is not seen. */
const lightOf16 = (number: number): number => ((number & 0x7fff) === 0 || number >= 0x8000 ? 0 : 2 ** ((number + 0.5) / 256 - 64));
const lightOf10 = (number: number): number => (number === 0 ? 0 : 2 ** ((number + 0.5) / 64 - 12));

/** Puts red, green and blue in their places, from what a light is made of in the terms of the eye. */
function putColour(into: Uint8Array, at: number, x: number, y: number, z: number, byteOf: (light: number) => number): void {
  into[at] = byteOf(2.69 * x - 1.276 * y - 0.414 * z);
  into[at + 1] = byteOf(-1.022 * x + 1.978 * y + 0.044 * z);
  into[at + 2] = byteOf(0.061 * x - 0.224 * y + 1.163 * z);
}

/** The same by its strength and its place in the plane of the colours. */
function putPlace(into: Uint8Array, at: number, light: number, u: number, v: number, byteOf: (light: number) => number): void {
  if (light <= 0) return;
  const share = 1 / (6 * u - 16 * v + 12);
  const x = 9 * u * share;
  const y = 4 * v * share;
  putColour(into, at, (x / y) * light, light, ((1 - x - y) / y) * light, byteOf);
}

export interface LogLuvAsked {
  readonly compression: number;
  /** Whether there is only how strong the light is. */
  readonly isAlone: boolean;
  readonly columns: number;
  readonly lines: number;
}

/** The bytes of a part of a page, with gray or red, green and blue for each pixel. A part can end sooner, with what is missing black. */
export function logLuvPart(bytes: Uint8Array, { compression, isAlone, columns, lines }: LogLuvAsked): Uint8Array {
  const perPixel = isAlone ? 1 : 3;
  const out = new Uint8Array(columns * lines * perPixel);
  const byteOf = lightMaker();
  if (compression === THREE_BYTES) {
    const places = squares();
    if (bytes.length < columns * lines * 3) throw damaged();
    for (let i = 0; i < columns * lines; i += 1) {
      const number = bytes[i * 3]! << 16 | bytes[i * 3 + 1]! << 8 | bytes[i * 3 + 2]!;
      const light = lightOf10(number >> 14);
      const [u, v] = places[number & 0x3fff] ?? NO_COLOUR;
      if (isAlone) out[i] = byteOf(light);
      else putPlace(out, i * 3, light, u, v, byteOf);
    }
    return out;
  }
  const line = new Uint32Array(columns);
  let at = 0;
  for (let y = 0; y < lines; y += 1) {
    line.fill(0);
    for (let shift = isAlone ? 8 : 24; shift >= 0; shift -= 8) {
      for (let x = 0; x < columns;) {
        const count = bytes[at];
        if (count === undefined) throw damaged();
        at += 1;
        if (count >= 128) {
          const byte = (bytes[at] ?? 0) << shift;
          at += 1;
          for (const end = Math.min(columns, x + count - 126); x < end; x += 1) line[x]! |= byte;
        } else {
          for (const end = at + count; at < end; at += 1, x += 1) if (x < columns) line[x]! |= (bytes[at] ?? 0) << shift;
        }
      }
    }
    for (let x = 0, to = y * columns * perPixel; x < columns; x += 1, to += perPixel) {
      const number = line[x]!;
      if (isAlone) out[to] = byteOf(lightOf16(number));
      else putPlace(out, to, lightOf16(number >>> 16), ((number >> 8 & 0xff) + 0.5) / 410, ((number & 0xff) + 0.5) / 410, byteOf);
    }
  }
  return out;
}

/** The same for numbers that are there as they are: how strong the light is and its colour, or with a point what it is made of in the terms of the eye. */
export function logLuvBytes(numbers: Numbers, { bits, format }: NumberKind, perPixel: number): Uint8Array {
  if (bits === 8) return Uint8Array.from(numbers);
  const byteOf = lightMaker();
  if (perPixel < 3) return Uint8Array.from(numbers, (number, i) => (i % perPixel === 0 ? byteOf(format === FLOAT ? number : lightOf16(number)) : number));
  const out = new Uint8Array(numbers.length);
  for (let i = 0; i + 2 < numbers.length; i += perPixel) {
    const [a, b, c] = [numbers[i]!, numbers[i + 1]!, numbers[i + 2]!];
    if (format === FLOAT) putColour(out, i, a, b, c, byteOf);
    else putPlace(out, i, lightOf16(a), (b + 0.5) / 32_768, (c + 0.5) / 32_768, byteOf);
  }
  return out;
}
