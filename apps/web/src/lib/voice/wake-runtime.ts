import { safeGetLocalStorage, safeSetLocalStorage } from '../safe-browser.ts';

export type WakeRuntimeState =
  | 'off'
  | 'unsupported'
  | 'blocked-other-tab'
  | 'armed'
  | 'capturing'
  | 'transcribing'
  | 'error';

export type WakeBackendKind = 'local-wasm' | 'speech-recognition' | 'none';

export const WAKE_STORAGE_KEY = 'gv_wake_word_enabled';
export const WAKE_PHRASE_STORAGE_KEY = 'gv_wake_word_phrase';
export const DEFAULT_WAKE_PHRASES: readonly string[] = ['hey goodvibes', 'okay goodvibes', 'ok goodvibes'];

export function normalizeWakeText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Checks whether a spoken transcript contains a configured wake phrase on whole word boundaries.
 * Returns any trailing command spoken right after the wake phrase.
 */
export function matchWakePhrase(
  transcript: string,
  phrases: readonly string[] = DEFAULT_WAKE_PHRASES,
): { readonly matched: boolean; readonly phrase?: string; readonly remainder: string } {
  const normalized = normalizeWakeText(transcript);
  if (!normalized) return { matched: false, remainder: '' };
  for (const rawPhrase of phrases) {
    const phrase = normalizeWakeText(rawPhrase);
    if (!phrase) continue;
    const re = new RegExp(`(?:^|\\s)(${escapeRegExp(phrase)})(?=$|\\s)`);
    const match = re.exec(normalized);
    if (match && match.index !== undefined) {
      const start = match.index + (match[0].startsWith(' ') ? 1 : 0);
      const remainder = normalized.slice(start + phrase.length).trim();
      return { matched: true, phrase, remainder };
    }
  }
  return { matched: false, remainder: '' };
}

export function isWakeEnabledInStorage(): boolean {
  return safeGetLocalStorage(WAKE_STORAGE_KEY) === '1';
}

export function getStoredWakePhrase(): string {
  return safeGetLocalStorage(WAKE_PHRASE_STORAGE_KEY)?.trim() || 'hey goodvibes';
}

export function setWakeSettingsInStorage(enabled: boolean, phrase?: string): void {
  safeSetLocalStorage(WAKE_STORAGE_KEY, enabled ? '1' : '0');
  if (phrase !== undefined) {
    safeSetLocalStorage(WAKE_PHRASE_STORAGE_KEY, phrase.trim() || 'hey goodvibes');
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    try {
      window.dispatchEvent(new CustomEvent('gv-wake-settings-changed', { detail: { enabled, phrase } }));
    } catch {
      // ignore event dispatch errors in restricted environments
    }
  }
}

/**
 * Picks the best supported MediaRecorder MIME type across Chromium, Firefox, and Safari/iOS.
 */
export function selectSupportedAudioMimeType(
  isSupported: (mime: string) => boolean = (m) =>
    typeof MediaRecorder !== 'undefined' && typeof MediaRecorder.isTypeSupported === 'function' && MediaRecorder.isTypeSupported(m),
): string | undefined {
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4',
    'audio/ogg;codecs=opus',
    'audio/ogg',
  ];
  for (const c of candidates) {
    if (isSupported(c)) return c;
  }
  return undefined;
}

export interface SpeechRecognitionAlternativeLike {
  readonly transcript: string;
}

export interface SpeechRecognitionResultLike {
  readonly isFinal: boolean;
  readonly [index: number]: SpeechRecognitionAlternativeLike | undefined;
}

export interface SpeechRecognitionEventLike {
  readonly resultIndex: number;
  readonly results: { readonly length: number; readonly [index: number]: SpeechRecognitionResultLike | undefined };
}

export interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}

export type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

/**
 * Optional local on-device wake detector adapter (e.g. ONNX/WASM keyword spotter).
 * When provided, ambient audio stays strictly local without streaming to cloud SpeechRecognition.
 */
