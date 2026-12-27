/**
 * The thread that works on the databases of a backup: with a large one that takes minutes, and meanwhile the
 * conversations go on and the user can stop it.
 */
import { syncTree } from '@goodvibes/sandbox';
import {
  prepareKeptMainDatabase, prepareMainDatabase, snapshotDatabase, type PreparedMainDatabase, type Snapshot,
} from './backup-databases.ts';
import type { BackupProgress } from './backup-files.ts';

const JOBS = {
  copy: (job: Snapshot, onProgress: BackupProgress): number => snapshotDatabase(job, onProgress),
  prepare: (job: { readonly path: string; readonly isClone: boolean; readonly now: number }, onProgress: BackupProgress): PreparedMainDatabase =>
    prepareMainDatabase(job.path, job.isClone, job.now, onProgress),
  prepareKept: (job: { readonly path: string; readonly isClone: boolean; readonly now: number }): void =>
    prepareKeptMainDatabase(job.path, job.isClone, job.now),
  /** Not a database, but it can take as long. */
  sync: (job: { readonly folder: string }): void => syncTree(job.folder),
};

export type DatabaseJobs = typeof JOBS;
export type DatabaseJobName = keyof DatabaseJobs;
/** What to do, and with what. */
export type DatabaseJob = { readonly [Name in DatabaseJobName]: readonly [Name, Parameters<DatabaseJobs[Name]>[0]] }[DatabaseJobName];
export type DatabaseJobReply =
  | { readonly progress: Parameters<BackupProgress> }
  | { readonly result: unknown }
  | { readonly error: string; readonly code?: string | undefined };

declare const self: {
  onmessage: ((event: MessageEvent<DatabaseJob>) => void) | null;
  postMessage(reply: DatabaseJobReply): void;
};

const PROGRESS_EVERY_MS = 100;
let toldStep = '';
let toldAt = 0;

const tell: BackupProgress = (...progress) => {
  const now = performance.now();
  if (progress[0] === toldStep && now - toldAt < PROGRESS_EVERY_MS) return;
  toldStep = progress[0];
  toldAt = now;
  self.postMessage({ progress });
};

function run([name, job]: DatabaseJob): unknown {
  switch (name) {
    case 'copy': return JOBS.copy(job, tell);
    case 'prepare': return JOBS.prepare(job, tell);
    case 'prepareKept': return JOBS.prepareKept(job);
    case 'sync': return JOBS.sync(job);
  }
}

self.onmessage = ({ data }) => {
  try {
    self.postMessage({ result: run(data) });
  } catch (err) {
    const code = err instanceof Error && 'code' in err && typeof err.code === 'string' ? err.code : undefined;
    self.postMessage({ error: err instanceof Error ? err.message : String(err), code });
  }
};
