/**
 * Connections that an app carries to the service of another computer, for the page of a dev server there. All of them share
 * one line. That is a WebSocket, or where only calls can go, as over a relay, an answer of the service that doesn't end for
 * the one direction and requests for the other. Each connection has only as much on its way as its other end has room for,
 * and holds up none of the others.
 */
export const PIPES_PATH = '/api/preview/pipes';

/** A POST without the name of a line is answered with a name for one WebSocket, which goes into its protocol after this. */
export const PIPES_NAME_PREFIX = 'gv-line.';

/** Stands in the answer of a preview to a browser, or an app, that it doesn't let in or not any more. */
export const PREVIEW_CLOSED_HEADER = 'x-goodvibes-preview-closed';

/** How often the service says something when there is nothing to say. An app that hears nothing for longer has lost its line. */
export const PIPES_SILENT_MS = 20_000;

/** What one request to the service holds. */
export const MAX_PIPES_REQUEST_BYTES = 1024 * 1024;

/** Not every piece waits for the answer to the one before, but no request goes out while the one so many before it has none. */
export const MAX_PIPES_REQUESTS = 3;

/**
 * They can arrive in another order. The number stands in front of the content: with one in the address or in a header a
 * browser would ask each time whether it may send.
 */
const NUMBER_BYTES = 4;

/** What the next request holds, taken from the front of `parts`. */
export function nextRequest(nth: number, parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  let count = 0;
  let size = NUMBER_BYTES;
  for (; count < parts.length && size + parts[count]!.byteLength <= MAX_PIPES_REQUEST_BYTES; count += 1) size += parts[count]!.byteLength;
  const request = new Uint8Array(size);
  new DataView(request.buffer).setUint32(0, nth);
  let at = NUMBER_BYTES;
  for (const part of parts.splice(0, count)) {
    request.set(part, at);
    at += part.byteLength;
  }
  return request;
}

/** Puts requests that have arrived into their order again. */
export class RequestsInOrder {
  private readonly early = new Map<number, Uint8Array>();
  private next = 0;

  constructor(private readonly take: (bytes: Uint8Array) => void) {}

  arrived(request: Uint8Array): void {
    const nth = request.byteLength < NUMBER_BYTES ? -1 : new DataView(request.buffer, request.byteOffset).getUint32(0);
    if (nth < this.next || nth >= this.next + MAX_PIPES_REQUESTS || this.early.has(nth)) throw new PipeBrokenError();
    this.early.set(nth, request.subarray(NUMBER_BYTES));
    for (let bytes; (bytes = this.early.get(this.next));) {
      this.early.delete(this.next);
      this.next += 1;
      this.take(bytes);
    }
  }
}

/** So much of one connection may be on its way, or wait to be read. */
const ROOM_BYTES = 1024 * 1024;
/** The parts of all connections come one after the other, so none is long. */
const MAX_PART_BYTES = 64 * 1024;
/** One byte for the kind, four for the connection and four for the length. */
const HEAD_BYTES = 9;

const KIND = { nothing: 0, open: 1, data: 2, end: 3, broken: 4, room: 5 } as const;
type Kind = (typeof KIND)[keyof typeof KIND];

const NOTHING = new Uint8Array(0);

function partOf(kind: Kind, id: number, content: Uint8Array = NOTHING): Uint8Array<ArrayBuffer> {
  const part = new Uint8Array(HEAD_BYTES + content.byteLength);
  const view = new DataView(part.buffer);
  view.setUint8(0, kind);
  view.setUint32(1, id);
  view.setUint32(5, content.byteLength);
  part.set(content, HEAD_BYTES);
  return part;
}

/** Without a connection: says only that the line is still there. */
export const stillHere = (): Uint8Array<ArrayBuffer> => partOf(KIND.nothing, 0);

export interface PipeEvents {
  /** Whoever is done with the bytes says so with `took`. */
  readonly onData: (bytes: Uint8Array) => void;
  /** The other side says nothing more. */
  readonly onEnd: () => void;
  /** Nothing comes or goes any more. Not called when both sides have ended by themselves. */
  readonly onBroken: () => void;
}

export class PipeBrokenError extends Error {
  constructor() {
    super('The connection broke.');
  }
}

/** One connection. */
export class Pipe {
  events: PipeEvents | undefined;
  private room = ROOM_BYTES;
  /** Arrived, and the other side doesn't know yet that it has been read. */
  private unread = 0;
  private read = 0;
  private hasEnded = false;
  private hasOtherEnded = false;
  private isGone = false;
  private wake: (() => void) | undefined;

  constructor(private readonly say: (kind: Kind, content?: Uint8Array) => void, private readonly forget: () => void) {}

