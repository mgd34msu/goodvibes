import { createConnection, Socket } from 'node:net';
import { pipeline, Readable, type Duplex, type Transform } from 'node:stream';
import { connect as connectTls, TLSSocket } from 'node:tls';
import { createBrotliDecompress, createGunzip, createInflate, createZstdDecompress } from 'node:zlib';
import { makePausable } from './connection-checks.ts';
import { lookUpForSocket } from './name-lookup.ts';
import { NoAnswerError } from './ssrf.ts';

export interface HeldRequestInit {
  readonly method?: 'GET' | 'POST';
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly signal: AbortSignal;
  /** Goes there first. Only for HTTPS. */
  readonly proxy?: string | undefined;
}

/** What a connection may bring ahead of the one who reads. */
const MAX_WAITING_BYTES = 1024 * 1024;
/** No server says more than this before its answer begins. */
export const MAX_HEAD_BYTES = 1024 * 1024;
export const LOOK_FOR_CONNECTION_MS = 60_000;

/** Set by the owner on purpose, for a service with a certificate of its own. `fetch` heeds the same two values. */
const takesEveryCertificate = (): boolean => ['0', 'false'].includes(process.env['NODE_TLS_REJECT_UNAUTHORIZED'] ?? '');

const UNPACKERS: Readonly<Record<string, () => Transform>> = {
  gzip: createGunzip,
  'x-gzip': createGunzip,
  deflate: createInflate,
  br: createBrotliDecompress,
  zstd: createZstdDecompress,
};

/** What arrives on a connection, no further ahead than `MAX_WAITING_BYTES`. */
export class Arriving {
  private readonly waiting: Buffer[] = [];
  private waitingBytes = 0;
  private hasEnded = false;
  private failure: Error | undefined;
  private wake = (): void => {};

  constructor(private readonly socket: Duplex, private readonly from: URL) {
    socket.on('data', this.take);
    const end = (err?: Error): void => {
      if (!this.hasEnded && err) {
        // Where nobody speaks HTTPS, Bun finds fault with an empty certificate.
        const hasNone = 'cert' in err && typeof err.cert === 'object' && err.cert !== null && Object.keys(err.cert).length === 0;
        const code = hasNone ? 'ECONNREFUSED' : 'code' in err ? err.code : undefined;
        const isLookup = 'syscall' in err && err.syscall === 'getaddrinfo';
        this.failure = typeof code === 'string' ? new NoAnswerError(from, code, err, isLookup) : err;
      }
      this.hasEnded = true;
      this.wake();
    };
    socket.on('end', () => end());
    socket.on('error', end);
    socket.on('close', () => end());
  }

  private readonly take = (part: Buffer): void => {
    this.waiting.push(part);
    this.waitingBytes += part.byteLength;
    if (this.waitingBytes >= MAX_WAITING_BYTES) this.socket.pause();
    // While Bun 1.3 hands over what came on one connection with TLS, nothing may be written to another one: the rest of what
    // came is lost then, and the connection breaks off.
    if (this.socket instanceof TLSSocket) setImmediate(() => this.wake());
    else this.wake();
  };

  /** Nothing is said before the connection stands and the certificate of the other side is known to be right. */
  async untilOpen(anyCertificate = takesEveryCertificate()): Promise<void> {
    const { socket } = this;
    if (!(socket instanceof Socket) || (!socket.connecting && !(socket instanceof TLSSocket))) return;
    await new Promise<void>((resolve) => {
      this.wake = resolve;
      socket.once(socket instanceof TLSSocket ? 'secureConnect' : 'connect', resolve);
    });
    if (this.failure) throw this.failure;
    if (this.hasEnded) throw this.broken();
    if (socket instanceof TLSSocket && !socket.authorized && !anyCertificate) throw new NoAnswerError(this.from, String(socket.authorizationError), undefined);
  }

  /** Somebody else reads on. */
  letGo(): void {
    this.socket.off('data', this.take);
  }

  broken(): Error {
    return new NoAnswerError(this.from, 'ECONNRESET', undefined);
  }

  notHttp(): Error {
    return new NoAnswerError(this.from, 'Malformed_HTTP_Response', undefined);
  }

  /** The next part, or `undefined` when the other side has closed the connection. */
  async next(): Promise<Buffer | undefined> {
    for (;;) {
      const part = this.waiting.shift();
      if (part) {
        this.waitingBytes -= part.byteLength;
        return part;
      }
      if (this.failure) throw this.failure;
      if (this.hasEnded) return undefined;
      this.socket.resume();
      await new Promise<void>((resolve) => { this.wake = resolve; });
    }
  }

