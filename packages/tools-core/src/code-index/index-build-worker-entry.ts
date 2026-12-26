/** The thread that brings the code indexes up to date. It reads and writes much, and the conversations go on meanwhile. */
import { Database } from 'bun:sqlite';
import { takeProjectPlaces, type PlacesNow } from '@goodvibes/sandbox';
import { HASHED_EMBEDDING_PROVIDER } from './embeddings.ts';
import { buildIndex, errorText, indexFile, vectorsOfProvider, type CodeIndexBuildReport, type SingleFileResult, type VectorSource } from './index-build.ts';
import { IndexTables } from './index-tables.ts';

/** Brings an index up to date, with a single file or with the whole project. */
export interface JobForThread {
  readonly job: number;
  readonly workspaceRoot: string;
  readonly dbPath: string;
  /** What the vectors are to be like. Without `sentTo` this thread makes them itself. */
  readonly model: Omit<VectorSource, 'vectorsOf'>;
  readonly places: PlacesNow;
  readonly file?: { readonly path: string; readonly isAnew: boolean } | undefined;
}

export type ToBuildThread =
  | JobForThread
  | { readonly job: number; readonly isStopped: true }
  /** The answer to `texts`. */
  | { readonly job: number; readonly vectors: readonly Uint8Array[] }
  | { readonly job: number; readonly noVectors: string };

export type FromBuildThread =
  /** How many files it has looked at. */
  | { readonly job: number; readonly files: number }
  /** Asks for their vectors, each with so many numbers. */
  | { readonly job: number; readonly texts: readonly string[]; readonly dims: number }
  | { readonly job: number; readonly report: CodeIndexBuildReport }
  | { readonly job: number; readonly single: SingleFileResult }
  | { readonly job: number; readonly problem: string };

declare const self: {
  onmessage: ((event: MessageEvent<ToBuildThread>) => void) | null;
  postMessage(message: FromBuildThread): void;
};

/** How often it says how far it is. */
const SAID_EVERY_MS = 200;
/** SQLite writes to a log first. At 4 MB it would move that to the database, for which it waits for the disk: here at 40 MB. */
const PAGES_IN_LOG = 10_000;

interface Job {
  readonly stop: AbortController;
  answered?: ReturnType<typeof Promise.withResolvers<readonly Uint8Array[]>>;
}

const jobs = new Map<number, Job>();
/** The last job of each index: they come one after the other. */
const last = new Map<string, Promise<void>>();

/** The provider belongs to the service: it has the keys, and the user may exchange it. */
function askedFor(id: number, job: Job, model: JobForThread['model']): VectorSource {
  const { signal } = job.stop;
  if (model.sentTo === undefined) return vectorsOfProvider(HASHED_EMBEDDING_PROVIDER, signal);
  signal.addEventListener('abort', () => job.answered?.reject(signal.reason));
  return {
    ...model,
    vectorsOf: (texts, dims) => {
      job.answered = Promise.withResolvers();
      self.postMessage({ job: id, texts, dims });
      return job.answered.promise;
    },
  };
}

async function work({ job: id, workspaceRoot, dbPath, model, file }: JobForThread, job: Job): Promise<FromBuildThread> {
  const { signal } = job.stop;
  const db = new Database(dbPath, { readwrite: true });
  try {
    db.run('PRAGMA busy_timeout = 5000');
    // Everything in it can be made again from the files, so a build doesn't wait for the disk after each step.
    db.run('PRAGMA synchronous = NORMAL');
    db.run(`PRAGMA wal_autocheckpoint = ${PAGES_IN_LOG}`);
    const index = { workspaceRoot, dbPath, tables: new IndexTables(db, model.dimensions), vectors: askedFor(id, job, model), signal };
    if (file) return { job: id, single: await indexFile(index, file.path, file.isAnew) };
    let saidAt = -Infinity;
    const report = await buildIndex(index, (files) => {
      if (performance.now() - saidAt < SAID_EVERY_MS) return;
      saidAt = performance.now();
      self.postMessage({ job: id, files });
    });
    try {
      db.query('PRAGMA wal_checkpoint(PASSIVE)').get();
    } catch {
      // The disk is full. SQLite does it another time.
    }
    return { job: id, report };
  } finally {
    // An open one would keep the space of an index that is deleted.
    db.close();
  }
}

function begin(asked: JobForThread): void {
  const { job: id, dbPath, places } = asked;
  takeProjectPlaces(places);
  const job: Job = { stop: new AbortController() };
  jobs.set(id, job);
  const done: Promise<void> = (last.get(dbPath) ?? Promise.resolve())
    .then(() => work(asked, job))
    .catch((err: unknown): FromBuildThread => ({ job: id, problem: errorText(err) }))
    .then((answer) => {
      jobs.delete(id);
      if (last.get(dbPath) === done) last.delete(dbPath);
      self.postMessage(answer);
    });
  last.set(dbPath, done);
}

self.onmessage = ({ data }) => {
  if ('places' in data) begin(data);
  else if ('isStopped' in data) jobs.get(data.job)?.stop.abort();
  else if ('vectors' in data) jobs.get(data.job)?.answered?.resolve(data.vectors);
  else jobs.get(data.job)?.answered?.reject(new Error(data.noVectors));
};
