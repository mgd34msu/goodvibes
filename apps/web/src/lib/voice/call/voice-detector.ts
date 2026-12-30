/**
 * Says whether somebody speaks, with the network Silero VAD 5 (github.com/snakers4/silero-vad, see `licenses/Silero.txt`).
 * It is small enough to be calculated here, so nothing else has to be loaded for it but its numbers: those of
 * the half for 16,000 samples in a second, 16 bits each, in the order in which they are read below.
 */

/** So many samples are looked at at once, 32 ms. */
export const FRAME = 512;
/** What stood before them is looked at with them. */
const CONTEXT = 64;
const WINDOW = 256;
const HOP = 128;
const BINS = WINDOW / 2 + 1;
const PADDED = CONTEXT + FRAME + 64;
const TIMES = (PADDED - WINDOW) / HOP + 1;
const HIDDEN = 128;

/** Three neighbours in time go into each number. */
interface Layer {
  readonly from: number;
  readonly to: number;
  readonly stride: number;
  /** For each number that comes out, all of the first neighbour, then of the second and the third. */
  readonly weights: Float32Array;
  readonly bias: Float32Array;
}

const LAYERS = [
  { from: BINS, to: 128, stride: 1 },
  { from: 128, to: 64, stride: 2 },
  { from: 64, to: 64, stride: 2 },
  { from: 64, to: 128, stride: 1 },
] as const;

const sigmoid = (x: number): number => 1 / (1 + Math.exp(-x));

/** Numbers of 16 bits as the browser calculates with them. */
function widen(data: ArrayBuffer): Float32Array {
  const half = new Uint16Array(data);
  return Float32Array.from(half, (bits) => {
    const [sign, exponent, rest] = [bits >> 15 ? -1 : 1, (bits >> 10) & 31, bits & 1023];
    return sign * (exponent === 0 ? rest * 2 ** -24 : (1024 + rest) * 2 ** (exponent - 25));
  });
}

/** The sum of the products of two rows of numbers. */
function dot(a: Float32Array, aFrom: number, b: Float32Array, bFrom: number, count: number): number {
  let sum = 0;
  for (let i = 0; i < count; i += 1) sum += a[aFrom + i]! * b[bFrom + i]!;
  return sum;
}

function runLayer({ from, to, stride, weights, bias }: Layer, input: Float32Array): Float32Array {
  const times = input.length / from;
  const output = new Float32Array(Math.ceil(times / stride) * to);
  for (let time = 0, at = 0; time < times; time += stride) {
    for (let one = 0; one < to; one += 1, at += 1) {
      let sum = bias[one]!;
      for (let near = 0; near < 3; near += 1) {
        const other = time + near - 1;
        if (other >= 0 && other < times) sum += dot(weights, (one * 3 + near) * from, input, other * from, from);
      }
      output[at] = sum > 0 ? sum : 0;
    }
  }
  return output;
}

export class VoiceDetector {
  private readonly layers: readonly Layer[];
  private readonly ofInput: Float32Array;
  private readonly ofHidden: Float32Array;
  private readonly gateBias: Float32Array;
  private readonly last: Float32Array;
  private readonly lastBias: number;
  private readonly cosines = new Float32Array(BINS * WINDOW);
  private readonly sines = new Float32Array(BINS * WINDOW);
  private readonly sound = new Float32Array(PADDED);
  private hidden = new Float32Array(HIDDEN);
  private cell = new Float32Array(HIDDEN);

  constructor(numbers: ArrayBuffer) {
    const all = widen(numbers);
    let at = 0;
    const take = (count: number): Float32Array => all.subarray(at, at += count);
    this.layers = LAYERS.map((layer) => ({ ...layer, weights: take(layer.to * layer.from * 3), bias: take(layer.to) }));
    this.ofInput = take(4 * HIDDEN * HIDDEN);
    this.ofHidden = take(4 * HIDDEN * HIDDEN);
    this.gateBias = take(4 * HIDDEN);
    this.last = take(HIDDEN);
    this.lastBias = take(1)[0] ?? 0;
    if (at !== all.length) throw new Error('These are not the numbers of this network');
    for (let bin = 0; bin < BINS; bin += 1) {
      for (let i = 0; i < WINDOW; i += 1) {
        const weight = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / WINDOW);
        this.cosines[bin * WINDOW + i] = weight * Math.cos((2 * Math.PI * bin * i) / WINDOW);
        this.sines[bin * WINDOW + i] = weight * Math.sin((2 * Math.PI * bin * i) / WINDOW);
      }
    }
  }

  /** Nothing of what was heard before counts any more. */
  forget(): void {
    this.hidden.fill(0);
    this.cell.fill(0);
    this.sound.fill(0);
  }

  /** How sure it is, from 0 to 1, that somebody speaks in these samples of -1 to 1. */
  next(frame: Float32Array): number {
    const { sound } = this;
    sound.copyWithin(0, FRAME, FRAME + CONTEXT);
    sound.set(frame, CONTEXT);
    const end = CONTEXT + FRAME;
    for (let i = 0; i < PADDED - end; i += 1) sound[end + i] = sound[end - 2 - i]!;

    let numbers: Float32Array = new Float32Array(TIMES * BINS);
    for (let time = 0; time < TIMES; time += 1) {
      for (let bin = 0; bin < BINS; bin += 1) {
        const real = dot(this.cosines, bin * WINDOW, sound, time * HOP, WINDOW);
        const other = dot(this.sines, bin * WINDOW, sound, time * HOP, WINDOW);
        numbers[time * BINS + bin] = Math.sqrt(real * real + other * other);
      }
    }
    for (const layer of this.layers) numbers = runLayer(layer, numbers);

    const [hidden, cell] = [new Float32Array(HIDDEN), new Float32Array(HIDDEN)];
    let sum = this.lastBias;
    for (let one = 0; one < HIDDEN; one += 1) {
      const gate = (which: number): number => {
        const row = which * HIDDEN + one;
        return dot(this.ofInput, row * HIDDEN, numbers, 0, HIDDEN) + dot(this.ofHidden, row * HIDDEN, this.hidden, 0, HIDDEN) + this.gateBias[row]!;
      };
      cell[one] = sigmoid(gate(1)) * this.cell[one]! + sigmoid(gate(0)) * Math.tanh(gate(2));
      hidden[one] = sigmoid(gate(3)) * Math.tanh(cell[one]!);
      sum += Math.max(0, hidden[one]!) * this.last[one]!;
    }
    this.hidden = hidden;
    this.cell = cell;
    return sigmoid(sum);
  }
}
