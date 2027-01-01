/** The thread that brings the code indexes up to date. It reads and writes much, and the conversations go on meanwhile. */
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { Database } from 'bun:sqlite';
import { isDiskFull, takeProjectPlaces, type PlacesNow } from '@goodvibes/sandbox';
import { diskOf } from './disk-of-folder.ts';
import { HASHED_EMBEDDING_PROVIDER } from './embeddings.ts';
import { buildIndex, errorText, indexFiles, vectorsOfProvider, type CodeIndexBuildReport, type SingleFileResult, type VectorSource } from './index-build.ts';
import { lossIn, type IndexLoss } from './index-search.ts';
import { CODE_INDEX_SCHEMA_VERSION, IndexTables } from './index-tables.ts';

/** Makes an index when there is none, and brings one of another version to this one. */
export interface OpeningForThread {
  readonly dbPath: string;
  /** How many numbers its vectors are to have when there are none yet. */
  readonly dims: number;
  /** It was found damaged: another one takes its place. */
  readonly isDamaged: boolean;
  /** The folder of its project. */
  readonly folder: string;
  /** From now on what a tool writes is taken in at once, or isn't. Without, that stays as it was. */
  readonly keepCurrent?: boolean | undefined;
}

/** Deletes an index. */
export interface DeletionForThread {
  readonly dbPath: string;
  readonly isToGo: true;
}

/** Brings an index up to date, with some files or with the whole project. */
export interface WorkForThread {
  readonly workspaceRoot: string;
  readonly dbPath: string;
  /** What the vectors are to be like. Without `sentTo` this thread makes them itself. */
  readonly model: Omit<VectorSource, 'vectorsOf'>;
  readonly places: PlacesNow;
  readonly files?: { readonly paths: readonly string[]; readonly isAnew: boolean } | undefined;
}

export type JobForThread = OpeningForThread | DeletionForThread | WorkForThread;

export interface OpenedIndex {
  /** It was built before, and lacks what only a new build finds. */
  readonly isOutdated: boolean;
  readonly isKeptCurrent: boolean;
}

export type ToBuildThread =
  | { readonly job: number; readonly asked: JobForThread }
  | { readonly job: number; readonly isStopped: true }
  /** The answer to `texts`. */
  | { readonly job: number; readonly vectors: readonly Uint8Array[] }
  | { readonly job: number; readonly noVectors: string };

export type FromBuildThread =
  /** How many files it has looked at. */
  | { readonly job: number; readonly files: number }
  /** Asks for their vectors, each with so many numbers. */
  | { readonly job: number; readonly texts: readonly string[]; readonly dims: number }
  | { readonly job: number; readonly opened: OpenedIndex }
  | { readonly job: number; readonly isDeleted: true }
  | { readonly job: number; readonly report: CodeIndexBuildReport }
  | { readonly job: number; readonly singles: readonly SingleFileResult[] }
  | { readonly job: number; readonly problem: string; readonly loss: IndexLoss | undefined };

declare const self: {
  onmessage: ((event: MessageEvent<ToBuildThread>) => void) | null;
  postMessage(message: FromBuildThread): void;
};

/** How often it says how far it is. */
const SAID_EVERY_MS = 200;
/** SQLite writes to a log first. At 4 MB it would move that to the database, for which it waits for the disk: here at 40 MB. */
const PAGES_IN_LOG = 10_000;
/** Bun would prepare all statements after the first 20 again each time, and for those a closed database stays open. */
Database.MAX_QUERY_CACHE_SIZE = 100;

interface Job {
  readonly stop: AbortController;
  answered?: ReturnType<typeof Promise.withResolvers<readonly Uint8Array[]>>;
}

const jobs = new Map<number, Job>();
/** The last job of each index: they come one after the other. */
const last = new Map<string, Promise<void>>();

/** The provider belongs to the service: it has the keys, and the user may exchange it. */
function askedFor(id: number, job: Job, model: WorkForThread['model']): VectorSource {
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

/** For an index of a later version, which may keep this somewhere else: then it counts as built. */
function wasBuilt(db: Database): boolean {
  try {
    return db.query('SELECT value FROM code_index_meta WHERE key = \'built_at\'').get() !== null;
  } catch {
    return true;
  }
}

/** Whoever closes the index last holds it for a moment, also against the first question of the next. */
function connect(dbPath: string, how: { readonly create: true } | { readonly readwrite: true }): Database {
  const db = new Database(dbPath, how);
  db.run('PRAGMA busy_timeout = 5000');
  return db;
}

/** Everything in an index can be read from the files again. */
function deleteIndex(dbPath: string): void {
  for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) rmSync(file, { force: true });
}

