/** Provision pinned local TTS and STT artifacts with checksum verification.
 * Completed components are reused; failures report their component and reason.
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { logger } from '../../utils/logger.js';
import { inheritedEnvWithoutCredentials } from '../../tools/exec/credential-env.js';
import { summarizeError } from '../../utils/error-display.js';
import { withProcessLock } from '../../utils/process-lock.js';
import { writeJsonFileAtomic } from '../../utils/atomic-json-store.js';
import { publishReplacement, recoverReplacements, stageReplacement } from '../../state/commit-point.js';
import { downloadVerifiedFile, fileMatchesCached, type VerifiedDownloadResult, type VerifiedDownloadSpec } from './download-verified.js';
import type { VoiceInstallProgressSnapshot } from './install-progress.js';
import {
  DEFAULT_PIPER_VOICE,
  DEFAULT_WHISPER_MODEL,
  PIPER_ENGINES,
  WHISPER_ENGINES,
  currentVoicePlatform,
  formatUnsupportedVoicePlatformReason,
  piperProvisionBytes,
  resolveVoicePlatform,
  type PiperEngineManifest,
  type PiperVoiceManifest,
  type WhisperEngineManifest,
  type WhisperModelManifest,
  type VoicePlatform,
} from './manifest.js';

/** The install stamp file: records installed versions + the config keys install wrote. */
const INSTALL_STAMP_FILE = 'install-stamp.json';

/** What the last successful install put on disk (versions) and wrote to config. */
export interface VoiceInstallStamp {
  readonly engineVersion: string;
  readonly voiceId: string;
  /** Installed whisper engine version (absent when STT is not provisioned). */
  readonly sttEngineVersion?: string | undefined;
  /** Installed whisper model id (absent when STT is not provisioned). */
  readonly sttModelId?: string | undefined;
  /** The exact voice.local.* values THIS installer wrote (ownership marker). */
  readonly configWrites: Record<string, string>;
}

export interface ManagedVoicePaths {
  readonly managedRoot: string;
  readonly enginesDir: string;
  readonly modelsDir: string;
  readonly piperArchive: string;
  readonly piperBinary: string;
  readonly defaultVoiceOnnx: string;
  readonly defaultVoiceJson: string;
  /** The whisper bundle archive path. */
  readonly whisperArchive: string;
  readonly whisperBinary: string;
  readonly whisperModel: string;
}

export function resolveManagedVoicePaths(managedRoot: string, platform?: VoicePlatform | null): ManagedVoicePaths {
  const enginesDir = join(managedRoot, 'engines');
  const modelsDir = join(managedRoot, 'models');
  // The binary's location inside the extracted archive comes from the PLATFORM
  // manifest entry, a platform whose tarball layout differs sets its own
  // binaryRelPath (a duplicated constant here silently broke that).
  const resolved = platform === undefined ? currentVoicePlatform() : platform;
  const binaryRelPath = (resolved ? PIPER_ENGINES[resolved]?.binaryRelPath : undefined) ?? 'piper/piper';
  const whisperRelPath = (resolved ? WHISPER_ENGINES[resolved]?.binaryRelPath : undefined) ?? 'whisper/whisper-cli';
  return {
    managedRoot,
    enginesDir,
    modelsDir,
    piperArchive: join(enginesDir, 'piper.tar.gz'),
    piperBinary: join(enginesDir, binaryRelPath),
    defaultVoiceOnnx: join(modelsDir, `${DEFAULT_PIPER_VOICE.id}.onnx`),
    defaultVoiceJson: join(modelsDir, `${DEFAULT_PIPER_VOICE.id}.onnx.json`),
    whisperArchive: join(enginesDir, 'whisper.tar.gz'),
    whisperBinary: join(enginesDir, whisperRelPath),
    whisperModel: join(modelsDir, `${DEFAULT_WHISPER_MODEL.id}.bin`),
  };
}

/**
 * Resolve the dynamic-library search directories for a managed engine tree
 * (`LD_LIBRARY_PATH` on Linux, `DYLD_LIBRARY_PATH` / `DYLD_FALLBACK_LIBRARY_PATH` on macOS).
 */
export function resolveManagedLibraryDirs(
  managedRoot: string,
  engine: 'piper' | 'whisper-cpp',
  platform?: VoicePlatform | null,
): readonly string[] {
  const resolved = platform === undefined ? currentVoicePlatform() : platform;
  const enginesDir = join(managedRoot, 'engines');
  const manifest = engine === 'piper'
    ? (resolved ? PIPER_ENGINES[resolved] : undefined)
    : (resolved ? WHISPER_ENGINES[resolved] : undefined);
  const relDirs = manifest?.libraryRelDirs;
  if (relDirs && relDirs.length > 0) {
    return relDirs.map((rel) => join(enginesDir, rel));
  }
  const paths = resolveManagedVoicePaths(managedRoot, resolved);
  return [dirname(engine === 'piper' ? paths.piperBinary : paths.whisperBinary)];
}

export interface VoiceTargetOverride {
  readonly platform: string;
  readonly arch: string;
}

function resolveProvisionTarget(options: {
  readonly platform?: VoicePlatform | null | undefined;
  readonly target?: VoiceTargetOverride | undefined;
}): { readonly platform: VoicePlatform | null; readonly label: string } {
  if (options.platform !== undefined) {
    const label = options.platform ?? (options.target ? `${options.target.platform}-${options.target.arch}` : `${process.platform}-${process.arch}`);
    return { platform: options.platform, label };
  }
  if (options.target !== undefined) {
    return {
      platform: resolveVoicePlatform(options.target.platform, options.target.arch),
      label: `${options.target.platform}-${options.target.arch}`,
    };
  }
  const current = currentVoicePlatform();
  return { platform: current, label: current ?? `${process.platform}-${process.arch}` };
}

