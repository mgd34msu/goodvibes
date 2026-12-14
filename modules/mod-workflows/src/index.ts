import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText, redactValue } from '@goodvibes/redaction';
import { compileSafeRegex, type SafeRegex } from '@goodvibes/sandbox';

export interface WorkflowCondition {
  readonly stepId: string;
  readonly op: 'equals' | 'contains' | 'matches' | 'truthy' | 'failed';
  readonly value?: string | undefined;
}

export interface WorkflowRetryPolicy {
  readonly maxAttempts: number;
  readonly backoffMs?: number | undefined;
  readonly maxBackoffMs?: number | undefined;
  readonly multiplier?: number | undefined;
}

export interface WorkflowStepDef {
  readonly id: string;
  readonly name: string;
  readonly prompt: string;
  readonly dependsOn?: readonly string[] | undefined;
  readonly when?: WorkflowCondition | undefined;
  readonly onDependencyFailure?: 'skip' | 'run' | 'fail' | undefined;
  readonly retry?: WorkflowRetryPolicy | undefined;
  readonly files?: readonly string[] | undefined;
}

export interface WorkflowDefinition {
  readonly id: string;
  readonly name: string;
  readonly maxConcurrency?: number | undefined;
  readonly steps: readonly WorkflowStepDef[];
}

export interface WorkflowStepResult {
  readonly stepId: string;
  readonly status: 'pending' | 'running' | 'done' | 'failed' | 'skipped';
  readonly attempts: number;
  readonly output?: string | undefined;
  readonly error?: string | undefined;
  readonly startedAt?: number | undefined;
  readonly finishedAt?: number | undefined;
}

export interface WorkflowRunRecord {
  readonly runId: string;
  readonly workflowId: string;
  readonly status: 'running' | 'completed' | 'failed' | 'cancelled';
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly results: readonly WorkflowStepResult[];
  readonly inputs?: Readonly<Record<string, string>> | undefined;
}

/** Topological sort with strict non-empty, duplicate-ID, cycle, and unknown-dependency validation. */
export function sortWorkflowSteps(steps: readonly WorkflowStepDef[]): WorkflowStepDef[] {
  if (steps.length === 0) {
    throw new Error('Workflow must contain at least one step');
  }
  const byId = new Map<string, WorkflowStepDef>();
  for (const s of steps) {
    if (!s.id.trim()) {
      throw new Error('Workflow step id cannot be empty');
    }
    if (byId.has(s.id)) {
      throw new Error(`Duplicate workflow step id: "${s.id}"`);
    }
    byId.set(s.id, s);
  }
  for (const s of steps) {
    if (s.when && !byId.has(s.when.stepId)) {
      throw new Error(`Workflow step "${s.id}" condition references unknown step "${s.when.stepId}"`);
    }
  }

  const state = new Map<string, 'visiting' | 'visited'>();
  const ordered: WorkflowStepDef[] = [];

  const visit = (step: WorkflowStepDef): void => {
    const st = state.get(step.id);
    if (st === 'visited') return;
    if (st === 'visiting') throw new Error(`Workflow cycle detected at step "${step.id}"`);
    state.set(step.id, 'visiting');
    const deps = new Set(step.dependsOn ?? []);
    if (step.when) deps.add(step.when.stepId);
    for (const depId of deps) {
      const dep = byId.get(depId);
      if (!dep) throw new Error(`Workflow step "${step.id}" depends on unknown step "${depId}"`);
      visit(dep);
    }
    state.set(step.id, 'visited');
    ordered.push(step);
  };

  for (const s of steps) visit(s);
  return ordered;
}

/**
 * Compile a user-supplied workflow condition regex into a guaranteed linear-time
 * Thompson NFA (`SafeRegex`) — eliminates exponential and polynomial ReDoS by construction.
 */
export function compileSafeWorkflowRegex(pattern: string): SafeRegex {
  return compileSafeRegex(pattern, { ignoreCase: true, label: 'Workflow condition regex' });
}

function evaluateCondition(
  cond: WorkflowCondition,
  stepResults: ReadonlyMap<string, WorkflowStepResult>,
): boolean {
  const target = stepResults.get(cond.stepId);
  if (!target) return false;
  if (cond.op === 'failed') return target.status === 'failed';
  if (target.status !== 'done') return false;
  const out = target.output ?? '';
  switch (cond.op) {
    case 'truthy':
      return out.trim().length > 0 && out.trim().toLowerCase() !== 'false' && out.trim() !== '0';
    case 'equals':
      return out.trim() === (cond.value ?? '').trim();
    case 'contains':
      return out.includes(cond.value ?? '');
    case 'matches': {
      const pattern = cond.value ?? '';
      try {
        return compileSafeWorkflowRegex(pattern).test(out.slice(0, 16_384));
      } catch {
        return false;
      }
    }
  }
}

