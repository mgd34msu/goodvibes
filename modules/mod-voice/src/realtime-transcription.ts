/**
 * What the person says in a call, when a server listens: the sound goes on to it as it comes, and it says when somebody
 * begins and stops to speak and what was said. Whether the thought is over is decided here.
 */
import { LONGEST_PART_MS, joinSpoken, unrefTimer, type CallSound, type TakenSound } from '@goodvibes/contracts';
import { PCM_RATE } from '@goodvibes/contracts/wav';
import type { SpeechPart } from './capture/recordings.ts';
import { Utterance, bytesOf, pcmToWrite, type Ear, type Listener } from './speech-capture.ts';
import type { LiveEar, LiveHearingWanted } from './servers/realtime.ts';

export type OpensEar = (wanted: Pick<LiveHearingWanted, 'silenceMs' | 'onSpeech' | 'onText' | 'onUnwritten' | 'onLost'>) => LiveEar;

type WritesDown = (sound: SpeechPart) => Promise<string>;

/** A server that listens. */
export interface ServerEar {
  readonly open: OpensEar;
  /** It writes down too what it hears. */
  readonly writesDown: boolean;
  /** Has it write down a sound that it is given as a whole, where it can do that. */
  readonly writeWhole?: WritesDown | undefined;
}

/** So much from before the server noticed a voice belongs to what is said. */
const BEFORE_BYTES = PCM_RATE * 2 * 0.8;

export interface LiveListener extends Listener {
  readonly hears: (isSpeaking: boolean) => void;
  /** The beginning of what is said is there. */
  readonly isBegun: (utterance: number, text: string) => void;
  /** So long it has to be quiet after this text for the thought to be over. */
  readonly pauseAfter: (text: string) => number;
  /** GoodVibes speaks, so what is heard may be its own voice. */
  readonly isSpeaking: () => boolean;
  /** The server is gone. */
  readonly onLost: (why: Error) => void;
}

/** What the server writes down itself: from one time somebody began to speak to the next time they stopped. */
class Piece {
  private readonly comes = Promise.withResolvers<string>();
  isAwaited = true;
  /** The text, once it is there. */
  known: string | undefined;

  /** @param at where in the sound of all that is being said it ends */
  constructor(readonly at: number, readonly id: string | undefined) {
    this.comes.promise.catch(() => {});
  }

  get text(): Promise<string> {
    return this.comes.promise;
  }

  isWritten(text: string): void {
    this.isAwaited = false;
    this.known = text;
    this.comes.resolve(text);
  }

  isLost(why: Error): void {
    this.isAwaited = false;
    this.comes.reject(why);
  }
}

/** What comes of it in this time. Nothing when it takes longer or fails. */
function within(text: Promise<string>, ms: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), Math.max(0, ms));
    unrefTimer(timer);
    text.catch(() => undefined).then((one) => {
      clearTimeout(timer);
      resolve(one);
    }, () => {});
  });
}

export class LiveHearing implements Ear {
  private readonly ear: LiveEar;
  /** Of what the app sends. */
  private received = 0;
  private isSpeaking = false;
  /** Counted up with each thing the person says. */
  private index = 0;
  private utterance: Utterance | undefined;
  /** The last sound from before somebody speaks. */
  private recent: Buffer = Buffer.alloc(0);
  private pieces: Piece[] = [];
  private quietSince = 0;

  constructor(
    private readonly server: ServerEar,
    silenceMs: number,
    private readonly language: string | undefined,
    private readonly writeDown: WritesDown,
    private readonly listener: LiveListener,
  ) {
    this.ear = server.open({
      silenceMs,
      onSpeech: (isSpeaking, id) => (isSpeaking ? this.begins() : this.stops(silenceMs, id)),
      onText: (text, isWhole, id) => {
        if (!server.writesDown || !this.isAtIt) return;
        if (isWhole) this.awaited(id)?.isWritten(text);
        // The first piece as a whole is all that was said
        if (isWhole && this.pieces.length < 2) return;
        listener.isBegun(this.index, joinSpoken([...this.pieces.flatMap(({ known }) => known ?? []), isWhole ? '' : text]));
      },
      onUnwritten: (why, id) => this.awaited(id)?.isLost(why),
      onLost: (why) => listener.onLost(why),
    });
  }