/** Read the install stamp, or null when absent/corrupt. */
export function readVoiceInstallStamp(managedRoot: string): VoiceInstallStamp | null {
  try {
    const raw = readFileSync(join(managedRoot, INSTALL_STAMP_FILE), 'utf-8');
    const parsed = JSON.parse(raw) as VoiceInstallStamp;
    if (typeof parsed.engineVersion !== 'string' || typeof parsed.voiceId !== 'string') return null;
    return {
      engineVersion: parsed.engineVersion,
      voiceId: parsed.voiceId,
      ...(typeof parsed.sttEngineVersion === 'string' ? { sttEngineVersion: parsed.sttEngineVersion } : {}),
      ...(typeof parsed.sttModelId === 'string' ? { sttModelId: parsed.sttModelId } : {}),
      configWrites: parsed.configWrites ?? {},
    };
  } catch {
    return null;
  }
}

/** Persist the install stamp (best effort, a failed stamp write is logged, not fatal). */
/** Write the install stamp; false when it could not be written (the failure is logged). */
export function writeVoiceInstallStamp(managedRoot: string, stamp: VoiceInstallStamp): boolean {
  try {
    mkdirSync(managedRoot, { recursive: true });
    // Atomic: a torn stamp reads as absent, which would make every installer-written key look user-set.
    writeJsonFileAtomic(join(managedRoot, INSTALL_STAMP_FILE), stamp);
    return true;
  } catch (error) {
    logger.warn('voice install stamp write failed', { managedRoot, error: summarizeError(error) });
    return false;
  }
}

export type ProvisionPhase = 'skip' | 'download' | 'verify' | 'extract' | 'done' | 'error';
export interface VoiceProvisionProgress {
  readonly component: string;
  readonly phase: ProvisionPhase;
  readonly message?: string | undefined;
  /** The component's pinned size in bytes, where the manifest knows it. */
  readonly bytesTotal?: number | undefined;
  /** Bytes on disk for this component, reported as they land (about every MiB) and at done/skip. */
  readonly bytesDone?: number | undefined;
}

export type TtsProvisionState = 'provisioned' | 'unsupported-platform' | 'download-failed' | 'checksum-mismatch';
/** STT terminal states: the same as TTS, each reported for the STT half on its own. */
export type SttProvisionState = TtsProvisionState;
export interface VoiceComponentOutcome {
  readonly id: string;
  readonly state: 'installed' | 'skipped' | 'failed';
  readonly bytes?: number | undefined;
  readonly error?: string | undefined;
}

export interface VoiceProvisionResult {
  readonly platform: VoicePlatform | null;
  readonly tts: {
    readonly engine: 'piper';
    readonly state: TtsProvisionState;
    readonly binaryPath?: string | undefined;
    readonly modelPath?: string | undefined;
    readonly reason?: string | undefined;
  };
  readonly stt: {
    readonly engine: 'whisper-cpp';
    readonly state: SttProvisionState;
    readonly binaryPath?: string | undefined;
    readonly modelPath?: string | undefined;
    readonly reason?: string | undefined;
  };
  readonly components: readonly VoiceComponentOutcome[];
}

export type ArchiveExtractor = (archivePath: string, destDir: string, signal?: AbortSignal) => Promise<void>;

const TAR_EXTRACT_TIMEOUT_MS = 120_000;
const TAR_KILL_GRACE_MS = 2_000;
const MAX_TAR_LIST_STDOUT_BYTES = 16 * 1024 * 1024;
const MAX_TAR_STDERR_BYTES = 256 * 1024;

async function readBoundedStreamText(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  mode: 'fail' | 'truncate',
  label: string,
  onOverflow?: () => void,
): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let keptBytes = 0;
  let totalBytes = 0;
  let completed = false;
  let cancelled = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (mode === 'fail') {
        if (totalBytes > maxBytes) {
          cancelled = true;
          onOverflow?.();
          await reader.cancel().catch(() => undefined);
          throw new Error(`${label} output exceeded ${maxBytes} bytes`);
        }
        chunks.push(value);
        keptBytes += value.byteLength;
      } else if (keptBytes < maxBytes) {
        const remaining = maxBytes - keptBytes;
        const slice = value.byteLength <= remaining ? value : value.subarray(0, remaining);
        chunks.push(slice);
        keptBytes += slice.byteLength;
      }
    }
  } finally {
    if (!completed && !cancelled) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
  return Buffer.concat(chunks, keptBytes).toString('utf8');
}

