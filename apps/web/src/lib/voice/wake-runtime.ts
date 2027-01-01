import { errMsg } from '../rpc-helpers.ts';
import { ONE_CHANNEL, microphoneProblem } from './microphone-problem.ts';
import { onAndroid } from './recognition.ts';
import {
  WAKE_PHRASE_STORAGE_KEY,
  WAKE_STORAGE_KEY,
  getStoredWakePhrase,
  isWakeEnabledInStorage,
  selectSupportedAudioMimeType,
  setWakeSettingsInStorage,
  type WakeRuntimeState,
} from './wake-settings.ts';

export {
  WAKE_PHRASE_STORAGE_KEY,
  WAKE_STORAGE_KEY,
  getStoredWakePhrase,
  isWakeEnabledInStorage,
  selectSupportedAudioMimeType,
  setWakeSettingsInStorage,
  type WakeRuntimeState,
};

/** What begins a message until another wake word is saved. */
export const DEFAULT_WAKE_PHRASES: readonly string[] = ['hey goodvibes', 'okay goodvibes', 'ok goodvibes'];

/** Written without spaces between the words, so a word can begin and end next to any other letter. */
const UNSPACED_RE = /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmer}\p{scx=Myanmar}]/u;

/** A word in the spellings speech recognition writes it in, in all of its languages, the longest first. Spaces inside don't matter. */
const spelled = (line: string): readonly string[] => line.normalize('NFC').split(' ').sort((a, b) => b.length - a.length);

