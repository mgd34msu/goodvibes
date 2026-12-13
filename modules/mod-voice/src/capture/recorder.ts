import { tmpdir } from 'node:os';
import { redactLocalText } from '@goodvibes/redaction';
import { buildSanitizedEnv, spawnContainedProcess, stopChildGracefully, type ContainedProcessHandle } from '@goodvibes/sandbox';
import {
  CAPTURE_SAMPLE_RATE,
  SPEEX_BLOCK_SAMPLES,
  computePcmRms,
  createSpeexNoiseSuppression,
  encodePcm16ToWav,
  type NoiseSuppressionStage,
} from './noise-suppression.ts';

export type RecorderBackendKind = 'pw-record' | 'parecord' | 'arecord' | 'ffmpeg' | 'sox';

export interface RecorderCommandSpec {
  readonly backend: RecorderBackendKind;
  readonly command: readonly string[];
  readonly sampleRate: number;
  readonly channels: 1;
}

export interface RecorderFailureDiagnosis {
  readonly cause: 'device_missing' | 'permission_denied' | 'device_busy' | 'backend_missing' | 'unknown';
  readonly summary: string;
}

const BACKEND_ORDER: readonly RecorderBackendKind[] = ['pw-record', 'parecord', 'arecord', 'ffmpeg', 'sox'];

const AUDIO_NON_SECRET_ENV_KEYS = [
  'XDG_RUNTIME_DIR',
  'PULSE_SERVER',
  'PULSE_COOKIE',
  'PIPEWIRE_REMOTE',
  'PIPEWIRE_RUNTIME_DIR',
  'ALSA_CARD',
  'AUDIODEV',
  'DBUS_SESSION_BUS_ADDRESS',
] as const;

function buildAudioRecorderChildEnv(sourceEnv: Readonly<Record<string, string | undefined>> = process.env): Record<string, string> {
  const preserved: Record<string, string> = {};
  for (const key of AUDIO_NON_SECRET_ENV_KEYS) {
    const value = sourceEnv[key];
    if (value !== undefined) preserved[key] = value;
  }
  return buildSanitizedEnv(sourceEnv, preserved);
}

export function buildRecorderCommand(
  backend: RecorderBackendKind,
  options?: { readonly sampleRate?: number | undefined; readonly device?: string | undefined; readonly platform?: NodeJS.Platform | undefined },
): RecorderCommandSpec {
  const rate = options?.sampleRate ?? CAPTURE_SAMPLE_RATE;
  if (options?.device !== undefined && /[\r\n\0]/.test(options.device)) {
    throw new Error('Invalid audio capture device identifier: control characters are not allowed.');
  }
  const dev = options?.device?.trim();
  if (dev && dev.startsWith('-')) {
    throw new Error(`Invalid audio capture device identifier "${redactLocalText(dev)}": must not start with "-".`);
  }
  const platform = options?.platform ?? process.platform;

  if (backend === 'pw-record') {
    const args = ['pw-record', '--format=s16', `--rate=${rate}`, '--channels=1'];
    if (dev) args.push(`--target=${dev}`);
    args.push('-');
    return { backend, command: args, sampleRate: rate, channels: 1 };
  }
  if (backend === 'parecord') {
    const args = ['parecord', '--format=s16le', `--rate=${rate}`, '--channels=1', '--raw'];
    if (dev) args.push(`--device=${dev}`);
    return { backend, command: args, sampleRate: rate, channels: 1 };
  }
  if (backend === 'arecord') {
    const args = ['arecord', '-q', '-f', 'S16_LE', '-r', String(rate), '-c', '1', '-t', 'raw'];
    if (dev) args.push('-D', dev);
    return { backend, command: args, sampleRate: rate, channels: 1 };
  }
  if (backend === 'ffmpeg') {
    const inputFmt = platform === 'darwin' ? 'avfoundation' : platform === 'win32' ? 'dshow' : 'alsa';
    const inputDev = dev || (platform === 'darwin' ? ':0' : 'default');
    return {
      backend,
      command: ['ffmpeg', '-nostdin', '-loglevel', 'error', '-f', inputFmt, '-i', inputDev, '-ar', String(rate), '-ac', '1', '-f', 's16le', 'pipe:1'],
      sampleRate: rate,
      channels: 1,
    };
  }
  // sox
  if (dev) {
    const soxDriver = platform === 'darwin' ? 'coreaudio' : platform === 'win32' ? 'waveaudio' : 'alsa';
    return {
      backend: 'sox',
      command: ['sox', '-q', '-t', soxDriver, dev, '-r', String(rate), '-c', '1', '-b', '16', '-e', 'signed-integer', '-t', 'raw', '-'],
      sampleRate: rate,
      channels: 1,
    };
  }
  return {
    backend: 'sox',
    command: ['sox', '-q', '-d', '-r', String(rate), '-c', '1', '-b', '16', '-e', 'signed-integer', '-t', 'raw', '-'],
    sampleRate: rate,
    channels: 1,
  };
}

