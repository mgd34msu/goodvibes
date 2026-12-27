import { existsSync } from 'node:fs';
import { endThread, startThread } from '@goodvibes/sandbox';
import type { LongCheck, LongCheckAnswer } from './policy-gate-eval.ts';

const BUNDLED_WORKER = '/$bunfs/root/packages/policy/src/never-run-worker-entry.js';

function workerFile(): string | URL {
  return import.meta.url.includes('/$bunfs/') && existsSync(BUNDLED_WORKER)
    ? BUNDLED_WORKER
    : new URL('./never-run-worker-entry.ts', import.meta.url);
}

/** Each check has a thread of its own, so that none waits for another one. Nothing comes back when it is stopped: the thread ends at once then. */
export function checkInThread(check: LongCheck, stop: AbortSignal | undefined): Promise<LongCheckAnswer | undefined> {
  if (stop?.aborted) return Promise.resolve(undefined);
  // By itself a thread sees the variables that this program was started with.
  const env = Object.fromEntries(Object.entries(process.env).flatMap(([name, value]) => (value === undefined ? [] : [[name, value] as const])));
  const worker = startThread(workerFile(), { env });
  const { promise, resolve, reject } = Promise.withResolvers<LongCheckAnswer | undefined>();
  const onStop = (): void => resolve(undefined);
  stop?.addEventListener('abort', onStop, { once: true });
  worker.onmessage = ({ data }: MessageEvent<LongCheckAnswer>) => resolve(data);
  worker.onerror = ({ message }) => reject(new Error(message));
  worker.addEventListener('close', () => reject(new Error('The check for what is never run ended before it was done')));
  worker.postMessage(check);
  return promise.finally(() => {
    stop?.removeEventListener('abort', onStop);
    void endThread(worker);
  });
}
