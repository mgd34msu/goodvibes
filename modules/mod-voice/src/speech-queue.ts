/**
 * What is to be read aloud, one sentence after the other. A few of them are made ahead of the one that is played, and what
 * a service sends in pieces is handed on piece by piece, so that a sentence begins before the whole of it is there.
 */
import { lastChars, type CallNewsItem } from '@goodvibes/contracts';
import type { SpokenSound } from './providers/speech-response.ts';
import { NoSpeechServiceError, NoVoiceError } from './providers/voices.ts';

/** So many sentences are made ahead of the one that is played: enough for no gap, and few for nothing after an interruption. */
const AHEAD = 3;
const AT_ONCE = 2;
/** So much of what was spoken last tells the language of the next sentence. */
const MESSAGE_CHARS = 2_000;

interface Sentence {
  readonly text: string;
  readonly stop: AbortController;
  /** The card or the message that it belongs to. */
  readonly of?: string | undefined;
  /** It broke off when it was read the first time, for this reason. */
  brokeOff?: unknown;
  isBegun?: boolean;
  /** What is there of it and was not handed over yet. */
  readonly sounds: SpokenSound[];
  isMade?: boolean;
  noVoiceFor?: string | undefined;
  /** It was handed over under this number. */
  n?: number;
}

export interface MakesSound {
  /** Reads a text aloud. What comes in pieces goes to `onPiece`, and then nothing is given back. */
  readonly make: (sentence: {
    readonly text: string;
    /** What was spoken up to its end. */
    readonly message: string;
    readonly signal: AbortSignal;
    readonly onPiece: (piece: SpokenSound) => void;
  }) => Promise<SpokenSound | undefined>;
  /** Tells the app, and gives the number that has. */
  readonly tell: (item: CallNewsItem) => number;
  /** Something was handed over, or there is nothing more to say. */
  readonly onChange: () => void;
}

export class Aloud {
  /** What was not handed over yet, in its order. */
  private waiting: Sentence[] = [];
  /** What the app was given last. */
  private given: { readonly n: number; readonly text: string }[] = [];
  private playedTo = 0;
  /** What was spoken before, which tells the language. */
  message = '';
  /** The speech service has failed. The app reads the rest. */
  private hasFailed = false;
  private isOver = false;

  constructor(private readonly how: MakesSound) {}

  add(texts: readonly string[], of?: string): void {
    this.waiting.push(...texts.map((text): Sentence => ({ text, of, stop: new AbortController(), sounds: [] })));
    this.goOn();
  }

  /** The app has played everything up to there. */
  played(n: number): void {
    if (n <= this.playedTo) return;
    this.playedTo = n;
    this.goOn();
  }

  /** The service may be tried again. */
  tryAgain(): void {
    this.hasFailed = false;
  }

  get isSpeaking(): boolean {
    return this.waiting.length > 0 || this.given.some(({ n }) => n > this.playedTo);
  }

  /** Whether the app was given anything to say since it fell silent last. */
  get hasBegun(): boolean {
    return this.given.length > 0;
  }

  /** What may just be coming out of the loudspeaker. */
  get heardNow(): string {
    return this.given.filter(({ n }) => n >= this.playedTo).map(({ text }) => text).join(' ');
  }

  /** Gives how many of them were still to be said. */
  drop(isIt: (of: string | undefined) => boolean): number {
    const { length } = this.waiting;
    for (const { of, stop } of this.waiting) if (isIt(of)) stop.abort(new Error('Nobody listens to it any more'));
    this.waiting = this.waiting.filter(({ of }) => !isIt(of));
    return length - this.waiting.length;
  }

  /** Nothing of all this is said any more. Gives what was heard of it when it was not the whole. */
  hush(): string | undefined {
    const heard = this.given.filter(({ n }) => n <= this.playedTo);
    const unheard = this.given.filter(({ n }) => n > this.playedTo);
    const isCut = unheard.length + this.waiting.length > 0;
    this.drop(() => true);
    for (const one of this.making) one.stop.abort(new Error('Nobody listens to it any more'));
    this.making.clear();
    this.given = [];
    this.playedTo = this.how.tell({ type: 'hush' });
    return isCut ? [...heard, ...unheard.slice(0, 1)].map(({ text }) => text).join(' ') : undefined;
  }