export function discoverRecorderBackends(whichFn: (bin: string) => string | null = (b) => Bun.which(b)): Array<{
  readonly backend: RecorderBackendKind;
  readonly path: string;
}> {
  const out: Array<{ backend: RecorderBackendKind; path: string }> = [];
  for (const backend of BACKEND_ORDER) {
    const found = whichFn(backend);
    if (found) out.push({ backend, path: found });
  }
  return out;
}

export function diagnoseRecorderFailure(stderr: string): RecorderFailureDiagnosis {
  const lower = stderr.toLowerCase();
  if (/enoent|not found|no such file/.test(lower)) {
    return { cause: 'backend_missing', summary: 'Audio recorder binary was not found on PATH (install pipewire, pulseaudio-utils, alsa-utils, ffmpeg, or sox).' };
  }
  if (/permission denied|eacces|not authorized|microphone access/.test(lower)) {
    return { cause: 'permission_denied', summary: 'Microphone capture permission was denied by the OS.' };
  }
  if (/device or resource busy|ebusy|already in use/.test(lower)) {
    return { cause: 'device_busy', summary: 'Audio capture device is currently locked by another process.' };
  }
  if (/no such device|no audio|cannot open audio|node not found/.test(lower)) {
    return { cause: 'device_missing', summary: 'No microphone capture device was detected or the configured device is unplugged.' };
  }
  return { cause: 'unknown', summary: 'Audio recorder exited unexpectedly.' };
}

export interface PushToTalkResult {
  readonly durationMs: number;
  readonly sampleCount: number;
  readonly rms: number;
  readonly isSilent: boolean;
  readonly noiseSuppressed: boolean;
  readonly wavBase64: string;
  readonly stderr?: string | undefined;
  readonly diagnosis?: RecorderFailureDiagnosis | undefined;
}

/**
 * Push-to-Talk microphone capture session lifted from v3 `platform/voice/capture/push-to-talk.ts`:
 * - Spawns the discovered host recorder via `spawnContainedProcess(..., { sandboxPolicy: 'host' })`
 * - Pipes raw s16le PCM frames optionally through the embedded SpeexDSP 1.2.1 WASM noise suppressor
 * - Computes RMS silence floor so accidental key-presses with no speech aren't billed to cloud STT
 * - Encodes clean mono 16kHz RIFF WAV on `stop()` and tears down child process via `stopChildGracefully`
 */
export class PushToTalkSession {
  private child: ContainedProcessHandle | null = null;
  private stdoutDone: Promise<void> | null = null;
  private stderrDone: Promise<void> | null = null;
  private stderrText = '';
  private noiseStage: NoiseSuppressionStage | null = null;
  private readonly chunks: Float32Array[] = [];
  private totalSamples = 0;
  private carryByte: number | null = null;
  private readonly maxSamples: number;
  private readonly maxDurationMs: number;
  private readonly silenceRmsFloor: number;
  private readonly sampleRate: number;
  private maxDurationTimer: ReturnType<typeof setTimeout> | null = null;
  private stopInFlight: Promise<void> | null = null;
  private cancelled = false;

