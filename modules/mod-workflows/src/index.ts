import type { Database } from 'bun:sqlite';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { z } from 'zod';
import {
  aboutDeletingWorkflow,
  chatsOf,
  clockTime,
  defineModule,
  failureInWords,
  firstChars,
  projectAskedOrFrom,
  RefusedError,
  RUNS_KEPT,
  shortTitle,
  StartedFromSchema,
  textPiece,
  unrefTimer,
  userTimeZone,
  waitsForAnswer,
  withoutMiddle,
  type GoodVibesModule,
  type ProjectResolver,
  type StartedFrom,
  type WorkflowRunView,
  type WorkflowUse,
} from '@goodvibes/contracts';
import { onceAfterImport, RunPlaces, runSchemaMigrations, withUnseenNamed, type LeavePlace } from '@goodvibes/kernel';
import { MOD_WORKFLOWS_MIGRATIONS } from './migrations.ts';
import { MOD_WORKFLOWS_OWNED_TABLES, publishWorkflowRunEvent } from './events.ts';
import {
  executePlacedWorkflowStep,
  isNotTriedAgain,
  WorkflowStepPlacementSchema,
  type WorkflowRemoteNodeAssignment,
  type WorkflowRemoteStepExecutor,
  type WorkflowStepPlacement,
} from './step-placement.ts';
import { whatItDoesWith, type WorkflowStarter } from './starters.ts';
import { doInSteps, Pace, safeRegexOrWhy, type SafeRegex } from '@goodvibes/sandbox';

export * from './step-placement.ts';
export type { WorkflowStarter } from './starters.ts';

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

export type WorkflowStepKind = 'prompt' | 'tool' | 'approval';

const SWITCHED_OFF = 'The workflows were switched off meanwhile, or GoodVibes stopped.';
export const MIN_WORKFLOW_STEP_TIMEOUT_MS = 1_000;
export const MAX_WORKFLOW_STEP_TIMEOUT_MS = 86_400_000;

export interface WorkflowStepDef {
  readonly id: string;
  readonly name: string;
  readonly kind?: WorkflowStepKind | undefined;
  readonly prompt: string;
  readonly toolName?: string | undefined;
  readonly toolInput?: Readonly<Record<string, unknown>> | undefined;
  readonly choices?: readonly string[] | undefined;
  readonly dependsOn?: readonly string[] | undefined;
  readonly when?: WorkflowCondition | undefined;
  readonly onDependencyFailure?: 'skip' | 'run' | 'fail' | undefined;
  readonly retry?: WorkflowRetryPolicy | undefined;
  readonly files?: readonly string[] | undefined;
  readonly placement?: WorkflowStepPlacement | undefined;
  readonly timeoutMs?: number | undefined;
}

export type WorkflowStep = WorkflowStepDef;

export interface WorkflowDefinition {
  readonly id: string;
  readonly name: string;
  /** The project it was made in and runs in. Without one it runs where it is started. */
  readonly projectId?: string | undefined;
  readonly maxConcurrency?: number | undefined;
  readonly steps: readonly WorkflowStepDef[];
}

export interface WorkflowPendingApproval {
  readonly stepId: string;
  readonly stepName: string;
  readonly prompt: string;
  readonly choices?: readonly string[] | undefined;
  readonly requestedAt: number;
}

export interface WorkflowStepApprovalDecision {
  readonly decision: 'approve' | 'reject';
  readonly choice?: string | undefined;
  readonly note?: string | undefined;
  readonly decidedAt: number;
}

export interface WorkflowStepResult {
  readonly stepId: string;
  readonly status: 'pending' | 'running' | 'waiting_approval' | 'done' | 'failed' | 'skipped';
  readonly attempts: number;
  readonly output?: string | undefined;
  readonly error?: string | undefined;
  readonly approval?: WorkflowStepApprovalDecision | undefined;
  readonly startedAt?: number | undefined;
  readonly finishedAt?: number | undefined;
  readonly executedOnNodeId?: string | undefined;
  readonly fencingToken?: number | undefined;
  /** The other machine it runs on, or why it runs here although it was meant for one. */
  readonly where?: string | undefined;
  /** The session the step works in. */
  readonly sessionId?: string | undefined;
}

export type WorkflowRunStatus = 'running' | 'waiting_approval' | 'interrupted' | 'completed' | 'failed' | 'cancelled';

export interface WorkflowRunRecord {
  readonly runId: string;
  readonly workflowId: string;
  readonly projectId?: string | undefined;
  readonly callerSessionId?: string | undefined;
  readonly parentRunId?: string | undefined;
  readonly status: WorkflowRunStatus;
  readonly startedAt: number;
  /** Missing until the run has ended. */
  readonly finishedAt?: number | undefined;
  readonly results: readonly WorkflowStepResult[];
  readonly inputs?: Readonly<Record<string, string>> | undefined;
  /** Set in a list of runs while a step of this one waits for something on another machine: an answer, or its Stop. */
  readonly waitsOn?: string | undefined;
  readonly pendingApprovals?: readonly WorkflowPendingApproval[] | undefined;
  /** What the workflow was called, once it is no longer in the list of them. */
  readonly deletedWorkflow?: { readonly name: string; readonly steps: ReadonlyArray<Pick<WorkflowStepDef, 'id' | 'name'>> } | undefined;
}

export interface WorkflowStartResult {
  readonly runId: string;
  readonly workflowId: string;
  readonly projectId?: string | undefined;
  readonly status: WorkflowRunStatus;
}

export interface WorkflowApproveStepInput {
  readonly runId: string;
  readonly stepId: string;
  readonly decision: 'approve' | 'reject';
  readonly choice?: string | undefined;
  readonly note?: string | undefined;
}

export const MAX_WORKFLOW_STEPS = 256;
export const MAX_WORKFLOW_RECURSION_DEPTH = 4;
export const MAX_CONCURRENT_WORKFLOW_RUNS = 32;

interface WorkflowExecutionFrame {
  readonly depth: number;
  readonly ancestors: ReadonlySet<string>;
  readonly parentSignal?: AbortSignal | undefined;
  readonly ancestorSignals?: readonly AbortSignal[] | undefined;
  readonly runId?: string | undefined;
  readonly stepId?: string | undefined;
  readonly parentRunId?: string | undefined;
  readonly ancestorRunIds?: readonly string[] | undefined;
  readonly callerSessionId?: string | undefined;
}

/** A call of a workflow that was cut off while its run goes on. */
export interface OpenWorkflowCall {
  readonly runId: string;
  readonly sessionId: string;
  readonly isOver: boolean;
  /** What the agent reads at the call. */
  readonly forAgent: string;
}

/** A step that called another workflow and waits for it. */
interface CallingStep {
  readonly runId: string;
  readonly stepId: string;
}

const workflowCallStack = new AsyncLocalStorage<WorkflowExecutionFrame>();

const withoutOutput = (run: WorkflowRunRecord): WorkflowRunRecord => ({ ...run, results: run.results.map(({ output: _output, ...result }) => result) });

function isTerminalWorkflowRunStatus(status: string): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

/** Iterative Kahn topological sort with strict non-empty, duplicate-ID, cycle, and unknown-dependency validation. */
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

  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const s of steps) {
    inDegree.set(s.id, 0);
    dependents.set(s.id, []);
  }
  for (const s of steps) {
    const deps = new Set(s.dependsOn ?? []);
    if (s.when) deps.add(s.when.stepId);
    for (const depId of deps) {
      if (!byId.has(depId)) {
        throw new Error(`Workflow step "${s.id}" depends on unknown step "${depId}"`);
      }
      dependents.get(depId)!.push(s.id);
    }
    inDegree.set(s.id, deps.size);
  }

  const queue: WorkflowStepDef[] = [];
  for (const s of steps) {
    if (inDegree.get(s.id) === 0) {
      queue.push(s);
    }
  }

  const ordered: WorkflowStepDef[] = [];
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head]!;
    head += 1;
    ordered.push(cur);
    for (const nextId of dependents.get(cur.id)!) {
      const nextDeg = inDegree.get(nextId)! - 1;
      inDegree.set(nextId, nextDeg);
      if (nextDeg === 0) {
        queue.push(byId.get(nextId)!);
      }
    }
  }

  if (ordered.length !== steps.length) {
    const cycleStep = steps.find((s) => (inDegree.get(s.id) ?? 0) > 0) ?? steps[0]!;
    throw new Error(`Workflow cycle detected at step "${cycleStep.id}"`);
  }

  return ordered;
}

/** Throws when it can't be used. */
function patternOf({ value = '' }: WorkflowCondition): SafeRegex {
  const pattern = safeRegexOrWhy(value, { ignoreCase: true });
  if (typeof pattern === 'string') throw new Error(`Its condition can't use the pattern "${shortTitle(value, 80)}": ${pattern}.`);
  return pattern;
}

/** Throws when its pattern can't be used, and when it is stopped in the middle of a long output. */
async function evaluateCondition(
  cond: WorkflowCondition,
  stepResults: ReadonlyMap<string, WorkflowStepResult>,
  stop: AbortSignal,
): Promise<boolean> {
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
    case 'matches':
      return doInSteps(patternOf(cond).testSteps(out), stop);
  }
}

export interface WorkflowStepRunContext {
  readonly runId: string;
  readonly workflowId: string;
  readonly projectId?: string | undefined;
  readonly callerSessionId?: string | undefined;
  readonly parentRunId?: string | undefined;
  readonly ancestorRunIds?: readonly string[] | undefined;
  readonly priorOutputs: Readonly<Record<string, string>>;
  readonly inputs?: Readonly<Record<string, string>> | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  /** Tell which session the step's work happens in, before it starts. */
  readonly onSession?: ((sessionId: string) => void) | undefined;
  /** The session a restart interrupted this step in: an agent goes on there, and a tool that may have done its work is not called again. */
  readonly continueIn?: string | undefined;
  /** The step only waits, for the user or for something else (the notice to show), or no longer does. */
  readonly onWaiting?: ((waitsOn: string | undefined) => void) | undefined;
  /** What the machine that sent this step here says it goes on from. */
  readonly startedFrom?: Readonly<Record<string, unknown>> | undefined;
  /** The step has read from outside. */
  readonly onReadOutside?: (() => void) | undefined;
}

export type WorkflowStepRunner = (
  step: WorkflowStepDef,
  priorOutputs: Readonly<Record<string, string>>,
  signal?: AbortSignal,
  context?: WorkflowStepRunContext,
) => Promise<string>;

export type WorkflowToolRunner = (
  step: WorkflowStepDef,
  context: WorkflowStepRunContext,
) => Promise<string>;

export interface WorkflowRunOptions {
  readonly projectId?: string | undefined;
  readonly callerSessionId?: string | undefined;
  readonly parentRunId?: string | undefined;
  readonly inputs?: Readonly<Record<string, string>> | undefined;
  readonly maxConcurrency?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  readonly toolRunner?: WorkflowToolRunner | undefined;
  readonly remoteExecutor?: WorkflowRemoteStepExecutor<WorkflowStepDef, WorkflowStepRunContext> | undefined;
}

export interface WorkflowEngineOptions {
  readonly toolRunner?: WorkflowToolRunner | undefined;
  readonly remoteExecutor?: WorkflowRemoteStepExecutor<WorkflowStepDef, WorkflowStepRunContext> | undefined;
  readonly maxConcurrentRuns?: number | undefined;
  readonly maxRecursionDepth?: number | undefined;
  readonly resolveParentRunId?: ((sessionId: string) => string | undefined) | undefined;
  /** Does one write of a very long text, so that nothing else waits for the disk because of it. */
  readonly writeLarge?: ((write: () => void) => void) | undefined;
}

/** What a step wrote is a large write above it. */
const LARGE_WRITE_CHARS = 100_000;
const MAX_RETRY_ATTEMPTS = 5;
const MAX_RETRY_BACKOFF_MS = 30_000;
const MAX_REPORTED_ERROR_CHARS = 2_000;
const AT_WORK_IN_BACKUP =
  'It was at work when the backup was made and may have ended since, so it does not go on by itself. Run the workflow again if it still has to be done.';

export const WorkflowStepSchema = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  kind: z.enum(['prompt', 'tool', 'approval']).optional(),
  prompt: z.string().trim().min(1),
  toolName: z.string().trim().min(1).optional(),
  toolInput: z.record(z.unknown()).optional(),
  choices: z.array(z.string().trim().min(1)).optional(),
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
  placement: WorkflowStepPlacementSchema.optional(),
  timeoutMs: z.number().int().min(MIN_WORKFLOW_STEP_TIMEOUT_MS).max(MAX_WORKFLOW_STEP_TIMEOUT_MS).optional(),
});

function normalizeWorkflowFilePath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const normalized = posix.normalize(trimmed.replace(/\\/g, '/')).replace(/^\.\//, '');
  return normalized === '.' ? '' : normalized;
}

/** What each step waits for: its dependencies, the step its condition looks at, and the last step before it that writes the same file. */
function effectiveDependencies(ordered: readonly WorkflowStepDef[]): Map<string, Set<string>> {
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
  return effDeps;
}

/** Puts what was given for a run in the place of `{{name}}` or `{{inputs.name}}`. A name nothing was given for stays as it is. */
function interpolateWorkflowPrompt(prompt: string, inputs: Readonly<Record<string, string>> = {}): string {
  // The same letter can be written in two ways, such as an umlaut.
  const values = new Map(Object.entries(inputs).map(([name, value]) => [name.normalize(), value]));
  if (values.size === 0) return prompt;
  return prompt.replace(/\{\{([^{}]*)\}\}/g, (match, name: string) => values.get(name.trim().replace(/^inputs\./, '').normalize()) ?? match);
}

/** The same text for the same inputs, in whatever order they were given. */
function inputsInOrder(inputs: Readonly<Record<string, string>> | undefined): string {
  return JSON.stringify(Object.entries(inputs ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)));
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

/** Why a step ended without running, as it stands beside the step. */
const NOT_RUN = {
  cancelled: 'The run was cancelled.',
  runFailed: 'The run failed.',
  failedBefore: 'A step before it failed.',
  skippedBefore: 'A step before it was skipped.',
  condition: 'Its condition was not met.',
} as const;

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error(NOT_RUN.cancelled));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    unrefTimer(timer);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error(NOT_RUN.cancelled));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

interface RawWorkflowRunRow {
  readonly run_id: string;
  readonly workflow_id: string;
  readonly project_id: string | null;
  readonly caller_session_id: string | null;
  readonly parent_run_id: string | null;
  readonly status: string;
  readonly started_at: number;
  readonly finished_at: number | null;
  readonly context_json: string;
  readonly pending_approvals_json: string | null;
}

const RUN_COLUMNS = 'run_id, workflow_id, project_id, caller_session_id, parent_run_id, status, started_at, finished_at, context_json, pending_approvals_json';

function snapshotWorkflowDefinition(def: WorkflowDefinition): WorkflowDefinition {
  return JSON.parse(JSON.stringify(def)) as WorkflowDefinition;
}

interface StepCheckpointPayload {
  /** Up to version 4.4.0; what a step wrote is in its own row. */
  readonly output?: string | undefined;
  readonly error?: string | undefined;
  readonly attempts?: number | undefined;
  readonly approval?: WorkflowStepApprovalDecision | undefined;
  readonly pendingApproval?: WorkflowPendingApproval | undefined;
  readonly executedOnNodeId?: string | undefined;
  readonly fencingToken?: number | undefined;
  readonly where?: string | undefined;
  readonly sessionId?: string | undefined;
}

function safeParseJsonValue<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

interface WorkingRun {
  /** Has it look again at what its steps wait for. */
  readonly lookAgain: () => void;
  readonly record: () => WorkflowRunRecord;
  /** Takes the user's answer while other steps of it go on. */
  readonly answer: (step: WorkflowStepResult) => WorkflowRunRecord;
}

export class WorkflowEngine {
  private readonly defs = new Map<string, WorkflowDefinition>();
  /** The names of the deleted workflows, for whatever still wants to start one. */
  private readonly deleted = new Map<string, string>();
  /** What each unfinished run works by. */
  private readonly runDefinitions = new Map<string, WorkflowDefinition>();
  /** The runs of an engine without a database. */
  private readonly runs: WorkflowRunRecord[] = [];
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly activeRunPromises = new Map<string, Promise<WorkflowRunRecord>>();
  private readonly db?: Database | undefined;
  private readonly defaultToolRunner?: WorkflowToolRunner | undefined;
  private readonly defaultRemoteExecutor?: WorkflowRemoteStepExecutor<WorkflowStepDef, WorkflowStepRunContext> | undefined;
  private readonly places: RunPlaces;
  /** The runs that have a place. One they have called goes on on theirs. */
  private readonly placeOf = new Map<string, LeavePlace>();
  /** What a run waits for while none of its steps is at work. */
  private readonly rests = new Map<string, string>();
  /** The runs that somebody waits for here, with the step if it is one. */
  private readonly calls = new Map<string, { readonly step: CallingStep | undefined; readonly sessionId: string | undefined }>();
  /** The runs that are being worked on. */
  private readonly working = new Map<string, WorkingRun>();
  /** Settles when a run is over, or with nothing when the engine stops. */
  private readonly ends = new Map<string, ReturnType<typeof Promise.withResolvers<WorkflowRunRecord | null>>>();
  private readonly maxRecursionDepth: number;
  private readonly resolveParentRunId?: ((sessionId: string) => string | undefined) | undefined;
  private readonly writeLarge: (write: () => void) => void;
  private disposed = false;
  /** The sessions the steps of each unfinished run work in. */
  private readonly stepSessions = new Map<string, Map<string, string>>();
  /** The steps of a run that only wait, with the notice for each. */
  private readonly stepWaits = new Map<string, Map<string, string>>();
  private readonly unreported = new Map<string, () => WorkflowRunRecord>();
  /** Called with a run a session started whenever it moves on. */
  onRunChanged: ((callerSessionId: string, run: WorkflowRunView) => void) | undefined;
  /** Called with every run when it starts, waits, goes on or ends. */
  onRunStatus: ((run: Pick<WorkflowRunRecord, 'runId' | 'workflowId' | 'status'>) => void) | undefined;
  /** Called with a run that is over and that no chat and no other run has started. It can come more than once. */
  onOwnRunOver: ((run: WorkflowRunRecord, workflow: Pick<WorkflowDefinition, 'name' | 'steps'>) => void) | undefined;
  /** Called when a workflow was added, changed or deleted. */
  onListChanged: (() => void) | undefined;
  /** A run or one of its steps is not where it was. */
  onRunsChanged: (() => void) | undefined;
  /** What was last told of each run that is not over. */
  private readonly toldStatus = new Map<string, string>();

