import type { ConfigManager } from '../../config/manager.js';
import { evaluateOrchestrationSpawn } from '../../runtime/orchestration/spawn-policy.js';
import { logger } from '../../utils/logger.js';
import { summarizeError } from '../../utils/error-display.js';
import { OwnedScope } from '../../utils/owned-work.js';
import type { AgentRecord } from './record.js';
import type {
  AgentExecutionReservation,
  AgentExecutionSlot,
  AgentExecutionState,
  AgentFleetOwnership,
} from './manager-types.js';

/**
 * Tracks live per-agent execution scopes/slots and fleet slot release notifications.
 */
export class AgentFleetExecutionTracker {
  /** Actual per-agent invocations; terminal records alone do not prove cleanup. */
  private readonly executions = new Map<string, AgentExecutionState>();
  /** Told when a fleet slot becomes free (onFleetSlotReleased). */
  private readonly fleetSlotListeners = new Set<() => void>();

  has(agentId: string): boolean {
    return this.executions.has(agentId);
  }

  onFleetSlotReleased(listener: () => void): () => void {
    this.fleetSlotListeners.add(listener);
    return () => { this.fleetSlotListeners.delete(listener); };
  }

  notifyFleetSlotReleased(): void {
    for (const listener of [...this.fleetSlotListeners]) {
      try {
        listener();
      } catch (error) {
        logger.warn('AgentManager: a fleet slot listener failed', { error: summarizeError(error) });
      }
    }
  }

  reserve(agentId: string, onReclaimed: (agentId: string) => void): AgentExecutionReservation {
    let state = this.executions.get(agentId);
    if (!state) {
      state = { work: new OwnedScope('agent execution'), slots: new Set() };
      this.executions.set(agentId, state);
    }
    const owner = state;
    const previous = owner.tail;
    let begin!: (operation: PromiseLike<void> | void) => void;
    const settled = new Promise<void>((resolve) => { begin = resolve; });
    const slot: AgentExecutionSlot = { settled, controller: new AbortController(), active: true };
    const release = (): void => {
      slot.active = false;
      this.notifyFleetSlotReleased();
    };
    void settled.then(release, release);
    owner.slots.add(slot);
    owner.tail = settled;
    const reclaim = (): void => {
      owner.slots.delete(slot);
      // Identity plus actual idleness prevents an old cleanup from removing a
      // newer admission. clear() does not drop still-live execution ownership.
      if (owner.work.idle && this.executions.get(agentId) === owner) {
        this.executions.delete(agentId);
        onReclaimed(agentId);
      }
    };
    void owner.work.run('agent execution', () => settled).then(reclaim, reclaim);
    return { begin, controller: slot.controller, previous, slot };
  }

  join(agentId: string): Promise<void> {
    return this.executions.get(agentId)?.work.join() ?? Promise.resolve();
  }

  /**
   * Snapshot and abort all currently admitted slots for `agentId`.
   * Returns whether any slot was still active.
   */
  abortSlots(agentId: string): boolean {
    // Snapshot admission before abort listeners run: they may admit a later
    // independent wake, which this cancellation must not accidentally inherit.
    const slots = [...(this.executions.get(agentId)?.slots ?? [])];
    for (const slot of slots) slot.controller.abort();
    return slots.some(slot => slot.active);
  }

  /** Local read-only occupancy; never recursively consults sibling views. */
  fleetOwnership(agents: ReadonlyMap<string, AgentRecord>): readonly AgentFleetOwnership[] {
    const ids = new Set([...agents.keys(), ...this.executions.keys()]);
    return Object.freeze([...ids].map(id => {
      const status = agents.get(id)?.status;
      const active = status === 'pending' || status === 'running'
        || [...(this.executions.get(id)?.slots ?? [])].some(slot => slot.active);
      return Object.freeze({ id, active });
    }));
  }

  fleetCount(
    agents: ReadonlyMap<string, AgentRecord>,
    queuedWakes: ReadonlySet<string>,
    additionalFleetOwnership: (() => readonly AgentFleetOwnership[]) | undefined,
  ): number {
    const active = new Set<string>();
    for (const agent of this.fleetOwnership(agents)) if (agent.active) active.add(agent.id);
    for (const id of queuedWakes) active.add(id);
    for (const agent of additionalFleetOwnership?.() ?? []) if (agent.active) active.add(agent.id);
    return active.size;
  }

  hasFleetCapacity(
    configManager: Pick<ConfigManager, 'get'> | null,
    agents: ReadonlyMap<string, AgentRecord>,
    queuedWakes: ReadonlySet<string>,
    additionalFleetOwnership: (() => readonly AgentFleetOwnership[]) | undefined,
  ): boolean {
    if (!configManager) return true;
    const decision = evaluateOrchestrationSpawn({
      configManager,
      mode: 'manual-batch',
      activeAgents: this.fleetCount(agents, queuedWakes, additionalFleetOwnership),
      requestedDepth: 0,
    });
    return decision.allowed || decision.boundCap?.key !== 'fleet.maxSize';
  }
}
