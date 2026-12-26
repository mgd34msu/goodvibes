/** Asks in a thread who holds a connection. */
import { existsSync } from 'node:fs';
import { endThread, startThread } from './busy-threads.ts';
import { currentMarking } from './connection-holder.ts';
import type { AskedConnection, HolderQuestion } from './holder-worker-entry.ts';
import { unrefTimer } from './spawn.ts';

const BUNDLED_WORKER = '/$bunfs/root/packages/sandbox/src/holder-worker-entry.js';

function workerFile(): string | URL {
  return import.meta.url.includes('/$bunfs/') && existsSync(BUNDLED_WORKER)
    ? BUNDLED_WORKER
    : new URL('./holder-worker-entry.ts', import.meta.url);
}

/** After this long without a question the thread and its memory are given back. */
const IDLE_MS = 60_000;

interface Asked {
  readonly connection: AskedConnection;
  readonly answer: (isUsers: boolean) => void;
}

let thread: Worker | undefined;
let idle: ReturnType<typeof setTimeout> | undefined;
let underway: readonly Asked[] = [];
/** Asked while the thread is at work. It looks for all of them at once afterwards. */
let waiting: Asked[] = [];

function startHolderThread(): Worker {
  const worker = startThread(workerFile());
  // Whoever asks has a connection open. The thread alone is no reason to go on.
  unrefTimer(worker);
  worker.onmessage = ({ data }: MessageEvent<readonly boolean[]>) => answerAll(data);
  worker.onerror = () => {
    if (thread !== worker) return;
    stopThread();
    answerAll([]);
  };
  return worker;
}

function stopThread(): void {
  clearTimeout(idle);
  if (thread) void endThread(thread);
  thread = undefined;
}

/** What has no answer because the thread failed is not known to be the user's. */
function answerAll(areUsers: readonly boolean[]): void {
  const asked = underway;
  underway = [];
  asked.forEach(({ answer }, index) => answer(areUsers[index] === true));
  askNext();
}

function askNext(): void {
  if (underway.length > 0) return;
  clearTimeout(idle);
  if (waiting.length === 0) {
    idle = setTimeout(stopThread, IDLE_MS);
    unrefTimer(idle);
    return;
  }
  underway = waiting;
  waiting = [];
  thread ??= startHolderThread();
  thread.postMessage({ marking: currentMarking(), connections: underway.map(({ connection }) => connection) } satisfies HolderQuestion);
}

/**
 * Whether only programs of the user hold the other end of a connection from this computer: not the service, nothing it has started,
 * nothing that came in over SSH, and nothing of another account. When that can't be found out, the answer is no.
 */
export function isUsersConnection(connection: AskedConnection): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  waiting.push({ connection, answer: resolve });
  askNext();
  return promise;
}
