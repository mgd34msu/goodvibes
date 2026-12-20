import type { Database } from 'bun:sqlite';
import { z } from 'zod';

/**
 * Workflow DAG Step Placement & Failover Persistence Helpers (`WL-P5-D1-03`).
 *
 * Kept out of `modules/mod-workflows/src/index.ts` to respect the file-size ratchet.
 * Handles remote node selection, fencing token persistence, worker disconnect failover
 * (alternate remote node with higher fencing token or local fallback when permitted),
 * and durable SQLite failover recovery on worker disconnect.
 */

export type WorkflowStepAffinity = 'prefer-remote' | 'require-remote' | 'local';

export interface WorkflowStepPlacement {
  readonly nodeId?: string | undefined;
  readonly requiredCapabilities?: readonly string[] | undefined;
  readonly affinity?: WorkflowStepAffinity | undefined;
  readonly fallbackLocal?: boolean | undefined;
}

export const WorkflowStepPlacementSchema = z.object({
  nodeId: z.string().trim().min(1).max(128).optional(),
  requiredCapabilities: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
  affinity: z.enum(['prefer-remote', 'require-remote', 'local']).optional(),
  fallbackLocal: z.boolean().optional(),
}).strict();

export interface WorkflowRemoteNodeAssignment {
  readonly nodeId: string;
  readonly fencingToken: number;
}

export interface WorkflowPlacedStepDescriptor {
  readonly id: string;
  readonly name: string;
  readonly placement?: WorkflowStepPlacement | undefined;
}

export interface WorkflowRemoteStepExecutor<TStep = WorkflowPlacedStepDescriptor, TContext = unknown> {
  selectNode(input: {
    readonly runId: string;
    readonly stepId: string;
    readonly placement: WorkflowStepPlacement;
    readonly excludeNodeIds: readonly string[];
    readonly minFencingToken: number;
  }): Promise<WorkflowRemoteNodeAssignment | null> | WorkflowRemoteNodeAssignment | null;
  executeRemoteStep(input: {
    readonly runId: string;
    readonly step: TStep;
    readonly nodeId: string;
    readonly fencingToken: number;
    readonly priorOutputs: Readonly<Record<string, string>>;
    readonly signal?: AbortSignal | undefined;
    readonly context: TContext;
  }): Promise<string>;
  releaseNode?(input: {
    readonly runId: string;
    readonly stepId: string;
    readonly nodeId: string;
    readonly fencingToken: number;
    readonly reason: string;
  }): Promise<void> | void;
}

export class RemoteWorkerDisconnectedError extends Error {
  readonly code = 'WORKER_DISCONNECTED';
  readonly nodeId: string;
  readonly fencingToken: number;

  constructor(nodeId: string, fencingToken: number, detail?: string) {
    super(
      detail
        ? `Remote worker "${nodeId}" (fencingToken=${fencingToken}) disconnected: ${detail}`
        : `Remote worker "${nodeId}" (fencingToken=${fencingToken}) disconnected`,
    );
    this.name = 'RemoteWorkerDisconnectedError';
    this.nodeId = nodeId;
    this.fencingToken = fencingToken;
  }
}

export function isRemoteWorkerDisconnectError(err: unknown): boolean {
  if (err instanceof RemoteWorkerDisconnectedError) return true;
  if (!err || typeof err !== 'object') return false;
  const rec = err as { readonly code?: unknown; readonly name?: unknown };
  return rec.code === 'WORKER_DISCONNECTED' || rec.name === 'RemoteWorkerDisconnectedError';
}

export interface ExecutedPlacedStepOutcome {
  readonly output: string;
  readonly executedOnNodeId?: string | undefined;
  readonly fencingToken?: number | undefined;
  readonly failedOverFromNodes: readonly string[];
}

const MAX_REMOTE_FAILOVER_HOPS = 4;

/**
 * Execute a workflow step honoring its `placement` directives (`local`, `prefer-remote`,
 * `require-remote`, `nodeId`, `requiredCapabilities`, `fallbackLocal`), persisting
 * `(executedOnNodeId, fencingToken)` before remote dispatch and failing over cleanly
 * when a remote worker disconnects mid-step.
 */
