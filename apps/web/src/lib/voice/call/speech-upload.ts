/**
 * What the person says in a call, on its way to the service while they speak. The pieces don't wait for each other, and
 * what got lost on the way goes again.
 */
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { SPOKEN_CALLS, type CallSound, type TakenSound } from '@goodvibes/contracts/spoken-calls';
import { blobAsBase64 } from '../../file-bytes.ts';
import { callUntilAnswered } from '../recording.ts';
import { FRAME } from './voice-detector.ts';

const FRAME_BYTES = FRAME * 2;
/** With this much on the way without an answer the line may be gone, and what comes then goes as one piece. */
const MOST_ON_THE_WAY = 24;
/** Of the sound goes into one call at most. */
const PIECE_BYTES = 1000 * FRAME_BYTES;

export interface SpeechWay {
  readonly client: GoodVibesClient;
  readonly callId: string;
  /** So many frames are worth a call. */
  readonly pieceFrames: number;
  /** It never ends, so what has arrived is forgotten. */
  readonly isEndless?: boolean | undefined;
  /** The service took the thought for over at this place. What was said after it is the next one. */
  readonly onEnded: (at: number) => void;
  readonly onError: (err: unknown) => void;
}

export class SentSpeech {
  private frames: Int16Array<ArrayBuffer>[] = [];
  /** What stood before them has arrived and is forgotten. */
  private forgotten = 0;
  private sent = 0;
  private onTheWay = 0;
  private received = 0;
  private isMissing = false;
  /** Nobody speaks any more since then. */
  private quietSince: number | undefined;
  private isQuietTold = false;
  private isOver = false;
  /** Counts the services this went to: a restarted one gets all of it again. */
  private round = 0;
  private wake: (() => void) | undefined;

  /** @param isOverSpeech it may be GoodVibes' own voice */
  constructor(readonly index: number, readonly isOverSpeech: boolean, private readonly way: SpeechWay) {}

  private get bytes(): number {
    return this.forgotten + this.frames.length * FRAME_BYTES;
  }

  private get isWorthIt(): boolean {
    return this.bytes - this.sent >= this.way.pieceFrames * FRAME_BYTES;
  }

  get isQuiet(): boolean {
    return this.quietSince !== undefined;
  }

  /** So much of it has gone out. While nobody speaks that is all up to the last word and the silence after it. */
  get told(): number {
    return this.sent;
  }

  add(frame: Int16Array<ArrayBuffer>): void {
    if (this.isOver) return;
    this.frames.push(frame);
    // While nobody speaks nothing goes out. When it goes on, all of it does
    if (!this.isQuiet && this.isWorthIt) this.send();
  }

  /** Nobody has spoken for so long. It is told at once, and once. */
  quiet(ms: number): void {
    if (this.isQuiet || this.isOver) return;
    this.quietSince = performance.now() - ms;
    this.isQuietTold = false;
    this.send();
  }

  goesOn(): void {
    this.quietSince = undefined;
  }

  /** What stands after a place in it. */
  after(at: number): Int16Array<ArrayBuffer>[] {
    return this.frames.slice(Math.max(0, Math.floor((at - this.forgotten) / FRAME_BYTES)));
  }

  /** The service was restarted and knows nothing of it. */
  again(): void {
    this.round += 1;
    this.sent = this.received = this.forgotten;
    this.onTheWay = 0;
    this.isMissing = this.isQuietTold = false;
    this.send();
  }

  /** Nothing more of it goes out. */
  end(): void {
    this.isOver = true;
    this.wake?.();
  }

  /** Resolves when all that was said has arrived. */
  async arrived(): Promise<void> {
    if (!this.isQuiet) this.send();
    while (this.onTheWay > 0 && !this.isOver) await new Promise<void>((resolve) => { this.wake = resolve; });
  }

  private send(): void {
    if (this.isMissing && this.onTheWay === 0) {
      this.sent = this.received;
      this.isMissing = this.isQuietTold = false;
    }
    const tellsQuiet = this.isQuiet && !this.isQuietTold;
    if (this.isOver || this.isMissing || this.onTheWay >= MOST_ON_THE_WAY || (this.bytes === this.sent && !tellsQuiet)) return;
    const offset = this.sent;
    const end = Math.min(this.bytes, offset + PIECE_BYTES);
    const isLast = end === this.bytes;
    this.sent = end;
    this.onTheWay += 1;
    if (isLast && tellsQuiet) this.isQuietTold = true;
    void this.sendPiece(offset, end, isLast && tellsQuiet, this.round);
    if (!isLast) this.send();
  }

  private async sendPiece(offset: number, end: number, tellsQuiet: boolean, round: number): Promise<void> {
    const { client, callId, onEnded, onError, isEndless } = this.way;
    const first = Math.floor((offset - this.forgotten) / FRAME_BYTES);
    const from = this.forgotten + first * FRAME_BYTES;
    const sound = new Blob(this.frames.slice(first, Math.ceil((end - this.forgotten) / FRAME_BYTES))).slice(offset - from, end - from);
    try {
      const piece: CallSound = {
        callId,
        utterance: this.index,
        offset,
        dataBase64: sound.size === 0 ? '' : await blobAsBase64(sound, 'What was said'),
        ...(tellsQuiet && this.quietSince !== undefined ? { quietMs: Math.round(performance.now() - this.quietSince) } : {}),
        ...(this.isOverSpeech ? { isOverSpeech: true } : {}),
      };
      const { received, endedAt } = await callUntilAnswered<TakenSound>(client, SPOKEN_CALLS.sound, piece);
      if (round !== this.round) return;
      this.received = Math.max(this.received, received);
      if (endedAt !== undefined) onEnded(endedAt);
      else if (received < end) this.isMissing = true;
      if (isEndless) this.forget();
    } catch (err) {
      if (round === this.round) onError(err);
    } finally {
      if (round === this.round) {
        this.onTheWay -= 1;
        if (this.isMissing || (this.isQuiet ? !this.isQuietTold : this.isWorthIt)) this.send();
        this.wake?.();
      }
    }
  }

  private forget(): void {
    const arrived = Math.floor((Math.min(this.received, this.sent) - this.forgotten) / FRAME_BYTES);
    if (arrived <= 0) return;
    this.frames = this.frames.slice(arrived);
    this.forgotten += arrived * FRAME_BYTES;
  }
}
