import {
  SPEEXDSP_WASM_BASE64,
  SPEEXDSP_WASM_BUILD,
  SPEEXDSP_WASM_BYTES,
} from './speexdsp-wasm.ts';

export const CAPTURE_SAMPLE_RATE = 16_000;
export const MIN_CAPTURE_SAMPLE_RATE = 8_000;
export const MAX_CAPTURE_SAMPLE_RATE = 192_000;
export const SPEEX_BLOCK_SAMPLES = 320; // 20 ms at 16 kHz
const MAX_SPEEX_FRAME_SAMPLES = 16_384;

export function validateCaptureSampleRate(sampleRate: number): number {
  if (!Number.isInteger(sampleRate) || sampleRate < MIN_CAPTURE_SAMPLE_RATE || sampleRate > MAX_CAPTURE_SAMPLE_RATE) {
    throw new RangeError(
      `Invalid audio sampleRate ${String(sampleRate)}: expected an integer between ${MIN_CAPTURE_SAMPLE_RATE} and ${MAX_CAPTURE_SAMPLE_RATE} Hz.`,
    );
  }
  return sampleRate;
}

export const SPEEXDSP_PREPROCESS = {
  component: 'SpeexDSP',
  version: SPEEXDSP_WASM_BUILD.upstreamVersion,
  license: 'BSD-3-Clause',
  sourceUrl: SPEEXDSP_WASM_BUILD.upstreamUrl,
  upstreamSha256: SPEEXDSP_WASM_BUILD.upstreamSha256,
  noticePath: 'modules/mod-voice/src/capture/NOTICE.txt',
  moduleBytes: SPEEXDSP_WASM_BYTES,
  toolchain: SPEEXDSP_WASM_BUILD,
  defaultSuppressionDb: -15,
} as const;

export interface NoiseSuppressionStage {
  readonly label: string;
  readonly blockSamples: number;
  readonly suppressionDb: number;
  process(frame: Float32Array): Float32Array;
  close(): void;
}

export interface NoiseSuppressionSupport {
  readonly supported: boolean;
  readonly reason: string;
}

interface SpeexModuleExports {
  readonly memory: WebAssembly.Memory;
  gv_speex_abi_version(): number;
  gv_speex_create(blockSamples: number, sampleRate: number): number;
  gv_speex_block(handle: number): number;
  gv_speex_block_samples(handle: number): number;
  gv_speex_noise_suppress_db(handle: number): number;
  gv_speex_run(handle: number): number;
  gv_speex_destroy(handle: number): void;
}

function validateSpeexExports(raw: WebAssembly.Exports): SpeexModuleExports {
  const memory = raw['memory'];
  const gv_speex_abi_version = raw['gv_speex_abi_version'];
  const gv_speex_create = raw['gv_speex_create'];
  const gv_speex_block = raw['gv_speex_block'];
  const gv_speex_block_samples = raw['gv_speex_block_samples'];
  const gv_speex_noise_suppress_db = raw['gv_speex_noise_suppress_db'];
  const gv_speex_run = raw['gv_speex_run'];
  const gv_speex_destroy = raw['gv_speex_destroy'];
  if (
    !(memory instanceof WebAssembly.Memory)
    || typeof gv_speex_abi_version !== 'function'
    || typeof gv_speex_create !== 'function'
    || typeof gv_speex_block !== 'function'
    || typeof gv_speex_block_samples !== 'function'
    || typeof gv_speex_noise_suppress_db !== 'function'
    || typeof gv_speex_run !== 'function'
    || typeof gv_speex_destroy !== 'function'
  ) {
    throw new Error('Embedded SpeexDSP WASM module is missing required ABI exports.');
  }
  return {
    memory,
    gv_speex_abi_version: gv_speex_abi_version as () => number,
    gv_speex_create: gv_speex_create as (blockSamples: number, sampleRate: number) => number,
    gv_speex_block: gv_speex_block as (handle: number) => number,
    gv_speex_block_samples: gv_speex_block_samples as (handle: number) => number,
    gv_speex_noise_suppress_db: gv_speex_noise_suppress_db as (handle: number) => number,
    gv_speex_run: gv_speex_run as (handle: number) => number,
    gv_speex_destroy: gv_speex_destroy as (handle: number) => void,
  };
}