export async function executePlacedWorkflowStep<TStep extends WorkflowPlacedStepDescriptor, TContext>(input: {
  readonly runId: string;
  readonly step: TStep;
  readonly priorOutputs: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal | undefined;
  readonly context: TContext;
  readonly localExecute: () => Promise<string>;
  readonly remoteExecutor?: WorkflowRemoteStepExecutor<TStep, TContext> | undefined;
  readonly onAssigned?: ((assignment: {
    readonly executedOnNodeId?: string | undefined;
    readonly fencingToken?: number | undefined;
  }) => void) | undefined;
  readonly initialMinFencingToken?: number | undefined;
}): Promise<ExecutedPlacedStepOutcome> {
  const placement = input.step.placement;
  const affinity: WorkflowStepAffinity = placement?.affinity ?? (
    placement && (placement.nodeId !== undefined || (placement.requiredCapabilities?.length ?? 0) > 0)
      ? 'prefer-remote'
      : 'local'
  );

  if (!placement || affinity === 'local') {
    input.onAssigned?.({ executedOnNodeId: undefined, fencingToken: undefined });
    const output = await input.localExecute();
    return { output, failedOverFromNodes: [] };
  }

  const allowLocalFallback =
    placement.fallbackLocal !== undefined
      ? placement.fallbackLocal
      : affinity !== 'require-remote';

  if (!input.remoteExecutor) {
    if (allowLocalFallback) {
      input.onAssigned?.({ executedOnNodeId: undefined, fencingToken: undefined });
      const output = await input.localExecute();
      return { output, failedOverFromNodes: [] };
    }
    throw new Error(
      `Workflow step "${input.step.id}" requires remote placement (affinity="${affinity}"), but no remoteExecutor is configured`,
    );
  }

  const excludedNodes: string[] = [];
  let minFencingToken = Math.max(1, Math.floor(input.initialMinFencingToken ?? 1));
  let lastDisconnectErr: unknown = null;

  for (let hop = 0; hop < MAX_REMOTE_FAILOVER_HOPS; hop += 1) {
    if (input.signal?.aborted) {
      throw new Error('Workflow cancelled');
    }

    const assignment = await input.remoteExecutor.selectNode({
      runId: input.runId,
      stepId: input.step.id,
      placement,
      excludeNodeIds: [...excludedNodes],
      minFencingToken,
    });

    if (!assignment) {
      break;
    }

    const effectiveToken = Math.max(minFencingToken, Math.floor(assignment.fencingToken));
    input.onAssigned?.({
      executedOnNodeId: assignment.nodeId,
      fencingToken: effectiveToken,
    });

    try {
      const output = await input.remoteExecutor.executeRemoteStep({
        runId: input.runId,
        step: input.step,
        nodeId: assignment.nodeId,
        fencingToken: effectiveToken,
        priorOutputs: input.priorOutputs,
        signal: input.signal,
        context: input.context,
      });
      return {
        output,
        executedOnNodeId: assignment.nodeId,
        fencingToken: effectiveToken,
        failedOverFromNodes: [...excludedNodes],
      };
    } catch (err) {
      if (!isRemoteWorkerDisconnectError(err)) {
        throw err;
      }
      lastDisconnectErr = err;
      excludedNodes.push(assignment.nodeId);
      minFencingToken = effectiveToken + 1;
      try {
        await input.remoteExecutor.releaseNode?.({
          runId: input.runId,
          stepId: input.step.id,
          nodeId: assignment.nodeId,
          fencingToken: effectiveToken,
          reason: err instanceof Error ? err.message : 'worker-disconnected',
        });
      } catch {
        // Best-effort release before failover hop
      }
      // If a specific nodeId was pinned and disconnected, do not select the same pinned node again.
      if (placement.nodeId && placement.nodeId === assignment.nodeId) {
        break;
      }
    }
  }

  if (allowLocalFallback) {
    input.onAssigned?.({ executedOnNodeId: undefined, fencingToken: undefined });
    const output = await input.localExecute();
    return { output, failedOverFromNodes: [...excludedNodes] };
  }

  if (lastDisconnectErr instanceof Error) {
    throw lastDisconnectErr;
  }
  throw new Error(
    `Workflow step "${input.step.id}" could not be placed on any eligible remote worker (affinity="${affinity}")`,
  );
}

