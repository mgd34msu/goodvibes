/** Not with a timer where there is another way: a browser holds the timers of a tab in the background back for a second each. */
const nextTask = (): Promise<void> => new Promise((resolve) => {
  if (typeof setImmediate === 'function') {
    setImmediate(resolve);
    return;
  }
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = () => {
    port1.close();
    resolve();
  };
  port2.postMessage(null);
});

/** So long the program can wait for one step. */
const STEP_MS = 8;

/** Goes through `items` with `take`, and lets the program do its other work in between. */
export async function inSteps<T>(items: Iterable<T>, take: (item: T) => void): Promise<void> {
  let from = performance.now();
  for (const item of items) {
    take(item);
    if (performance.now() - from < STEP_MS) continue;
    await nextTask();
    from = performance.now();
  }
}
