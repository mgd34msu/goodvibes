/**
 * What the person says in a call, when the app notices that somebody speaks. At each pause the sound is written down at
 * once, so that the text is there already when the thought turns out to be over.
 */
import { LONGEST_PART_MS, PART_MAY_END_MS, joinSpoken, unrefTimer, type CallSound, type TakenSound } from '@goodvibes/contracts';
import { PCM_RATE, wavHeader } from '@goodvibes/contracts/wav';
import { Loudness, SILENCE_RMS, samplesOf, type SpeechPart } from './capture/recordings.ts';

/** From this length on a part is not written down once more when the person goes on after a pause. */
const WHOLE_PART_MS = 15_000;

export const bytesOf = (ms: number): number => ms * (PCM_RATE / 1000) * 2;

export function loudnessOf(sound: Buffer): Loudness {
  const loudness = new Loudness(PCM_RATE);
  loudness.add(samplesOf(sound));
  return loudness;
}

/** Writes down plain sound. Some services write words where nobody has said any, so silence doesn't go to them. */
export async function pcmToWrite(
  sound: Buffer, language: string | undefined, writeDown: (sound: SpeechPart) => Promise<string>, signal = new AbortController().signal,
): Promise<string> {
  return loudnessOf(sound).loudest < SILENCE_RMS ? '' : writeDown({
    audioBase64: Buffer.concat([wavHeader(sound.length, PCM_RATE), sound]).toString('base64'),
    mimeType: 'audio/wav',
    language,
    signal,
  });
}

/** What hears for a call. */
export interface Ear {
  /** Somebody speaks right now. */
  readonly isAtIt: boolean;
  take(sound: CallSound): TakenSound;
  /** The app has understood it itself. False when there was one of this number already. */
  takeWords(index: number): boolean;
  /**
   * Hears nothing more. @param isCutOff nothing was heard of the app any more: what was being said is given back then,
   * else it still becomes a thought.
   */
  finish(isCutOff: boolean): Buffer | undefined;
}

/** What a call makes of what it hears. */
export interface Listener {
  /** Somebody speaks, perhaps. */
  readonly begins: () => void;
  /** GoodVibes' own voice out of the loudspeaker. */
  readonly isItself: (text: string) => boolean;
  /** This is what was said up to now. Gives how long it has to be quiet for the thought to be over. */
  readonly isUnderstood: (utterance: number, text: string) => number;
  /** That was only a pause. */
  readonly goesOn: () => void;
  readonly isOver: (utterance: number, text: string) => void;
  /** Nobody spoke, or only GoodVibes itself. */
  readonly isNothing: (utterance: number, isItself: boolean) => void;
  /** It could not be written down. */
  readonly isLost: (sound: Buffer, err: unknown) => void;
}

/** One try to write down what was said up to a pause. */
interface Trial {
  readonly upTo: number;
  readonly text: Promise<string>;
  readonly stop: AbortController;
  /** The text, once it is there. */
  known?: string | undefined;
  timer?: ReturnType<typeof setTimeout> | undefined;
}

export interface HeardBy {
  /** It may be GoodVibes' own voice. */
  readonly isOverSpeech: boolean;
  readonly write: (sound: Buffer, signal: AbortSignal | undefined) => Promise<string>;
  /** What was said up to a pause, when that comes in another way than by `write`. `from` is where the sound begins in the whole. */
  readonly inPause?: ((sound: Buffer, from: number, signal: AbortSignal) => Promise<string>) | undefined;
  readonly listener: Listener;
}

/** One thing the person says, from the first word to the pause after the last one. */
export class Utterance {
  /** The sound of it, as plain numbers. */
  private readonly sound: Buffer[] = [];
  bytes = 0;
  /** The texts of its parts that aren't written down again, and where the one after them begins. */
  private readonly texts: Promise<string>[] = [];
  private from = 0;
  private trial: Trial | undefined;
  /** It was over there. */
  endedAt: number | undefined;

  constructor(readonly index: number, private readonly by: HeardBy) {}

  get isQuiet(): boolean {
    return this.trial !== undefined;
  }

  add(sound: Buffer): void {
    this.sound.push(sound);
    this.bytes += sound.length;
  }

  after(at: number): Buffer {
    return Buffer.concat(this.sound).subarray(at);
  }

  private written(text: Promise<string>): Promise<string> {
    // Whoever waits for it hears of the error
    text.catch(() => {});
    return text;
  }

  /** Some speech services take no more than a minute at once. */
  cutLong(): void {
    while (this.bytes - this.from >= bytesOf(LONGEST_PART_MS)) {
      const sound = this.after(this.from);
      const length = bytesOf(loudnessOf(sound).quietest(PART_MAY_END_MS / 100, LONGEST_PART_MS / 100) * 100);
      this.texts.push(this.written(this.by.write(sound.subarray(0, length), undefined)));
      this.from += length;
    }
  }