  private putBack(rest: Buffer): void {
    if (rest.byteLength === 0) return;
    this.waiting.unshift(rest);
    this.waitingBytes += rest.byteLength;
  }

  /** Up to the next line break, without it. */
  async line(maxBytes: number): Promise<string> {
    const parts: Buffer[] = [];
    let bytes = 0;
    for (;;) {
      const part = await this.next();
      if (!part) throw this.broken();
      const at = part.indexOf(10);
      parts.push(at === -1 ? part : part.subarray(0, at));
      bytes += part.byteLength;
      if (at !== -1) {
        this.putBack(part.subarray(at + 1));
        return Buffer.concat(parts).toString('latin1').replace(/\r$/, '');
      }
      if (bytes > maxBytes) throw this.notHttp();
    }
  }

  /** The next `count` bytes in the parts they arrive in. */
  async *bytes(count: number): AsyncGenerator<Uint8Array> {
    for (let left = count; left > 0;) {
      const part = await this.next();
      if (!part) throw this.broken();
      if (part.byteLength > left) this.putBack(part.subarray(left));
      yield part.subarray(0, left);
      left -= Math.min(left, part.byteLength);
    }
  }

  async *toTheEnd(): AsyncGenerator<Uint8Array> {
    for (let part = await this.next(); part; part = await this.next()) yield part;
  }

  async *chunks(): AsyncGenerator<Uint8Array> {
    for (;;) {
      const size = /^\s*([0-9a-f]{1,12})\s*(?:;|$)/i.exec(await this.line(MAX_HEAD_BYTES))?.[1];
      if (size === undefined) throw this.notHttp();
      const count = Number.parseInt(size, 16);
      if (count === 0) return;
      yield* this.bytes(count);
      await this.line(MAX_HEAD_BYTES);
    }
  }
}

async function readHead(arriving: Arriving): Promise<{ readonly status: number; readonly headers: Headers }> {
  for (;;) {
    const status = Number(/^HTTP\/1\.\d (\d{3})(?: |$)/.exec(await arriving.line(MAX_HEAD_BYTES))?.[1]);
    if (!status) throw arriving.notHttp();
    const headers = new Headers();
    let left = MAX_HEAD_BYTES;
    for (let line = await arriving.line(left); line !== ''; line = await arriving.line(left)) {
      left -= line.length;
      if (left < 0) throw arriving.notHttp();
      const colon = line.indexOf(':');
      if (colon < 1) continue;
      try {
        headers.append(line.slice(0, colon), line.slice(colon + 1).trim());
      } catch {
        // Not a header. Browsers leave it out as well.
      }
    }
    // Before the answer there may be others that say it is coming.
    if (status >= 200) return { status, headers };
  }
}

/** The content as it was before it was packed for the way. */
function contentOf(arriving: Arriving, headers: Headers): AsyncIterable<Uint8Array> {
  const length = headers.get('content-length');
  const content = /\bchunked\b/i.test(headers.get('transfer-encoding') ?? '')
    ? arriving.chunks()
    : length !== null && /^\d+$/.test(length) ? arriving.bytes(Number(length)) : arriving.toTheEnd();
  const unpack = UNPACKERS[headers.get('content-encoding')?.trim().toLowerCase() ?? ''];
  headers.delete('transfer-encoding');
  if (!unpack) return content;
  headers.delete('content-encoding');
  headers.delete('content-length');
  // The reader of the unpacked content hears of an error on the way.
  return pipeline(Readable.from(content, { objectMode: false }), unpack(), () => {});
}

const hostOf = (url: URL): string => url.hostname.replace(/^\[|\]$/g, '');
const portOf = (url: URL): number => Number(url.port) || (url.protocol === 'https:' ? 443 : 80);

interface ConnectionInit {
  /** Goes there first. Only for HTTPS. */
  readonly proxy?: string | undefined;
  /** One of the host's, looked up and checked already. A proxy looks the name up itself. */
  readonly address?: string | undefined;
  /** What the other side is offered to speak, HTTP/1.1 when it isn't said. */
  readonly protocols?: readonly string[] | undefined;
  /** For a server on this computer, which makes its certificate itself. */
  readonly anyCertificate?: boolean | undefined;
}

function connectTo(url: URL, { address, protocols, anyCertificate = takesEveryCertificate() }: ConnectionInit = {}, over?: Socket): Socket {
  const host = hostOf(url);
  const there = { host: address ?? host, port: portOf(url), lookup: lookUpForSocket };
  if (url.protocol !== 'https:') return createConnection(there);
  return connectTls({
    ...(over ? { socket: over } : there),
    ...(protocols ? { ALPNProtocols: [...protocols] } : {}),
    rejectUnauthorized: !anyCertificate,
    ...(/^[\d.]+$|:/.test(host) ? {} : { servername: host }),
  });
}

