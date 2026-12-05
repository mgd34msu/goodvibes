/**
 * Evaluation Harness, external task-suite adapter (Terminal-Bench-style).
 *
 * A Terminal-Bench task suite is a DIRECTORY of tasks, each its own
 * subdirectory holding a task definition and a verification script:
 *
 *   <suiteDir>/
 *     <taskId>/
 *       task.json     { id, instruction, verify, timeoutMs? }
 *       verify.sh     exits 0 = pass, non-zero = fail
 *       ...           any fixtures the task needs
 *
 * This adapter runs each task through a REAL session, supplied by the caller as
 * an injectable `TaskSessionExecutor` (the seam a consumer fills with an actual
 * model-driven session operating in the task's working directory), and then
 * runs the task's verification script to decide pass/fail. It reports a
 * per-task result and an aggregate.
 *
 * The verifier a task is judged by is the suite's, not whatever the session
 * left in the task directory: before the session runs, the verification
 * script and the files task.json lists in `verifyFiles` are copied out of the
 * task directory into a private snapshot (and, when the caller names the
 * original suite, their sha256 compared with it). Verification runs that
 * snapshot, contained (runContained, origin `project`) with the task directory
 * read-only, so a session that rewrites verify.sh to `exit 0` still fails.
 *
 * SCOPE (honest). This is the adapter CONTRACT plus a default script verifier,
 * not a benchmark import: it does not bundle Terminal-Bench's task corpus, a
 * container runtime, or a specific model harness. The session executor and (if
 * desired) the verifier are injected, so the same contract drives the bundled
 * example suite in tests and a real suite + real session in a consumer.
 */

import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { ContainmentUnavailableError, runContained } from '../sandbox/contained-spawn.js';
import { hostSandboxAvailability } from '../../tools/exec/sandbox.js';
import type { EvalRawResult, EvalResult, EvalSuiteResult } from './types.js';

/** One task's on-disk definition (task.json). */
export interface TaskDefinition {
  /** Stable task id (used as the result key). Defaults to the task directory name when omitted. */
  readonly id: string;
  /** The instruction handed to the session. */
  readonly instruction: string;
  /** Path (relative to the task directory) to the verification script. Defaults to `verify.sh`. */
  readonly verify: string;
  /** Optional per-task wall-clock cap for the session executor, in ms. */
  readonly timeoutMs?: number;
  /** Files (relative to the task directory) the verifier reads besides its script; snapshotted with it before the session runs. */
  readonly verifyFiles?: readonly string[];
}

/** What the session executor is given for one task. */
export interface TaskExecutionContext {
  readonly taskId: string;
  /** Absolute path to the task directory (definition + fixtures + verify script). */
  readonly taskDir: string;
  /** The instruction from the task definition. */
  readonly instruction: string;
  readonly timeoutMs?: number | undefined;
  /** Fires when the owner stops the suite; the executor ends the session and reports it not completed. */
  readonly signal?: AbortSignal | undefined;
}

/** Measured token, cache, cost, and turn telemetry for one task session. */
export interface TaskSessionTelemetry {
  readonly inputTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
  readonly cachedInputTokens?: number | undefined;
  readonly costUsd?: number | undefined;
  readonly turns?: number | undefined;
  readonly toolCalls?: number | undefined;
}

/** The outcome the session executor reports (whether the session ran to completion). */
export interface TaskSessionOutcome {
  readonly completed: boolean;
  readonly summary?: string;
  readonly telemetry?: TaskSessionTelemetry | undefined;
}

/** The injectable "real session" seam: run one task's instruction in its directory. */
export type TaskSessionExecutor = (ctx: TaskExecutionContext) => Promise<TaskSessionOutcome>;