  end(): void {
    this.isOver = true;
    this.drop(() => true);
    for (const one of this.making) one.stop.abort(new Error('Nobody listens to it any more'));
    this.making.clear();
  }

  /** Those a service is at. Some of them were handed over already, as far as they are there. */
  private readonly making = new Set<Sentence>();

  private goOn(): void {
    if (this.isOver) return;
    const ahead = this.given.filter(({ n }) => n > this.playedTo).length;
    for (const one of this.waiting.slice(0, Math.max(0, AHEAD - ahead))) {
      if (one.isBegun) continue;
      // The one that is heard next has the service for itself until it can be heard
      if (this.making.size >= AT_ONCE || [...this.making].some(({ n, sounds }) => n === undefined && sounds.length === 0)) break;
      this.make(one);
    }
    // As long as one can still break off, and has to be said again, nothing comes after it
    while (this.waiting[0] && (this.waiting[0].isMade || this.waiting[0].sounds.length > 0) && ![...this.making].some(({ n }) => n !== undefined)) {
      this.handOver(this.waiting.shift()!);
    }
    this.how.onChange();
  }

  private handOver(one: Sentence): void {
    const [sound, ...more] = one.sounds.splice(0);
    const isUnfinished = more.length > 0 || !one.isMade;
    one.n = this.how.tell({ type: 'speech', text: one.text, sound, noVoiceFor: one.noVoiceFor, ...(isUnfinished ? { isUnfinished } : {}) });
    this.given = [...this.given, { n: one.n, text: one.text }].slice(-AHEAD * 2);
    for (const [i, piece] of more.entries()) this.how.tell({ type: 'more', of: one.n, sound: piece, isLast: one.isMade === true && i === more.length - 1 });
  }

  private make(one: Sentence): void {
    one.isBegun = true;
    this.message = lastChars(`${this.message} ${one.text}`.trimStart(), MESSAGE_CHARS);
    if (this.hasFailed) {
      one.isMade = true;
      return;
    }
    const { signal } = one.stop;
    this.making.add(one);
    void this.how.make({
      text: one.text,
      message: this.message,
      signal,
      onPiece: (piece) => {
        if (signal.aborted) return;
        if (one.n !== undefined) this.how.tell({ type: 'more', of: one.n, sound: piece, isLast: false });
        else if (one.sounds.push(piece) === 1) this.goOn();
      },
    }).then((sound) => {
      if (sound) one.sounds.push(sound);
    }, (err: unknown) => {
      if (signal.aborted) return;
      // It broke off in the middle, and nobody knows where: it is said once more
      if (one.n !== undefined || one.sounds.length > 0) {
        const again: Sentence = { text: one.text, of: one.of, stop: new AbortController(), sounds: [], brokeOff: one.brokeOff ?? err };
        if (one.n === undefined) this.waiting = this.waiting.map((other) => (other === one ? again : other));
        else this.waiting.unshift(again);
        if (one.brokeOff === undefined) return;
      }
      const why = one.brokeOff ?? err;
      if (why instanceof NoVoiceError) one.noVoiceFor = why.language;
      else if (!(why instanceof NoSpeechServiceError) && !this.hasFailed) {
        this.how.tell({ type: 'problem', of: 'speaking', text: why instanceof Error ? why.message : String(why) });
      }
      this.hasFailed ||= !(why instanceof NoVoiceError);
      one.sounds.length = 0;
    }).finally(() => {
      this.making.delete(one);
      if (signal.aborted) return;
      one.isMade = true;
      if (one.n !== undefined) this.how.tell({ type: 'more', of: one.n, isLast: true });
      this.goOn();
    });
  }
}