async function runTarSubprocess(
  args: readonly string[],
  options: {
    readonly env: Record<string, string>;
    readonly stdout: 'pipe' | 'ignore';
    readonly maxStdoutBytes?: number;
    readonly maxStderrBytes: number;
    readonly timeoutMs: number;
    readonly signal?: AbortSignal | undefined;
    readonly label: string;
  },
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  options.signal?.throwIfAborted();
  const proc = Bun.spawn(['tar', ...args], {
    stdin: 'ignore',
    stdout: options.stdout,
    stderr: 'pipe',
    env: options.env,
  });
  let exited = false;
  let timedOut = false;
  let aborted = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  const clearTimers = (): void => {
    if (timeoutTimer !== undefined) {
      clearTimeout(timeoutTimer);
      timeoutTimer = undefined;
    }
    if (killTimer !== undefined) {
      clearTimeout(killTimer);
      killTimer = undefined;
    }
  };
  const terminate = (): void => {
    if (exited) return;
    try { proc.kill('SIGTERM'); } catch { /* already exited */ }
    if (killTimer === undefined) {
      killTimer = setTimeout(() => {
        if (exited) return;
        try { proc.kill('SIGKILL'); } catch { /* already exited */ }
      }, TAR_KILL_GRACE_MS);
      killTimer.unref?.();
    }
  };
  const onAbort = (): void => {
    aborted = true;
    terminate();
  };
  timeoutTimer = setTimeout(() => {
    timedOut = true;
    terminate();
  }, options.timeoutMs);
  timeoutTimer.unref?.();
  options.signal?.addEventListener('abort', onAbort, { once: true });
  if (options.signal?.aborted) onAbort();

  const exitedPromise = proc.exited.then((code) => {
    exited = true;
    if (killTimer !== undefined) {
      clearTimeout(killTimer);
      killTimer = undefined;
    }
    return code;
  });

  try {
    const stdoutPromise = options.stdout === 'pipe' && proc.stdout && typeof proc.stdout !== 'number'
      ? readBoundedStreamText(
          proc.stdout,
          options.maxStdoutBytes ?? MAX_TAR_LIST_STDOUT_BYTES,
          'fail',
          options.label,
          terminate,
        )
      : Promise.resolve('');
    const stderrPromise = proc.stderr && typeof proc.stderr !== 'number'
      ? readBoundedStreamText(proc.stderr, options.maxStderrBytes, 'truncate', `${options.label} stderr`)
      : Promise.resolve('');
    const [exitCode, stdout, stderr] = await Promise.all([exitedPromise, stdoutPromise, stderrPromise]);
    if (timedOut) {
      throw new Error(`${options.label} timed out after ${options.timeoutMs}ms`);
    }
    if (aborted) {
      throw options.signal?.reason instanceof Error
        ? options.signal.reason
        : new Error(`${options.label} aborted`);
    }
    return { exitCode, stdout, stderr };
  } catch (error) {
    terminate();
    await exitedPromise.catch(() => undefined);
    throw error;
  } finally {
    clearTimers();
    options.signal?.removeEventListener('abort', onAbort);
  }
}

const defaultExtractor: ArchiveExtractor = async (archivePath, destDir, signal) => {
  signal?.throwIfAborted();
  mkdirSync(destDir, { recursive: true });
  const env = inheritedEnvWithoutCredentials();
  delete env['TAR_OPTIONS'];
  const listed = await runTarSubprocess(['-tzf', archivePath], {
    env,
    stdout: 'pipe',
    maxStdoutBytes: MAX_TAR_LIST_STDOUT_BYTES,
    maxStderrBytes: MAX_TAR_STDERR_BYTES,
    timeoutMs: TAR_EXTRACT_TIMEOUT_MS,
    signal,
    label: 'tar list',
  });
  if (listed.exitCode !== 0) {
    throw new Error(`tar list failed (exit ${listed.exitCode}): ${listed.stderr.slice(0, 500)}`);
  }
  for (const entry of listed.stdout.split(/\r?\n/)) {
    if (entry.length === 0) continue;
    const normalized = entry.replace(/\\/g, '/');
    if (entry.includes('\0') || normalized.startsWith('/') || normalized.split('/').includes('..')) {
      throw new Error(`tar archive contains unsafe path entry: ${entry}`);
    }
  }
  const extracted = await runTarSubprocess(['--no-same-owner', '-xzf', archivePath, '-C', destDir], {
    env,
    stdout: 'ignore',
    maxStderrBytes: MAX_TAR_STDERR_BYTES,
    timeoutMs: TAR_EXTRACT_TIMEOUT_MS,
    signal,
    label: 'tar extract',
  });
  if (extracted.exitCode !== 0) {
    throw new Error(`tar extract failed (exit ${extracted.exitCode}): ${extracted.stderr.slice(0, 500)}`);
  }
};

export interface VoiceProvisionOptions {
  readonly managedRoot: string;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly onProgress?: ((progress: VoiceProvisionProgress) => void) | undefined;
  /** Stops the downloads; a partial file is kept so the next install resumes it. */
  readonly signal?: AbortSignal | undefined;
  readonly extractArchive?: ArchiveExtractor | undefined;
  /** Override the detected platform (tests). */
  readonly platform?: VoicePlatform | null | undefined;
  /** Override raw OS platform + CPU arch for target resolution and diagnostics (tests). */
  readonly target?: VoiceTargetOverride | undefined;
  /** Override the pinned engine manifest (tests / staged rollouts). */
  readonly engineOverride?: PiperEngineManifest | undefined;
  /** Override the pinned default voice manifest (tests / staged rollouts). */
  readonly voiceOverride?: PiperVoiceManifest | undefined;
  /** Override the pinned whisper engine manifest (tests / staged rollouts). */
  readonly whisperOverride?: WhisperEngineManifest | undefined;
  /** Override the pinned whisper model manifest (tests / staged rollouts). */
  readonly whisperModelOverride?: WhisperModelManifest | undefined;
}

