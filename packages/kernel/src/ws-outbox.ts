/**
 * What goes to one client over its websocket. It never carries more than the client reads, so that something small gets
 * there soon, however slow its line is and however much is on its way to it. No client is let go for being slow, only one
 * that takes nothing at all any more.
 */
import { unrefTimer, WEBSOCKET_CHUNK_CHARS, WEBSOCKET_MAX_CHUNKS, WEBSOCKET_MAX_MESSAGE_CHARS } from '@goodvibes/contracts';
import type { LongJson } from '@goodvibes/contracts/large-json';
import { Pace } from '@goodvibes/sandbox';
import { ClientPace, GONE_AFTER_MS, TOLD_SOON } from './client-backpressure.ts';
import { LongAnswer } from './large-response.ts';
import { WaitingOnDisk } from './disk-spill-queue.ts';
import { framesOf, lengthOf, type WebSocketFrame } from './ws-transport.ts';

type Message = string | LongJson;

export interface BackpressureSocketLike {
  send(data: string): unknown;
  close?(code?: number, reason?: string): void;
  /** The same at once, without waiting for the other side to read what was sent. */
  cutOff?(code?: number, reason?: string): void;
  getBufferedAmount?(): number;
  readonly readyState?: number | undefined;
}

export interface WebSocketOutboxOptions {
  /** Where messages wait that are too many for the memory. Without a folder they only wait there. */
  readonly folder?: string | undefined;
  /** So many characters of shorter messages wait in memory, as long as the disk has room for the others. */
  readonly mostInMemory?: number | undefined;
  /** With more than that in the socket, messages wait. */
  readonly highWaterBytes?: number | undefined;
  /** Called once there is room again after `hasRoom` said that there is none. */
  readonly onRoom?: (() => void) | undefined;
}

/** With so much of them waiting, events are left in the log until the client has read. For one that reads slowly it is less. */
const MOST_EVENT_CHARS = 256 * 1024;
/** The same for a client that doesn't tell what it has read. What the system holds comes on top of it. */
const MOST_UNSENT_CHARS = 64 * 1024;
/** With so much of them waiting, no more is read for the client. */
const MOST_ANSWER_CHARS = 32 * 1024 * 1024;
/** So many long answers are on their way at once. */
const LONG_ANSWERS = 3;

/** An answer that is longer than this doesn't stay in memory while a slow line carries it. */
const LONG_ANSWER_CHARS = 256 * 1024;
/** How often it is looked at whether the client still takes anything. */
const LOOK_EVERY_MS = 10_000;

/** In JSON a character takes six at most. */
const mostCharsOf = (message: Message): number =>
  (typeof message === 'string' ? message.length : Math.min(message.leastChars * 6, WEBSOCKET_MAX_MESSAGE_CHARS));

interface Waiting {
  /** Missing for one that waits on the disk. */
  readonly message?: Message | LongAnswer | undefined;
  readonly chars: number;
  readonly mostChars: number;
  /** What the message is made of. As long as it waits, others that want the same share it (`LongEvents.shared`). */
  readonly of?: object | undefined;
}

/** Messages that go out one behind the other. As many wait in memory as go there, the ones behind them on the disk if that has room. */
class Lane {
  private readonly waiting: Waiting[] = [];
  private readonly disk: WaitingOnDisk | undefined;
  private charsInMemory = 0;
  /** The message that is on its way, and what is left of it. */
  private current: Waiting | undefined;
  private frames: Generator<WebSocketFrame> | undefined;
  /** Of all that waits. */
  chars = 0;

  constructor(private readonly folder: string | undefined, private readonly mostInMemory: number) {
    this.disk = folder === undefined ? undefined : new WaitingOnDisk(folder);
  }

  get isEmpty(): boolean {
    return !this.frames && this.waiting.length === 0;
  }

  add(message: Message, isAnswer: boolean, of?: object): void {
    const chars = lengthOf(message);
    const mostChars = mostCharsOf(message);
    this.chars += chars;
    if (isAnswer && chars > LONG_ANSWER_CHARS && this.folder !== undefined) {
      this.waiting.push({ message: new LongAnswer(message, this.folder), chars, mostChars });
    } else if (typeof message !== 'string') {
      // The texts of a long event are there once for all clients
      this.waiting.push({ message, chars, mostChars, of });
    } else if (this.charsInMemory + chars > this.mostInMemory && this.disk?.add(message)) {
      this.waiting.push({ chars, mostChars });
    } else {
      this.waiting.push({ message, chars, mostChars });
      this.charsInMemory += chars;
    }
  }

