import { WORKFLOW_NODE_PREFIX, type ModuleContext } from '@goodvibes/contracts';

export const MOD_WORKFLOWS_OWNED_TABLES = [
  'mod_workflows',
  'mod_workflow_runs',
  'mod_workflow_step_runs',
  'mod_workflow_step_checkpoints',
] as const;

function mapWorkflowStatusToFleetStatus(status: string): 'running' | 'idle' | 'waiting' | 'done' | 'error' {
  if (status === 'running') return 'running';
  if (status === 'paused' || status === 'waiting_approval') return 'waiting';
  if (status === 'completed') return 'done';
  if (status === 'failed' || status === 'cancelled') return 'error';
  return 'idle';
}

export function publishWorkflowRunEvent(
  ctx: ModuleContext,
  run: { readonly runId: string; readonly workflowId: string; readonly status: string },
): void {
  try {
    ctx.publishEvent?.({
      type: 'fleet.upserted',
      node: {
        id: WORKFLOW_NODE_PREFIX + run.runId,
        kind: 'background-service',
        label: `Workflow ${run.workflowId} (${run.status})`,
        status: mapWorkflowStatusToFleetStatus(run.status),
        isBackgroundService: true,
        updatedAt: Date.now(),
      },
    });
  } catch {
    // Ignore publish errors during teardown or minimal test contexts
  }
}