// The two halves of the name by themselves, as often only one is in the letters of another language: "гуд vibes". Or it is
// in that language's word for "good", as "god vibes" in Danish, or ends as hard as words do there: "got vibes" in Finnish.
const GOOD = spelled('good got goot god gut gott グッド グット 굿 굳 гуд гут गुड جود قود گود گڈ גוד กู๊ด գուդ գուտ գոտ');
const VIBES = spelled(
  'vibes vibez vibe バイブス バイブズ バイブ ヴァイブス ヴァイブズ ヴァイブ 바이브스 바이브즈 바이브 вайбс вайбз ваибс վայբս वाइब्स वाईब्स वाएब्स वाइब्ज़ वाइब ' +
  'فايبس فايبز وایبز وایبس ویبز فایبز فیبز وائبز وائبس فائبز וייבס וייבז ויבס ไวบส์ ไวบส ไวบ์ ไวบ',
);
const GREETINGS = [
  spelled('hey heey hei hej ehi ey hé ヘイ へい 헤이 хей хэй эй हे हेय هاي هی های ہی היי հեյ เฮ้ย เฮ้ 嘿'),
  spelled('okay ok okey okej okei oké オーケー オッケー オーケイ オッケイ 오케이 окей ок ओके اوكي أوكي اوکی اوکے אוקיי אוקי օքեյ օկեյ โอเค οκ'),
];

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
  for (const { 0: part, 1: word, index } of spoken.matchAll(/([\p{L}\p{M}\p{N}]+)|[^\p{L}\p{M}\p{N}]+/gu)) {
    if (word === undefined) {
      before = /^(?:[\s\p{Pd}'’·・]+|\.)$/u.test(part) ? 'space' : 'stop';
      continue;
    }
    let end = index;
    for (const letter of word) {
      end += letter.length;
      for (const sign of letter.toLowerCase()) { signs.push({ sign, end, before }); before = 'letter'; }
    }
  }
  return signs;
}

const isUnspaced = (heard: HeardSign | undefined): boolean => heard !== undefined && UNSPACED_RE.test(heard.sign);

/** Whether a word can begin at `at`, and the one before it end there. */
function isWordEdge(heard: readonly HeardSign[], at: number): boolean {
  return heard[at]?.before !== 'letter' || isUnspaced(heard[at]) || isUnspaced(heard[at - 1]);
}

interface PhraseWord {
  readonly spellings: readonly string[];
  /** Belongs to the word before it: "hey good, vibes are nice" does not hold the name. */
  readonly isSecondHalf?: boolean;
}

const NAME: readonly PhraseWord[] = [{ spellings: GOOD }, { spellings: VIBES, isSecondHalf: true }];

/** A word that is written in several ways, or the name. */
function knownWord(written: string): readonly PhraseWord[] | undefined {
  const spellings = GREETINGS.find((greeting) => greeting.includes(written));
  if (spellings) return [{ spellings }];
  return GOOD.some((good) => written.startsWith(good) && VIBES.includes(written.slice(good.length))) ? NAME : undefined;
}

/** The words of a phrase, each with its spellings. */
function phraseWords(phrase: string): PhraseWord[] {
  const written = phrase.split(' ');
  const words: PhraseWord[] = [];
  for (let i = 0; i < written.length; i += 1) {
    const word = written[i]!;
    const next = written[i + 1];
    const ofBoth = next === undefined ? undefined : knownWord(`${word}${next}`);
    if (ofBoth) i += 1;
    words.push(...(ofBoth ?? knownWord(word) ?? [{ spellings: [word] }]));
  }
  return words;
}

/**
 * Where the phrase ends that begins at `at`. Each of its words may be heard as several ("good vibes"), and words that
 * follow each other as one ("heygoodvibes"), but not both at the same place: "hi there" is not in "hit here".
 */
function phraseEnd(heard: readonly HeardSign[], at: number, words: readonly PhraseWord[]): number | undefined {
  const [word, ...following] = words;
  if (!word) return isWordEdge(heard, at) ? at : undefined;
  if (word.isSecondHalf && heard[at]?.before === 'stop') return undefined;
  for (const spelling of word.spellings) {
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
 * Returns any trailing command spoken right after the wake phrase, and whether something was said before the phrase.
 */
export function matchWakePhrase(
  transcript: string,
  phrases: readonly string[] = DEFAULT_WAKE_PHRASES,
): { readonly matched: boolean; readonly phrase?: string; readonly remainder: string; readonly isAtStart?: boolean } {
  const spoken = transcript.normalize('NFC');
  const heard = heardSigns(spoken);
  for (const rawPhrase of phrases) {
    const phrase = normalizeWakeText(rawPhrase);
    if (!phrase) continue;
    const words = phraseWords(phrase);
    const firstSigns = new Set(words[0]?.spellings.map((spelling) => String.fromCodePoint(spelling.codePointAt(0)!)));
    for (let at = 0; at < heard.length; at += 1) {
      if (!firstSigns.has(heard[at]!.sign) || !isWordEdge(heard, at)) continue;
      const end = phraseEnd(heard, at, words);
      if (end === undefined) continue;
      const rest = spoken.slice(heard[end - 1]!.end).replace(/^[\s\p{Pd}\p{Pe}\p{Pf},.:;!?…،、。，．：；！？]+/u, '').trim();
      return { matched: true, phrase, remainder: /[\p{L}\p{N}]/u.test(rest) ? rest : '', isAtStart: at === 0 };
    }
  }
  return { matched: false, remainder: '' };
}

/** What begins a message: only the wake word that was saved, and each of the usual ones while it is one of them. */
export function wakePhrases(saved: string): readonly string[] {
  const { isAtStart, remainder } = matchWakePhrase(saved);
  return !normalizeWakeText(saved) || (isAtStart && !remainder) ? DEFAULT_WAKE_PHRASES : [saved];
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
  onspeechstart?: (() => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}

export type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

export interface WebLocksLike {
  request(
    name: string,
    opts: { readonly ifAvailable: boolean } | { readonly signal: AbortSignal },
    cb: (lock: unknown) => Promise<void>,
  ): Promise<void>;
}

/** What is said after the wake phrase, on its way to where it belongs. */
export interface SpokenCommand {
  /** The next of it, as soon as it is understood. */
  readonly onText: (text: string) => void;
  /** It is over. */
  readonly onEnd: (isHeard: boolean) => void;
  /** Somebody ends it before. */
  readonly stop: AbortSignal;
}

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  const rawCtor: unknown = Reflect.get(globalThis, 'SpeechRecognition') ?? Reflect.get(globalThis, 'webkitSpeechRecognition');
  return typeof rawCtor === 'function' ? (rawCtor as SpeechRecognitionCtor) : null;
}

function getAudioContextCtor(): typeof AudioContext | null {
  const rawCtor: unknown = Reflect.get(globalThis, 'AudioContext');
  return typeof rawCtor === 'function' ? (rawCtor as typeof AudioContext) : null;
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
  /** A command begins that the recognition itself hears. Gives nothing when it is not wanted now. */
  readonly onCommand: () => SpokenCommand | undefined;
  /**
   * Records a command until nothing more is said, says when that is, and puts it where it belongs. Done when all of that
   * is. Only for a browser whose recognition ends with the wake phrase, so that it would miss how the command begins.
   */
  readonly takeCommand?: ((stream: MediaStream, onRecorded: () => void) => Promise<void>) | undefined;
  /** Ends a command that is being recorded. */
  readonly stopCommand?: (() => void) | undefined;
  readonly speechRecognitionCtor?: SpeechRecognitionCtor | null | undefined;
  readonly locks?: WebLocksLike | null | undefined;
  readonly getUserMedia?: ((constraints: MediaStreamConstraints) => Promise<MediaStream>) | undefined;
  readonly isSecureContext?: boolean | undefined;
  readonly baseRestartDelayMs?: number | undefined;
}

const DEFAULT_BASE_RESTART_DELAY_MS = 400;
const MAX_RESTART_DELAY_MS = 15_000;
const WAKE_LOCK_NAME = 'goodvibes-wake-word-owner';
/** A recognition that has gone on for so long works. */
const WORKS_MS = 3_000;
/** One that has ended so often without that has a problem to tell of. */
const FAILURES_TO_TELL = 2;
/** For whoever thinks before the first word of a command. */
const FIRST_WORD_MS = 10_000;
/** After so long without another word a command is over. The recognition tells of a word about half a second after it. */
const NEXT_WORD_MS = 2_000;

const notStarted = (err: unknown): string => `The speech recognition of this browser can't be started: ${err instanceof Error ? err.message : String(err)}`;

const PROBLEMS: Readonly<Record<string, string>> = {
  network: 'The speech recognition of this browser can\'t reach its service on the internet',
  'audio-capture': 'The speech recognition of this browser gets no sound from the microphone',
  aborted: 'This browser needs its speech recognition for something else',
};
const problemOf = (error: string | undefined): string => PROBLEMS[error ?? ''] ?? 'The speech recognition of this browser keeps stopping';

/** One of these does not go away by itself. */
function refusalOf(error: string | undefined, language: string): string | undefined {
  if (error === 'not-allowed') return 'The browser doesn\'t let GoodVibes use the microphone';
  if (error === 'service-not-allowed') return 'The browser doesn\'t let GoodVibes use its speech recognition';
  if (error !== 'language-not-supported') return undefined;
  const name = new Intl.DisplayNames(['en'], { type: 'language' }).of(language) ?? language;
  return `The speech recognition of this browser doesn't know ${name}. You can pick another language in the settings, under Voice`;
}

const isHidden = (): boolean => typeof document !== 'undefined' && document.visibilityState === 'hidden';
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

/** A command the recognition hears itself. */
interface HeardCommand extends SpokenCommand {
  isHeard: boolean;
  /** Heard after the last complete phrase. */
  unfinished: string;
  /** When it began, or its last phrase was complete. */
  since: number;
}

/**
 * Listens for the wake phrase with the speech recognition of the browser, in one tab at a time and only while that is
 * looked at. A command after it is heard by the same recognition, which misses nothing that way.
 */
export class WakeWordController {
  private running = false;
  /** Whoever waits for something goes on only while this is still the same. */
  private runGen = 0;
  private isPaused = false;
  private capturing = false;
  private command: HeardCommand | null = null;
  private commandTimer: ReturnType<typeof setTimeout> | undefined;
  private recognition: SpeechRecognitionLike | null = null;
  private lockRelease: (() => void) | null = null;
  private lockWait: AbortController | null = null;
  private activeLockEntry: PendingWakeLockEntry | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private worksTimer: ReturnType<typeof setTimeout> | undefined;
  private visibilityListener: (() => void) | null = null;
  private failures = 0;
  /** How long the longest of them went on before it failed: the next one works only when it goes on for longer. */
  private slowestFailureMs = 0;
  /** Why it doesn't work at the moment, once it is worth telling. */
  private problem: string | undefined;

  constructor(private readonly options: WakeControllerOptions) {}

  async start(): Promise<void> {
    if (this.running) return;
    const secure = this.options.isSecureContext !== undefined
      ? this.options.isSecureContext
      : (typeof window === 'undefined' || Boolean(window.isSecureContext));
    if (!secure) {
      this.options.onStateChange('unsupported', 'This browser listens for the wake word only when you open GoodVibes over https');
      return;
    }

    const Ctor = this.options.speechRecognitionCtor !== undefined
      ? this.options.speechRecognitionCtor
      : getSpeechRecognitionCtor();

    if (!Ctor) {
      this.options.onStateChange('unsupported', 'This browser can\'t listen for the wake word');
      return;
    }

    this.running = true;
    this.failures = 0;
    this.problem = undefined;
    if (typeof document !== 'undefined') {
      this.visibilityListener = () => {
        if (isHidden()) this.pause();
        else if (this.isPaused) void this.listen(Ctor);
      };
      document.addEventListener('visibilitychange', this.visibilityListener);
    }
    await this.listen(Ctor);
  }

  /** Waits for its turn when another tab listens. */
  private async listen(Ctor: SpeechRecognitionCtor): Promise<void> {
    this.isPaused = isHidden();
    if (this.isPaused) return;
    const gen = ++this.runGen;
    const isCurrent = (): boolean => this.running && this.runGen === gen;
    const rawNavigatorLocks: unknown = typeof navigator !== 'undefined' ? Reflect.get(navigator, 'locks') : undefined;
    const locks: WebLocksLike | null | undefined =
      this.options.locks !== undefined
        ? this.options.locks
        : (rawNavigatorLocks && typeof rawNavigatorLocks === 'object'
            ? (rawNavigatorLocks as WebLocksLike)
            : undefined);

    if (locks?.request) {
      const lockMap = getProviderLockMap(locks);
      // Wait for any prior instance's releasing Web Lock to settle before requesting `{ ifAvailable: true }`
      // so stop() -> new WakeWordController().start() never self-collides into 'blocked-other-tab'.
      while (true) {
        const existing = lockMap.get(WAKE_LOCK_NAME);
        if (!existing || !existing.releasing) break;
        await existing.promise.catch(() => {});
        if (!isCurrent()) return;
      }
      let entry!: PendingWakeLockEntry;
      const wait = new AbortController();
      this.lockWait = wait;
      const hold = async (): Promise<void> => {
        if (!isCurrent()) return;
        this.beginRecognition(Ctor, gen);
        await new Promise<void>((resolve) => {
          if (isCurrent()) this.lockRelease = resolve;
          else resolve();
        });
      };
      const takeTurn = async (): Promise<void> => {
        let isFree = true;
        await locks.request(WAKE_LOCK_NAME, { ifAvailable: true }, async (lock) => {
          isFree = lock !== null;
          if (isFree) await hold();
          else if (isCurrent()) this.options.onStateChange('blocked-other-tab', 'GoodVibes already listens for the wake word in another tab');
        });
        if (!isFree && isCurrent()) await locks.request(WAKE_LOCK_NAME, { signal: wait.signal }, hold);
      };
      const lockPromise = takeTurn()
        .catch((err: unknown) => {
          if (isCurrent()) this.failFatally(notStarted(err));
        })
        .finally(() => {
          if (lockMap.get(WAKE_LOCK_NAME) === entry) {
            lockMap.delete(WAKE_LOCK_NAME);
          }
          if (this.activeLockEntry === entry) {
            this.activeLockEntry = null;
          }
        });
      entry = { promise: lockPromise, releasing: !isCurrent() };
      this.activeLockEntry = entry;
      // Only claim the shared slot if no non-releasing holder is currently registered
      if (!lockMap.has(WAKE_LOCK_NAME)) {
        lockMap.set(WAKE_LOCK_NAME, entry);
      }
    } else {
      this.beginRecognition(Ctor, gen);
    }
  }

  private detachRecognition(): void {
    if (!this.recognition) return;
    this.recognition.onresult = null;
    this.recognition.onerror = null;
    this.recognition.onend = null;
    this.recognition.onspeechstart = null;
    try { this.recognition.stop(); } catch { /* ignore */ }
    this.recognition = null;
  }

  private stopTimers(): void {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    clearTimeout(this.worksTimer);
  }

  private letAnotherTabListen(): void {
    if (this.activeLockEntry) this.activeLockEntry.releasing = true;
    this.lockWait?.abort();
    this.lockWait = null;
    const release = this.lockRelease;
    this.lockRelease = null;
    release?.();
  }

  /** Nobody looks at this page any more. What is being said to it still counts. */
  private pause(): void {
    if (this.isPaused || this.capturing || this.command) return;
    this.isPaused = true;
    this.runGen += 1;
    this.stopTimers();
    this.detachRecognition();
    this.letAnotherTabListen();
  }

  private showState(): void {
    if (this.command) this.options.onStateChange('capturing');
    else if (this.problem) this.options.onStateChange('waiting', `${this.problem}. GoodVibes goes on trying`);
    else this.options.onStateChange('armed');
  }

  private works(): void {
    clearTimeout(this.worksTimer);
    this.failures = 0;
    this.slowestFailureMs = 0;
    if (!this.problem) return;
    this.problem = undefined;
    this.showState();
  }

  /** Ends the command when nothing more is said. */
  private waitForMore(command: HeardCommand): void {
    clearTimeout(this.commandTimer);
    const left = (command.isHeard ? NEXT_WORD_MS : FIRST_WORD_MS) - (Date.now() - command.since);
    if (left > 0) this.commandTimer = setTimeout(() => this.endCommand(), left);
    else this.endCommand();
  }

  private addToCommand(command: HeardCommand, text: string): void {
    command.unfinished = '';
    command.since = Date.now();
    if (/[\p{L}\p{N}]/u.test(text)) {
      command.isHeard = true;
      command.onText(text);
    }
    this.waitForMore(command);
  }

  private endCommand(): void {
    const { command } = this;
    if (!command) return;
    this.command = null;
    clearTimeout(this.commandTimer);
    const rest = command.unfinished.trim();
    if (rest) command.onText(rest);
    command.onEnd(command.isHeard || rest !== '');
    if (!this.running) return;
    if (isHidden()) this.pause();
    else this.showState();
  }

  /** A phrase is complete. */
  private hear(text: string, Ctor: SpeechRecognitionCtor, gen: number): void {
    const match = matchWakePhrase(text, this.options.phrases);
    if (this.command) {
      this.addToCommand(this.command, match.isAtStart ? match.remainder : text.trim());
      return;
    }
    if (!match.matched) return;
    if (!match.remainder && this.options.takeCommand) {
      void this.captureVoiceCommand(Ctor, gen);
      return;
    }
    const begun = this.options.onCommand();
    if (!begun) return;
    playWakeChime();
    const command: HeardCommand = { ...begun, isHeard: false, unfinished: '', since: 0 };
    this.command = command;
    begun.stop.addEventListener('abort', () => { if (this.command === command) this.endCommand(); }, { once: true });
    this.showState();
    this.addToCommand(command, match.remainder);
  }

  private async openMicrophone(): Promise<MediaStream> {
    try {
      return await (this.options.getUserMedia ?? ((constraints: MediaStreamConstraints) => navigator.mediaDevices.getUserMedia(constraints)))(ONE_CHANNEL);
    } catch (err) {
      throw new Error(microphoneProblem(err), { cause: err });
    }
  }

  private failFatally(detail: string): void {
    this.teardown(false);
    this.options.onStateChange('error', detail);
  }

  private beginRecognition(Ctor: SpeechRecognitionCtor, gen: number): void {
    const isCurrent = (): boolean => this.running && !this.capturing && this.runGen === gen;
    if (!isCurrent()) return;
    this.detachRecognition();
    this.stopTimers();
    const language = this.options.language ?? 'en-US';

    try {
      const rec = new Ctor();
      const isAndroid = onAndroid();
      // Chrome on Android took every word it was not sure of yet for a complete phrase in a recognition that goes on
      rec.continuous = !isAndroid;
      rec.interimResults = !isAndroid;
      rec.lang = language;
      this.recognition = rec;
      this.showState();
      if (this.problem) this.worksTimer = setTimeout(() => this.works(), this.slowestFailureMs + WORKS_MS);
      const sessionStartedAt = Date.now();
      let sessionError: string | undefined;
      let hasHeard = false;

      rec.onresult = (ev) => {
        if (!isCurrent()) return;
        this.works();
        sessionError = undefined;
        hasHeard = true;
        let unfinished = '';
        for (let i = ev.resultIndex; i < ev.results.length; i += 1) {
          const res = ev.results[i];
          const text = res?.[0]?.transcript ?? '';
          if (res?.isFinal) this.hear(text, Ctor, gen);
          else unfinished += text;
          if (!isCurrent()) return;
        }
        if (!this.command) return;
        this.command.unfinished = unfinished;
        if (unfinished.trim()) clearTimeout(this.commandTimer);
        else this.waitForMore(this.command);
      };

      // Where only complete phrases come, this tells that somebody speaks
      if (isAndroid) rec.onspeechstart = () => clearTimeout(this.commandTimer);

      rec.onerror = (ev) => {
        if (!this.running || this.runGen !== gen) return;
        sessionError = ev.error ?? 'unknown';
        const refusal = refusalOf(ev.error, language);
        if (refusal) {
          this.failFatally(refusal);
          return;
        }
        if (ev.error === 'audio-capture') {
          // It doesn't say why. If the browser gives the microphone after all, `onend` begins again
          void this.openMicrophone().then(
            (stream) => { for (const track of stream.getTracks()) track.stop(); },
            (err: unknown) => { if (this.running && this.runGen === gen) this.failFatally(errMsg(err)); },
          );
          return;
        }
        // Transient errors are accounted for once in `onend` (never double-counted here).
      };

      rec.onend = () => {
        if (!isCurrent()) return;
        clearTimeout(this.worksTimer);
        const { command } = this;
        if (command?.unfinished.trim()) this.addToCommand(command, command.unfinished.trim());
        else if (command) this.waitForMore(command);
        // The end of a command can be the end of listening
        if (!isCurrent()) return;
        const lastedMs = Date.now() - sessionStartedAt;
        const baseDelay = this.options.baseRestartDelayMs ?? DEFAULT_BASE_RESTART_DELAY_MS;
        let delayMs = baseDelay;
        if (hasHeard || sessionError === 'no-speech' || (sessionError === undefined && lastedMs >= WORKS_MS)) {
          // Browsers end a recognition after a phrase or a while without one
          this.works();
          if (hasHeard || lastedMs >= 1_000) {
            this.beginRecognition(Ctor, gen);
            return;
          }
        } else {
          this.failures += 1;
          this.slowestFailureMs = Math.max(this.slowestFailureMs, lastedMs);
          if (this.failures >= FAILURES_TO_TELL) {
            this.problem = problemOf(sessionError);
            this.showState();
          }
          delayMs = Math.min(MAX_RESTART_DELAY_MS, baseDelay * 2 ** Math.min(this.failures - 1, 6));
        }
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null;
          this.beginRecognition(Ctor, gen);
        }, delayMs);
      };

      rec.start();
    } catch (err) {
      if (this.running && this.runGen === gen) this.failFatally(notStarted(err));
    }
  }

  private async captureVoiceCommand(Ctor: SpeechRecognitionCtor, gen: number): Promise<void> {
    const { takeCommand } = this.options;
    if (!this.running || this.capturing || this.runGen !== gen || !takeCommand) return;
    this.capturing = true;
    this.stopTimers();
    this.detachRecognition();
    playWakeChime();
    this.options.onStateChange('capturing');

    const resumeListening = (): void => {
      if (this.runGen !== gen) return;
      this.capturing = false;
      if (isHidden()) this.pause();
      else this.beginRecognition(Ctor, gen);
    };

    try {
      const stream = await this.openMicrophone();
      if (!this.running || this.runGen !== gen) {
        if (this.runGen === gen) this.capturing = false;
        for (const t of stream.getTracks()) t.stop();
        return;
      }
      await takeCommand(stream, () => {
        if (this.running && this.runGen === gen) this.options.onStateChange('transcribing');
      });
      resumeListening();
    } catch (err) {
      if (this.runGen !== gen) return;
      this.capturing = false;
      // Always release the Web Lock on fatal capture errors so wake-word is never permanently wedged across tabs
      if (this.running) this.failFatally(err instanceof Error ? err.message : String(err));
    }
  }

  private teardown(emitOff: boolean): void {
    this.runGen += 1;
    this.running = false;
    if (this.capturing) this.options.stopCommand?.();
    this.capturing = false;
    this.endCommand();
    this.stopTimers();
    if (this.visibilityListener) document.removeEventListener('visibilitychange', this.visibilityListener);
    this.visibilityListener = null;
    this.detachRecognition();
    this.letAnotherTabListen();
    if (emitOff) {
      this.options.onStateChange('off');
    }
  }

  stop(): void {
    this.teardown(true);
  }
}