/** Begins to open a connection. `onOpen` hears of every one there is, as only the caller ends it. */
export async function startConnection(url: URL, init: ConnectionInit, onOpen: (socket: Socket) => void): Promise<Socket> {
  const proxy = url.protocol === 'https:' ? init.proxy : undefined;
  const socket = proxy
    ? await openThrough(new URL(proxy.includes('://') ? proxy : `http://${proxy}`), url, init, onOpen)
    : connectTo(url, init);
  onOpen(socket);
  // Nobody else would notice that the other side has vanished without a word.
  socket.setKeepAlive(true, LOOK_FOR_CONNECTION_MS);
  return socket;
}

async function openThrough(proxy: URL, url: URL, init: ConnectionInit, onOpen: (socket: Socket) => void): Promise<Socket> {
  const socket = connectTo(proxy);
  onOpen(socket);
  const arriving = new Arriving(socket, proxy);
  await arriving.untilOpen();
  const to = `${url.hostname}:${portOf(url)}`;
  const account = proxy.username
    ? `proxy-authorization: Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}\r\n`
    : '';
  socket.write(`CONNECT ${to} HTTP/1.1\r\nhost: ${to}\r\n${account}\r\n`);
  const { status } = await readHead(arriving);
  if (status >= 300) throw new Error(`The proxy ${proxy.host} did not connect to ${to} (HTTP ${status}).`);
  arriving.letGo();
  return connectTo(url, init, socket);
}

/** The proxy of the environment. `fetch` takes it by itself, web sockets and connections of one's own don't. */
export function proxyTo(host: string): string | undefined {
  const { env } = process;
  const isDirect = (env['no_proxy'] || env['NO_PROXY'] || '').split(',').map((entry) => entry.trim().replace(/^\*?\./, ''))
    .some((entry) => entry === '*' || (entry !== '' && (host === entry || host.endsWith(`.${entry}`))));
  return isDirect ? undefined : env['https_proxy'] || env['HTTPS_PROXY'] || undefined;
}

/**
 * A request over a connection of its own, for an answer of any size. `fetch` and `node:http` of Bun go on collecting
 * what arrives while nobody reads it, so that an answer without an end, or one that is written to a slow disk, fills the
 * memory. Here the other side waits instead. It doesn't follow a redirect.
 */
export async function requestHeld(url: URL, init: HeldRequestInit): Promise<Response> {
  const { signal } = init;
  signal.throwIfAborted();
  const sockets: Socket[] = [];
  const end = (): void => {
    signal.removeEventListener('abort', end);
    for (const socket of sockets) {
      socket.on('error', () => {});
      socket.destroy();
    }
  };
  signal.addEventListener('abort', end, { once: true });
  try {
    const socket = await startConnection(url, { proxy: init.proxy }, (opened) => { sockets.push(opened); });
    const arriving = new Arriving(socket, url);
    await arriving.untilOpen();
    const { localAddress, remoteAddress, remotePort } = socket;
    // Over a network nothing arrives that fast, and with so little on the way it would be slower.
    if (remoteAddress && remotePort && remoteAddress === localAddress) makePausable(remoteAddress, remotePort);
    const headers: Record<string, string> = {
      host: url.host,
      'user-agent': 'GoodVibes',
      'accept-encoding': 'identity',
      connection: 'close',
      ...init.headers,
      ...(init.body === undefined ? {} : { 'content-length': String(Buffer.byteLength(init.body)) }),
    };
    const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value.replace(/[\r\n]+/g, ' ')}\r\n`);
    socket.write(`${init.method ?? 'GET'} ${url.pathname}${url.search} HTTP/1.1\r\n${lines.join('')}\r\n${init.body ?? ''}`);
    const { status, headers: answered } = await readHead(arriving);
    if (status === 204 || status === 205 || status === 304) {
      end();
      return new Response(null, { status, headers: answered });
    }
    const parts = contentOf(arriving, answered)[Symbol.asyncIterator]();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await parts.next();
          if (!done) return controller.enqueue(value);
          end();
          controller.close();
        } catch (err) {
          end();
          controller.error(signal.aborted ? signal.reason : err);
        }
      },
      cancel: end,
    }, { highWaterMark: 0 });
    return new Response(body, { status, headers: answered });
  } catch (err) {
    end();
    throw signal.aborted ? signal.reason : err;
  }
}
