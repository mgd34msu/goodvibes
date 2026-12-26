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

/** Does one job after the other, and lets the program do its other work in between. */
export class StepQueue {
  private readonly jobs: (() => void)[] = [];
  private isGoing = false;

  /** Whether something is still to be done, so that what comes now has to wait behind it. */
  get isBusy(): boolean {
    return this.isGoing;
  }

  add(job: () => void): void {
    this.jobs.push(job);
    if (!this.isGoing) void this.go();
  }

  private async go(): Promise<void> {
    this.isGoing = true;
    // Many can come at once, all before the program gets to anything else.
    await nextTask();
    await inSteps(this.rest(), (job) => {
      try {
        job();
      } catch (err) {
        // As from a listener of an event: the next one goes on.
        queueMicrotask(() => { throw err; });
      }
    });
    this.isGoing = false;
  }

  private *rest(): Generator<() => void> {
    for (let job = this.jobs.shift(); job; job = this.jobs.shift()) yield job;
  }
}
