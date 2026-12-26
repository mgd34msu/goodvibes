import { AsyncLocalStorage } from 'node:async_hooks';
import { LIMITED_PLUGIN_MEMORY_BYTES } from './validators.ts';

/**
 * The bytes that are on their way from a plugin or to it. They have to fit into its memory together, so no more of them is
 * kept outside of it.
 */
export class UnderWay {
  /** `counter` can be shared with the plugin's thread. */
  constructor(private readonly counter = new Int32Array(1)) {}

  /** False when there is no room for them. */
  take(bytes: number): boolean {
    if (bytes > LIMITED_PLUGIN_MEMORY_BYTES) return false;
    if (Atomics.add(this.counter, 0, bytes) + bytes <= LIMITED_PLUGIN_MEMORY_BYTES) return true;
    this.giveBack(bytes);
    return false;
  }

  giveBack(bytes: number): void {
    Atomics.sub(this.counter, 0, bytes);
  }
}

/** What goes along when a plugin reads or writes a file, asks a server or runs a program. */
export interface PluginHostCall {
  /** The plugin ends, or nobody waits for its work any more. */
  readonly signal: AbortSignal;
  readonly underWay: UnderWay;
}

const waiters = new AsyncLocalStorage<AbortSignal>();

/**
 * Has a plugin do something that somebody waits for. When `signal` says that they stopped it, the waiting ends at once, and
 * so does all that the plugin had begun for it. What still runs when the plugin has answered goes on.
 */
export function runForPlugin<T>(signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
  if (!signal) return work();
  const waiting = new AbortController();
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => {
      waiting.abort(signal.reason);
      reject(signal.reason);
    };
    if (signal.aborted) {
      stop();
      return;
    }
    signal.addEventListener('abort', stop, { once: true });
    waiters.run(waiting.signal, async () => work()).then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

/** Ends what a plugin has begun: when it has `ended` itself, or for the one who waits right now. */
export function stopOfPluginCall(ended: AbortSignal): AbortSignal {
  const waiter = waiters.getStore();
  return waiter ? AbortSignal.any([ended, waiter]) : ended;
}

/** For a call that no plugin's sandbox makes. */
export const callOfItsOwn = (): PluginHostCall => ({ signal: new AbortController().signal, underWay: new UnderWay() });
