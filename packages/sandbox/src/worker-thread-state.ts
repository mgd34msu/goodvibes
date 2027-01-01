/** For code that runs in a thread which `startThread` started. On the main thread it changes nothing. */
import { workerData } from 'node:worker_threads';

/** What a thread and the one who started it both see: how much is done in the background, and whether the thread is to end. */
export const UNDERWAY = 0;
export const IS_ENDING = 1;

const shared = workerData instanceof Int32Array ? workerData : undefined;

/** Whether nobody waits for this thread any more. Long work in the background looks at it now and then. */
export function isThreadEnding(): boolean {
  return shared !== undefined && Atomics.load(shared, IS_ENDING) === 1;
}

/**
 * Runs `work` that has Bun do something in the background, such as reading a file or bundling. Bun 1.3 comes down with the
 * whole program when a thread is ended before that is done. So `endThread` leaves the thread alone meanwhile, and it ends
 * by itself afterwards. Nothing comes back from here when the thread is to end, not even that the work was cut short: so
 * `work` must not call this itself, it would never be done.
 */
export async function inBackground<T>(work: () => Promise<T>): Promise<T> {
  if (!shared) return work();
  // In this order: either the one who ends the thread sees that something is underway, or it is seen here that it is to end.
  Atomics.add(shared, UNDERWAY, 1);
  try {
    if (!isThreadEnding()) return await work();
  } finally {
    const isLast = Atomics.sub(shared, UNDERWAY, 1) === 1;
    if (isThreadEnding()) {
      if (isLast) process.exit(0);
      await new Promise<never>(() => {});
    }
  }
  return new Promise<never>(() => {});
}
