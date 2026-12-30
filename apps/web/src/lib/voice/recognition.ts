/** The speech recognition of a browser, which hears for as long as it takes. */

interface RecognitionEvent {
  readonly results: ArrayLike<ArrayLike<{ readonly transcript: string }> & { readonly isFinal: boolean }>;
}

type RecognitionConstructor = new () => {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onaudiostart: (() => void) | null;
  onresult: ((event: RecognitionEvent) => void) | null;
  onerror: ((event: { readonly error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
};

/** Browsers end a recognition after some minutes. This one is ended before, right after a phrase. */
const FRESH_MS = 4 * 60_000;
/** One that ends so often without having heard anything for a second has no service behind it. */
const EMPTY_STARTS = 5;

function recognitionOfBrowser(): RecognitionConstructor | undefined {
  const found: unknown = Reflect.get(window, 'SpeechRecognition') ?? Reflect.get(window, 'webkitSpeechRecognition');
  return typeof found === 'function' ? found as RecognitionConstructor : undefined;
}

export const hasRecognition = (): boolean => recognitionOfBrowser() !== undefined;

/** There the speech recognition ends at each pause, and what is said until the next one has begun is lost. */
export const onAndroid = (): boolean => typeof navigator !== 'undefined' && /Android/.test(navigator.userAgent);

export interface RecognitionUse {
  /** What the person speaks, such as "de-DE". */
  readonly language: string;
  /** What was said last still comes after it. */
  readonly stop: AbortSignal;
  /** The microphone is open. */
  readonly onSound: () => void;
  /** A phrase that is complete. */
  readonly onPhrase: (text: string) => void;
  /** Heard, and not a complete phrase yet. Empty once it is one. */
  readonly onUnfinished?: ((text: string) => void) | undefined;
}

/**
 * `stopped`: by `stop`. `needed`: the browser needs it for something else. `broken`: it can't do it, or has not begun
 * again after a pause, for the reason in `why`. `absent`: there is none, or none with a service behind it.
 */
export type RecognitionEnd = { readonly is: 'stopped' | 'needed' | 'absent' } | { readonly is: 'broken'; readonly why: unknown };

export function recognize({ language, stop, onSound, onPhrase, onUnfinished }: RecognitionUse): Promise<RecognitionEnd> {
  const Recognition = recognitionOfBrowser();
  if (!Recognition) return Promise.resolve({ is: 'absent' });
  const isAndroid = onAndroid();
  return new Promise((resolve) => {
    let emptyStarts = 0;
    let hasSound = false;
    let isOver = false;
    let recognition: InstanceType<RecognitionConstructor> | undefined;
    let unfinished = '';

    const say = (text: string): void => { if (text.trim()) onPhrase(text.trim()); };
    const sayRest = (): void => {
      const rest = unfinished;
      unfinished = '';
      say(rest);
    };
    const finish = (end: RecognitionEnd): void => {
      if (isOver) return;
      isOver = true;
      sayRest();
      if (recognition) Object.assign(recognition, { onaudiostart: null, onresult: null, onerror: null, onend: null });
      resolve(end);
    };
    const begin = (): void => {
      const one = new Recognition();
      const begunAt = Date.now();
      let taken = 0;
      let hasEnded = false;
      one.lang = language;
      one.continuous = !isAndroid;
      one.interimResults = !isAndroid || onUnfinished !== undefined;
      // `start` comes before the microphone is open
      const hears = one.onaudiostart = () => {
        if (hasSound || stop.aborted) return;
        hasSound = true;
        onSound();
      };
      one.onresult = ({ results }) => {
        hears();
        emptyStarts = 0;
        unfinished = '';
        for (let i = taken; i < results.length; i += 1) {
          const result = results[i];
          const text = result?.[0]?.transcript ?? '';
          if (result?.isFinal && i === taken) {
            taken += 1;
            say(text);
          } else {
            unfinished += text;
          }
        }
        onUnfinished?.(unfinished.trim());
        if (!hasEnded && taken === results.length && Date.now() - begunAt > FRESH_MS) {
          hasEnded = true;
          one.stop();
        }
      };
      one.onerror = ({ error }) => {
        if (error === 'no-speech' || (stop.aborted && error === 'aborted')) return;
        // Not every browser that offers speech recognition has a service behind it. When it is the microphone that is
        // missing, the recorder says so.
        finish({ is: error === 'aborted' ? 'needed' : stop.aborted ? 'stopped' : 'absent' });
      };
      one.onend = () => {
        if (recognition !== one) return;
        if (stop.aborted) {
          finish({ is: 'stopped' });
          return;
        }
        sayRest();
        if (Date.now() - begunAt < 1_000) emptyStarts += 1;
        if (emptyStarts >= EMPTY_STARTS) finish({ is: 'absent' });
        else again();
      };
      recognition = one;
      one.start();
    };
    const again = (): void => {
      try {
        begin();
      } catch (why) {
        finish({ is: 'broken', why });
      }
    };
    stop.addEventListener('abort', () => {
      try { recognition?.stop(); } catch { finish({ is: 'stopped' }); }
    }, { once: true });
    again();
  });
}