/** What the verifier is given. */
export interface TaskVerifyContext {
  readonly taskId: string;
  readonly taskDir: string;
  /** Absolute path to the verification script: the snapshot taken before the session ran, outside the task directory. */
  readonly verifyScript: string;
  /** The snapshot directory: the script and its `verifyFiles` at their task-relative paths (GOODVIBES_EVAL_VERIFY_DIR for the default verifier). */
  readonly verifyDir: string;
  readonly timeoutMs?: number | undefined;
  /** Fires when the owner stops the suite; the verifier stops its script. */
  readonly signal?: AbortSignal | undefined;
  /**
   * Explicit opt-in permitting verification scripts to run uncontained on the
   * host when bubblewrap/Seatbelt is unavailable. Defaults to false (fail closed).
   */
  readonly allowUnsafeHostVerifier?: boolean | undefined;
}

/** The verifier's verdict. */
export interface TaskVerifyResult {
  readonly passed: boolean;
  readonly output: string;
}

/** Runs a task's verification script and decides pass/fail. Injectable; defaults to a shell runner. */
export type TaskVerifier = (ctx: TaskVerifyContext) => Promise<TaskVerifyResult>;

/** One task's result. */
export interface TaskResult {
  readonly taskId: string;
  readonly passed: boolean;
  readonly sessionCompleted: boolean;
  readonly verifierPassed: boolean;
  readonly verifierOutput: string;
  readonly reason: string;
  readonly durationMs: number;
  readonly telemetry?: TaskSessionTelemetry | undefined;
}

/** The aggregate for a whole suite directory. */
export interface TaskSuiteResult {
  readonly suiteDir: string;
  readonly results: readonly TaskResult[];
  readonly passed: boolean;
  readonly total: number;
  readonly passedCount: number;
}

export interface RunTaskSuiteOptions {
  /** The real-session seam. Required, there is no faked default session. */
  readonly executor: TaskSessionExecutor;
  /** Verification runner. Defaults to {@link defaultShellVerifier} (runs the script, exit 0 = pass). */
  readonly verifier?: TaskVerifier;
  /**
   * The original suite when `suiteDir` is a working copy of it: each task's
   * verification files are compared (sha256) with the original's before the
   * session runs, and a task whose files differ fails without running.
   */
  readonly sourceDir?: string;
  /**
   * Stops the suite: the running session and verifier are stopped and no
   * further task starts. The result then holds only the tasks that ran.
   */
  readonly signal?: AbortSignal | undefined;
  /**
   * Explicit opt-in permitting {@link defaultShellVerifier} to run uncontained
   * on the host when OS containment (bubblewrap/Seatbelt) is unavailable.
   * Defaults to false (fail closed).
   */
  readonly allowUnsafeHostVerifier?: boolean | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Load and validate a task.json from a task directory. Throws a named error on a malformed definition. */
export function loadTaskDefinition(taskDir: string): TaskDefinition {
  const defPath = join(taskDir, 'task.json');
  if (!existsSync(defPath)) {
    throw new Error(`task-suite: ${taskDir} has no task.json`);
  }
  const parsed = JSON.parse(readFileSync(defPath, 'utf-8')) as unknown;
  if (!isRecord(parsed) || typeof parsed.instruction !== 'string' || parsed.instruction.length === 0) {
    throw new Error(`task-suite: ${defPath} is missing a non-empty "instruction"`);
  }
  const dirName = taskDir.split(/[\\/]/).filter(Boolean).pop() ?? taskDir;
  const id = typeof parsed.id === 'string' && parsed.id.length > 0 ? parsed.id : dirName;
  const verify = typeof parsed.verify === 'string' && parsed.verify.length > 0 ? parsed.verify : 'verify.sh';
  const timeoutMs = typeof parsed.timeoutMs === 'number' ? parsed.timeoutMs : undefined;
  const verifyFiles = parsed.verifyFiles === undefined ? undefined
    : Array.isArray(parsed.verifyFiles) && parsed.verifyFiles.every((entry) => typeof entry === 'string' && entry.length > 0)
      ? parsed.verifyFiles as string[]
      : (() => { throw new Error(`task-suite: ${defPath} "verifyFiles" must be a list of paths relative to the task directory`); })();
  for (const file of [verify, ...(verifyFiles ?? [])]) taskRelativePath(taskDir, file, defPath);
  return { id, instruction: parsed.instruction, verify, ...(timeoutMs !== undefined ? { timeoutMs } : {}), ...(verifyFiles ? { verifyFiles } : {}) };
}

/** A path task.json names, which must stay inside the task directory. */
function taskRelativePath(taskDir: string, file: string, defPath: string): string {
  const rel = normalize(file);
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) {
    throw new Error(`task-suite: ${defPath} names ${file}, which is not inside the task directory`);
  }
  return rel;
}

