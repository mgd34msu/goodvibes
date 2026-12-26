/** Threads for what a code index would hold everything else up with. */
import { existsSync } from 'node:fs';
import { endThread, KeptThread, projectPlacesNow, startThread, unrefTimer } from '@goodvibes/sandbox';
import { errorText, type CodeIndexBuildReport, type SingleFileResult, type VectorSource } from './index-build.ts';
import type { FromBuildThread, JobForThread, ToBuildThread } from './index-build-worker-entry.ts';
import type { SearchForThread } from './index-search-worker-entry.ts';
import type { IndexAnswer, IndexQuestion } from './index-search.ts';

const workerFile = (name: string) => (): string | URL => {
  const bundled = `/$bunfs/root/packages/tools-core/src/code-index/${name}.js`;
  return import.meta.url.includes('/$bunfs/') && existsSync(bundled) ? bundled : new URL(`./${name}.ts`, import.meta.url);
};

/** After this long without a question a thread and its memory are given back. */
const IDLE_MS = 60_000;
const searches = new KeptThread<SearchForThread, IndexAnswer>(workerFile('index-search-worker-entry'), IDLE_MS);

/** Fails when the thread fails. */
export const askIndexInThread = (dbPath: string, question: IndexQuestion): Promise<IndexAnswer> => searches.ask({ dbPath, question });

/** What an index is brought up to date with, in the thread for that. */
export interface WorkInThread extends Pick<JobForThread, 'workspaceRoot' | 'dbPath'> {
  readonly vectors: VectorSource;
  readonly signal: AbortSignal;
}

type Answer = Extract<FromBuildThread, { readonly report: unknown } | { readonly single: unknown }>;

interface Job extends Pick<ReturnType<typeof Promise.withResolvers<Answer>>, 'resolve' | 'reject'> {
  readonly vectors: VectorSource;
  readonly said?: ((files: number) => void) | undefined;
}

/** Another thread than that of the searches, so that none waits for a build. The first job starts it. */
class BuildThread {
  private worker: Worker | undefined;
  private idle: ReturnType<typeof setTimeout> | undefined;
  private readonly jobs = new Map<number, Job>();
  private count = 0;

  /** Fails when the thread fails. The next job starts a new one. */
  async do({ workspaceRoot, dbPath, vectors, signal }: WorkInThread, file?: JobForThread['file'], said?: (files: number) => void): Promise<Answer> {
    const job = this.count += 1;
    const { promise, resolve, reject } = Promise.withResolvers<Answer>();
    this.jobs.set(job, { resolve, reject, vectors, said });
    clearTimeout(this.idle);
    const worker = this.worker ??= this.start();
    const tell = (message: ToBuildThread): void => worker.postMessage(message);
    const { vectorsOf: _, ...model } = vectors;
    tell({ job, workspaceRoot, dbPath, model, places: projectPlacesNow(), file });
    const stop = (): void => tell({ job, isStopped: true });
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
    try {
      return await promise;
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }

  private start(): Worker {
    const worker = startThread(workerFile('index-build-worker-entry')());
    // The thread alone is no reason for the program to go on.
    unrefTimer(worker);
    worker.onmessage = ({ data }: MessageEvent<FromBuildThread>) => this.hear(worker, data);
    worker.onerror = ({ message }) => this.end(worker, new Error(message));
    return worker;
  }

  private hear(worker: Worker, message: FromBuildThread): void {
    const { job } = message;
    const asked = this.jobs.get(job);
    if (!asked) return;
    if ('files' in message) return asked.said?.(message.files);
    if ('texts' in message) return void this.makeVectors(worker, message, asked.vectors);
    if ('problem' in message) asked.reject(new Error(message.problem));
    else asked.resolve(message);
    this.jobs.delete(job);
    if (this.jobs.size > 0) return;
    this.idle = setTimeout(() => this.end(worker), IDLE_MS);
    unrefTimer(this.idle);
  }

  private async makeVectors(worker: Worker, { job, texts, dims }: Extract<FromBuildThread, { readonly texts: unknown }>, { vectorsOf }: VectorSource): Promise<void> {
    let answer: ToBuildThread;
    try {
      answer = { job, vectors: await vectorsOf(texts, dims) };
    } catch (err) {
      answer = { job, noVectors: errorText(err) };
    }
    if (this.jobs.has(job)) worker.postMessage(answer);
  }

  private end(worker: Worker, problem?: Error): void {
    if (this.worker !== worker) return;
    clearTimeout(this.idle);
    this.worker = undefined;
    void endThread(worker);
    const unanswered = [...this.jobs.values()];
    this.jobs.clear();
    for (const { reject } of unanswered) reject(problem);
  }
}

const builds = new BuildThread();

export async function buildInThread(work: WorkInThread, said: (files: number) => void): Promise<CodeIndexBuildReport> {
  const answer = await builds.do(work, undefined, said);
  if (!('report' in answer)) throw new Error('The thread of the code index gave another answer.');
  return answer.report;
}

export async function indexFileInThread(work: WorkInThread, path: string, isAnew: boolean): Promise<SingleFileResult> {
  const answer = await builds.do(work, { path, isAnew });
  if (!('single' in answer)) throw new Error('The thread of the code index gave another answer.');
  return answer.single;
}
