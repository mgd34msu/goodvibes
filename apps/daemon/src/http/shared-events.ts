/**
 * One connection that brings the event streams of several tabs. A browser opens no more than six connections to one address,
 * for all its tabs together, and an event stream keeps one of them for good. So where no WebSocket gets through, the tabs
 * share one of these. The number of a stream and the length of a piece of it come first, in a line, and then the piece.
 * One without a length ends the stream.
 */
import { unrefTimer } from '@goodvibes/contracts';
import type { HttpRequestContext } from './loopback-uid.ts';
import { AnswerPortions } from './response-backpressure.ts';

/** So much is taken from the streams before the reader has taken it. */
const QUEUE_BYTES = 65_536;
/** So long it waits for its first stream. The tab may be gone. */
const UNUSED_MS = 20_000;
/** Some take a connection for open only when something has come. */
const NO_STREAM = 0;

const encoder = new TextEncoder();

class SharedConnection {
  readonly body: ReadableStream<Uint8Array>;
  /** Each with what ends it. */
  private readonly streams = new Map<number, () => void>();
  private readonly portions: AnswerPortions;
  private waiting: (() => void)[] = [];
  private isOver = false;
  private controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  private readonly unused = setTimeout(() => this.end(), UNUSED_MS);

  constructor(private readonly connection: HttpRequestContext, private readonly onEnd: () => void) {
    unrefTimer(this.unused);
    this.portions = new AnswerPortions(connection, () => this.goOn(), undefined, () => this.end());
    this.body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.controller = controller;
        this.put(NO_STREAM);
      },
      pull: () => this.goOn(),
      cancel: () => this.end(),
    }, new ByteLengthQueuingStrategy({ highWaterMark: QUEUE_BYTES }));
  }

  /** Brings all of this stream. The connection ends with the last one. */
  async bring(stream: number, body: ReadableStream<Uint8Array>): Promise<void> {
    clearTimeout(this.unused);
    this.streams.get(stream)?.();
    const reader = body.getReader();
    const stop = (): void => { void reader.cancel().catch(() => {}); };
    const isWanted = (): boolean => this.streams.get(stream) === stop;
    this.streams.set(stream, stop);
    try {
      while (isWanted()) {
        const { done, value } = await reader.read();
        if (done) break;
        while (isWanted() && !this.hasRoom()) await new Promise<void>((resolve) => { this.waiting.push(resolve); });
        if (isWanted()) this.put(stream, value);
      }
    } catch { /* It ends here too */ }
    if (!isWanted()) return;
    this.put(stream);
    this.leave(stream);
  }

  leave(stream: number): void {
    const stop = this.streams.get(stream);
    if (!stop) return;
    this.streams.delete(stream);
    stop();
    this.goOn();
    if (this.streams.size === 0) this.end();
  }

  end(): void {
    if (this.isOver) return;
    this.isOver = true;
    clearTimeout(this.unused);
    this.portions.end();
    const stops = [...this.streams.values()];
    this.streams.clear();
    for (const stop of stops) stop();
    this.goOn();
    try { this.controller?.close(); } catch { /* The reader is gone */ }
    this.connection.endWhenIdle?.();
    this.onEnd();
  }

  private hasRoom(): boolean {
    return (this.controller?.desiredSize ?? 1) > 0 && this.portions.hasRoom();
  }

  private goOn(): void {
    for (const goOn of this.waiting.splice(0)) goOn();
  }

  private put(stream: number, piece?: Uint8Array): void {
    const head = encoder.encode(`${stream} ${piece?.byteLength ?? 0}\n`);
    this.portions.give(head.byteLength + (piece?.byteLength ?? 0));
    this.controller?.enqueue(head);
    if (piece) this.controller?.enqueue(piece);
  }
}

export class SharedEvents {
  /** By the names that the browsers gave them, which nobody can guess. */
  private readonly connections = new Map<string, SharedConnection>();

  /** What a new one of this name brings; undefined when there is one already. */
  open(name: string, connection: HttpRequestContext): ReadableStream<Uint8Array> | undefined {
    if (this.connections.has(name)) return undefined;
    const shared = new SharedConnection(connection, () => { this.connections.delete(name); });
    this.connections.set(name, shared);
    return shared.body;
  }

  of(name: string): SharedConnection | undefined {
    return this.connections.get(name);
  }
}