  constructor(db?: Database, options?: WorkflowEngineOptions) {
    this.db = db;
    this.defaultToolRunner = options?.toolRunner;
    this.defaultRemoteExecutor = options?.remoteExecutor;
    this.places = new RunPlaces(Math.max(1, Math.min(256, Math.floor(options?.maxConcurrentRuns ?? MAX_CONCURRENT_WORKFLOW_RUNS))));
    this.maxRecursionDepth = Math.max(1, Math.min(16, Math.floor(options?.maxRecursionDepth ?? MAX_WORKFLOW_RECURSION_DEPTH)));
    this.resolveParentRunId = options?.resolveParentRunId;
    this.writeLarge = options?.writeLarge ?? ((write) => write());
    if (db) {
      runSchemaMigrations(db, 'mod-workflows', MOD_WORKFLOWS_MIGRATIONS, {
        allowBaselineChecksumAdoption: true,
      });

      this.loadFromDb();

      // Mark orphaned 'running' runs from unclean daemon restart as 'interrupted' (resumable via resumeInterruptedRuns)
      // instead of permanently failing them — only mark 'failed' if the workflow definition no longer exists.
      const now = Date.now();
      const orphanedRuns = db.query<{
        run_id: string;
        workflow_id: string;
        started_at: number;
        context_json: string;
        pending_approvals_json: string | null;
        definition_json: string | null;
      }, []>(
        "SELECT run_id, workflow_id, started_at, context_json, pending_approvals_json, definition_json FROM mod_workflow_runs WHERE status = 'running'",
      ).all();
      for (const orphan of orphanedRuns) {
        let orphanDef: WorkflowDefinition | undefined;
        try {
          orphanDef = orphan.definition_json !== null
            ? this.parseRunDefinitionSnapshot(orphan.definition_json, orphan.run_id)
            : this.defs.get(orphan.workflow_id);
        } catch {
          orphanDef = undefined;
        }
        const hasDef = Boolean(orphanDef);
        if (orphanDef) {
          this.runDefinitions.set(orphan.run_id, orphanDef);
        }
        if (hasDef) {
          db.query(
            "UPDATE mod_workflow_runs SET status = 'interrupted', finished_at = NULL WHERE run_id = ?",
          ).run(orphan.run_id);
          db.query(
            "UPDATE mod_workflow_step_runs SET status = 'pending', finished_at = NULL WHERE run_id = ? AND status = 'running'",
          ).run(orphan.run_id);
          db.query(
            "UPDATE mod_workflow_step_checkpoints SET status = 'pending', updated_at = ? WHERE run_id = ? AND status = 'running'",
          ).run(now, orphan.run_id);
        } else {
          db.query(
            "UPDATE mod_workflow_runs SET status = 'failed', finished_at = COALESCE(finished_at, ?), pending_approvals_json = NULL WHERE run_id = ?",
          ).run(now, orphan.run_id);
          db.query(
            "UPDATE mod_workflow_step_runs SET status = 'failed', error = COALESCE(error, 'Workflow definition missing on restart'), finished_at = COALESCE(finished_at, ?) WHERE run_id = ? AND status IN ('pending', 'running', 'waiting_approval')",
          ).run(now, orphan.run_id);
          const staleOrphanCheckpoints = db.query<
            { step_id: string; output_json: string | null },
            [string]
          >(
            "SELECT step_id, output_json FROM mod_workflow_step_checkpoints WHERE run_id = ? AND status IN ('pending', 'running', 'waiting_approval')",
          ).all(orphan.run_id);
          for (const cp of staleOrphanCheckpoints) {
            const payload = safeParseJsonValue<StepCheckpointPayload | null>(cp.output_json, null);
            const cleaned: StepCheckpointPayload = {
              ...(payload?.attempts !== undefined ? { attempts: payload.attempts } : {}),
              ...(payload?.output !== undefined ? { output: payload.output } : {}),
              error: payload?.error ?? 'Workflow definition missing on restart',
              ...(payload?.approval ? { approval: payload.approval } : {}),
            };
            db.query(
              "UPDATE mod_workflow_step_checkpoints SET status = 'failed', output_json = ?, updated_at = ? WHERE run_id = ? AND step_id = ?",
            ).run(JSON.stringify(cleaned), now, orphan.run_id, cp.step_id);
          }
        }
        const steps = this.loadRunSteps(orphan.run_id, false);
        const inputs = safeParseJsonValue<Record<string, string> | undefined>(orphan.context_json, undefined);
        const existingPendingRaw = safeParseJsonValue<unknown>(orphan.pending_approvals_json, []);
        const existingPending = Array.isArray(existingPendingRaw)
          ? (existingPendingRaw as WorkflowPendingApproval[])
          : undefined;
        const reconciledPending = hasDef
          ? this.reconcilePendingApprovals(orphan.run_id, orphan.workflow_id, steps, existingPending, inputs, orphan.started_at)
          : [];
        const pendingJson = reconciledPending.length > 0
          ? JSON.stringify(reconciledPending)
          : null;
        if (steps.length > 0 || pendingJson !== null) {
          db.query('UPDATE mod_workflow_runs SET pending_approvals_json = ? WHERE run_id = ?').run(
            pendingJson,
            orphan.run_id,
          );
        }
      }
      // GoodVibes may have ended in the middle of it.
      if (this.deleted.size > 0) void this.deleteHistories().catch(() => {});
    }
  }