export type WorkflowStepRunner = (
  step: WorkflowStepDef,
  priorOutputs: Readonly<Record<string, string>>,
  signal?: AbortSignal,
) => Promise<string>;

export interface WorkflowRunOptions {
  readonly inputs?: Readonly<Record<string, string>> | undefined;
  readonly maxConcurrency?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
}

const MAX_RETAINED_RUNS = 500;
const MAX_RETRY_ATTEMPTS = 5;
const MAX_RETRY_BACKOFF_MS = 30_000;
const MAX_WORKFLOW_PROMPT_CHARS = 262_144;

function normalizeWorkflowFilePath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const normalized = posix.normalize(trimmed.replace(/\\/g, '/')).replace(/^\.\//, '');
  return normalized === '.' ? '' : normalized;
}

function interpolateWorkflowPrompt(
  prompt: string,
  inputs?: Readonly<Record<string, string>>,
): string {
  if (prompt.length > MAX_WORKFLOW_PROMPT_CHARS) {
    throw new Error(`Interpolated workflow prompt exceeds maximum size (${MAX_WORKFLOW_PROMPT_CHARS} chars)`);
  }
  if (!inputs || Object.keys(inputs).length === 0) return prompt;
  let outputChars = prompt.length;
  return prompt.replace(/\{\{\s*(?:inputs\.)?([a-zA-Z0-9_.-]+)\s*\}\}/g, (match, key: string) => {
    const replacement = Object.prototype.hasOwnProperty.call(inputs, key) ? inputs[key]! : match;
    outputChars += replacement.length - match.length;
    if (outputChars > MAX_WORKFLOW_PROMPT_CHARS) {
      throw new Error(`Interpolated workflow prompt exceeds maximum size (${MAX_WORKFLOW_PROMPT_CHARS} chars)`);
    }
    return replacement;
  });
}

