/** Shared push-to-talk capture lifecycle: acquire, record, stop and transcribe.
 * Every exit releases the device. Hosts inject transcription through voice.stt.
 */
import {
  createNoiseSuppressingOpener,
  type NoiseSuppressionFactory,
} from './noise-suppression.js';
import {
  AudioCaptureError,
  type AudioCaptureBackend,
  type AudioCaptureNoiseSuppression,
  type AudioCaptureOpener,
  type AudioCaptureStream,
} from './types.js';
import {
  VoiceInputRecorder,
  isSilenceFloorPinned,
  resolveSilenceFloorRms,
  type CapturedUtterance,
  type VoiceInputPolicy,
  type VoiceInputStopReason,
} from './voice-input.js';

/** Where a voice-input session is. Mirrors what a surface renders. */
export type PushToTalkPhase = 'idle' | 'requesting' | 'recording' | 'stopping' | 'error';

export interface PushToTalkOptions {
  /**
   * Opens the device. Wrapped here so `voice.wake.noiseSuppression` reaches voice
   * input as well as wake detection, the row is shared, so the filter must be,
   * see {@link createNoiseSuppressingOpener}. A host passes its plain opener.
   */
  readonly openCapture: AudioCaptureOpener;
  /**
   * Builds the suppression stage. Defaults to the embedded speexdsp filter;
   * injected so a test can drive the wiring deterministically.
   */
  readonly createNoiseSuppression?: NoiseSuppressionFactory | undefined;
  /** Device, backend and suppression, from the shared `voice.wake.*` capture rows. */
  readonly capture: {
    readonly device: string;
    readonly backend: AudioCaptureBackend;
    readonly noiseSuppression: AudioCaptureNoiseSuppression;
    readonly frameSamples: number;
  };
  /**
   * Hard ceiling, from `voice.wake.captureMaxSeconds`. It applies to held-key
   * capture too: a key event that never arrives (a lost focus, a dropped
   * terminal) must not hold the microphone open indefinitely. 0 removes it, and
   * a held key becomes the only thing that ends the capture.
   */
  readonly captureMaxSeconds: number;
  /**
   * Silence floor, from `voice.wake.silenceFloorRms`. Unset or 0 uses the fixed
   * {@link VOICE_INPUT_SILENCE_RMS}: push-to-talk has no pre-wake audio to
   * measure a room from, so there is nothing to adapt to here. It still decides
   * whether an utterance is reported as silent.
   */
  readonly silenceFloorRms?: number | undefined;
  /**
   * How long a run above the floor must last to count as speech, from
   * `voice.wake.speechRetriggerMs`. The same row as post-wake capture, because
   * the microphone and the noises it picks up are the same ones; here it decides
   * whether a capture is reported as silent rather than when it ends.
   */
  readonly speechRetriggerMs?: number | undefined;
  /**
   * Silence that ends capture on its own. 0, the push-to-talk default, leaves
   * stopping to the user, because someone holding a key through a pause has not
   * finished talking.
   */
  readonly silenceStopMs?: number | undefined;
  readonly onPhaseChange?: ((phase: PushToTalkPhase) => void) | undefined;
  /** Capture ended itself (ceiling or silence) rather than being stopped. */
  readonly onAutoStop?: ((utterance: CapturedUtterance) => void) | undefined;
  readonly onError?: ((error: AudioCaptureError) => void) | undefined;
}

/**
 * One press-to-talk capture. Reusable: `start` again after a `stop` or a failure.
 */
export class PushToTalkSession {
  readonly #options: PushToTalkOptions;
  /** The host's opener with the suppression stage in front of it. */
  readonly #openCapture: AudioCaptureOpener;
  #phase: PushToTalkPhase = 'idle';
  #stream: AudioCaptureStream | null = null;
  #captureGeneration = 0;
  #recorder: VoiceInputRecorder | null = null;
  /** Settles once any retiring capture stream has finished releasing its device slot. */
  #retiring: Promise<void> | null = null;

