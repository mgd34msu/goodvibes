/** The run whose result a check tells: by it a new failure is told apart from one that is known. */
export interface RunOfCheck {
  readonly id: string;
  /** Another one with every new try. A number grows. */
  readonly attempt?: number | string | undefined;
  /** The job of the run, when the check is about one only. */
  readonly job?: { readonly name: string; readonly id: number; readonly endedAt?: number | undefined } | undefined;
}

/** The run of a workflow that a job of GitHub or Gitea belongs to. */
export interface RunOfJob {
  /** Whether it passed; not known while it still goes on. */
  readonly passed?: boolean | undefined;
  /** The text of its workflow file, or nothing where that cannot be read. */
  readonly workflow: () => Promise<string | undefined>;
}

/** `open` as long as the run goes on and the job may be one that is allowed to fail; `canceled` where the forge calls that a failure. */
export type FailedJobMeans = 'failure' | 'allowed' | 'canceled' | 'open';

/**
 * A job with `continue-on-error` is reported as failed although its run passes, so the run decides. While that goes on,
 * a failure counts at once unless the workflow lets a job fail.
 */
export async function meaningOfFailedJob(run: RunOfJob): Promise<FailedJobMeans> {
  if (run.passed !== undefined) return run.passed ? 'allowed' : 'failure';
  const workflow = await run.workflow();
  return workflow === undefined || mayLetJobFail(workflow) ? 'open' : 'failure';
}

/** The check of a failed job as it counts: `neutral` when it was allowed to fail, still running while that is open. */
export function asItCounts<T extends { readonly status: string; readonly conclusion: string | null }>(check: T, means: FailedJobMeans): T {
  if (means === 'failure') return check;
  if (means === 'open') return { ...check, status: 'in_progress', conclusion: null };
  return { ...check, conclusion: means === 'allowed' ? 'neutral' : 'cancelled' };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Also true where the file does not tell: a job that `uses` another workflow, or a text that is no workflow. */
function mayLetJobFail(workflow: string): boolean {
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(workflow);
  } catch {
    return true;
  }
  const jobs = isRecord(parsed) ? parsed['jobs'] : undefined;
  if (!isRecord(jobs)) return true;
  return Object.values(jobs).some((job) =>
    !isRecord(job) || job['uses'] !== undefined || (job['continue-on-error'] ?? false) !== false);
}
