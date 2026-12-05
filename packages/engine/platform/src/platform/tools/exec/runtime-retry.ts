/**
 * Failure classification, Jev retry judgment, backoff calculation, and retry
 * loop orchestration for the exec tool runtime.
 */
import { randomInt } from 'node:crypto';
import type { Outcome } from '@goodvibes/judgment';
import { logger } from '../../utils/logger.js';
import { sleep } from '../../utils/concurrency.js';
import { judge, recordDecisionTruth } from '../../runtime/judge.js';
import {
  EXEC_FAILURE_OPTIONS,
  execFailureView,
  execRetry,
  MAX_JUDGED_STDERR_CHARS,
  type ExecFailureCategory,
} from '../batteries/exec-retry.js';
import type { ExecCommandInput, ExecCommandResult } from './schema.js';

const EXEC_RETRY_SITE = 'tools.exec.retry';

/** The retry-on categories a caller may list (schema.ts `retry.on`). */
export type ExecRetryCategory = Exclude<ExecFailureCategory, 'lasting'>;

/** Categories retried when the caller lists none (schema.ts documents this default). */
const DEFAULT_RETRY_ON: readonly ExecRetryCategory[] = ['network', 'lock', 'busy'];

/**
 * The failure kinds the program can name from structure: the exit code, or an
 * errno code or lock message the failing tool printed. Checked against the
 * end of the output, where failures are reported. A failure none of these
 * name is read by Jev.
 */
const KNOWN_FAILURES: ReadonlyArray<readonly [ExecFailureCategory, RegExp]> = [
  ['network', /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE)\b/],
  ['lock', /index\.lock'?:? File exists|Could not get lock|database is locked/],
  ['busy', /\bEBUSY\b|Resource temporarily unavailable/],
  ['oom', /\bENOMEM\b|Cannot allocate memory|heap out of memory/],
  ['lasting', /\b(?:ENOENT|EACCES|EPERM)\b|command not found|No such file or directory|Permission denied/],
];

/**
 * The wait before retry number `attempt + 1`. `fixed` is always `delayMs`;
 * `exponential` is a random delay in [0, min(delayMs * 2^attempt, maxDelayMs)].
 * `random` is the source of the jitter, injectable so the bounds can be tested.
 */
export function computeRetryDelay(
  attempt: number,
  delayMs: number,
  backoff: 'fixed' | 'exponential',
  maxDelayMs: number = 30_000,
  random: (min: number, max: number) => number = randomInt,
): number {
  if (backoff === 'fixed') return delayMs;
  // Full jitter: random in [0, min(base * 2^attempt, maxDelay)], avoids thundering herd
  const cap = Math.min(delayMs * Math.pow(2, attempt), maxDelayMs);
  return random(0, Math.max(1, Math.floor(cap) + 1));
}

/** Output read from the end; the reading and the table look only at this much of each stream. */
function outputTail(text: string): string {
  return text.length > MAX_JUDGED_STDERR_CHARS ? text.slice(-MAX_JUDGED_STDERR_CHARS) : text;
}

function knownFailure(result: ExecCommandResult): ExecFailureCategory | undefined {
  if (result.exit_code === 126 || result.exit_code === 127) return 'lasting';
  if (result.exit_code === 75) return 'busy';
  const output = `${outputTail(result.stderr)}\n${outputTail(result.stdout)}`;
  return KNOWN_FAILURES.find(([, pattern]) => pattern.test(output))?.[0];
}

/** Passive truth metadata captured from a Jev retry classification (measurement-only). */
interface RetryJudgmentObservation {
  readonly decisionId: string;
  readonly category: ExecFailureCategory;
  readonly signal: number;
  readonly outcome: Outcome;
  readonly priorExitCode: number | null;
  readonly priorStderrTail: string;
}

/** Whether a failed run is retried, and why not when it is not. */
interface RetryDecision {
  readonly retry: boolean;
  readonly note?: string | undefined;
  readonly observation?: RetryJudgmentObservation | undefined;
}

/**
 * Whether a failed exec result is retried. A timed-out or cancelled run never
 * is (structure: the caller or an operator stopped it). A failure the program
 * can name from its exit code or errno is decided in code; any other is read
 * by Jev (`engine.tools.exec-retry`), with its fallback when Jev fails. The run is
 * retried only when the category is one the caller listed in `retry.on`
 * (default network, lock, busy). A failure no one could classify is not
 * retried and the result says so; the command's own result is never replaced.
 */