const SPEEX_ABI_VERSION = 1;
let compiledModule: Promise<WebAssembly.Module> | null = null;

export function noiseSuppressionSupport(): NoiseSuppressionSupport {
  const available = typeof WebAssembly === 'object'
    && typeof WebAssembly.instantiate === 'function'
    && typeof WebAssembly.compile === 'function';
  return available
    ? { supported: true, reason: 'SpeexDSP 1.2.1 WASM preprocessor is embedded and ready.' }
    : { supported: false, reason: 'This runtime does not expose WebAssembly.' };
}

function compileSpeexModule(): Promise<WebAssembly.Module> {
  if (compiledModule) return compiledModule;
  compiledModule = (async (): Promise<WebAssembly.Module> => {
    const raw = Buffer.from(SPEEXDSP_WASM_BASE64, 'base64');
    if (raw.byteLength !== SPEEXDSP_WASM_BYTES) {
      throw new Error(
        `Embedded SpeexDSP WASM decoded to ${raw.byteLength} bytes (expected ${SPEEXDSP_WASM_BYTES}).`,
      );
    }
    const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    return WebAssembly.compile(bytes);
  })();
  compiledModule.catch(() => { compiledModule = null; });
  return compiledModule;
}

function blockSamplesFor(frameSamples: number): number {
  for (const cand of [SPEEX_BLOCK_SAMPLES, 160, 80, 40, 20, 10, 2]) {
    if (frameSamples % cand === 0) return cand;
  }
  return frameSamples;
}

/**
 * Instantiate an isolated SpeexDSP 1.2.1 WebAssembly noise-suppression filter for a capture stream.
 */
