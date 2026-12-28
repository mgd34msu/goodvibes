/**
 * The threads that the scripts of code mode run in. Bun 1.3 keeps some of the memory of every thread that has ended, so one that
 * is done with its script waits for the next one, which gets a sandbox of its own there.
 */
import { unrefTimer } from '@goodvibes/contracts';
import { endThread, startThread } from '@goodvibes/sandbox';

/** One thread waits for as long as GoodVibes runs. The others, from scripts that ran side by side, wait this long. */
const IDLE_MS = 10 * 60_000;

interface WaitingThread {
  readonly worker: Worker;
  readonly end: ReturnType<typeof setTimeout>;
}

/** The one that has waited longest is first. */
let waiting: WaitingThread[] = [];

function forget(worker: Worker): void {
  waiting = waiting.filter((one) => one.worker !== worker);
}

/** `file`: the entry of the thread, the same one each time. Whoever takes a thread gives it back, or ends it with `endThread`. */
export function takeThread(file: string): Worker {
  const last = waiting.pop();
  if (!last) {
    const worker = startThread(file);
    worker.addEventListener('close', () => forget(worker), { once: true });
    return worker;
  }
  clearTimeout(last.end);
  last.worker.ref();
  return last.worker;
}

/** For a thread that has said that its script is done. */
export function giveBackThread(worker: Worker): void {
  worker.onmessage = null;
  worker.onmessageerror = null;
  worker.onerror = () => {
    forget(worker);
    void endThread(worker);
  };
  // A thread that waits is no reason for the program to go on.
  worker.unref();
  const end = setTimeout(() => {
    if (waiting.length === 1) return;
    forget(worker);
    void endThread(worker);
  }, IDLE_MS);
  unrefTimer(end);
  waiting.push({ worker, end });
}
