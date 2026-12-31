/** Runs beside the page, and hands it the sound of the microphone as 16-bit numbers, 16,000 in a second. */
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: new () => AudioWorkletProcessor): void;
/** How many numbers the sound card gives in a second. */
declare const sampleRate: number;

const WANTED_RATE = 16_000;
/** About 30 ms. So much of what was said last is lost when the recording is stopped. */
const SAMPLES = 512;

/** So many of the wanted numbers to each side go into one, and so finely the way between two of them is divided. */
const AROUND = 12;
const PARTS = 128;

/** Makes fewer numbers of many, without the tones that are too high for them. */
class Fewer {
  private readonly step = sampleRate / WANTED_RATE;
  private readonly half = Math.ceil(AROUND * this.step);
  private readonly weights: Float32Array;
  private sound = new Float32Array(0);
  private at = this.half;

  constructor() {
    // A little below the highest tone that fits
    const cut = 0.92 / this.step;
    this.weights = Float32Array.from({ length: 2 * this.half * PARTS + 1 }, (_, i) => {
      const away = i / PARTS - this.half;
      const wave = away === 0 ? 1 : Math.sin(Math.PI * away * cut) / (Math.PI * away * cut);
      return cut * wave * (0.5 + 0.5 * Math.cos((Math.PI * away) / this.half));
    });
  }

  take(more: Float32Array): number[] {
    const { half, step, weights } = this;
    const all = new Float32Array(this.sound.length + more.length);
    all.set(this.sound);
    all.set(more, this.sound.length);
    const fewer: number[] = [];
    for (; this.at + half < all.length; this.at += step) {
      let sum = 0;
      for (let i = Math.ceil(this.at - half); i <= this.at + half; i += 1) sum += all[i]! * weights[Math.round((i - this.at + half) * PARTS)]!;
      fewer.push(sum);
    }
    const done = Math.floor(this.at - half);
    this.sound = all.slice(done);
    this.at -= done;
    return fewer;
  }
}

registerProcessor('sound-reader', class extends AudioWorkletProcessor {
  private samples = new Int16Array(SAMPLES);
  private count = 0;
  private readonly fewer = sampleRate === WANTED_RATE ? undefined : new Fewer();
  /** There is nothing to hand on until the microphone gives something. After that, Firefox gives nothing where it is silent. */
  private silence: Float32Array | undefined;

  process(inputs: readonly (readonly Float32Array[])[]): boolean {
    const given = inputs[0]?.[0];
    if (given) this.silence ??= new Float32Array(given.length);
    const sound = given ?? this.silence;
    if (sound) {
      for (const sample of this.fewer?.take(sound) ?? sound) {
        this.samples[this.count] = Math.max(-1, Math.min(1, sample)) * 32_767;
        this.count += 1;
        if (this.count === SAMPLES) {
          this.port.postMessage(this.samples, [this.samples.buffer]);
          this.samples = new Int16Array(SAMPLES);
          this.count = 0;
        }
      }
    }
    return true;
  }
});

export {};
