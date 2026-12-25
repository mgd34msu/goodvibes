import {
  DEFAULT_WAKE_PHRASES,
  WAKE_PHRASE_STORAGE_KEY,
  WAKE_STORAGE_KEY,
  getStoredWakePhrase,
  isWakeEnabledInStorage,
  selectSupportedAudioMimeType,
  setWakeSettingsInStorage,
  type WakeBackendKind,
  type WakeRuntimeState,
} from './wake-settings.ts';

export {
  DEFAULT_WAKE_PHRASES,
  WAKE_PHRASE_STORAGE_KEY,
  WAKE_STORAGE_KEY,
  getStoredWakePhrase,
  isWakeEnabledInStorage,
  selectSupportedAudioMimeType,
  setWakeSettingsInStorage,
  type WakeBackendKind,
  type WakeRuntimeState,
};

/** Written without spaces between the words, so a word can begin and end next to any other letter. */
const UNSPACED_RE = /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmer}\p{scx=Myanmar}]/u;

/** One word each, in the spellings speech recognition writes it in, in all of its languages. Spaces inside don't matter. */
const SPELLINGS: readonly (readonly string[])[] = [
  'goodvibes goodvibez goodvibe グッドバイブス グッドヴァイブス グッドバイブ 굿바이브스 굿바이브즈 굿바이브 гудвайбс гудвайбз गुडवाइब्स गुडवाइब جودفايبس جودفايبز גודוייבס กู๊ดไวบ์',
  'hey heey hei hej ehi ey hé ヘイ へい 헤이 хей хэй эй हे हेय هاي היי เฮ้ 嘿',
  'okay ok okey okej oké オーケー オッケー オーケイ オッケイ 오케이 окей ок ओके اوكي أوكي אוקיי אוקי โอเค',
].map((line) => line.normalize('NFC').split(' '));

