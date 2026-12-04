import type { HookDispatcher } from '../hooks/index.js';
import type { HookCategory, HookEventPath, HookPhase } from '../hooks/types.js';
import type { MutableRuntimeState } from './mutable-runtime-state.js';
import type { AgentEvent, OpsEvent, RuntimeEventBus } from './events/index.js';
import type { ContractEvent } from '../../events/contract.js';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';

interface FireHookOptions {
  readonly hookDispatcher: HookDispatcher;
  readonly runtime?: Pick<MutableRuntimeState, 'sessionId'> | undefined;
  readonly defaultSessionId?: string | undefined;
}

function resolveSessionId(options: FireHookOptions, envelopeSessionId?: string): string {
  if (options.runtime) {
    if (options.runtime.sessionId.length > 0) return options.runtime.sessionId;
    if (typeof envelopeSessionId === 'string' && envelopeSessionId.length > 0) return envelopeSessionId;
    return options.defaultSessionId ?? '';
  }
  if (typeof envelopeSessionId === 'string' && envelopeSessionId.length > 0) return envelopeSessionId;
  return options.defaultSessionId ?? 'daemon';
}

function fireHook(
  options: FireHookOptions,
  path: HookEventPath,
  phase: HookPhase,
  category: HookCategory,
  specific: string,
  payload: Record<string, unknown>,
  envelopeSessionId?: string,
): void {
  options.hookDispatcher.fire({
    path,
    phase,
    category,
    specific,
    sessionId: resolveSessionId(options, envelopeSessionId),
    timestamp: Date.now(),
    payload,
  }).catch((err: unknown) => logger.warn('Hook bridge fire error', { path, error: summarizeError(err) }));
}

export interface HookBridgeRegistrationOptions {
  readonly runtimeBus: RuntimeEventBus;
  readonly hookDispatcher: HookDispatcher;
  readonly runtime?: Pick<MutableRuntimeState, 'sessionId'> | undefined;
  /** Fallback session ID when no `runtime` is provided and an event envelope carries no sessionId (e.g. daemon). */
  readonly defaultSessionId?: string | undefined;
}

