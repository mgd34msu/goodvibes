import { chmodSync, lstatSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSanitizedEnv, removeTreeSync, spawnContainedProcess, stopChildGracefully, type ContainedProcessHandle } from '@goodvibes/sandbox';
import {
  CAPTURE_SAMPLE_RATE,
  SPEEX_BLOCK_SAMPLES,
  createSpeexNoiseSuppression,
  validateCaptureSampleRate,
  type NoiseSuppressionStage,
} from './noise-suppression.ts';
import { Loudness, SILENCE_RMS } from './recordings.ts';
import { firstChars, unrefTimer } from '@goodvibes/contracts';

export type RecorderBackendKind = 'pw-record' | 'parecord' | 'arecord' | 'ffmpeg' | 'sox';

export interface RecorderCommandSpec {
  readonly backend: RecorderBackendKind;
  readonly command: readonly string[];
  readonly sampleRate: number;
  readonly channels: 1;
}

export interface RecorderFailureDiagnosis {
  readonly cause: 'sound_system_missing' | 'device_missing' | 'permission_denied' | 'device_busy' | 'backend_missing' | 'unknown';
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

const MAX_AUDIO_DEVICE_LEN = 128;
const PIPEWIRE_PULSE_DEVICE_RE = /^[A-Za-z0-9@][A-Za-z0-9@._:,=-]{0,127}$/;
const ALSA_SAFE_DEVICE_RE = /^(?:default|sysdefault|pulse|pipewire|hw|plughw|dsnoop|dmix|asym|front|rear|center_lfe|side|surround(?:21|40|41|50|51|71)|iec958|spdif|hdmi)(?::[A-Za-z0-9_.,=-]{1,96})?$/;
// macOS avfoundation audio-only device syntax: `:N`, `:<audioName>`, `none:N`, or `none:<audioName>`
// Strictly rejects video/screen-capture prefixes such as `0:0`, `1:0`, or bare `0`.
const DARWIN_AVFOUNDATION_DEVICE_RE = /^(?:none)?:(?:\d{1,4}|[A-Za-z0-9][A-Za-z0-9 _.,()-]{0,95})$/i;
const PLATFORM_AUDIO_DEVICE_RE = /^(?:audio=)?[A-Za-z0-9][A-Za-z0-9 _.,:()-]{0,127}$/;
const FORBIDDEN_DEVICE_CHAR_RE = /[|!&;$`'"\\/<>{}[\]*?~]/;
const FORBIDDEN_ALSA_PLUGIN_PREFIX_RE = /^(?:file|tee|extplug|ioplug|ladspa|null|shm|hooks|multi|route|plug|rate|copy|linear|alaw|mulaw|adpcm|lfloat|meter|mmap_emul)\s*:/i;

export function validateAudioCaptureDevice(
  device: string | undefined,
  backend?: RecorderBackendKind,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (device === undefined) return undefined;
  if (/[\x00-\x1f\x7f]/.test(device)) {
    throw new Error('Invalid audio capture device identifier: control characters are not allowed.');
  }
  const dev = device.trim();
  if (!dev) return undefined;
  if (dev.length > MAX_AUDIO_DEVICE_LEN) {
    throw new Error(`Invalid audio capture device identifier: exceeds maximum length (${MAX_AUDIO_DEVICE_LEN}).`);
  }
  if (dev.startsWith('-')) {
    throw new Error(`Invalid audio capture device identifier "${dev}": must not start with "-".`);
  }
  if (FORBIDDEN_DEVICE_CHAR_RE.test(dev)) {
    throw new Error(`Invalid audio capture device identifier "${dev}": shell/pipe metacharacters and quotes are not allowed.`);
  }
  if (FORBIDDEN_ALSA_PLUGIN_PREFIX_RE.test(dev)) {
    throw new Error(`Invalid audio capture device identifier "${dev}": ALSA virtual plugin specifications are not allowed.`);
  }
  if (!backend) {
    if (platform === 'darwin' && dev.includes(':') && !DARWIN_AVFOUNDATION_DEVICE_RE.test(dev)) {
      throw new Error(`Invalid avfoundation audio capture device identifier "${dev}": audio-only specification (":<index|name>" or "none:<index|name>") is required.`);
    }
    if (!PIPEWIRE_PULSE_DEVICE_RE.test(dev) && !DARWIN_AVFOUNDATION_DEVICE_RE.test(dev) && !PLATFORM_AUDIO_DEVICE_RE.test(dev)) {
      throw new Error(`Invalid audio capture device identifier "${dev}".`);
    }
    return dev;
  }
  if (backend === 'pw-record' || backend === 'parecord') {
    if (!PIPEWIRE_PULSE_DEVICE_RE.test(dev)) {
      throw new Error(`Invalid ${backend} audio capture device identifier "${dev}".`);
    }
    return dev;
  }
  const usesAlsa = backend === 'arecord' || platform !== 'darwin';
  if (usesAlsa) {
    if (!ALSA_SAFE_DEVICE_RE.test(dev)) {
      throw new Error(`Invalid ALSA audio capture device identifier "${dev}": only safe hardware/default ALSA PCM names are allowed.`);
    }
    return dev;
  }
  if (backend === 'ffmpeg' && platform === 'darwin') {
    if (!DARWIN_AVFOUNDATION_DEVICE_RE.test(dev)) {
      throw new Error(`Invalid avfoundation audio capture device identifier "${dev}": audio-only specification (":<index|name>" or "none:<index|name>") is required.`);
    }
    return dev;
  }
  if (!PLATFORM_AUDIO_DEVICE_RE.test(dev)) {
    throw new Error(`Invalid ${backend} audio capture device identifier "${dev}".`);
  }
  return dev;
}

export function buildRecorderCommand(
  backend: RecorderBackendKind,
  options?: { readonly sampleRate?: number | undefined; readonly device?: string | undefined; readonly platform?: NodeJS.Platform | undefined },
): RecorderCommandSpec {
  const rate = validateCaptureSampleRate(options?.sampleRate ?? CAPTURE_SAMPLE_RATE);
  const platform = options?.platform ?? process.platform;
  const dev = validateAudioCaptureDevice(options?.device, backend, platform);

  if (backend === 'pw-record') {
    const args = ['pw-record', '--raw', '--format=s16', `--rate=${rate}`, '--channels=1'];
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
    const inputFmt = platform === 'darwin' ? 'avfoundation' : 'alsa';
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
    const soxDriver = platform === 'darwin' ? 'coreaudio' : 'alsa';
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

const NO_RECORDER = 'No program that can record was found. Install one of pipewire, pulseaudio-utils, alsa-utils, ffmpeg and sox.';

/** The program did not even start, so it has no words of its own that tell why. */
function whyNotStarted(program: RecorderBackendKind, err: unknown, others: readonly RecorderBackendKind[]): string {
  const isMissing = err instanceof Error && 'code' in err && err.code === 'ENOENT';
  if (!isMissing) return `${program} could not be started: ${err instanceof Error ? err.message : String(err)}`;
  if (others.length === 0) return NO_RECORDER;
  return `${program} could not be started, because it is not on this computer. These are: ${others.join(', ')}.`;
}

/** Tells from what the program that records has written why there is no sound. */
export function diagnoseRecorderFailure(stderr: string): RecorderFailureDiagnosis {
  const lower = stderr.toLowerCase();
  // These programs don't write this themselves. It is how a program that is missing is told, which has "no such file" in it too
  if (lower.includes('enoent')) return { cause: 'backend_missing', summary: NO_RECORDER };
  // As in a container, or when GoodVibes runs without a desktop
  if (/pw_context_connect|pa_context_connect|connection failure|connection refused|host is down/.test(lower)) {
    return { cause: 'sound_system_missing', summary: 'GoodVibes can\'t reach the sound system of this computer' };
  }
  // A microphone that isn't there is a file or a node to some of these programs
  if (/no such (?:device|file|entity)|no target node|node not found|cannot find card|no audio|cannot open audio/.test(lower)) {
    return { cause: 'device_missing', summary: 'No microphone was found' };
  }
  if (lower.includes('not found')) return { cause: 'backend_missing', summary: NO_RECORDER };
  if (/permission denied|eacces|not authorized|microphone access/.test(lower)) {
    return { cause: 'permission_denied', summary: 'The system doesn\'t let GoodVibes use the microphone' };
  }
  if (/device or resource busy|ebusy|already in use/.test(lower)) {
    return { cause: 'device_busy', summary: 'Another program has the microphone' };
  }
  const said = stderr.trim().split('\n').at(-1);
  return { cause: 'unknown', summary: `The microphone could not be recorded${said ? `: ${said}` : ''}` };
}

export interface PushToTalkResult {
  readonly durationMs: number;
  readonly sampleCount: number;
  readonly rms: number;
  readonly isSilent: boolean;
  readonly noiseSuppressed: boolean;
  readonly stderr?: string | undefined;
  readonly diagnosis?: RecorderFailureDiagnosis | undefined;
  /** Why it ended before anybody stopped it. */
  readonly endedBecause?: string | undefined;
}

/** A recorder gives sound many times a second. This often it is looked whether any came. */
const SOUND_CHECK_MS = 5_000;
/** It is broken when nothing came between so many looks. A wireless microphone needs a moment to begin. */
const CHECKS_WITHOUT_SOUND = 3;

function resolveVoiceRecorderCwd(): { readonly cwd: string; readonly ephemeral: boolean } {
  const baseTmp = tmpdir();
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const candidate = join(baseTmp, uid !== null ? `goodvibes-voice-${uid}` : 'goodvibes-voice');
  try {
    try {
      mkdirSync(candidate, { mode: 0o700 });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== 'EEXIST') throw err;
    }
    const st = lstatSync(candidate);
    const uidMatches = uid === null || st.uid === uid;
    if (!st.isSymbolicLink() && st.isDirectory() && uidMatches) {
      if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
        chmodSync(candidate, 0o700);
      }
      return { cwd: candidate, ephemeral: false };
    }
  } catch {
    // Fall through to an atomic private per-session temp directory
  }
  const fallback = mkdtempSync(join(baseTmp, 'goodvibes-voice-'));
  if (process.platform !== 'win32') {
    try { chmodSync(fallback, 0o700); } catch { /* ignore */ }
  }
  return { cwd: fallback, ephemeral: true };
}

/**
 * Records with a program of this computer until it is stopped, and hands the sound on as it comes, with its noise taken
 * out. When the recorder ends by itself, `onEnded` tells why. What was recorded until then counts.
 */
export class PushToTalkSession {
  private child: ContainedProcessHandle | null = null;
  private ephemeralCwd: string | null = null;
  private stdoutDone: Promise<void> | null = null;
  private stderrDone: Promise<void> | null = null;
  private stdoutReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private stderrReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private stderrText = '';
  private noiseStage: NoiseSuppressionStage | null = null;
  private noiseSuppressed = false;
  /** Less than a block of the noise suppressor. */
  private unfiltered = new Float32Array(0);
  private readonly loudness: Loudness;
  private receivedSamples = 0;
  private carryByte: number | null = null;
  private readonly maxSamples: number;
  private readonly maxDurationMs: number | undefined;
  private readonly silenceRmsFloor: number;
  private readonly sampleRate: number;
  private maxDurationTimer: ReturnType<typeof setTimeout> | null = null;
  private soundCheck: ReturnType<typeof setInterval> | undefined;
  private checksWithoutSound = 0;
  private stopInFlight: Promise<void> | null = null;
  private starting = false;
  private cancelled = false;
  private finishing = false;
  private endedBecause: string | undefined;

  constructor(
    private readonly options?: {
      readonly sampleRate?: number | undefined;
      /** Without one it records until it is stopped. */
      readonly maxDurationMs?: number | undefined;
      readonly silenceRmsFloor?: number | undefined;
      readonly enableNoiseSuppression?: boolean | undefined;
      readonly spawnProcess?: typeof spawnContainedProcess | undefined;
      readonly stopChild?: typeof stopChildGracefully | undefined;
      readonly discoverBackends?: typeof discoverRecorderBackends | undefined;
      readonly createNoiseSuppression?: typeof createSpeexNoiseSuppression | undefined;
      /** Takes the sound. The recording ends when it can't. */
      readonly onSound?: ((samples: Float32Array) => void) | undefined;
      readonly onEnded?: ((why: string) => void) | undefined;
    },
  ) {
    this.sampleRate = validateCaptureSampleRate(options?.sampleRate ?? CAPTURE_SAMPLE_RATE);
    this.loudness = new Loudness(this.sampleRate);
    const maxDurationMs = options?.maxDurationMs;
    if (maxDurationMs !== undefined && !(maxDurationMs > 0)) {
      throw new RangeError(`Invalid maxDurationMs: ${String(maxDurationMs)} (expected a positive number)`);
    }
    this.maxDurationMs = maxDurationMs === undefined ? undefined : Math.floor(Math.max(1_000, maxDurationMs));
    this.maxSamples = this.maxDurationMs === undefined ? Infinity : Math.floor((this.sampleRate * this.maxDurationMs) / 1000);
    const rawSilenceRmsFloor = options?.silenceRmsFloor ?? SILENCE_RMS;
    if (typeof rawSilenceRmsFloor !== 'number' || !Number.isFinite(rawSilenceRmsFloor) || rawSilenceRmsFloor < 0) {
      throw new RangeError(`Invalid silenceRmsFloor: ${String(rawSilenceRmsFloor)} (expected finite non-negative number)`);
    }
    this.silenceRmsFloor = rawSilenceRmsFloor;
  }

  private cleanupEphemeralCwd(): void {
    const dir = this.ephemeralCwd;
    this.ephemeralCwd = null;
    if (dir) {
      try { removeTreeSync(dir); } catch { /* ignore */ }
    }
  }

  private clearTimers(): void {
    clearInterval(this.soundCheck);
    if (this.maxDurationTimer !== null) {
      clearTimeout(this.maxDurationTimer);
      this.maxDurationTimer = null;
    }
  }

  private stopActiveChild(): Promise<void> {
    this.clearTimers();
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

  /** Nobody has stopped it. */
  private endByItself(why: string): void {
    if (this.endedBecause !== undefined || this.cancelled || this.finishing) return;
    this.endedBecause = why;
    void this.stopActiveChild();
    try { this.options?.onEnded?.(why); } catch { /* ignore */ }
  }

  /** The recorder has closed its output, or gives no sound: in its own words, when it has any. */
  private why(fallback: string): string {
    const said = this.stderrText.trim();
    if (!said) return fallback;
    const { cause, summary } = diagnoseRecorderFailure(said);
    return cause === 'unknown' ? `${fallback}: ${said.split('\n').at(-1)}` : summary;
  }

  /** Hands on what has no noise in it any more. */
  private take(samples: Float32Array): void {
    this.loudness.add(samples);
    this.options?.onSound?.(samples);
  }

  private filter(frame: Float32Array): void {
    if (!this.noiseStage) {
      this.take(frame);
      return;
    }
    const all = new Float32Array(this.unfiltered.length + frame.length);
    all.set(this.unfiltered);
    all.set(frame, this.unfiltered.length);
    const whole = all.length - (all.length % SPEEX_BLOCK_SAMPLES);
    this.unfiltered = all.slice(whole);
    if (whole === 0) return;
    this.noiseSuppressed = true;
    this.take(this.noiseStage.process(all.subarray(0, whole)));
  }

  /** Feed raw 16-bit little-endian signed PCM bytes (used by live subprocess stdout AND deterministic unit tests). */
  pushRawPcm16Bytes(buf: Uint8Array): void {
    if (this.cancelled || this.endedBecause !== undefined || buf.length === 0) return;
    this.checksWithoutSound = 0;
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
    const count = Math.min(usableBytes / 2, this.maxSamples - this.receivedSamples);
    if (count <= 0) return;
    const view = new DataView(data.buffer, data.byteOffset, usableBytes);
    const frame = new Float32Array(count);
    for (let i = 0; i < count; i += 1) {
      frame[i] = view.getInt16(i * 2, true);
    }
    this.receivedSamples += count;
    try {
      this.filter(frame);
    } catch (err) {
      this.endByItself(err instanceof Error ? err.message : String(err));
    }
    if (this.receivedSamples >= this.maxSamples) this.endByItself('The recording is as long as it was meant to be');
  }

  async start(options?: { readonly backend?: RecorderBackendKind | undefined; readonly device?: string | undefined }): Promise<RecorderCommandSpec> {
    if (this.cancelled || this.finishing) {
      throw new Error('Capture cancelled');
    }
    if (this.child || this.starting) {
      throw new Error('PushToTalkSession is already active.');
    }
    this.starting = true;
    try {
      if (this.options?.enableNoiseSuppression ?? true) {
        const createNs = this.options?.createNoiseSuppression ?? createSpeexNoiseSuppression;
        const stage = await createNs({
          frameSamples: SPEEX_BLOCK_SAMPLES,
          sampleRate: this.sampleRate,
        });
        if (this.cancelled || this.finishing) {
          stage.close();
          throw new Error('Capture cancelled');
        }
        this.noiseStage = stage;
      }
      if (this.cancelled || this.finishing) {
        throw new Error('Capture cancelled');
      }
      const discover = this.options?.discoverBackends ?? discoverRecorderBackends;
      const available = discover();
      const chosen = options?.backend ?? available[0]?.backend;
      if (!chosen) {
        throw new Error(NO_RECORDER);
      }
      const spec = buildRecorderCommand(chosen, { sampleRate: this.sampleRate, device: options?.device });
      const spawnFn = this.options?.spawnProcess ?? spawnContainedProcess;
      const resolvedCwd = resolveVoiceRecorderCwd();
      if (resolvedCwd.ephemeral) {
        this.ephemeralCwd = resolvedCwd.cwd;
      }
      try {
        this.child = spawnFn(spec.command, {
          cwd: resolvedCwd.cwd,
          env: buildAudioRecorderChildEnv(process.env),
          sandboxPolicy: 'host',
          stdout: 'pipe',
          stderr: 'pipe',
        });
      } catch (err) {
        const others = available.map((found) => found.backend).filter((backend) => backend !== chosen);
        throw new Error(whyNotStarted(chosen, err, others), { cause: err });
      }

      this.clearTimers();
      if (this.maxDurationMs !== undefined) {
        const timer = setTimeout(() => {
          this.maxDurationTimer = null;
          this.endByItself(this.receivedSamples > 0 ? 'The recording is as long as it was meant to be' : this.why('No sound comes from the microphone'));
        }, this.maxDurationMs);
        unrefTimer(timer);
        this.maxDurationTimer = timer;
      }
      this.soundCheck = setInterval(() => {
        this.checksWithoutSound += 1;
        if (this.checksWithoutSound >= CHECKS_WITHOUT_SOUND) this.endByItself(this.why('No sound comes from the microphone'));
      }, SOUND_CHECK_MS);
      unrefTimer(this.soundCheck);

      const { exited } = this.child;
      const stdout = this.child.stdout;
      if (stdout && typeof stdout !== 'number') {
        this.stdoutDone = (async () => {
          const reader = stdout.getReader();
          this.stdoutReader = reader;
          try {
            while (!this.cancelled) {
              const { done, value } = await reader.read();
              if (done || this.cancelled) break;
              if (value) this.pushRawPcm16Bytes(value);
              if (this.endedBecause !== undefined) {
                await reader.cancel().catch(() => {});
                break;
              }
            }
          } catch { /* closed */ } finally {
            if (this.stdoutReader === reader) this.stdoutReader = null;
            try { reader.releaseLock(); } catch { /* ignore */ }
          }
        })();
      }
      const stderr = this.child.stderr;
      if (stderr && typeof stderr !== 'number') {
        this.stderrDone = (async () => {
          const reader = stderr.getReader();
          this.stderrReader = reader;
          const decoder = new TextDecoder();
          try {
            while (!this.cancelled) {
              const { done, value } = await reader.read();
              if (done || this.cancelled) break;
              if (value && this.stderrText.length < 16_384) {
                this.stderrText += decoder.decode(value, { stream: true });
                if (this.stderrText.length > 16_384) this.stderrText = firstChars(this.stderrText, 16_384);
              }
            }
          } catch { /* closed */ } finally {
            if (this.stderrReader === reader) this.stderrReader = null;
            try { reader.releaseLock(); } catch { /* ignore */ }
          }
        })();
      }
      void this.stdoutDone?.then(async () => {
        // What it complains about may come after its sound, unless something else still holds its output
        await Promise.race([this.stderrDone, exited.catch(() => {}).then(() => new Promise((resolve) => { setTimeout(resolve, 500); }))]);
        this.endByItself(this.why('The program that records has ended by itself'));
      });
      return spec;
    } catch (err) {
      await this.stopActiveChild();
      this.cleanupEphemeralCwd();
      this.noiseStage?.close();
      this.noiseStage = null;
      throw err;
    } finally {
      this.starting = false;
    }
  }

  /** Takes no more sound. */
  async cancel(): Promise<void> {
    this.cancelled = true;
    await Promise.allSettled([
      this.stdoutReader?.cancel(),
      this.stderrReader?.cancel(),
      this.stopActiveChild(),
    ]);
    if (this.stdoutDone) {
      await this.stdoutDone.catch(() => {});
      this.stdoutDone = null;
    }
    if (this.stderrDone) {
      await this.stderrDone.catch(() => {});
      this.stderrDone = null;
    }
    this.cleanupEphemeralCwd();
    this.noiseStage?.close();
    this.noiseStage = null;
  }

  async finish(): Promise<PushToTalkResult> {
    this.finishing = true;
    await this.stopActiveChild();
    if (this.stdoutDone) {
      await this.stdoutDone.catch(() => {});
      this.stdoutDone = null;
    }
    if (this.stderrDone) {
      await this.stderrDone.catch(() => {});
      this.stderrDone = null;
    }
    this.cleanupEphemeralCwd();

    this.noiseStage?.close();
    this.noiseStage = null;

    const { samples, rms, loudest } = this.loudness;
    const trimmedStderr = this.stderrText.trim();
    const diagnosis = samples === 0 && trimmedStderr
      ? diagnoseRecorderFailure(trimmedStderr)
      : undefined;
    return {
      durationMs: Math.round((samples / this.sampleRate) * 1000),
      sampleCount: samples,
      rms,
      isSilent: loudest < this.silenceRmsFloor,
      noiseSuppressed: this.noiseSuppressed,
      ...(trimmedStderr ? { stderr: trimmedStderr } : {}),
      ...(diagnosis ? { diagnosis } : {}),
      ...(this.endedBecause === undefined ? {} : { endedBecause: this.endedBecause }),
    };
  }
}
