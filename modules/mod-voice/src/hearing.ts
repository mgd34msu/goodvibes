/**
 * What the person says in a call, when the app notices that somebody speaks. At each pause the sound is written down at
 * once, so that the text is there already when the thought turns out to be over.
 */
import { LONGEST_PART_MS, PART_MAY_END_MS, joinSpoken, unrefTimer, type CallSound, type TakenSound } from '@goodvibes/contracts';
import { PCM_RATE, wavHeader } from '@goodvibes/contracts/wav';
import { Loudness, SILENCE_RMS, samplesOf, type SpeechPart } from './capture/recordings.ts';

/** From this length on a part is not written down once more when the person goes on after a pause. */
const WHOLE_PART_MS = 15_000;

const bytesOf = (ms: number): number => ms * (PCM_RATE / 1000) * 2;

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
  timer?: ReturnType<typeof setTimeout> | undefined;
}

/** One thing the person says, from the first word to the pause after the last one. */
interface Utterance {
  readonly index: number;
  readonly isOverSpeech: boolean;
  readonly sound: Buffer[];
  bytes: number;
  /** The texts of its parts that aren't written down again, and where the one after them begins. */
  readonly texts: Promise<string>[];
  from: number;
  trial?: Trial | undefined;
  /** It was over there. */
  endedAt?: number | undefined;
}

export class Hearing implements Ear {
  private utterance: Utterance | undefined;

  constructor(
    private readonly language: string | undefined,
    private readonly writeDown: (sound: SpeechPart) => Promise<string>,
    private readonly listener: Listener,
  ) {}

  get isAtIt(): boolean {
    return this.utterance !== undefined && this.utterance.endedAt === undefined;
  }

  take({ utterance: index, offset, dataBase64, quietMs, isOverSpeech }: CallSound): TakenSound {
    const before = this.utterance;
    // One that was over before, sent once more
    if (before && index < before.index) return { received: offset, endedAt: offset };
    if (before?.index !== index) {
      if (offset > 0) return { received: 0 };
      if (before && before.endedAt === undefined) this.finishNow(before);
      this.listener.begins();
      this.utterance = { index, sound: [], bytes: 0, texts: [], from: 0, isOverSpeech: isOverSpeech === true };
    }
    const one = this.utterance!;
    if (one.endedAt !== undefined) return { received: one.endedAt, endedAt: one.endedAt };
    if (offset > one.bytes) return { received: one.bytes };
    const fresh = Buffer.from(dataBase64, 'base64').subarray(one.bytes - offset);
    if (fresh.length > 0) {
      this.goesOn(one);
      one.sound.push(fresh);
      one.bytes += fresh.length;
      this.cutLong(one);
    }
    if (quietMs !== undefined && !one.trial) this.isQuiet(one, Date.now() - quietMs);
    return { received: one.bytes };
  }

  takeWords(index: number): boolean {
    if (this.utterance && index <= this.utterance.index) return false;
    this.utterance = { index, sound: [], bytes: 0, texts: [], from: 0, isOverSpeech: false, endedAt: 0 };
    return true;
  }

  private textOf(one: Utterance, upTo: number, signal = new AbortController().signal): Promise<string> {
    const text = pcmToWrite(Buffer.concat(one.sound).subarray(one.from, upTo), this.language, this.writeDown, signal);
    // Whoever waits for it hears of the error
    text.catch(() => {});
    return text;
  }

  /** Some speech services take no more than a minute at once. */
  private cutLong(one: Utterance): void {
    if (one.bytes - one.from < bytesOf(LONGEST_PART_MS)) return;
    const loudness = loudnessOf(Buffer.concat(one.sound).subarray(one.from));
    const upTo = one.from + bytesOf(loudness.quietest(PART_MAY_END_MS / 100, LONGEST_PART_MS / 100) * 100);
    one.texts.push(this.textOf(one, upTo));
    one.from = upTo;
  }

  /** It was only a pause. */
  private goesOn(one: Utterance): void {
    const { trial } = one;
    if (!trial) return;
    this.listener.goesOn();
    one.trial = undefined;
    clearTimeout(trial.timer);
    if (trial.upTo - one.from >= bytesOf(WHOLE_PART_MS)) {
      one.texts.push(trial.text);
      one.from = trial.upTo;
    } else {
      trial.stop.abort(new Error('The person goes on'));
    }
  }

  private isQuiet(one: Utterance, since: number): void {
    const stop = new AbortController();
    const trial: Trial = { upTo: one.bytes, stop, text: this.textOf(one, one.bytes, stop.signal) };
    one.trial = trial;
    const isStillIt = (): boolean => one.trial === trial && one.endedAt === undefined;
    void Promise.all([...one.texts, trial.text]).then((texts) => {
      if (!isStillIt()) return;
      const text = joinSpoken(texts);
      const isItself = one.isOverSpeech && this.listener.isItself(text);
      if (!text || isItself) {
        this.end(one);
        this.listener.isNothing(one.index, isItself);
        return;
      }
      const pause = this.listener.isUnderstood(one.index, text);
      trial.timer = setTimeout(() => {
        if (!isStillIt()) return;
        this.end(one);
        this.listener.isOver(one.index, text);
      }, Math.max(0, since + pause - Date.now()));
      unrefTimer(trial.timer);
    }, (err: unknown) => {
      if (!isStillIt()) return;
      this.end(one);
      this.listener.isLost(Buffer.concat(one.sound), err);
      this.listener.isNothing(one.index, false);
    });
  }

  private end(one: Utterance): void {
    clearTimeout(one.trial?.timer);
    one.endedAt = one.trial?.upTo ?? one.bytes;
  }

  /** Nothing more of it comes, so nothing is waited for. */
  private finishNow(one: Utterance): void {
    one.trial?.stop.abort(new Error('Nothing more comes'));
    clearTimeout(one.trial?.timer);
    one.trial = undefined;
    this.end(one);
    void Promise.all([...one.texts, this.textOf(one, one.bytes)]).then((texts) => {
      const text = joinSpoken(texts);
      if (text && !(one.isOverSpeech && this.listener.isItself(text))) this.listener.isOver(one.index, text);
    }).catch((err: unknown) => this.listener.isLost(Buffer.concat(one.sound), err));
  }

  finish(isCutOff: boolean): Buffer | undefined {
    const one = this.utterance;
    if (!one || one.endedAt !== undefined) return undefined;
    if (!isCutOff) {
      this.finishNow(one);
      return undefined;
    }
    one.trial?.stop.abort(new Error('The call has ended'));
    this.end(one);
    return one.isOverSpeech ? undefined : Buffer.concat(one.sound);
  }
}