export interface LocalWakeDetectorAdapter {
  start(onDetected: (remainder?: string) => void, onError: (message: string) => void): Promise<void>;
  stop(): void;
}

export interface WebLocksLike {
  request(
    name: string,
    opts: { ifAvailable: boolean },
    cb: (lock: unknown) => Promise<void>,
  ): Promise<void>;
}

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  const g = globalThis as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return g.SpeechRecognition ?? g.webkitSpeechRecognition ?? null;
}

export function detectWakeBackend(localDetector?: LocalWakeDetectorAdapter | null): WakeBackendKind {
  if (localDetector) return 'local-wasm';
  if (getSpeechRecognitionCtor()) return 'speech-recognition';
  return 'none';
}

function playWakeChime(): void {
  const AudioCtx = (globalThis as unknown as { AudioContext?: typeof AudioContext }).AudioContext;
  if (!AudioCtx) return;
  try {
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(660, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(990, ctx.currentTime + 0.12);
    gain.gain.setValueAtTime(0.06, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.16);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.17);
    setTimeout(() => void ctx.close().catch(() => {}), 250);
  } catch {
    // ignore audio autoplay restrictions
  }
}

export interface WakeControllerOptions {
  readonly phrases: readonly string[];
  readonly onStateChange: (state: WakeRuntimeState, detail?: string) => void;
  readonly onTranscript: (text: string) => void;
  readonly transcribeAudio?: (audioBase64: string, mimeType: string) => Promise<string>;
  readonly localDetector?: LocalWakeDetectorAdapter | undefined;
  readonly speechRecognitionCtor?: SpeechRecognitionCtor | null | undefined;
  readonly locks?: WebLocksLike | null | undefined;
  readonly getUserMedia?: ((constraints: MediaStreamConstraints) => Promise<MediaStream>) | undefined;
  readonly isSecureContext?: boolean | undefined;
  readonly maxConsecutiveRestarts?: number | undefined;
  readonly baseRestartDelayMs?: number | undefined;
}

const DEFAULT_MAX_CONSECUTIVE_RESTARTS = 8;
const DEFAULT_BASE_RESTART_DELAY_MS = 400;
const MAX_RESTART_DELAY_MS = 15_000;

/**
 * Coordinates single-tab wake-word detection using `navigator.locks`,
 * optional local WASM/ONNX detector or Web Speech API fallback,
 * exponential restart backoff + tab-visibility gating, Web Audio chime + RMS VAD capture, and `voice.transcribe`.
 */
export class WakeWordController {
  private running = false;
  private capturing = false;
  private recognition: SpeechRecognitionLike | null = null;
  private activeLocalDetector: LocalWakeDetectorAdapter | null = null;
  private lockRelease: (() => void) | null = null;
  private activeStream: MediaStream | null = null;
  private activeRecorder: MediaRecorder | null = null;
  private activeAudioCtx: AudioContext | null = null;
  private vadTimer: ReturnType<typeof setInterval> | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private visibilityListener: (() => void) | null = null;
  private consecutiveRestarts = 0;

  constructor(private readonly options: WakeControllerOptions) {}

  getBackendKind(): WakeBackendKind {
    if (this.options.localDetector) return 'local-wasm';
    const ctor = this.options.speechRecognitionCtor !== undefined
      ? this.options.speechRecognitionCtor
      : getSpeechRecognitionCtor();
    return ctor ? 'speech-recognition' : 'none';
  }