export interface WorkerDisconnectFailoverSummary {
  readonly affectedRunIds: readonly string[];
  readonly resetSteps: readonly {
    readonly runId: string;
    readonly stepId: string;
    readonly previousNodeId: string;
    readonly previousFencingToken: number | null;
  }[];
}

/**
 * Durably persist failover state in SQLite when an external cluster event notifies that
 * a remote worker disconnected: resets in-flight steps on that worker to `'pending'` with
 * an incremented failover error marker and transitions active runs to `'interrupted'` so
 * `resumeInterruptedRuns(...)` can re-place and finish them cleanly.
 */
export function failoverStepsForDisconnectedWorker(
  db: Database,
  nodeId: string,
  now = Date.now(),
): WorkerDisconnectFailoverSummary {
  const trimmed = nodeId.trim();
  if (!trimmed) {
    return { affectedRunIds: [], resetSteps: [] };
  }

  const tx = db.transaction((): WorkerDisconnectFailoverSummary => {
    const affected = db
      .query<
        { run_id: string; step_id: string; fencing_token: number | null },
        [string]
      >(
        "SELECT run_id, step_id, fencing_token FROM mod_workflow_step_runs WHERE node_id = ? AND status = 'running'",
      )
      .all(trimmed);

    if (affected.length === 0) {
      return { affectedRunIds: [], resetSteps: [] };
    }

    const runIds = [...new Set(affected.map((r) => r.run_id))];
    const failoverReason = `Remote worker "${trimmed}" disconnected; pending failover`;

    for (const row of affected) {
      db.query(`
        UPDATE mod_workflow_step_runs
        SET status = 'pending',
            error = ?,
            finished_at = NULL
        WHERE run_id = ? AND step_id = ? AND status = 'running'
      `).run(failoverReason, row.run_id, row.step_id);

      db.query(`
        UPDATE mod_workflow_step_checkpoints
        SET status = 'pending',
            updated_at = ?
        WHERE run_id = ? AND step_id = ? AND status = 'running'
      `).run(now, row.run_id, row.step_id);
    }

    for (const runId of runIds) {
      db.query(
        "UPDATE mod_workflow_runs SET status = 'interrupted', finished_at = NULL WHERE run_id = ? AND status = 'running'",
      ).run(runId);
    }

    return {
      affectedRunIds: runIds,
      resetSteps: affected.map((r) => ({
        runId: r.run_id,
        stepId: r.step_id,
        previousNodeId: trimmed,
        previousFencingToken: r.fencing_token,
      })),
    };
  });

  return tx();
}

/**
 * Restore finite integer `fencingToken` counters after `redactValue(...)` runs on
 * workflow run/step records (`redactValue` treats any `*Token` key as a bearer token,
 * whereas `fencingToken` is a non-secret monotonic integer fencing counter).
 */
export function preserveNumericFencingTokens<T>(original: T, redacted: T): T {
  if (original === null || redacted === null || typeof original !== 'object' || typeof redacted !== 'object') {
    return redacted;
  }
  if (Array.isArray(original) && Array.isArray(redacted)) {
    const out = redacted.map((item, idx) =>
      idx < original.length ? preserveNumericFencingTokens(original[idx], item) : item,
    );
    return out as T;
  }
  if (Array.isArray(original) || Array.isArray(redacted)) {
    return redacted;
  }
  const origRec = original as Record<string, unknown>;
  const redRec = redacted as Record<string, unknown>;
  let changed = false;
  const copy: Record<string, unknown> = { ...redRec };
  for (const key of Object.keys(copy)) {
    if (!Object.prototype.hasOwnProperty.call(origRec, key)) continue;
    const origVal = origRec[key];
    const redVal = copy[key];
    if (key === 'fencingToken' && typeof origVal === 'number' && Number.isSafeInteger(origVal)) {
      if (redVal !== origVal) {
        copy[key] = origVal;
        changed = true;
      }
      continue;
    }
    if (origVal !== null && redVal !== null && typeof origVal === 'object' && typeof redVal === 'object') {
      const nextVal = preserveNumericFencingTokens(origVal, redVal);
      if (nextVal !== redVal) {
        copy[key] = nextVal;
        changed = true;
      }
    }
  }
  return changed ? (copy as T) : redacted;
}