  constructor(
    private readonly options?: {
      readonly sampleRate?: number | undefined;
      readonly maxDurationMs?: number | undefined;
      readonly silenceRmsFloor?: number | undefined;
      readonly enableNoiseSuppression?: boolean | undefined;
      readonly extraSecrets?: (() => readonly string[]) | undefined;
      readonly spawnProcess?: typeof spawnContainedProcess | undefined;
      readonly stopChild?: typeof stopChildGracefully | undefined;
      readonly discoverBackends?: typeof discoverRecorderBackends | undefined;
      readonly createNoiseSuppression?: typeof createSpeexNoiseSuppression | undefined;
    },
  ) {
    this.sampleRate = options?.sampleRate ?? CAPTURE_SAMPLE_RATE;
    this.maxDurationMs = Math.max(1_000, Math.min(options?.maxDurationMs ?? 60_000, 120_000));
    this.maxSamples = Math.floor((this.sampleRate * this.maxDurationMs) / 1000);
    this.silenceRmsFloor = options?.silenceRmsFloor ?? 120;
  }

  private clearMaxDurationTimer(): void {
    if (this.maxDurationTimer !== null) {
      clearTimeout(this.maxDurationTimer);
      this.maxDurationTimer = null;
    }
  }

  private stopActiveChild(): Promise<void> {
    this.clearMaxDurationTimer();
    if (this.stopInFlight) return this.stopInFlight;
    const child = this.child;
    if (!child) return Promise.resolve();
    this.child = null;
    const stopFn = this.options?.stopChild ?? stopChildGracefully;
    this.stopInFlight = stopFn(child, { graceMs: 1_500 })
      .catch(() => {})
      .finally(() => {
        this.stopInFlight = null;
      });
    return this.stopInFlight;
  }

  /** Feed raw 16-bit little-endian signed PCM bytes (used by live subprocess stdout AND deterministic unit tests). */
  pushRawPcm16Bytes(buf: Uint8Array): void {
    if (this.totalSamples >= this.maxSamples) {
      if (this.child) void this.stopActiveChild();
      return;
    }
    if (buf.length === 0) return;
    let data = buf;
    if (this.carryByte !== null) {
      const merged = new Uint8Array(buf.length + 1);
      merged[0] = this.carryByte;
      merged.set(buf, 1);
      data = merged;
      this.carryByte = null;
    }
    const usableBytes = data.length - (data.length % 2);
    if (data.length % 2 === 1) {
      this.carryByte = data[data.length - 1]!;
    }
    const count = Math.min(usableBytes / 2, this.maxSamples - this.totalSamples);
    if (count <= 0) return;
    const view = new DataView(data.buffer, data.byteOffset, usableBytes);
    const frame = new Float32Array(count);
    for (let i = 0; i < count; i += 1) {
      frame[i] = view.getInt16(i * 2, true);
    }
    this.chunks.push(frame);
    this.totalSamples += count;
    if (this.totalSamples >= this.maxSamples && this.child) {
      void this.stopActiveChild();
    }
  }