  constructor(options: PushToTalkOptions) {
    this.#options = options;
    this.#openCapture = createNoiseSuppressingOpener(options.openCapture, {
      ...(options.createNoiseSuppression !== undefined ? { create: options.createNoiseSuppression } : {}),
    });
  }

  get phase(): PushToTalkPhase {
    return this.#phase;
  }

  /** What opened the device, for an indicator; null when nothing is open. */
  get deviceLabel(): string | null {
    return this.#stream?.label ?? null;
  }

  /** Milliseconds captured so far. */
  get durationMs(): number {
    return this.#recorder?.durationMs ?? 0;
  }

  /**
   * The recorder policy for this session. In one place because `stop` builds a
   * second recorder for the case where the first one is already gone, and the
   * two drifting apart would mean a capture judged by rules the session never
   * ran under.
   */
  #recorderPolicy(silenceStopMs: number): VoiceInputPolicy {
    return {
      captureMaxSeconds: this.#options.captureMaxSeconds,
      silenceStopMs,
      silenceRms: resolveSilenceFloorRms({ override: this.#options.silenceFloorRms }),
      silenceFloorPinned: isSilenceFloorPinned(this.#options.silenceFloorRms),
      ...(this.#options.speechRetriggerMs !== undefined
        ? { speechRetriggerMs: this.#options.speechRetriggerMs }
        : {}),
    };
  }

  /**
   * Open the device and start recording. Rejects with an
   * {@link AudioCaptureError} so a surface can render the specific reason, no
   * recorder installed, permission refused, plain-http origin.
   */
  async start(): Promise<void> {
    // While an auto-stop is releasing the device its utterance has not been
    // delivered yet; a new start here would retire it and lose what was said.
    if (this.#stream !== null || this.#phase === 'requesting' || this.#phase === 'stopping') return;
    const generation = ++this.#captureGeneration;
    const current = (): boolean => generation === this.#captureGeneration;
    this.#setPhase('requesting');
    if (this.#retiring !== null) {
      await this.#retiring;
      if (!current()) return;
    }
    const recorder = new VoiceInputRecorder(this.#recorderPolicy(this.#options.silenceStopMs ?? 0));
    try {
      const stream = await this.#openCapture(
        {
          frameSamples: this.#options.capture.frameSamples,
          device: this.#options.capture.device,
          backend: this.#options.capture.backend,
          noiseSuppression: this.#options.capture.noiseSuppression,
        },
        {
          onFrame: (frame) => {
            if (!current()) return;
            const stop = this.#recorder?.push(frame);
            if (stop !== null && stop !== undefined) void this.#endWith(stop);
          },
          onStopped: (reason, error) => {
            if (!current() || reason === 'requested') return;
            this.#fail(error ?? new AudioCaptureError('stream-ended', 'the capture stream ended'));
          },
        },
      );
      if (!current()) {
        const stopping = stream.stop();
        this.#trackRetirement(stopping);
        await stopping;
        return;
      }
      this.#recorder = recorder;
      this.#stream = stream;
      this.#setPhase('recording');
    } catch (error) {
      if (!current()) return;
      this.#recorder = null;
      const captureError = error instanceof AudioCaptureError
        ? error
        : new AudioCaptureError('unsupported', error instanceof Error ? error.message : String(error));
      this.#setPhase('error');
      this.#options.onError?.(captureError);
      throw captureError;
    }
  }

  /**
   * Stop recording, release the device, and return what was captured. Returns
   * null when nothing was recording, so a released key with no press behind it is
   * a no-op rather than an error.
   */
  async stop(): Promise<CapturedUtterance | null> {
    if (this.#phase === 'requesting') { await this.cancel(); return null; }
    if (this.#stream === null || this.#recorder === null) {
      if (this.#retiring !== null) await this.#retiring;
      return null;
    }
    return this.#endWith('requested');
  }

  /** Abandon the capture and release the device, keeping nothing. */
  async cancel(): Promise<void> {
    const generation = ++this.#captureGeneration;
    const stream = this.#stream;
    const retiring = this.#retiring;
    this.#stream = null;
    this.#recorder = null;
    try {
      if (stream !== null) {
        const stopping = stream.stop();
        this.#trackRetirement(stopping);
        await stopping;
      }
      if (retiring !== null) await retiring;
    } catch (error) {
      if (retiring !== null) await retiring;
      this.#reportStopFailure(error);
    } finally {
      if (generation === this.#captureGeneration) this.#setPhase('idle');
    }
  }

  /** A stream that would not stop is reported; it never strands the phase. */
  #reportStopFailure(error: unknown): void {
    this.#options.onError?.(new AudioCaptureError(
      'stream-ended',
      `the capture device did not release cleanly: ${error instanceof Error ? error.message : String(error)}`,
    ));
  }

  async #endWith(reason: VoiceInputStopReason): Promise<CapturedUtterance> {
    const generation = ++this.#captureGeneration;
    const recorder = this.#recorder;
    const stream = this.#stream;
    this.#recorder = null;
    this.#stream = null;
    this.#setPhase('stopping');
    try {
      if (stream !== null) {
        const stopping = stream.stop();
        this.#trackRetirement(stopping);
        await stopping;
      }
    } catch (error) {
      // The audio already captured is still valid, and an auto-stop has no awaiter
      // to receive a rejection; report it and carry on to the resting phase.
      this.#reportStopFailure(error);
    }
    const utterance = (recorder ?? new VoiceInputRecorder(this.#recorderPolicy(0))).finish(reason);
    if (generation !== this.#captureGeneration) return utterance;
    this.#setPhase('idle');
    // An auto-stop has nobody awaiting the return value, so it is announced.
    if (reason !== 'requested') this.#options.onAutoStop?.(utterance);
    return utterance;
  }

  #trackRetirement(stopping: Promise<void>): Promise<void> {
    const settled = stopping.catch(() => {});
    const previous = this.#retiring;
    const next = previous === null ? settled : Promise.all([previous, settled]).then(() => {});
    this.#retiring = next;
    void next.then(() => {
      if (this.#retiring === next) this.#retiring = null;
    });
    return next;
  }

  #fail(error: AudioCaptureError): void {
    const generation = ++this.#captureGeneration;
    const retiredStream = this.#stream;
    this.#recorder = null;
    this.#stream = null;
    if (retiredStream === null) {
      this.#setPhase('error');
      this.#options.onError?.(error);
      return;
    }
    const retire = this.#trackRetirement(retiredStream.stop());
    void retire.then(() => {
      if (this.#retiring === retire) this.#retiring = null;
      if (generation !== this.#captureGeneration) return;
      this.#setPhase('error');
      this.#options.onError?.(error);
    });
  }

  #setPhase(phase: PushToTalkPhase): void {
    if (this.#phase === phase) return;
    this.#phase = phase;
    this.#options.onPhaseChange?.(phase);
  }
}
