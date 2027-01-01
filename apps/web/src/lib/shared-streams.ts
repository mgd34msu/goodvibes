/**
 * Opens event streams that go over one connection for all tabs. A browser opens no more than six to one address, so with a
 * stream of its own for each, the seventh tab would wait for good, and before it every call of the others.
 */
import type { EventsAsk, FromHub, NoConnection, Port, ToHub } from './events-hub.ts';
import { portAtFrontTab } from './tab-leader.ts';

type HubPort = Port<ToHub, FromHub>;

interface SharedStream {
  readonly over: string;
  readonly as: number;
  readonly body: ReadableStream<Uint8Array<ArrayBuffer>>;
  readonly leave: () => void;
}

const GONE = 410;

/**
 * Undefined where the browser has no shared workers, or can't load this one. Those of the desktop app say `null` where they
 * are asked which page they belong to, so the service doesn't answer them.
 */
function portAtWorker(ask: EventsAsk): Promise<HubPort | undefined> {
  return new Promise((resolve) => {
    if (typeof SharedWorker === 'undefined' || !location.protocol.startsWith('http')) {
      resolve(undefined);
      return;
    }
    try {
      const worker = new SharedWorker(new URL('./events-hub.worker.ts', import.meta.url), { type: 'module', name: 'goodvibes-events' });
      worker.onerror = () => resolve(undefined);
      worker.port.onmessage = () => resolve(worker.port);
      worker.port.postMessage(ask);
    } catch {
      resolve(undefined);
    }
  });
}

async function openPort(ask: EventsAsk): Promise<HubPort | undefined> {
  const port = await portAtWorker(ask);
  if (port) return port;
  return typeof BroadcastChannel === 'undefined' ? undefined : portAtFrontTab(ask);
}

/** The same, for as long as the stream is wanted. */
function wantedPort(ask: EventsAsk, signal: AbortSignal | undefined): Promise<HubPort | undefined> {
  return new Promise((resolve, reject) => {
    const giveUp = (): void => reject(signal?.reason);
    signal?.addEventListener('abort', giveUp, { once: true });
    openPort(ask).then((port) => {
      signal?.removeEventListener('abort', giveUp);
      if (signal?.aborted) {
        port?.postMessage('left');
        port?.close();
      }
      resolve(port);
    }, reject);
    if (signal?.aborted) giveUp();
  });
}

/** What comes over this port as a stream, once its connection is open. */
function streamAt(port: HubPort, signal: AbortSignal | undefined): Promise<SharedStream | NoConnection> {
  return new Promise((resolve) => {
    let isOver = false;
    let onOver = (): void => {};
    const finish = (isLeft: boolean): void => {
      if (isOver) return;
      isOver = true;
      signal?.removeEventListener('abort', leave);
      window.removeEventListener('pagehide', leave);
      if (isLeft) port.postMessage('left');
      port.close();
      onOver();
      resolve('not reached');
    };
    const leave = (): void => finish(true);
    let give = (_piece: Uint8Array<ArrayBuffer>): void => {};
    const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
      start: (controller) => {
        give = (piece) => controller.enqueue(piece);
        onOver = () => { if (signal?.aborted) controller.error(signal.reason); else controller.close(); };
      },
      cancel: () => {
        onOver = () => {};
        leave();
      },
    });
    port.onmessage = ({ data }) => {
      if (typeof data === 'object' && 'piece' in data) {
        port.postMessage('took');
        give(data.piece);
      } else if (typeof data === 'object' && 'over' in data) {
        resolve({ ...data, body, leave });
      } else {
        if (data !== 'ended' && data !== 'taken') resolve(data);
        finish(false);
      }
    };
    signal?.addEventListener('abort', leave, { once: true });
    window.addEventListener('pagehide', leave);
    if (signal?.aborted) leave();
  });
}

export async function openSharedStream(url: string, init: RequestInit): Promise<Response> {
  const signal = init.signal ?? undefined;
  const base = url.slice(0, url.indexOf('/api/events?'));
  let notOver: string | undefined;
  for (;;) {
    const port = await wantedPort({ base, headers: Object.fromEntries(new Headers(init.headers)), notOver }, signal);
    const stream = port ? await streamAt(port, signal) : 'unknown';
    signal?.throwIfAborted();
    if (stream === 'unknown') return fetch(url, init);
    if (stream === 'not reached') throw new TypeError('Failed to fetch');
    if ('status' in stream) return new Response(stream.body, { status: stream.status });
    let answer: Response;
    try {
      answer = await fetch(`${url}&over=${stream.over}&as=${stream.as}`, init);
    } catch (err) {
      stream.leave();
      throw err;
    }
    if (answer.ok) {
      void answer.text().catch(() => {});
      return new Response(stream.body);
    }
    stream.leave();
    if (answer.status !== GONE) return answer;
    // The service has started anew since that connection was opened
    if (notOver !== undefined) return fetch(url, init);
    notOver = stream.over;
  }
}
