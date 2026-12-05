import type { ConfigManager } from '../../config/manager.js';
import { detachedFromInvocation, type ExecutionModeOwner } from '../../gate/execution-context.js';
import type { RuntimeEventBus } from '../../runtime/events/index.js';
import { evaluateOrchestrationSpawn } from '../../runtime/orchestration/spawn-policy.js';
import type { ContractUnitBinding } from './contract-binding.js';
import { emitManagerAgentWakeRunning, failRejectedAgentRun } from './manager-events.js';
import {
  reserveSharedFleet,
  type AgentExecutionReservation,
  type AgentExecutor,
  type AgentFleetOwnership,
} from './manager-types.js';
import { moveAgentRun, type AgentRecord } from './record.js';

export interface WakeAgentWithSteerDeps {
  readonly agents: ReadonlyMap<string, AgentRecord>;
  readonly restoredContractUnits: ReadonlySet<string>;
  readonly queuedWakes: Set<string>;
  readonly executionModeOwners: WeakMap<AgentRecord, ExecutionModeOwner>;
  readonly executionBoundaries: ReadonlyMap<string, NonNullable<ContractUnitBinding['withCurrentExecution']>>;
  readonly executor: AgentExecutor | null;
  readonly configManager: Pick<ConfigManager, 'get'> | null;
  readonly getRuntimeBus: () => RuntimeEventBus | null;
  readonly hasAdditionalFleetOwnership: boolean;
  readonly fleetOwnership: () => readonly AgentFleetOwnership[];
  readonly fleetCount: () => number;
  readonly reserveExecution: (agentId: string) => AgentExecutionReservation;
  readonly clearAbortedExternalSignal: (agentId: string) => void;
  readonly setOwnedCancellationController: (agentId: string, controller: AbortController) => void;
  readonly summarizeTranscriptTailForWake: (agentId: string) => string | undefined;
  readonly runUnderTriggerSurface: <T>(record: AgentRecord, run: () => T) => T;
}

/**
 * Re-trigger a wedged agent's processing loop with a steer message as input.
 *
 * Only a terminally-FAILED agent is woken by default. Its outward status
 * may precede async cleanup, so the admitted wake waits for that actual
 * invocation before re-entering the executor.
 */
export function wakeAgentWithSteer(
  agentId: string,
  steer: string,
  options: { readonly allowCompleted?: boolean; readonly referenceOnly?: true },
  deps: WakeAgentWithSteerDeps,
): { woke: boolean; reason: string } {
  const referenceOnly = options.referenceOnly === true;
  const record = deps.agents.get(agentId);
  if (!record) return { woke: false, reason: 'unknown-agent' };
  if (deps.restoredContractUnits.has(agentId)) return { woke: false, reason: 'contract-unit-requires-resume' };
  // The record keeps its outcome until the queued run starts (an owned
  // handle's settled snapshot reads it), so the queue itself refuses a second wake.
  if (deps.queuedWakes.has(agentId)) return { woke: false, reason: `a wake for agent ${agentId} is already queued; it starts when the previous run's clean-up ends` };
  const wakeCompleted = record.status === 'completed' && options.allowCompleted === true && Boolean(record.contractUnitId);
  if (record.status !== 'failed' && !wakeCompleted) {
    return { woke: false, reason: `agent status is '${record.status}', not a wedged/failed loop` };
  }
  if (!deps.executor) return { woke: false, reason: 'no executor configured' };
  if (typeof steer !== 'string' || steer.trim().length === 0) {
    return { woke: false, reason: 'empty steer message' };
  }
  const executor = deps.executor;
  // One admission for both compositions: the fleet cap is checked, and the record keeps its previous
  // outcome until the queued run starts (the reserved slot already counts as occupied).
  const admit = (): AgentExecutionReservation => {
    if (deps.configManager) {
      const alreadyOwned = deps.fleetOwnership().some(agent => agent.id === agentId && agent.active);
      const admission = evaluateOrchestrationSpawn({
        configManager: deps.configManager,
        mode: 'manual-batch',
        activeAgents: deps.fleetCount() - (alreadyOwned ? 1 : 0),
        requestedDepth: record.orchestrationDepth,
      });
      if (!admission.allowed) throw new Error(admission.reason ?? 'Fleet capacity reached');
    }
    return deps.reserveExecution(agentId);
  };
  let reservation: AgentExecutionReservation;
  try {
    reservation = deps.hasAdditionalFleetOwnership ? reserveSharedFleet(admit) : admit();
  } catch (error) { return { woke: false, reason: error instanceof Error ? error.message : String(error) }; }
  deps.queuedWakes.add(agentId);
  const { begin, controller, previous } = reservation;
  const start = (): Promise<void> | void => {
    deps.queuedWakes.delete(agentId);
    // Cancellation covers the queued admission too, without aborting an
    // unrelated future wake admitted after this one actually settles.
    if (controller.signal.aborted) return;
    // An aborted engine signal belongs to the ended phase. A fresh wake
    // cannot inherit that old cancellation; a still-live phase keeps its
    // exact external signal identity and authority.
    deps.clearAbortedExternalSignal(agentId);
    deps.setOwnedCancellationController(agentId, controller);
    const priorSummary = deps.summarizeTranscriptTailForWake(agentId);
    const execute = () => {
      if (controller.signal.aborted || record.status === 'cancelled') return Promise.resolve();
      // From here the previous run's outcome no longer describes the record. A
      // boundary that refuses the run never calls this, so the outcome stays.
      record.resumeSteer = { steer, ...(priorSummary ? { priorSummary } : {}), ...(referenceOnly ? { referenceOnly: true as const } : {}) };
      record.error = undefined;
      record.failureStatus = undefined;
      record.failureCode = undefined;
      record.failureRetryAfterMs = undefined;
      record.failureReason = undefined;
      record.turnBudget = undefined;
      record.completedAt = undefined;
      moveAgentRun(record, 'pending');
      // Surfaces dropped every event for a finished run; this marked event is
      // the one that tells them the run lives again.
      emitManagerAgentWakeRunning(deps.getRuntimeBus(), record.id);
      const owner = deps.executionModeOwners.get(record);
      return deps.runUnderTriggerSurface(record, () => detachedFromInvocation(owner, () => executor.runAgent(record)));
    };
    const boundary = deps.executionBoundaries.get(agentId);
    return boundary === undefined ? execute() : boundary(execute);
  };
  let running: Promise<void>;
  try {
    running = previous ? previous.then(start, start) : Promise.resolve(start());
  } catch (error) {
    running = Promise.reject(error);
  }
  begin(running.catch((error) => {
    // The started wake made the record pending; a run the executor already
    // failed itself has reported that, so it is not reported again. A wake
    // refused before it started leaves the previous run's outcome as it was.
    failRejectedAgentRun(deps.getRuntimeBus(), record, error, 'Agent wake rejected after the run had settled');
  }));
  return { woke: true, reason: previous ? 'wake admitted; waiting for prior execution cleanup' : `re-triggered from ${wakeCompleted ? 'completed' : 'failed'} state with steer` };
}
