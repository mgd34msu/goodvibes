/**
 * What a browser does by itself where it can go there: requests and WebSockets, over the connections that this app carries to
 * a preview (`preview-line.ts`).
 */
import type { Pipe, Pipes } from '@goodvibes/contracts/preview-pipes';

export type HeaderList = readonly (readonly [name: string, value: string])[];

export interface AnswerHead {
  readonly status: number;
  readonly headers: HeaderList;
}

export interface AnswerEvents {
  readonly onHead: (head: AnswerHead) => void;
  /** Whoever is done with the bytes says so with `took` of the pipe. */
  readonly onData: (bytes: Uint8Array) => void;
  readonly onEnd: () => void;
  readonly onBroken: () => void;
}

const END_OF_HEAD = [13, 10, 13, 10];

function endOfHead(bytes: Uint8Array): number {
  for (let at = bytes.indexOf(13); at >= 0 && at + 4 <= bytes.byteLength; at = bytes.indexOf(13, at + 1)) {
    if (END_OF_HEAD.every((byte, index) => bytes[at + index] === byte)) return at + 4;
  }
  return -1;
}

/** Header values are bytes, one for each character. */
const textOf = (bytes: Uint8Array): string => Array.from(bytes, (byte) => String.fromCharCode(byte)).join('');

function joined(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const all = new Uint8Array(parts.reduce((size, part) => size + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.byteLength;
  }
  return all;
}

const lengthIn = (headers: HeaderList): number | undefined => {
  const length = headers.find(([name]) => name.toLowerCase() === 'content-length')?.[1];
  return length === undefined ? undefined : Number(length);
};

/** Sends the head and the body, and reads the head of the answer. What follows it goes to `events`. */
function ask(pipes: Pipes, to: string, first: string, headers: HeaderList, body: Uint8Array | undefined, events: AnswerEvents): Pipe {
  let begin: Uint8Array | undefined = new Uint8Array(0);
  /** How much is still to come, when the answer says it. */
  let left: number | undefined;
  const pass = (bytes: Uint8Array): void => {
    if (left !== undefined) left -= bytes.byteLength;
    if (bytes.byteLength > 0) events.onData(bytes);
  };
  const pipe = pipes.open(to, {
    onData: (bytes) => {
      if (!begin) return pass(bytes);
      begin = joined([begin, bytes]);
      const end = endOfHead(begin);
      if (end < 0) return;
      const [status = '', ...lines] = textOf(begin.subarray(0, end - 4)).split('\r\n');
      const rest = begin.subarray(end);
      begin = undefined;
      pipe.took(end);
      const list = lines.map((line) => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1).trim()] as const);
      const head = { status: Number(status.split(' ')[1]), headers: list };
      if (!first.startsWith('HEAD ') && head.status !== 304) left = lengthIn(list);
      events.onHead(head);
      pass(rest);
    },
    onEnd: () => {
      const isWhole = !begin && !(left !== undefined && left > 0);
      pipe.break();
      if (isWhole) events.onEnd();
      else events.onBroken();
    },
    onBroken: events.onBroken,
  });
  const head = `${first}\r\n${headers.map(([name, value]) => `${name}: ${value}\r\n`).join('')}\r\n`;
  void (async () => {
    await pipe.write(Uint8Array.from(head, (char) => char.charCodeAt(0)));
    if (body) await pipe.write(body);
  })().catch(() => { /* `onBroken` has said so. */ });
  return pipe;
}

/** HTTP/1.0, whose answer comes as it is and ends with the connection. */
export const request = (pipes: Pipes, to: string, method: string, path: string, headers: HeaderList, body: Uint8Array | undefined, events: AnswerEvents): Pipe =>
  ask(pipes, to, `${method} ${path} HTTP/1.0`, [...headers, ...(body ? [['content-length', String(body.byteLength)] as const] : [])], body, events);

export interface SocketEvents {
  readonly onOpen: (protocol: string, head: AnswerHead) => void;
  readonly onMessage: (message: string | ArrayBuffer) => void;
  readonly onClose: (code: number, reason: string, isFailed: boolean) => void;
}

export interface OpenedSocket {
  readonly send: (message: string | ArrayBuffer) => void;
  readonly close: (code?: number, reason?: string) => void;
}

const KIND = { more: 0, text: 1, bytes: 2, close: 8, ping: 9, pong: 10 } as const;
/** The dev server goes away without a word, says less than it has to, or sends what is no text. */
const GONE = 1006;
const NO_CODE = 1005;
const WRONG = 1002;

/** Everything a client sends is mixed with four bytes of its own choice. */
function frameOf(kind: number, content: Uint8Array): Uint8Array {
  const size = content.byteLength;
  const sizeBytes = size < 126 ? 0 : size < 65_536 ? 2 : 8;
  const frame = new Uint8Array(2 + sizeBytes + 4 + size);
  const view = new DataView(frame.buffer);
  view.setUint8(0, 0x80 | kind);
  view.setUint8(1, 0x80 | (sizeBytes === 0 ? size : sizeBytes === 2 ? 126 : 127));
  if (sizeBytes === 2) view.setUint16(2, size);
  if (sizeBytes === 8) view.setBigUint64(2, BigInt(size));
  const mask = crypto.getRandomValues(frame.subarray(2 + sizeBytes, 6 + sizeBytes));
  for (let at = 0; at < size; at += 1) frame[6 + sizeBytes + at] = content[at]! ^ mask[at & 3]!;
  return frame;
}

