/** Waiting that ends at once when a signal says so, for work that can't be stopped itself. */

/** The signals that have their lasting listener. */
const keptRunning = new WeakSet<AbortSignal>();
const listenOn = (): void => {};

/**
 * Bun ends a time limit when the last listener is taken off its signal, and a listener added later never hears of it.
 * One that stays has the limit go on over further addresses and redirects. It does not keep the program running.
 */
export function keepRunning(signal: AbortSignal): void {
  if (keptRunning.has(signal)) return;
  keptRunning.add(signal);
  signal.addEventListener('abort', listenOn, { once: true });
}

export function abortReason(signal: AbortSignal | undefined): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

export function withinLimit<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  keepRunning(signal);
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => reject(abortReason(signal));
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}