function safeParseStepResults(raw: string | null | undefined): WorkflowStepResult[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as WorkflowStepResult[]) : [];
  } catch {
    return [];
  }
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Workflow cancelled'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    (timer as unknown as { unref?: () => void }).unref?.();
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error('Workflow cancelled'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class WorkflowEngine {
  private readonly defs = new Map<string, WorkflowDefinition>();
  private readonly runs: WorkflowRunRecord[] = [];
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly db?: Database | undefined;
  private disposed = false;

  constructor(db?: Database) {
    this.db = db;
    if (db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS mod_workflows (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          description TEXT NOT NULL,
          max_concurrency INTEGER,
          steps_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS mod_workflow_runs (
          run_id TEXT PRIMARY KEY,
          workflow_id TEXT NOT NULL,
          status TEXT NOT NULL,
          started_at INTEGER NOT NULL,
          finished_at INTEGER,
          results_json TEXT NOT NULL,
          context_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS mod_workflow_step_runs (
          run_id TEXT NOT NULL,
          step_id TEXT NOT NULL,
          status TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          output TEXT,
          error TEXT,
          started_at INTEGER,
          finished_at INTEGER,
          PRIMARY KEY (run_id, step_id)
        );
        CREATE INDEX IF NOT EXISTS idx_workflow_runs_wf_started ON mod_workflow_runs(workflow_id, started_at DESC);
      `);
      const wfCols = new Set(
        db.query<{ name: string }, []>('PRAGMA table_info(mod_workflows)').all().map((c) => c.name),
      );
      if (!wfCols.has('max_concurrency')) {
        db.exec('ALTER TABLE mod_workflows ADD COLUMN max_concurrency INTEGER');
      }
      // Recover orphaned 'running' runs from unclean daemon restart
      const now = Date.now();
      const orphanedRuns = db.query<{ run_id: string }, []>(
        "SELECT run_id FROM mod_workflow_runs WHERE status = 'running'",
      ).all();
      db.query(
        "UPDATE mod_workflow_runs SET status = 'failed', finished_at = COALESCE(finished_at, ?) WHERE status = 'running'",
      ).run(now);
      db.query(
        "UPDATE mod_workflow_step_runs SET status = 'failed', error = COALESCE(error, 'Daemon restarted while workflow run was in progress'), finished_at = COALESCE(finished_at, ?) WHERE status = 'running'",
      ).run(now);
      for (const orphan of orphanedRuns) {
        const steps = this.loadRunSteps(orphan.run_id, '[]');
        if (steps.length > 0) {
          db.query('UPDATE mod_workflow_runs SET results_json = ? WHERE run_id = ?').run(
            JSON.stringify(redactValue(steps, 'local')),
            orphan.run_id,
          );
        }
      }
      this.loadFromDb();
    }
  }

  private loadFromDb(): void {
    if (this.disposed || !this.db) return;
    const rows = this.db.query<{ id: string; name: string; max_concurrency: number | null; steps_json: string }, []>(
      'SELECT id, name, max_concurrency, steps_json FROM mod_workflows ORDER BY updated_at DESC, rowid DESC',
    ).all();
    for (const r of rows) {
      if (this.defs.has(r.id)) continue;
      try {
        const steps = JSON.parse(r.steps_json) as WorkflowStepDef[];
        if (Array.isArray(steps) && steps.length > 0) {
          sortWorkflowSteps(steps);
          const mc = r.max_concurrency ?? undefined;
          this.defs.set(r.id, {
            id: r.id,
            name: r.name,
            ...(mc !== undefined && mc > 0 ? { maxConcurrency: mc } : {}),
            steps,
          });
        }
      } catch {
        // Ignore malformed row
      }
    }
  }

  define(def: WorkflowDefinition): WorkflowDefinition {
    if (this.disposed) throw new Error('WorkflowEngine is disposed');
    sortWorkflowSteps(def.steps);
    for (const step of def.steps) {
      if (step.prompt.length > MAX_WORKFLOW_PROMPT_CHARS) {
        throw new Error(`Workflow step "${step.id}" prompt exceeds maximum size (${MAX_WORKFLOW_PROMPT_CHARS} chars)`);
      }
      if (step.when?.op === 'matches') {
        compileSafeWorkflowRegex(step.when.value ?? '');
      }
    }
    const redactedSteps = redactValue(
      def.steps.map((s) => {
        const safePrompt = redactLocalText(s.prompt);
        if (safePrompt.length > MAX_WORKFLOW_PROMPT_CHARS) {
          throw new Error(`Workflow step "${s.id}" prompt exceeds maximum size (${MAX_WORKFLOW_PROMPT_CHARS} chars)`);
        }
        return {
          ...s,
          name: redactLocalText(s.name),
          prompt: safePrompt,
          ...(s.when
            ? {
                when: {
                  ...s.when,
                  ...(s.when.value !== undefined ? { value: redactLocalText(s.when.value) } : {}),
                },
              }
            : {}),
        };
      }),
      'local',
    ) as WorkflowStepDef[];
    for (const step of redactedSteps) {
      if (step.prompt.length > MAX_WORKFLOW_PROMPT_CHARS) {
        throw new Error(`Workflow step "${step.id}" prompt exceeds maximum size (${MAX_WORKFLOW_PROMPT_CHARS} chars)`);
      }
    }
    const normalized: WorkflowDefinition = {
      id: def.id,
      name: redactLocalText(def.name),
      ...(def.maxConcurrency !== undefined ? { maxConcurrency: Math.max(1, Math.min(16, Math.floor(def.maxConcurrency))) } : {}),
      steps: redactedSteps,
    };
    this.defs.set(normalized.id, normalized);
    this.db?.query(
      'INSERT OR REPLACE INTO mod_workflows (id, name, description, max_concurrency, steps_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      normalized.id,
      normalized.name,
      '',
      normalized.maxConcurrency ?? null,
      JSON.stringify(normalized.steps),
      Date.now(),
    );
    return normalized;
  }

  list(): WorkflowDefinition[] {
    if (this.disposed) return [];
    this.loadFromDb();
    return [...this.defs.values()];
  }

  private loadRunSteps(runId: string, fallbackResultsJson: string): WorkflowStepResult[] {
    if (!this.db) return safeParseStepResults(fallbackResultsJson);
    const stepRows = this.db.query<
      { step_id: string; status: string; attempts: number; output: string | null; error: string | null; started_at: number | null; finished_at: number | null },
      [string]
    >('SELECT step_id, status, attempts, output, error, started_at, finished_at FROM mod_workflow_step_runs WHERE run_id = ? ORDER BY rowid ASC').all(runId);
    if (stepRows.length === 0) return safeParseStepResults(fallbackResultsJson);
    return stepRows.map((s) => ({
      stepId: s.step_id,
      status: s.status as WorkflowStepResult['status'],
      attempts: s.attempts,
      ...(s.output !== null ? { output: s.output } : {}),
      ...(s.error !== null ? { error: s.error } : {}),
      ...(s.started_at !== null ? { startedAt: s.started_at } : {}),
      ...(s.finished_at !== null ? { finishedAt: s.finished_at } : {}),
    }));
  }

  listRuns(workflowId?: string, limit = 50): WorkflowRunRecord[] {
    if (this.disposed) return [];
    const clamped = Math.max(1, Math.min(MAX_RETAINED_RUNS, Math.floor(limit)));
    if (this.db) {
      const rows = workflowId
        ? this.db.query<
            { run_id: string; workflow_id: string; status: string; started_at: number; finished_at: number | null; results_json: string; context_json: string },
            [string, number]
          >('SELECT * FROM mod_workflow_runs WHERE workflow_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?').all(workflowId, clamped)
        : this.db.query<
            { run_id: string; workflow_id: string; status: string; started_at: number; finished_at: number | null; results_json: string; context_json: string },
            [number]
          >('SELECT * FROM mod_workflow_runs ORDER BY started_at DESC, rowid DESC LIMIT ?').all(clamped);
      return rows.map((r) => {
        const results = this.loadRunSteps(r.run_id, r.results_json);
        let inputs: Record<string, string> | undefined;
        try {
          const parsed = JSON.parse(r.context_json) as Record<string, string>;
          if (parsed && Object.keys(parsed).length > 0) inputs = parsed;
        } catch { /* ignore */ }
        return {
          runId: r.run_id,
          workflowId: r.workflow_id,
          status: r.status as WorkflowRunRecord['status'],
          startedAt: r.started_at,
          finishedAt: r.finished_at ?? r.started_at,
          results,
          ...(inputs ? { inputs } : {}),
        };
      });
    }
    const filtered = workflowId ? this.runs.filter((r) => r.workflowId === workflowId) : this.runs;
    return filtered.slice(0, clamped);
  }

  getRunDetail(runId: string): WorkflowRunRecord | null {
    if (this.disposed) return null;
    if (this.db) {
      const r = this.db.query<
        { run_id: string; workflow_id: string; status: string; started_at: number; finished_at: number | null; results_json: string; context_json: string },
        [string]
      >('SELECT * FROM mod_workflow_runs WHERE run_id = ?').get(runId);
      if (!r) return null;
      const results = this.loadRunSteps(r.run_id, r.results_json);
      let parsedInputs: Record<string, string> | undefined;
      try {
        const raw = JSON.parse(r.context_json) as Record<string, string>;
        if (raw && Object.keys(raw).length > 0) parsedInputs = raw;
      } catch { /* ignore */ }
      return {
        runId: r.run_id,
        workflowId: r.workflow_id,
        status: r.status as WorkflowRunRecord['status'],
        startedAt: r.started_at,
        finishedAt: r.finished_at ?? r.started_at,
        results,
        ...(parsedInputs ? { inputs: parsedInputs } : {}),
      };
    }
    return this.runs.find((r) => r.runId === runId) ?? null;
  }

  cancelRun(runId: string): boolean {
    const ctrl = this.activeControllers.get(runId);
    if (!ctrl) return false;
    ctrl.abort(new Error('Cancelled by operator'));
    return true;
  }

  dispose(): void {
    this.disposed = true;
    for (const ctrl of this.activeControllers.values()) {
      ctrl.abort(new Error('Workflow engine disposed'));
    }
    this.activeControllers.clear();
    this.defs.clear();
    this.runs.length = 0;
  }

  clear(): void {
    this.dispose();
  }

  private persistRunHeader(record: WorkflowRunRecord, isRunning = false): void {
    if (this.disposed || !this.db) return;
    try {
      this.db.query(`
        INSERT INTO mod_workflow_runs (run_id, workflow_id, status, started_at, finished_at, results_json, context_json)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id) DO UPDATE SET
          status = excluded.status,
          finished_at = excluded.finished_at,
          results_json = excluded.results_json
      `).run(
        record.runId,
        record.workflowId,
        record.status,
        record.startedAt,
        isRunning ? null : record.finishedAt,
        JSON.stringify(redactValue(record.results, 'local')),
        JSON.stringify(redactValue(record.inputs ?? {}, 'local')),
      );
      // Bound retained runs per workflow and cascade-delete orphaned step rows
      const pruned = this.db.query<{ run_id: string }, [string, string, number]>(`
        SELECT run_id FROM mod_workflow_runs
        WHERE workflow_id = ?
          AND run_id NOT IN (
            SELECT run_id FROM mod_workflow_runs WHERE workflow_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?
          )
      `).all(record.workflowId, record.workflowId, MAX_RETAINED_RUNS);
      if (pruned.length > 0) {
        const tx = this.db.transaction(() => {
          for (const p of pruned) {
            this.db!.query('DELETE FROM mod_workflow_step_runs WHERE run_id = ?').run(p.run_id);
            this.db!.query('DELETE FROM mod_workflow_runs WHERE run_id = ?').run(p.run_id);
          }
        });
        tx();
      }
    } catch (err) {
      if (this.disposed || (err instanceof Error && /closed/i.test(err.message))) return;
      throw err;
    }
  }

  private persistStepState(runId: string, step: WorkflowStepResult): void {
    if (this.disposed || !this.db) return;
    try {
      this.db.query(`
        INSERT INTO mod_workflow_step_runs (run_id, step_id, status, attempts, output, error, started_at, finished_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id, step_id) DO UPDATE SET
          status = excluded.status,
          attempts = excluded.attempts,
          output = excluded.output,
          error = excluded.error,
          started_at = excluded.started_at,
          finished_at = excluded.finished_at
      `).run(
        runId,
        step.stepId,
        step.status,
        step.attempts,
        step.output !== undefined ? redactLocalText(step.output) : null,
        step.error !== undefined ? redactLocalText(step.error) : null,
        step.startedAt ?? null,
        step.finishedAt ?? null,
      );
    } catch (err) {
      if (this.disposed || (err instanceof Error && /closed/i.test(err.message))) return;
      throw err;
    }
  }

  async run(
    workflowId: string,
    runner: WorkflowStepRunner,
    opts?: WorkflowRunOptions,
  ): Promise<WorkflowRunRecord> {
    if (this.disposed) throw new Error('WorkflowEngine is disposed');
    this.loadFromDb();
    const def = this.defs.get(workflowId);
    if (!def) throw new Error(`Unknown workflow: ${workflowId}`);
    const ordered = sortWorkflowSteps(def.steps);

    // Build effective dependency graph including `when.stepId` and non-cyclic file-conflict serialization
    const effDeps = new Map<string, Set<string>>();
    const lastWriterByFile = new Map<string, string>();
    for (const step of ordered) {
      const deps = new Set<string>(step.dependsOn ?? []);
      if (step.when) deps.add(step.when.stepId);
      for (const file of step.files ?? []) {
        const norm = normalizeWorkflowFilePath(file);
        if (!norm) continue;
        const prev = lastWriterByFile.get(norm);
        if (prev && prev !== step.id) deps.add(prev);
        lastWriterByFile.set(norm, step.id);
      }
      effDeps.set(step.id, deps);
    }

    const runId = `wfrun_${randomUUID().slice(0, 10)}`;
    const startedAt = Date.now();
    const controller = new AbortController();
    const onExternalAbort = (): void => controller.abort(opts?.signal?.reason ?? new Error('Workflow aborted'));
    if (opts?.signal) {
      if (opts.signal.aborted) controller.abort(opts.signal.reason);
      else opts.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    this.activeControllers.set(runId, controller);

    const maxConcurrency = Math.max(1, Math.min(16, Math.floor(opts?.maxConcurrency ?? def.maxConcurrency ?? 4)));
    const sleepFn = opts?.sleep ?? defaultSleep;
    const outputs = Object.create(null) as Record<string, string>;
    for (const [k, v] of Object.entries(opts?.inputs ?? {})) {
      Object.defineProperty(outputs, `__input_${k}`, { value: v, enumerable: true, writable: true, configurable: true });
    }

    const stepState = new Map<string, WorkflowStepResult>();
    for (const step of ordered) {
      const initial: WorkflowStepResult = { stepId: step.id, status: 'pending', attempts: 0 };
      stepState.set(step.id, initial);
      this.persistStepState(runId, initial);
    }
    this.persistRunHeader(
      {
        runId,
        workflowId,
        status: 'running',
        startedAt,
        finishedAt: startedAt,
        results: ordered.map((s) => stepState.get(s.id)!),
        ...(opts?.inputs ? { inputs: opts.inputs } : {}),
      },
      true,
    );

    const isTerminal = (status: WorkflowStepResult['status']): boolean =>
      status === 'done' || status === 'failed' || status === 'skipped';

    const inFlight = new Map<string, Promise<void>>();
    const pendingSteps = new Set<string>(ordered.map((s) => s.id));
    const stepById = new Map(ordered.map((s) => [s.id, s]));

    const finishStep = (res: WorkflowStepResult): void => {
      if (this.disposed) return;
      stepState.set(res.stepId, res);
      this.persistStepState(runId, res);
    };

    const launchStep = (step: WorkflowStepDef): void => {
      const task = (async () => {
        const sStart = Date.now();
        const maxAttempts = Math.max(1, Math.min(MAX_RETRY_ATTEMPTS, Math.floor(step.retry?.maxAttempts ?? 1)));
        const baseBackoff = Math.max(0, Math.min(MAX_RETRY_BACKOFF_MS, Math.floor(step.retry?.backoffMs ?? 250)));
        const maxBackoff = Math.max(baseBackoff, Math.min(MAX_RETRY_BACKOFF_MS, Math.floor(step.retry?.maxBackoffMs ?? 10_000)));
        const mult = Math.max(1, Math.min(5, step.retry?.multiplier ?? 2));

        let lastError = 'Unknown step failure';
        let attemptsRun = 0;
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          if (controller.signal.aborted) {
            finishStep({
              stepId: step.id,
              status: 'skipped',
              attempts: attemptsRun,
              error: 'Workflow cancelled',
              startedAt: sStart,
              finishedAt: Date.now(),
            });
            return;
          }
          attemptsRun = attempt;
          finishStep({ stepId: step.id, status: 'running', attempts: attempt, startedAt: sStart });
          try {
            const interpolatedPrompt = interpolateWorkflowPrompt(step.prompt, opts?.inputs);
            const effectiveStep: WorkflowStepDef = interpolatedPrompt !== step.prompt
              ? { ...step, prompt: interpolatedPrompt }
              : step;
            const out = await runner(effectiveStep, { ...outputs }, controller.signal);
            if (this.disposed) return;
            if (controller.signal.aborted) {
              finishStep({
                stepId: step.id,
                status: 'skipped',
                attempts: attemptsRun,
                error: 'Workflow cancelled',
                startedAt: sStart,
                finishedAt: Date.now(),
              });
              return;
            }
            Object.defineProperty(outputs, step.id, { value: out, enumerable: true, writable: true, configurable: true });
            finishStep({
              stepId: step.id,
              status: 'done',
              attempts: attempt,
              output: redactLocalText(out),
              startedAt: sStart,
              finishedAt: Date.now(),
            });
            return;
          } catch (err) {
            lastError = redactLocalText(err instanceof Error ? err.message : String(err));
            if (controller.signal.aborted) {
              finishStep({
                stepId: step.id,
                status: 'skipped',
                attempts: attemptsRun,
                error: 'Workflow cancelled',
                startedAt: sStart,
                finishedAt: Date.now(),
              });
              return;
            }
            if (attempt < maxAttempts) {
              const delay = Math.min(maxBackoff, Math.round(baseBackoff * Math.pow(mult, attempt - 1)));
              try {
                await sleepFn(delay, controller.signal);
              } catch {
                finishStep({
                  stepId: step.id,
                  status: 'skipped',
                  attempts: attemptsRun,
                  error: 'Workflow cancelled',
                  startedAt: sStart,
                  finishedAt: Date.now(),
                });
                return;
              }
            }
          }
        }
        finishStep({
          stepId: step.id,
          status: 'failed',
          attempts: attemptsRun,
          error: lastError,
          startedAt: sStart,
          finishedAt: Date.now(),
        });
      })();

      inFlight.set(step.id, task);
      task.then(
        () => {
          inFlight.delete(step.id);
        },
        () => {
          inFlight.delete(step.id);
        },
      );
    };

    try {
      while (pendingSteps.size > 0 || inFlight.size > 0) {
        let progressed = false;

        for (const stepId of [...pendingSteps]) {
          const step = stepById.get(stepId)!;
          const deps = effDeps.get(stepId)!;
          const allDepsDone = [...deps].every((d) => isTerminal(stepState.get(d)!.status));
          if (!allDepsDone) continue;

          if (controller.signal.aborted) {
            pendingSteps.delete(stepId);
            finishStep({ stepId, status: 'skipped', attempts: 0, error: 'Workflow cancelled', finishedAt: Date.now() });
            progressed = true;
            continue;
          }

          const explicitDeps = step.dependsOn ?? [];
          const failedDeps = explicitDeps.filter((d) => stepState.get(d)!.status === 'failed');
          const hasFailedDep = failedDeps.length > 0;
          const handlesFailedViaWhen =
            step.when?.op === 'failed'
            && failedDeps.every((d) => d === step.when!.stepId);
          const hasSkippedDep = explicitDeps.some((d) => stepState.get(d)!.status === 'skipped');
          const depPolicy = step.onDependencyFailure ?? 'skip';

          if (hasFailedDep && !handlesFailedViaWhen && depPolicy === 'skip') {
            pendingSteps.delete(stepId);
            finishStep({ stepId, status: 'skipped', attempts: 0, error: 'Upstream dependency failed', finishedAt: Date.now() });
            progressed = true;
            continue;
          }
          if (hasFailedDep && !handlesFailedViaWhen && depPolicy === 'fail') {
            pendingSteps.delete(stepId);
            finishStep({ stepId, status: 'failed', attempts: 0, error: 'Upstream dependency failed', finishedAt: Date.now() });
            progressed = true;
            continue;
          }
          if (hasSkippedDep && depPolicy !== 'run') {
            pendingSteps.delete(stepId);
            finishStep({ stepId, status: 'skipped', attempts: 0, error: 'Upstream dependency skipped', finishedAt: Date.now() });
            progressed = true;
            continue;
          }

          if (step.when && !evaluateCondition(step.when, stepState)) {
            pendingSteps.delete(stepId);
            finishStep({ stepId, status: 'skipped', attempts: 0, error: 'Condition not met', finishedAt: Date.now() });
            progressed = true;
            continue;
          }

          if (inFlight.size < maxConcurrency) {
            pendingSteps.delete(stepId);
            launchStep(step);
            progressed = true;
          }
        }

        if (inFlight.size > 0) {
          await Promise.race(inFlight.values());
        } else if (!progressed && pendingSteps.size > 0) {
          // Deadlock safety guard (unreachable for valid DAGs)
          for (const rem of pendingSteps) {
            finishStep({ stepId: rem, status: 'failed', attempts: 0, error: 'Unresolvable step dependencies', finishedAt: Date.now() });
          }
          pendingSteps.clear();
        }
      }
    } finally {
      this.activeControllers.delete(runId);
      if (opts?.signal) opts.signal.removeEventListener('abort', onExternalAbort);
    }

    const finalResults = ordered.map((s) => stepState.get(s.id)!);
    const anyFailed = finalResults.some((r) => r.status === 'failed');
    const finalStatus: WorkflowRunRecord['status'] = controller.signal.aborted
      ? 'cancelled'
      : anyFailed
        ? 'failed'
        : 'completed';

    const redactedInputs = opts?.inputs
      ? (redactValue(opts.inputs, 'local') as Record<string, string>)
      : undefined;
    const record: WorkflowRunRecord = {
      runId,
      workflowId,
      status: finalStatus,
      startedAt,
      finishedAt: Date.now(),
      results: finalResults,
      ...(redactedInputs ? { inputs: redactedInputs } : {}),
    };
    if (!this.disposed) {
      this.persistRunHeader(record);
      this.runs.unshift(record);
      if (this.runs.length > MAX_RETAINED_RUNS) {
        this.runs.length = MAX_RETAINED_RUNS;
      }
    }
    return record;
  }
}

export function createWorkflowsModule(
  engineOrDb?: WorkflowEngine | Database,
  defaultRunner: WorkflowStepRunner = async (step) => `Completed: ${step.name}`,
  options?: { readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined },
): GoodVibesModule {
  let engine: WorkflowEngine | undefined = engineOrDb instanceof WorkflowEngine ? engineOrDb : undefined;
  const db = engineOrDb && !(engineOrDb instanceof WorkflowEngine) ? engineOrDb : undefined;
  let disposed = false;
  let generation = 0;
  const getEngine = (): WorkflowEngine => {
    engine ??= new WorkflowEngine(db);
    return engine;
  };
  return defineModule({
    manifest: {
      id: 'mod-workflows',
      name: 'DAG Workflows',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'SQLite-persisted parallel DAG workflows with conditional branching, file-conflict serialization, and per-step retries',
      capabilities: ['workflows.define', 'workflows.list', 'workflows.run', 'workflows.runs', 'workflows.runDetail', 'workflows.cancel'],
    },
    setup(ctx) {
      disposed = false;
      generation += 1;
      const gen = generation;
      const eng = getEngine();
      const assertActive = (): WorkflowEngine => {
        if (disposed || gen !== generation || !engine) {
          throw new Error('Workflows module disposed');
        }
        return eng;
      };
      ctx.registerRpc({
        method: 'workflows.define',
        riskClass: 'write',
        description: 'Define or update a parallel DAG workflow with optional conditions, retries, and file locks',
        inputSchema: z.object({
          id: z.string().trim().min(1),
          name: z.string().trim().min(1),
          maxConcurrency: z.number().int().min(1).max(16).optional(),
          steps: z.array(z.object({
            id: z.string().trim().min(1),
            name: z.string().trim().min(1),
            prompt: z.string().trim().min(1).max(MAX_WORKFLOW_PROMPT_CHARS),
            dependsOn: z.array(z.string()).optional(),
            when: z.object({
              stepId: z.string().min(1),
              op: z.enum(['equals', 'contains', 'matches', 'truthy', 'failed']),
              value: z.string().optional(),
            }).optional(),
            onDependencyFailure: z.enum(['skip', 'run', 'fail']).optional(),
            retry: z.object({
              maxAttempts: z.number().int().min(1).max(5),
              backoffMs: z.number().int().min(0).max(30_000).optional(),
              maxBackoffMs: z.number().int().min(0).max(30_000).optional(),
              multiplier: z.number().min(1).max(5).optional(),
            }).optional(),
            files: z.array(z.string().min(1)).optional(),
          })).min(1),
        }),
        handler: async (p) => assertActive().define(p),
      });
      ctx.registerRpc({
        method: 'workflows.list',
        riskClass: 'read',
        description: 'List defined workflows',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ workflows: assertActive().list() }),
      });
      ctx.registerRpc({
        method: 'workflows.run',
        riskClass: 'exec',
        description: 'Execute a defined workflow with parallel DAG scheduling and SQLite run persistence',
        inputSchema: z.object({
          workflowId: z.string().min(1),
          inputs: z.record(z.string()).optional(),
          maxConcurrency: z.number().int().min(1).max(16).optional(),
        }),
        handler: async (p) => {
          const active = assertActive();
          const record = await active.run(p.workflowId, defaultRunner, { inputs: p.inputs, maxConcurrency: p.maxConcurrency });
          assertActive();
          return record;
        },
      });
      ctx.registerRpc({
        method: 'workflows.runs',
        riskClass: 'read',
        description: 'List persisted workflow run records',
        inputSchema: z.object({ workflowId: z.string().optional(), limit: z.number().int().min(1).max(500).optional() }).optional(),
        handler: async (p) => ({ runs: assertActive().listRuns(p?.workflowId, p?.limit ?? 50) }),
      });
      ctx.registerRpc({
        method: 'workflows.runDetail',
        riskClass: 'read',
        description: 'Inspect per-step attempts, timings, and outputs for a persisted workflow run',
        inputSchema: z.object({ runId: z.string().min(1) }),
        handler: async (p) => {
          const detail = assertActive().getRunDetail(p.runId);
          if (!detail) throw new Error(`Workflow run not found: ${p.runId}`);
          return detail;
        },
      });
      ctx.registerRpc({
        method: 'workflows.cancel',
        riskClass: 'write',
        description: 'Cancel an in-flight workflow run',
        inputSchema: z.object({ runId: z.string().min(1) }),
        handler: async (p) => ({ cancelled: assertActive().cancelRun(p.runId) }),
      });
      ctx.registerTool?.({
        name: 'workflows_run',
        description: 'Run a registered multi-step parallel DAG workflow by ID.',
        riskClass: 'exec',
        inputSchema: z.object({ workflowId: z.string().min(1), inputs: z.record(z.string()).optional() }),
        activityLabel: (i) => `Running workflow ${(i as { workflowId?: string }).workflowId ?? ''}`,
        execute: async (i, toolCtx) => {
          const active = assertActive();
          if (options?.isNonOwnerSession?.(toolCtx?.sessionId ?? '')) {
            return {
              output: 'Non-owner session cannot run owner workflows.',
              isError: true,
            };
          }
          const parsed = i as { workflowId: string; inputs?: Record<string, string> };
          const run = await active.run(parsed.workflowId, defaultRunner, { inputs: parsed.inputs });
          assertActive();
          return { output: `Workflow ${run.workflowId} ${run.status} (${run.results.length} steps)`, detail: run.runId, isError: run.status === 'failed' };
        },
      });
    },
    dispose() {
      disposed = true;
      generation += 1;
      engine?.dispose();
      if (!(engineOrDb instanceof WorkflowEngine)) {
        engine = undefined;
      }
    },
  });
}
