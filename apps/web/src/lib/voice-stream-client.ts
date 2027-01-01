import { GoodVibesRpcError, type GoodVibesRpcCallOptions } from '@goodvibes/client-runtime';
import type { InsteadOf } from '@goodvibes/contracts/voice-settings';
import { errMsg, isRpcNotFound } from './rpc-helpers.ts';

export interface VoiceRpcCaller {
  call<T = unknown>(
    method: string,
    params?: unknown,
    options?: Pick<GoodVibesRpcCallOptions, 'signal' | 'isShown' | 'isRepeatable'>,
  ): Promise<T>;
}

export type VoiceCaptureBackend = 'pw-record' | 'parecord' | 'arecord' | 'ffmpeg' | 'sox';

export interface VoiceCaptureStartOptions {
  readonly backend?: VoiceCaptureBackend | undefined;
  readonly device?: string | undefined;
  readonly enableNoiseSuppression?: boolean | undefined;
  readonly maxDurationMs?: number | undefined;
  readonly language?: string | undefined;
}

export interface VoiceCaptureSpec {
  readonly backend: string;
  readonly command?: readonly string[] | undefined;
  readonly sampleRate: number;
  readonly channels: number;
}

export type VoiceCaptureStartResult =
  | {
      readonly mode: 'daemon';
      readonly captureId: string;
      readonly spec: VoiceCaptureSpec;
    }
  | {
      readonly mode: 'fallback';
      readonly reason: string;
      /** The service has tried the microphone, so `reason` tells about that one. */
      readonly isTried?: boolean | undefined;
    };

export interface VoiceCaptureDiagnosis {
  readonly cause: string;
  readonly summary: string;
}

export interface VoiceCaptureStopResult {
  readonly durationMs: number;
  readonly sampleCount: number;
  readonly rms: number;
  readonly isSilent: boolean;
  readonly noiseSuppressed: boolean;
  /** The service keeps the sound under this name. */
  readonly recordingId?: string | undefined;
  /** The sound itself, of a service up to 4.4.0. */
  readonly wavBase64?: string | undefined;
  /** Why it ended before anybody stopped it. */
  readonly endedBecause?: string | undefined;
  readonly stderr?: string | undefined;
  readonly diagnosis?: VoiceCaptureDiagnosis | undefined;
}

export interface VoiceSpokenChunk {
  readonly index: number;
  readonly text: string;
  readonly mimeType: string;
  readonly audioBase64: string;
}

export interface VoiceSpokenFinishResult {
  readonly id: string;
  readonly interrupted: boolean;
  readonly chunks: readonly VoiceSpokenChunk[];
  /** Pieces the speech service failed at. Daemons up to 4.3.0 don't say. */
  readonly failedChunks?: number | undefined;
  /** Why it failed. Not given when there is no speech service at all. */
  readonly failure?: string | undefined;
  /** Pieces in a language no speech service has a voice for. Daemons up to 4.4.0 don't say. */
  readonly withoutVoice?: readonly VoiceUnspokenPiece[] | undefined;
  /** Another service spoke than the one that was chosen, and why. */
  readonly instead?: InsteadOf | undefined;
}

export interface VoiceUnspokenPiece {
  readonly index: number;
  readonly text: string;
  /** By its name: "Persian". */
  readonly language: string;
}

export interface VoiceSpeakOptions {
  readonly voice?: string | undefined;
  readonly provider?: string | undefined;
  /** The chat it is from, which may have a voice of its own. */
  readonly chatId?: string | undefined;
  /** The language the person uses, for a text that doesn't tell its own. */
  readonly language?: string | undefined;
  /** This text goes on with the reply of this generation (`getSpokenGeneration`), which may still be playing. */
  readonly follows?: number | undefined;
}

export interface VoiceSpeakResult {
  readonly mode: 'streaming' | 'batch' | 'browser';
  readonly chunks: readonly VoiceSpokenChunk[];
  /** What belongs between the `chunks`, for the voices of the browser. */
  readonly withoutVoice?: readonly VoiceUnspokenPiece[] | undefined;
  readonly interrupted: boolean;
  readonly sessionId?: string | undefined;
  /** Why the speech service that is set up did not speak. */
  readonly failure?: string | undefined;
  /** Another service spoke than the one that was chosen, and why. */
  readonly instead?: InsteadOf | undefined;
  /** How fast it is to be played, as it was chosen. */
  readonly speed?: number | undefined;
}