  async start(): Promise<void> {
    if (this.running) return;
    const secure = this.options.isSecureContext !== undefined
      ? this.options.isSecureContext
      : (typeof window === 'undefined' || Boolean(window.isSecureContext));
    if (!secure) {
      this.options.onStateChange('unsupported', 'Wake word requires HTTPS or localhost');
      return;
    }

    const localDetector = this.options.localDetector ?? null;
    const Ctor = this.options.speechRecognitionCtor !== undefined
      ? this.options.speechRecognitionCtor
      : getSpeechRecognitionCtor();

    if (!localDetector && !Ctor) {
      this.options.onStateChange(
        'unsupported',
        'No local wake classifier or browser SpeechRecognition API available in this runtime.',
      );
      return;
    }

    this.running = true;
    this.consecutiveRestarts = 0;

    const locks: WebLocksLike | null | undefined =
      this.options.locks !== undefined
        ? this.options.locks
        : (typeof navigator !== 'undefined'
            ? (navigator as unknown as { locks?: WebLocksLike }).locks
            : undefined);

    const startDetector = async (): Promise<void> => {
      if (localDetector) {
        await this.beginLocalDetector(localDetector);
      } else if (Ctor) {
        this.beginRecognition(Ctor);
      }
    };

    if (locks?.request) {
      void locks
        .request('goodvibes-wake-word-owner', { ifAvailable: true }, async (lock) => {
          if (!this.running) return;
          if (!lock) {
            this.running = false;
            this.options.onStateChange('blocked-other-tab', 'Wake word active in another tab');
            return;
          }
          await startDetector();
          if (!this.running) return;
          await new Promise<void>((resolve) => {
            this.lockRelease = resolve;
          });
        })
        .catch((err: unknown) => {
          if (this.running) {
            this.failFatally(err instanceof Error ? err.message : 'Wake lock failed');
          }
        });
    } else {
      await startDetector();
    }
  }

  private async beginLocalDetector(detector: LocalWakeDetectorAdapter): Promise<void> {
    if (!this.running || this.capturing) return;
    this.activeLocalDetector = detector;
    this.options.onStateChange('armed', 'Local on-device wake detector active');
    try {
      await detector.start(
        (remainder) => {
          if (!this.running || this.capturing) return;
          if (remainder && remainder.trim()) {
            playWakeChime();
            this.options.onTranscript(remainder.trim());
          } else {
            void this.captureVoiceCommand(null, detector);
          }
        },
        (msg) => {
          if (!this.running) return;
          this.failFatally(msg || 'Local wake detector error');
        },
      );
    } catch (err) {
      this.failFatally(err instanceof Error ? err.message : 'Local wake detector failed to start');
    }
  }

  private detachRecognition(): void {
    if (!this.recognition) return;
    this.recognition.onresult = null;
    this.recognition.onerror = null;
    this.recognition.onend = null;
    try { this.recognition.stop(); } catch { /* ignore */ }
    this.recognition = null;
  }

