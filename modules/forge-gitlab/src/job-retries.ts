/** Whether GitLab starts a failed job again by itself, read from the CI configuration with its includes resolved. */

export interface GitLabFailedJob {
  readonly name: string;
  /** How often this job was started again already. */
  readonly retries: number;
  readonly reason?: string | undefined;
}

/** What GitLab does without a word in the configuration, and what it never starts again whatever that says. */
const RETRIES_BY_REASON: ReadonlyMap<string, number> = new Map([['scheduler_failure', 2]]);
const NEVER_RETRIED: ReadonlySet<string> = new Set([
  'ci_quota_exceeded',
  'no_matching_runner',
  'missing_dependency_failure',
  'forward_deployment_failure',
  'environment_creation_failure',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parse(configuration: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = Bun.YAML.parse(configuration);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** A job that runs several times at once is named `test 2/5` or `test: [linux, 1]`. */
function jobIn(configuration: Record<string, unknown>, name: string): Record<string, unknown> | undefined {
  const names = [name, name.replace(/ \d+\/\d+$/, ''), name.replace(/: \[.*\]$/s, '')];
  return names.map((one) => configuration[one]).find(isRecord);
}

function inheritsRetry(job: Record<string, unknown>): boolean {
  const inherit = isRecord(job['inherit']) ? job['inherit']['default'] : undefined;
  return Array.isArray(inherit) ? inherit.includes('retry') : inherit !== false;
}

/** Undefined where the configuration does not tell, because the job is not in it or its exit code decides. */
export function isRetriedByItself(configuration: string, { name, retries, reason = '' }: GitLabFailedJob): boolean | undefined {
  if (NEVER_RETRIED.has(reason)) return false;
  const all = parse(configuration);
  const job = all && jobIn(all, name);
  if (!job) return undefined;
  const ofAll = isRecord(all['default']) && inheritsRetry(job) ? all['default']['retry'] : undefined;
  const retry = job['retry'] ?? ofAll ?? {};
  const { max, when, exit_codes: exitCodes } = isRecord(retry) ? retry : { max: retry, when: undefined, exit_codes: undefined };
  const isLeft = Number(max ?? RETRIES_BY_REASON.get(reason) ?? 0) > retries;
  const reasons = Array.isArray(when) ? when : when === undefined ? (exitCodes === undefined ? ['always'] : []) : [when];
  if (reasons.includes('always') || reasons.includes(reason)) return isLeft;
  if (exitCodes !== undefined && isLeft) return undefined;
  return (RETRIES_BY_REASON.get(reason) ?? 0) > retries;
}
