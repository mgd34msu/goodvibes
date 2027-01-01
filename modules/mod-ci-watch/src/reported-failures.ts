/** Which failed runs of a watched branch are known, so that each failure is told and repaired once, and a new one is noticed. */
import type { RunOfCheck } from '@goodvibes/sandbox';

/** A run that has failed, as far as it is known. */
export interface FailedRun {
  readonly id: string;
  readonly commit?: string | undefined;
  /** The try of it that failed. For a GitLab pipeline that is the time it ended, not known while only jobs of it have failed. */
  readonly attempt?: number | string | undefined;
  /** What tells this try apart from the first one. */
  readonly again?: string | undefined;
  /** Its failed jobs by name. */
  readonly jobs?: Readonly<Record<string, number>> | undefined;
  /** It was started again after that, or has passed: when it fails now, that is another try, also where nothing else tells it. */
  readonly ranSince?: true | undefined;
  /** Which failure of the branch this try is a part of. */
  readonly round: number;
}

interface CheckOfRun {
  readonly run?: RunOfCheck | undefined;
  readonly commit?: string | undefined;
}

/** Of the newest commit every failed run is kept, and of the ones before so many. */
const MAX_EARLIER_RUNS = 20;

/** Whether a check comes from a later try of a run than the one that is known to have failed. */
function isLaterTry({ attempt, job }: RunOfCheck, commit: string | undefined, known: FailedRun, wasFailing: boolean): boolean {
  const before = job && known.jobs?.[job.name];
  const isLaterJob = job !== undefined && before !== undefined && job.id > before;
  if (attempt !== undefined) {
    if (known.attempt === undefined) return false;
    if (typeof attempt === 'number' && typeof known.attempt === 'number') return attempt > known.attempt;
    if (attempt !== known.attempt) return true;
    // Some services give one page for everything they tell.
    return (commit !== undefined && known.commit !== undefined && commit !== known.commit)
      || (isLaterJob && (!wasFailing || known.ranSince === true));
  }
  if (job?.endedAt !== undefined && typeof known.attempt === 'number') return job.endedAt > known.attempt;
  return isLaterJob;
}

/** `own` are the lists of jobs that were made for this and can be written to, since a run can have thousands of them. */
function withCheck(
  known: FailedRun | undefined,
  run: RunOfCheck,
  commit: string | undefined,
  round: number,
  wasFailing: boolean,
  own: Map<FailedRun['jobs'], Record<string, number>>,
): FailedRun {
  const isLater = known !== undefined && isLaterTry(run, commit, known, wasFailing);
  const before = isLater ? undefined : known;
  const { job } = run;
  const jobs = own.get(before?.jobs) ?? { ...before?.jobs };
  own.set(jobs, jobs);
  if (job && !((jobs[job.name] ?? 0) >= job.id)) jobs[job.name] = job.id;
  return {
    id: run.id,
    // Many services report under the same name for every commit.
    commit: (isLater ? commit : undefined) ?? known?.commit ?? commit,
    attempt: before?.attempt ?? run.attempt,
    again: isLater ? String(known.attempt ?? job?.id ?? run.attempt) : before?.again,
    jobs,
    ranSince: before?.ranSince,
    round: before?.round ?? round,
  };
}

/**
 * Whether one of these failed checks is a new failure: a run of a new commit, or another try of a known run. Of several
 * runs that were started again together, the first one tells. Where a check does not say which run it is of, it is a new
 * failure when the branch was not failing before.
 */
export function noteFailures(
  known: readonly FailedRun[],
  failed: readonly CheckOfRun[],
  wasFailing: boolean,
): { readonly isNew: boolean; readonly runs: readonly FailedRun[] } {
  const runs = new Map(known.map((run) => [run.id, run]));
  const commits = new Set(known.map(({ commit }) => commit));
  const last = known.at(-1);
  const round = Math.max(0, ...known.map((run) => run.round));
  /** A run whose commit is not known may be of a newer one than the last. The forge tells when it is asked. */
  const isOpen = (commit: string | undefined): boolean =>
    wasFailing && last !== undefined && (commit === undefined || last.commit === undefined);

  const isNew = failed.some(({ run, commit }) => {
    const before = run && runs.get(run.id);
    if (run && before) return isLaterTry(run, commit, before, wasFailing) && (!wasFailing || before.round === round);
    if (!wasFailing) return true;
    return run !== undefined && last !== undefined && !isOpen(commit) && !commits.has(commit);
  });
  const own = new Map<FailedRun['jobs'], Record<string, number>>();
  for (const { run, commit } of failed) {
    const before = run && runs.get(run.id);
    if (!run || (!before && !isNew && isOpen(commit))) continue;
    runs.delete(run.id);
    runs.set(run.id, withCheck(before, run, commit, isNew ? round + 1 : round, wasFailing, own));
  }
  const all = [...runs.values()];
  const newest = all.at(-1)?.commit;
  const ofNewest = newest === undefined ? [] : all.filter(({ commit }) => commit === newest);
  const earlier = newest === undefined ? all : all.filter(({ commit }) => commit !== newest);
  return { isNew, runs: [...earlier.slice(-MAX_EARLIER_RUNS), ...ofNewest] };
}

/** The known runs after checks that have not failed: those that run again, or have passed, are marked. */
export function noteRunsSince(known: readonly FailedRun[], others: readonly CheckOfRun[]): readonly FailedRun[] {
  const jobs = new Map(others.flatMap(({ run }) => (run?.job ? [[run.id, run.job] as const] : [])));
  return known.map((run) => {
    const job = jobs.get(run.id);
    const failed = job && run.jobs?.[job.name];
    return job && failed !== undefined && job.id > failed ? { ...run, ranSince: true } : run;
  });
}

/** The failed jobs that are known of the present try of a pipeline that has not ended yet. */
export function failedJobsOf(known: readonly FailedRun[], runId: string): readonly string[] {
  const run = known.find(({ id }) => id === runId);
  return run && run.attempt === undefined ? Object.keys(run.jobs ?? {}) : [];
}

export function parseFailedRuns(raw: string | null | undefined): readonly FailedRun[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isFailedRun) : [];
  } catch {
    return [];
  }
}

function isFailedRun(value: unknown): value is FailedRun {
  return typeof value === 'object' && value !== null
    && 'id' in value && typeof value.id === 'string' && 'round' in value && typeof value.round === 'number';
}
