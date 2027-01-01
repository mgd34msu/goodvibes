import { z } from 'zod';
import { MAY_HAVE_BEEN_DONE } from '@goodvibes/contracts';

/**
 * Workflow DAG Step Placement Helpers.
 *
 * Kept out of `modules/mod-workflows/src/index.ts` to respect the file-size ratchet.
 * Handles remote node selection, fencing token persistence, and failover to another node or to this
 * machine for a step that never reached the node it was meant for. A step that has begun on a node
 * is never run a second time by itself.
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
  /** What the user calls that node. */
  readonly name?: string | undefined;
  /** The id the project of the run has on that node. */
  readonly projectId?: string | undefined;
}

export interface NoNodeForStep {
  /** As the beginning of a sentence. */
  readonly whyNone: string;
}

export interface WorkflowPlacedStepDescriptor {
  readonly id: string;
  readonly name: string;
  readonly placement?: WorkflowStepPlacement | undefined;
}

export interface WorkflowRemoteStepExecutor<TStep = WorkflowPlacedStepDescriptor, TContext = unknown> {
  /**
   * The node for a step, or why none can take it; null when it was meant for this machine all along. Throws when the
   * step may not be done anywhere.
   */
  selectNode(input: {
    readonly runId: string;
    readonly stepId: string;
    readonly placement: WorkflowStepPlacement;
    readonly excludeNodeIds: readonly string[];
    readonly minFencingToken: number;
    /** Whether the step may be done on this machine when no node can take it. */
    readonly mayRunHere: boolean;
    readonly signal?: AbortSignal | undefined;
    readonly context: TContext;
  }): Promise<WorkflowRemoteNodeAssignment | NoNodeForStep | null> | WorkflowRemoteNodeAssignment | NoNodeForStep | null;
  executeRemoteStep(input: {
    readonly runId: string;
    readonly step: TStep;
    readonly nodeId: string;
    readonly fencingToken: number;
    /** What `selectNode` gave with the node. */
    readonly projectId?: string | undefined;
    readonly priorOutputs: Readonly<Record<string, string>>;
    readonly signal?: AbortSignal | undefined;
    readonly context: TContext;
  }): Promise<string>;
  /**
   * After a restart: what has become of a step that was given to a node before it. `undefined`, or an error as for
   * `executeRemoteStep`, when the node never got it.
   */
  resumeRemoteStep?(input: {
    readonly runId: string;
    readonly stepId: string;
    readonly nodeId: string;
    readonly fencingToken: number;
    readonly signal?: AbortSignal | undefined;
    readonly context: TContext;
  }): Promise<string> | undefined;
  releaseNode?(input: {
    readonly runId: string;
    readonly stepId: string;
    readonly nodeId: string;
    readonly fencingToken: number;
    readonly reason: string;
  }): Promise<void> | void;
}

/** The step never reached the node, so another one, or this machine, can take it. */
export class RemoteWorkerDisconnectedError extends Error {
  readonly code = 'WORKER_DISCONNECTED';
  readonly nodeId: string;
  readonly fencingToken: number;

  constructor(nodeId: string, fencingToken: number, detail?: string) {
    // The person reads it in the run when no other machine takes the step.
    super(detail ?? 'The machine for this step was disconnected.');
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

/**
 * Whether a step fails although it has tries left: it had begun where it was lost, so it may be done in part or in full, or
 * GoodVibes ended each time it was at work on it.
 */
export function isNotTriedAgain(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = 'code' in err ? err.code : undefined;
  return code === 'REMOTE_STEP_LOST' || code === 'STEP_GIVEN_UP' || err.message === MAY_HAVE_BEEN_DONE;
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
 * when a remote worker could not be given the step.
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
    /** The other machine, or why it is done here although it was meant for one. */
    readonly where?: string | undefined;
  }) => void) | undefined;
  readonly initialMinFencingToken?: number | undefined;
  /** The node this step was given to before a restart, with its token. */
  readonly begunOn?: WorkflowRemoteNodeAssignment | undefined;
}): Promise<ExecutedPlacedStepOutcome> {
  if (input.begunOn) {
    const { nodeId, fencingToken } = input.begunOn;
    const resumed = input.remoteExecutor?.resumeRemoteStep?.({
      runId: input.runId,
      stepId: input.step.id,
      nodeId,
      fencingToken,
      signal: input.signal,
      context: input.context,
    });
    try {
      if (resumed) return { output: await resumed, executedOnNodeId: nodeId, fencingToken, failedOverFromNodes: [] };
    } catch (err) {
      if (!isRemoteWorkerDisconnectError(err)) throw err;
    }
  }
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
  let whyNone: string | undefined;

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
      mayRunHere: allowLocalFallback,
      signal: input.signal,
      context: input.context,
    });

    if (!assignment || 'whyNone' in assignment) {
      whyNone = assignment?.whyNone;
      break;
    }

    const effectiveToken = Math.max(minFencingToken, Math.floor(assignment.fencingToken));
    input.onAssigned?.({
      executedOnNodeId: assignment.nodeId,
      fencingToken: effectiveToken,
      where: assignment.name && `on ${assignment.name}`,
    });

    try {
      const output = await input.remoteExecutor.executeRemoteStep({
        runId: input.runId,
        step: input.step,
        nodeId: assignment.nodeId,
        fencingToken: effectiveToken,
        projectId: assignment.projectId,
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

  // A machine that was lost says more than that there is no other one.
  const why = lastDisconnectErr instanceof Error ? lastDisconnectErr.message : whyNone;
  if (allowLocalFallback) {
    input.onAssigned?.({ executedOnNodeId: undefined, fencingToken: undefined, where: why && `${why.replace(/\.$/, '')}, so it runs here.` });
    const output = await input.localExecute();
    return { output, failedOverFromNodes: [...excludedNodes] };
  }

  if (lastDisconnectErr instanceof Error) {
    throw lastDisconnectErr;
  }
  throw new Error(why ? `${why}.` : `No other machine can take the step "${input.step.name}".`);
}
