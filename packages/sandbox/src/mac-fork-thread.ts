/** Follows the programs that run without a sandbox on macOS, in a thread. */
import { existsSync } from 'node:fs';
import { endThread, keepGoingFor, startThread } from './thread-lifecycle.ts';
import type { ForkAnswer, ForkMessage } from './fork-worker-entry.ts';
import { begin, BEGUN, SENT, wake } from './mac-fork-watch.ts';
import { numbersOnMac } from './mac-processes.ts';

const BUNDLED_WORKER = '/$bunfs/root/packages/sandbox/src/fork-worker-entry.js';
/**
 * The first program waits for the thread, which takes a few milliseconds. On a computer that is too busy for that it doesn't wait any
 * longer: the thread then hears later of what was started, and only something that has ended by then can't be asked any more.
 */
const LONGEST_WAIT_MS = 50;

function workerFile(): string | URL {
  return import.meta.url.includes('/$bunfs/') && existsSync(BUNDLED_WORKER) ? BUNDLED_WORKER : new URL('./fork-worker-entry.ts', import.meta.url);
}

class ForkThread {
  private readonly programs = new Set<string>();
  /** Where the thread waits as long as there are any. */
  private queue: number | undefined;
  /** Holds what `SENT` and `BEGUN` say. */
  private readonly counts = new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT));
  private readonly asked: ((answer: ForkAnswer) => void)[] = [];
  private readonly worker: Worker;

  constructor(onFailure: () => void) {
    this.worker = startThread(workerFile());
    // Only an answer is worth waiting for before the program ends.
    keepGoingFor(this.worker, false);
    this.worker.onmessage = ({ data }: MessageEvent<ForkAnswer>) => {
      this.asked.shift()?.(data);
      if (this.asked.length === 0) keepGoingFor(this.worker, false);
    };
    this.worker.onerror = ({ message }) => {
      onFailure();
      for (const answer of this.asked.splice(0)) answer([]);
      void endThread(this.worker);
      console.warn(`[goodvibes] Could not follow what programs start: ${message}`);
    };
    this.worker.postMessage(this.counts);
  }

  prepare(id: string): void {
    if (this.queue === undefined) {
      const beginning = begin();
      if (!beginning) return;
      this.queue = beginning.queue;
      const before = Atomics.load(this.counts, BEGUN);
      this.send({ kind: 'begin', beginning });
      Atomics.wait(this.counts, BEGUN, before, LONGEST_WAIT_MS);
    }
    this.programs.add(id);
  }

  follow(id: string, pid: number): void {
    // It is told also of one that has ended just now.
    const own = numbersOnMac(pid)?.own;
    if (own === undefined) this.forget(id);
    else if (this.programs.has(id)) this.send({ kind: 'follow', id, pid, own });
  }

  noteLook(pid: number): void {
    const own = this.programs.size > 0 ? numbersOnMac(pid)?.own : undefined;
    if (own !== undefined) this.send({ kind: 'look', pid, own });
  }

  isFollowed(id: string): boolean {
    return this.programs.has(id);
  }

  forget(id: string): void {
    if (!this.programs.delete(id)) return;
    this.send({ kind: 'forget', id });
    if (this.programs.size > 0) return;
    this.send({ kind: 'end' });
    this.queue = undefined;
  }

  async running(ids: readonly string[], areEnding: boolean): Promise<ForkAnswer> {
    if (!ids.some((id) => this.programs.has(id))) return [];
    const { promise, resolve } = Promise.withResolvers<ForkAnswer>();
    this.asked.push(resolve);
    keepGoingFor(this.worker, true);
    this.send({ kind: 'running', ending: areEnding ? ids : [] });
    return promise;
  }

  private send(message: ForkMessage): void {
    Atomics.add(this.counts, SENT, 1);
    // Before the message: with the last one the queue is closed.
    if (this.queue !== undefined) wake(this.queue);
    this.worker.postMessage(message);
  }
}

let thread: ForkThread | undefined;

/** For just before a program is started without a sandbox. */
export function prepareToFollow(id: string): void {
  // After a failure, the next program begins anew.
  thread ??= new ForkThread(() => { thread = undefined; });
  thread.prepare(id);
}

/** For when it has been started. */
export const followProgram = (id: string, pid: number): void => thread?.follow(id, pid);

/** For when GoodVibes itself has started this one to look at something with it, such as `ps`. It starts nothing. */
export const noteLook = (pid: number): void => thread?.noteLook(pid);

/** Whether everything that this program starts is seen. */
export const isFollowed = (id: string): boolean => thread?.isFollowed(id) ?? false;

/** All that runs of the programs which are followed, when any of these is. `areEnding`: whether these end now. */
export const followedProcesses = async (ids: readonly string[], areEnding: boolean): Promise<ForkAnswer> => thread?.running(ids, areEnding) ?? [];

export const forgetFollowed = (id: string): void => thread?.forget(id);
