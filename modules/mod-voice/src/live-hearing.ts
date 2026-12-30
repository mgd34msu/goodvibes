/**
 * What the person says in a call, when a server listens: the sound goes on to it as it comes, and it says when somebody
 * begins and stops to speak and what was said. Whether the thought is over is decided here.
 */
import { joinSpoken, unrefTimer, type CallSound, type TakenSound } from '@goodvibes/contracts';
import { PCM_RATE } from '@goodvibes/contracts/wav';
import type { SpeechPart } from './capture/recordings.ts';
import { pcmToWrite, type Ear, type Listener } from './hearing.ts';
import type { LiveEar, LiveHearingWanted } from './servers/realtime.ts';

export type OpensEar = (wanted: Pick<LiveHearingWanted, 'silenceMs' | 'onReady' | 'onSpeech' | 'onText' | 'onUnwritten' | 'onLost'>) => LiveEar;

/** So much from before the server noticed a voice belongs to what is said. */
const BEFORE_BYTES = PCM_RATE * 2 * 0.8;

export interface LiveListener extends Listener {
  readonly hears: (isSpeaking: boolean) => void;
  /** The beginning of what is said is there. */
  readonly isBegun: (utterance: number, text: string) => void;
  /** GoodVibes speaks, so what is heard may be its own voice. */
  readonly isSpeaking: () => boolean;
  /** The server is gone. */
  readonly onLost: (why: Error) => void;
}

export class LiveHearing implements Ear {
  private readonly ear: LiveEar;
  /** Of what the app sends. */
  private received = 0;
  private isSpeaking = false;
  /** Counted up with each thing the person says. */
  private index = 0;
  private isOpen = false;
  private isOverSpeech = false;
  private texts: (string | undefined)[] = [];
  /** The parts whose text is not there yet, in their order. */
  private awaited: number[] = [];
  private quietSince = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** The last sound, or all of it since somebody began to speak. */
  private sound: Buffer[] = [];
  private bytes = 0;

  constructor(
    open: OpensEar,
    silenceMs: number,
    private readonly language: string | undefined,
    private readonly writeDown: (sound: SpeechPart) => Promise<string>,
    /** The server that listens writes down too. */
    private readonly isWriter: boolean,
    private readonly listener: LiveListener,
  ) {
    this.ear = open({
      silenceMs,
      onReady: () => {},
      onSpeech: (isSpeaking) => (isSpeaking ? this.begins() : this.stops(silenceMs)),
      onText: (text, isWhole) => {
        if (!this.isWriter) return;
        if (isWhole) this.isWritten(this.awaited[0] ?? this.texts.length, text);
        else if (this.isOpen) this.listener.isBegun(this.index, joinSpoken([...this.known(), text]));
      },
      onUnwritten: (why) => {
        if (!this.isWriter || this.awaited[0] === undefined) return;
        this.listener.isLost(Buffer.concat(this.sound), why);
        this.isWritten(this.awaited[0], '');
      },
      onLost: (why) => this.listener.onLost(why),
    });
  }

  get isAtIt(): boolean {
    return this.isOpen;
  }

  take({ offset, dataBase64 }: CallSound): TakenSound {
    // It goes on somewhere in it when the app was not heard for a while
    if (offset > this.received && this.received > 0) return { received: this.received };
    const fresh = Buffer.from(dataBase64, 'base64').subarray(Math.max(0, this.received - offset));
    this.received = Math.max(this.received, offset) + fresh.length;
    if (fresh.length === 0) return { received: this.received };
    this.ear.push(fresh);
    this.sound.push(fresh);
    this.bytes += fresh.length;
    while (!this.isOpen && this.bytes - this.sound[0]!.length >= BEFORE_BYTES) this.bytes -= this.sound.shift()!.length;
    return { received: this.received };
  }

  takeWords(): boolean {
    return false;
  }

  private known(): string[] {
    return this.texts.filter((text) => text !== undefined);
  }

  private begins(): void {
    clearTimeout(this.timer);
    this.isSpeaking = true;
    if (!this.isOpen) {
      this.isOpen = true;
      this.index += 1;
      this.texts = [];
      this.awaited = [];
      this.isOverSpeech = this.listener.isSpeaking();
      this.listener.begins();
    } else {
      this.listener.goesOn();
    }
    this.listener.hears(true);
  }

  private stops(silenceMs: number): void {
    if (!this.isSpeaking) return;
    this.isSpeaking = false;
    this.quietSince = Date.now() - silenceMs;
    this.listener.hears(false);
    const part = this.texts.push(undefined) - 1;
    this.awaited.push(part);
    if (this.isWriter) return;
    const { index, language } = this;
    const sound = Buffer.concat(this.sound);
    this.sound = [];
    this.bytes = 0;
    pcmToWrite(sound, language, this.writeDown).then(
      (text) => { if (this.index === index) this.isWritten(part, text); },
      (err: unknown) => {
        if (this.index !== index) return;
        this.listener.isLost(sound, err);
        this.isWritten(part, '');
      },
    );
  }

  private isWritten(part: number, text: string): void {
    if (!this.isOpen) return;
    this.texts[part] = text;
    this.awaited = this.awaited.filter((one) => one !== part);
    if (this.isSpeaking || this.awaited.length > 0) return;
    const whole = joinSpoken(this.known());
    const isItself = this.isOverSpeech && this.listener.isItself(whole);
    if (!whole || isItself) {
      this.end();
      this.listener.isNothing(this.index, isItself);
      return;
    }
    const pause = this.listener.isUnderstood(this.index, whole);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.end();
      this.listener.isOver(this.index, whole);
    }, Math.max(0, this.quietSince + pause - Date.now()));
    unrefTimer(this.timer);
  }

  private end(): void {
    clearTimeout(this.timer);
    this.isOpen = false;
  }

  finish(isCutOff: boolean): Buffer | undefined {
    this.ear.close();
    if (!this.isOpen) return undefined;
    this.end();
    const text = joinSpoken(this.known());
    const sound = Buffer.concat(this.sound);
    if (isCutOff) return this.isOverSpeech || sound.length === 0 ? undefined : sound;
    const say = (whole: string): void => {
      if (whole && !(this.isOverSpeech && this.listener.isItself(whole))) this.listener.isOver(this.index, whole);
    };
    if (!this.isSpeaking && this.awaited.length === 0) say(text);
    // What the server hears isn't said by it any more
    else {
      pcmToWrite(sound, this.language, this.writeDown)
        .then((rest) => say(this.isWriter ? rest : joinSpoken([text, rest])))
        .catch((err: unknown) => this.listener.isLost(sound, err));
    }
    return undefined;
  }
}