const MAX_SPOKEN_PUSH_CHARS = 4096;
/** The chat shows that a message is being read aloud, with a button that stops it. */
const SPOKEN_CALL = { isShown: true };

/**
 * Streaming voice client wrapping `mod-voice` push-to-talk capture (`voice.capture.*`)
 * and streaming spoken-turn synthesis + barge-in (`voice.spoken.*`), with graceful
 * fallback to batch `voice.transcribe` / `voice.synthesize` when streaming RPCs are
 * unavailable or disabled.
 */
export class VoiceStreamClient {
  private activeCaptureId: string | null = null;
  private captureGeneration = 0;

  private isSpeaking = false;
  private activeSpokenSessionId: string | null = null;
  /** How fast what is read aloud is to be played, as it was chosen. */
  private spokenSpeed: number | undefined;
  private spokenGeneration = 0;
  /** Stops a text that is spoken in one request. */
  private batch: AbortController | null = null;
  private disposed = false;

  constructor(
    private readonly client: VoiceRpcCaller,
    private readonly hooks?: {
      readonly onStopLocalPlayback?: (() => void) | undefined;
    },
  ) {}

  /** Answers once the first sound has come, or `signal` ends the wait for it. */
  async startCapture(options?: VoiceCaptureStartOptions, signal?: AbortSignal): Promise<VoiceCaptureStartResult> {
    if (this.disposed) {
      return { mode: 'fallback', reason: 'Voice client disposed' };
    }
    if (this.activeCaptureId) {
      await this.cancelCapture();
    }
    if (this.disposed) {
      return { mode: 'fallback', reason: 'Voice client disposed' };
    }
    const gen = ++this.captureGeneration;
    try {
      const payload: Record<string, unknown> = {
        enableNoiseSuppression: options?.enableNoiseSuppression ?? true,
      };
      if (options?.backend) payload['backend'] = options.backend;
      if (options?.device) payload['device'] = options.device;
      if (options?.maxDurationMs !== undefined) payload['maxDurationMs'] = options.maxDurationMs;
      if (options?.language) payload['language'] = options.language;

      const res = await this.client.call<{
        captureId: string;
        spec: VoiceCaptureSpec;
      }>('voice.capture.start', payload, { signal, isShown: signal !== undefined });

      if (this.disposed || this.captureGeneration !== gen) {
        await this.client.call('voice.capture.cancel', { captureId: res.captureId }).catch(() => {});
        return { mode: 'fallback', reason: 'Voice capture cancelled before start completed' };
      }

      this.activeCaptureId = res.captureId;
      return {
        mode: 'daemon',
        captureId: res.captureId,
        spec: res.spec,
      };
    } catch (err) {
      if (this.captureGeneration === gen) this.activeCaptureId = null;
      // Not one without the method, one that doesn't allow it, or a lost connection
      const isTried = err instanceof GoodVibesRpcError && err.code === 'INTERNAL_ERROR';
      return { mode: 'fallback', reason: errMsg(err), isTried };
    }
  }

  async stopCapture(): Promise<VoiceCaptureStopResult | null> {
    this.captureGeneration += 1;
    const captureId = this.activeCaptureId;
    if (!captureId) return null;
    this.activeCaptureId = null;
    const res = await this.client.call<VoiceCaptureStopResult>('voice.capture.stop', { captureId, keep: true }, { isRepeatable: true });
    if (res.diagnosis || !res.stderr) return res;
    const diagnosis = await this.client
      .call<VoiceCaptureDiagnosis>('voice.capture.diagnoseFailure', { stderr: res.stderr })
      .catch(() => undefined);
    return diagnosis ? { ...res, diagnosis } : res;
  }

  async stopCaptureAndTranscribe(options?: {
    readonly provider?: 'openai' | 'deepgram' | 'google' | 'azure' | 'local-whisper' | undefined;
    readonly language?: string | undefined;
    /** The microphone is closed, and its sound becomes text now. */
    readonly onStopped?: ((capture: VoiceCaptureStopResult) => void) | undefined;
  }): Promise<{ readonly text: string; readonly capture: VoiceCaptureStopResult | null }> {
    if (this.disposed) {
      return { text: '', capture: null };
    }
    const capture = await this.stopCapture();
    if (capture) options?.onStopped?.(capture);
    const sound = capture?.recordingId
      ? { recordingId: capture.recordingId }
      : capture?.wavBase64 ? { audioBase64: capture.wavBase64, mimeType: 'audio/wav' } : undefined;
    if (!sound || (capture?.isSilent && !capture.recordingId) || this.disposed) {
      return { text: '', capture };
    }
    const res = await this.client.call<{ text?: string }>('voice.transcribe', {
      ...sound,
      ...(options?.provider ? { provider: options.provider } : {}),
      ...(options?.language ? { language: options.language } : {}),
    }, { isRepeatable: true, isShown: true });
    return { text: (res.text ?? '').trim(), capture };
  }

