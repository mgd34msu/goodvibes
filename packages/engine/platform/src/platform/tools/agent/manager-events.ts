import type { AgentTaskContract, RuntimeEventBus } from '../../runtime/events/index.js';
import {
  emitAgentCancelled,
  emitAgentFailed,
  emitAgentRunning,
  emitAgentSpawning,
  emitContractSpawnGuardTriggered,
} from '../../runtime/emitters/index.js';
import { logger } from '../../utils/logger.js';
import { describeErrorInFull, summarizeError } from '../../utils/error-display.js';
import { moveAgentRun, type AgentRecord } from './record.js';
import type { ContractOwnerBinding } from './contract-binding.js';

export function emitManagerSpawnGuardTriggered(
  runtimeBus: RuntimeEventBus | null,
  params: {
    readonly agentId: string;
    readonly traceAgentId: string;
    readonly contextAgentId?: string | undefined;
    readonly contractId?: string | undefined;
    readonly depth: number;
    readonly activeAgents: number;
    readonly reason: string;
  },
): void {
  if (!runtimeBus) return;
  emitContractSpawnGuardTriggered(
    runtimeBus,
    {
      sessionId: 'agent-manager',
      traceId: `agent-manager:spawn-guard:${params.traceAgentId}`,
      source: 'agent-manager',
      ...(params.contextAgentId ? { agentId: params.contextAgentId } : {}),
    },
    {
      ...(params.contractId ? { contractId: params.contractId } : {}),
      agentId: params.agentId,
      depth: params.depth,
      activeAgents: params.activeAgents,
      reason: params.reason,
    },
  );
}

export function emitManagerAgentSpawning(
  runtimeBus: RuntimeEventBus | null,
  record: AgentRecord,
  ownerBinding: ContractOwnerBinding | undefined,
): void {
  if (!runtimeBus) return;
  const taskContract: AgentTaskContract = {
    allowedTools: [...record.tools],
    capabilityCeiling: [...(record.capabilityCeilingTools ?? record.tools)],
    ...(record.successCriteria ? { successCriteria: [...record.successCriteria] } : {}),
    ...(record.requiredEvidence ? { requiredEvidence: [...record.requiredEvidence] } : {}),
    ...(record.writeScope ? { writeScope: [...record.writeScope] } : {}),
    executionProtocol: record.executionProtocol,
    reviewMode: record.reviewMode,
    inheritsParentConstraints: Boolean(record.parentAgentId),
    communicationLane: record.communicationLane,
  };
  emitAgentSpawning(
    runtimeBus,
    {
      sessionId: 'agent-manager',
      traceId: `agent-manager:${record.id}`,
      source: 'agent-manager',
    },
    {
      agentId: record.id,
      task: record.task,
      ...(record.parentAgentId ? { parentAgentId: record.parentAgentId } : {}),
      ...(record.contractUnitId ? { contractId: record.contractId, contractRole: record.contractRole, contractUnitId: record.contractUnitId } : {}),
      ...(ownerBinding ? { contractId: ownerBinding.contractId, contractRole: 'owner' as const } : {}),
      ...(record.orchestrationGraphId ? { orchestrationGraphId: record.orchestrationGraphId } : {}),
      ...(record.parentNodeId ? { parentNodeId: record.parentNodeId } : {}),
      taskContract,
    },
  );
}

export function emitManagerAgentCancelled(
  runtimeBus: RuntimeEventBus | null,
  agentId: string,
  reason: string,
): void {
  if (!runtimeBus) return;
  emitAgentCancelled(
    runtimeBus,
    {
      sessionId: 'agent-manager',
      traceId: `agent-manager:${agentId}:cancel`,
      source: 'agent-manager',
      agentId,
    },
    {
      agentId,
      reason,
    },
  );
}

export function emitManagerAgentWakeRunning(
  runtimeBus: RuntimeEventBus | null,
  agentId: string,
): void {
  if (!runtimeBus) return;
  emitAgentRunning(
    runtimeBus,
    {
      sessionId: 'agent-manager',
      traceId: `agent-manager:${agentId}:wake`,
      source: 'agent-manager',
      agentId,
    },
    { agentId, wake: true },
  );
}

/**
 * Completes a record this manager just moved to failed and reports it. Phase
 * runners and the contract runner learn of an agent's end only from its
 * terminal event; a failure without one leaves them waiting forever.
 */
export function publishManagerAgentFailed(
  runtimeBus: RuntimeEventBus | null,
  record: AgentRecord,
  error: string,
): void {
  record.error = error;
  record.completedAt = Date.now();
  if (!runtimeBus) return;
  emitAgentFailed(
    runtimeBus,
    {
      sessionId: 'agent-manager',
      traceId: `agent-manager:${record.id}:failed`,
      source: 'agent-manager',
      agentId: record.id,
    },
    { agentId: record.id, error, durationMs: Math.max(0, record.completedAt - record.startedAt) },
  );
}

/**
 * Records an executor rejection. Only a run this rejection actually moves to
 * failed publishes AGENT_FAILED: a run the executor already settled (and
 * reported) or one that was cancelled keeps its outcome and is not reported twice.
 */
export function failRejectedAgentRun(
  runtimeBus: RuntimeEventBus | null,
  record: AgentRecord,
  error: unknown,
  settledMessage: string,
): void {
  if (!moveAgentRun(record, 'failed')) {
    logger.warn(settledMessage, { agentId: record.id, status: record.status, error: summarizeError(error) });
    return;
  }
  publishManagerAgentFailed(runtimeBus, record, describeErrorInFull(error, { ...(record.provider ? { provider: record.provider } : {}) }));
}