  private clearVisibilityListener(): void {
    if (this.visibilityListener && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibilityListener);
      this.visibilityListener = null;
    }
  }

  private failFatally(detail: string): void {
    this.teardown(false);
    this.options.onStateChange('error', detail);
  }

  private beginRecognition(Ctor: SpeechRecognitionCtor): void {
    if (!this.running || this.capturing) return;
    this.detachRecognition();
    this.clearVisibilityListener();

    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      const onVisible = (): void => {
        if (document.visibilityState === 'visible' && this.running && !this.capturing) {
          this.clearVisibilityListener();
          this.beginRecognition(Ctor);
        }
      };
      this.visibilityListener = onVisible;
      document.addEventListener('visibilitychange', onVisible);
      return;
    }

    try {
      const rec = new Ctor();
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = 'en-US';
      this.recognition = rec;
      this.options.onStateChange('armed');

      rec.onresult = (ev) => {
        if (!this.running || this.capturing) return;
        this.consecutiveRestarts = 0;
        for (let i = ev.resultIndex; i < ev.results.length; i += 1) {
          const res = ev.results[i];
          const text = res?.[0]?.transcript ?? '';
          const match = matchWakePhrase(text, this.options.phrases);
          if (match.matched) {
            if (match.remainder && res?.isFinal) {
              playWakeChime();
              if (this.running) this.options.onTranscript(match.remainder);
              return;
            }
            if (res?.isFinal && !match.remainder) {
              void this.captureVoiceCommand(Ctor, null);
              return;
            }
          }
        }
      };

      rec.onerror = (ev) => {
        if (!this.running) return;
        if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') {
          this.failFatally('Microphone permission denied');
          return;
        }
        if (ev.error === 'audio-capture') {
          this.failFatally('No microphone available for wake word');
          return;
        }
        // Transient errors ('network', 'no-speech', 'aborted') increment restart count so onend backs off
        if (ev.error && ev.error !== 'no-speech') {
          this.consecutiveRestarts += 1;
        }
      };

      rec.onend = () => {
        if (!this.running || this.capturing || this.activeRecorder) return;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          this.beginRecognition(Ctor);
          return;
        }
        const maxRestarts = this.options.maxConsecutiveRestarts ?? DEFAULT_MAX_CONSECUTIVE_RESTARTS;
        this.consecutiveRestarts += 1;
        if (this.consecutiveRestarts > maxRestarts) {
          this.failFatally('Wake recognition stopped after repeated restarts');
          return;
        }
        const baseDelay = this.options.baseRestartDelayMs ?? DEFAULT_BASE_RESTART_DELAY_MS;
        const delayMs = Math.min(
          MAX_RESTART_DELAY_MS,
          baseDelay * 2 ** Math.min(this.consecutiveRestarts - 1, 5),
        );
        if (this.restartTimer) clearTimeout(this.restartTimer);
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null;
          if (this.running && !this.capturing && !this.activeRecorder) {
            this.beginRecognition(Ctor);
          }
        }, delayMs);
      };

      rec.start();
    } catch (err) {
      this.failFatally(err instanceof Error ? err.message : 'Wake start failed');
    }
  }

  private async captureVoiceCommand(
    Ctor: SpeechRecognitionCtor | null,
    localDetector: LocalWakeDetectorAdapter | null,
  ): Promise<void> {
    if (!this.running || this.capturing || !this.options.transcribeAudio) return;
    this.capturing = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.detachRecognition();
    if (this.activeLocalDetector) {
      try { this.activeLocalDetector.stop(); } catch { /* ignore */ }
    }
    playWakeChime();
    this.options.onStateChange('capturing', 'Listening for command…');

    const resumeListening = (): void => {
      this.capturing = false;
      if (!this.running) return;
      if (localDetector) {
        void this.beginLocalDetector(localDetector);
      } else if (Ctor) {
        this.beginRecognition(Ctor);
      }
    };

    try {
      const getUserMedia =
        this.options.getUserMedia ??
        ((c: MediaStreamConstraints) => navigator.mediaDevices.getUserMedia(c));
      const stream = await getUserMedia({ audio: true });
      if (!this.running) {
        this.capturing = false;
        for (const t of stream.getTracks()) t.stop();
        return;
      }
      this.activeStream = stream;
      const chunks: BlobPart[] = [];
      const negotiatedMime = selectSupportedAudioMimeType();
      const recorder = negotiatedMime
        ? new MediaRecorder(stream, { mimeType: negotiatedMime })
        : new MediaRecorder(stream);
      this.activeRecorder = recorder;

      // Web Audio AnalyserNode VAD: stop after ~1.3s of silence (or 8s max)
      let silenceMs = 0;
      let elapsedMs = 0;
      const AudioCtx = (globalThis as unknown as { AudioContext?: typeof AudioContext }).AudioContext;
      if (AudioCtx) {
        const ctx = new AudioCtx();
        this.activeAudioCtx = ctx;
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 512;
        source.connect(analyser);
        const samples = new Uint8Array(analyser.fftSize);
        this.vadTimer = setInterval(() => {
          elapsedMs += 150;
          analyser.getByteTimeDomainData(samples);
          let sumSq = 0;
          for (let i = 0; i < samples.length; i += 1) {
            const norm = ((samples[i] ?? 128) - 128) / 128;
            sumSq += norm * norm;
          }
          const rms = Math.sqrt(sumSq / samples.length);
          if (rms < 0.015) silenceMs += 150;
          else silenceMs = 0;
          if ((elapsedMs > 1200 && silenceMs >= 1300) || elapsedMs >= 8000) {
            if (recorder.state !== 'inactive') recorder.stop();
          }
        }, 150);
      } else {
        this.vadTimer = setInterval(() => {
          elapsedMs += 200;
          if (elapsedMs >= 5000 && recorder.state !== 'inactive') recorder.stop();
        }, 200);
      }

      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunks.push(e.data);
      };

      recorder.onerror = () => {
        this.cleanupCapture();
        if (this.running) {
          this.options.onStateChange('error', 'Audio capture error');
          resumeListening();
        } else {
          this.capturing = false;
        }
      };

      recorder.onstop = () => {
        const effectiveMime = negotiatedMime || recorder.mimeType || 'audio/webm';
        this.cleanupCapture();
        if (!this.running) {
          this.capturing = false;
          return;
        }
        const blob = new Blob(chunks, { type: effectiveMime });
        this.options.onStateChange('transcribing', 'Transcribing…');
        const reader = new FileReader();
        reader.onloadend = () => {
          if (!this.running) {
            this.capturing = false;
            return;
          }
          const dataUrl = typeof reader.result === 'string' ? reader.result : '';
          const base64 = dataUrl.includes(',') ? dataUrl.slice(dataUrl.indexOf(',') + 1) : '';
          if (base64 && this.options.transcribeAudio) {
            void this.options
              .transcribeAudio(base64, effectiveMime)
              .then((text) => {
                if (this.running && text.trim()) this.options.onTranscript(text.trim());
              })
              .catch(() => {})
              .finally(() => {
                resumeListening();
              });
          } else {
            resumeListening();
          }
        };
        reader.readAsDataURL(blob);
      };

      recorder.start();
    } catch (err) {
      this.capturing = false;
      this.cleanupCapture();
      // Always release the Web Lock on fatal capture errors so wake-word is never permanently wedged across tabs
      const msg = err instanceof Error ? err.message : 'Capture failed';
      if (this.running) {
        this.failFatally(msg);
      }
    }
  }

  private cleanupCapture(): void {
    if (this.vadTimer) {
      clearInterval(this.vadTimer);
      this.vadTimer = null;
    }
    if (this.activeRecorder) {
      this.activeRecorder.ondataavailable = null;
      this.activeRecorder.onstop = null;
      this.activeRecorder.onerror = null;
      try { if (this.activeRecorder.state !== 'inactive') this.activeRecorder.stop(); } catch { /* ignore */ }
      this.activeRecorder = null;
    }
    if (this.activeStream) {
      for (const t of this.activeStream.getTracks()) {
        try { t.stop(); } catch { /* ignore */ }
      }
      this.activeStream = null;
    }
    if (this.activeAudioCtx) {
      void this.activeAudioCtx.close().catch(() => {});
      this.activeAudioCtx = null;
    }
  }

  private teardown(emitOff: boolean): void {
    this.running = false;
    this.capturing = false;
    this.consecutiveRestarts = 0;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.clearVisibilityListener();
    this.cleanupCapture();
    this.detachRecognition();
    if (this.activeLocalDetector) {
      try { this.activeLocalDetector.stop(); } catch { /* ignore */ }
      this.activeLocalDetector = null;
    }
    if (this.lockRelease) {
      const release = this.lockRelease;
      this.lockRelease = null;
      release();
    }
    if (emitOff) {
      this.options.onStateChange('off');
    }
  }

  stop(): void {
    this.teardown(true);
  }
}
