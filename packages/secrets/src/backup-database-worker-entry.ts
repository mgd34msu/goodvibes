/**
 * The thread that works on the databases of a backup: with a large one that takes minutes, and meanwhile the
 * conversations go on and the user can stop it.
 */
import {
  checkDatabaseIsWhole, prepareKeptMainDatabase, prepareMainDatabase, snapshotDatabase, type PreparedMainDatabase, type Snapshot,
} from './backup-databases.ts';

const JOBS = {
  copy: (job: Snapshot): number => snapshotDatabase(job),
  check: (job: { readonly path: string; readonly name: string }): void => checkDatabaseIsWhole(job.path, job.name),
  prepare: (job: { readonly path: string; readonly isClone: boolean; readonly now: number }): PreparedMainDatabase =>
    prepareMainDatabase(job.path, job.isClone, job.now),
  prepareKept: (job: { readonly path: string; readonly isClone: boolean; readonly now: number }): void =>
    prepareKeptMainDatabase(job.path, job.isClone, job.now),
};

export type DatabaseJobs = typeof JOBS;
export type DatabaseJobName = keyof DatabaseJobs;
/** What to do, and with what. */
export type DatabaseJob = { readonly [Name in DatabaseJobName]: readonly [Name, Parameters<DatabaseJobs[Name]>[0]] }[DatabaseJobName];
export type DatabaseJobReply = { readonly result: unknown } | { readonly error: string; readonly code?: string | undefined };

declare const self: {
  onmessage: ((event: MessageEvent<DatabaseJob>) => void) | null;
  postMessage(reply: DatabaseJobReply): void;
};

function run([name, job]: DatabaseJob): unknown {
  switch (name) {
    case 'copy': return JOBS.copy(job);
    case 'check': return JOBS.check(job);
    case 'prepare': return JOBS.prepare(job);
    case 'prepareKept': return JOBS.prepareKept(job);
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
