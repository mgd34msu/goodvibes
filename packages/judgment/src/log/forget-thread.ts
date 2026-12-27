import { existsSync } from 'node:fs';
import { endThread, startThread, unrefTimer } from '@goodvibes/sandbox';
import type { ForgetJob, ForgetReply } from './forget-worker-entry.ts';

const BUNDLED_WORKER = '/$bunfs/root/packages/judgment/src/log/forget-worker-entry.js';

function workerFile(): string | URL {
  return import.meta.url.includes('/$bunfs/') && existsSync(BUNDLED_WORKER)
    ? BUNDLED_WORKER
    : new URL('./forget-worker-entry.ts', import.meta.url);
}

/**
 * Deletes old decisions in a thread of its own (`SqliteDecisionLog.forget`). When it is stopped, what is deleted so far
 * is deleted and the rest is there. Says whether it is done with all of it.
 */
export function forgetDecisions(job: ForgetJob, stop: AbortSignal): Promise<boolean> {
  return new Promise((done, failed) => {
    if (stop.aborted) return done(false);
    const worker = startThread(workerFile());
    // The thread alone is no reason for the program to go on.
    unrefTimer(worker);
    const askToStop = (): void => worker.postMessage('stop');
    const end = (tell: () => void): void => {
      stop.removeEventListener('abort', askToStop);
      void endThread(worker);
      tell();
    };
    stop.addEventListener('abort', askToStop, { once: true });
    worker.onmessage = ({ data }: MessageEvent<ForgetReply>) => end(() => {
      if ('error' in data) failed(new Error(data.error));
      else done(data.isDone);
    });
    worker.onerror = ({ message }) => end(() => failed(new Error(message)));
    worker.postMessage(job);
  });
}