async function decideRetry(
  result: ExecCommandResult,
  allowed: ReadonlyArray<ExecRetryCategory> | undefined,
  signal: AbortSignal | undefined,
): Promise<RetryDecision> {
  signal?.throwIfAborted();
  if (result.timed_out || result.cancelled || result.denied || result.prompt_declined) return { retry: false };
  const retryOn = allowed ?? DEFAULT_RETRY_ON;
  const known = knownFailure(result);
  if (known !== undefined) return { retry: known !== 'lasting' && retryOn.includes(known) };
  let capturedSignal = 0;
  let capturedOutcome: Outcome = 'act';
  const outcome = await judge({
    site: EXEC_RETRY_SITE,
    battery: execRetry,
    state: execFailureView(result.cmd, result.exit_code, outputTail(result.stdout), outputTail(result.stderr)),
    settle: ({ category }) => {
      capturedSignal = category.confidence;
      capturedOutcome = category.outcome;
      return category.outcome === 'act' ? category.choice : undefined;
    },
    fallback: () => undefined,
    describe: (category) => category !== undefined && category !== 'lasting' && retryOn.includes(category) ? `retried on ${category}` : `stopped (${category})`,
    ...(signal === undefined ? {} : { signal }),
  });
  const category = outcome.value;
  if (category === undefined) {
    const reason = outcome.why === 'off' ? 'decision models are off'
      : outcome.why === 'unsure' ? 'the reading was not sure' : outcome.detail ?? 'no reading arrived';
    return { retry: false, note: `retry: the failure could not be classified (${reason}); not retried. Rerun the command if the failure is temporary.` };
  }
  const willRetry = category !== 'lasting' && retryOn.includes(category);
  const observation: RetryJudgmentObservation | undefined = willRetry && outcome.decisionId
    ? {
        decisionId: outcome.decisionId,
        category,
        signal: capturedSignal,
        outcome: capturedOutcome,
        priorExitCode: result.exit_code,
        priorStderrTail: outputTail(result.stderr).trim(),
      }
    : undefined;
  return { retry: willRetry, ...(observation ? { observation } : {}) };
}

/**
 * Whether a failed exec result would be retried (see decideRetry).
 *
 * @param result - The failed command result.
 * @param allowed - The caller's retry-on categories.
 */
export async function isRetryableExecResult(
  result: ExecCommandResult,
  allowed?: ReadonlyArray<ExecRetryCategory>,
  signal?: AbortSignal,
): Promise<boolean> {
  return (await decideRetry(result, allowed, signal)).retry;
}

export async function runWithRetry(
  cmdStr: string,
  cmdInput: ExecCommandInput,
  runOnce: () => Promise<ExecCommandResult>,
  signal?: AbortSignal,
): Promise<ExecCommandResult> {
  if (!cmdInput.retry) {
    return runOnce();
  }

  const maxRetries = Math.min(cmdInput.retry.max ?? 3, 10);
  const delayMs = cmdInput.retry.delay_ms ?? 1000;
  const maxDelayMs = cmdInput.retry.max_delay_ms ?? 30_000;
  const backoff = cmdInput.retry.backoff ?? 'exponential';
  const retryOn = cmdInput.retry.on;
  let lastResult: ExecCommandResult | undefined;
  const pendingObservations: RetryJudgmentObservation[] = [];
  const flushFinalFailureObservations = (finalResult: ExecCommandResult): void => {
    if (pendingObservations.length === 0 || finalResult.timed_out || finalResult.cancelled) return;
    const answers = Object.keys(EXEC_FAILURE_OPTIONS);
    const finalTail = outputTail(finalResult.stderr).trim();
    for (const obs of pendingObservations) {
      if (
        finalResult.exit_code === obs.priorExitCode
        && obs.priorStderrTail.length > 0
        && finalTail === obs.priorStderrTail
      ) {
        recordDecisionTruth(obs.decisionId, {
          source: 'outcome',
          checks: [{
            fixture: 'live:exec-retry',
            aspect: 'category',
            expected: 'lasting',
            got: obs.category,
            correct: false,
            signal: obs.signal,
            outcome: obs.outcome,
            answers,
          }],
        }, { site: EXEC_RETRY_SITE });
      }
    }
    pendingObservations.length = 0;
  };

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    signal?.throwIfAborted();
    lastResult = await runOnce();
    if (lastResult.success) {
      if (pendingObservations.length > 0) {
        // Measurement-only: an eventual retry succeeded, proving all prior retryable classifications were transient.
        const answers = Object.keys(EXEC_FAILURE_OPTIONS);
        for (const obs of pendingObservations) {
          recordDecisionTruth(obs.decisionId, {
            source: 'outcome',
            checks: [{
              fixture: 'live:exec-retry',
              aspect: 'category',
              expected: obs.category,
              got: obs.category,
              correct: true,
              signal: obs.signal,
              outcome: obs.outcome,
              answers,
            }],
          }, { site: EXEC_RETRY_SITE });
        }
        pendingObservations.length = 0;
      }
      return { ...lastResult, retries: attempt };
    }
    if (attempt < maxRetries) {
      const decision = await decideRetry(lastResult, retryOn, signal);
      if (!decision.retry) {
        flushFinalFailureObservations(lastResult);
        logger.debug('exec: not retrying', { cmd: cmdStr, attempt, stderr: lastResult.stderr.slice(0, 200) });
        return {
          ...lastResult,
          retries: attempt,
          ...(decision.note === undefined ? {} : { warnings: [...(lastResult.warnings ?? []), decision.note] }),
        };
      }
      if (decision.observation) pendingObservations.push(decision.observation);
      const delay = computeRetryDelay(attempt, delayMs, backoff, maxDelayMs);
      logger.debug('exec: retrying after jittered delay', { cmd: cmdStr, attempt, delay: Math.round(delay) });
      await sleep(delay, signal === undefined ? {} : { signal });
      signal?.throwIfAborted();
    }
  }

  flushFinalFailureObservations(lastResult!);
  return { ...lastResult!, retries: maxRetries };
}
