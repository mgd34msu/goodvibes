/** Starts the thread that reads pictures. It is there only while it has something to do. */
import { existsSync } from 'node:fs';
import type { MediaAnswer, MediaRequest } from './media-worker-entry.ts';
import type { Picture } from './pictures.ts';

/** A large picture takes much memory while it is read. */
const MAX_AT_ONCE = 2;
const BUNDLED_WORKER = 'root/packages/documents/src/media-worker-entry.js';

const waiting: Array<() => void> = [];
let active = 0;

function workerFile(): string | URL {
  // Where a compiled program has its files, on Windows as the second.
  const folder = import.meta.url.includes('/$bunfs/') ? '/$bunfs/' : import.meta.url.includes('/~BUN/') ? 'B:/~BUN/' : undefined;
  return folder && existsSync(`${folder}${BUNDLED_WORKER}`)
    ? `${folder}${BUNDLED_WORKER}`
    : new URL('./media-worker-entry.ts', import.meta.url);
}

/** Runs `start` and fails as soon as `signal` says stop. */
async function untilStopped<T>(
  signal: AbortSignal | undefined,
  start: (resolve: (value: T) => void, reject: (err: unknown) => void) => void,
): Promise<T> {
  signal?.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const onAbort = (): void => reject(signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    start(resolve, reject);
    return await promise;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

async function takeTurn(signal: AbortSignal | undefined): Promise<void> {
  if (active < MAX_AT_ONCE) {
    active += 1;
    return;
  }
  let go: (() => void) | undefined;
  try {
    await untilStopped<void>(signal, (resolve) => {
      go = () => resolve();
      waiting.push(go);
    });
  } catch (err) {
    const at = go ? waiting.indexOf(go) : -1;
    if (at >= 0) waiting.splice(at, 1);
    else endTurn();
    throw err;
  }
}

function endTurn(): void {
  const next = waiting.shift();
  if (next) next();
  else active -= 1;
}

export async function readInWorker(request: MediaRequest, signal?: AbortSignal): Promise<readonly Picture[]> {
  signal?.throwIfAborted();
  await takeTurn(signal);
  let worker: Worker | undefined;
  try {
    return await untilStopped<readonly Picture[]>(signal, (resolve, reject) => {
      worker = new Worker(workerFile(), { type: 'module' });
      worker.onmessage = ({ data }: MessageEvent<MediaAnswer>) => {
        if ('pictures' in data) resolve(data.pictures);
        else reject(new Error(data.error));
      };
      worker.onerror = (event) => reject(new Error(event.message || 'It could not be read.'));
      worker.postMessage(request);
    });
  } finally {
    worker?.terminate();
    endTurn();
  }
}
