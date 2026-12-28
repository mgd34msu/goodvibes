/** Has a thread read what a long script says before it runs, so that nobody else waits for it. */
import { endThread, freeMemory } from '@goodvibes/sandbox';
import { giveBackThread, takeThread } from './waiting-threads.ts';

/** What the thread answers, or why the script can't run. */
export type FromScriptThread<Answer> = { readonly answer: Answer } | { readonly problem: string };

/** Longer scripts go to a thread. */
export const QUICK_CHARS = 32 * 1024;
const LOOK_AT_MEMORY_EVERY_MS = 50;

/** `file`: the entry of the thread, which gets one script after the other and answers each with one message. */
export async function askScriptThread<Answer>(file: string | URL, script: unknown, signal: AbortSignal): Promise<Answer> {
  signal.throwIfAborted();
  const worker = takeThread(file);
  const { promise, resolve, reject } = Promise.withResolvers<Answer>();
  let isThreadDone = false;
  const stop = (): void => reject(signal.reason);
  const closed = (): void => reject(new Error('This script could not be read.'));
  signal.addEventListener('abort', stop, { once: true });
  worker.onmessage = ({ data }: MessageEvent<FromScriptThread<Answer>>) => {
    isThreadDone = true;
    if ('problem' in data) reject(new Error(data.problem));
    else resolve(data.answer);
  };
  worker.onerror = ({ message }) => reject(new Error(message || 'This script could not be read.'));
  worker.addEventListener('close', closed, { once: true });
  // A short query can ask for so many comparisons that they would take up all the memory there is, and GoodVibes with it.
  const before = process.memoryUsage.rss();
  const most = freeMemory() / 2;
  const looks = setInterval(() => {
    if (process.memoryUsage.rss() - before > most) reject(new Error('There is not enough free memory to read this. Split it into smaller parts.'));
  }, LOOK_AT_MEMORY_EVERY_MS);
  try {
    worker.postMessage(script);
    return await promise;
  } finally {
    clearInterval(looks);
    signal.removeEventListener('abort', stop);
    worker.removeEventListener('close', closed);
    if (isThreadDone) giveBackThread(worker);
    else void endThread(worker);
  }
}