  /** It was only a pause. */
  goesOn(): void {
    const { trial } = this;
    if (!trial) return;
    this.by.listener.goesOn();
    this.trial = undefined;
    clearTimeout(trial.timer);
    if (trial.upTo - this.from >= bytesOf(WHOLE_PART_MS)) {
      this.texts.push(trial.text);
      this.from = trial.upTo;
    } else {
      trial.stop.abort(new Error('The person goes on'));
    }
  }

  /** Nobody speaks since then. */
  pauses(since: number): void {
    const { by, from, index } = this;
    const { listener } = by;
    const stop = new AbortController();
    const sound = this.after(from);
    const text = by.inPause ? by.inPause(sound, from, stop.signal) : by.write(sound, stop.signal);
    const trial: Trial = { upTo: this.bytes, stop, text: this.written(text) };
    this.trial = trial;
    const isStillIt = (): boolean => this.trial === trial && this.endedAt === undefined;
    void Promise.all([...this.texts, trial.text]).then((texts) => {
      if (!isStillIt()) return;
      const whole = joinSpoken(texts);
      const isItself = by.isOverSpeech && listener.isItself(whole);
      if (!whole || isItself) {
        this.end();
        listener.isNothing(index, isItself);
        return;
      }
      trial.known = whole;
      const pause = listener.isUnderstood(index, whole);
      trial.timer = setTimeout(() => {
        if (!isStillIt()) return;
        this.end();
        listener.isOver(index, whole);
      }, Math.max(0, since + pause - Date.now()));
      unrefTimer(trial.timer);
    }, (err: unknown) => {
      if (!isStillIt()) return;
      this.end();
      listener.isLost(this.after(0), err);
      listener.isNothing(index, false);
    });
  }

  private end(): void {
    clearTimeout(this.trial?.timer);
    this.endedAt = this.trial?.upTo ?? this.bytes;
  }

  /** Nothing more of it comes, so nothing is waited for. */
  finish(): void {
    const { trial, by: { isOverSpeech, listener, write } } = this;
    this.end();
    if (trial?.known !== undefined) {
      listener.isOver(this.index, trial.known);
      return;
    }
    trial?.stop.abort(new Error('Nothing more comes'));
    this.cutLong();
    void Promise.all([...this.texts, write(this.after(this.from), undefined)]).then((texts) => {
      const text = joinSpoken(texts);
      if (text && !(isOverSpeech && listener.isItself(text))) listener.isOver(this.index, text);
    }).catch((err: unknown) => listener.isLost(this.after(0), err));
  }

  /** It doesn't become a thought. Gives its sound, unless it may be GoodVibes' own voice. */
  takeBack(): Buffer | undefined {
    this.trial?.stop.abort(new Error('The call has ended'));
    this.end();
    return this.by.isOverSpeech || this.bytes === 0 ? undefined : this.after(0);
  }
}

export class Hearing implements Ear {
  private utterance: Utterance | undefined;

  constructor(
    private readonly language: string | undefined,
    private readonly writeDown: (sound: SpeechPart) => Promise<string>,
    private readonly listener: Listener,
  ) {}

  private begin(index: number, isOverSpeech: boolean): Utterance {
    const { language, writeDown, listener } = this;
    const one = new Utterance(index, { isOverSpeech, write: (sound, signal) => pcmToWrite(sound, language, writeDown, signal), listener });
    this.utterance = one;
    return one;
  }

  get isAtIt(): boolean {
    return this.utterance !== undefined && this.utterance.endedAt === undefined;
  }

  take({ utterance: index, offset, dataBase64, quietMs, isOverSpeech }: CallSound): TakenSound {
    const before = this.utterance;
    // One that was over before, sent once more
    if (before && index < before.index) return { received: offset, endedAt: offset };
    let one = before;
    if (one?.index !== index) {
      if (offset > 0) return { received: 0 };
      if (one && one.endedAt === undefined) one.finish();
      this.listener.begins();
      one = this.begin(index, isOverSpeech === true);
    }
    if (one.endedAt !== undefined) return { received: one.endedAt, endedAt: one.endedAt };
    if (offset > one.bytes) return { received: one.bytes };
    const fresh = Buffer.from(dataBase64, 'base64').subarray(one.bytes - offset);
    if (fresh.length > 0) {
      one.goesOn();
      one.add(fresh);
      one.cutLong();
    }
    if (quietMs !== undefined && !one.isQuiet) one.pauses(Date.now() - quietMs);
    return { received: one.bytes };
  }

  takeWords(index: number): boolean {
    if (this.utterance && index <= this.utterance.index) return false;
    this.begin(index, false).endedAt = 0;
    return true;
  }

  finish(isCutOff: boolean): Buffer | undefined {
    const one = this.utterance;
    if (!one || one.endedAt !== undefined) return undefined;
    if (isCutOff) return one.takeBack();
    one.finish();
    return undefined;
  }
}