export function registerBootstrapHookBridge(
  options: HookBridgeRegistrationOptions,
): Array<() => void> {
  const fireOptions: FireHookOptions = {
    hookDispatcher: options.hookDispatcher,
    ...(options.runtime !== undefined ? { runtime: options.runtime } : {}),
    ...(options.defaultSessionId !== undefined ? { defaultSessionId: options.defaultSessionId } : {}),
  };
  const unsubs: Array<() => void> = [];
  const { runtimeBus } = options;

  unsubs.push(runtimeBus.on<Extract<AgentEvent, { type: 'AGENT_SPAWNING' }>>('AGENT_SPAWNING', ({ payload, sessionId }) => {
    fireHook(fireOptions, 'Lifecycle:agent:spawned', 'Lifecycle', 'agent', 'spawned', { agentId: payload.agentId, task: payload.task }, sessionId);
  }));
  unsubs.push(runtimeBus.on<Extract<AgentEvent, { type: 'AGENT_COMPLETED' }>>('AGENT_COMPLETED', ({ payload, sessionId }) => {
    fireHook(fireOptions, 'Lifecycle:agent:completed', 'Lifecycle', 'agent', 'completed', {
      agentId: payload.agentId,
      result: {
        durationMs: payload.durationMs,
        ...(payload.output !== undefined ? { output: payload.output } : {}),
        ...(payload.toolCallsMade !== undefined ? { toolCallsMade: payload.toolCallsMade } : {}),
      },
    }, sessionId);
  }));
  // A cancelled run emits AGENT_CANCELLED (every cancel path in the agent runner,
  // including a cancel seen during a retry wait), so the hook follows the event
  // type, never the wording of an error.
  unsubs.push(runtimeBus.on<Extract<AgentEvent, { type: 'AGENT_FAILED' }>>('AGENT_FAILED', ({ payload, sessionId }) => {
    fireHook(fireOptions, 'Lifecycle:agent:failed', 'Lifecycle', 'agent', 'failed', { agentId: payload.agentId, error: payload.error }, sessionId);
  }));
  unsubs.push(runtimeBus.on<Extract<AgentEvent, { type: 'AGENT_CANCELLED' }>>('AGENT_CANCELLED', ({ payload, sessionId }) => {
    fireHook(fireOptions, 'Lifecycle:agent:cancelled', 'Lifecycle', 'agent', 'cancelled', { agentId: payload.agentId, error: payload.reason ?? 'Agent cancelled' }, sessionId);
  }));

  const onContract = <T extends ContractEvent['type']>(
    type: T,
    handler: (payload: Extract<ContractEvent, { type: T }>, envelopeSessionId?: string) => void,
  ): void => {
    // The bus delivers only events of `type`, so the payload is that member of the union.
    unsubs.push(runtimeBus.on<ContractEvent>(type, ({ payload, sessionId }) => handler(payload as Extract<ContractEvent, { type: T }>, sessionId)));
  };
  onContract('CONTRACT_CREATED', (payload, sessionId) => {
    fireHook(fireOptions, 'Lifecycle:contract:created', 'Lifecycle', 'contract', 'created', {
      contractId: payload.contractId,
      origin: payload.origin,
      ask: payload.ask,
      ownerAgentId: payload.ownerAgentId,
    }, sessionId);
  });
  onContract('CONTRACT_PLANNED', (payload, sessionId) => {
    fireHook(fireOptions, 'Lifecycle:contract:planned', 'Lifecycle', 'contract', 'planned', {
      contractId: payload.contractId,
      goal: payload.goal,
      criteria: payload.criteria.map((criterion) => ({ id: criterion.id, text: criterion.text, disposition: criterion.disposition })),
      groupIds: payload.groups.map((group) => group.id),
      unitIds: payload.units.map((unit) => unit.id),
      repair: payload.repair,
    }, sessionId);
  });
  onContract('CONTRACT_CHECKED', (payload, sessionId) => {
    fireHook(fireOptions, 'Lifecycle:contract:checked', 'Lifecycle', 'contract', 'checked', {
      contractId: payload.contractId,
      scope: payload.scope,
      targetId: payload.targetId,
      checkId: payload.checkId,
      trigger: payload.trigger,
      result: payload.result,
      criteria: payload.criteria.map((criterion) => ({ criterionId: criterion.criterionId, verdict: criterion.verdict })),
    }, sessionId);
  });
  onContract('CONTRACT_NUDGED', (payload, sessionId) => {
    fireHook(fireOptions, 'Lifecycle:contract:nudged', 'Lifecycle', 'contract', 'nudged', {
      contractId: payload.contractId,
      unitId: payload.unitId,
      nudgeId: payload.nudgeId,
      kinds: [...payload.kinds],
      criterionIds: [...payload.criterionIds],
      agentId: payload.agentId,
    }, sessionId);
  });
  onContract('CONTRACT_ESCALATED', (payload, sessionId) => {
    fireHook(fireOptions, 'Lifecycle:contract:escalated', 'Lifecycle', 'contract', 'escalated', {
      contractId: payload.contractId,
      escalationId: payload.escalationId,
      scope: payload.scope,
      targetId: payload.targetId,
      reason: payload.reason,
      question: payload.question,
    }, sessionId);
  });
  onContract('CONTRACT_PASSED', (payload, sessionId) => {
    fireHook(fireOptions, 'Lifecycle:contract:passed', 'Lifecycle', 'contract', 'passed', {
      contractId: payload.contractId,
      criteriaMet: payload.criteriaMet,
      criteriaJudged: payload.criteriaJudged,
      nudges: payload.nudges,
    }, sessionId);
  });
  onContract('CONTRACT_FAILED', (payload, sessionId) => {
    fireHook(fireOptions, 'Lifecycle:contract:failed', 'Lifecycle', 'contract', 'failed', {
      contractId: payload.contractId,
      reason: payload.reason,
      failureKind: payload.failureKind,
    }, sessionId);
  });
  onContract('CONTRACT_CANCELLED', (payload, sessionId) => {
    fireHook(fireOptions, 'Lifecycle:contract:cancelled', 'Lifecycle', 'contract', 'cancelled', {
      contractId: payload.contractId,
      reason: payload.reason,
      filesModified: payload.filesModified,
    }, sessionId);
  });
  onContract('CONTRACT_SPAWN_GUARD_TRIGGERED', (payload, sessionId) => {
    fireHook(fireOptions, 'Change:contract:spawn-guard', 'Change', 'contract', 'spawn-guard', {
      ...(payload.contractId !== undefined ? { contractId: payload.contractId } : {}),
      agentId: payload.agentId,
      depth: payload.depth,
      activeAgents: payload.activeAgents,
      reason: payload.reason,
    }, sessionId);
  });
  unsubs.push(runtimeBus.on<Extract<import('../../events/communication.js').CommunicationEvent, { type: 'COMMUNICATION_SENT' }>>('COMMUNICATION_SENT', ({ payload, sessionId }) => {
    fireHook(fireOptions, 'Lifecycle:communication:sent', 'Lifecycle', 'communication', 'sent', {
      messageId: payload.messageId,
      fromId: payload.fromId,
      toId: payload.toId,
      scope: payload.scope,
      kind: payload.kind,
      ...(payload.fromRole !== undefined ? { fromRole: payload.fromRole } : {}),
      ...(payload.toRole !== undefined ? { toRole: payload.toRole } : {}),
    }, sessionId);
  }));
  unsubs.push(runtimeBus.on<Extract<import('../../events/communication.js').CommunicationEvent, { type: 'COMMUNICATION_DELIVERED' }>>('COMMUNICATION_DELIVERED', ({ payload, sessionId }) => {
    fireHook(fireOptions, 'Lifecycle:communication:delivered', 'Lifecycle', 'communication', 'delivered', {
      messageId: payload.messageId,
      fromId: payload.fromId,
      toId: payload.toId,
      scope: payload.scope,
      kind: payload.kind,
    }, sessionId);
  }));
  unsubs.push(runtimeBus.on<Extract<import('../../events/communication.js').CommunicationEvent, { type: 'COMMUNICATION_BLOCKED' }>>('COMMUNICATION_BLOCKED', ({ payload, sessionId }) => {
    fireHook(fireOptions, 'Change:communication:blocked', 'Change', 'communication', 'blocked', {
      messageId: payload.messageId,
      fromId: payload.fromId,
      toId: payload.toId,
      scope: payload.scope,
      kind: payload.kind,
      reason: payload.reason,
      ...(payload.fromRole !== undefined ? { fromRole: payload.fromRole } : {}),
      ...(payload.toRole !== undefined ? { toRole: payload.toRole } : {}),
    }, sessionId);
  }));
  unsubs.push(runtimeBus.on<Extract<OpsEvent, { type: 'OPS_CONTEXT_WARNING' }>>('OPS_CONTEXT_WARNING', ({ payload, sessionId }) => {
    const { usage, threshold } = payload;
    const specific = payload.reason === 'safety-buffer' || usage >= threshold ? 'exceeded' : 'warning';
    fireHook(fireOptions, `Change:budget:${specific}` as HookEventPath, 'Change', 'budget', specific, payload, sessionId);
  }));

  return unsubs;
}