function open({ dbPath, dims, isDamaged, folder, keepCurrent }: OpeningForThread): OpenedIndex {
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  if (isDamaged) deleteIndex(dbPath);
  let db = connect(dbPath, { create: true });
  try {
    let isEmptied = isDamaged;
    if (db.query<{ user_version: number }, []>('PRAGMA user_version').get()!.user_version > CODE_INDEX_SCHEMA_VERSION) {
      // From a later version.
      isEmptied = wasBuilt(db);
      db.close();
      deleteIndex(dbPath);
      db = connect(dbPath, { create: true });
    }
    db.run('PRAGMA journal_mode = WAL');
    db.run('PRAGMA synchronous = NORMAL');
    const tables = new IndexTables(db, dims);
    try {
      if (existsSync(folder)) tables.change({ kind: 'marks', marks: { folder, disk: diskOf(folder), seen_at: String(Date.now()) } });
    } catch (err) {
      // It can be searched all the same.
      if (!isDiskFull(err)) throw err;
    }
    if (keepCurrent !== undefined) tables.change({ kind: 'marks', marks: { keep_current: keepCurrent ? '1' : undefined } });
    return {
      isOutdated: isEmptied || (tables.meta('built_at') !== undefined && tables.meta('complete') === undefined),
      isKeptCurrent: tables.meta('keep_current') !== undefined,
    };
  } finally {
    db.close();
  }
}

async function work(id: number, { workspaceRoot, dbPath, model, files }: WorkForThread, job: Job): Promise<FromBuildThread> {
  const { signal } = job.stop;
  const db = connect(dbPath, { readwrite: true });
  try {
    // Everything in it can be made again from the files, so a build doesn't wait for the disk after each step.
    db.run('PRAGMA synchronous = NORMAL');
    db.run(`PRAGMA wal_autocheckpoint = ${PAGES_IN_LOG}`);
    const index = { workspaceRoot, dbPath, tables: new IndexTables(db, model.dimensions), vectors: askedFor(id, job, model), signal };
    if (files) return { job: id, singles: await indexFiles(index, files.paths, files.isAnew) };
    let saidAt = -Infinity;
    const report = await buildIndex(index, (count) => {
      if (performance.now() - saidAt < SAID_EVERY_MS) return;
      saidAt = performance.now();
      self.postMessage({ job: id, files: count });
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

const failed = (job: number, dbPath: string, err: unknown): Extract<FromBuildThread, { problem: string }> => ({ job, problem: errorText(err), loss: lossIn(err, dbPath) });

/** Not after a build of the same index, since a search waits for this. Only a damaged one is still written by that build. */
function openAtOnce(id: number, opening: OpeningForThread): void {
  if (opening.isDamaged) {
    inTurn(id, opening.dbPath, () => ({ job: id, opened: open(opening) }));
    return;
  }
  let answer: FromBuildThread;
  try {
    answer = { job: id, opened: open(opening) };
  } catch (err) {
    const problem = failed(id, opening.dbPath, err);
    if (problem.loss === 'damaged') {
      openAtOnce(id, { ...opening, isDamaged: true });
      return;
    }
    answer = problem;
  }
  self.postMessage(answer);
}

function begin(id: number, asked: WorkForThread): void {
  takeProjectPlaces(asked.places);
  const job: Job = { stop: new AbortController() };
  jobs.set(id, job);
  inTurn(id, asked.dbPath, () => work(id, asked, job));
}

/** After the last job of the same index. */
function inTurn(id: number, dbPath: string, run: () => FromBuildThread | Promise<FromBuildThread>): void {
  const done: Promise<void> = (last.get(dbPath) ?? Promise.resolve())
    .then(run)
    .catch((err: unknown) => failed(id, dbPath, err))
    .then((answer) => {
      jobs.delete(id);
      if (last.get(dbPath) === done) last.delete(dbPath);
      self.postMessage(answer);
    });
  last.set(dbPath, done);
}

self.onmessage = ({ data }) => {
  if ('asked' in data) {
    const { job, asked } = data;
    if ('places' in asked) begin(job, asked);
    else if ('isToGo' in asked) {
      inTurn(job, asked.dbPath, () => {
        deleteIndex(asked.dbPath);
        return { job, isDeleted: true };
      });
    } else openAtOnce(job, asked);
  } else if ('isStopped' in data) jobs.get(data.job)?.stop.abort();
  else if ('vectors' in data) jobs.get(data.job)?.answered?.resolve(data.vectors);
  else jobs.get(data.job)?.answered?.reject(new Error(data.noVectors));
};
