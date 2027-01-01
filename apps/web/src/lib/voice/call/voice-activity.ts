/** Notices in a call when somebody begins and stops to speak, by the voice itself, or by the loudness where that can't be calculated. */
import { FRAME, type VoiceDetector } from './voice-detector.ts';

/** So long is a frame of sound. */
export const FRAME_MS = FRAME / 16;
/** How sure it has to be that somebody speaks, and that they still do. */
const BEGINS_FROM = 0.5;
const GOES_ON_FROM = 0.35;
/** So many frames in a row begin something. More while GoodVibes speaks, because its own voice may come back. */
const BEGINS_AFTER = 3;
const BEGINS_AFTER_OVER_SPEECH = 5;
/** Whoever speaks over GoodVibes' voice has to be so much louder than what of it comes back. */
const LOUDER_THAN_OWN = 1.4;
/** The loudness of the last seconds tells how loud the room is by itself. */
const REMEMBERED = 4_000 / FRAME_MS;

const levelOf = (frame: Float32Array): number => Math.sqrt(frame.reduce((sum, one) => sum + one * one, 0) / frame.length);

export interface Heard {
  readonly isVoice: boolean;
  /** Somebody has just begun to speak. */
  readonly begins: boolean;
  /** Nobody has spoken for so long. */
  readonly quietMs: number;
  /** How loud it is, from 0 to 1. */
  readonly level: number;
}

export class Ears {
  private readonly levels: number[] = [];
  private loudest = 0;
  /** So loud its own voice came back out of the loudspeaker. */
  private own = 0;
  private most = 0;
  private inRow = 0;
  private quiet = 0;
  private isVoice = false;

  /** @param detector missing where the loudness has to tell */
  constructor(private readonly detector: VoiceDetector | undefined) {}

  /** Nothing of what was heard before counts any more. */
  forget(): void {
    this.detector?.forget();
    this.levels.length = 0;
    this.loudest = this.inRow = this.quiet = 0;
    this.isVoice = false;
  }

  /** What has just been heard was its own voice. */
  wasOwnVoice(): void {
    this.own = Math.max(this.own, this.most);
  }

  private byLoudness(level: number, isOverSpeech: boolean): boolean {
    this.levels.push(level);
    if (this.levels.length > REMEMBERED) this.levels.shift();
    const room = [...this.levels].sort((a, b) => a - b)[Math.floor(this.levels.length / 10)] ?? 0;
    this.loudest = this.isVoice ? Math.max(this.loudest, level) : 0;
    if (this.isVoice) return level > Math.max(0.006, room * 1.8, this.loudest * 0.08);
    return level > Math.max(isOverSpeech ? 0.03 : 0.01, room * 3);
  }

  next(frame: Float32Array, isOverSpeech: boolean): Heard {
    const level = levelOf(frame);
    const isLikeVoice = this.detector
      ? this.detector.next(frame) >= (this.isVoice ? GOES_ON_FROM : BEGINS_FROM)
      : this.byLoudness(level, isOverSpeech);
    const isTooSoft = isOverSpeech && !this.isVoice && level < this.own * LOUDER_THAN_OWN;
    this.inRow = isLikeVoice && !isTooSoft ? this.inRow + 1 : 0;
    this.quiet = isLikeVoice ? 0 : this.quiet + 1;
    const begins = !this.isVoice && this.inRow >= (isOverSpeech ? BEGINS_AFTER_OVER_SPEECH : BEGINS_AFTER);
    if (this.inRow === 1 && !this.isVoice) this.most = 0;
    if (isLikeVoice) this.most = Math.max(this.most, level);
    if (begins) this.isVoice = true;
    // A single frame between two words says nothing
    else if (this.isVoice && this.quiet >= 2) this.isVoice = false;
    return { isVoice: this.isVoice, begins, quietMs: this.quiet * FRAME_MS, level };
  }
}
