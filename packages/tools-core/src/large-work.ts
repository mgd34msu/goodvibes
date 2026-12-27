/** Has a thread do what takes longer than others can wait. */
import { existsSync } from 'node:fs';
import { endThread, startThread } from '@goodvibes/sandbox';
import type { ChangeAnswer, ChangeRequest, SiteAnswer } from './change-worker-entry.ts';
import type { IsIntended } from './changed-bytes.ts';
import type { SiteDecision } from './edit-match.ts';

/** What is larger goes to a thread. */
export const SMALL_BYTES = 1024 * 1024;
const BUNDLED_WORKER = '/$bunfs/root/packages/tools-core/src/change-worker-entry.js';

function workerFile(): string | URL {
  return import.meta.url.includes('/$bunfs/') && existsSync(BUNDLED_WORKER)
    ? BUNDLED_WORKER
    : new URL('./change-worker-entry.ts', import.meta.url);
}

export type LastAnswer = Exclude<ChangeAnswer, { readonly asked: unknown }>;

/** The bytes of a file belong to the thread from then on, when they have their memory for themselves. Those of a page stay. */
export async function inThread(request: ChangeRequest, signal: AbortSignal, isIntended?: IsIntended): Promise<LastAnswer> {
  signal.throwIfAborted();
  const worker = startThread(workerFile());
  const { promise, resolve, reject } = Promise.withResolvers<LastAnswer>();
  const stop = (): void => reject(signal.reason);
  signal.addEventListener('abort', stop, { once: true });
  worker.onmessage = ({ data }: MessageEvent<ChangeAnswer>) => {
    if ('problem' in data) return reject(new Error(data.problem));
    if (!('asked' in data)) return resolve(data);
    const tell = (answer: SiteDecision): void => worker.postMessage({ isIntended: answer } satisfies SiteAnswer);
    void (isIntended?.(data.asked) ?? Promise.resolve(false)).then(tell, () => tell(false));
  };
  worker.onerror = ({ message }) => reject(new Error(message || 'It could not be done.'));
  try {
    const bytes = 'page' in request ? undefined : request.bytes;
    worker.postMessage(request, bytes && bytes.byteLength === bytes.buffer.byteLength ? [bytes.buffer] : []);
    return await promise;
  } finally {
    signal.removeEventListener('abort', stop);
    void endThread(worker);
  }
}