  async cancelCapture(): Promise<boolean> {
    this.captureGeneration += 1;
    const captureId = this.activeCaptureId;
    this.activeCaptureId = null;
    if (!captureId) return false;
    try {
      const res = await this.client.call<{ cancelled?: boolean }>('voice.capture.cancel', { captureId });
      return Boolean(res.cancelled);
    } catch {
      return false;
    }
  }

  getSpokenGeneration(): number {
    return this.spokenGeneration;
  }

  async startSpoken(
    voiceOrOptions?: string | Pick<VoiceSpeakOptions, 'voice' | 'provider' | 'language' | 'chatId'>,
    expectedGeneration?: number,
  ): Promise<string> {
    const gen = expectedGeneration ?? this.spokenGeneration;
    const options: VoiceSpeakOptions = typeof voiceOrOptions === 'string' ? { voice: voiceOrOptions } : voiceOrOptions ?? {};
    const { voice, provider, language, chatId } = options;
    const params: Record<string, unknown> = {
      ...(voice ? { voice } : {}),
      ...(provider ? { provider } : {}),
      ...(language ? { language } : {}),
      ...(chatId ? { chatId } : {}),
    };
    const res = await this.client.call<{ sessionId: string; speed?: number }>(
      'voice.spoken.start',
      params,
    );
    if (this.disposed || this.spokenGeneration !== gen) {
      await this.interruptSpokenSession(res.sessionId);
      return res.sessionId;
    }
    this.activeSpokenSessionId = res.sessionId;
    this.spokenSpeed = res.speed;
    this.isSpeaking = true;
    return res.sessionId;
  }

  private async interruptSpokenSession(sessionId: string): Promise<boolean> {
    try {
      const res = await this.client.call<{ interrupted?: boolean }>('voice.spoken.interrupt', { sessionId });
      return Boolean(res.interrupted);
    } catch {
      return false;
    }
  }

  async pushSpokenDelta(delta: string): Promise<number> {
    const sessionId = this.activeSpokenSessionId;
    if (!sessionId || !delta) return 0;
    let totalQueued = 0;
    for (let offset = 0; offset < delta.length; offset += MAX_SPOKEN_PUSH_CHARS) {
      if (this.disposed || this.activeSpokenSessionId !== sessionId) break;
      const slice = delta.slice(offset, offset + MAX_SPOKEN_PUSH_CHARS);
      const res = await this.client.call<{ queuedChunks?: number }>('voice.spoken.push', { sessionId, delta: slice }, SPOKEN_CALL);
      totalQueued += res.queuedChunks ?? 0;
    }
    return totalQueued;
  }

  async finishSpoken(): Promise<VoiceSpokenFinishResult | null> {
    const sessionId = this.activeSpokenSessionId;
    if (!sessionId) return null;
    try {
      return await this.client.call<VoiceSpokenFinishResult>('voice.spoken.finish', { sessionId }, SPOKEN_CALL);
    } finally {
      if (this.activeSpokenSessionId === sessionId) {
        this.activeSpokenSessionId = null;
        this.isSpeaking = false;
      }
    }
  }

  /**
   * Immediately interrupt (barge-in) any active spoken-turn synthesis session and stop local audio playback.
   * Calls canonical `voice.spoken.interrupt` RPC.
   */
  async bargeInSpoken(): Promise<boolean> {
    this.spokenGeneration += 1;
    this.batch?.abort();
    this.hooks?.onStopLocalPlayback?.();
    const sessionId = this.activeSpokenSessionId;
    this.activeSpokenSessionId = null;
    this.isSpeaking = false;
    return sessionId ? await this.interruptSpokenSession(sessionId) : false;
  }