export function normalizeWakeText(text: string): string {
  return text
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** A letter or digit that was heard, and what stands in front of it. A `space` can stand in a word heard as several, a `stop` cannot. */
interface HeardSign {
  readonly sign: string;
  readonly end: number;
  readonly before: 'letter' | 'space' | 'stop';
}

function heardSigns(spoken: string): HeardSign[] {
  const signs: HeardSign[] = [];
  let before: HeardSign['before'] = 'stop';
  for (const { 0: part, index } of spoken.matchAll(/[\p{L}\p{M}\p{N}]|[^\p{L}\p{M}\p{N}]+/gu)) {
    const end = index + part.length;
    if (/^[^\p{L}\p{M}\p{N}]/u.test(part)) before = /^(?:[\s\p{Pd}'’·・]+|\.)$/u.test(part) ? 'space' : 'stop';
    else for (const sign of part.toLowerCase()) { signs.push({ sign, end, before }); before = 'letter'; }
  }
  return signs;
}

const isUnspaced = (heard: HeardSign | undefined): boolean => heard !== undefined && UNSPACED_RE.test(heard.sign);

/** Whether a word can begin at `at`, and the one before it end there. */
function isWordEdge(heard: readonly HeardSign[], at: number): boolean {
  return heard[at]?.before !== 'letter' || isUnspaced(heard[at]) || isUnspaced(heard[at - 1]);
}

/** The words of a phrase, each with its spellings. */
function phraseWords(phrase: string): (readonly string[])[] {
  const words: string[] = [];
  const spellingsOf = (word: string): readonly string[] | undefined => SPELLINGS.find((spellings) => spellings.includes(word));
  for (const word of phrase.split(' ')) {
    if (words.length > 0 && spellingsOf(`${words.at(-1)}${word}`)) words.push(`${words.pop()}${word}`);
    else words.push(word);
  }
  return words.map((word) => spellingsOf(word) ?? [word]);
}

/**
 * Where the phrase ends that begins at `at`. Each of its words may be heard as several ("good vibes"), and words that
 * follow each other as one ("heygoodvibes"), but not both at the same place: "hi there" is not in "hit here".
 */
function phraseEnd(heard: readonly HeardSign[], at: number, words: readonly (readonly string[])[]): number | undefined {
  const [word, ...following] = words;
  if (!word) return isWordEdge(heard, at) ? at : undefined;
  for (const spelling of word) {
    const signs = [...spelling];
    const end = at + signs.length;
    if (!signs.every((sign, i) => heard[at + i]?.sign === sign)) continue;
    const gaps = heard.slice(at + 1, end).filter((sign, i) => sign.before !== 'letter' && !isUnspaced(sign) && !isUnspaced(heard[at + i]));
    if (gaps.length > 0 && (gaps.some((sign) => sign.before === 'stop') || !isWordEdge(heard, at) || !isWordEdge(heard, end))) continue;
    const phrase = phraseEnd(heard, end, following);
    if (phrase !== undefined) return phrase;
  }
  return undefined;
}

/**
 * Checks whether a spoken transcript contains a configured wake phrase on whole word boundaries, in any of its spellings.
 * Returns any trailing command spoken right after the wake phrase.
 */
export function matchWakePhrase(
  transcript: string,
  phrases: readonly string[] = DEFAULT_WAKE_PHRASES,
): { readonly matched: boolean; readonly phrase?: string; readonly remainder: string } {
  const spoken = transcript.normalize('NFC');
  const heard = heardSigns(spoken);
  for (const rawPhrase of phrases) {
    const phrase = normalizeWakeText(rawPhrase);
    if (!phrase) continue;
    const words = phraseWords(phrase);
    for (let at = 0; at < heard.length; at += 1) {
      const end = isWordEdge(heard, at) ? phraseEnd(heard, at, words) : undefined;
      if (end === undefined) continue;
      const rest = spoken.slice(heard[end - 1]!.end).replace(/^[\s\p{Pd}\p{Pe}\p{Pf},.:;!?…،、。，．：；！？]+/u, '').trim();
      return { matched: true, phrase, remainder: /[\p{L}\p{N}]/u.test(rest) ? rest : '' };
    }
  }
  return { matched: false, remainder: '' };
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
  const rawCtor: unknown = Reflect.get(globalThis, 'SpeechRecognition') ?? Reflect.get(globalThis, 'webkitSpeechRecognition');
  return typeof rawCtor === 'function' ? (rawCtor as SpeechRecognitionCtor) : null;
}

function getAudioContextCtor(): typeof AudioContext | null {
  const rawCtor: unknown = Reflect.get(globalThis, 'AudioContext');
  return typeof rawCtor === 'function' ? (rawCtor as typeof AudioContext) : null;
}

export function detectWakeBackend(localDetector?: LocalWakeDetectorAdapter | null): WakeBackendKind {
  if (localDetector) return 'local-wasm';
  if (getSpeechRecognitionCtor()) return 'speech-recognition';
  return 'none';
}

function playWakeChime(): void {
  const AudioCtx = getAudioContextCtor();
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
  /** The language to listen for, such as "de-DE". English when it is left out. */
  readonly language?: string | undefined;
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
const WAKE_LOCK_NAME = 'goodvibes-wake-word-owner';

interface PendingWakeLockEntry {
  readonly promise: Promise<void>;
  releasing: boolean;
}

// Track outgoing/active Web Lock lifecycles at module scope (keyed by lock provider + lock name)
// so re-instantiating WakeWordController (e.g. phrase change, route navigation, React StrictMode)
// awaits the prior instance's releasing Web Lock instead of self-colliding into 'blocked-other-tab'.
const pendingLocksByProvider = new WeakMap<WebLocksLike, Map<string, PendingWakeLockEntry>>();

function getProviderLockMap(locks: WebLocksLike): Map<string, PendingWakeLockEntry> {
  let map = pendingLocksByProvider.get(locks);
  if (!map) {
    map = new Map<string, PendingWakeLockEntry>();
    pendingLocksByProvider.set(locks, map);
  }
  return map;
}

/**
 * Coordinates single-tab wake-word detection using `navigator.locks`,
 * optional local WASM/ONNX detector or Web Speech API fallback,
 * exponential restart backoff + tab-visibility gating, Web Audio chime + RMS VAD capture, and `voice.transcribe`.
 */
export class WakeWordController {
  private running = false;
  private runGen = 0;
  private capturing = false;
  private recognition: SpeechRecognitionLike | null = null;
  private activeLocalDetector: LocalWakeDetectorAdapter | null = null;
  private lockRelease: (() => void) | null = null;
  private activeLockEntry: PendingWakeLockEntry | null = null;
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
    const gen = ++this.runGen;
    this.consecutiveRestarts = 0;

    const rawNavigatorLocks: unknown = typeof navigator !== 'undefined' ? Reflect.get(navigator, 'locks') : undefined;
    const locks: WebLocksLike | null | undefined =
      this.options.locks !== undefined
        ? this.options.locks
        : (rawNavigatorLocks && typeof rawNavigatorLocks === 'object'
            ? (rawNavigatorLocks as WebLocksLike)
            : undefined);

    const startDetector = async (): Promise<void> => {
      if (!this.running || this.runGen !== gen) return;
      if (localDetector) {
        await this.beginLocalDetector(localDetector, gen);
      } else if (Ctor) {
        this.beginRecognition(Ctor, gen);
      }
    };

    if (locks?.request) {
      const lockMap = getProviderLockMap(locks);
      // Wait for any prior instance's releasing Web Lock to settle before requesting `{ ifAvailable: true }`
      // so stop() -> new WakeWordController().start() never self-collides into 'blocked-other-tab'.
      while (true) {
        const existing = lockMap.get(WAKE_LOCK_NAME);
        if (!existing || !existing.releasing) break;
        await existing.promise.catch(() => {});
        if (!this.running || this.runGen !== gen) return;
      }
      let entry!: PendingWakeLockEntry;
      const lockPromise = locks
        .request(WAKE_LOCK_NAME, { ifAvailable: true }, async (lock) => {
          if (!this.running || this.runGen !== gen) return;
          if (!lock) {
            if (this.runGen === gen) {
              this.running = false;
              this.options.onStateChange('blocked-other-tab', 'Wake word active in another tab');
            }
            return;
          }
          await startDetector();
          if (!this.running || this.runGen !== gen) {
            // Torn down while detector was initializing; release lock cleanly without dangling detector
            this.detachRecognition();
            if (this.activeLocalDetector) {
              try { this.activeLocalDetector.stop(); } catch { /* ignore */ }
              this.activeLocalDetector = null;
            }
            return;
          }
          await new Promise<void>((resolve) => {
            if (!this.running || this.runGen !== gen) {
              resolve();
              return;
            }
            this.lockRelease = resolve;
          });
        })
        .catch((err: unknown) => {
          if (this.running && this.runGen === gen) {
            this.failFatally(err instanceof Error ? err.message : 'Wake lock failed');
          }
        })
        .finally(() => {
          if (lockMap.get(WAKE_LOCK_NAME) === entry) {
            lockMap.delete(WAKE_LOCK_NAME);
          }
          if (this.activeLockEntry === entry) {
            this.activeLockEntry = null;
          }
        });
      entry = { promise: lockPromise, releasing: !this.running || this.runGen !== gen };
      this.activeLockEntry = entry;
      // Only claim the shared slot if no non-releasing holder is currently registered
      if (!lockMap.has(WAKE_LOCK_NAME)) {
        lockMap.set(WAKE_LOCK_NAME, entry);
      }
    } else {
      await startDetector();
    }
  }

  private async beginLocalDetector(detector: LocalWakeDetectorAdapter, gen: number): Promise<void> {
    if (!this.running || this.capturing || this.runGen !== gen) return;
    this.activeLocalDetector = detector;
    this.options.onStateChange('armed', 'Local on-device wake detector active');
    try {
      await detector.start(
        (remainder) => {
          if (!this.running || this.capturing || this.runGen !== gen) return;
          if (remainder && remainder.trim()) {
            playWakeChime();
            this.options.onTranscript(remainder.trim());
          } else {
            void this.captureVoiceCommand(null, detector, gen);
          }
        },
        (msg) => {
          if (!this.running || this.runGen !== gen) return;
          this.failFatally(msg || 'Local wake detector error');
        },
      );
      if (!this.running || this.runGen !== gen) {
        try { detector.stop(); } catch { /* ignore */ }
        if (this.activeLocalDetector === detector) this.activeLocalDetector = null;
      }
    } catch (err) {
      if (this.running && this.runGen === gen) {
        this.failFatally(err instanceof Error ? err.message : 'Local wake detector failed to start');
      }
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

  private beginRecognition(Ctor: SpeechRecognitionCtor, gen: number): void {
    if (!this.running || this.capturing || this.runGen !== gen) return;
    this.detachRecognition();
    this.clearVisibilityListener();

    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      const onVisible = (): void => {
        if (document.visibilityState === 'visible' && this.running && !this.capturing && this.runGen === gen) {
          this.clearVisibilityListener();
          this.beginRecognition(Ctor, gen);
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
      rec.lang = this.options.language ?? 'en-US';
      this.recognition = rec;
      this.options.onStateChange('armed');
      const sessionStartedAt = Date.now();
      let sessionError: string | null = null;

      rec.onresult = (ev) => {
        if (!this.running || this.capturing || this.runGen !== gen) return;
        this.consecutiveRestarts = 0;
        sessionError = null;
        for (let i = ev.resultIndex; i < ev.results.length; i += 1) {
          const res = ev.results[i];
          const text = res?.[0]?.transcript ?? '';
          const match = matchWakePhrase(text, this.options.phrases);
          if (match.matched) {
            if (match.remainder && res?.isFinal) {
              playWakeChime();
              if (this.running && this.runGen === gen) this.options.onTranscript(match.remainder);
              return;
            }
            if (res?.isFinal && !match.remainder) {
              void this.captureVoiceCommand(Ctor, null, gen);
              return;
            }
          }
        }
      };

      rec.onerror = (ev) => {
        if (!this.running || this.runGen !== gen) return;
        sessionError = ev.error ?? 'unknown';
        if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') {
          this.failFatally('Microphone permission denied');
          return;
        }
        if (ev.error === 'audio-capture') {
          this.failFatally('No microphone available for wake word');
          return;
        }
        // Transient errors are accounted for once in `onend` (never double-counted here).
      };

      rec.onend = () => {
        if (!this.running || this.capturing || this.activeRecorder || this.runGen !== gen) return;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          this.beginRecognition(Ctor, gen);
          return;
        }
        const baseDelay = this.options.baseRestartDelayMs ?? DEFAULT_BASE_RESTART_DELAY_MS;
        const ranHealthyDuration = sessionError === null && Date.now() - sessionStartedAt >= 3_000;
        const isQuietNoSpeechTimeout = sessionError === 'no-speech';

        let delayMs: number;
        if (isQuietNoSpeechTimeout || ranHealthyDuration) {
          // Quiet-room `no-speech` cycles and long healthy sessions should re-arm indefinitely
          // without counting toward fatal restart exhaustion.
          this.consecutiveRestarts = 0;
          delayMs = baseDelay;
        } else {
          const maxRestarts = this.options.maxConsecutiveRestarts ?? DEFAULT_MAX_CONSECUTIVE_RESTARTS;
          this.consecutiveRestarts += 1;
          if (this.consecutiveRestarts > maxRestarts) {
            this.failFatally('Wake recognition stopped after repeated restarts');
            return;
          }
          delayMs = Math.min(
            MAX_RESTART_DELAY_MS,
            baseDelay * 2 ** Math.min(this.consecutiveRestarts - 1, 5),
          );
        }
        if (this.restartTimer) clearTimeout(this.restartTimer);
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null;
          if (this.running && !this.capturing && !this.activeRecorder && this.runGen === gen) {
            this.beginRecognition(Ctor, gen);
          }
        }, delayMs);
      };

      rec.start();
    } catch (err) {
      if (this.running && this.runGen === gen) {
        this.failFatally(err instanceof Error ? err.message : 'Wake start failed');
      }
    }
  }

  private async captureVoiceCommand(
    Ctor: SpeechRecognitionCtor | null,
    localDetector: LocalWakeDetectorAdapter | null,
    gen: number,
  ): Promise<void> {
    if (!this.running || this.capturing || this.runGen !== gen || !this.options.transcribeAudio) return;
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
      if (this.runGen !== gen) return;
      this.capturing = false;
      if (!this.running) return;
      if (localDetector) {
        void this.beginLocalDetector(localDetector, gen);
      } else if (Ctor) {
        this.beginRecognition(Ctor, gen);
      }
    };

    try {
      const getUserMedia =
        this.options.getUserMedia ??
        ((c: MediaStreamConstraints) => navigator.mediaDevices.getUserMedia(c));
      const stream = await getUserMedia({ audio: true });
      if (!this.running || this.runGen !== gen) {
        if (this.runGen === gen) this.capturing = false;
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
      const AudioCtx = getAudioContextCtor();
      if (AudioCtx) {
        const ctx = new AudioCtx();
        this.activeAudioCtx = ctx;
        if (typeof ctx.resume === 'function' && ctx.state !== 'running') {
          void ctx.resume().catch(() => {});
        }
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 512;
        source.connect(analyser);
        const samples = new Uint8Array(analyser.fftSize);
        this.vadTimer = setInterval(() => {
          elapsedMs += 150;
          const ctxRunning = ctx.state === undefined || ctx.state === 'running';
          if (!ctxRunning) {
            // Do not treat suspended AudioContext flatline samples (128 -> rms 0) as silence.
            silenceMs = 0;
            if (typeof ctx.resume === 'function') {
              void ctx.resume().catch(() => {});
            }
            if (elapsedMs >= 8000 && recorder.state !== 'inactive') {
              recorder.stop();
            }
            return;
          }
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
        if (this.runGen !== gen) return;
        this.cleanupCapture();
        if (this.running) {
          this.options.onStateChange('error', 'Audio capture error');
          resumeListening();
        } else {
          this.capturing = false;
        }
      };

      recorder.onstop = () => {
        if (this.runGen !== gen) return;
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
          if (!this.running || this.runGen !== gen) {
            if (this.runGen === gen) this.capturing = false;
            return;
          }
          const dataUrl = typeof reader.result === 'string' ? reader.result : '';
          const base64 = dataUrl.includes(',') ? dataUrl.slice(dataUrl.indexOf(',') + 1) : '';
          if (base64 && this.options.transcribeAudio) {
            void this.options
              .transcribeAudio(base64, effectiveMime)
              .then((text) => {
                if (this.running && this.runGen === gen && text.trim()) this.options.onTranscript(text.trim());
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
      if (this.runGen !== gen) return;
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
    this.runGen += 1;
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
    if (this.activeLockEntry) {
      this.activeLockEntry.releasing = true;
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
