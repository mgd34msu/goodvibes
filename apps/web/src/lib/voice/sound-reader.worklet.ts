/** Runs beside the page, and hands it the sound of the microphone as 16-bit numbers. */
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: new () => AudioWorkletProcessor): void;

/** About 30 ms. So much of what was said last is lost when the recording is stopped. */
const SAMPLES = 512;

registerProcessor('sound-reader', class extends AudioWorkletProcessor {
  private samples = new Int16Array(SAMPLES);
  private count = 0;

  process(inputs: readonly (readonly Float32Array[])[]): boolean {
    const sound = inputs[0]?.[0];
    // There is none until the microphone gives something
    if (sound) {
      for (const sample of sound) {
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