export async function createSpeexNoiseSuppression(options: {
  readonly frameSamples: number;
  readonly sampleRate?: number | undefined;
}): Promise<NoiseSuppressionStage> {
  const sup = noiseSuppressionSupport();
  if (!sup.supported) throw new Error(sup.reason);
  const frameSamples = options.frameSamples;
  if (!Number.isInteger(frameSamples) || frameSamples <= 0 || frameSamples > MAX_SPEEX_FRAME_SAMPLES || frameSamples % 2 !== 0) {
    throw new Error(`Noise suppression requires an even positive frame size <= ${MAX_SPEEX_FRAME_SAMPLES} (got ${frameSamples})`);
  }
  const sampleRate = validateCaptureSampleRate(options.sampleRate ?? CAPTURE_SAMPLE_RATE);
  const mod = await compileSpeexModule();
  const instance = await WebAssembly.instantiate(mod, {});
  const exports = validateSpeexExports(instance.exports);
  const abi = exports.gv_speex_abi_version();
  if (abi !== SPEEX_ABI_VERSION) {
    throw new Error(`SpeexDSP WASM ABI mismatch: module reports ${abi}, expected ${SPEEX_ABI_VERSION}`);
  }
  const blockSamples = blockSamplesFor(frameSamples);
  const handle = exports.gv_speex_create(blockSamples, sampleRate);
  if (!Number.isInteger(handle) || handle <= 0) {
    throw new Error(`SpeexDSP refused ${blockSamples}-sample block at ${sampleRate} Hz`);
  }
  let blockPointer: number;
  let suppressionDb: number;
  const blockByteLength = blockSamples * Int16Array.BYTES_PER_ELEMENT;
  try {
    const reportedBlockSamples = exports.gv_speex_block_samples(handle);
    if (!Number.isInteger(reportedBlockSamples) || reportedBlockSamples !== blockSamples) {
      throw new Error(
        `SpeexDSP WASM block sample mismatch: module reported ${String(reportedBlockSamples)}, expected ${blockSamples}`,
      );
    }
    blockPointer = exports.gv_speex_block(handle);
    if (
      !Number.isInteger(blockPointer)
      || blockPointer <= 0
      || blockPointer % Int16Array.BYTES_PER_ELEMENT !== 0
      || blockPointer + blockByteLength > exports.memory.buffer.byteLength
    ) {
      throw new Error(`SpeexDSP WASM returned out-of-bounds or misaligned block pointer (${String(blockPointer)})`);
    }
    suppressionDb = exports.gv_speex_noise_suppress_db(handle);
  } catch (err) {
    exports.gv_speex_destroy(handle);
    throw err;
  }
  let closed = false;
  let view: Int16Array | null = null;

  const blockView = (): Int16Array => {
    const buffer = exports.memory.buffer;
    if (blockPointer + blockByteLength > buffer.byteLength) {
      throw new Error('SpeexDSP WASM block pointer exceeds linear memory bounds');
    }
    if (!view || view.buffer !== buffer) {
      view = new Int16Array(buffer, blockPointer, blockSamples);
    }
    return view;
  };

  return {
    label: `speexdsp ${SPEEXDSP_PREPROCESS.version}`,
    blockSamples,
    suppressionDb,
    process(frame: Float32Array): Float32Array {
      if (closed) throw new Error('Noise-suppression stage is closed');
      if (frame.length === 0 || frame.length % blockSamples !== 0) {
        throw new Error(`Noise suppression expects multiples of ${blockSamples} samples (got ${frame.length})`);
      }
      const out = new Float32Array(frame.length);
      for (let offset = 0; offset < frame.length; offset += blockSamples) {
        const block = blockView();
        for (let i = 0; i < blockSamples; i += 1) {
          const sample = frame[offset + i] ?? 0;
          block[i] = Math.max(-32_768, Math.min(32_767, Math.round(sample)));
        }
        if (exports.gv_speex_run(handle) !== 1) {
          throw new Error('SpeexDSP filter failed on audio block');
        }
        const filtered = blockView();
        for (let i = 0; i < blockSamples; i += 1) {
          out[offset + i] = filtered[i] ?? 0;
        }
      }
      return out;
    },
    close(): void {
      if (closed) return;
      closed = true;
      exports.gv_speex_destroy(handle);
    },
  };
}

/** Compute root-mean-square amplitude over int16-scale float samples (0..32768). */
export function computePcmRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const v = samples[i] ?? 0;
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / samples.length);
}

const WAV_HEADER_BYTES = 44;

/** What stands before mono 16-bit signed PCM in a RIFF WAVE file. */
export function wavHeader(dataBytes: number, sampleRate: number): Buffer {
  const validRate = validateCaptureSampleRate(sampleRate);
  const buf = Buffer.alloc(WAV_HEADER_BYTES);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // Linear PCM
  buf.writeUInt16LE(1, 22); // Mono
  buf.writeUInt32LE(validRate, 24);
  buf.writeUInt32LE(validRate * 2, 28); // Byte rate
  buf.writeUInt16LE(2, 32); // Block align
  buf.writeUInt16LE(16, 34); // Bits per sample
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

/** Encode mono 16-bit signed PCM frames (int16-scale Float32Array) into a standard RIFF WAVE buffer. */
export function encodePcm16ToWav(samples: Float32Array, sampleRate = CAPTURE_SAMPLE_RATE): Buffer {
  const dataBytes = samples.length * 2;
  const buf = Buffer.alloc(WAV_HEADER_BYTES + dataBytes);
  wavHeader(dataBytes, sampleRate).copy(buf);
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-32_768, Math.min(32_767, Math.round(samples[i] ?? 0)));
    buf.writeInt16LE(clamped, WAV_HEADER_BYTES + i * 2);
  }
  return buf;
}
