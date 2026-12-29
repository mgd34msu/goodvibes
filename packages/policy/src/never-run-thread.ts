import { existsSync } from 'node:fs';
import { endThread, keepGoingFor, startThread, unrefTimer } from '@goodvibes/sandbox';
import type { ForAnyAnswer, ForAnyCheck, LongCheck, LongCheckAnswer } from './policy-gate-eval.ts';
import type { FinishedWalk, WalkAsked } from './shell-ast/command-walk.ts';

const BUNDLED_WORKER = '/$bunfs/root/packages/policy/src/never-run-worker-entry.js';

function workerFile(): string | URL {
  return import.meta.url.includes('/$bunfs/') && existsSync(BUNDLED_WORKER)
    ? BUNDLED_WORKER
    : new URL('./never-run-worker-entry.ts', import.meta.url);
}

/** What a thread can be asked, by what it is about. */
export interface Questions {
  /** What a command and the scripts that it starts do. */
  readonly walk: WalkAsked;
  /** Whether something in it is never run, with the values that it uses. */
  readonly values: LongCheck;
  /** What its scripts do whatever arguments they get. */
  readonly forAny: ForAnyCheck;
}

export interface Answers {
  readonly walk: FinishedWalk;
  readonly values: LongCheckAnswer;
  readonly forAny: ForAnyAnswer;
}

/** With `isFirst` it is about another command than before. */
export type Asked = { readonly [K in keyof Questions]: { readonly kind: K; readonly about: Questions[K]; readonly isFirst: boolean } }[keyof Questions];

/** So long a thread waits for the next command: one that has been at work already needs about half the time that a new one does. */
const IDLE_MS = 60_000;

interface Thread {
  readonly worker: Worker;
  /** The variables it sees. */
  readonly env: Readonly<Record<string, string>>;
}

let waiting: Thread | undefined;
let idle: ReturnType<typeof setTimeout> | undefined;

/** Gives the one that waits, which then doesn't any more. */
function takeWaiting(): Thread | undefined {
  clearTimeout(idle);
  const taken = waiting;
  waiting = undefined;
  return taken;
}

function letWait(thread: Thread): void {
  const other = takeWaiting();
  if (other) void endThread(other.worker);
  waiting = thread;
  keepGoingFor(thread.worker, false);
  idle = setTimeout(() => {
    const unused = takeWaiting();
    if (unused) void endThread(unused.worker);
  }, IDLE_MS);
  unrefTimer(idle);
}

function start(env: Thread['env']): Thread {
  // By itself a thread sees the variables that this program was started with.
  const thread: Thread = { worker: startThread(workerFile(), { env: { ...env } }), env };
  thread.worker.addEventListener('close', () => {
    if (waiting === thread) takeWaiting();
  }, { once: true });
  return thread;
}

/** A thread for one command, so that none waits for another one. It is asked one thing after the other, and keeps in mind what it found out. */
export class OwnThread {
  private readonly thread: Thread;
  private isFirst = true;
  /** It is at work, or has failed. */
  private isBusy = false;

  /** With `isBeside` it is for something that nobody waits for: then the one that waits is left to whoever does, and the program can end meanwhile. */
  constructor(private readonly stop: AbortSignal | undefined, private readonly isBeside = false) {
    const env = Object.fromEntries(Object.entries(process.env).flatMap(([name, value]) => (value === undefined ? [] : [[name, value] as const])));
    const last = !isBeside && waiting && Bun.deepEquals(waiting.env, env) ? takeWaiting() : undefined;
    if (last) keepGoingFor(last.worker, true);
    this.thread = last ?? start(env);
    if (isBeside) keepGoingFor(this.thread.worker, false);
  }

  /** Nothing comes back when it is stopped. */
  ask<K extends keyof Questions>(kind: K, about: Questions[K]): Promise<Answers[K] | undefined> {
    const { worker } = this.thread;
    const { promise, resolve, reject } = Promise.withResolvers<Answers[K] | undefined>();
    const onStop = (): void => resolve(undefined);
    const onClose = (): void => reject(new Error('The check for what is never run ended before it was done'));
    this.stop?.addEventListener('abort', onStop, { once: true });
    worker.addEventListener('close', onClose, { once: true });
    worker.onmessage = ({ data }: MessageEvent<Answers[K]>) => {
      this.isBusy = false;
      resolve(data);
    };
    worker.onerror = ({ message }) => reject(new Error(message));
    this.isBusy = true;
    worker.postMessage({ kind, about, isFirst: this.isFirst });
    this.isFirst = false;
    return promise.finally(() => {
      this.stop?.removeEventListener('abort', onStop);
      worker.removeEventListener('close', onClose);
    });
  }

  /** The command is done with it, or was stopped: then what is still at work ends at once. */
  end(): void {
    if (this.isBusy || (this.isBeside && waiting)) void endThread(this.thread.worker);
    else letWait(this.thread);
  }
}
