import { existsSync } from 'node:fs';
import { endThread, startThread } from '@goodvibes/sandbox';
import type { LongCheck, LongCheckAnswer } from './policy-gate-eval.ts';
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
}

export interface Answers {
  readonly walk: FinishedWalk;
  readonly values: LongCheckAnswer;
}

export type Asked = { readonly [K in keyof Questions]: { readonly kind: K; readonly about: Questions[K] } }[keyof Questions];

/** A thread for one command, so that none waits for another one. It is asked one thing after the other, and keeps in mind what it found out. */
export class OwnThread {
  private readonly worker: Worker;

  constructor(private readonly stop: AbortSignal | undefined) {
    // By itself a thread sees the variables that this program was started with.
    const env = Object.fromEntries(Object.entries(process.env).flatMap(([name, value]) => (value === undefined ? [] : [[name, value] as const])));
    this.worker = startThread(workerFile(), { env });
  }

  /** Nothing comes back when it is stopped. */
  ask<K extends keyof Questions>(kind: K, about: Questions[K]): Promise<Answers[K] | undefined> {
    const { promise, resolve, reject } = Promise.withResolvers<Answers[K] | undefined>();
    const onStop = (): void => resolve(undefined);
    const onClose = (): void => reject(new Error('The check for what is never run ended before it was done'));
    this.stop?.addEventListener('abort', onStop, { once: true });
    this.worker.addEventListener('close', onClose, { once: true });
    this.worker.onmessage = ({ data }: MessageEvent<Answers[K]>) => resolve(data);
    this.worker.onerror = ({ message }) => reject(new Error(message));
    this.worker.postMessage({ kind, about });
    return promise.finally(() => {
      this.stop?.removeEventListener('abort', onStop);
      this.worker.removeEventListener('close', onClose);
    });
  }

  /** At once, also when it is still at work. */
  end(): void {
    void endThread(this.worker);
  }
}