/** A WebSocket over a pipe. The page has the end that is one for it, see `apps/web/public/preview/page.js`. */
export function openSocket(pipes: Pipes, to: string, path: string, protocols: readonly string[], headers: HeaderList, events: SocketEvents): OpenedSocket {
  let isOpen = false;
  let isOver = false;
  /** Both sides have to say it, and the first word counts. */
  let closed: { readonly code: number; readonly reason: string } | undefined;
  let hasClosed = false;
  /** What isn't read yet, and how much of it there has to be before the next frame can be. */
  let arrived: Uint8Array[] = [];
  let size = 0;
  let needed = 2;
  /** Of a message that comes in several frames. */
  let parts: Uint8Array[] = [];
  let partsKind: number = KIND.more;
  let sent = Promise.resolve();

  const end = (isFailed: boolean): void => {
    if (isOver) return;
    isOver = true;
    pipe.break();
    const { code, reason } = closed ?? { code: GONE, reason: '' };
    events.onClose(code, reason, isFailed);
  };
  const say = (kind: number, content: Uint8Array): void => {
    const frame = frameOf(kind, content);
    sent = sent.then(() => pipe.write(frame)).catch(() => { /* `onBroken` has said so. */ });
  };
  const sayClose = (content: Uint8Array): void => {
    if (hasClosed) return;
    hasClosed = true;
    say(KIND.close, content);
  };
  const wrong = (): void => {
    closed = { code: WRONG, reason: '' };
    end(true);
  };

  const heard = (kind: number, isLast: boolean, content: Uint8Array): void => {
    if (kind === KIND.ping) return say(KIND.pong, content);
    if (kind === KIND.pong) return;
    if (kind === KIND.close) {
      closed ??= content.byteLength < 2 ? { code: NO_CODE, reason: '' }
        : { code: new DataView(content.buffer, content.byteOffset).getUint16(0), reason: new TextDecoder().decode(content.subarray(2)) };
      sayClose(content);
      void sent.then(() => end(false));
      return;
    }
    if (kind !== KIND.more) partsKind = kind;
    parts.push(content);
    if (!isLast) return;
    const whole = joined(parts);
    parts = [];
    events.onMessage(partsKind === KIND.text ? new TextDecoder().decode(whole) : whole.buffer);
  };

  const read = (bytes: Uint8Array): void => {
    arrived.push(bytes);
    size += bytes.byteLength;
    // A long message is put together once, not with each piece.
    if (size < needed) return;
    let all = joined(arrived);
    for (;;) {
      const view = new DataView(all.buffer, all.byteOffset, all.byteLength);
      const short = all.byteLength < 2 ? 0 : view.getUint8(1) & 0x7f;
      const at = short === 126 ? 4 : short === 127 ? 10 : 2;
      needed = at;
      if (all.byteLength < at) break;
      // Nobody has asked for an extension, and a server mixes nothing.
      if ((view.getUint8(0) & 0x70) !== 0 || view.getUint8(1) >= 0x80) return wrong();
      needed = at + (short === 126 ? view.getUint16(2) : short === 127 ? Number(view.getBigUint64(2)) : short);
      if (all.byteLength < needed) break;
      const content = all.subarray(at, needed);
      all = all.subarray(needed);
      heard(view.getUint8(0) & 0x0f, view.getUint8(0) >= 0x80, content);
      if (isOver) return;
    }
    arrived = [all];
    size = all.byteLength;
  };

  const pipe = ask(pipes, to, `GET ${path} HTTP/1.1`, [
    ...headers,
    ['connection', 'Upgrade'], ['upgrade', 'websocket'], ['sec-websocket-version', '13'],
    ['sec-websocket-key', btoa(textOf(crypto.getRandomValues(new Uint8Array(16))))],
    ...(protocols.length > 0 ? [['sec-websocket-protocol', protocols.join(', ')] as const] : []),
  ], undefined, {
    onHead: (head) => {
      if (head.status !== 101) return end(true);
      isOpen = true;
      events.onOpen(head.headers.find(([name]) => name.toLowerCase() === 'sec-websocket-protocol')?.[1] ?? '', head);
    },
    onData: (bytes) => {
      if (isOpen) read(bytes);
      pipe.took(bytes.byteLength);
    },
    onEnd: () => end(closed === undefined),
    onBroken: () => end(closed === undefined),
  });

  return {
    send: (message) => {
      if (isOver || hasClosed) return;
      if (typeof message === 'string') say(KIND.text, new TextEncoder().encode(message));
      else say(KIND.bytes, new Uint8Array(message));
    },
    close: (code, reason = '') => {
      if (!isOpen) return end(true);
      const text = new TextEncoder().encode(reason);
      const content = new Uint8Array(code === undefined ? 0 : 2 + text.byteLength);
      if (code !== undefined) {
        new DataView(content.buffer).setUint16(0, code);
        content.set(text, 2);
      }
      sayClose(content);
    },
  };
}
