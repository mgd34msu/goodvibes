/** Threads for all that is done with a code index on the disk, so that nothing else waits for it. */
import { existsSync } from 'node:fs';
import { endThread, KeptThread, projectPlacesNow, startThread, unrefTimer } from '@goodvibes/sandbox';
import { errorText, type CodeIndexBuildReport, type SingleFileResult, type VectorSource } from './index-build.ts';
import type { FromBuildThread, JobForThread, OpenedIndex, OpeningForThread, ToBuildThread, WorkForThread } from './index-build-worker-entry.ts';
import type { FromSearchThread, SearchForThread } from './index-search-worker-entry.ts';
import type { IndexAnswer, IndexCounts, IndexLoss, IndexQuestion, IndexState } from './index-search.ts';

const workerFile = (name: string) => (): string | URL => {
  const bundled = `/$bunfs/root/packages/tools-core/src/code-index/${name}.js`;
  return import.meta.url.includes('/$bunfs/') && existsSync(bundled) ? bundled : new URL(`./${name}.ts`, import.meta.url);
};

/** After this long without a question a thread and its memory are given back. */
const IDLE_MS = 60_000;
const searchThread = (): KeptThread<SearchForThread, FromSearchThread> => new KeptThread(workerFile('index-search-worker-entry'), IDLE_MS);
const searches = searchThread();
/** An index with more pieces has a thread of its own, so that a search of a small one doesn't wait for it. */
const MOST_BESIDE_OTHERS = 5_000;
const longSearches = searchThread();

/** There is no index where there was one. It has to be opened again, which makes another. */
export class IndexLostError extends Error {
  constructor(problem: string, readonly loss: IndexLoss) {
    super(problem);
    this.name = 'IndexLostError';
  }
}

const asError = (problem: string, loss: IndexLoss | undefined): Error => (loss ? new IndexLostError(problem, loss) : new Error(problem));

async function ask<K extends 'state' | 'counts' | 'found'>(thread: typeof searches, wanted: K, dbPath: string, question: SearchForThread['question']): Promise<NonNullable<FromSearchThread[K]>> {
  const { problem, loss, [wanted]: answer } = await thread.ask({ dbPath, question });
  if (!answer) throw asError(problem ?? 'The thread of the code index gave another answer.', loss);
  return answer;
}

const threadFor = ({ piecesAtMost }: IndexState): typeof searches => (piecesAtMost > MOST_BESIDE_OTHERS ? longSearches : searches);

export const stateInThread = (dbPath: string): Promise<IndexState> => ask(searches, 'state', dbPath, 'state');
export const countsInThread = (dbPath: string, state: IndexState): Promise<IndexCounts> => ask(threadFor(state), 'counts', dbPath, 'counts');
export const askIndexInThread = (dbPath: string, state: IndexState, question: IndexQuestion): Promise<IndexAnswer> => ask(threadFor(state), 'found', dbPath, question);

/** What an index is brought up to date with, in the thread for that. */
export interface WorkInThread extends Pick<WorkForThread, 'workspaceRoot' | 'dbPath'> {
  readonly vectors: VectorSource;
  readonly signal: AbortSignal;
}

type Answer = Extract<FromBuildThread, { readonly opened: unknown } | { readonly isDeleted: unknown } | { readonly report: unknown } | { readonly singles: unknown }>;

/** What a job needs from the service. */
interface Needs {
  readonly vectorsOf?: VectorSource['vectorsOf'] | undefined;
  readonly said?: ((files: number) => void) | undefined;
  readonly signal?: AbortSignal | undefined;
}

interface Job extends Needs, Pick<ReturnType<typeof Promise.withResolvers<Answer>>, 'resolve' | 'reject'> {}

/** Another thread than that of the searches, so that none waits for a build. The first job starts it. */
class BuildThread {
  private worker: Worker | undefined;
  private idle: ReturnType<typeof setTimeout> | undefined;
  private readonly jobs = new Map<number, Job>();
  private count = 0;

  /** Fails when the thread fails. The next job starts a new one. */
  async do(asked: JobForThread, needs: Needs = {}): Promise<Answer> {
    const { signal } = needs;
    const job = this.count += 1;
    const { promise, resolve, reject } = Promise.withResolvers<Answer>();
    this.jobs.set(job, { ...needs, resolve, reject });
    clearTimeout(this.idle);
    const worker = this.worker ??= this.start();
    const tell = (message: ToBuildThread): void => worker.postMessage(message);
    tell({ job, asked });
    const stop = (): void => tell({ job, isStopped: true });
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
    try {
      return await promise;
    } finally {
      signal?.removeEventListener('abort', stop);
    }
  }

  /** `files`: only these. */
  bringUpToDate({ workspaceRoot, dbPath, vectors, signal }: WorkInThread, files?: WorkForThread['files'], said?: (files: number) => void): Promise<Answer> {
    const { vectorsOf, ...model } = vectors;
    return this.do({ workspaceRoot, dbPath, model, places: projectPlacesNow(), files }, { vectorsOf, said, signal });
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
    if ('texts' in message) return asked.vectorsOf && void this.makeVectors(worker, message, asked.vectorsOf);
    if ('problem' in message) asked.reject(asError(message.problem, message.loss));
    else asked.resolve(message);
    this.jobs.delete(job);
    if (this.jobs.size > 0) return;
    this.idle = setTimeout(() => this.end(worker), IDLE_MS);
    unrefTimer(this.idle);
  }

  private async makeVectors(worker: Worker, { job, texts, dims }: Extract<FromBuildThread, { readonly texts: unknown }>, vectorsOf: VectorSource['vectorsOf']): Promise<void> {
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

export async function openIndexInThread(opening: OpeningForThread): Promise<OpenedIndex> {
  const answer = await builds.do(opening);
  if (!('opened' in answer)) throw new Error('The thread of the code index gave another answer.');
  return answer.opened;
}

/** The folder of the project that an index is of. Fails when there is no index in the file. */
export const folderOfCodeIndex = async (dbPath: string): Promise<Pick<IndexState, 'folder' | 'disk' | 'seenAt'>> => stateInThread(dbPath);

/** After what is being done with it, which whoever has it open ends first. */
export async function deleteCodeIndex(dbPath: string): Promise<void> {
  await builds.do({ dbPath, isToGo: true });
}

export async function buildInThread(work: WorkInThread, said: (files: number) => void): Promise<CodeIndexBuildReport> {
  const answer = await builds.bringUpToDate(work, undefined, said);
  if (!('report' in answer)) throw new Error('The thread of the code index gave another answer.');
  return answer.report;
}

export async function indexFilesInThread(work: WorkInThread, paths: readonly string[], isAnew: boolean): Promise<readonly SingleFileResult[]> {
  const answer = await builds.bringUpToDate(work, { paths, isAnew });
  if (!('singles' in answer)) throw new Error('The thread of the code index gave another answer.');
  return answer.singles;
}
