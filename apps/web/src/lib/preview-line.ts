/** The line on which this page carries connections for previews to the service, see `PIPES_PATH`. */
import { newIdempotencyKey, type GoodVibesClient } from '@goodvibes/client-runtime';
import { MAX_PIPES_REQUESTS, nextRequest, Pipes, PIPES_NAME_PREFIX, PIPES_PATH, PIPES_SILENT_MS } from '@goodvibes/contracts/preview-pipes';
import { resolveClientAuthToken } from './auth-token.ts';
import { resolveDaemonBaseUrlForPreviewTunnel } from './preview-tunnel-client.ts';

/** The service says something three times as often, so nothing arrives any more. */
const LOST_AFTER_MS = 3 * PIPES_SILENT_MS;
const AGAIN_MS = 1_000;

/** Comes back once the app is connected. */
async function connected(client: GoodVibesClient, signal: AbortSignal): Promise<void> {
  const done = new AbortController();
  await new Promise<void>((resolve, reject) => {
    const look = (): void => { if (client.getState().connection === 'connected') resolve(); };
    const stop = client.subscribeState(look);
    done.signal.addEventListener('abort', stop, { once: true });
    signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true, signal: done.signal });
    signal.throwIfAborted();
    look();
  }).finally(() => done.abort());
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

class RefusedLineError extends Error {}

function checked(answer: Response): Response {
  if (answer.status === 401 || answer.status === 403) throw new RefusedLineError();
  if (!answer.ok) throw new Error('The line could not be opened.');
  return answer;
}

/** One end of a line that is being opened. */
interface End {
  readonly headers: { readonly authorization?: string };
  readonly signal: AbortSignal;
  readonly heard: (bytes: Uint8Array) => void;
  readonly lose: () => void;
}

type Send = (part: Uint8Array<ArrayBuffer>) => void;

/**
 * Directly to the service. Not as an answer that doesn't end, as over the relay: of a piece on such a one WebKitGTK may hold
 * back all but the beginning until the next one arrives.
 */
async function bySocket(base: string, { headers, signal, heard, lose }: End): Promise<Send> {
  const asked = checked(await fetch(base + PIPES_PATH, { method: 'POST', headers, credentials: 'include', cache: 'no-store', signal }));
  const { name } = await asked.json() as { readonly name: string };
  const socket = new WebSocket(base.replace(/^http/, 'ws') + PIPES_PATH, PIPES_NAME_PREFIX + name);
  socket.binaryType = 'arraybuffer';
  socket.onmessage = ({ data }: MessageEvent<ArrayBuffer>) => heard(new Uint8Array(data));
  socket.onclose = lose;
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve();
    signal.addEventListener('abort', () => {
      socket.close();
      reject(signal.reason as Error);
    }, { once: true });
    signal.throwIfAborted();
  });
  return (part) => socket.send(part);
}

/** Over a relay, or another way that carries only requests and their answers. `base` is undefined for the relay. */
async function byRequests(client: GoodVibesClient, base: string | undefined, { headers, signal, heard, lose }: End): Promise<Send> {
  const ask = async (body?: Uint8Array<ArrayBuffer>): Promise<Response> => {
    const request = { method: body ? 'POST' : 'GET', headers: { ...headers, ...(body ? { 'content-type': 'application/octet-stream' } : {}) }, ...(body ? { body } : {}), signal };
    if (base !== undefined) return await fetch(base + path, { ...request, credentials: 'include', cache: 'no-store' });
    const tunnel = client.getRelayTunnel();
    if (!tunnel?.isConnected) throw new Error('The connection over the relay is not there.');
    return await tunnel.fetch(path, request);
  };
  const path = `${PIPES_PATH}?line=${newIdempotencyKey()}`;
  const { body } = checked(await ask());
  void (async () => {
    const reader = body!.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      heard(value);
    }
  })().catch(() => { /* As good as over. */ }).finally(lose);

  const waiting: Uint8Array[] = [];
  const unanswered = new Set<number>();
  let nth = 0;
  const post = async (): Promise<void> => {
    const own = nth;
    nth += 1;
    unanswered.add(own);
    const { ok } = await ask(nextRequest(own, waiting));
    if (!ok) throw new Error('The line is no longer open.');
    unanswered.delete(own);
    send();
  };
  const send = (): void => {
    while (waiting.length > 0 && !signal.aborted && nth - Math.min(nth, ...unanswered) < MAX_PIPES_REQUESTS) {
      // Nobody knows whether it has arrived, so it can't be sent again.
      post().catch(lose);
    }
  };
  return (part) => {
    waiting.push(part);
    // What is said at the same time goes out together.
    if (waiting.length === 1) queueMicrotask(send);
  };
}

export class PreviewLine {
  private readonly over = new AbortController();
  private opened: Promise<Pipes> | undefined;

  constructor(private readonly client: GoodVibesClient) {}

  /**
   * Opened when it is first needed, and again after it was lost. While the app has no connection this waits for one. Rejects
   * when the service lets this app carry nothing.
   */
  pipes(): Promise<Pipes> {
    return this.opened ??= this.open().catch((err: unknown) => {
      this.opened = undefined;
      throw err;
    });
  }

  close(): void {
    this.over.abort();
  }

  private async open(): Promise<Pipes> {
    for (;;) {
      await connected(this.client, this.over.signal);
      const pipes = await this.begin().catch((err: unknown) => {
        this.over.signal.throwIfAborted();
        if (err instanceof RefusedLineError) throw err;
      });
      if (pipes) return pipes;
      await pause(AGAIN_MS);
    }
  }

  private async begin(): Promise<Pipes> {
    const lost = new AbortController();
    const lose = (): void => lost.abort();
    const signal = AbortSignal.any([lost.signal, this.over.signal]);
    let silence = setTimeout(lose, LOST_AFTER_MS);
    let send: Send = () => {};
    const pipes = new Pipes((part) => send(part));
    signal.addEventListener('abort', () => {
      clearTimeout(silence);
      pipes.lose();
    }, { once: true });
    const heard = (bytes: Uint8Array): void => {
      if (signal.aborted) return;
      clearTimeout(silence);
      silence = setTimeout(lose, LOST_AFTER_MS);
      try {
        pipes.take(bytes);
      } catch {
        lose();
      }
    };
    const token = resolveClientAuthToken(this.client);
    const end: End = { headers: token ? { authorization: `Bearer ${token}` } : {}, signal, heard, lose };
    const base = resolveDaemonBaseUrlForPreviewTunnel(this.client);
    try {
      // Where the app itself has no socket, there is none for this either
      const isWithoutSocket = this.client.getActiveTransport() === 'sse';
      send = await (base === null || isWithoutSocket ? byRequests(this.client, base ?? undefined, end) : bySocket(base, end));
      signal.throwIfAborted();
    } catch (err) {
      lose();
      throw err;
    }
    signal.addEventListener('abort', () => { this.opened = undefined; }, { once: true });
    return pipes;
  }
}