  private loadFromDb(): void {
    if (this.disposed || !this.db) return;
    const rows = this.db.query<{ id: string; name: string; project_id: string | null; max_concurrency: number | null; steps_json: string }, []>(
      'SELECT id, name, project_id, max_concurrency, steps_json FROM mod_workflows ORDER BY updated_at DESC, rowid DESC',
    ).all();
    for (const r of rows) {
      if (this.defs.has(r.id)) continue;
      try {
        const steps = JSON.parse(r.steps_json) as WorkflowStepDef[];
        if (Array.isArray(steps) && steps.length === 0) this.deleted.set(r.id, r.name);
        else if (Array.isArray(steps)) {
          sortWorkflowSteps(steps);
          const mc = r.max_concurrency ?? undefined;
          this.defs.set(r.id, {
            id: r.id,
            name: r.name,
            ...(r.project_id ? { projectId: r.project_id } : {}),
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
    if (this.disposed) throw new Error(SWITCHED_OFF);
    if (def.steps.length > MAX_WORKFLOW_STEPS) {
      throw new Error(`Workflow exceeds maximum allowed steps (${MAX_WORKFLOW_STEPS})`);
    }
    sortWorkflowSteps(def.steps);
    for (const step of def.steps) {
      if (step.timeoutMs !== undefined) {
        if (
          !Number.isInteger(step.timeoutMs)
          || step.timeoutMs < MIN_WORKFLOW_STEP_TIMEOUT_MS
          || step.timeoutMs > MAX_WORKFLOW_STEP_TIMEOUT_MS
        ) {
          throw new Error(
            `Workflow step "${step.id}" timeoutMs must be an integer between ${MIN_WORKFLOW_STEP_TIMEOUT_MS} and ${MAX_WORKFLOW_STEP_TIMEOUT_MS}`,
          );
        }
      }
      if (step.when?.op === 'matches') {
        try {
          patternOf(step.when);
        } catch (err) {
          throw new Error(`Workflow step "${step.id}": ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    this.loadFromDb();
    const projectId = def.projectId ?? this.defs.get(def.id)?.projectId;
    const normalized: WorkflowDefinition = {
      id: def.id,
      name: def.name,
      ...(projectId !== undefined ? { projectId } : {}),
      ...(def.maxConcurrency !== undefined ? { maxConcurrency: Math.max(1, Math.min(16, Math.floor(def.maxConcurrency))) } : {}),
      steps: structuredClone(def.steps),
    };
    this.defs.set(normalized.id, normalized);
    this.deleted.delete(normalized.id);
    this.db?.query(
      'INSERT OR REPLACE INTO mod_workflows (id, name, description, project_id, max_concurrency, steps_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      normalized.id,
      normalized.name,
      '',
      normalized.projectId ?? null,
      normalized.maxConcurrency ?? null,
      JSON.stringify(normalized.steps),
      Date.now(),
    );
    this.onListChanged?.();
    return normalized;
  }

  list(): WorkflowDefinition[] {
    if (this.disposed) return [];
    this.loadFromDb();
    return [...this.defs.values()];
  }

  /**
   * Deletes a workflow and its history. Runs that are not over go on with their own copy of the steps. Its name stays, so
   * that whatever starts it later is told why there is no run.
   */
  async delete(id: string): Promise<boolean> {
    if (this.disposed) throw new Error(SWITCHED_OFF);
    this.loadFromDb();
    const def = this.defs.get(id);
    if (!def) return false;
    this.db?.transaction((db: Database) => {
      // One begun with a very early version has no copy yet.
      db.query("UPDATE mod_workflow_runs SET definition_json = ? WHERE workflow_id = ? AND definition_json IS NULL AND status NOT IN ('completed', 'failed', 'cancelled')")
        .run(JSON.stringify(def), id);
      db.query("UPDATE mod_workflows SET steps_json = '[]', updated_at = ? WHERE id = ?").run(Date.now(), id);
    })(this.db);
    this.defs.delete(id);
    this.deleted.set(id, def.name);
    if (this.db) await this.deleteHistories();
    else for (const run of this.runs.filter(({ workflowId, status }) => workflowId === id && isTerminalWorkflowRunStatus(status))) this.forgetRun(run.runId);
    this.onListChanged?.();
    return true;
  }

  /** Deletes the runs that were over when their workflow was deleted. A history can hold much text, so it goes run by run. */
  private async deleteHistories(): Promise<void> {
    const runs = this.db?.query<{ run_id: string }, []>(`
      SELECT run_id FROM mod_workflow_runs JOIN mod_workflows ON id = workflow_id
      WHERE steps_json = '[]' AND status IN ('completed', 'failed', 'cancelled') AND finished_at <= updated_at
    `).all() ?? [];
    const pace = new Pace();
    for (const { run_id: runId } of runs) {
      if (this.disposed) return;
      this.db?.transaction(() => this.deleteRunRows(runId))();
      this.forgetRun(runId);
      if (pace.isDue()) await pace.rest();
    }
  }

  private deleteRunRows(runId: string): void {
    this.db?.query('DELETE FROM mod_workflow_step_checkpoints WHERE run_id = ?').run(runId);
    this.db?.query('DELETE FROM mod_workflow_step_runs WHERE run_id = ?').run(runId);
    this.db?.query("DELETE FROM mod_workflow_runs WHERE run_id = ? AND status IN ('completed', 'failed', 'cancelled')").run(runId);
  }

  private forgetRun(runId: string): void {
    const at = this.runs.findIndex((run) => run.runId === runId);
    if (at >= 0) this.runs.splice(at, 1);
    this.runDefinitions.delete(runId);
    this.toldStatus.delete(runId);
    this.stepWaits.delete(runId);
  }

  /** What still needs this workflow, with what else can start one: a name, and the text an agent or a shell gets from it. */
  useOf(id: string, others: readonly WorkflowStarter[] = []): WorkflowUse {
    this.loadFromDb();
    const name = this.defs.get(id)?.name ?? id;
    const workflows = [...this.defs.values()].filter((def) => def.id !== id).map((def) => {
      const does = def.steps.map((step) => (
        step.toolName === 'workflows_run' && step.toolInput?.['workflowId'] === id ? 'starts' : whatItDoesWith(step.prompt, [id, name])));
      return { kind: 'workflow' as const, name: def.name, does: does.includes('starts') ? 'starts' : does.find((one) => one !== undefined) };
    });
    const all = [...workflows, ...others.map(({ text, ...other }) => ({ ...other, does: whatItDoesWith(text, [id, name]) }))];
    const those = (what: 'starts' | 'mentions'): WorkflowUse['namedIn'] =>
      all.filter(({ does }) => does === what).map(({ kind, name: called }) => ({ kind, name: called }));
    const unfinished = this.db
      ? this.db.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM mod_workflow_runs WHERE workflow_id = ? AND status NOT IN ('completed', 'failed', 'cancelled')").get(id)?.count
      : this.runs.filter((run) => run.workflowId === id && !isTerminalWorkflowRunStatus(run.status)).length;
    return {
      unfinishedRuns: unfinished ?? 0,
      namedIn: those('starts'),
      mentionedIn: those('mentions'),
    };
  }

  private noWorkflow(id: string): Error {
    const name = this.deleted.get(id);
    return new Error(name === undefined ? `There is no workflow "${id}".` : `The workflow "${name}" was deleted.`);
  }

  /** For a run whose workflow is no longer in the list. */
  private withDeletedWorkflow(run: WorkflowRunRecord): WorkflowRunRecord {
    if (this.defs.has(run.workflowId)) return run;
    const { name = this.deleted.get(run.workflowId), steps = [] } = this.resolveRunDefinitionBestEffort(run.runId, run.workflowId) ?? {};
    return name === undefined ? run : { ...run, deletedWorkflow: { name, steps: steps.map((step) => ({ id: step.id, name: step.name })) } };
  }

  /** What the steps wrote can be many megabytes, and is read only where it is wanted. */
  private loadRunSteps(runId: string, withOutput = true): WorkflowStepResult[] {
    if (!this.db) return [];
    const stepRows = this.db.query<
      {
        step_id: string;
        status: string;
        attempts: number;
        output: string | null;
        error: string | null;
        started_at: number | null;
        finished_at: number | null;
        node_id: string | null;
        fencing_token: number | null;
      },
      [string]
    >(`SELECT step_id, status, attempts, ${withOutput ? 'output' : 'NULL AS output'}, error, started_at, finished_at, node_id, fencing_token FROM mod_workflow_step_runs WHERE run_id = ? ORDER BY rowid ASC`).all(runId);
    const checkpointRows = this.db.query<
      { step_id: string; status: string; output_json: string | null; updated_at: number },
      [string]
    >('SELECT step_id, status, output_json, updated_at FROM mod_workflow_step_checkpoints WHERE run_id = ?').all(runId);
    const checkpointByStep = new Map<string, StepCheckpointPayload>();
    for (const cp of checkpointRows) {
      const payload = safeParseJsonValue<StepCheckpointPayload | null>(cp.output_json, null);
      if (payload) checkpointByStep.set(cp.step_id, payload);
    }
    if (stepRows.length === 0) {
      if (checkpointRows.length === 0) {
        const run = this.db.query<{ results_json: string }, [string]>('SELECT results_json FROM mod_workflow_runs WHERE run_id = ?').get(runId);
        return safeParseStepResults(run?.results_json);
      }
      return checkpointRows.map((cp) => {
        const payload = checkpointByStep.get(cp.step_id);
        return {
          stepId: cp.step_id,
          status: cp.status as WorkflowStepResult['status'],
          attempts: payload?.attempts ?? 0,
          ...(payload?.output !== undefined ? { output: payload.output } : {}),
          ...(payload?.error !== undefined ? { error: failureInWords(payload.error) } : {}),
          ...(payload?.approval ? { approval: payload.approval } : {}),
          ...(payload?.executedOnNodeId !== undefined ? { executedOnNodeId: payload.executedOnNodeId } : {}),
          ...(payload?.fencingToken !== undefined ? { fencingToken: payload.fencingToken } : {}),
          ...(payload?.where !== undefined ? { where: payload.where } : {}),
          ...(payload?.sessionId !== undefined ? { sessionId: payload.sessionId } : {}),
          finishedAt: cp.updated_at,
        };
      });
    }
    return stepRows.map((s) => {
      const payload = checkpointByStep.get(s.step_id);
      const nodeId = s.node_id ?? payload?.executedOnNodeId;
      const fencingToken = s.fencing_token ?? payload?.fencingToken;
      return {
        stepId: s.step_id,
        status: s.status as WorkflowStepResult['status'],
        attempts: s.attempts,
        ...(s.output !== null ? { output: s.output } : {}),
        ...(s.error !== null ? { error: failureInWords(s.error) } : {}),
        ...(payload?.approval ? { approval: payload.approval } : {}),
        ...(s.started_at !== null ? { startedAt: s.started_at } : {}),
        ...(s.finished_at !== null ? { finishedAt: s.finished_at } : {}),
        ...(nodeId !== undefined ? { executedOnNodeId: nodeId } : {}),
        ...(fencingToken !== undefined ? { fencingToken } : {}),
        ...(payload?.where !== undefined ? { where: payload.where } : {}),
        ...(payload?.sessionId !== undefined ? { sessionId: payload.sessionId } : {}),
      };
    });
  }

  private loadCheckpointPendingApprovals(runId: string): Map<string, WorkflowPendingApproval> {
    const out = new Map<string, WorkflowPendingApproval>();
    if (this.disposed || !this.db) return out;
    try {
      const rows = this.db.query<
        { step_id: string; output_json: string | null },
        [string]
      >("SELECT step_id, output_json FROM mod_workflow_step_checkpoints WHERE run_id = ? AND status = 'waiting_approval'").all(runId);
      for (const row of rows) {
        const payload = safeParseJsonValue<StepCheckpointPayload | null>(row.output_json, null);
        if (payload?.pendingApproval && typeof payload.pendingApproval.stepId === 'string') {
          out.set(row.step_id, payload.pendingApproval);
        }
      }
    } catch {
      // Ignore closed/missing checkpoint query errors
    }
    return out;
  }

  private buildFallbackPendingApproval(
    stepDef: WorkflowStepDef | undefined,
    stepRes: WorkflowStepResult,
    inputs: Readonly<Record<string, string>> | undefined,
    fallbackRequestedAt: number,
  ): WorkflowPendingApproval {
    return {
      stepId: stepRes.stepId,
      stepName: stepDef?.name ?? stepRes.stepId,
      prompt: stepDef ? withUnseenNamed(interpolateWorkflowPrompt(stepDef.prompt, inputs)) : `Approve step ${stepRes.stepId}`,
      ...(stepDef?.choices && stepDef.choices.length > 0 ? { choices: [...stepDef.choices] } : {}),
      requestedAt: stepRes.startedAt ?? stepRes.finishedAt ?? fallbackRequestedAt,
    };
  }

  private reconcilePendingApprovals(
    runId: string,
    workflowId: string,
    results: readonly WorkflowStepResult[],
    rawPendingApprovals: readonly WorkflowPendingApproval[] | undefined,
    inputs: Readonly<Record<string, string>> | undefined,
    fallbackRequestedAt: number,
  ): WorkflowPendingApproval[] {
    const waitingSteps = results.filter((r) => r.status === 'waiting_approval');
    if (waitingSteps.length === 0) return [];
    const byHeader = new Map<string, WorkflowPendingApproval>();
    for (const pa of rawPendingApprovals ?? []) {
      if (pa && typeof pa.stepId === 'string') {
        byHeader.set(pa.stepId, pa);
      }
    }
    const byCheckpoint = this.loadCheckpointPendingApprovals(runId);
    const def = this.resolveRunDefinitionBestEffort(runId, workflowId);
    const stepDefById = def ? new Map(def.steps.map((s) => [s.id, s])) : undefined;
    const reconciled: WorkflowPendingApproval[] = [];
    for (const stepRes of waitingSteps) {
      const recovered =
        byHeader.get(stepRes.stepId)
        ?? byCheckpoint.get(stepRes.stepId)
        ?? this.buildFallbackPendingApproval(stepDefById?.get(stepRes.stepId), stepRes, inputs, fallbackRequestedAt);
      reconciled.push(recovered);
    }
    return reconciled;
  }

  private persistPendingApprovals(
    runId: string,
    pendingApprovals: ReadonlyMap<string, WorkflowPendingApproval>,
  ): void {
    if (this.disposed || !this.db) return;
    try {
      const list = [...pendingApprovals.values()];
      const pendingJson = list.length > 0
        ? JSON.stringify(list)
        : null;
      this.db.query('UPDATE mod_workflow_runs SET pending_approvals_json = ? WHERE run_id = ?').run(pendingJson, runId);
    } catch (err) {
      if (this.disposed || (err instanceof Error && /closed/i.test(err.message))) return;
      throw err;
    }
  }

  private hydrateRunRow(r: RawWorkflowRunRow, withOutput = true): WorkflowRunRecord {
    const results = this.loadRunSteps(r.run_id, withOutput);
    let inputs: Record<string, string> | undefined;
    try {
      const parsed = JSON.parse(r.context_json) as Record<string, string>;
      if (parsed && Object.keys(parsed).length > 0) inputs = parsed;
    } catch { /* ignore */ }
    const pendingRaw = safeParseJsonValue<unknown>(r.pending_approvals_json, []);
    const headerPending = Array.isArray(pendingRaw)
      ? (pendingRaw as WorkflowPendingApproval[])
      : undefined;
    const reconciled = isTerminalWorkflowRunStatus(r.status)
      ? []
      : this.reconcilePendingApprovals(
          r.run_id,
          r.workflow_id,
          results,
          headerPending,
          inputs,
          r.started_at,
        );
    return {
      runId: r.run_id,
      workflowId: r.workflow_id,
      ...(r.project_id !== null && r.project_id !== '' ? { projectId: r.project_id } : {}),
      ...(r.caller_session_id !== null && r.caller_session_id !== '' ? { callerSessionId: r.caller_session_id } : {}),
      ...(r.parent_run_id !== null && r.parent_run_id !== '' ? { parentRunId: r.parent_run_id } : {}),
      status: r.status as WorkflowRunStatus,
      startedAt: r.started_at,
      ...(r.finished_at !== null ? { finishedAt: r.finished_at } : {}),
      results,
      ...(inputs ? { inputs } : {}),
      ...(reconciled.length > 0 ? { pendingApprovals: reconciled } : {}),
    };
  }

  /** The project a workflow belongs to, if it has one. */
  projectOf(workflowId: string): string | undefined {
    this.loadFromDb();
    return this.defs.get(workflowId)?.projectId;
  }

  countRuns(workflowId?: string): number {
    if (this.disposed) return 0;
    if (!this.db) return workflowId ? this.runs.filter((r) => r.workflowId === workflowId).length : this.runs.length;
    const row = workflowId
      ? this.db.query<{ count: number }, [string]>('SELECT COUNT(*) AS count FROM mod_workflow_runs WHERE workflow_id = ?').get(workflowId)
      : this.db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM mod_workflow_runs').get();
    return row?.count ?? 0;
  }

  /** `withOutput` false leaves out what the steps wrote, which can be long. */
  listRuns(workflowId?: string, limit = 50, offset = 0, withOutput = true): WorkflowRunRecord[] {
    if (this.disposed) return [];
    const withWaits = (run: WorkflowRunRecord): WorkflowRunRecord => this.withWaits(this.withDeletedWorkflow(run));
    if (this.db) {
      const rows = workflowId
        ? this.db.query<RawWorkflowRunRow, [string, number, number]>(
            `SELECT ${RUN_COLUMNS} FROM mod_workflow_runs WHERE workflow_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ? OFFSET ?`,
          ).all(workflowId, limit, offset)
        : this.db.query<RawWorkflowRunRow, [number, number]>(
            `SELECT ${RUN_COLUMNS} FROM mod_workflow_runs ORDER BY started_at DESC, rowid DESC LIMIT ? OFFSET ?`,
          ).all(limit, offset);
      return rows.map((r) => withWaits(this.hydrateRunRow(r, withOutput)));
    }
    const filtered = (workflowId ? this.runs.filter((r) => r.workflowId === workflowId) : this.runs).slice(offset, offset + limit);
    return (withOutput ? filtered : filtered.map(withoutOutput)).map(withWaits);
  }

  private withWaits(run: WorkflowRunRecord): WorkflowRunRecord {
    const [waitsOn] = this.stepWaits.get(run.runId)?.values() ?? [];
    return waitsOn && run.status !== 'waiting_approval' ? { ...run, waitsOn } : run;
  }

  /** A run to show, with what it waits for. */
  readRun(runId: string, withOutput = true): WorkflowRunRecord | null {
    const run = this.getRunDetail(runId, withOutput);
    return run && this.withWaits(run);
  }

  /** `withOutput` false leaves out what the steps wrote, which can be long. */
  getRunDetail(runId: string, withOutput = true): WorkflowRunRecord | null {
    if (this.disposed) return null;
    if (this.db) {
      const r = this.db.query<RawWorkflowRunRow, [string]>(
        `SELECT ${RUN_COLUMNS} FROM mod_workflow_runs WHERE run_id = ?`,
      ).get(runId);
      if (!r) return null;
      return this.withDeletedWorkflow(this.hydrateRunRow(r, withOutput));
    }
    const run = this.runs.find((r) => r.runId === runId);
    return run ? this.withDeletedWorkflow(withOutput ? run : withoutOutput(run)) : null;
  }

  /** The session that started a run, if one did. */
  callerOf(runId: string): string | undefined {
    if (this.disposed) return undefined;
    if (!this.db) return this.runs.find((r) => r.runId === runId)?.callerSessionId;
    return this.db.query<{ caller: string | null }, [string]>('SELECT caller_session_id AS caller FROM mod_workflow_runs WHERE run_id = ?')
      .get(runId)?.caller ?? undefined;
  }

  cancelRun(runId: string): boolean {
    const ctrl = this.activeControllers.get(runId);
    if (ctrl) {
      ctrl.abort(new Error(NOT_RUN.cancelled));
      return true;
    }
    // Also allow cancelling durably paused ('waiting_approval') or 'interrupted' runs
    const existing = this.getRunDetail(runId);
    if (!existing || (existing.status !== 'waiting_approval' && existing.status !== 'interrupted')) {
      return false;
    }
    const now = Date.now();
    const updatedResults: WorkflowStepResult[] = existing.results.map((r) =>
      r.status === 'pending' || r.status === 'waiting_approval' || r.status === 'running'
        ? { ...r, status: 'skipped', error: NOT_RUN.cancelled, finishedAt: now }
        : r,
    );
    for (const step of updatedResults) {
      this.persistStepState(runId, step);
    }
    const cancelledRecord: WorkflowRunRecord = {
      runId: existing.runId,
      workflowId: existing.workflowId,
      ...(existing.projectId !== undefined ? { projectId: existing.projectId } : {}),
      ...(existing.callerSessionId !== undefined ? { callerSessionId: existing.callerSessionId } : {}),
      ...(existing.parentRunId !== undefined ? { parentRunId: existing.parentRunId } : {}),
      status: 'cancelled',
      startedAt: existing.startedAt,
      finishedAt: now,
      results: updatedResults,
      ...(existing.inputs ? { inputs: existing.inputs } : {}),
    };
    this.persistRunHeader(cancelledRecord, false);
    this.setRest(runId, undefined);
    this.noteRun(cancelledRecord);
    return true;
  }

  waitForRun(runId: string): Promise<WorkflowRunRecord | null> {
    const active = this.activeRunPromises.get(runId);
    if (active) return active;
    return Promise.resolve(this.getRunDetail(runId));
  }

  private parseRunDefinitionSnapshot(raw: string, runId: string): WorkflowDefinition {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`Corrupt workflow definition snapshot for run "${runId}"`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Corrupt workflow definition snapshot for run "${runId}"`);
    }
    const candidate = parsed as Partial<WorkflowDefinition>;
    if (
      typeof candidate.id !== 'string'
      || !candidate.id.trim()
      || typeof candidate.name !== 'string'
      || !Array.isArray(candidate.steps)
      || candidate.steps.length === 0
      || candidate.steps.length > MAX_WORKFLOW_STEPS
    ) {
      throw new Error(`Corrupt workflow definition snapshot for run "${runId}"`);
    }
    sortWorkflowSteps(candidate.steps);
    return snapshotWorkflowDefinition({
      id: candidate.id,
      name: candidate.name,
      ...(typeof candidate.maxConcurrency === 'number' && candidate.maxConcurrency > 0
        ? { maxConcurrency: candidate.maxConcurrency }
        : {}),
      steps: candidate.steps,
    });
  }

  private resolveRunDefinition(runId: string, workflowId: string): WorkflowDefinition | undefined {
    const cached = this.runDefinitions.get(runId);
    if (cached) return snapshotWorkflowDefinition(cached);
    if (this.db) {
      const row = this.db.query<{ status: string; definition_json: string | null }, [string]>(
        'SELECT status, definition_json FROM mod_workflow_runs WHERE run_id = ?',
      ).get(runId);
      if (row && row.definition_json !== null) {
        const snap = this.parseRunDefinitionSnapshot(row.definition_json, runId);
        if (!isTerminalWorkflowRunStatus(row.status)) this.runDefinitions.set(runId, snap);
        return snapshotWorkflowDefinition(snap);
      }
    }
    const live = this.defs.get(workflowId);
    return live ? snapshotWorkflowDefinition(live) : undefined;
  }

  private resolveRunDefinitionBestEffort(runId: string, workflowId: string): WorkflowDefinition | undefined {
    try {
      return this.resolveRunDefinition(runId, workflowId);
    } catch {
      return undefined;
    }
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  /** Stop without ending the runs: what was running goes on from its checkpoints when the engine starts again. */
  dispose(): void {
    this.disposed = true;
    for (const ctrl of this.activeControllers.values()) {
      ctrl.abort(new Error(SWITCHED_OFF));
    }
    this.activeControllers.clear();
    this.activeRunPromises.clear();
    for (const { resolve } of this.ends.values()) resolve(null);
    this.ends.clear();
    this.defs.clear();
    this.runDefinitions.clear();
    this.runs.length = 0;
  }

  clear(): void {
    this.dispose();
  }

  /** Report a run once for all the steps that change at the same moment. */
  private reportSoon(runId: string, record: () => WorkflowRunRecord): void {
    if (!this.onRunChanged && !this.onRunStatus && !this.onRunsChanged) return;
    if (this.unreported.size === 0) {
      queueMicrotask(() => {
        for (const latest of [...this.unreported.values()]) this.report(latest());
      });
    }
    this.unreported.set(runId, record);
  }

  private noteStepWait(runId: string, stepId: string, waitsOn: string | undefined): boolean {
    const waits = this.stepWaits.get(runId) ?? new Map<string, string>();
    if (waits.get(stepId) === waitsOn) return false;
    if (waitsOn) waits.set(stepId, waitsOn);
    else waits.delete(stepId);
    if (waits.size > 0) this.stepWaits.set(runId, waits);
    else this.stepWaits.delete(runId);
    return true;
  }

  /** Says of a step of a run that is over what another machine still has to do; `undefined` once it has. */
  setStepWait(runId: string, stepId: string, waitsOn: string | undefined): void {
    if (this.disposed || !this.noteStepWait(runId, stepId, waitsOn)) return;
    const run = this.getRunDetail(runId);
    if (run) this.report(run);
  }

  private tellStatus({ runId, workflowId, status, results }: WorkflowRunRecord, waitsOn: string | undefined): void {
    const asked = results.filter((r) => r.status === 'waiting_approval').map((r) => r.stepId);
    const now = `${status} ${asked.join()} ${waitsOn ?? ''}`;
    if (this.toldStatus.get(runId) === now) return;
    if (isTerminalWorkflowRunStatus(status) && !waitsOn) this.toldStatus.delete(runId);
    else this.toldStatus.set(runId, now);
    this.onRunStatus?.({ runId, workflowId, status: status === 'running' && asked.length > 0 ? 'waiting_approval' : status });
  }

  private report(record: WorkflowRunRecord): void {
    this.unreported.delete(record.runId);
    const sessions = this.stepSessions.get(record.runId);
    const over = isTerminalWorkflowRunStatus(record.status);
    if (over) this.stepSessions.delete(record.runId);
    const waits = this.stepWaits.get(record.runId);
    if (this.disposed) return;
    if (over) {
      this.ends.get(record.runId)?.resolve(record);
      this.ends.delete(record.runId);
    }
    this.tellStatus(record, waits?.values().next().value);
    this.onRunsChanged?.();
    // A tool that a restart cut off calls it again from another session.
    const callerSessionId = this.calls.get(record.runId)?.sessionId ?? record.callerSessionId;
    if (callerSessionId ? !this.onRunChanged : !over || record.parentRunId || !this.onOwnRunOver) return;
    const def = this.runDefinitions.get(record.runId) ?? this.resolveRunDefinitionBestEffort(record.runId, record.workflowId);
    if (!def) return;
    if (!callerSessionId) {
      this.onOwnRunOver?.(record, def);
      return;
    }
    const results = new Map(record.results.map((r) => [r.stepId, r]));
    const ordered = sortWorkflowSteps(def.steps);
    const waitsFor = effectiveDependencies(ordered);
    const run: WorkflowRunView = {
      runId: record.runId,
      name: def.name,
      status: record.status,
      startedAt: record.startedAt,
      ...(over ? { finishedAt: record.finishedAt } : {}),
      steps: ordered.map((step) => {
        const result = results.get(step.id);
        const sessionId = sessions?.get(step.id) ?? result?.sessionId;
        const waitsOn = waits?.get(step.id);
        const { approval } = result ?? {};
        return {
          id: step.id,
          name: step.name,
          kind: step.kind ?? 'prompt',
          dependsOn: [...waitsFor.get(step.id)!],
          status: result?.status ?? 'pending',
          attempts: result?.attempts ?? 0,
          ...(result?.startedAt !== undefined ? { startedAt: result.startedAt } : {}),
          ...(result?.finishedAt !== undefined ? { finishedAt: result.finishedAt } : {}),
          ...(result?.error ? { error: withoutMiddle(result.error, MAX_REPORTED_ERROR_CHARS) } : {}),
          ...(approval ? { answer: approval.choice ?? (approval.decision === 'approve' ? 'approved' : 'rejected') } : {}),
          ...(sessionId ? { sessionId } : {}),
          ...(waitsOn ? { waitsOn } : {}),
          ...(result?.where ? { where: result.where } : {}),
        };
      }),
    };
    try {
      this.onRunChanged?.(callerSessionId, run);
    } catch {
      // The run goes on whether or not anyone could be told.
    }
  }

  /** Tells of a run as it is now. It is kept here only without a database, which holds all of them. */
  private noteRun(record: WorkflowRunRecord): void {
    this.report(record);
    if (this.db) {
      if (isTerminalWorkflowRunStatus(record.status)) this.runDefinitions.delete(record.runId);
      return;
    }
    const idx = this.runs.findIndex((r) => r.runId === record.runId);
    if (idx >= 0) {
      this.runs[idx] = record;
    } else {
      this.runs.unshift(record);
    }
    // Bound only terminal runs in memory; NEVER evict active ('running' | 'waiting_approval' | 'interrupted') runs or their immutable definition snapshots
    let terminalSeen = 0;
    for (let i = 0; i < this.runs.length; ) {
      const entry = this.runs[i]!;
      if (isTerminalWorkflowRunStatus(entry.status)) {
        terminalSeen += 1;
        if (terminalSeen > RUNS_KEPT) {
          this.runs.splice(i, 1);
          if (!this.activeRunPromises.has(entry.runId) && !this.activeControllers.has(entry.runId)) {
            this.runDefinitions.delete(entry.runId);
          }
          continue;
        }
      }
      i += 1;
    }
  }

  private persistRunHeader(
    record: WorkflowRunRecord,
    isActive = false,
    maxConcurrency?: number,
    definitionSnapshot?: WorkflowDefinition,
  ): void {
    if (this.disposed || !this.db) return;
    try {
      const pendingJson = record.pendingApprovals && record.pendingApprovals.length > 0
        ? JSON.stringify(record.pendingApprovals)
        : null;
      const definitionJson = definitionSnapshot
        ? JSON.stringify(definitionSnapshot)
        : null;
      this.db.query(`
        INSERT INTO mod_workflow_runs (
          run_id, workflow_id, project_id, caller_session_id, parent_run_id, status, started_at, finished_at, results_json, context_json, pending_approvals_json, max_concurrency, definition_json
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id) DO UPDATE SET
          project_id = COALESCE(excluded.project_id, mod_workflow_runs.project_id),
          caller_session_id = COALESCE(mod_workflow_runs.caller_session_id, excluded.caller_session_id),
          parent_run_id = COALESCE(mod_workflow_runs.parent_run_id, excluded.parent_run_id),
          status = excluded.status,
          finished_at = excluded.finished_at,
          pending_approvals_json = excluded.pending_approvals_json,
          max_concurrency = COALESCE(excluded.max_concurrency, mod_workflow_runs.max_concurrency),
          definition_json = COALESCE(mod_workflow_runs.definition_json, excluded.definition_json)
      `).run(
        record.runId,
        record.workflowId,
        record.projectId ?? null,
        record.callerSessionId ?? null,
        record.parentRunId ?? null,
        record.status,
        record.startedAt,
        isActive ? null : record.finishedAt ?? null,
        // Every step has its own row, with what it wrote.
        '[]',
        JSON.stringify(record.inputs ?? {}),
        pendingJson,
        maxConcurrency ?? null,
        definitionJson,
      );
      // Bound ONLY terminal retained runs per workflow and cascade-delete their orphaned step & checkpoint rows;
      // NEVER prune active ('running', 'waiting_approval', 'interrupted') runs or evict their immutable snapshots.
      const pruned = this.db.query<{ run_id: string }, [string, string, number]>(`
        SELECT run_id FROM mod_workflow_runs
        WHERE workflow_id = ?
          AND status IN ('completed', 'failed', 'cancelled')
          AND run_id NOT IN (
            SELECT run_id FROM mod_workflow_runs
            WHERE workflow_id = ?
              AND status IN ('completed', 'failed', 'cancelled')
            ORDER BY started_at DESC, rowid DESC LIMIT ?
          )
      `).all(record.workflowId, record.workflowId, RUNS_KEPT);
      if (pruned.length > 0) {
        const tx = this.db.transaction(() => {
          for (const p of pruned) this.deleteRunRows(p.run_id);
        });
        tx();
      }
    } catch (err) {
      if (this.disposed || (err instanceof Error && /closed/i.test(err.message))) return;
      throw err;
    }
  }

  private persistStepState(
    runId: string,
    step: WorkflowStepResult,
    pendingApproval?: WorkflowPendingApproval,
  ): void {
    if (this.disposed || !this.db) return;
    try {
      const keep = this.db.query(`
        INSERT INTO mod_workflow_step_runs (run_id, step_id, status, attempts, output, error, started_at, finished_at, node_id, fencing_token)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id, step_id) DO UPDATE SET
          status = excluded.status,
          attempts = excluded.attempts,
          output = excluded.output,
          error = excluded.error,
          started_at = excluded.started_at,
          finished_at = excluded.finished_at,
          node_id = excluded.node_id,
          fencing_token = excluded.fencing_token
      `);
      const write = (): void => {
        keep.run(
          runId,
          step.stepId,
          step.status,
          step.attempts,
          step.output ?? null,
          step.error ?? null,
          step.startedAt ?? null,
          step.finishedAt ?? null,
          step.executedOnNodeId ?? null,
          step.fencingToken ?? null,
        );
      };
      if ((step.output?.length ?? 0) > LARGE_WRITE_CHARS) this.writeLarge(write);
      else write();
      const checkpointPayload: StepCheckpointPayload = {
        attempts: step.attempts,
        ...(step.error !== undefined ? { error: step.error } : {}),
        ...(step.approval ? { approval: step.approval } : {}),
        ...(pendingApproval ? { pendingApproval } : {}),
        ...(step.executedOnNodeId !== undefined ? { executedOnNodeId: step.executedOnNodeId } : {}),
        ...(step.fencingToken !== undefined ? { fencingToken: step.fencingToken } : {}),
        ...(step.where !== undefined ? { where: step.where } : {}),
        ...(step.sessionId !== undefined ? { sessionId: step.sessionId } : {}),
      };
      this.db.query(`
        INSERT INTO mod_workflow_step_checkpoints (run_id, step_id, status, output_json, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(run_id, step_id) DO UPDATE SET
          status = excluded.status,
          output_json = excluded.output_json,
          updated_at = excluded.updated_at
      `).run(
        runId,
        step.stepId,
        step.status,
        JSON.stringify(checkpointPayload),
        Date.now(),
      );
    } catch (err) {
      if (this.disposed || (err instanceof Error && /closed/i.test(err.message))) return;
      throw err;
    }
  }

  private lookupRunLineageNode(runId: string): { readonly workflowId?: string | undefined; readonly parentRunId?: string | undefined } | undefined {
    const trimmed = runId.trim();
    if (!trimmed) return undefined;
    if (this.db) {
      try {
        const row = this.db.query<{ workflow_id: string; parent_run_id: string | null }, [string]>(
          'SELECT workflow_id, parent_run_id FROM mod_workflow_runs WHERE run_id = ?',
        ).get(trimmed);
        if (!row) return undefined;
        return {
          workflowId: row.workflow_id?.trim() || undefined,
          parentRunId: row.parent_run_id?.trim() || undefined,
        };
      } catch {
        return undefined;
      }
    }
    const mem = this.runs.find((r) => r.runId === trimmed);
    if (!mem) return undefined;
    return {
      workflowId: mem.workflowId?.trim() || undefined,
      parentRunId: mem.parentRunId?.trim() || undefined,
    };
  }

  private collectAncestorLineage(
    parentRunId: string | undefined,
    frameAncestors?: readonly string[],
  ): {
    readonly ancestorRunIds: readonly string[];
    readonly ancestorWorkflowIds: ReadonlySet<string>;
    readonly hasParentCycle: boolean;
  } {
    const out: string[] = [];
    const seen = new Set<string>();
    const ancestorWorkflowIds = new Set<string>();
    let hasParentCycle = false;
    const add = (id: string | undefined): void => {
      const trimmed = id?.trim();
      if (!trimmed || seen.has(trimmed)) return;
      seen.add(trimmed);
      out.push(trimmed);
      const node = this.lookupRunLineageNode(trimmed);
      if (node?.workflowId) ancestorWorkflowIds.add(node.workflowId);
    };
    for (const id of frameAncestors ?? []) {
      add(id);
    }
    if (parentRunId) {
      const chain: string[] = [];
      let cur: string | undefined = parentRunId.trim() || undefined;
      let hops = 0;
      const visited = new Set<string>();
      const maxHops = this.maxRecursionDepth + 4;
      while (cur && hops < maxHops) {
        if (visited.has(cur)) {
          hasParentCycle = true;
          break;
        }
        visited.add(cur);
        chain.push(cur);
        hops += 1;
        const node = this.lookupRunLineageNode(cur);
        if (node?.workflowId) ancestorWorkflowIds.add(node.workflowId);
        cur = node?.parentRunId;
      }
      if (cur && visited.has(cur)) {
        hasParentCycle = true;
      }
      for (let i = chain.length - 1; i >= 0; i -= 1) {
        add(chain[i]);
      }
    }
    return { ancestorRunIds: out, ancestorWorkflowIds, hasParentCycle };
  }

  private assertExecutionAllowed(
    workflowId: string,
    opts?: {
      readonly callerSessionId?: string | undefined;
      readonly parentRunId?: string | undefined;
      readonly selfRunId?: string | undefined;
    },
  ): WorkflowExecutionFrame {
    const explicitCallerSessionId = opts?.callerSessionId?.trim() || undefined;
    const explicitParentRunId = opts?.parentRunId?.trim() || undefined;
    const selfRunId = opts?.selfRunId?.trim() || undefined;
    const alsFrame = workflowCallStack.getStore();
    let resolvedSessionParentRunId: string | undefined;
    if (this.resolveParentRunId && explicitCallerSessionId) {
      resolvedSessionParentRunId = this.resolveParentRunId(explicitCallerSessionId)?.trim() || undefined;
    }
    const targetParentRunId = explicitParentRunId ?? resolvedSessionParentRunId;
    // Guard against cross-session ALS contamination (e.g. SessionEngine.drainOutbox() claiming an
    // unrelated session while a workflow step's sendMessage() is on the stack):
    // - When resolveParentRunId is configured for callerSessionId and finds no workflow parent (and
    //   no explicit parentRunId was supplied), do not inherit an unrelated ALS frame.
    // - When resuming/approving an existing run (`selfRunId`) or targeting a specific `targetParentRunId`
    //   that does not match `alsFrame.runId`, isolate from the unrelated ALS frame.
    let effectiveAlsFrame: WorkflowExecutionFrame | undefined = alsFrame;
    if (this.resolveParentRunId && explicitCallerSessionId && !targetParentRunId) {
      effectiveAlsFrame = undefined;
    } else if (targetParentRunId && alsFrame?.runId && alsFrame.runId !== targetParentRunId) {
      effectiveAlsFrame = undefined;
    } else if (selfRunId && !targetParentRunId && alsFrame?.runId && alsFrame.runId !== selfRunId) {
      effectiveAlsFrame = undefined;
    }

    const effectiveParentRunId = targetParentRunId || effectiveAlsFrame?.runId?.trim() || undefined;
    const effectiveCallerSessionId = explicitCallerSessionId || effectiveAlsFrame?.callerSessionId?.trim() || undefined;
    const lineage = this.collectAncestorLineage(effectiveParentRunId, effectiveAlsFrame?.ancestorRunIds);
    if (lineage.hasParentCycle || (selfRunId !== undefined && lineage.ancestorRunIds.includes(selfRunId))) {
      throw new Error(
        `Recursive workflow cycle detected: parent run chain for "${workflowId}" contains a cycle`,
      );
    }
    const combinedAncestors = new Set<string>(effectiveAlsFrame?.ancestors ?? []);
    for (const ancWfId of lineage.ancestorWorkflowIds) {
      combinedAncestors.add(ancWfId);
    }
    if (combinedAncestors.has(workflowId)) {
      throw new Error(
        `Recursive workflow cycle detected: workflow "${workflowId}" is already active in the current execution stack`,
      );
    }
    const parentDepth = Math.max(
      effectiveAlsFrame?.depth ?? 0,
      lineage.ancestorRunIds.length,
    );
    const nextDepth = parentDepth + 1;
    if (nextDepth > this.maxRecursionDepth) {
      throw new Error(
        `Workflow recursion depth limit (${this.maxRecursionDepth}) exceeded while invoking "${workflowId}"`,
      );
    }
    const nextAncestors = new Set<string>(combinedAncestors);
    nextAncestors.add(workflowId);

    const ancestorSignals: AbortSignal[] = [];
    const seenSignals = new Set<AbortSignal>();
    const addSignal = (sig: AbortSignal | undefined): void => {
      if (!sig || seenSignals.has(sig)) return;
      seenSignals.add(sig);
      ancestorSignals.push(sig);
    };
    addSignal(effectiveAlsFrame?.parentSignal);
    for (const sig of effectiveAlsFrame?.ancestorSignals ?? []) {
      addSignal(sig);
    }
    for (const ancRunId of lineage.ancestorRunIds) {
      addSignal(this.activeControllers.get(ancRunId)?.signal);
    }

    return {
      depth: nextDepth,
      ancestors: nextAncestors,
      ...(ancestorSignals.length > 0 ? { parentSignal: ancestorSignals[ancestorSignals.length - 1], ancestorSignals } : {}),
      ...(effectiveParentRunId ? { parentRunId: effectiveParentRunId } : {}),
      ...(lineage.ancestorRunIds.length > 0 ? { ancestorRunIds: lineage.ancestorRunIds } : {}),
      ...(effectiveCallerSessionId ? { callerSessionId: effectiveCallerSessionId } : {}),
    };
  }

  private prepareRun(
    workflowId: string,
    opts?: WorkflowRunOptions,
  ): {
    readonly def: WorkflowDefinition;
    readonly ordered: WorkflowStepDef[];
    readonly runId: string;
    readonly startedAt: number;
    readonly initialState: Map<string, WorkflowStepResult>;
    readonly maxConcurrency: number;
    readonly frame: WorkflowExecutionFrame;
  } {
    if (this.disposed) throw new Error(SWITCHED_OFF);
    this.loadFromDb();
    const liveDef = this.defs.get(workflowId);
    if (!liveDef) throw this.noWorkflow(workflowId);
    const frame = this.assertExecutionAllowed(liveDef.id, {
      callerSessionId: opts?.callerSessionId,
      parentRunId: opts?.parentRunId,
    });
    const def = snapshotWorkflowDefinition(liveDef);
    const ordered = sortWorkflowSteps(def.steps);
    const runId = `wfrun_${randomUUID().slice(0, 10)}`;
    const startedAt = Date.now();
    const maxConcurrency = Math.max(1, Math.min(16, Math.floor(opts?.maxConcurrency ?? def.maxConcurrency ?? 4)));
    this.runDefinitions.set(runId, def);
    const initialState = new Map<string, WorkflowStepResult>();
    for (const step of ordered) {
      const initial: WorkflowStepResult = { stepId: step.id, status: 'pending', attempts: 0 };
      initialState.set(step.id, initial);
      this.persistStepState(runId, initial);
    }
    const initialRecord: WorkflowRunRecord = {
      runId,
      workflowId,
      ...(opts?.projectId !== undefined ? { projectId: opts.projectId } : {}),
      ...(frame.callerSessionId !== undefined ? { callerSessionId: frame.callerSessionId } : {}),
      ...(frame.parentRunId !== undefined ? { parentRunId: frame.parentRunId } : {}),
      status: 'running',
      startedAt,
      results: ordered.map((s) => initialState.get(s.id)!),
      ...(opts?.inputs ? { inputs: { ...opts.inputs } } : {}),
    };
    this.persistRunHeader(initialRecord, true, maxConcurrency, def);
    this.noteRun(initialRecord);
    return { def, ordered, runId, startedAt, initialState, maxConcurrency, frame };
  }

  /**
   * Sees to it that a run has a place before a step of it begins. The answer is there when it has to wait for one, and
   * settles when it has it or was cancelled. One that a run with a place has called needs none of its own.
   */
  private waitForPlace(runId: string, ancestorRunIds: readonly string[], signal: AbortSignal): Promise<void> | undefined {
    if (signal.aborted || [runId, ...ancestorRunIds].some((id) => this.placeOf.has(id))) return undefined;
    const { promise, resolve } = Promise.withResolvers<void>();
    const goOn = (): void => { resolve(); };
    const leaveLine = this.places.enter((leave) => {
      if (signal.aborted) leave();
      else this.placeOf.set(runId, leave);
      goOn();
    });
    if (this.placeOf.has(runId)) return undefined;
    signal.addEventListener('abort', goOn, { once: true });
    return promise.finally(() => {
      leaveLine();
      signal.removeEventListener('abort', goOn);
    });
  }

  private leavePlace(runId: string): void {
    const leave = this.placeOf.get(runId);
    this.placeOf.delete(runId);
    leave?.();
  }

  /**
   * Says that a run only waits, or with nothing that it is at work. The step that called it then only waits too. Such a
   * run gives its place back: whatever it waits for may need one.
   */
  private setRest(runId: string, waitsOn: string | undefined): void {
    if (this.rests.get(runId) === waitsOn) return;
    if (waitsOn === undefined) this.rests.delete(runId);
    else this.rests.set(runId, waitsOn);
    this.lookAtCaller(this.calls.get(runId)?.step);
  }

  private lookAtCaller(caller: CallingStep | undefined): void {
    if (!caller) return;
    const waits = [...this.calls].flatMap(([runId, { step }]) => (step?.runId === caller.runId && step.stepId === caller.stepId ? [this.rests.get(runId)] : []));
    if (this.noteStepWait(caller.runId, caller.stepId, waits.includes(undefined) ? undefined : waits[0])) this.working.get(caller.runId)?.lookAgain();
  }

  private async executeDag(
    def: WorkflowDefinition,
    ordered: readonly WorkflowStepDef[],
    runId: string,
    startedAt: number,
    stepState: Map<string, WorkflowStepResult>,
    pendingApprovals: Map<string, WorkflowPendingApproval>,
    runner: WorkflowStepRunner,
    opts?: WorkflowRunOptions,
    executionFrame?: WorkflowExecutionFrame,
  ): Promise<WorkflowRunRecord> {
    const effDeps = effectiveDependencies(ordered);

    const controller = new AbortController();
    const onExternalAbort = (): void => controller.abort(opts?.signal?.reason ?? new Error('Workflow aborted'));
    if (opts?.signal) {
      if (opts.signal.aborted) controller.abort(opts.signal.reason);
      else opts.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const parentSignalCleanups: Array<() => void> = [];
    const linkedParentSignals: AbortSignal[] = [];
    const seenLinkedSignals = new Set<AbortSignal>();
    const addLinkedParentSignal = (sig: AbortSignal | undefined): void => {
      if (!sig || seenLinkedSignals.has(sig)) return;
      seenLinkedSignals.add(sig);
      linkedParentSignals.push(sig);
    };
    addLinkedParentSignal(executionFrame?.parentSignal);
    for (const sig of executionFrame?.ancestorSignals ?? []) {
      addLinkedParentSignal(sig);
    }
    for (const sig of linkedParentSignals) {
      const onParentAbort = (): void => controller.abort(sig.reason ?? new Error('Parent workflow aborted'));
      if (sig.aborted) {
        controller.abort(sig.reason);
      } else {
        sig.addEventListener('abort', onParentAbort, { once: true });
        parentSignalCleanups.push(() => sig.removeEventListener('abort', onParentAbort));
      }
    }
    const effectiveCallerSessionId = opts?.callerSessionId?.trim() || executionFrame?.callerSessionId?.trim() || undefined;
    const effectiveParentRunId = opts?.parentRunId?.trim() || executionFrame?.parentRunId?.trim() || undefined;
    const effectiveLineage = this.collectAncestorLineage(effectiveParentRunId, executionFrame?.ancestorRunIds);
    const effectiveAncestorRunIds = effectiveLineage.ancestorRunIds;
    const stepAncestors = new Set<string>(executionFrame?.ancestors ?? [def.id]);
    stepAncestors.add(def.id);
    for (const ancWfId of effectiveLineage.ancestorWorkflowIds) {
      stepAncestors.add(ancWfId);
    }
    const stepFrame: WorkflowExecutionFrame = {
      depth: Math.max(executionFrame?.depth ?? 1, effectiveAncestorRunIds.length + 1),
      ancestors: stepAncestors,
      parentSignal: controller.signal,
      ancestorSignals: [...linkedParentSignals, controller.signal],
      runId,
      ...(effectiveParentRunId ? { parentRunId: effectiveParentRunId } : {}),
      ...(effectiveAncestorRunIds.length > 0 ? { ancestorRunIds: effectiveAncestorRunIds } : {}),
      ...(effectiveCallerSessionId ? { callerSessionId: effectiveCallerSessionId } : {}),
    };
    this.activeControllers.set(runId, controller);

    const maxConcurrency = Math.max(1, Math.min(16, Math.floor(opts?.maxConcurrency ?? def.maxConcurrency ?? 4)));
    const sleepFn = opts?.sleep ?? defaultSleep;
    const toolRunner = opts?.toolRunner ?? this.defaultToolRunner;
    const remoteExecutor = opts?.remoteExecutor ?? this.defaultRemoteExecutor;
    const inputs = opts?.inputs ? { ...opts.inputs } : undefined;
    const outputs = Object.create(null) as Record<string, string>;
    for (const [k, v] of Object.entries(inputs ?? {})) {
      Object.defineProperty(outputs, `__input_${k}`, { value: v, enumerable: true, writable: true, configurable: true });
    }
    /** What the steps after it get to read of a step that is over: its output, or why it failed. */
    const passOn = (res: WorkflowStepResult | undefined): void => {
      const value = res?.status === 'done' ? res.output : res?.status === 'failed' ? `This step failed: ${res.error ?? 'nobody knows why'}` : undefined;
      if (res && value !== undefined) Object.defineProperty(outputs, res.stepId, { value, enumerable: true, writable: true, configurable: true });
    };
    // On resume / approval continuation some steps are over already
    for (const step of ordered) passOn(stepState.get(step.id));

    const isTerminal = (status: WorkflowStepResult['status']): boolean =>
      status === 'done' || status === 'failed' || status === 'skipped';

    const inFlight = new Map<string, Promise<void>>();
    const pendingSteps = new Set<string>(
      ordered
        .filter((s) => {
          const st = stepState.get(s.id)?.status ?? 'pending';
          return !isTerminal(st) && st !== 'waiting_approval';
        })
        .map((s) => s.id),
    );
    const stepById = new Map(ordered.map((s) => [s.id, s]));

    // Reconcile pendingApprovals against stepState + persisted checkpoints on DAG entry so a resumed
    // run with any `waiting_approval` step can never lose its approval gate or deadlock-fail.
    const checkpointApprovals = this.loadCheckpointPendingApprovals(runId);
    for (const stepId of [...pendingApprovals.keys()]) {
      if (stepState.get(stepId)?.status !== 'waiting_approval') {
        pendingApprovals.delete(stepId);
      }
    }
    for (const step of ordered) {
      const st = stepState.get(step.id);
      if (st?.status === 'waiting_approval' && !pendingApprovals.has(step.id)) {
        const recovered =
          checkpointApprovals.get(step.id)
          ?? this.buildFallbackPendingApproval(step, st, inputs, startedAt);
        pendingApprovals.set(step.id, recovered);
      }
    }

    const progress = (): WorkflowRunRecord => ({
      runId,
      workflowId: def.id,
      ...(opts?.projectId !== undefined ? { projectId: opts.projectId } : {}),
      ...(effectiveCallerSessionId !== undefined ? { callerSessionId: effectiveCallerSessionId } : {}),
      ...(effectiveParentRunId !== undefined ? { parentRunId: effectiveParentRunId } : {}),
      status: 'running',
      startedAt,
      results: ordered.map((s) => stepState.get(s.id)!),
      ...(inputs ? { inputs } : {}),
      ...(pendingApprovals.size > 0 ? { pendingApprovals: [...pendingApprovals.values()] } : {}),
    });
    let news = Promise.withResolvers<void>();
    const wake = (): void => {
      news.resolve();
      news = Promise.withResolvers<void>();
    };
    /** What a step waits for has changed. */
    const lookAgain = (): void => {
      this.report(progress());
      wake();
    };
    this.working.set(runId, {
      lookAgain,
      record: progress,
      answer: (step) => {
        pendingApprovals.delete(step.stepId);
        finishStep(step);
        this.persistPendingApprovals(runId, pendingApprovals);
        const run = progress();
        this.noteRun(run);
        wake();
        return run;
      },
    });
    const finishStep = (res: WorkflowStepResult, pendingApproval?: WorkflowPendingApproval): void => {
      if (this.disposed) return;
      stepState.set(res.stepId, res);
      passOn(res);
      this.persistStepState(runId, res, pendingApproval);
      this.reportSoon(runId, progress);
    };

    const launchStep = (step: WorkflowStepDef): void => {
      const task = (async () => {
        const sStart = Date.now();
        const maxAttempts = Math.max(1, Math.min(MAX_RETRY_ATTEMPTS, Math.floor(step.retry?.maxAttempts ?? 1)));
        const baseBackoff = Math.max(0, Math.min(MAX_RETRY_BACKOFF_MS, Math.floor(step.retry?.backoffMs ?? 250)));
        const maxBackoff = Math.max(baseBackoff, Math.min(MAX_RETRY_BACKOFF_MS, Math.floor(step.retry?.maxBackoffMs ?? 10_000)));
        const mult = Math.max(1, Math.min(5, step.retry?.multiplier ?? 2));
        const kind: WorkflowStepKind = step.kind ?? 'prompt';

        let lastError = 'Unknown step failure';
        let attemptsRun = 0;
        let lastNodeId = stepState.get(step.id)?.executedOnNodeId;
        let lastFencingToken = stepState.get(step.id)?.fencingToken;
        let where = stepState.get(step.id)?.where;
        let sessionId = stepState.get(step.id)?.sessionId;
        const begunOn: WorkflowRemoteNodeAssignment | undefined =
          lastNodeId !== undefined && lastFencingToken !== undefined && (stepState.get(step.id)?.attempts ?? 0) > 0
            ? { nodeId: lastNodeId, fencingToken: lastFencingToken }
            : undefined;
        const placementFields = (): Pick<WorkflowStepResult, 'executedOnNodeId' | 'fencingToken' | 'where' | 'sessionId'> => ({
          ...(lastNodeId !== undefined ? { executedOnNodeId: lastNodeId } : {}),
          ...(lastFencingToken !== undefined ? { fencingToken: lastFencingToken } : {}),
          ...(where !== undefined ? { where } : {}),
          ...(sessionId !== undefined ? { sessionId } : {}),
        });
        const skipCancelled = (): void => {
          finishStep({ stepId: step.id, status: 'skipped', attempts: attemptsRun, error: NOT_RUN.cancelled, startedAt: sStart, finishedAt: Date.now(), ...placementFields() });
        };
        // A try that a restart cut off goes on, and those before it count.
        const firstTry = Math.min(maxAttempts, Math.max(1, stepState.get(step.id)?.attempts ?? 0));
        for (let attempt = firstTry; attempt <= maxAttempts; attempt += 1) {
          if (controller.signal.aborted) { skipCancelled(); return; }
          attemptsRun = attempt;
          finishStep({ stepId: step.id, status: 'running', attempts: attempt, startedAt: sStart, ...placementFields() });
          try {
            const interpolatedPrompt = interpolateWorkflowPrompt(step.prompt, inputs);
            const effectiveStep: WorkflowStepDef = interpolatedPrompt !== step.prompt
              ? { ...step, prompt: interpolatedPrompt }
              : step;
            const stepContext: WorkflowStepRunContext = {
              runId,
              workflowId: def.id,
              ...(opts?.projectId !== undefined ? { projectId: opts.projectId } : {}),
              ...(effectiveCallerSessionId !== undefined ? { callerSessionId: effectiveCallerSessionId } : {}),
              ...(effectiveParentRunId !== undefined ? { parentRunId: effectiveParentRunId } : {}),
              ...(effectiveAncestorRunIds.length > 0 ? { ancestorRunIds: effectiveAncestorRunIds } : {}),
              priorOutputs: { ...outputs },
              ...(inputs ? { inputs } : {}),
              signal: controller.signal,
              ...(effectiveStep.timeoutMs !== undefined ? { timeoutMs: effectiveStep.timeoutMs } : {}),
              ...(attempt === firstTry && sessionId !== undefined ? { continueIn: sessionId } : {}),
              onSession: (id) => {
                const sessions = this.stepSessions.get(runId) ?? new Map<string, string>();
                this.stepSessions.set(runId, sessions.set(step.id, id));
                if (sessionId !== id) {
                  sessionId = id;
                  finishStep({ stepId: step.id, status: 'running', attempts: attempt, startedAt: sStart, ...placementFields() });
                }
                this.report(progress());
              },
              onWaiting: (waitsOn) => {
                if (this.noteStepWait(runId, step.id, waitsOn)) lookAgain();
              },
            };
            const frame: WorkflowExecutionFrame = { ...stepFrame, stepId: step.id };
            const localExecute = async (): Promise<string> => {
              if (kind === 'tool') {
                if (!toolRunner) throw new Error(`No toolRunner configured for tool step "${step.id}"`);
                return workflowCallStack.run(frame, () => toolRunner(effectiveStep, stepContext));
              }
              return workflowCallStack.run(frame, () => runner(effectiveStep, { ...outputs }, controller.signal, stepContext));
            };
            const placed = await executePlacedWorkflowStep({
              runId,
              step: effectiveStep,
              priorOutputs: { ...outputs },
              signal: controller.signal,
              context: stepContext,
              localExecute,
              remoteExecutor,
              initialMinFencingToken: lastFencingToken !== undefined ? lastFencingToken + 1 : 1,
              ...(attempt === firstTry && begunOn ? { begunOn } : {}),
              onAssigned: (assigned) => {
                lastNodeId = assigned.executedOnNodeId;
                lastFencingToken = assigned.fencingToken;
                ({ where } = assigned);
                finishStep({ stepId: step.id, status: 'running', attempts: attempt, startedAt: sStart, ...placementFields() });
              },
            });
            lastNodeId = placed.executedOnNodeId;
            lastFencingToken = placed.fencingToken;
            if (this.disposed) return;
            if (controller.signal.aborted) { skipCancelled(); return; }
            finishStep({ stepId: step.id, status: 'done', attempts: attempt, output: placed.output, startedAt: sStart, finishedAt: Date.now(), ...placementFields() });
            return;
          } catch (err) {
            lastError = err instanceof Error ? err.message : String(err);
            if (controller.signal.aborted) { skipCancelled(); return; }
            if (isNotTriedAgain(err)) break;
            if (attempt < maxAttempts) {
              // This try is over: after a restart the next one begins, instead of this one going on.
              sessionId = undefined;
              lastNodeId = undefined;
              finishStep({ stepId: step.id, status: 'running', attempts: attempt + 1, startedAt: sStart, ...placementFields() });
              const delay = Math.min(maxBackoff, Math.round(baseBackoff * Math.pow(mult, attempt - 1)));
              try {
                await sleepFn(delay, controller.signal);
              } catch {
                skipCancelled();
                return;
              }
            }
          }
        }
        finishStep({ stepId: step.id, status: 'failed', attempts: attemptsRun, error: lastError, startedAt: sStart, finishedAt: Date.now(), ...placementFields() });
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

    let internalFailureError: string | undefined;

    const noPlace = `Waits for a free place: ${this.places.count} workflow runs are going, which is as many as can run at once`;
    /** While the run stands in line for one. */
    let place: Promise<void> | undefined;

    try {
      this.setRest(runId, undefined);
      while (pendingSteps.size > 0 || inFlight.size > 0) {
        const { promise: somethingNew } = news;
        let progressed = false;

        for (const stepId of [...pendingSteps]) {
          const step = stepById.get(stepId)!;
          const deps = effDeps.get(stepId)!;
          const allDepsDone = [...deps].every((d) => isTerminal(stepState.get(d)!.status));
          if (!allDepsDone) continue;

          if (controller.signal.aborted) {
            pendingSteps.delete(stepId);
            this.noteStepWait(runId, stepId, undefined);
            finishStep({
              stepId,
              status: 'skipped',
              attempts: 0,
              error: internalFailureError !== undefined ? NOT_RUN.runFailed : NOT_RUN.cancelled,
              finishedAt: Date.now(),
            });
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
            finishStep({ stepId, status: 'skipped', attempts: 0, error: NOT_RUN.failedBefore, finishedAt: Date.now() });
            progressed = true;
            continue;
          }
          if (hasFailedDep && !handlesFailedViaWhen && depPolicy === 'fail') {
            pendingSteps.delete(stepId);
            finishStep({ stepId, status: 'failed', attempts: 0, error: NOT_RUN.failedBefore, finishedAt: Date.now() });
            progressed = true;
            continue;
          }
          if (hasSkippedDep && depPolicy !== 'run') {
            pendingSteps.delete(stepId);
            finishStep({ stepId, status: 'skipped', attempts: 0, error: NOT_RUN.skippedBefore, finishedAt: Date.now() });
            progressed = true;
            continue;
          }

          let isMet = true;
          let problem: string | undefined;
          try {
            if (step.when) isMet = await evaluateCondition(step.when, stepState, controller.signal);
          } catch (err) {
            problem = err instanceof Error ? err.message : String(err);
          }
          if (controller.signal.aborted) {
            // The next round ends it like the others.
            progressed = true;
            continue;
          }
          if (!isMet || problem !== undefined) {
            pendingSteps.delete(stepId);
            finishStep({ stepId, status: problem === undefined ? 'skipped' : 'failed', attempts: 0, error: problem ?? NOT_RUN.condition, finishedAt: Date.now() });
            progressed = true;
            continue;
          }

          // Durable human-in-the-loop pause for approval steps
          if (step.kind === 'approval') {
            pendingSteps.delete(stepId);
            const requestedAt = Date.now();
            try {
              const pendingApproval: WorkflowPendingApproval = {
                stepId: step.id,
                stepName: step.name,
                prompt: withUnseenNamed(interpolateWorkflowPrompt(step.prompt, inputs)),
                ...(step.choices && step.choices.length > 0 ? { choices: [...step.choices] } : {}),
                requestedAt,
              };
              pendingApprovals.set(step.id, pendingApproval);
              finishStep(
                { stepId: step.id, status: 'waiting_approval', attempts: 1, startedAt: requestedAt },
                pendingApproval,
              );
              // Persist pending_approvals_json immediately on mod_workflow_runs so a crash/restart
              // while sibling parallel branches are still running never drops the approval gate.
              this.persistPendingApprovals(runId, pendingApprovals);
              if (!this.disposed) this.noteRun(progress());
            } catch (err) {
              pendingApprovals.delete(step.id);
              const errMsg = err instanceof Error ? err.message : String(err);
              finishStep({
                stepId: step.id,
                status: 'failed',
                attempts: 1,
                error: errMsg,
                startedAt: requestedAt,
                finishedAt: Date.now(),
              });
              const handledByDownstream = ordered.some(
                (s) => s.when?.op === 'failed' && s.when.stepId === step.id,
              );
              if (!handledByDownstream && inFlight.size > 0) {
                internalFailureError = errMsg;
                if (!controller.signal.aborted) controller.abort(err);
              }
            }
            progressed = true;
            continue;
          }

          if (inFlight.size < maxConcurrency) {
            place ??= this.waitForPlace(runId, effectiveAncestorRunIds, controller.signal)?.finally(() => { place = undefined; });
            if (place) {
              if (this.noteStepWait(runId, stepId, noPlace)) this.report(progress());
              continue;
            }
            this.noteStepWait(runId, stepId, undefined);
            pendingSteps.delete(stepId);
            launchStep(step);
            progressed = true;
          }
        }

        if (inFlight.size > 0 || place) {
          const waits = [...inFlight.keys()].map((id) => this.stepWaits.get(runId)?.get(id));
          const waitsOn = waits.includes(undefined) ? undefined : waits[0] ?? noPlace;
          if (waitsOn !== undefined && !place) this.leavePlace(runId);
          this.setRest(runId, waitsOn);
          await Promise.race([...inFlight.values(), ...(place ? [place] : []), somethingNew]);
        } else if (!progressed && pendingSteps.size > 0) {
          const hasWaitingApproval =
            pendingApprovals.size > 0
            || ordered.some((s) => stepState.get(s.id)?.status === 'waiting_approval');
          if (hasWaitingApproval) {
            // Remaining pending steps are gated on one or more human approval steps — pause durably
            break;
          }
          // Deadlock safety guard (unreachable for valid DAGs)
          for (const rem of pendingSteps) {
            finishStep({ stepId: rem, status: 'failed', attempts: 0, error: 'Unresolvable step dependencies', finishedAt: Date.now() });
          }
          pendingSteps.clear();
        }
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      internalFailureError = errMsg;
      if (!controller.signal.aborted) {
        controller.abort(err);
      }
      if (inFlight.size > 0) {
        await Promise.allSettled([...inFlight.values()]);
      }
      const failTs = Date.now();
      for (const step of ordered) {
        const cur = stepState.get(step.id);
        if (cur && (cur.status === 'pending' || cur.status === 'running')) {
          finishStep({
            ...cur,
            status: 'failed',
            error: errMsg,
            finishedAt: failTs,
          });
        } else if (cur && cur.status === 'waiting_approval') {
          finishStep({
            ...cur,
            status: 'skipped',
            error: NOT_RUN.runFailed,
            finishedAt: failTs,
          });
        }
      }
      pendingApprovals.clear();
    } finally {
      if (this.activeControllers.get(runId) === controller) {
        this.activeControllers.delete(runId);
      }
      this.working.delete(runId);
      this.leavePlace(runId);
      if (opts?.signal) opts.signal.removeEventListener('abort', onExternalAbort);
      for (const cleanupParent of parentSignalCleanups) {
        cleanupParent();
      }
    }

    if (internalFailureError !== undefined) {
      const failTs = Date.now();
      for (const step of ordered) {
        const cur = stepState.get(step.id);
        if (cur && (cur.status === 'waiting_approval' || cur.status === 'pending' || cur.status === 'running')) {
          finishStep({
            ...cur,
            status: 'skipped',
            error: NOT_RUN.runFailed,
            finishedAt: failTs,
          });
        }
      }
      pendingApprovals.clear();
    } else if (controller.signal.aborted) {
      const cancelTs = Date.now();
      for (const step of ordered) {
        const cur = stepState.get(step.id);
        if (cur && (cur.status === 'waiting_approval' || cur.status === 'pending')) {
          finishStep({
            ...cur,
            status: 'skipped',
            error: NOT_RUN.cancelled,
            finishedAt: cancelTs,
          });
        }
      }
      pendingApprovals.clear();
    } else {
      for (const step of ordered) {
        const cur = stepState.get(step.id);
        if (cur?.status === 'waiting_approval' && !pendingApprovals.has(step.id)) {
          pendingApprovals.set(step.id, this.buildFallbackPendingApproval(step, cur, inputs, startedAt));
        }
      }
    }

    const finalResults = ordered.map((s) => stepState.get(s.id)!);
    const anyFailed = internalFailureError !== undefined || finalResults.some((r) => r.status === 'failed');
    const waitingApprovals = [...pendingApprovals.values()];
    const hasWaitingApproval = waitingApprovals.length > 0 || finalResults.some((r) => r.status === 'waiting_approval');
    const finalStatus: WorkflowRunStatus = internalFailureError !== undefined
      ? 'failed'
      : controller.signal.aborted
        ? 'cancelled'
        : hasWaitingApproval
          ? 'waiting_approval'
          : anyFailed
            ? 'failed'
            : 'completed';

    const record: WorkflowRunRecord = {
      runId,
      workflowId: def.id,
      ...(opts?.projectId !== undefined ? { projectId: opts.projectId } : {}),
      ...(effectiveCallerSessionId !== undefined ? { callerSessionId: effectiveCallerSessionId } : {}),
      ...(effectiveParentRunId !== undefined ? { parentRunId: effectiveParentRunId } : {}),
      status: finalStatus,
      startedAt,
      ...(finalStatus === 'waiting_approval' ? {} : { finishedAt: Date.now() }),
      results: finalResults,
      ...(inputs ? { inputs } : {}),
      ...(waitingApprovals.length > 0 ? { pendingApprovals: waitingApprovals } : {}),
    };
    if (!this.disposed) {
      this.persistRunHeader(record, finalStatus === 'waiting_approval', maxConcurrency);
      this.setRest(runId, finalStatus === 'waiting_approval' ? waitsForAnswer(def.name) : undefined);
      this.noteRun(record);
    }
    return record;
  }

  /** Settles when a run is over, however often it waits for an answer until then; with nothing when the engine stops. */
  private untilOver(runId: string): Promise<WorkflowRunRecord | null> {
    const run = this.getRunDetail(runId);
    if (!run || isTerminalWorkflowRunStatus(run.status)) return Promise.resolve(run);
    const end = this.ends.get(runId) ?? Promise.withResolvers<WorkflowRunRecord | null>();
    this.ends.set(runId, end);
    return end.promise;
  }

  private setAwaited(runId: string, isAwaited: boolean): void {
    if (!this.disposed) this.db?.query('UPDATE mod_workflow_runs SET awaited = ? WHERE run_id = ?').run(isAwaited ? 1 : 0, runId);
  }

  /**
   * For a step or session that goes on with what comes of a workflow: settles when the run is over. `signal` stops the run
   * too, unless the caller is only interrupted: then the call stays open, as it does over a restart, and the caller gets
   * the same run when it makes the call again.
   */
  async call(
    workflowId: string,
    runner: WorkflowStepRunner,
    { signal, isInterrupted, ...opts }: WorkflowRunOptions & { readonly isInterrupted?: (() => boolean) | undefined } = {},
  ): Promise<{ readonly run: WorkflowRunRecord; readonly isOpen: boolean; readonly wasOver: boolean }> {
    const earlier = this.openCall(workflowId, opts);
    const { runId } = earlier ?? this.start(workflowId, runner, opts);
    this.setAwaited(runId, true);
    const caller = this.callingStep(this.lookupRunLineageNode(runId)?.parentRunId, opts.callerSessionId);
    this.calls.set(runId, { step: caller, sessionId: opts.callerSessionId });
    this.lookAtCaller(caller);
    const wasOver = earlier !== undefined && isTerminalWorkflowRunStatus(earlier.status);
    if (earlier && !wasOver) this.report(earlier);
    const interrupted = Promise.withResolvers<'interrupted'>();
    const onAbort = (): void => {
      if (isInterrupted?.()) interrupted.resolve('interrupted');
      else this.cancelRun(runId);
    };
    if (signal?.aborted) onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const ended = await Promise.race([this.untilOver(runId), interrupted.promise]);
      const run = ended === 'interrupted' ? this.getRunDetail(runId) : ended;
      if (!run) throw new Error('The workflows were switched off. The run goes on when they are switched on again.');
      if (ended !== 'interrupted') this.setAwaited(runId, false);
      return { run, isOpen: ended === 'interrupted', wasOver };
    } finally {
      signal?.removeEventListener('abort', onAbort);
      this.calls.delete(runId);
      this.lookAtCaller(caller);
    }
  }

  private callingStep(parentRunId: string | undefined, sessionId: string | undefined): CallingStep | undefined {
    if (parentRunId === undefined) return undefined;
    const frame = workflowCallStack.getStore();
    const stepId = [...(this.stepSessions.get(parentRunId) ?? [])].find(([, worksIn]) => worksIn === sessionId)?.[0]
      ?? (frame?.runId === parentRunId ? frame.stepId : undefined);
    return stepId === undefined ? undefined : { runId: parentRunId, stepId };
  }

  /** The run of a call that was cut off, when the same step or session makes it again. */
  private openCall(workflowId: string, { parentRunId, callerSessionId, inputs }: WorkflowRunOptions): WorkflowRunRecord | undefined {
    const parent = parentRunId ?? (callerSessionId === undefined ? workflowCallStack.getStore()?.runId : undefined);
    const caller = parent ?? callerSessionId;
    if (caller === undefined || this.disposed) return undefined;
    const wanted = inputsInOrder(inputs);
    const found = this.db?.query<{ run_id: string; context_json: string }, [string, string]>(`
      SELECT run_id, context_json FROM mod_workflow_runs INDEXED BY idx_workflow_runs_awaited
      WHERE awaited = 1 AND workflow_id = ? AND ${parent === undefined ? 'caller_session_id' : 'parent_run_id'} = ? ORDER BY started_at, rowid
    `).all(workflowId, caller)
      .find((run) => !this.calls.has(run.run_id) && inputsInOrder(safeParseJsonValue(run.context_json, {})) === wanted);
    const run = found && this.getRunDetail(found.run_id);
    if (run?.status === 'waiting_approval') {
      this.setRest(run.runId, waitsForAnswer(this.resolveRunDefinitionBestEffort(run.runId, workflowId)?.name ?? workflowId));
    }
    return run ?? undefined;
  }

  /** The calls that were cut off and not made again, of one session or of all. */
  openCalls(sessionId?: string): readonly OpenWorkflowCall[] {
    if (this.disposed) return [];
    const found = this.db?.query<{ run_id: string; caller_session_id: string; status: string }, string[]>(`
      SELECT run_id, caller_session_id, status FROM mod_workflow_runs
      WHERE awaited = 1 AND caller_session_id ${sessionId === undefined ? 'IS NOT NULL' : '= ?'}
    `).all(...(sessionId === undefined ? [] : [sessionId])) ?? [];
    return found.filter((run) => !this.calls.has(run.run_id)).map((run) => ({
      runId: run.run_id,
      sessionId: run.caller_session_id,
      isOver: isTerminalWorkflowRunStatus(run.status as WorkflowRunStatus),
      forAgent: CALL_AGAIN,
    }));
  }

  /** Nobody makes this call again: its run goes on for itself. */
  forgetCall(runId: string): void {
    this.setAwaited(runId, false);
  }

  /** Settles when the run is over or first waits for an answer. */
  async run(
    workflowId: string,
    runner: WorkflowStepRunner,
    opts?: WorkflowRunOptions,
  ): Promise<WorkflowRunRecord> {
    const prep = this.prepareRun(workflowId, opts);
    const execPromise = this.executeDag(
      prep.def,
      prep.ordered,
      prep.runId,
      prep.startedAt,
      prep.initialState,
      new Map<string, WorkflowPendingApproval>(),
      runner,
      { ...opts, maxConcurrency: prep.maxConcurrency },
      prep.frame,
    );
    this.activeRunPromises.set(prep.runId, execPromise);
    try {
      return await execPromise;
    } finally {
      if (this.activeRunPromises.get(prep.runId) === execPromise) {
        this.activeRunPromises.delete(prep.runId);
      }
    }
  }

  /**
   * Non-blocking workflow launch: persists initial run state immediately and executes the DAG asynchronously.
   */
  start(
    workflowId: string,
    runner: WorkflowStepRunner,
    opts?: WorkflowRunOptions,
  ): WorkflowStartResult {
    const prep = this.prepareRun(workflowId, opts);
    const execPromise = this.executeDag(
      prep.def,
      prep.ordered,
      prep.runId,
      prep.startedAt,
      prep.initialState,
      new Map<string, WorkflowPendingApproval>(),
      runner,
      { ...opts, maxConcurrency: prep.maxConcurrency },
      prep.frame,
    );
    const tracked = execPromise.finally(() => {
      if (this.activeRunPromises.get(prep.runId) === tracked) {
        this.activeRunPromises.delete(prep.runId);
      }
    });
    this.activeRunPromises.set(prep.runId, tracked);
    void tracked.catch(() => {});
    return {
      runId: prep.runId,
      workflowId: prep.def.id,
      ...(opts?.projectId !== undefined ? { projectId: opts.projectId } : {}),
      status: 'running',
    };
  }

  /**
   * Resume a durably paused `'waiting_approval'` workflow run after an operator approves or rejects a step, and wait until it
   * ends or pauses again.
   */
  async approveStep(
    input: WorkflowApproveStepInput,
    runner: WorkflowStepRunner,
    opts?: WorkflowRunOptions,
  ): Promise<WorkflowRunRecord> {
    return this.decideStep(input, runner, opts).over;
  }

  /** The same without the wait: throws when the answer doesn't fit, and gives the run as it goes on. */
  decideStep(
    input: WorkflowApproveStepInput,
    runner: WorkflowStepRunner,
    opts?: WorkflowRunOptions,
  ): { readonly run: WorkflowRunRecord; readonly over: Promise<WorkflowRunRecord> } {
    if (this.disposed) throw new Error(SWITCHED_OFF);
    const working = this.working.get(input.runId);
    if (!working) this.loadFromDb();
    const existing = working?.record() ?? this.getRunDetail(input.runId);
    if (!existing) throw new Error(`Workflow run not found: ${input.runId}`);
    const status = working && this.activeControllers.get(input.runId)?.signal.aborted ? 'cancelled' : existing.status;
    if (status !== 'waiting_approval' && status !== 'interrupted' && !(working && status === 'running')) {
      throw new Error(`Workflow run "${input.runId}" is not waiting for approval (status: ${status})`);
    }
    const def = this.resolveRunDefinition(existing.runId, existing.workflowId);
    if (!def) throw this.noWorkflow(existing.workflowId);
    const ordered = sortWorkflowSteps(def.steps);

    const stepState = new Map<string, WorkflowStepResult>();
    for (const s of ordered) {
      const prior = existing.results.find((r) => r.stepId === s.id);
      stepState.set(s.id, prior ?? { stepId: s.id, status: 'pending', attempts: 0 });
    }
    const targetStep = stepState.get(input.stepId);
    if (!targetStep || targetStep.status !== 'waiting_approval') {
      throw new Error(`Step "${input.stepId}" is not awaiting approval on run "${input.runId}"`);
    }

    const stepDef = ordered.find((s) => s.id === input.stepId);
    const declaredChoices = stepDef?.choices?.filter((c) => c.trim().length > 0);
    const decidedAt = Date.now();
    const choice = input.choice?.trim();
    const note = input.note?.trim();
    if (declaredChoices && declaredChoices.length > 0) {
      if (input.decision === 'approve') {
        if (!choice || !declaredChoices.includes(choice)) {
          throw new Error(
            `Invalid choice ${choice ? `"${choice}"` : '(empty)'} for approval step "${input.stepId}"; allowed choices: ${declaredChoices.join(', ')}`,
          );
        }
      } else if (choice && !declaredChoices.includes(choice)) {
        throw new Error(
          `Invalid choice "${choice}" for approval step "${input.stepId}"; allowed choices: ${declaredChoices.join(', ')}`,
        );
      }
    }
    const approvalDecision: WorkflowStepApprovalDecision = {
      decision: input.decision,
      ...(choice ? { choice } : {}),
      ...(note ? { note } : {}),
      decidedAt,
    };

    const resolvedStep: WorkflowStepResult = input.decision === 'approve'
      ? {
          stepId: input.stepId,
          status: 'done',
          attempts: Math.max(1, targetStep.attempts),
          output: choice || note || 'approved',
          approval: approvalDecision,
          ...(targetStep.startedAt !== undefined ? { startedAt: targetStep.startedAt } : {}),
          finishedAt: decidedAt,
        }
      : {
          stepId: input.stepId,
          status: 'failed',
          attempts: Math.max(1, targetStep.attempts),
          error: note ? `Approval rejected: ${note}` : 'Approval rejected',
          approval: approvalDecision,
          ...(targetStep.startedAt !== undefined ? { startedAt: targetStep.startedAt } : {}),
          finishedAt: decidedAt,
        };

    if (working) {
      const run = working.answer(resolvedStep);
      return { run, over: this.activeRunPromises.get(input.runId) ?? Promise.resolve(run) };
    }
    if (status === 'interrupted') {
      // A restart cut it off. It finds the answer when it goes on.
      const { pendingApprovals: asked = [], ...rest } = existing;
      const stillAsked = asked.filter(({ stepId }) => stepId !== input.stepId);
      const run: WorkflowRunRecord = {
        ...rest,
        results: existing.results.map((r) => (r.stepId === input.stepId ? resolvedStep : r)),
        ...(stillAsked.length > 0 ? { pendingApprovals: stillAsked } : {}),
      };
      this.persistStepState(input.runId, resolvedStep);
      this.persistPendingApprovals(input.runId, new Map(stillAsked.map((each) => [each.stepId, each])));
      this.noteRun(run);
      return { run, over: Promise.resolve(run) };
    }

    const effectiveCallerSessionId = opts?.callerSessionId ?? existing.callerSessionId;
    const effectiveParentRunId = opts?.parentRunId ?? existing.parentRunId;
    const frame = this.assertExecutionAllowed(existing.workflowId, {
      callerSessionId: effectiveCallerSessionId,
      parentRunId: effectiveParentRunId,
      selfRunId: existing.runId,
    });

    stepState.set(input.stepId, resolvedStep);
    this.persistStepState(input.runId, resolvedStep);

    const pendingApprovals = new Map<string, WorkflowPendingApproval>();
    const reconciledRemaining = this.reconcilePendingApprovals(
      existing.runId,
      existing.workflowId,
      ordered.map((s) => stepState.get(s.id)!),
      existing.pendingApprovals,
      opts?.inputs ?? existing.inputs,
      existing.startedAt,
    );
    for (const pa of reconciledRemaining) {
      if (pa.stepId !== input.stepId) pendingApprovals.set(pa.stepId, pa);
    }

    const runRow = this.db?.query<{ max_concurrency: number | null }, [string]>(
      'SELECT max_concurrency FROM mod_workflow_runs WHERE run_id = ?',
    ).get(input.runId);
    const mergedInputs = opts?.inputs ?? existing.inputs;
    const mergedOpts: WorkflowRunOptions = {
      ...opts,
      ...(existing.projectId !== undefined ? { projectId: opts?.projectId ?? existing.projectId } : {}),
      ...(effectiveCallerSessionId !== undefined ? { callerSessionId: effectiveCallerSessionId } : {}),
      ...(effectiveParentRunId !== undefined ? { parentRunId: effectiveParentRunId } : {}),
      ...(mergedInputs !== undefined ? { inputs: mergedInputs } : {}),
      ...(runRow?.max_concurrency ? { maxConcurrency: opts?.maxConcurrency ?? runRow.max_concurrency } : {}),
    };

    const resumingRecord: WorkflowRunRecord = {
      runId: existing.runId,
      workflowId: existing.workflowId,
      ...(mergedOpts.projectId !== undefined ? { projectId: mergedOpts.projectId } : {}),
      ...(mergedOpts.callerSessionId !== undefined ? { callerSessionId: mergedOpts.callerSessionId } : {}),
      ...(mergedOpts.parentRunId !== undefined ? { parentRunId: mergedOpts.parentRunId } : {}),
      status: 'running',
      startedAt: existing.startedAt,
      results: ordered.map((s) => stepState.get(s.id)!),
      ...(mergedInputs ? { inputs: mergedInputs } : {}),
      ...(pendingApprovals.size > 0 ? { pendingApprovals: [...pendingApprovals.values()] } : {}),
    };
    this.persistRunHeader(resumingRecord, true, mergedOpts.maxConcurrency);
    this.noteRun(resumingRecord);

    const execPromise = this.executeDag(
      def,
      ordered,
      existing.runId,
      existing.startedAt,
      stepState,
      pendingApprovals,
      runner,
      mergedOpts,
      frame,
    );
    const over = execPromise.finally(() => {
      if (this.activeRunPromises.get(existing.runId) === over) {
        this.activeRunPromises.delete(existing.runId);
      }
    });
    this.activeRunPromises.set(existing.runId, over);
    return { run: resumingRecord, over };
  }

  /**
   * Resume a single interrupted run from its persisted step checkpoints.
   */
  async resumeRun(
    runId: string,
    runner: WorkflowStepRunner,
    opts?: WorkflowRunOptions,
  ): Promise<WorkflowRunRecord> {
    if (this.disposed) throw new Error(SWITCHED_OFF);
    if (this.activeRunPromises.has(runId) || this.activeControllers.has(runId)) {
      throw new Error(`Workflow run "${runId}" is already executing`);
    }
    this.loadFromDb();
    const existing = this.getRunDetail(runId);
    if (!existing) throw new Error(`Workflow run not found: ${runId}`);
    if (existing.status !== 'interrupted') {
      throw new Error(`Workflow run "${runId}" is not interrupted (status: ${existing.status})`);
    }
    const effectiveCallerSessionId = opts?.callerSessionId ?? existing.callerSessionId;
    const effectiveParentRunId = opts?.parentRunId ?? existing.parentRunId;
    const frame = this.assertExecutionAllowed(existing.workflowId, {
      callerSessionId: effectiveCallerSessionId,
      parentRunId: effectiveParentRunId,
      selfRunId: existing.runId,
    });
    const def = this.resolveRunDefinition(existing.runId, existing.workflowId);
    if (!def) throw this.noWorkflow(existing.workflowId);
    const ordered = sortWorkflowSteps(def.steps);

    const stepState = new Map<string, WorkflowStepResult>();
    for (const s of ordered) {
      const prior = existing.results.find((r) => r.stepId === s.id);
      if (prior && prior.status !== 'running') {
        stepState.set(s.id, prior);
      } else {
        const reset: WorkflowStepResult = {
          stepId: s.id,
          status: 'pending',
          attempts: prior?.attempts ?? 0,
          ...(prior?.executedOnNodeId !== undefined ? { executedOnNodeId: prior.executedOnNodeId } : {}),
          ...(prior?.fencingToken !== undefined ? { fencingToken: prior.fencingToken } : {}),
          ...(prior?.where !== undefined ? { where: prior.where } : {}),
          ...(prior?.sessionId !== undefined ? { sessionId: prior.sessionId } : {}),
        };
        stepState.set(s.id, reset);
        this.persistStepState(runId, reset);
      }
    }

    const runRow = this.db?.query<{ max_concurrency: number | null }, [string]>(
      'SELECT max_concurrency FROM mod_workflow_runs WHERE run_id = ?',
    ).get(runId);
    const resumeInputs = opts?.inputs ?? existing.inputs;
    const mergedOpts: WorkflowRunOptions = {
      ...opts,
      ...(existing.projectId !== undefined ? { projectId: opts?.projectId ?? existing.projectId } : {}),
      ...(effectiveCallerSessionId !== undefined ? { callerSessionId: effectiveCallerSessionId } : {}),
      ...(effectiveParentRunId !== undefined ? { parentRunId: effectiveParentRunId } : {}),
      ...(resumeInputs !== undefined ? { inputs: resumeInputs } : {}),
      ...(runRow?.max_concurrency ? { maxConcurrency: opts?.maxConcurrency ?? runRow.max_concurrency } : {}),
    };

    const pendingApprovals = new Map<string, WorkflowPendingApproval>();
    const reconciledPending = this.reconcilePendingApprovals(
      existing.runId,
      existing.workflowId,
      ordered.map((s) => stepState.get(s.id)!),
      existing.pendingApprovals,
      resumeInputs,
      existing.startedAt,
    );
    for (const pa of reconciledPending) {
      pendingApprovals.set(pa.stepId, pa);
    }

    const resumingRecord: WorkflowRunRecord = {
      runId: existing.runId,
      workflowId: existing.workflowId,
      ...(mergedOpts.projectId !== undefined ? { projectId: mergedOpts.projectId } : {}),
      ...(mergedOpts.callerSessionId !== undefined ? { callerSessionId: mergedOpts.callerSessionId } : {}),
      ...(mergedOpts.parentRunId !== undefined ? { parentRunId: mergedOpts.parentRunId } : {}),
      status: 'running',
      startedAt: existing.startedAt,
      results: ordered.map((s) => stepState.get(s.id)!),
      ...(resumeInputs ? { inputs: resumeInputs } : {}),
      ...(pendingApprovals.size > 0 ? { pendingApprovals: [...pendingApprovals.values()] } : {}),
    };
    this.persistRunHeader(resumingRecord, true, mergedOpts.maxConcurrency);
    this.noteRun(resumingRecord);

    const execPromise = this.executeDag(
      def,
      ordered,
      existing.runId,
      existing.startedAt,
      stepState,
      pendingApprovals,
      runner,
      mergedOpts,
      frame,
    );
    this.activeRunPromises.set(existing.runId, execPromise);
    try {
      return await execPromise;
    } finally {
      if (this.activeRunPromises.get(existing.runId) === execPromise) {
        this.activeRunPromises.delete(existing.runId);
      }
    }
  }

  private markInterruptedRunFailed(runId: string, errMsg: string): void {
    if (this.disposed) return;
    const now = Date.now();
    if (this.db) {
      try {
        this.db.transaction(() => {
          const row = this.db!.query<{ status: string }, [string]>('SELECT status FROM mod_workflow_runs WHERE run_id = ?').get(runId);
          if (!row || (row.status !== 'interrupted' && row.status !== 'running')) {
            return;
          }
          for (const r of this.loadRunSteps(runId)) {
            if (r.status === 'pending' || r.status === 'running' || r.status === 'waiting_approval') {
              this.persistStepState(runId, { ...r, status: 'failed', error: r.error ?? errMsg, finishedAt: now });
            }
          }
          this.db!.query(
            "UPDATE mod_workflow_step_runs SET status = 'failed', error = COALESCE(error, ?), finished_at = COALESCE(finished_at, ?) WHERE run_id = ? AND status IN ('pending', 'running', 'waiting_approval')",
          ).run(errMsg, now, runId);
          const staleCheckpoints = this.db!.query<
            { step_id: string; output_json: string | null },
            [string]
          >(
            "SELECT step_id, output_json FROM mod_workflow_step_checkpoints WHERE run_id = ? AND status IN ('pending', 'running', 'waiting_approval')",
          ).all(runId);
          for (const cp of staleCheckpoints) {
            const payload = safeParseJsonValue<StepCheckpointPayload | null>(cp.output_json, null);
            const cleaned: StepCheckpointPayload = {
              ...(payload?.attempts !== undefined ? { attempts: payload.attempts } : {}),
              ...(payload?.output !== undefined ? { output: payload.output } : {}),
              error: payload?.error ?? errMsg,
              ...(payload?.approval ? { approval: payload.approval } : {}),
            };
            this.db!.query(
              "UPDATE mod_workflow_step_checkpoints SET status = 'failed', output_json = ?, updated_at = ? WHERE run_id = ? AND step_id = ?",
            ).run(JSON.stringify(cleaned), now, runId, cp.step_id);
          }
          this.db!.query(
            "UPDATE mod_workflow_runs SET status = 'failed', finished_at = ?, pending_approvals_json = NULL WHERE run_id = ? AND status IN ('interrupted', 'running')",
          ).run(now, runId);
        }).immediate();
      } catch {
        // Ignore DB error if closed during teardown
      }
    }
    const failed = this.getRunDetail(runId);
    if (failed?.status === 'failed') this.report(failed);
    const existingIdx = this.runs.findIndex((r) => r.runId === runId);
    if (existingIdx >= 0) {
      const existing = this.runs[existingIdx]!;
      if (existing.status !== 'interrupted' && existing.status !== 'running') {
        return;
      }
      const updatedResults = existing.results.map((r) =>
        r.status === 'pending' || r.status === 'running' || r.status === 'waiting_approval'
          ? { ...r, status: 'failed' as const, error: r.error ?? errMsg, finishedAt: now }
          : r,
      );
      const { pendingApprovals: _dropped, ...rest } = existing;
      this.runs[existingIdx] = {
        ...rest,
        status: 'failed',
        finishedAt: now,
        results: updatedResults,
      };
    }
  }

  /** The tools the steps of a run still need. */
  private toolsAhead(run: WorkflowRunRecord): string[] {
    const over = new Set(run.results.filter((r) => r.status === 'done' || r.status === 'failed' || r.status === 'skipped').map((r) => r.stepId));
    const steps = this.resolveRunDefinitionBestEffort(run.runId, run.workflowId)?.steps ?? [];
    return steps.flatMap((s) => (s.kind === 'tool' && s.toolName && !over.has(s.id) ? [s.toolName] : []));
  }

  private interruptedRunIds(): string[] {
    if (!this.db) return this.runs.filter((r) => r.status === 'interrupted').map((r) => r.runId);
    return this.db.query<{ run_id: string }, []>(
      "SELECT run_id FROM mod_workflow_runs WHERE status = 'interrupted' ORDER BY started_at ASC, rowid ASC",
    ).all().map((r) => r.run_id);
  }

  /** Whether a step goes on by itself in this session, whose reply a restart cut off. */
  goesOnIn(sessionId: string): boolean {
    if (this.disposed) return false;
    return this.interruptedRunIds().some((runId) => (
      this.getRunDetail(runId, false)?.results.some((step) => step.status === 'pending' && step.sessionId === sessionId)
    ));
  }

  /**
   * Resume all interrupted runs side by side, each from the first unfinished DAG frontier using persisted checkpoints.
   * `ready` settles once the tools a run still needs are there.
   */
  async resumeInterruptedRuns(
    runner: WorkflowStepRunner,
    opts?: WorkflowRunOptions,
    ready?: (toolNames: readonly string[]) => Promise<void>,
  ): Promise<WorkflowRunRecord[]> {
    if (this.disposed) return [];
    this.loadFromDb();
    if (this.db) {
      const { db } = this;
      onceAfterImport(db, 'workflows', () => {
        for (const runId of this.interruptedRunIds()) this.markInterruptedRunFailed(runId, AT_WORK_IN_BACKUP);
        db.query('UPDATE mod_workflow_runs SET awaited = 0 WHERE awaited = 1').run();
      });
    }
    const interruptedIds = this.interruptedRunIds();

    const resumeOne = async (runId: string): Promise<WorkflowRunRecord | null> => {
      if (ready) {
        const waiting = this.getRunDetail(runId);
        if (waiting) await ready(this.toolsAhead(waiting));
      }
      if (this.disposed) return null;
      if (this.activeRunPromises.has(runId) || this.activeControllers.has(runId)) return null;
      // It may have been cancelled in the meantime
      if (this.getRunDetail(runId)?.status !== 'interrupted') return null;
      try {
        return await this.resumeRun(runId, runner, opts);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        this.markInterruptedRunFailed(runId, errMsg);
        return null;
      }
    };
    return (await Promise.all(interruptedIds.map(resumeOne))).filter((r) => r !== null);
  }
}

export interface WorkflowsModuleOptions {
  readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
  readonly toolRunner?: WorkflowToolRunner | undefined;
  readonly onReady?: ((engine: WorkflowEngine | null) => void) | undefined;
  readonly autoResumeInterrupted?: boolean | undefined;
  /** Settles once these tools can be called; an interrupted run waits for it before it goes on. */
  readonly whenToolsReady?: ((toolNames: readonly string[]) => Promise<void>) | undefined;
  readonly resolveParentRunId?: ((sessionId: string) => string | undefined) | undefined;
  readonly writeLarge?: WorkflowEngineOptions['writeLarge'];
  readonly resolveProject?: ProjectResolver | undefined;
  /** The time zone of the user's profile, if it has one. */
  readonly getTimeZone?: (() => string | undefined) | undefined;
  /** An agent gets to read what the steps of a run said. */
  readonly onRunRead?: ((sessionId: string, runId: string, text: string) => void) | undefined;
  /** What can start a workflow besides the workflows themselves. */
  readonly starters?: (() => readonly WorkflowStarter[]) | undefined;
  /** Whether the reply of a session is stopped only for a message or a pause, and goes on after it. */
  readonly isInterrupted?: ((sessionId: string) => boolean) | undefined;
  /** Waits for a workflow that the reply of a session called. The steps need the places that replies have. */
  readonly whileOthersWork?: (<T>(sessionId: string, wait: () => Promise<T>) => Promise<T>) | undefined;
  /** GoodVibes ends, and with it what a step was doing. */
  readonly isEnding?: (() => boolean) | undefined;
}

const CALL_AGAIN = 'The workflow goes on by itself, but you no longer wait for it. Call workflows_run again with the same workflow and inputs: that waits for this run and does not start another.';
const WAS_OVER = 'This is the run you had called before. It has ended in the meantime. The next call starts a new one.';

/** Runs the agent gets at a time. */
const AGENT_RUNS = 20;
/** So much the agent gets to read at a time of what the steps wrote. */
const STEPS_CHARS = 16_000;

/** Why the steps of a run failed that did, for a list of runs. */
function failedStepsText(run: WorkflowRunRecord, mostChars: number): string {
  const failed = run.results.flatMap((r) => (r.status === 'failed' && r.error ? [{ id: r.stepId, error: r.error }] : []));
  const each = Math.max(400, Math.floor(mostChars / failed.length));
  return failed.map((step) => `Step "${step.id}" failed: ${withoutMiddle(step.error, each)}`).join('\n');
}

/** How long each text may be when they get so many characters together, and what the short ones leave goes to the long ones. */
function charsForEach(texts: readonly string[], mostChars: number): number {
  let left = mostChars;
  for (const [at, { length }] of texts.toSorted((a, b) => a.length - b.length).entries()) {
    const each = left / (texts.length - at);
    if (length > each) return Math.max(200, Math.floor(each));
    left -= length;
  }
  return mostChars;
}

const wroteOf = ({ output, error }: WorkflowStepResult): string => [error, output].filter((part) => part?.trim()).join('\n\n');

/** What the agent gets to read of the steps of a run: what each of them wrote, and how to read on where it is long. */
function stepsText({ runId, results }: WorkflowRunRecord): string {
  const texts = results.map(wroteOf);
  const each = charsForEach(texts, STEPS_CHARS);
  return results.map(({ stepId, status }, at) => {
    const text = texts[at]!;
    const rest = `workflows_list with run "${runId}" and step "${stepId}"`;
    if (!text) return `Step "${stepId}": ${status}`;
    // What went wrong stands at the end of a long text as often as at its beginning.
    if (status === 'failed') return `Step "${stepId}" failed: ${withoutMiddle(text, each)}${text.length > each ? `\n[All of it: ${rest}.]` : ''}`;
    if (status === 'skipped') return `Step "${stepId}" was skipped: ${text}`;
    return `Step "${stepId}" ${status === 'done' ? 'wrote' : status}:\n${textPiece(text, 0, each, (next) => `Go on: ${rest}, offset ${next}.`)}`;
  }).join('\n');
}

export function createWorkflowsModule(
  engineOrDb?: WorkflowEngine | Database,
  defaultRunner: WorkflowStepRunner = async (step) => `Completed: ${step.name}`,
  options?: WorkflowsModuleOptions,
): GoodVibesModule {
  let engine: WorkflowEngine | undefined = engineOrDb instanceof WorkflowEngine ? engineOrDb : undefined;
  const db = engineOrDb && !(engineOrDb instanceof WorkflowEngine) ? engineOrDb : undefined;
  let disposed = false;
  let generation = 0;
  const chats = chatsOf({ isNonOwnerSession: options?.isNonOwnerSession }, 'your workflows');
  const getEngine = (): WorkflowEngine => {
    engine ??= new WorkflowEngine(db, {
      toolRunner: options?.toolRunner,
      resolveParentRunId: options?.resolveParentRunId,
      writeLarge: options?.writeLarge,
    });
    return engine;
  };
  return defineModule({
    manifest: {
      id: 'mod-workflows',
      name: 'DAG Workflows',
      version: '4.7.1',
      kind: 'tool-pack',
      description: 'SQLite-persisted resumable parallel DAG workflows with prompt/tool/approval steps, step checkpoints, conditional branching, file-conflict serialization, and per-step retries',
      capabilities: [
        'workflows.define',
        'workflows.delete',
        'workflows.usedBy',
        'workflows.list',
        'workflows.run',
        'workflows.start',
        'workflows.approveStep',
        'workflows.runs',
        'workflows.runDetail',
        'workflows.cancel',
        'workflows.executeStep',
      ],
    },
    setup(ctx) {
      disposed = false;
      generation += 1;
      const gen = generation;
      ctx.getStorageNamespace?.()?.registerOwnedTables(MOD_WORKFLOWS_OWNED_TABLES);
      const eng = getEngine();
      const assertActive = (): WorkflowEngine => {
        if (disposed || gen !== generation || !engine || eng.isDisposed) {
          throw new Error(SWITCHED_OFF);
        }
        return eng;
      };
      /** The project all steps of a run work in: the one asked for, the workflow's own, or where it is started. */
      const projectForRun = (workflowId: string, asked: string | undefined, from: StartedFrom | undefined): string | undefined =>
        projectAskedOrFrom(options?.resolveProject, asked ?? eng.projectOf(workflowId), from);
      eng.onRunChanged = (sessionId, run) => ctx.publishEvent?.({ type: 'workflow.updated', sessionId, run }, sessionId);
      eng.onRunStatus = (run) => publishWorkflowRunEvent(ctx, run);
      eng.onListChanged = () => ctx.listChanged?.('workflows');
      eng.onRunsChanged = () => ctx.listChanged?.('workflowRuns');
      options?.onReady?.(eng);
      if (options?.autoResumeInterrupted) {
        void eng.resumeInterruptedRuns(defaultRunner, { toolRunner: options.toolRunner }, options.whenToolsReady).catch(() => {});
      }
      ctx.registerRpc({
        method: 'workflows.define',
        riskClass: 'admin',
        description: 'Define a parallel DAG workflow with prompt/tool/approval steps, optional conditions, retries, and file locks, or put it in the place of a saved one with replace',
        inputSchema: z.object({
          /** Without it, an id that is taken is refused. */
          replace: z.boolean().optional(),
          id: z.string().trim().min(1),
          name: z.string().trim().min(1),
          projectId: z.string().trim().min(1).max(128).optional(),
          from: StartedFromSchema.optional(),
          maxConcurrency: z.number().int().min(1).max(16).optional(),
          steps: z.array(WorkflowStepSchema).min(1).max(MAX_WORKFLOW_STEPS),
        }),
        handler: async ({ from, replace, ...def }) => {
          const active = assertActive();
          const taken = replace ? undefined : active.list().find(({ id }) => id === def.id);
          if (taken) throw new Error(`There is already a workflow with the short name "${taken.id}": "${taken.name}". Take another one, or set replace to put this one in its place.`);
          if (def.projectId !== undefined) options?.resolveProject?.({ projectId: def.projectId });
          const projectId = def.projectId ?? active.projectOf(def.id) ?? (from ? options?.resolveProject?.(from) : undefined);
          return active.define({ ...def, projectId });
        },
      });
      ctx.registerRpc({
        method: 'workflows.list',
        riskClass: 'read',
        description: 'List defined workflows',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ workflows: assertActive().list() }),
      });
      ctx.registerRpc({
        method: 'workflows.delete',
        riskClass: 'admin',
        description: 'Delete a workflow and the history of its runs; a run that is not over goes on',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ deleted: await assertActive().delete(p.id) }),
      });
      ctx.registerRpc({
        method: 'workflows.usedBy',
        riskClass: 'read',
        description: 'What still needs a workflow: its runs that are not over, and what names it',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => assertActive().useOf(p.id, options?.starters?.()),
      });
      ctx.registerRpc({
        method: 'workflows.run',
        riskClass: 'exec',
        description: 'Execute a defined workflow with parallel DAG scheduling and SQLite run persistence',
        inputSchema: z.object({
          workflowId: z.string().min(1),
          projectId: z.string().min(1).optional(),
          from: StartedFromSchema.optional(),
          inputs: z.record(z.string()).optional(),
          maxConcurrency: z.number().int().min(1).max(16).optional(),
        }),
        handler: async (p) => {
          const record = await assertActive().run(p.workflowId, defaultRunner, {
            projectId: projectForRun(p.workflowId, p.projectId, p.from), inputs: p.inputs, maxConcurrency: p.maxConcurrency, toolRunner: options?.toolRunner,
          });
          assertActive();
          return record;
        },
      });
      ctx.registerRpc({
        method: 'workflows.start',
        riskClass: 'exec',
        description: 'Start a defined workflow asynchronously and return its runId and status immediately',
        inputSchema: z.object({
          workflowId: z.string().min(1),
          projectId: z.string().min(1).optional(),
          from: StartedFromSchema.optional(),
          inputs: z.record(z.string()).optional(),
          maxConcurrency: z.number().int().min(1).max(16).optional(),
        }),
        handler: async (p) => {
          return assertActive().start(p.workflowId, defaultRunner, {
            projectId: projectForRun(p.workflowId, p.projectId, p.from), inputs: p.inputs, maxConcurrency: p.maxConcurrency, toolRunner: options?.toolRunner,
          });
        },
      });
      ctx.registerRpc({
        method: 'workflows.approveStep',
        riskClass: 'admin',
        description: 'Approve or reject a pending workflow approval step and resume the DAG',
        inputSchema: z.object({
          runId: z.string().min(1),
          stepId: z.string().min(1),
          decision: z.enum(['approve', 'reject']),
          choice: z.string().optional(),
          note: z.string().optional(),
          /** False answers as soon as the run goes on, not when it ends or pauses again. */
          wait: z.boolean().optional(),
        }),
        handler: async ({ wait, ...answer }) => {
          const { run, over } = assertActive().decideStep(answer, defaultRunner, { toolRunner: options?.toolRunner });
          if (wait === false) {
            void over.catch(() => {});
            return run;
          }
          const record = await over;
          assertActive();
          return record;
        },
      });
      ctx.registerRpc({
        method: 'workflows.runs',
        riskClass: 'read',
        description: 'List the runs of a workflow, or of all of them, newest first, and how many there are',
        inputSchema: z.object({
          workflowId: z.string().optional(),
          limit: z.number().int().min(1).max(1_000).optional(),
          offset: z.number().int().min(0).optional(),
          /** False leaves out what the steps wrote, which can be long. */
          withOutput: z.boolean().optional(),
        }).optional(),
        handler: async (p) => {
          const active = assertActive();
          return {
            runs: active.listRuns(p?.workflowId, p?.limit, p?.offset, p?.withOutput),
            total: active.countRuns(p?.workflowId),
          };
        },
      });
      ctx.registerRpc({
        method: 'workflows.runDetail',
        riskClass: 'read',
        description: 'Inspect per-step attempts, timings, and outputs for a persisted workflow run',
        inputSchema: z.object({
          runId: z.string().min(1),
          /** False leaves out what the steps wrote, for one who only looks whether it is over. */
          withOutput: z.boolean().optional(),
        }),
        handler: async (p) => {
          const detail = assertActive().readRun(p.runId, p.withOutput);
          if (!detail) throw new Error(`Workflow run not found: ${p.runId}`);
          return detail;
        },
      });
      ctx.registerRpc({
        method: 'workflows.cancel',
        riskClass: 'write',
        description: 'Cancel an in-flight, paused, or interrupted workflow run',
        inputSchema: z.object({ runId: z.string().min(1) }),
        handler: async (p) => ({ cancelled: assertActive().cancelRun(p.runId) }),
      });
      ctx.registerRpc({
        method: 'workflows.executeStep',
        riskClass: 'exec',
        exposure: 'internal',
        authPolicy: {
          access: 'admin',
          peerAllowed: false,
          sessionScoped: 'forbidden',
        },
        description: 'Execute a single delegated workflow step on a cluster worker node',
        isAwaitedForDays: true,
        inputSchema: z.object({
          runId: z.string().trim().min(1).max(128),
          workflowId: z.string().trim().min(1).max(128).optional(),
          projectId: z.string().trim().min(1).max(128).optional(),
          stepId: z.string().trim().min(1).max(128),
          stepName: z.string().trim().min(1).max(256).optional(),
          kind: z.enum(['prompt', 'tool']).optional(),
          prompt: z.string().trim().min(1),
          toolName: z.string().trim().min(1).max(128).optional(),
          toolInput: z.record(z.unknown()).optional(),
          priorOutputs: z.record(z.string()).optional(),
          timeoutMs: z.number().int().min(MIN_WORKFLOW_STEP_TIMEOUT_MS).max(MAX_WORKFLOW_STEP_TIMEOUT_MS).optional(),
          fencingEpoch: z.number().int().positive().optional(),
          continueIn: z.string().trim().min(1).max(128).optional(),
          /** With it the answer says whether the step has read from outside; an earlier version of GoodVibes gets the output alone. */
          startedFrom: z.record(z.unknown()).optional(),
        }),
        handler: async (p, call) => {
          assertActive();
          const stepDef: WorkflowStepDef = {
            id: p.stepId,
            name: p.stepName ?? p.stepId,
            kind: p.kind ?? 'prompt',
            prompt: p.prompt,
            ...(p.toolName ? { toolName: p.toolName } : {}),
            ...(p.toolInput ? { toolInput: p.toolInput } : {}),
            ...(p.timeoutMs !== undefined ? { timeoutMs: p.timeoutMs } : {}),
          };
          const priorOutputs = p.priorOutputs ?? {};
          let exposed = false;
          const stepCtx: WorkflowStepRunContext = {
            runId: p.runId,
            workflowId: p.workflowId ?? p.runId,
            ...(p.projectId ? { projectId: p.projectId } : {}),
            ...(p.timeoutMs !== undefined ? { timeoutMs: p.timeoutMs } : {}),
            ...(p.continueIn ? { continueIn: p.continueIn } : {}),
            priorOutputs,
            ...(p.startedFrom ? { startedFrom: p.startedFrom } : {}),
            // One without a name ends with its request.
            ...(call?.hasId ? { signal: call.signal } : {}),
            onReadOutside: () => { exposed = true; },
          };
          const answered = (output: string): string | { output: string; exposed: boolean } =>
            p.startedFrom ? { output, exposed } : output;
          const run = async (): Promise<string> => {
            if (stepDef.kind !== 'tool') return defaultRunner(stepDef, priorOutputs, undefined, stepCtx);
            if (!options?.toolRunner) {
              throw new Error(`Workflow tool step "${p.stepId}" requires a configured toolRunner on this worker`);
            }
            if (!stepDef.toolName) {
              throw new Error(`Workflow tool step "${p.stepId}" is missing toolName`);
            }
            return options.toolRunner(stepDef, stepCtx);
          };
          try {
            return answered(await run());
          } catch (err) {
            // It did not fail by itself. What it had begun may be done, so the machine that waits for it is not to try it again.
            if (options?.isEnding?.()) throw new RefusedError('CUT_OFF_BY_END', err instanceof Error ? err.message : String(err));
            throw err;
          }
        },
      });
      ctx.registerTool?.({
        name: 'workflows_run',
        description: 'Run a registered multi-step parallel DAG workflow by ID and wait until it is over, also while one of its steps waits for the user. Gives back what each step wrote.',
        riskClass: 'exec',
        isRepeatable: true,
        inputSchema: z.object({
          workflowId: z.string().min(1),
          projectId: z.string().min(1).optional(),
          inputs: z.record(z.string()).optional(),
        }),
        activityLabel: (i) => `Running workflow ${(i as { workflowId?: string }).workflowId ?? ''}`,
        execute: async (i, toolCtx) => {
          const active = assertActive();
          const { refusal } = chats.ofTool(toolCtx?.sessionId);
          if (refusal !== undefined) return { output: refusal, isError: true };
          const parsed = i as { workflowId: string; projectId?: string; inputs?: Record<string, string> };
          const resolvedParentRunId = toolCtx?.sessionId
            ? options?.resolveParentRunId?.(toolCtx.sessionId)?.trim() || undefined
            : undefined;
          const rawToolSignal = toolCtx && typeof toolCtx === 'object'
            ? (toolCtx as { readonly signal?: unknown }).signal
            : undefined;
          const callerSignal = rawToolSignal instanceof AbortSignal ? rawToolSignal : undefined;
          if (callerSignal?.aborted) {
            return {
              output: `Workflow ${parsed.workflowId} cancelled before start`,
              isError: true,
            };
          }
          const sessionId = toolCtx?.sessionId;
          const call = (): ReturnType<WorkflowEngine['call']> => active.call(parsed.workflowId, defaultRunner, {
            projectId: projectForRun(parsed.workflowId, parsed.projectId, sessionId ? { sessionId } : undefined),
            ...(sessionId ? { callerSessionId: sessionId, isInterrupted: () => options?.isInterrupted?.(sessionId) === true } : {}),
            ...(resolvedParentRunId ? { parentRunId: resolvedParentRunId } : {}),
            ...(callerSignal ? { signal: callerSignal } : {}),
            inputs: parsed.inputs,
            toolRunner: options?.toolRunner,
          });
          const { run, isOpen, wasOver } = await (sessionId && options?.whileOthersWork ? options.whileOthersWork(sessionId, call) : call());
          assertActive();
          if (isOpen) return { output: CALL_AGAIN, detail: run.runId };
          const wrote = stepsText(run);
          if (toolCtx?.sessionId) options?.onRunRead?.(toolCtx.sessionId, run.runId, wrote);
          return {
            output: `Workflow ${run.workflowId} ${run.status} (${run.results.length} steps)${wasOver ? `\n${WAS_OVER}` : ''}\n${wrote}`,
            detail: run.runId,
            isError: run.status === 'failed' || run.status === 'cancelled',
          };
        },
      });
      ctx.registerTool?.({
        name: 'workflows_list',
        description: 'List the workflows that workflows_run can start. With runsOf (the id of one), its past runs instead, and why a step failed. With run (the id of a run), what each of its steps wrote; with step too, all that this step wrote, from offset on.',
        riskClass: 'read',
        inputSchema: z.object({
          runsOf: z.string().optional(),
          run: z.string().optional(),
          step: z.string().optional(),
          offset: z.number().int().min(0).optional(),
        }),
        activityLabel: (i) => {
          const { runsOf, run } = i as { runsOf?: string; run?: string };
          return run ? 'Reading a workflow run' : runsOf ? 'Reading the runs of a workflow' : 'Listing workflows';
        },
        execute: async (i, toolCtx) => {
          const active = assertActive();
          const from = chats.ofTool(toolCtx?.sessionId);
          if (from.refusal !== undefined) return { output: from.refusal, isError: true };
          const { runsOf, run: runId, step: stepId, offset = 0 } = i as { runsOf?: string; run?: string; step?: string; offset?: number };
          if (runId?.trim()) {
            const run = active.readRun(runId.trim());
            if (!run) return { output: `No run "${runId}" is kept.`, isError: true };
            const step = stepId?.trim() ? run.results.find((r) => r.stepId === stepId.trim()) : undefined;
            if (stepId?.trim() && !step) {
              return { output: `This run has no step "${stepId}". Its steps are ${run.results.map((r) => `"${r.stepId}"`).join(', ')}.`, isError: true };
            }
            const wrote = step ? textPiece(wroteOf(step), offset, STEPS_CHARS) || `Step "${step.stepId}" has written nothing. It is ${step.status}.` : stepsText(run);
            if (from.sessionId) options?.onRunRead?.(from.sessionId, run.runId, wrote);
            return { output: step ? wrote : `Workflow ${run.workflowId} ${run.waitsOn ?? run.status} (${run.results.length} steps)\n${wrote}`, detail: step?.stepId ?? run.workflowId };
          }
          const id = runsOf?.trim();
          if (!id) {
            const defs = active.list();
            return {
              output: defs.map((def) => `- ${def.id}: ${def.name} (${def.steps.length} step${def.steps.length === 1 ? '' : 's'})`).join('\n') || 'There are no workflows.',
              detail: `${defs.length} workflows`,
            };
          }
          const total = active.countRuns(id);
          if (total === 0) return { output: `No run of a workflow "${id}" is kept.` };
          const zone = userTimeZone(options?.getTimeZone?.());
          const runs = active.listRuns(id, AGENT_RUNS, offset, false);
          const last = offset + runs.length;
          const lines = runs.map((run) => {
            const why = failedStepsText(run, STEPS_CHARS / runs.length);
            if (why && from.sessionId) options?.onRunRead?.(from.sessionId, run.runId, why);
            return `- ${new Date(clockTime(run.startedAt, zone)).toISOString().slice(0, 16)} ${run.runId} ${run.waitsOn ?? run.status}${why ? `\n${why}` : ''}`;
          });
          return {
            output: runs.length === 0
              ? `There are only ${total} runs of it.`
              : [`Runs ${offset + 1}-${last} of ${total}, newest first.${last < total ? ` The next ones: offset ${last}.` : ''} Times are in ${zone}.`, ...lines].join('\n'),
            detail: `${total} runs`,
          };
        },
      });
      ctx.registerTool?.({
        name: 'workflows_delete',
        description: 'Delete a workflow by its id, with the history of its runs. A run that is not over goes on.',
        riskClass: 'admin',
        inputSchema: z.object({ workflowId: z.string().min(1) }),
        activityLabel: (i) => firstChars(`Deleting workflow ${(i as { workflowId?: string }).workflowId ?? ''}`, 120),
        execute: async (i, toolCtx) => {
          const active = assertActive();
          const { refusal } = chats.ofTool(toolCtx?.sessionId);
          if (refusal !== undefined) return { output: refusal, isError: true };
          const id = (i as { workflowId: string }).workflowId.trim();
          const name = active.list().find((def) => def.id === id)?.name;
          const use = active.useOf(id, options?.starters?.());
          if (name === undefined || !await active.delete(id)) return { output: `There is no workflow "${id}".`, isError: true };
          return { output: [`Deleted the workflow "${name}".`, ...aboutDeletingWorkflow(use)].join(' '), detail: id };
        },
      });
    },
    dispose() {
      disposed = true;
      generation += 1;
      options?.onReady?.(null);
      engine?.dispose();
      if (!(engineOrDb instanceof WorkflowEngine)) {
        engine = undefined;
      }
    },
  });
}
