/*
 * Starts threads and ends them. Bun 1.3 comes down with the whole program when a thread is ended while it loads its files
 * (oven-sh/bun#41022), or while Bun does something for it in the background, such as reading a file.
 */
import { shortenCrashFile } from './crash-log-trim.ts';
import { IS_ENDING, UNDERWAY } from './worker-thread-state.ts';
import { endWithout } from './program-end.ts';

interface Thread {
  readonly shared: Int32Array;
  readonly closed: Promise<void>;
  isLoading: boolean;
}

const threads = new WeakMap<Worker, Thread>();

/** Whether the program goes on for as long as this thread runs. */
export function keepGoingFor(worker: Worker, isWanted: boolean): void {
  // What the types of a browser know of a thread doesn't have these.
  const thread: Worker & { ref?(): void; unref?(): void } = worker;
  if (isWanted) thread.ref?.();
  else thread.unref?.();
}

/** Starts a thread that `endThread` can end at any time. What it does in the background goes through `inBackground`. */
export function startThread(file: string | URL, options?: WorkerOptions): Worker {
  // Most threads read files that somebody else has made, and one of those can bring down the whole program.
  shortenCrashFile();
  const shared = new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT));
  const settings: WorkerOptions & { readonly workerData: Int32Array } = { type: 'module', ...options, workerData: shared };
  const worker = new Worker(file, settings);
  const { promise: closed, resolve } = Promise.withResolvers<void>();
  const thread: Thread = { shared, closed, isLoading: true };
  threads.set(worker, thread);
  worker.addEventListener('open', () => { thread.isLoading = false; }, { once: true });
  // Nobody is told of the end of a thread who asks only afterwards.
  worker.addEventListener('close', () => resolve(), { once: true });
  endWithout(worker, () => thread.isLoading || Atomics.load(shared, UNDERWAY) > 0);
  return worker;
}

/**
 * Ends a thread as soon as that is safe: at once when it computes or has nothing to do, and otherwise when its files are
 * loaded and what it does in the background is done. It may still say something until then. Settles when it has ended.
 */
export function endThread(worker: Worker): Promise<void> {
  const { shared, closed, isLoading } = threads.get(worker)!;
  Atomics.store(shared, IS_ENDING, 1);
  const end = (): void => {
    if (Atomics.load(shared, UNDERWAY) === 0) worker.terminate();
  };
  if (isLoading) worker.addEventListener('open', end, { once: true });
  else end();
  return closed;
}
