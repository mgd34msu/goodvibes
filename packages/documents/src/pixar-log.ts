/** Reads what Pixar's programs wrote: numbers of 11 bits for how strong the light is, mostly as a power, each as the difference to the pixel before. */
import { inflateRawSync } from 'node:zlib';
import { UnreadablePicture } from './pixels.ts';

const COUNT = 2048;
/** The number for 1, and how much each number is more than the one before it. */
const ONE = 1250;
const RATIO = 1.004;

/** The light of each number. The first ones go up evenly. */
function lights(): Float32Array {
  const even = Math.trunc(1 / Math.log(RATIO));
  const step = 1 / even;
  const least = Math.exp(-step * ONE);
  return Float32Array.from({ length: COUNT }, (_, i) => (i < even ? i * least * step * Math.E : least * Math.exp(step * i)));
}

/** The lights of the pixels of a part, with 1 for white. */
export function pixarLights(bytes: Uint8Array, perLine: number, lines: number, perPixel: number, isLittleEndian: boolean): Float32Array {
  const all = inflateRawSync(bytes.subarray(2), { maxOutputLength: perLine * lines * 4 + 64 });
  if (all.length < perLine * lines * 2) throw new UnreadablePicture('It is damaged.');
  const lightOf = lights();
  const out = new Float32Array(perLine * lines);
  const sums = new Uint16Array(perPixel);
  for (let i = 0; i < out.length; i += 1) {
    if (i % perLine === 0) sums.fill(0);
    const [low, high] = isLittleEndian ? [all[i * 2]!, all[i * 2 + 1]!] : [all[i * 2 + 1]!, all[i * 2]!];
    const place = i % perLine % perPixel;
    sums[place] = (sums[place]! + (low | high << 8)) & (COUNT - 1);
    out[i] = lightOf[sums[place]]!;
  }
  return out;
}
