/**
 * The threads that the scripts of code mode run in, and those that read a long script first. Bun 1.3 keeps some of the memory of
 * every thread that has ended, so one that is done with its script waits for the next one.
 */
import { unrefTimer } from '@goodvibes/contracts';
import { endThread, keepGoingFor, startThread } from '@goodvibes/sandbox';

/** One thread of each kind waits for as long as GoodVibes runs. The others, from scripts that ran side by side, wait this long. */
const IDLE_MS = 10 * 60_000;

interface WaitingThread {
  readonly file: string;
  readonly worker: Worker;
  readonly end: ReturnType<typeof setTimeout>;
}

/** The one that has waited longest is first. */
let waiting: WaitingThread[] = [];
const files = new WeakMap<Worker, string>();

function forget(worker: Worker): void {
  waiting = waiting.filter((one) => one.worker !== worker);
}

/** `file`: the entry of the thread. Whoever takes a thread gives it back, or ends it with `endThread`. */
export function takeThread(file: string | URL): Worker {
  const entry = String(file);
  const last = waiting.findLast((one) => one.file === entry);
  if (!last) {
    const worker = startThread(file);
    files.set(worker, entry);
    worker.addEventListener('close', () => forget(worker), { once: true });
    return worker;
  }
  forget(last.worker);
  clearTimeout(last.end);
  keepGoingFor(last.worker, true);
  return last.worker;
}

/** For a thread that has said that its script is done. */
export function giveBackThread(worker: Worker): void {
  const file = files.get(worker)!;
  worker.onmessage = null;
  worker.onmessageerror = null;
  worker.onerror = () => {
    forget(worker);
    void endThread(worker);
  };
  // A thread that waits is no reason for the program to go on.
  keepGoingFor(worker, false);
  const end = setTimeout(() => {
    if (waiting.filter((one) => one.file === file).length === 1) return;
    forget(worker);
    void endThread(worker);
  }, IDLE_MS);
  unrefTimer(end);
  waiting.push({ file, worker, end });
}