/** Provision the managed local voice runtime: the piper TTS half and the whisper STT half, each on its own. */
async function provisionLocalVoiceRuntimeLocked(options: VoiceProvisionOptions): Promise<VoiceProvisionResult> {
  const { platform: resolvedPlatform, label: targetLabel } = resolveProvisionTarget(options);
  const emit = (
    component: string,
    phase: ProvisionPhase,
    message?: string,
    bytes?: { readonly bytesTotal?: number | undefined; readonly bytesDone?: number | undefined },
  ): void => {
    options.onProgress?.({
      component,
      phase,
      ...(message ? { message } : {}),
      ...(bytes?.bytesTotal !== undefined ? { bytesTotal: bytes.bytesTotal } : {}),
      ...(bytes?.bytesDone !== undefined ? { bytesDone: bytes.bytesDone } : {}),
    });
  };
  const paths = resolveManagedVoicePaths(options.managedRoot, resolvedPlatform);
  const components: VoiceComponentOutcome[] = [];
  const extractArchive = options.extractArchive ?? defaultExtractor;
  const priorStamp = readVoiceInstallStamp(options.managedRoot);

  const download = async (id: string, spec: VerifiedDownloadSpec, dest: string): Promise<VerifiedDownloadResult> => {
    const result = await downloadVerifiedFile({
      spec,
      destPath: dest,
      fetchImpl: options.fetchImpl,
      signal: options.signal,
      onProgress: (phase, message, bytesDone) => emit(id, phase, message, {
        ...(spec.bytes > 0 ? { bytesTotal: spec.bytes } : {}),
        ...(bytesDone !== undefined ? { bytesDone } : {}),
      }),
    });
    if (result.ok) {
      components.push({ id, state: result.skipped ? 'skipped' : 'installed', bytes: result.bytes });
    } else {
      components.push({ id, state: 'failed', error: result.error });
    }
    return result;
  };

  // The halves share nothing but the managed root: speech-to-text (what the
  // wake word and dictation need) never waits on, or fails with, text-to-speech.
  const tts = await provisionPiperTts({ options, platform: resolvedPlatform, targetLabel, paths, priorStamp, components, extractArchive, download, emit });
  const whisperOutcome = resolvedPlatform
    ? await provisionWhisperStt({ options, platform: resolvedPlatform, targetLabel, paths, priorStamp, components, extractArchive, download, emit })
    : {
        stt: {
          engine: 'whisper-cpp' as const,
          state: 'unsupported-platform' as const,
          reason: formatUnsupportedVoicePlatformReason('whisper-cpp', targetLabel),
        },
        installedEngineVersion: null,
        installedModelId: null,
      };

  // Stamp the installed versions so a later manifest bump knows to replace. A
  // half that did not install this run keeps what the prior stamp recorded.
  const engineVersion = tts.installedEngineVersion ?? priorStamp?.engineVersion;
  const sttEngineVersion = whisperOutcome.installedEngineVersion ?? priorStamp?.sttEngineVersion;
  const sttModelId = whisperOutcome.installedModelId ?? priorStamp?.sttModelId;
  if (engineVersion !== undefined || sttEngineVersion !== undefined) {
    writeVoiceInstallStamp(options.managedRoot, {
      engineVersion: engineVersion ?? '',
      voiceId: tts.installedVoiceId ?? priorStamp?.voiceId ?? '',
      ...(sttEngineVersion !== undefined ? { sttEngineVersion } : {}),
      ...(sttModelId !== undefined ? { sttModelId } : {}),
      configWrites: priorStamp?.configWrites ?? {},
    });
  }
  return { platform: resolvedPlatform, tts: tts.tts, stt: whisperOutcome.stt, components };
}

interface ProvisionHalfContext {
  readonly options: VoiceProvisionOptions;
  readonly targetLabel: string;
  readonly paths: ManagedVoicePaths;
  readonly priorStamp: VoiceInstallStamp | null;
  readonly components: VoiceComponentOutcome[];
  readonly extractArchive: ArchiveExtractor;
  readonly download: (id: string, spec: VerifiedDownloadSpec, dest: string) => Promise<VerifiedDownloadResult>;
  readonly emit: (component: string, phase: ProvisionPhase, message?: string) => void;
}

/** The TTS provision outcome plus what it put on disk (for the stamp). */
interface PiperProvisionOutcome {
  readonly tts: VoiceProvisionResult['tts'];
  readonly installedEngineVersion: string | null;
  readonly installedVoiceId: string | null;
}