  /**
   * Speak text using streaming `voice.spoken.*` RPCs (`start` -> `push` -> `finish`),
   * gracefully falling back to batch `voice.synthesize` if streaming RPCs are unavailable,
   * or returning `mode: 'browser'` when daemon voice synthesis is unavailable.
   * Speech services take only so much text at once: a long one comes part by part (`splitForSpeech`).
   */
  async speakText(text: string, options?: VoiceSpeakOptions): Promise<VoiceSpeakResult> {
    const trimmed = text.trim();
    if (!trimmed || this.disposed) {
      return { mode: 'browser', chunks: [], interrupted: this.disposed };
    }
    const follows = options?.follows;
    if (follows === undefined && (this.activeSpokenSessionId || this.isSpeaking)) {
      await this.bargeInSpoken();
    }
    if (this.disposed || (follows !== undefined && follows !== this.spokenGeneration)) {
      return { mode: 'browser', chunks: [], interrupted: true };
    }
    const gen = follows ?? ++this.spokenGeneration;
    this.isSpeaking = true;

    let shouldFallbackToBatch = false;
    let startedSessionId: string | null = null;
    let failure: string | undefined;
    try {
      const sessionId = await this.startSpoken(options, gen);
      if (this.disposed || this.spokenGeneration !== gen) {
        return { mode: 'streaming', chunks: [], interrupted: true, sessionId };
      }
      startedSessionId = sessionId;
      await this.pushSpokenDelta(trimmed);
      if (this.disposed || this.spokenGeneration !== gen) {
        return { mode: 'streaming', chunks: [], interrupted: true, sessionId };
      }
      const finished = await this.finishSpoken();
      startedSessionId = null;
      if (this.disposed || this.spokenGeneration !== gen || finished?.interrupted) {
        return { mode: 'streaming', chunks: [], interrupted: true, sessionId };
      }
      const known = [...(finished?.chunks ?? []), ...(finished?.withoutVoice ?? [])].map((piece) => piece.index).sort((a, b) => a - b);
      // With a piece missing, the whole text is made again in one request.
      if (finished && known.length > 0 && !finished.failedChunks && known.every((index, i) => index === i)) {
        return {
          mode: 'streaming',
          chunks: finished.chunks,
          withoutVoice: finished.withoutVoice,
          instead: finished.instead,
          speed: this.spokenSpeed,
          interrupted: false,
          sessionId: finished.id,
        };
      }
      failure = finished?.failure;
      // A service that spoke nothing at all has said why.
      if (failure !== undefined && finished?.chunks.length === 0) return { mode: 'browser', chunks: [], interrupted: false, failure, speed: this.spokenSpeed };
      shouldFallbackToBatch = true;
    } catch (err) {
      if (startedSessionId && (this.activeSpokenSessionId === startedSessionId || this.spokenGeneration === gen)) {
        const orphanSessionId = startedSessionId;
        startedSessionId = null;
        if (this.activeSpokenSessionId === orphanSessionId) {
          this.activeSpokenSessionId = null;
        }
        void this.interruptSpokenSession(orphanSessionId);
      }
      if (this.spokenGeneration !== gen) {
        return { mode: 'streaming', chunks: [], interrupted: true };
      }
      this.activeSpokenSessionId = null;
      this.isSpeaking = false;
      if (isRpcNotFound(err) || err instanceof Error) {
        shouldFallbackToBatch = true;
      }
    }

    if (shouldFallbackToBatch && !this.disposed && this.spokenGeneration === gen) {
      const batch = new AbortController();
      this.batch = batch;
      try {
        const res = await this.client.call<{ mimeType: string; audioBase64: string; instead?: InsteadOf; speed?: number }>('voice.synthesize', {
          text: trimmed,
          ...(options?.provider ? { provider: options.provider } : {}),
          ...(options?.voice ? { voice: options.voice } : {}),
          ...(options?.language ? { language: options.language } : {}),
          ...(options?.chatId ? { sessionId: options.chatId } : {}),
        }, { ...SPOKEN_CALL, signal: batch.signal });
        if (this.disposed || this.spokenGeneration !== gen) {
          return { mode: 'batch', chunks: [], interrupted: true };
        }
        this.isSpeaking = false;
        return {
          mode: 'batch',
          interrupted: false,
          instead: res.instead,
          speed: res.speed,
          chunks: [
            {
              index: 0,
              text: trimmed,
              mimeType: res.mimeType,
              audioBase64: res.audioBase64,
            },
          ],
        };
      } catch {
        if (this.spokenGeneration === gen) this.isSpeaking = false;
      }
    }

    return { mode: 'browser', chunks: [], interrupted: this.disposed || this.spokenGeneration !== gen, failure, speed: this.spokenSpeed };
  }

  dispose(): void {
    this.disposed = true;
    void this.cancelCapture();
    void this.bargeInSpoken();
  }
}