  /** Comes back when the other side has room for more. One write at a time. */
  async write(bytes: Uint8Array): Promise<void> {
    for (let at = 0; at < bytes.byteLength;) {
      while (this.room === 0 && !this.isGone) await new Promise<void>((resolve) => { this.wake = resolve; });
      if (this.isGone || this.hasEnded) throw new PipeBrokenError();
      const part = bytes.subarray(at, at + Math.min(this.room, MAX_PART_BYTES));
      this.room -= part.byteLength;
      at += part.byteLength;
      this.say(KIND.data, part);
    }
  }

  /** So many bytes were read, and as many more may come. */
  took(bytes: number): void {
    this.read += bytes;
    if (this.isGone || this.read < ROOM_BYTES / 4) return;
    const more = new Uint8Array(4);
    new DataView(more.buffer).setUint32(0, this.read);
    this.unread -= this.read;
    this.read = 0;
    this.say(KIND.room, more);
  }

  end(): void {
    if (this.isGone || this.hasEnded) return;
    this.hasEnded = true;
    this.say(KIND.end);
    if (this.hasOtherEnded) this.leave();
  }

  /** Whatever is still on its way is of no use to anybody. */
  break(): void {
    if (this.isGone) return;
    this.say(KIND.broken);
    this.leave();
  }

  /** What the other side has said. */
  hear(kind: number, content: Uint8Array): void {
    if (kind === KIND.data) {
      this.unread += content.byteLength;
      if (this.unread <= ROOM_BYTES && !this.hasOtherEnded) return this.events?.onData(content);
      this.say(KIND.broken);
      this.lose();
    } else if (kind === KIND.room) {
      this.room += content.byteLength === 4 ? new DataView(content.buffer, content.byteOffset).getUint32(0) : 0;
      this.goOn();
    } else if (kind === KIND.end && !this.hasOtherEnded) {
      this.hasOtherEnded = true;
      this.events?.onEnd();
      if (this.hasEnded) this.leave();
    } else if (kind === KIND.broken) {
      this.lose();
    }
  }

  /** The other side is gone, or the whole line. */
  lose(): void {
    if (this.isGone) return;
    this.leave();
    this.events?.onBroken();
  }

  private leave(): void {
    this.isGone = true;
    this.forget();
    this.goOn();
  }

  private goOn(): void {
    const { wake } = this;
    this.wake = undefined;
    wake?.();
  }
}

/** All connections of one line, at either end of it. */
export class Pipes {
  private readonly pipes = new Map<number, Pipe>();
  private lastId = 0;
  private rest = NOTHING;
  private isOver = false;

  /** `opened` hears where a connection that the other side opens is to lead, and has set its `events` when it returns. */
  constructor(private readonly send: (part: Uint8Array<ArrayBuffer>) => void, private readonly opened?: (pipe: Pipe, to: string) => void) {}

  open(to: string, events: PipeEvents): Pipe {
    if (this.isOver) throw new PipeBrokenError();
    const id = this.lastId += 1;
    const pipe = this.add(id);
    pipe.events = events;
    this.send(partOf(KIND.open, id, new TextEncoder().encode(to)));
    return pipe;
  }

  /** What has arrived over the line, in whichever pieces. */
  take(bytes: Uint8Array): void {
    let all = bytes;
    if (this.rest.byteLength > 0) {
      all = new Uint8Array(this.rest.byteLength + bytes.byteLength);
      all.set(this.rest);
      all.set(bytes, this.rest.byteLength);
    }
    const view = new DataView(all.buffer, all.byteOffset, all.byteLength);
    let at = 0;
    while (all.byteLength - at >= HEAD_BYTES) {
      const length = view.getUint32(at + 5);
      if (length > MAX_PART_BYTES) throw new PipeBrokenError();
      const end = at + HEAD_BYTES + length;
      if (end > all.byteLength) break;
      this.hear(view.getUint8(at), view.getUint32(at + 1), all.subarray(at + HEAD_BYTES, end));
      at = end;
    }
    this.rest = all.slice(at);
  }

  /** The line is gone, and every connection with it. */
  lose(): void {
    this.isOver = true;
    for (const pipe of [...this.pipes.values()]) pipe.lose();
  }

  private hear(kind: number, id: number, content: Uint8Array): void {
    const pipe = this.pipes.get(id);
    // What was still on its way to one that is gone.
    if (pipe) pipe.hear(kind, content);
    else if (kind === KIND.open) this.opened?.(this.add(id), new TextDecoder().decode(content));
  }

  private add(id: number): Pipe {
    const pipe = new Pipe((kind, content) => { if (!this.isOver) this.send(partOf(kind, id, content)); }, () => this.pipes.delete(id));
    this.pipes.set(id, pipe);
    return pipe;
  }
}