const sha256File = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');

/**
 * Copy the task's verification script and its `verifyFiles` out of the task
 * directory into a private snapshot, before the session can touch them. With
 * `sourceTaskDir` (the same task in the original suite), every snapshotted
 * file must have the original's sha256. Throws a named reason otherwise.
 */
function snapshotVerifier(taskDir: string, task: TaskDefinition, sourceTaskDir: string | undefined): string {
  const dir = mkdtempSync(join(tmpdir(), 'goodvibes-eval-verify-'));
  try {
    for (const file of [task.verify, ...(task.verifyFiles ?? [])]) {
      const rel = taskRelativePath(taskDir, file, join(taskDir, 'task.json'));
      const from = join(taskDir, rel);
      if (!existsSync(from) || !statSync(from).isFile()) throw new Error(`verification file ${rel} is missing from the task`);
      const to = join(dir, rel);
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(from, to);
      if (sourceTaskDir !== undefined) {
        const original = join(sourceTaskDir, rel);
        if (!existsSync(original) || sha256File(original) !== sha256File(to)) throw new Error(`verification file ${rel} differs from the suite's`);
      }
    }
    return dir;
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/** A discovered task: its parsed definition and the absolute directory it lives in. */
export interface DiscoveredTask {
  readonly definition: TaskDefinition;
  readonly taskDir: string;
}

/** Discover the task subdirectories (each containing a task.json) of a suite directory, sorted by id. */
export function discoverTasks(suiteDir: string): DiscoveredTask[] {
  const root = resolve(suiteDir);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error(`task-suite: ${root} is not a directory`);
  }
  const tasks: DiscoveredTask[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const taskDir = join(root, entry.name);
    if (!existsSync(join(taskDir, 'task.json'))) continue;
    tasks.push({ definition: loadTaskDefinition(taskDir), taskDir });
  }
  return tasks.sort((a, b) => a.definition.id.localeCompare(b.definition.id));
}

const VERIFY_ENV_NAMES = ['PATH', 'LANG', 'LC_ALL', 'TZ', 'TERM'] as const;

export interface ShellVerifierOptions {
  /**
   * Explicit opt-in permitting verification scripts to run uncontained on the
   * host when bubblewrap/Seatbelt is unavailable. Defaults to false (fail closed).
   */
  readonly allowUnsafeHostVerifier?: boolean | undefined;
  /** Injectable containment runner for deterministic testing without module mocking. */
  readonly runContainedImpl?: typeof runContained | undefined;
}

/**
 * Create a shell verifier that runs the snapshotted verification script through
 * `bash`, contained (origin `project`, network off, task directory read-only).
 * Fails closed with an explicit containment-unavailable error when no OS
 * sandbox boundary exists unless `allowUnsafeHostVerifier: true` is opted in.
 */
export function createShellVerifier(options: ShellVerifierOptions = {}): TaskVerifier {
  const execContained = options.runContainedImpl ?? runContained;
  return async (ctx) => {
    if (!existsSync(ctx.verifyScript)) {
      return { passed: false, output: `verification script not found: ${ctx.verifyScript}` };
    }
    const allowUnsafeHost = ctx.allowUnsafeHostVerifier === true || options.allowUnsafeHostVerifier === true;
    const timeoutMs = ctx.timeoutMs ?? 60_000;
    const env: Record<string, string> = { HOME: tmpdir(), GOODVIBES_EVAL_VERIFY_DIR: ctx.verifyDir };
    for (const name of VERIFY_ENV_NAMES) {
      const value = process.env[name];
      if (value !== undefined) env[name] = value;
    }
    // Expose the current runtime executable's directory read-only so verifiers
    // invoking `bun` succeed inside bubblewrap even when $HOME is masked/isolated.
    const readOnlyPaths: string[] = [ctx.verifyDir];
    try {
      const runtimeBinDir = dirname(realpathSync(process.execPath));
      if (runtimeBinDir && !readOnlyPaths.includes(runtimeBinDir)) {
        readOnlyPaths.push(runtimeBinDir);
        const existingPath = env['PATH'] ?? '';
        const pathParts = existingPath.split(delimiter).filter(Boolean);
        if (!pathParts.includes(runtimeBinDir)) {
          env['PATH'] = existingPath ? `${runtimeBinDir}${delimiter}${existingPath}` : runtimeBinDir;
        }
      }
    } catch { /* best-effort runtime dir detection */ }
    const limit = AbortSignal.timeout(timeoutMs);
    const signal = ctx.signal ? AbortSignal.any([limit, ctx.signal]) : limit;
    try {
      const result = await execContained({
        argv: ['bash', ctx.verifyScript],
        cwd: ctx.taskDir,
        env,
        signal,
        origin: 'project',
        containment: {
          boundary: allowUnsafeHost ? 'host-allowed' : 'required',
          network: allowUnsafeHost ? 'on' : 'off',
          writable: [],
          readOnly: readOnlyPaths,
          reason: `the verification script of task ${ctx.taskId} reads the task directory without changing it`,
        },
      });
      const output = `${result.stdout}${result.stderr}`.trim();
      if (result.applied.backend === 'host' && !allowUnsafeHost) {
        return {
          passed: false,
          output: `verification script refused (containment unavailable): OS sandbox boundary is required to verify task ${ctx.taskId} (${hostSandboxAvailability().reason}). Pass allowUnsafeHostVerifier: true to explicitly opt in to uncontained host verification.`,
        };
      }
      const host = result.applied.backend === 'host'
        ? `verification was NOT isolated (allowUnsafeHostVerifier=true): it ran on the host with the task directory writable (${hostSandboxAvailability().reason})`
        : '';
      if (result.exitCode === 0) return { passed: true, output: [output, host].filter(Boolean).join('\n') };
      const stopped = ctx.signal?.aborted ? 'verification script was stopped by the owner' : `verification script was stopped after ${timeoutMs} ms`;
      const fault = result.exitCode === null ? stopped : '';
      return { passed: false, output: [output, fault, host].filter(Boolean).join('\n') };
    } catch (error) {
      if (ctx.signal?.aborted) return { passed: false, output: 'verification script was stopped by the owner' };
      if (limit.aborted) return { passed: false, output: `verification script was stopped after ${timeoutMs} ms` };
      if (error instanceof ContainmentUnavailableError) {
        return {
          passed: false,
          output: `verification script could not run (containment unavailable): ${error.reason} ${error.next} Pass allowUnsafeHostVerifier: true only if you explicitly accept uncontained host verification.`,
        };
      }
      const reason = error instanceof Error ? error.message : String(error);
      return { passed: false, output: `verification script could not run: ${reason}` };
    }
  };
}

/**
 * Default verifier: run the snapshotted verification script through `bash`,
 * contained (origin `project`, network off, task directory read-only), and
 * fail closed when containment is unavailable unless `allowUnsafeHostVerifier: true`.
 */
export const defaultShellVerifier: TaskVerifier = createShellVerifier();

/**
 * Run every task in `suiteDir` through the injected session executor, then its
 * verification script, and report pass/fail per task. A task passes only when
 * the session completed AND its verifier passed.
 */
export async function runTaskSuite(suiteDir: string, options: RunTaskSuiteOptions): Promise<TaskSuiteResult> {
  const root = resolve(suiteDir);
  const sourceRoot = options.sourceDir !== undefined ? resolve(options.sourceDir) : undefined;
  const verifier = options.verifier ?? defaultShellVerifier;
  const tasks = discoverTasks(root);
  const results: TaskResult[] = [];

  for (const { definition: task, taskDir } of tasks) {
    // Stopped by the owner: no further task starts.
    if (options.signal?.aborted) break;
    const startedAt = Date.now();

    // The verifier is taken out of the task directory before the session can change it.
    let verifyDir: string;
    try {
      verifyDir = snapshotVerifier(taskDir, task, sourceRoot !== undefined ? join(sourceRoot, relative(root, taskDir)) : undefined);
    } catch (err) {
      const reason = `task was not run: ${err instanceof Error ? err.message : String(err)}`;
      results.push({ taskId: task.id, passed: false, sessionCompleted: false, verifierPassed: false, verifierOutput: reason, reason, durationMs: Date.now() - startedAt });
      continue;
    }

    let sessionCompleted = false;
    let sessionSummary = '';
    let sessionTelemetry: TaskSessionTelemetry | undefined;
    try {
      const outcome = await options.executor({
        taskId: task.id,
        taskDir,
        instruction: task.instruction,
        timeoutMs: task.timeoutMs,
        signal: options.signal,
      });
      sessionCompleted = outcome.completed;
      sessionSummary = outcome.summary ?? '';
      sessionTelemetry = outcome.telemetry;
    } catch (err) {
      sessionCompleted = false;
      sessionSummary = err instanceof Error ? err.message : String(err);
    }

    let verifierPassed = false;
    let verifierOutput = 'skipped (session did not complete)';
    if (sessionCompleted) {
      try {
        const verdict = await verifier({
          taskId: task.id,
          taskDir,
          verifyScript: join(verifyDir, normalize(task.verify)),
          verifyDir,
          timeoutMs: task.timeoutMs,
          signal: options.signal,
          ...(options.allowUnsafeHostVerifier !== undefined ? { allowUnsafeHostVerifier: options.allowUnsafeHostVerifier } : {}),
        });
        verifierPassed = verdict.passed;
        verifierOutput = verdict.output;
      } catch (err) {
        // One verifier that throws must not discard every other task's result.
        verifierPassed = false;
        verifierOutput = `verifier threw: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
    rmSync(verifyDir, { recursive: true, force: true });

    const passed = sessionCompleted && verifierPassed;
    results.push({
      taskId: task.id,
      passed,
      sessionCompleted,
      verifierPassed,
      verifierOutput,
      reason: !sessionCompleted
        ? `session did not complete${sessionSummary ? `: ${sessionSummary}` : ''}`
        : verifierPassed
          ? 'session completed and verification passed'
          : 'session completed but verification failed (see verifierOutput)',
      durationMs: Date.now() - startedAt,
      ...(sessionTelemetry ? { telemetry: sessionTelemetry } : {}),
    });
  }

  const passedCount = results.filter((r) => r.passed).length;
  return {
    suiteDir: root,
    results,
    total: results.length,
    passedCount,
    passed: results.length > 0 && passedCount === results.length,
  };
}

/** Format a task-suite result as sentences, one per task, that wrap at any width. */
export function formatTaskSuiteResult(result: TaskSuiteResult): string {
  const lines: string[] = [`The task suite in ${result.suiteDir}: ${result.passedCount} of ${result.total} task${result.total === 1 ? '' : 's'} passed.`];
  for (const r of result.results) {
    lines.push(`  ${r.taskId} ${r.passed ? 'passed' : 'failed'}${r.reason ? `: ${r.reason}` : ''}.`.replace(/\.\.$/, '.'));
  }
  return lines.join('\n');
}

/**
 * Unbiased pass@k estimator (Chen et al.): probability that at least 1 of `k`
 * independent samples succeeds given `c` successes out of `n` trials.
 */
export function computePassAtK(n: number, c: number, k: number): number {
  if (n <= 0 || k <= 0 || c <= 0) return 0;
  const effK = Math.min(k, n);
  if (n - c < effK) return 1;
  let probAllFail = 1;
  for (let i = 0; i < effK; i++) {
    probAllFail *= (n - c - i) / (n - i);
  }
  return Math.max(0, Math.min(1, 1 - probAllFail));
}

export interface TaskTrialStats {
  readonly taskId: string;
  readonly trials: number;
  readonly passedTrials: number;
  readonly passAt1: number;
  readonly passAtK: number;
  readonly meanDurationMs: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number;
  readonly costUsd: number;
}

export interface TaskSuiteTrialsSummary {
  readonly trials: number;
  readonly k: number;
  readonly taskCount: number;
  readonly passAt1: number;
  readonly passAtK: number;
  readonly totalDurationMs: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheHitRate: number | null;
  readonly costUsd: number;
  readonly tasks: readonly TaskTrialStats[];
}

/** Aggregate multi-trial task-suite runs into pass@1, pass@k, token, cache-hit, cost, and latency metrics. */
export function summarizeTaskSuiteTrials(
  trials: readonly TaskSuiteResult[],
  k: number = trials.length,
): TaskSuiteTrialsSummary {
  const effK = Math.max(1, Math.min(k, Math.max(1, trials.length)));
  const byTask = new Map<string, TaskResult[]>();
  for (const trial of trials) {
    for (const r of trial.results) {
      const list = byTask.get(r.taskId) ?? [];
      list.push(r);
      byTask.set(r.taskId, list);
    }
  }
  const tasks: TaskTrialStats[] = [];
  let totalInput = 0;
  let totalOutput = 0;
  let totalCached = 0;
  let totalCost = 0;
  let totalDuration = 0;
  for (const [taskId, items] of [...byTask.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const n = items.length;
    const c = items.filter((item) => item.passed).length;
    const inTok = items.reduce((s, item) => s + (item.telemetry?.inputTokens ?? 0), 0);
    const outTok = items.reduce((s, item) => s + (item.telemetry?.outputTokens ?? 0), 0);
    const cacheTok = items.reduce((s, item) => s + (item.telemetry?.cachedInputTokens ?? 0), 0);
    const cost = items.reduce((s, item) => s + (item.telemetry?.costUsd ?? 0), 0);
    const dur = items.reduce((s, item) => s + item.durationMs, 0);
    totalInput += inTok;
    totalOutput += outTok;
    totalCached += cacheTok;
    totalCost += cost;
    totalDuration += dur;
    tasks.push({
      taskId,
      trials: n,
      passedTrials: c,
      passAt1: computePassAtK(n, c, 1),
      passAtK: computePassAtK(n, c, effK),
      meanDurationMs: n > 0 ? Math.round(dur / n) : 0,
      inputTokens: inTok,
      outputTokens: outTok,
      cachedInputTokens: cacheTok,
      costUsd: cost,
    });
  }
  const taskCount = tasks.length;
  const passAt1 = taskCount > 0 ? tasks.reduce((s, t) => s + t.passAt1, 0) / taskCount : 0;
  const passAtK = taskCount > 0 ? tasks.reduce((s, t) => s + t.passAtK, 0) / taskCount : 0;
  const cacheDenom = totalInput + totalCached;
  const cacheHitRate = cacheDenom > 0 ? totalCached / cacheDenom : null;
  return {
    trials: trials.length,
    k: effK,
    taskCount,
    passAt1,
    passAtK,
    totalDurationMs: totalDuration,
    inputTokens: totalInput,
    outputTokens: totalOutput,
    cachedInputTokens: totalCached,
    cacheHitRate,
    costUsd: totalCost,
    tasks,
  };
}

export function formatTaskSuiteTrialsSummary(summary: TaskSuiteTrialsSummary, label?: string): string {
  const pct = (v: number): string => `${(v * 100).toFixed(1)}%`;
  const heading = label ? `[${label}] ` : '';
  const cacheText = summary.cacheHitRate === null ? 'n/a' : pct(summary.cacheHitRate);
  const lines: string[] = [
    `${heading}${summary.taskCount} tasks × ${summary.trials} trial(s): pass@1=${pct(summary.passAt1)}, pass@${summary.k}=${pct(summary.passAtK)}, tokens=${summary.inputTokens}in/${summary.outputTokens}out (cache=${cacheText}), cost=$${summary.costUsd.toFixed(4)}, wall=${summary.totalDurationMs}ms`,
  ];
  for (const t of summary.tasks) {
    lines.push(`  ${t.taskId}: ${t.passedTrials}/${t.trials} (pass@1=${pct(t.passAt1)}, pass@${summary.k}=${pct(t.passAtK)}, mean=${t.meanDurationMs}ms)`);
  }
  return lines.join('\n');
}

/**
 * A task-suite run read as an eval suite result, so baselines, the regression
 * gate and the eval views carry real task outcomes: a task that passed scores
 * 100 and one that did not scores 0 (failing its floor), on the quality
 * dimension, with its measured duration. `startedAt` is when the run began.
 */
export function taskSuiteAsEvalSuite(suite: string, result: TaskSuiteResult, startedAt: number): EvalSuiteResult {
  let clock = startedAt;
  const results = result.results.map((task): EvalResult => {
    const taskStartedAt = clock;
    clock += task.durationMs;
    const score = task.passed ? 100 : 0;
    const tel = task.telemetry;
    const hasTokens = tel !== undefined && (
      tel.inputTokens !== undefined
      || tel.outputTokens !== undefined
      || tel.cachedInputTokens !== undefined
    );
    const observations: Record<string, number | string | boolean> = {
      verifierPassed: task.verifierPassed,
      ...(tel?.cachedInputTokens !== undefined ? { cachedInputTokens: tel.cachedInputTokens } : {}),
      ...(tel?.turns !== undefined ? { turns: tel.turns } : {}),
      ...(tel?.toolCalls !== undefined ? { toolCalls: tel.toolCalls } : {}),
    };
    const raw: EvalRawResult = {
      completed: task.sessionCompleted,
      durationMs: task.durationMs,
      ...(hasTokens ? {
        tokens: {
          input: tel.inputTokens ?? 0,
          output: tel.outputTokens ?? 0,
          ...(tel.cachedInputTokens !== undefined ? { cached: tel.cachedInputTokens } : {}),
        },
      } : {}),
      ...(tel?.costUsd !== undefined ? { costUsd: tel.costUsd } : {}),
      observations,
      ...(task.passed ? {} : { errorMessage: task.reason }),
    };
    return {
      scenario: {
        id: task.taskId,
        name: task.taskId,
        suite,
        description: `Task ${task.taskId}: run through a real session, then its verification script.`,
        tags: ['task'],
        // The recorded outcome; a task is run again only by running the suite again.
        run: async () => raw,
      },
      raw,
      scorecard: {
        scenarioId: task.taskId,
        scenarioName: task.taskId,
        dimensions: [{ dimension: 'quality', score, weight: 1, rationale: task.reason }],
        compositeScore: score,
        passed: task.passed,
        ...(task.passed ? {} : { notes: [task.reason] }),
      },
      startedAt: taskStartedAt,
      finishedAt: clock,
    };
  });
  return {
    suite,
    startedAt,
    finishedAt: clock,
    results,
    meanScore: results.length > 0 ? results.reduce((sum, entry) => sum + entry.scorecard.compositeScore, 0) / results.length : 0,
    passed: result.passed,
  };
}
