export type WakeRuntimeState =
  | 'off'
  | 'unsupported'
  | 'blocked-other-tab'
  | 'armed'
  | 'capturing'
  | 'transcribing'
  | 'error';

export const WAKE_STORAGE_KEY = 'gv_wake_word_enabled';
export const WAKE_PHRASE_STORAGE_KEY = 'gv_wake_word_phrase';
export const DEFAULT_WAKE_PHRASES: readonly string[] = ['hey goodvibes', 'okay goodvibes', 'goodvibes'];

export function normalizeWakeText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Checks whether a spoken transcript starts with or contains a configured wake phrase.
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
    const idx = normalized.indexOf(phrase);
    if (idx >= 0) {
      const remainder = normalized.slice(idx + phrase.length).trim();
      return { matched: true, phrase, remainder };
    }
  }
  return { matched: false, remainder: '' };
}

export function isWakeEnabledInStorage(): boolean {
  try {
    return typeof window !== 'undefined' && window.localStorage.getItem(WAKE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function getStoredWakePhrase(): string {
  try {
    if (typeof window === 'undefined') return 'hey goodvibes';
    return window.localStorage.getItem(WAKE_PHRASE_STORAGE_KEY)?.trim() || 'hey goodvibes';
  } catch {
    return 'hey goodvibes';
  }
}

export function setWakeSettingsInStorage(enabled: boolean, phrase?: string): void {
  try {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem(WAKE_STORAGE_KEY, enabled ? '1' : '0');
    if (phrase !== undefined) {
      window.localStorage.setItem(WAKE_PHRASE_STORAGE_KEY, phrase.trim() || 'hey goodvibes');
    }
    window.dispatchEvent(new CustomEvent('gv-wake-settings-changed', { detail: { enabled, phrase } }));
  } catch {
    // ignore storage errors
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

interface SpeechRecognitionAlternativeLike {
  readonly transcript: string;
}

interface SpeechRecognitionResultLike {
  readonly isFinal: boolean;
  readonly [index: number]: SpeechRecognitionAlternativeLike | undefined;
}

interface SpeechRecognitionEventLike {
  readonly resultIndex: number;
  readonly results: { readonly length: number; readonly [index: number]: SpeechRecognitionResultLike | undefined };
}

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  const g = globalThis as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return g.SpeechRecognition ?? g.webkitSpeechRecognition ?? null;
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
}

/**
 * Coordinates single-tab wake-word detection using `navigator.locks`,
 * Web Speech API wake detection, Web Audio chime + RMS VAD capture, and `voice.transcribe`.
 */
export class WakeWordController {
  private running = false;
  private capturing = false;
  private recognition: SpeechRecognitionLike | null = null;
  private lockRelease: (() => void) | null = null;
  private activeStream: MediaStream | null = null;
  private activeRecorder: MediaRecorder | null = null;
  private activeAudioCtx: AudioContext | null = null;
  private vadTimer: ReturnType<typeof setInterval> | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: WakeControllerOptions) {}

  async start(): Promise<void> {
    if (this.running) return;
    if (typeof window !== 'undefined' && !window.isSecureContext) {
      this.options.onStateChange('unsupported', 'Wake word requires HTTPS or localhost');
      return;
    }
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      this.options.onStateChange('unsupported', 'SpeechRecognition API unavailable in this browser');
      return;
    }
    this.running = true;

    const locks = (navigator as unknown as {
      locks?: {
        request: (
          name: string,
          opts: { ifAvailable: boolean },
          cb: (lock: unknown) => Promise<void>,
        ) => Promise<void>;
      };
    }).locks;

    if (locks?.request) {
      void locks.request('goodvibes-wake-word-owner', { ifAvailable: true }, async (lock) => {
        // Guard against stop() called before the lock callback ran (e.g. StrictMode double-mount or fast reconnect)
        if (!this.running) return;
        if (!lock) {
          this.running = false;
          this.options.onStateChange('blocked-other-tab', 'Wake word active in another tab');
          return;
        }
        this.beginRecognition(Ctor);
        if (!this.running) return;
        await new Promise<void>((resolve) => {
          this.lockRelease = resolve;
        });
      });
    } else {
      this.beginRecognition(Ctor);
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

  private beginRecognition(Ctor: SpeechRecognitionCtor): void {
    if (!this.running || this.capturing) return;
    this.detachRecognition();
    try {
      const rec = new Ctor();
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = 'en-US';
      this.recognition = rec;
      this.options.onStateChange('armed');

      rec.onresult = (ev) => {
        if (!this.running || this.capturing) return;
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
              void this.captureVoiceCommand(Ctor);
              return;
            }
          }
        }
      };

      rec.onerror = (ev) => {
        if (!this.running) return;
        if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') {
          this.options.onStateChange('error', 'Microphone permission denied');
          this.stop();
        }
      };

      rec.onend = () => {
        if (!this.running || this.capturing || this.activeRecorder) return;
        this.restartTimer = setTimeout(() => {
          if (this.running && !this.capturing && !this.activeRecorder) this.beginRecognition(Ctor);
        }, 400);
      };

      rec.start();
    } catch (err) {
      this.options.onStateChange('error', err instanceof Error ? err.message : 'Wake start failed');
    }
  }

  private async captureVoiceCommand(Ctor: SpeechRecognitionCtor): Promise<void> {
    if (!this.running || this.capturing || !this.options.transcribeAudio) return;
    this.capturing = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.detachRecognition();
    playWakeChime();
    this.options.onStateChange('capturing', 'Listening for command…');

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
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
        this.capturing = false;
        if (this.running) {
          this.options.onStateChange('error', 'Audio capture error');
          this.beginRecognition(Ctor);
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
                this.capturing = false;
                if (this.running) this.beginRecognition(Ctor);
              });
          } else {
            this.capturing = false;
            if (this.running) this.beginRecognition(Ctor);
          }
        };
        reader.readAsDataURL(blob);
      };

      recorder.start();
    } catch (err) {
      this.capturing = false;
      this.cleanupCapture();
      if (this.running) {
        this.options.onStateChange('error', err instanceof Error ? err.message : 'Capture failed');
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

  stop(): void {
    this.running = false;
    this.capturing = false;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.cleanupCapture();
    this.detachRecognition();
    if (this.lockRelease) {
      const release = this.lockRelease;
      this.lockRelease = null;
      release();
    }
    this.options.onStateChange('off');
  }
}
