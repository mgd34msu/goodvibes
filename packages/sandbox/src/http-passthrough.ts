import { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { makePausable } from './connection-checks.ts';
import { Arriving, LOOK_FOR_CONNECTION_MS, MAX_HEAD_BYTES, startConnection } from './pinned-http-request.ts';

/** In the order and with the names as they came. */
export type HeaderLines = readonly (readonly [name: string, value: string])[];

export interface AskedRequest {
  readonly method: string;
  /** The path with what is asked for, as the browser wrote it. */
  readonly target: string;
  readonly headers: HeaderLines;
}

export interface OwnAnswer {
  readonly status: number;
  readonly headers: HeaderLines;
  readonly body: string;
}

/** A request that another server on this computer answers. */
export interface PassedOn {
  /** Where it can be. The first one that answers is taken. */
  readonly to: readonly URL[];
  readonly headers: HeaderLines;
  /** What goes back of the headers it answers with. */
  readonly answered: (headers: HeaderLines) => HeaderLines;
  /** What is said when nothing listens there, or when what listens there gives no answer. */
  readonly failed: (isThere: boolean) => OwnAnswer;
  /** Ends the request, and with it the connection. */
  readonly signal: AbortSignal;
  /** Hears when the request is over, and for a WebSocket when that is closed. */
  readonly ended?: (() => void) | undefined;
}

export const CLIENT = new URL('http://client');
/** These belong to one connection, and there are two. */
export const OF_ONE_CONNECTION: ReadonlySet<string> = new Set([
  'connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'proxy-authenticate', 'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

const allOf = (headers: HeaderLines, name: string): readonly string[] => headers.filter(([one]) => one.toLowerCase() === name).map(([, value]) => value);
/** The name is given in small letters. */
export const headerOf = (headers: HeaderLines, name: string): string | undefined => allOf(headers, name)[0];
/** The names are given in small letters. */
export function without(headers: HeaderLines, names: Iterable<string>): HeaderLines {
  const all = new Set(names);
  return headers.filter(([name]) => !all.has(name.toLowerCase()));
}

export class BadRequest extends Error {}

export async function readHeaders(arriving: Arriving): Promise<HeaderLines> {
  const headers: (readonly [string, string])[] = [];
  let left = MAX_HEAD_BYTES;
  for (let line = await arriving.line(left); line !== ''; line = await arriving.line(left)) {
    left -= line.length;
    const [, name, value] = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):[ \t]*(.*?)[ \t]*$/.exec(line) ?? [];
    if (name === undefined || value === undefined || left < 0) throw new BadRequest();
    headers.push([name, value]);
  }
  return headers;
}

export type Length = number | 'chunked' | undefined;

/** How long a request is. Two servers that read this in different ways would take a part of one request for the next one. */
export function lengthOfRequest(headers: HeaderLines): Length {
  const encodings = allOf(headers, 'transfer-encoding');
  const lengths = new Set(allOf(headers, 'content-length'));
  if (encodings.length === 0 && lengths.size === 0) return undefined;
  if (encodings.length === 1 && lengths.size === 0 && encodings[0]!.toLowerCase() === 'chunked') return 'chunked';
  const [length] = lengths;
  if (encodings.length > 0 || lengths.size > 1 || !/^\d{1,15}$/.test(length!)) throw new BadRequest();
  return Number(length);
}

/** Without a length, an answer goes on until the connection is closed. */
export function lengthOfAnswer(headers: HeaderLines): Length {
  if (allOf(headers, 'transfer-encoding').some((one) => /\bchunked\b/i.test(one))) return 'chunked';
  const length = headerOf(headers, 'content-length');
  return length !== undefined && /^\d{1,15}$/.test(length) ? Number(length) : undefined;
}

/** Waits until the other side has taken so much that more can follow. One that is gone takes everything. */
export async function write(socket: Duplex, part: Uint8Array | string): Promise<void> {
  if (socket.destroyed || socket.write(part)) return;
  await new Promise<void>((resolve) => {
    const goOn = (): void => {
      socket.off('drain', goOn);
      socket.off('close', goOn);
      resolve();
    };
    socket.on('drain', goOn);
    socket.on('close', goOn);
  });
}

export const headText = (first: string, headers: HeaderLines): string => `${first}\r\n${headers.map(([name, value]) => `${name}: ${value}\r\n`).join('')}\r\n`;

export async function sendBody(parts: AsyncIterable<Uint8Array>, inChunks: boolean, to: Duplex): Promise<void> {
  for await (const part of parts) {
    if (part.byteLength === 0) continue;
    if (inChunks) to.write(`${part.byteLength.toString(16)}\r\n`);
    await write(to, part);
    if (inChunks) to.write('\r\n');
  }
  if (inChunks) await write(to, '0\r\n\r\n');
}

/** Over a network nothing arrives so fast that it couldn't be paused. */
export function pausable(socket: Duplex): void {
  if (!(socket instanceof Socket)) return;
  const { localAddress, remoteAddress, remotePort } = socket;
  if (remoteAddress && remotePort && remoteAddress === localAddress) makePausable(remoteAddress, remotePort);
}

interface Rest {
  readonly body: AsyncIterable<Uint8Array>;
  readonly length: Length;
  /** Whether the client keeps the connection for another request. */
  readonly mayStay: boolean;
  /** HTTP/1.0 knows neither chunks nor an answer before the answer. */
  readonly isNew: boolean;
}

/** The requests of one connection, one after the other. */
class Connection {
  private readonly arriving: Arriving;
  /** Where the request that is worked on goes. */
  private there: Socket | undefined;

  constructor(private readonly client: Duplex) {
    this.arriving = new Arriving(client, CLIENT);
    if (client instanceof Socket) {
      client.setNoDelay(true);
      client.setKeepAlive(true, LOOK_FOR_CONNECTION_MS);
    }
    // A browser that doesn't want an answer any more closes the connection.
    const leave = (): void => { this.there?.destroy(); };
    client.on('end', leave);
    client.on('close', leave);
  }

  private async *bodyOf(length: Length): AsyncGenerator<Uint8Array> {
    if (length !== 'chunked') return yield* this.arriving.bytes(length ?? 0);
    yield* this.arriving.chunks();
    // Headers may follow, which nobody reads. The next request comes after them.
    while (await this.arriving.line(MAX_HEAD_BYTES) !== '');
  }

  /** Says whether another request may follow. */
  async answerNext(answer: (asked: AskedRequest) => Promise<OwnAnswer | PassedOn>): Promise<boolean> {
    const first = await this.arriving.line(MAX_HEAD_BYTES) || await this.arriving.line(MAX_HEAD_BYTES);
    const [, method, target, minor] = /^([A-Z][A-Z-]*) (\/\S*) HTTP\/1\.([01])$/i.exec(first) ?? [];
    if (method === undefined || target === undefined) throw new BadRequest();
    const headers = await readHeaders(this.arriving);
    const length = lengthOfRequest(headers);
    const isNew = minor === '1';
    const rest: Rest = { body: this.bodyOf(length), length, isNew, mayStay: isNew && !/\bclose\b/i.test(headerOf(headers, 'connection') ?? '') };
    const asked: AskedRequest = { method, target, headers };
    const given = await answer(asked);
    if ('status' in given) return this.answerHere(given, method, rest);
    if (given.signal.aborted) return false;
    const stop = (): void => {
      this.there?.destroy();
      this.client.destroy();
    };
    given.signal.addEventListener('abort', stop, { once: true });
    try {
      return await this.passOn(asked, given, rest);
    } finally {
      given.signal.removeEventListener('abort', stop);
      given.ended?.();
      this.there?.destroy();
      this.there = undefined;
    }
  }

  /** The rest of the request is read, although nobody wants it: closing the connection would take the answer with it. */
  async answerHere({ status, headers, body }: OwnAnswer, method: string, { body: unwanted, mayStay }: Pick<Rest, 'body' | 'mayStay'>): Promise<boolean> {
    const bytes = Buffer.from(body);
    const head = headText(`HTTP/1.1 ${status} ${status < 400 ? 'OK' : 'Error'}`, [
      ...headers, ['content-length', String(bytes.byteLength)], ...(mayStay ? [] : [['connection', 'close'] as const]),
    ]);
    await write(this.client, method === 'HEAD' ? head : Buffer.concat([Buffer.from(head), bytes]));
    for await (const part of unwanted) void part;
    return mayStay;
  }

  private async connect(to: readonly URL[]): Promise<{ readonly there: Socket; readonly answers: Arriving }> {
    let why: unknown;
    for (const url of to) {
      try {
        const there = await startConnection(url, { anyCertificate: true }, (socket) => {
          this.there = socket;
          socket.on('error', () => {});
        });
        const answers = new Arriving(there, url);
        await answers.untilOpen(true);
        return { there, answers };
      } catch (err) {
        why ??= err;
        this.there?.destroy();
        if (this.client.destroyed) break;
      }
    }
    throw why;
  }

  private async passOn({ method, target, headers }: AskedRequest, given: PassedOn, { body, length, mayStay, isNew }: Rest): Promise<boolean> {
    let isThere = false;
    /** Nothing was said to the client about an answer yet. */
    let isOpen = true;
    let sending: Promise<void> | undefined;
    try {
      const { there, answers } = await this.connect(given.to);
      isThere = true;
      there.setNoDelay(true);
      pausable(there);
      if (length === 'chunked' || (length ?? 0) > MAX_HEAD_BYTES) pausable(this.client);
      const upgrade = /\bupgrade\b/i.test(headerOf(headers, 'connection') ?? '') ? headerOf(headers, 'upgrade') : undefined;
      await write(there, headText(`${method} ${target} HTTP/1.1`, [
        ...without(given.headers, OF_ONE_CONNECTION),
        ...(length === 'chunked' ? [['transfer-encoding', 'chunked'] as const] : []),
        ...(upgrade === undefined ? [['connection', 'close'] as const] : [['connection', 'Upgrade'] as const, ['upgrade', upgrade] as const]),
      ]));
      // An answer may come before the whole request was sent.
      sending = sendBody(body, length === 'chunked', there);
      sending.catch(() => {});

      for (;;) {
        const [, status, reason = ''] = /^HTTP\/1\.\d (\d{3})(?: (.*))?$/.exec(await answers.line(MAX_HEAD_BYTES)) ?? [];
        if (status === undefined) throw answers.notHttp();
        const answered = await readHeaders(answers);
        const say = async (more: HeaderLines): Promise<void> => {
          const kept = given.answered(without(answered, OF_ONE_CONNECTION));
          await write(this.client, headText(`HTTP/1.1 ${status} ${reason}`, [...kept, ...more]));
        };
        if (status === '101') {
          isOpen = false;
          await say([['connection', 'Upgrade'], ['upgrade', headerOf(answered, 'upgrade') ?? upgrade ?? '']]);
          await this.join(there, answers);
          return false;
        }
        if (status.startsWith('1')) {
          if (isNew) await say([]);
          continue;
        }
        isOpen = false;
        const isEmpty = method === 'HEAD' || status === '204' || status === '304';
        const size = lengthOfAnswer(answered);
        const inChunks = !isEmpty && isNew && typeof size !== 'number';
        const stays = mayStay && (isEmpty || inChunks || typeof size === 'number');
        await say([...(inChunks ? [['transfer-encoding', 'chunked'] as const] : []), ...(stays ? [] : [['connection', 'close'] as const])]);
        if (!isEmpty) await sendBody(size === 'chunked' ? answers.chunks() : size === undefined ? answers.toTheEnd() : answers.bytes(size), inChunks, this.client);
        // Who has answered may not want the rest of the request.
        there.destroy();
        await sending;
        return stays;
      }
    } catch (err) {
      if (!isOpen || this.client.destroyed) throw err;
      this.there?.destroy();
      if (!sending) return this.answerHere(given.failed(isThere), method, { body, mayStay });
      await this.answerHere(given.failed(isThere), method, { body: this.arriving.bytes(0), mayStay });
      await sending;
      return mayStay;
    }
  }

  /** From here on both sides say what they want, as with a WebSocket. */
  private async join(there: Socket, answers: Arriving): Promise<void> {
    const pass = async (from: Arriving, to: Duplex): Promise<void> => {
      try {
        for await (const part of from.toTheEnd()) await write(to, part);
      } finally {
        to.end();
      }
    };
    await Promise.allSettled([pass(this.arriving, there), pass(answers, this.client)]);
  }
}

/**
 * Answers what comes on a connection, or has another server on this computer answer it. Nothing is kept on the way: each
 * side waits until the other one has taken what it sent. That holds for WebSockets, for a page that never ends and for
 * one that needs hours before it begins. The connection may also be one that an app carries here (`PIPES_PATH`).
 */
export async function answerConnection(client: Duplex, answer: (asked: AskedRequest) => Promise<OwnAnswer | PassedOn>): Promise<void> {
  const connection = new Connection(client);
  try {
    while (await connection.answerNext(answer));
    client.end();
  } catch (err) {
    if (err instanceof BadRequest && !client.destroyed) {
      await write(client, headText('HTTP/1.1 400 Error', [['content-length', '0'], ['connection', 'close']]));
      client.end();
    } else {
      client.destroy();
    }
  }
}
