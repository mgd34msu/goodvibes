/**
 * Requests over HTTP/2. `fetch` and `node:http` of Bun speak HTTP/1.1, and some services take nothing else than HTTP/2,
 * such as the one of Apple for notifications.
 */
import { connect, type ClientHttp2Session, type ClientHttp2Stream, type IncomingHttpHeaders } from 'node:http2';
import type { Socket } from 'node:net';
import { TLSSocket } from 'node:tls';
import { proxyTo, startConnection } from './pinned-http-request.ts';
import { unrefTimer } from './spawn.ts';
import { inWords, NoAnswerError, overAnyAddress, type PinnedRequestInit } from './ssrf.ts';
import { abortReason } from './abortable-wait.ts';

/** Apple takes many connections one after the other for an attack, so each waits a while for the next request. */
const WAITS_MS = 60_000;

interface Waiting {
  readonly origin: string;
  readonly session: ClientHttp2Session;
  readonly end: () => void;
}

/** The open connections that nobody uses. Each serves one request at a time. */
const waiting = new Set<Waiting>();

function takeWaiting(origin: string): ClientHttp2Session | undefined {
  for (const each of waiting) {
    if (each.origin !== origin) continue;
    each.end();
    if (!each.session.closed && !each.session.destroyed) return each.session;
  }
  return undefined;
}

function putAside(origin: string, session: ClientHttp2Session): void {
  if (session.closed || session.destroyed) return;
  const timer = setTimeout(() => session.close(), WAITS_MS);
  unrefTimer(timer);
  session.unref();
  const each: Waiting = {
    origin,
    session,
    end: () => {
      clearTimeout(timer);
      session.off('close', each.end);
      session.off('goaway', each.end);
      waiting.delete(each);
      session.ref();
    },
  };
  session.once('close', each.end);
  session.once('goaway', each.end);
  waiting.add(each);
}

interface Way {
  readonly proxy?: string | undefined;
  readonly address?: string | undefined;
}

async function openSession(url: URL, way: Way, signal: AbortSignal | undefined): Promise<ClientHttp2Session> {
  const sockets: Socket[] = [];
  let giveUp = (_err: unknown): void => {};
  const end = (err: unknown): void => {
    for (const socket of sockets) {
      socket.on('error', () => {});
      socket.destroy();
    }
    giveUp(err);
  };
  const stop = (): void => end(abortReason(signal));
  signal?.addEventListener('abort', stop, { once: true });
  try {
    if (signal?.aborted) throw abortReason(signal);
    const socket = await startConnection(url, { ...way, protocols: ['h2'] }, (opened) => { sockets.push(opened); });
    socket.once('secureConnect', () => {
      if (socket instanceof TLSSocket && socket.authorized && socket.alpnProtocol !== 'h2') end(new Error(`${url.host} does not speak HTTP/2.`));
    });
    const session = connect(url.origin, { createConnection: () => socket });
    await new Promise<void>((resolve, reject) => {
      giveUp = reject;
      session.once('connect', () => resolve());
      session.on('error', reject);
      session.once('close', () => reject(new NoAnswerError(url, 'ECONNRESET', undefined)));
    });
    return session;
  } catch (err) {
    end(err);
    throw signal?.aborted ? abortReason(signal) : inWords(err, url);
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}

function headersOf(sent: IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(sent)) {
    if (name.startsWith(':') || value === undefined) continue;
    for (const each of Array.isArray(value) ? value : [value]) headers.append(name, each);
  }
  return headers;
}

/** The answer to one request. `end` hears once it is over, and whether the connection can serve another one. */
function answerOf(url: URL, stream: ClientHttp2Stream, signal: AbortSignal | undefined, end: (isUsable: boolean) => void): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    let body: ReadableStreamDefaultController<Uint8Array> | undefined;
    let isOver = false;
    let isDropped = false;
    const settle = (isUsable: boolean): boolean => {
      if (isOver) return false;
      isOver = true;
      signal?.removeEventListener('abort', stop);
      end(isUsable);
      return true;
    };
    const fail = (err: unknown): void => {
      if (!settle(false)) return;
      body?.error(err);
      reject(err);
    };
    const stop = (): void => fail(abortReason(signal));
    if (signal?.aborted) return stop();
    signal?.addEventListener('abort', stop, { once: true });
    stream.on('error', (err) => fail(inWords(err, url)));
    stream.on('close', () => fail(new NoAnswerError(url, 'ECONNRESET', undefined)));
    stream.on('end', () => {
      if (body && settle(true) && !isDropped) body.close();
    });
    stream.on('response', (sent) => {
      const status = sent[':status'] ?? 500;
      const content = new ReadableStream<Uint8Array>({
        start: (controller) => { body = controller; },
        pull: () => { stream.resume(); },
        // Most answers that nobody reads have ended by then. One that is broken off holds up the next one on its connection.
        cancel: () => {
          isDropped = true;
          stream.session?.unref();
          stream.resume();
        },
      });
      stream.on('data', (part: Uint8Array) => {
        if (isDropped) settle(false);
        if (isOver) return;
        body?.enqueue(new Uint8Array(part));
        if ((body?.desiredSize ?? 0) <= 0) stream.pause();
      });
      const isEmpty = [204, 205, 304].includes(status);
      if (isEmpty) void content.cancel();
      resolve(new Response(isEmpty ? null : content, { status, headers: headersOf(sent) }));
    });
  });
}

/**
 * The same as `pinnedHttpRequestAnyAddress`, over HTTP/2: to the addresses that were looked up and checked before, or
 * through the proxy of the environment.
 */
export async function pinnedHttp2Request(url: URL, addresses: readonly string[], init: PinnedRequestInit = {}): Promise<Response> {
  const { signal, body } = init;
  const proxy = proxyTo(url.hostname);
  const session = takeWaiting(url.origin) ?? await (proxy
    ? openSession(url, { proxy }, signal)
    : overAnyAddress(url, addresses, signal, () => true, (address) => openSession(url, { address }, signal)));
  const stream = session.request({
    ...Object.fromEntries(Object.entries(init.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value])),
    ':method': init.method ?? 'GET',
    ':path': `${url.pathname}${url.search}`,
    ':scheme': url.protocol.slice(0, -1),
    ':authority': url.host,
  });
  const answer = answerOf(url, stream, signal, (isUsable) => {
    if (isUsable) putAside(url.origin, session);
    // Nobody knows whether the other side is still there.
    else session.destroy();
  });
  stream.end(body);
  return answer;
}
