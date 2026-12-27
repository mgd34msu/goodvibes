import { AsyncLocalStorage } from 'node:async_hooks';
import { unrefTimer } from '@goodvibes/contracts';
import { LIMITED_PLUGIN_MEMORY_BYTES, MAX_PLUGIN_EVENTS_AT_ONCE, tooLargeForPlugin, type TakeRoom } from './validators.ts';

/**
 * The bytes that are on their way from a plugin or to it. They have to fit into its memory together, so no more of them is
 * kept outside of it.
 */
export class UnderWay {
  /** `counter` can be shared with the plugin's thread. */
  constructor(private readonly counter: Int32Array = new Int32Array(1)) {}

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

/** Reads something for a plugin whose size only shows then. It counts as under way until it is read. */
export async function readIntoRoom<T>(underWay: UnderWay, what: string, read: (takeRoom: TakeRoom) => Promise<T> | T): Promise<T> {
  let taken = 0;
  try {
    return await read((bytes) => {
      if (!underWay.take(bytes)) throw tooLargeForPlugin(what);
      taken += bytes;
    });
  } finally {
    underWay.giveBack(taken);
  }
}

/** About how many bytes a value takes that waits outside of the sandbox. */
export function weightOf(value: unknown): number {
  if (typeof value === 'string') return 2 * value.length;
  if (typeof value !== 'object' || value === null) return 8;
  let bytes = 16;
  for (const [name, item] of Object.entries(value)) bytes += 2 * name.length + weightOf(item);
  return bytes;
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

/** What ends a plugin's work: that it has `ended`, and a stop by the one who waits right now. */
export function stopsOfPlugin(ended: AbortSignal): readonly AbortSignal[] {
  const waiter = waiters.getStore();
  return waiter ? [ended, waiter] : [ended];
}

/** Has a plugin's thread do something for somebody whose stop is `signal`. What it began has to end by that. */
export const runUntilStopped = <T>(signal: AbortSignal, work: () => T): T => waiters.run(signal, work);

/** For the plugin's thread: tells when the one who waits right now has stopped it, later than now. Gives what ends the telling. */
export function onStopOfPlugin(tell: (reason: unknown) => void): () => void {
  const waiter = waiters.getStore();
  if (!waiter) return () => {};
  const told = (): void => tell(waiter.reason);
  if (waiter.aborted) queueMicrotask(told);
  else waiter.addEventListener('abort', told, { once: true });
  return () => waiter.removeEventListener('abort', told);
}

const chats = new AsyncLocalStorage<string>();

/** Has a plugin do something for a chat. What it asks the user meanwhile belongs to that chat. */
export const runForChat = <T>(sessionId: unknown, work: () => T): T =>
  (typeof sessionId === 'string' && sessionId ? chats.run(sessionId, work) : work());

export const chatOfPluginCall = (): string | undefined => chats.getStore();

interface Waiting {
  readonly stops: readonly AbortSignal[];
  readonly begin: () => void;
  readonly giveUp: (reason: unknown) => void;
}

/** What waits for its turn, in the order in which it came. What is stopped meanwhile gives up. */
class WaitingLine {
  private readonly waiting = new Set<Waiting>();
  private readonly watched = new WeakSet<AbortSignal>();

  get isEmpty(): boolean {
    return this.waiting.size === 0;
  }

  join(stops: readonly AbortSignal[]): Promise<void> {
    return new Promise((begin, giveUp) => {
      this.waiting.add({ stops, begin, giveUp });
      for (const stop of stops) {
        if (this.watched.has(stop)) continue;
        this.watched.add(stop);
        stop.addEventListener('abort', () => this.leave(stop), { once: true });
      }
    });
  }

  /** False when nothing waits. */
  letNextBegin(): boolean {
    for (const next of this.waiting) {
      this.waiting.delete(next);
      next.begin();
      return true;
    }
    return false;
  }

  private leave(stop: AbortSignal): void {
    for (const one of this.waiting) {
      if (!one.stops.includes(stop)) continue;
      this.waiting.delete(one);
      one.giveUp(stop.reason);
    }
  }
}

const refuseStopped = (stops: readonly AbortSignal[]): void => {
  for (const stop of stops) stop.throwIfAborted();
};

/** Has only so many things done at once. The others wait for their turn. */
export class Turns {
  private open = 0;
  private readonly line = new WaitingLine();

  constructor(private readonly atOnce: number) {}

  get areTaken(): boolean {
    return this.open >= this.atOnce;
  }

  async take<T>(stops: readonly AbortSignal[], work: () => Promise<T>): Promise<T> {
    refuseStopped(stops);
    // The one before hands its turn on
    if (this.areTaken) await this.line.join(stops);
    else this.open += 1;
    try {
      refuseStopped(stops);
      return await work();
    } finally {
      if (!this.line.letNextBegin()) this.open -= 1;
    }
  }
}

/** Lets only so many things begin in a second. The others wait for the next one. */
export class Pace {
  private begun = 0;
  private isCounting = false;
  private readonly line = new WaitingLine();

  constructor(private readonly inASecond: number) {}

  async wait(stops: readonly AbortSignal[]): Promise<void> {
    refuseStopped(stops);
    if (!this.isCounting) this.beginSecond();
    if (this.begun < this.inASecond) this.begun += 1;
    else await this.line.join(stops);
  }

  private beginSecond(): void {
    this.isCounting = true;
    this.begun = 0;
    while (this.begun < this.inASecond && this.line.letNextBegin()) this.begun += 1;
    unrefTimer(setTimeout(() => {
      if (this.line.isEmpty) this.isCounting = false;
      else this.beginSecond();
    }, 1_000));
  }
}

/** The events a plugin hears. It gets so many at a time; the others wait, as long as they fit into the memory a plugin has. */
export class EventsForPlugin {
  private readonly turns: Turns[] = [];
  private readonly waiting = new UnderWay();

  /**
   * `depth` tells how many events led to this one. Each depth has turns of its own: what works on an event can wait for one
   * that comes of it, which must not wait for a turn that only this work would free.
   */
  async give(depth: number, payload: unknown, give: () => Promise<void>): Promise<'given' | 'no room'> {
    const turns = (this.turns[depth] ??= new Turns(MAX_PLUGIN_EVENTS_AT_ONCE));
    let bytes = turns.areTaken ? weightOf(payload) : 0;
    if (!this.waiting.take(bytes)) return 'no room';
    await turns.take([], () => {
      this.waiting.giveBack(bytes);
      bytes = 0;
      return give();
    });
    return 'given';
  }
}

/** For a call that no plugin's sandbox makes. */
export const callOfItsOwn = (): PluginHostCall => ({ signal: new AbortController().signal, underWay: new UnderWay() });