  async start(options?: { readonly backend?: RecorderBackendKind | undefined; readonly device?: string | undefined }): Promise<RecorderCommandSpec> {
    if (this.cancelled) {
      throw new Error('Capture cancelled');
    }
    if (this.child) {
      throw new Error('PushToTalkSession is already active.');
    }
    if (this.options?.enableNoiseSuppression ?? true) {
      const createNs = this.options?.createNoiseSuppression ?? createSpeexNoiseSuppression;
      this.noiseStage = await createNs({
        frameSamples: SPEEX_BLOCK_SAMPLES,
        sampleRate: this.sampleRate,
      });
      if (this.cancelled) {
        this.noiseStage.close();
        this.noiseStage = null;
        throw new Error('Capture cancelled');
      }
    }
    try {
      if (this.cancelled) {
        throw new Error('Capture cancelled');
      }
      const discover = this.options?.discoverBackends ?? discoverRecorderBackends;
      const available = discover();
      const chosen = options?.backend ?? available[0]?.backend;
      if (!chosen) {
        throw new Error('No local microphone capture backend found (install pw-record, parecord, arecord, ffmpeg, or sox).');
      }
      const spec = buildRecorderCommand(chosen, { sampleRate: this.sampleRate, device: options?.device });
      const spawnFn = this.options?.spawnProcess ?? spawnContainedProcess;
      this.child = spawnFn(spec.command, {
        cwd: tmpdir(),
        env: buildAudioRecorderChildEnv(process.env),
        sandboxPolicy: 'host',
        stdout: 'pipe',
        stderr: 'pipe',
      });

      this.clearMaxDurationTimer();
      const timer = setTimeout(() => {
        this.maxDurationTimer = null;
        void this.stopActiveChild();
      }, this.maxDurationMs);
      (timer as unknown as { unref?: () => void }).unref?.();
      this.maxDurationTimer = timer;

      const stdout = this.child.stdout;
      if (stdout && typeof stdout !== 'number') {
        this.stdoutDone = (async () => {
          const reader = stdout.getReader();
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value) this.pushRawPcm16Bytes(value);
              if (this.totalSamples >= this.maxSamples) break;
            }
          } catch { /* closed */ } finally {
            reader.releaseLock();
          }
        })();
      }
      const stderr = this.child.stderr;
      if (stderr && typeof stderr !== 'number') {
        this.stderrDone = (async () => {
          const reader = stderr.getReader();
          const decoder = new TextDecoder();
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && this.stderrText.length < 16_384) {
                this.stderrText += decoder.decode(value, { stream: true });
                if (this.stderrText.length > 16_384) this.stderrText = this.stderrText.slice(0, 16_384);
              }
            }
          } catch { /* closed */ } finally {
            reader.releaseLock();
          }
        })();
      }
      return spec;
    } catch (err) {
      await this.stopActiveChild();
      this.noiseStage?.close();
      this.noiseStage = null;
      throw err;
    }
  }

  async cancel(): Promise<void> {
    this.cancelled = true;
    await this.stopActiveChild();
    this.noiseStage?.close();
    this.noiseStage = null;
    this.chunks.length = 0;
    this.totalSamples = 0;
    this.carryByte = null;
  }

  async finish(): Promise<PushToTalkResult> {
    this.cancelled = true;
    await this.stopActiveChild();
    if (this.stdoutDone) {
      await this.stdoutDone.catch(() => {});
      this.stdoutDone = null;
    }
    if (this.stderrDone) {
      await this.stderrDone.catch(() => {});
      this.stderrDone = null;
    }

    const merged = new Float32Array(this.totalSamples);
    let offset = 0;
    for (const c of this.chunks) {
      merged.set(c, offset);
      offset += c.length;
    }

    let finalSamples: Float32Array = merged;
    let noiseSuppressed = false;
    try {
      if (this.noiseStage && merged.length >= SPEEX_BLOCK_SAMPLES) {
        const alignedLen = merged.length - (merged.length % SPEEX_BLOCK_SAMPLES);
        const aligned = merged.subarray(0, alignedLen);
        finalSamples = this.noiseStage.process(aligned);
        noiseSuppressed = true;
      }
    } finally {
      this.noiseStage?.close();
      this.noiseStage = null;
    }

    const rms = computePcmRms(finalSamples);
    const wav = encodePcm16ToWav(finalSamples, this.sampleRate);
    const trimmedStderr = redactLocalText(this.stderrText.trim(), this.options?.extraSecrets?.());
    const diagnosis = finalSamples.length === 0 && trimmedStderr
      ? diagnoseRecorderFailure(trimmedStderr)
      : undefined;
    return {
      durationMs: Math.round((finalSamples.length / this.sampleRate) * 1000),
      sampleCount: finalSamples.length,
      rms,
      isSilent: rms < this.silenceRmsFloor,
      noiseSuppressed,
      wavBase64: wav.toString('base64'),
      ...(trimmedStderr ? { stderr: trimmedStderr } : {}),
      ...(diagnosis ? { diagnosis } : {}),
    };
  }
}