  /** @param chunkChars asked for each chunk, so that a long message goes on in smaller ones on a line that has become slow */
  nextFrame(chunkChars: () => number): string {
    if (!this.frames) {
      const next = this.waiting.shift()!;
      this.current = next;
      this.chars -= next.chars;
      if (typeof next.message === 'string') this.charsInMemory -= next.chars;
      // No client puts more chunks together
      const least = Math.ceil(next.mostChars / WEBSOCKET_MAX_CHUNKS);
      this.frames = framesOf(next.message ?? this.disk!.next(), () => Math.max(chunkChars(), least));
    }
    const { text, isLast } = this.frames.next().value as WebSocketFrame;
    if (isLast) {
      this.frames = undefined;
      this.current = undefined;
      if (this.isEmpty) this.disk?.clear();
    }
    return text;
  }

  clear(): void {
    for (const { message } of [...this.waiting.splice(0), ...(this.current ? [this.current] : [])]) {
      if (message instanceof LongAnswer) message.end();
    }
    this.current = undefined;
    this.frames = undefined;
    this.chars = 0;
    this.charsInMemory = 0;
    this.disk?.clear();
  }
}

export class WebSocketOutbox {
  private isClosed = false;
  private readonly pace = new ClientPace(TOLD_SOON);
  /** With all else that isn't an answer: their order counts. */
  private readonly events: Lane;
  /** For a client that tells what it has read. For others they go among the events, because these take one message after the other. */
  private readonly shortAnswers: Lane;
  private readonly longAnswers: readonly Lane[];
  /** They take turns, about as much each time as goes in one frame. */
  private readonly lanes: Lane[];
  private readonly highWaterBytes: number;
  private readonly onRoom: (() => void) | undefined;
  private isRoomAwaited = false;
  private isTold = false;
  private isDraining = false;
  private wake: (() => void) | undefined;
  private answersRead: { readonly promise: Promise<void>; readonly resolve: () => void } | undefined;
  /** What was in the socket the last time, and when it last became less. That is only while the client reads. */
  private lastUnsent = 0;
  private lessAtMs = 0;
  private isGoneTimer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly socket: BackpressureSocketLike,
    { folder, mostInMemory = 4 * 1024 * 1024, highWaterBytes = 4 * 1024 * 1024, onRoom }: WebSocketOutboxOptions = {},
  ) {
    const lane = (): Lane => new Lane(folder, mostInMemory);
    this.events = lane();
    this.shortAnswers = lane();
    this.longAnswers = Array.from({ length: LONG_ANSWERS }, lane);
    this.lanes = [this.events, this.shortAnswers, ...this.longAnswers];
    this.highWaterBytes = highWaterBytes;
    this.onRoom = onRoom;
  }

  /** The client tells from now on how much it has read since the connection began, and takes messages whose chunks come mixed. */
  goByReads(): void {
    this.isTold = true;
  }

  clientHasRead(chars: number): void {
    this.pace.clientHasRead(chars);
    this.wake?.();
  }

  /** For the `drain` callback of the socket. */
  notifyDrain(): void {
    this.lookAtSocket();
    this.wake?.();
    this.tellRoom();
  }

  /** Whether the client gets more events now. Otherwise they would only pile up: `onRoom` tells when it has read enough. */
  hasRoom(): boolean {
    if (this.unreadEvents() < this.mostUnreadEvents()) return true;
    this.isRoomAwaited = true;
    return false;
  }

  /** Waits while too many answers wait for the client. Returns nothing when it doesn't have to. */
  untilAnswersRead(): Promise<void> | undefined {
    if (!this.hasTooManyAnswers()) return undefined;
    this.answersRead ??= Promise.withResolvers<void>();
    return this.answersRead.promise;
  }

  /** @param of what the message is made of, when others may want the same: it stays as long as the message waits */
  send(message: Message, isAnswer = false, of?: object): void {
    if (this.isClosed) return;
    const isShort = typeof message === 'string' && message.length <= this.chunkChars();
    if (!this.isDraining && isShort && this.isLineFree()) {
      try {
        this.sendFrame(message);
      } catch {
        this.end();
      }
      return;
    }
    const lane = !isAnswer || !this.isTold
      ? this.events
      : isShort
        ? this.shortAnswers
        : this.longAnswers.find(({ isEmpty }) => isEmpty) ?? this.longAnswers.reduce((least, other) => (other.chars < least.chars ? other : least));
    lane.add(message, isAnswer, of);
    if (!this.isDraining) void this.drain();
  }

  /** Sends nothing more. */
  close(): void {
    this.isClosed = true;
    clearInterval(this.isGoneTimer);
    for (const lane of this.lanes) lane.clear();
    this.answersRead?.resolve();
    this.wake?.();
  }

  /** The most that goes in one frame now. */
  private readonly chunkChars = (): number =>
    (this.isTold ? Math.min(this.pace.pieceBytes, WEBSOCKET_CHUNK_CHARS) : WEBSOCKET_CHUNK_CHARS);

  private hasTooManyAnswers(): boolean {
    const all = this.isTold ? [this.shortAnswers, ...this.longAnswers] : [this.events];
    return all.reduce((chars, lane) => chars + lane.chars, 0) > MOST_ANSWER_CHARS;
  }

  private unreadEvents(): number {
    return this.events.chars + (this.isTold ? 0 : this.unsent());
  }

  private mostUnreadEvents(): number {
    // Half a second of it. What waits here can't be left out any more once the client has loaded the session it is about.
    return this.isTold ? Math.min(this.pace.unreadBytes / 4, MOST_EVENT_CHARS) : MOST_UNSENT_CHARS;
  }

  private tellRoom(): void {
    if (!this.isRoomAwaited || this.isClosed || this.unreadEvents() > this.mostUnreadEvents() / 2) return;
    this.isRoomAwaited = false;
    this.onRoom?.();
  }

  private unsent(): number {
    return this.socket.getBufferedAmount?.() ?? 0;
  }

  private isSocketFull(): boolean {
    return this.unsent() > this.highWaterBytes;
  }

  private isLineFree(): boolean {
    return !this.isSocketFull() && !(this.isTold && this.pace.isFull());
  }

  private sendFrame(text: string): void {
    if (this.lookAtSocket() === 0) this.lessAtMs = performance.now();
    // What the client tells counts from the first frame on, also from before it was asked
    this.pace.sent(text.length, text.length, this.isTold);
    if (this.socket.send(text) === 0) throw new Error('WebSocket dropped an outgoing frame');
    this.lastUnsent = this.unsent();
    if (!this.isGoneTimer && this.silentMs() !== undefined) this.lookAgainAndAgain();
  }

  private lookAtSocket(): number {
    const unsent = this.unsent();
    if (unsent < this.lastUnsent) this.lessAtMs = performance.now();
    this.lastUnsent = unsent;
    return unsent;
  }

  /** For how long the client has taken nothing of what is on its way. Undefined when nothing is. */
  private silentMs(): number | undefined {
    if (this.isTold) return this.pace.silentMs;
    return this.lookAtSocket() === 0 ? undefined : performance.now() - this.lessAtMs;
  }

  /** As long as something is on its way, whether the client still takes any of it. */
  private lookAgainAndAgain(): void {
    this.isGoneTimer = setInterval(() => {
      const silentMs = this.silentMs();
      if (silentMs === undefined) {
        clearInterval(this.isGoneTimer);
        this.isGoneTimer = undefined;
      } else if (silentMs > GONE_AFTER_MS) {
        this.close();
        (this.socket.cutOff ?? this.socket.close)?.call(this.socket, 1001, 'Nothing is read here any more');
      }
    }, LOOK_EVERY_MS);
    unrefTimer(this.isGoneTimer);
  }

  private async drain(): Promise<void> {
    this.isDraining = true;
    const work = new Pace();
    let lane: Lane | undefined;
    /** How much more it may send before it is another one's turn. */
    let left = 0;
    try {
      for (;;) {
        if (work.isDue()) await work.rest();
        if (this.lanes.every(({ isEmpty }) => isEmpty)) break;
        if (this.socket.readyState !== undefined && this.socket.readyState !== 1) throw new Error('WebSocket is no longer open');
        if (!this.isLineFree()) {
          await this.untilWoken();
          continue;
        }
        if (!lane || lane.isEmpty || left <= 0) {
          lane = this.nextLane(lane);
          left = this.chunkChars();
        }
        const frame = lane.nextFrame(this.chunkChars);
        left -= frame.length;
        this.sendFrame(frame);
        if (this.answersRead && !this.hasTooManyAnswers()) {
          this.answersRead.resolve();
          this.answersRead = undefined;
        }
        this.tellRoom();
      }
    } catch {
      if (!this.isClosed) this.end();
    } finally {
      this.isDraining = false;
    }
  }

  /** Whose turn it is, one of them not being empty. Short answers have every second one: they wait for one frame of what is long. */
  private nextLane(last: Lane | undefined): Lane {
    if (last !== this.shortAnswers && !this.shortAnswers.isEmpty) return this.shortAnswers;
    const lane = this.lanes.find((other) => other !== this.shortAnswers && !other.isEmpty) ?? this.shortAnswers;
    this.lanes.splice(this.lanes.indexOf(lane), 1);
    this.lanes.push(lane);
    return lane;
  }

  private async untilWoken(): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.wake = resolve;
    // Not every socket says when it has room again
    const timer = this.isSocketFull() ? setTimeout(resolve, 100) : undefined;
    unrefTimer(timer);
    await promise;
    clearTimeout(timer);
    this.wake = undefined;
  }

  private end(): void {
    this.close();
    this.socket.close?.(1011, 'WebSocket delivery failed');
  }
}