/** Provision the TTS half: the default piper voice and the pinned piper engine. */
async function provisionPiperTts(ctx: ProvisionHalfContext & { readonly platform: VoicePlatform | null }): Promise<PiperProvisionOutcome> {
  const { options, platform, targetLabel, paths, priorStamp, components, extractArchive, download, emit } = ctx;
  const engine = options.engineOverride ?? (platform ? PIPER_ENGINES[platform] : undefined);
  const voice = options.voiceOverride ?? DEFAULT_PIPER_VOICE;
  const unprovisioned = (tts: VoiceProvisionResult['tts']): PiperProvisionOutcome => ({ tts, installedEngineVersion: null, installedVoiceId: null });
  if (!platform || !engine) {
    const reason = formatUnsupportedVoicePlatformReason('piper', targetLabel);
    emit('piper-engine', 'error', reason);
    return unprovisioned({ engine: 'piper', state: 'unsupported-platform', reason });
  }

  // 1. Default voice (onnx + json), then 2. the engine archive.
  const onnx = await download('piper-voice-onnx', voice.onnx, paths.defaultVoiceOnnx);
  const jsonCfg = onnx.ok ? await download('piper-voice-json', voice.json, paths.defaultVoiceJson) : null;
  const archive = onnx.ok && jsonCfg?.ok ? await download('piper-engine', engine.archive, paths.piperArchive) : null;
  const failed = [onnx, jsonCfg, archive].find((r) => r && !r.ok) as Extract<VerifiedDownloadResult, { ok: false }> | undefined;
  if (failed) {
    const state: TtsProvisionState = failed.reason === 'checksum-mismatch' ? 'checksum-mismatch' : 'download-failed';
    emit('piper-engine', 'error', failed.error);
    return unprovisioned({ engine: 'piper', state, reason: failed.error });
  }

  // 3. Extract the engine. Extraction runs when the binary is missing OR the
  // pinned engine version differs from the installed stamp (a version bump
  // must REPLACE the old binary, skipping on mere existence made engine
  // updates a silent no-op) OR the archive was freshly re-downloaded.
  const archiveFresh = archive !== null && archive.ok && !archive.skipped;
  const versionChanged = priorStamp !== null && priorStamp.engineVersion !== '' && priorStamp.engineVersion !== engine.version;
  const needsExtract = !existsSync(paths.piperBinary) || versionChanged || archiveFresh;
  if (needsExtract) {
    try {
      emit('piper-engine', 'extract', versionChanged ? `updating piper engine ${priorStamp?.engineVersion} -> ${engine.version}` : 'extracting piper engine');
      await extractEngineAtomically(paths.enginesDir, paths.piperArchive, engine.binaryRelPath, extractArchive, {
        ...(engine.helperBinaryRelPaths !== undefined ? { helperBinaryRelPaths: engine.helperBinaryRelPaths } : {}),
        platform,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
    } catch (error) {
      const message = summarizeError(error);
      emit('piper-engine', 'error', message);
      components.push({ id: 'piper-engine-extract', state: 'failed', error: message });
      return unprovisioned({ engine: 'piper', state: 'download-failed', reason: `piper extract failed: ${message}` });
    }
  }
  if (!isUsableBinary(paths.piperBinary)) {
    const message = `piper binary not found (or not executable) at ${paths.piperBinary} after extraction`;
    emit('piper-engine', 'error', message);
    return unprovisioned({ engine: 'piper', state: 'download-failed', reason: message });
  }
  emit('piper-engine', 'done', 'local TTS provisioned');
  return {
    tts: { engine: 'piper', state: 'provisioned', binaryPath: paths.piperBinary, modelPath: paths.defaultVoiceOnnx },
    installedEngineVersion: engine.version,
    installedVoiceId: voice.id,
  };
}

/** The STT provision outcome plus what it ACTUALLY put on disk (for the stamp). */
interface WhisperProvisionOutcome {
  readonly stt: VoiceProvisionResult['stt'];
  /** The whisper engine version now on disk from a pin-verified archive, or null when this run did not install one. */
  readonly installedEngineVersion: string | null;
  /** The whisper model id verified on disk this run, or null. */
  readonly installedModelId: string | null;
}

/**
 * Provision the STT half: the pinned goodvibes whisper.cpp bundle from its
 * hosted origins plus the default ggml model. Every terminal state is its own;
 * TTS never decides it. Extraction runs only from an archive that verified
 * against the current pin.
 */
async function provisionWhisperStt(ctx: ProvisionHalfContext & { readonly platform: VoicePlatform }): Promise<WhisperProvisionOutcome> {
  const { options, platform, targetLabel, paths, priorStamp, components, extractArchive, download, emit } = ctx;
  const whisper = options.whisperOverride ?? WHISPER_ENGINES[platform];
  const model = options.whisperModelOverride ?? DEFAULT_WHISPER_MODEL;
  const unprovisioned = (stt: VoiceProvisionResult['stt']): WhisperProvisionOutcome =>
    ({ stt, installedEngineVersion: null, installedModelId: null });
  if (!whisper) {
    return unprovisioned({
      engine: 'whisper-cpp',
      state: 'unsupported-platform',
      reason: formatUnsupportedVoicePlatformReason('whisper-cpp', targetLabel),
    });
  }

  const bundle = await download('whisper-engine', whisper.bundle, paths.whisperArchive);
  if (!bundle.ok) {
    const state: SttProvisionState = bundle.reason === 'checksum-mismatch' ? 'checksum-mismatch' : 'download-failed';
    emit('whisper-engine', 'error', bundle.error);
    return unprovisioned({ engine: 'whisper-cpp', state, reason: bundle.error });
  }
  const modelResult = await download('whisper-model', model.bin, paths.whisperModel);
  if (!modelResult.ok) {
    const state: SttProvisionState = modelResult.reason === 'checksum-mismatch' ? 'checksum-mismatch' : 'download-failed';
    emit('whisper-model', 'error', modelResult.error);
    return unprovisioned({ engine: 'whisper-cpp', state, reason: modelResult.error });
  }

  const versionChanged = priorStamp?.sttEngineVersion !== undefined && priorStamp.sttEngineVersion !== whisper.version;
  if (!isUsableBinary(paths.whisperBinary) || versionChanged || !bundle.skipped) {
    try {
      emit('whisper-engine', 'extract', versionChanged ? `updating whisper engine ${priorStamp?.sttEngineVersion} -> ${whisper.version}` : 'extracting whisper engine');
      await extractEngineAtomically(paths.enginesDir, paths.whisperArchive, whisper.binaryRelPath, extractArchive, {
        ...(whisper.helperBinaryRelPaths !== undefined ? { helperBinaryRelPaths: whisper.helperBinaryRelPaths } : {}),
        platform,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
    } catch (error) {
      const message = summarizeError(error);
      emit('whisper-engine', 'error', message);
      components.push({ id: 'whisper-engine-extract', state: 'failed', error: message });
      return unprovisioned({ engine: 'whisper-cpp', state: 'download-failed', reason: `whisper extract failed: ${message}` });
    }
  }
  if (!isUsableBinary(paths.whisperBinary)) {
    const message = `whisper binary not found (or not executable) at ${paths.whisperBinary} after extraction`;
    emit('whisper-engine', 'error', message);
    return unprovisioned({ engine: 'whisper-cpp', state: 'download-failed', reason: message });
  }
  emit('whisper-engine', 'done', 'local STT provisioned');
  return {
    stt: { engine: 'whisper-cpp', state: 'provisioned', binaryPath: paths.whisperBinary, modelPath: paths.whisperModel },
    installedEngineVersion: whisper.version,
    installedModelId: model.id,
  };
}

/** A binary is usable when it exists as a non-empty, executable regular file (never a symlink). */
function isUsableBinary(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return !stat.isSymbolicLink() && stat.isFile() && stat.size > 0 && (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

export interface ExtractEngineOptions {
  /** Additional helper binaries relative to the extract root that should be marked 0o755 when present. */
  readonly helperBinaryRelPaths?: readonly string[] | undefined;
  /** Target platform (for platform-specific shared library normalization). */
  readonly platform?: VoicePlatform | null | undefined;
  /** Optional cancellation signal forwarded to the archive extractor. */
  readonly signal?: AbortSignal | undefined;
}

function isSharedLibraryName(name: string): boolean {
  return name.endsWith('.dylib') || name.endsWith('.so') || /\.so(?:\.\d+)+$/.test(name);
}

function isWithinRoot(candidatePath: string, rootRealPath: string): boolean {
  const rel = relative(rootRealPath, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function assertRegularDirChain(baseDir: string, relDir: string): boolean {
  const normalized = relDir.replace(/\\/g, '/');
  if (isAbsolute(normalized)) return false;
  const parts = normalized.split('/').filter((part) => part.length > 0 && part !== '.');
  let cur = baseDir;
  for (const part of parts) {
    if (part === '..') return false;
    cur = join(cur, part);
    try {
      const stat = lstatSync(cur);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Recursively inspect an extracted archive tree using `lstatSync` and reject any
 * symlink (resolved or dangling) whose target escapes `realpathSync(rootDir)`.
 */
function validateExtractedTree(rootDir: string): void {
  const rootStat = lstatSync(rootDir);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error(`extracted root is not a regular directory: ${rootDir}`);
  }
  const rootReal = realpathSync(rootDir);
  const walk = (dir: string): void => {
    const dirReal = realpathSync(dir);
    if (!isWithinRoot(dirReal, rootReal)) {
      throw new Error(`extracted directory escapes extraction root: ${relative(rootDir, dir)}`);
    }
    for (const entry of readdirSync(dir)) {
      const entryPath = join(dir, entry);
      const stat = lstatSync(entryPath);
      if (stat.isSymbolicLink()) {
        const linkTarget = readlinkSync(entryPath);
        const relEntry = relative(rootDir, entryPath);
        if (isAbsolute(linkTarget)) {
          throw new Error(`extracted archive contains absolute symlink: ${relEntry} -> ${linkTarget}`);
        }
        const lexicalTarget = resolve(dirReal, linkTarget);
        if (!isWithinRoot(lexicalTarget, rootReal)) {
          throw new Error(`extracted archive contains symlink escaping extraction root: ${relEntry} -> ${linkTarget}`);
        }
        let resolvedTarget: string;
        try {
          resolvedTarget = realpathSync(entryPath);
        } catch (error) {
          throw new Error(`extracted archive contains dangling or unresolvable symlink: ${relEntry} -> ${linkTarget} (${summarizeError(error)})`);
        }
        if (!isWithinRoot(resolvedTarget, rootReal)) {
          throw new Error(`extracted archive symlink resolves outside extraction root: ${relEntry} -> ${resolvedTarget}`);
        }
        continue;
      }
      if (stat.isDirectory()) {
        walk(entryPath);
      }
    }
  };
  walk(rootDir);
}

/** Ensure extracted binaries and bundled shared libraries carry 0o755 permission bits (regular files only, never following symlinks). */
function normalizeExtractedPermissions(
  tmpDir: string,
  topDir: string,
  binaryRelPath: string,
  helperBinaryRelPaths?: readonly string[] | undefined,
): void {
  if (!assertRegularDirChain(tmpDir, dirname(binaryRelPath))) {
    throw new Error(`extracted archive binary path traverses a symlink or missing directory: ${binaryRelPath}`);
  }
  const extractedBinary = join(tmpDir, binaryRelPath);
  let binaryStat: ReturnType<typeof lstatSync>;
  try {
    binaryStat = lstatSync(extractedBinary);
  } catch {
    throw new Error(`extracted archive is missing a usable binary at ${binaryRelPath}`);
  }
  if (binaryStat.isSymbolicLink() || !binaryStat.isFile() || binaryStat.size === 0) {
    throw new Error(`extracted archive binary at ${binaryRelPath} must be a non-empty regular file`);
  }
  chmodSync(extractedBinary, 0o755);

  for (const helperRel of helperBinaryRelPaths ?? []) {
    if (!assertRegularDirChain(tmpDir, dirname(helperRel))) continue;
    const helperPath = join(tmpDir, helperRel);
    try {
      const helperStat = lstatSync(helperPath);
      if (!helperStat.isSymbolicLink() && helperStat.isFile() && helperStat.size > 0) {
        chmodSync(helperPath, 0o755);
      }
    } catch {
      // Optional helper not present in this archive layout.
    }
  }

  for (const libRelDir of [topDir, `${topDir}/lib`]) {
    if (!assertRegularDirChain(tmpDir, libRelDir)) continue;
    const libDir = join(tmpDir, libRelDir);
    let entries: string[];
    try {
      entries = readdirSync(libDir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!isSharedLibraryName(entry)) continue;
      const entryPath = join(libDir, entry);
      try {
        const entryStat = lstatSync(entryPath);
        if (!entryStat.isSymbolicLink() && entryStat.isFile()) {
          chmodSync(entryPath, 0o755);
        }
      } catch {
        // Ignore unreadable entries; binary check runs next.
      }
    }
  }
}

/**
 * Atomic engine extraction: untar into a TEMP directory, validate the extracted
 * tree contains no escaping symlinks, enforce 0o755 executable permission bits
 * on the main binary + helpers + shared libs (regular files only), verify the
 * expected binary exists non-empty and executable, then swap the extracted tree
 * into place (old tree renamed aside and removed). A kill mid-tar can never
 * leave a truncated binary at the final path reporting 'provisioned', the exact
 * partial-artifact class the download side already prevents via temp+rename.
 */
export async function extractEngineAtomically(
  enginesDir: string,
  archivePath: string,
  binaryRelPath: string,
  extractArchive: ArchiveExtractor = defaultExtractor,
  options?: ExtractEngineOptions,
): Promise<void> {
  const normalizedRelPath = binaryRelPath.replace(/\\/g, '/');
  const topDir = normalizedRelPath.split('/')[0] ?? '';
  if (!topDir || topDir === '.' || topDir === '..' || isAbsolute(normalizedRelPath) || normalizedRelPath.split('/').includes('..')) {
    throw new Error(`unsafe binaryRelPath: ${binaryRelPath}`);
  }
  options?.signal?.throwIfAborted();
  const finalTree = join(enginesDir, topDir);
  const tmpDir = join(enginesDir, `.extract-${Date.now().toString(36)}`);
  try {
    mkdirSync(tmpDir, { recursive: true });
    await extractArchive(archivePath, tmpDir, options?.signal);
    const extractedTopDir = join(tmpDir, topDir);
    validateExtractedTree(extractedTopDir);
    normalizeExtractedPermissions(tmpDir, topDir, binaryRelPath, options?.helperBinaryRelPaths);
    const extractedBinary = join(tmpDir, binaryRelPath);
    if (!isUsableBinary(extractedBinary)) {
      throw new Error(`extracted archive is missing a usable binary at ${binaryRelPath}`);
    }
    // Swap through the commit point: the installed tree is kept aside until the
    // new one is in place and its binary checks out, and comes back otherwise;
    // an interrupted swap is settled by the next run (reapProvisionLeftovers).
    const replacement = stageReplacement(finalTree, 'directory');
    renameSync(join(tmpDir, topDir), replacement.staged);
    try {
      publishReplacement(replacement, (tree) => {
        if (!isUsableBinary(join(tree, ...binaryRelPath.split('/').slice(1)))) throw new Error(`the installed tree has no usable binary at ${binaryRelPath}`);
      });
    } catch (error) {
      rmSync(replacement.staged, { recursive: true, force: true });
      throw error;
    }
  } finally {
    // Partial-extract cleanup: the temp tree never lingers.
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

export type VoiceRuntimeState = 'not-provisioned' | 'partial' | 'provisioned' | 'unsupported-platform';
export interface VoiceRuntimeStatus {
  readonly platform: VoicePlatform | null;
  readonly state: VoiceRuntimeState;
  readonly tts: {
    readonly engine: 'piper';
    readonly binaryPresent: boolean;
    readonly voicePresent: boolean;
    readonly binaryPath: string;
    readonly modelPath: string;
    readonly reason?: string | undefined;
  };
  readonly stt: {
    readonly engine: 'whisper-cpp';
    /** A managed goodvibes whisper bundle exists for this platform. */
    readonly supported: boolean;
    readonly state: 'not-provisioned' | 'partial' | 'provisioned' | 'unsupported-platform';
    readonly binaryPresent: boolean;
    readonly modelPresent: boolean;
    readonly binaryPath: string;
    readonly modelPath: string;
    readonly reason?: string | undefined;
  };
  /** Total download size of a fresh provision, in bytes (null on unsupported platforms). */
  readonly offerBytes: number | null;
  /**
   * Present ONLY while a voice.local.install run is active: the live
   * per-component progress of that run (the daemon composition merges it in,
   * see install-progress.ts). Surfaces poll status during install to render
   * real progress instead of busy→receipt.
   */
  readonly installInProgress?: VoiceInstallProgressSnapshot | undefined;
}

/** Report whether the managed voice runtime is installed, without touching the network. */
export function localVoiceRuntimeStatus(options: {
  managedRoot: string;
  platform?: VoicePlatform | null | undefined;
  target?: VoiceTargetOverride | undefined;
}): VoiceRuntimeStatus {
  const { platform, label: targetLabel } = resolveProvisionTarget(options);
  const paths = resolveManagedVoicePaths(options.managedRoot, platform);
  const whisper = platform ? WHISPER_ENGINES[platform] : undefined;
  const sttBinaryPresent = isUsableBinary(paths.whisperBinary);
  const sttModelPresent = fileMatchesCached(paths.whisperModel, DEFAULT_WHISPER_MODEL.bin);
  const stt: VoiceRuntimeStatus['stt'] = whisper
    ? {
        engine: 'whisper-cpp',
        supported: true,
        state: sttBinaryPresent && sttModelPresent ? 'provisioned' : (sttBinaryPresent || sttModelPresent) ? 'partial' : 'not-provisioned',
        binaryPresent: sttBinaryPresent,
        modelPresent: sttModelPresent,
        binaryPath: paths.whisperBinary,
        modelPath: paths.whisperModel,
      }
    : {
        engine: 'whisper-cpp',
        supported: false,
        state: 'unsupported-platform',
        binaryPresent: false,
        modelPresent: false,
        binaryPath: paths.whisperBinary,
        modelPath: paths.whisperModel,
        reason: formatUnsupportedVoicePlatformReason('whisper-cpp', targetLabel),
      };
  if (!platform || !PIPER_ENGINES[platform]) {
    return {
      platform,
      state: 'unsupported-platform',
      tts: {
        engine: 'piper',
        binaryPresent: false,
        voicePresent: false,
        binaryPath: paths.piperBinary,
        modelPath: paths.defaultVoiceOnnx,
        reason: formatUnsupportedVoicePlatformReason('piper', targetLabel),
      },
      stt,
      offerBytes: null,
    };
  }
  const binaryPresent = isUsableBinary(paths.piperBinary);
  // Cached verification: hashing the 63MB model on every status poll would
  // block the event loop; the cache binds physical file identity, size, times
  // and the expected pin. Actual provisioning decisions verify the full file.
  const voicePresent = fileMatchesCached(paths.defaultVoiceOnnx, DEFAULT_PIPER_VOICE.onnx) && existsSync(paths.defaultVoiceJson);
  const state: VoiceRuntimeState = binaryPresent && voicePresent ? 'provisioned' : (binaryPresent || voicePresent) ? 'partial' : 'not-provisioned';
  return {
    platform,
    state,
    tts: { engine: 'piper', binaryPresent, voicePresent, binaryPath: paths.piperBinary, modelPath: paths.defaultVoiceOnnx },
    stt,
    offerBytes: piperProvisionBytes(platform),
  };
}

/**
 * Resolve managed engine binary + model for a config prefix, when the managed
 * install is present. Resolves managed piper or whisper installations when their artifacts are present.
 */
export function resolveManagedEngine(
  prefix: 'stt' | 'tts',
  managedRoot: string,
  fileExists: (path: string) => boolean = existsSync,
  platform?: VoicePlatform | null,
): { engine: string; binary: string; modelPath: string } | null {
  const paths = resolveManagedVoicePaths(managedRoot, platform);
  if (prefix === 'tts') {
    if (!fileExists(paths.piperBinary) || !fileExists(paths.defaultVoiceOnnx)) return null;
    return { engine: 'piper', binary: paths.piperBinary, modelPath: paths.defaultVoiceOnnx };
  }
  // STT: the goodvibes-built whisper.cpp bundle + the default ggml model.
  if (!fileExists(paths.whisperBinary) || !fileExists(paths.whisperModel)) return null;
  return { engine: 'whisper-cpp', binary: paths.whisperBinary, modelPath: paths.whisperModel };
}


/**
 * The install lock within the managed voice root. A kernel lock: a killed
 * installer releases it with its process.
 */
const PROVISION_LOCK_FILE = '.provision.writer.sqlite';

/**
 * A second installer waits for the one running (a terminal product and the
 * daemon share the root) and then finds every component verified, so its
 * receipt is the installed runtime. Bounded by a full slow download.
 */
const PROVISION_LOCK_WAIT_MS = 15 * 60_000;

/**
 * Remove what a killed installer left behind. Only safe while holding the
 * provision lock, when no other process can be mid-extract. A partial download
 * (`<file>.download`) is kept: the next download resumes it.
 */
function reapProvisionLeftovers(paths: ManagedVoicePaths): void {
  // An engine swap a kill interrupted: an installed tree that is there stays and
  // the one it replaced goes; when the swap stopped before the new tree was in
  // place, the one it replaced comes back. Never both gone.
  try { recoverReplacements(paths.enginesDir, (tree) => readdirSync(tree).length > 0); }
  catch (error) { logger.warn('voice provisioning: an interrupted engine swap could not be settled', { dir: paths.enginesDir, error: summarizeError(error) }); }
  for (const dir of [paths.enginesDir, paths.modelsDir]) {
    let names: string[];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!(name.startsWith('.extract-') || (name.startsWith('.') && name.endsWith('.part')))) continue;
      try { rmSync(join(dir, name), { recursive: true, force: true }); }
      catch (error) { logger.warn('voice provisioning leftover could not be removed', { path: join(dir, name), error: summarizeError(error) }); }
    }
  }
}

/**
 * Provision the managed local voice runtime. Installs are serialized across
 * processes: the engine swap renames trees in a shared directory, so two
 * installers (a terminal product and the daemon) would otherwise delete each
 * other's tree mid-swap.
 */
export async function provisionLocalVoiceRuntime(options: VoiceProvisionOptions): Promise<VoiceProvisionResult> {
  mkdirSync(options.managedRoot, { recursive: true });
  const { platform } = resolveProvisionTarget(options);
  return withProcessLock(join(options.managedRoot, PROVISION_LOCK_FILE), async () => {
    reapProvisionLeftovers(resolveManagedVoicePaths(options.managedRoot, platform));
    return provisionLocalVoiceRuntimeLocked(options);
  }, { waitMs: PROVISION_LOCK_WAIT_MS });
}