  /** The texts come in their order where the server doesn't say which one it is. */
  private awaited(id: string | undefined): Piece | undefined {
    return this.pieces.find((piece) => piece.isAwaited && (id === undefined || piece.id === undefined || piece.id === id));
  }

  get isAtIt(): boolean {
    return this.utterance !== undefined && this.utterance.endedAt === undefined;
  }

  /** What is being said. What came after one that is over belongs to the next one. */
  private current(): Utterance | undefined {
    const { utterance } = this;
    if (utterance?.endedAt === undefined) return utterance;
    this.recent = utterance.after(utterance.endedAt);
    this.utterance = undefined;
    return undefined;
  }

  take({ offset, dataBase64 }: CallSound): TakenSound {
    // It goes on somewhere in it when the app was not heard for a while
    if (offset > this.received && this.received > 0) return { received: this.received };
    const fresh = Buffer.from(dataBase64, 'base64').subarray(Math.max(0, this.received - offset));
    this.received = Math.max(this.received, offset) + fresh.length;
    if (fresh.length === 0) return { received: this.received };
    this.ear.push(fresh);
    const current = this.current();
    if (current) {
      current.add(fresh);
      if (!this.server.writesDown) current.cutLong();
    } else {
      this.recent = Buffer.concat([this.recent, fresh]).subarray(-BEFORE_BYTES);
    }
    return { received: this.received };
  }

  takeWords(): boolean {
    return false;
  }

  private begins(): void {
    this.isSpeaking = true;
    const { listener } = this;
    const current = this.current();
    if (current) current.goesOn();
    else {
      this.index += 1;
      this.pieces = [];
      const isOverSpeech = listener.isSpeaking();
      listener.begins();
      this.utterance = new Utterance(this.index, {
        isOverSpeech,
        write: (sound, signal) => pcmToWrite(sound, this.language, this.writeDown, signal),
        inPause: this.server.writesDown ? (sound, from, signal) => this.fromServer(sound, from, signal) : undefined,
        listener,
      });
      this.utterance.add(this.recent.subarray(-BEFORE_BYTES));
    }
    listener.hears(true);
  }

  private stops(silenceMs: number, id: string | undefined): void {
    if (!this.isSpeaking) return;
    this.isSpeaking = false;
    this.quietSince = Date.now() - silenceMs;
    this.listener.hears(false);
    const current = this.current();
    if (!current) return;
    if (this.server.writesDown) this.pieces.push(new Piece(current.bytes, id));
    current.pauses(this.quietSince);
  }

  /**
   * What the server has written down itself, of a part that begins `from` there. In more than one piece the words around a
   * short gap are often wrong, so it writes down the whole once more. Many servers do that only when they are done with the
   * piece, so it may take as long again, beside the time it has to be quiet anyway. After that the pieces are good enough.
   */
  private async fromServer(sound: Buffer, from: number, signal: AbortSignal): Promise<string> {
    const { language, listener, quietSince, server: { writeWhole } } = this;
    const begun = Date.now();
    const pieces = this.pieces.filter(({ at }) => at > from).map(({ text }) => text);
    const whole = writeWhole && pieces.length > 1 && sound.length <= bytesOf(LONGEST_PART_MS) ? pcmToWrite(sound, language, writeWhole, signal) : undefined;
    whole?.catch(() => {});
    try {
      const joined = joinSpoken(await Promise.all(pieces));
      if (!whole) return joined;
      const took = Date.now() - begun;
      return await within(whole, quietSince + listener.pauseAfter(joined) - begun + took) || joined;
    } catch (why) {
      const again = (): Promise<string> => pcmToWrite(sound, language, this.writeDown, signal);
      return (whole?.catch(again) ?? again()).catch(() => { throw why; });
    }
  }

  finish(isCutOff: boolean): Buffer | undefined {
    this.ear.close();
    const current = this.current();
    if (current && isCutOff) return current.takeBack();
    current?.finish();
    // What the server has heard isn't said by it any more
    for (const piece of this.pieces) piece.isLost(new Error('The server that listened is gone'));
    return undefined;
  }
}
