import { withAgentTurn, type TurnContext } from '../../security/turn-boundary.js';
import { withInputParty, withOtherPartyInput, type TurnInputParty } from '../../security/turn-input-party.js';
import { clearExposure } from '../../security/conversation-exposure.js';
import type { Actor } from '@goodvibes/engine/daemon-api/http-policy';
import type { ExecutionModeOwner } from '../../gate/execution-context.js';
import type { AgentConstructionBinding, ContractOwnerBinding, ContractUnitBinding } from './contract-binding.js';
import { ArchetypeLoader } from '../../agents/archetypes.js';
import { AgentMessageBus } from '../../agents/message-bus.js';
import type { ConfigManager } from '../../config/manager.js';
import type { ConversationMessageSnapshot } from '../../core/conversation.js';
import type { RuntimeEventBus } from '../../runtime/events/index.js';
import type { AgentInput } from './schema.js';
import type { ProviderRegistry } from '../../providers/registry.js';
import { moveAgentRun, type AgentRecord } from './record.js';
import type { AgentWorkDelegation } from './work-delegation.js';
import { OwnedAgentExecutionUnavailableError } from './owned-execution-error.js';
import {
  AGENT_TEMPLATES,
  DEFAULT_CONVERSATION_SNAPSHOT_RETENTION,
  DEFAULT_TERMINAL_AGENT_RETENTION,
  type AgentContractRunner,
  type AgentExecutor,
  type AgentFleetOwnership,
  type AgentManagerDependencies,
  type OwnedAgentExecution,
  type OwnedSpawnContext,
} from './manager-types.js';
import { emitManagerAgentCancelled, emitManagerSpawnGuardTriggered } from './manager-events.js';
import { AgentCancellationBridge, AgentConversationBridge } from './manager-runtime-bridges.js';
import { AgentFleetExecutionTracker } from './manager-fleet-execution.js';
import { executeAgentSpawn } from './manager-spawn.js';
import { spawnOwnedAgent, startDelegatedAgentWork } from './manager-delegated-work.js';
import { wakeAgentWithSteer } from './manager-wake.js';

export type { AgentRecord } from './record.js';
export { OwnedAgentExecutionUnavailableError };
export type { ContractOwnerBinding, ContractUnitBinding } from './contract-binding.js';
export {
  AGENT_TEMPLATES,
  DEFAULT_CONVERSATION_SNAPSHOT_RETENTION,
  DEFAULT_TERMINAL_AGENT_RETENTION,
};
export type {
  AgentContractRunner,
  AgentExecutor,
  AgentFleetOwnership,
  AgentManagerDependencies,
  OwnedAgentExecution,
};

export class AgentManager {
  private agents = new Map<string, AgentRecord>();
  private readonly executionModeOwners = new WeakMap<AgentRecord, ExecutionModeOwner>();
  /** The channel turn an agent was started from: its surface, and its actor when that was a guest. */
  private readonly triggerSurfaces = new WeakMap<AgentRecord, { readonly surface: string; readonly actor?: Actor | undefined }>();
  /** Agents a turn acting on someone else's input started, with who that was (security/turn-input-party.ts). */
  private readonly otherPartySpawns = new WeakMap<AgentRecord, string>();
  /** The caller each of those was started for, when the daemon recorded one (its `madeFor`): whose agent it is. */
  private readonly otherPartyMakers = new WeakMap<AgentRecord, string>();
  /**
   * Agents the owner's own turn (or a run marked as theirs) started: their runs are marked the owner's. Neither here nor above:
   * started where nothing names whose it is, and its runs read as the user's (work with no mark is the user's: security/turn-input-party.ts).
   */
  private readonly ownerPartySpawns = new WeakSet<AgentRecord>();
  /** The turn whose tool call started each agent: its request, and the id work it leaves is recovered against. */
  private readonly spawnTurns = new WeakMap<AgentRecord, TurnContext>();
  private readonly restoredContractUnits = new Set<string>();
  /** Agents with an admitted wake that has not started yet. */
  private readonly queuedWakes = new Set<string>();
  private readonly executionBoundaries = new Map<string, NonNullable<ContractUnitBinding['withCurrentExecution']>>();
  private readonly fleetExecutions = new AgentFleetExecutionTracker();
  private runtimeBus: RuntimeEventBus | null = null;
  private readonly archetypeLoader: Pick<ArchetypeLoader, 'loadArchetype'>;
  private readonly messageBus: Pick<AgentMessageBus, 'registerAgent'> & Partial<Pick<AgentMessageBus, 'unregisterAgent'>>;
  private contractRunner: AgentContractRunner | null;
  /** A terminal program's way to the daemon's runner, in place of a contract runner (setWorkDelegation). */
  private workDelegation: AgentWorkDelegation | null = null;
  /**
   * Whose input an agent of a piece of work acts on, from the work's record (setWorkParty): undefined for an agent no
   * piece of work owns, which keeps the party of the turn that started it.
   */
  private workParty: ((record: AgentRecord) => TurnInputParty | undefined) | null = null;
  private executor: AgentExecutor | null;
  private readonly configManager: Pick<ConfigManager, 'get'> | null;
  private readonly additionalFleetOwnership: (() => readonly AgentFleetOwnership[]) | undefined;
  private readonly conversationBridge: AgentConversationBridge;
  private readonly cancellationBridge = new AgentCancellationBridge();
  private readonly terminalAgentRetention: number;
  private readonly providerRegistry: Pick<ProviderRegistry, 'listModels'> | null;

  constructor(deps: AgentManagerDependencies = {}) {
    this.archetypeLoader = deps.archetypeLoader ?? new ArchetypeLoader();
    this.messageBus = deps.messageBus ?? new AgentMessageBus();
    this.providerRegistry = deps.providerRegistry ?? null;
    this.contractRunner = deps.contractRunner ?? null;
    this.executor = deps.executor ?? null;
    this.configManager = deps.configManager ?? null;
    this.additionalFleetOwnership = deps.additionalFleetOwnership;
    this.conversationBridge = new AgentConversationBridge(
      deps.conversationSnapshotRetention ?? DEFAULT_CONVERSATION_SNAPSHOT_RETENTION,
    );
    this.terminalAgentRetention = Math.max(0, deps.terminalAgentRetention ?? DEFAULT_TERMINAL_AGENT_RETENTION);
  }

  /**
   * Drops the oldest finished records beyond the retention bound. A record with live execution
   * work, a queued wake, or an unfinished child is never dropped, so nothing a running agent
   * still reads disappears.
   */
  private pruneTerminalRecords(): void {
    const terminal = [...this.agents.values()].filter(record =>
      (record.status === 'completed' || record.status === 'failed' || record.status === 'cancelled')
      && !this.fleetExecutions.has(record.id) && !this.queuedWakes.has(record.id));
    const excess = terminal.length - this.terminalAgentRetention;
    if (excess <= 0) return;
    const parentsOfLive = new Set([...this.agents.values()]
      .filter(record => record.status === 'pending' || record.status === 'running')
      .map(record => record.parentAgentId));
    const oldestFirst = terminal.filter(record => !parentsOfLive.has(record.id))
      .sort((a, b) => (a.completedAt ?? a.startedAt) - (b.completedAt ?? b.startedAt));
    for (const record of oldestFirst.slice(0, excess)) {
      const id = record.id;
      this.agents.delete(id);
      // The bus keeps an identity and an inbox per agent; they go with the record.
      this.messageBus.unregisterAgent?.(id);
      this.executionBoundaries.delete(id);
      this.restoredContractUnits.delete(id);
      this.conversationBridge.delete(id);
      this.cancellationBridge.deleteAll(id);
      // What the agent's run read goes with its record (security/conversation-exposure.ts).
      clearExposure(`agent:${id}`);
    }
  }

  setRuntimeBus(runtimeBus: RuntimeEventBus | null): void {
    this.runtimeBus = runtimeBus;
  }

  /**
   * Be told each time an agent slot of this fleet becomes free: one of this
   * manager's executions settled (its cleanup included), or an owner counted
   * through additionalFleetOwnership reported a release with
   * {@link notifyFleetSlotReleased}. A listener runs after the slot no longer
   * counts, so {@link hasFleetCapacity} already sees it. Returns the unsubscribe.
   */
  onFleetSlotReleased(listener: () => void): () => void {
    return this.fleetExecutions.onFleetSlotReleased(listener);
  }

  /** A slot of this fleet became free; also called by the owners counted through additionalFleetOwnership. */
  notifyFleetSlotReleased(): void {
    this.fleetExecutions.notifyFleetSlotReleased();
  }

  /** Local read-only occupancy; never recursively consults sibling views. */
  fleetOwnership(): readonly AgentFleetOwnership[] {
    return this.fleetExecutions.fleetOwnership(this.agents);
  }

  /**
   * The one count fleet.maxSize is checked against, by every admission (spawn,
   * batch spawn, wake, the elastic pool, a hosted ACP session).
   */
  fleetCount(): number {
    return this.fleetExecutions.fleetCount(this.agents, this.queuedWakes, this.additionalFleetOwnership);
  }

  /** Whether a top-level spawn would find a free agent slot now. */
  hasFleetCapacity(): boolean {
    return this.fleetExecutions.hasFleetCapacity(
      this.configManager,
      this.agents,
      this.queuedWakes,
      this.additionalFleetOwnership,
    );
  }

  /**
   * Refuses a spawn requested by a contract leaf: a unit's
   * sub-agent or the contract planner never spawns agents of its own; the
   * contract plans sub-work. Emits CONTRACT_SPAWN_GUARD_TRIGGERED and throws.
   */
  guardContractLeafSpawn(requesterAgentId: string | undefined): void {
    if (requesterAgentId === undefined) return;
    const requester = this.agents.get(requesterAgentId);
    if (!requester?.contractId || requester.contractRole === 'owner' || requester.contractRole === undefined) return;
    const reason = requester.contractRole === 'unit'
      ? 'units are leaves; the contract plans sub-work'
      : 'the contract planner is read-only; the contract plans sub-work';
    emitManagerSpawnGuardTriggered(this.runtimeBus, {
      agentId: requester.id,
      traceAgentId: requester.id,
      contextAgentId: requester.id,
      contractId: requester.contractId,
      depth: requester.orchestrationDepth + 1,
      activeAgents: this.fleetCount(),
      reason,
    });
    throw new Error(reason);
  }

  /**
   * Spawn an agent. `binding` marks it as a contract unit's sub-agent (the
   * phase runner passes it for a contract work item) or as a contract's owner
   * record (the contract runner passes it). A spawn with neither binding and
   * without `outsideContract` becomes the owner of a new contract through the
   * composed contract runner's startForOwner, and runs no executor.
   */
  spawn(input: AgentInput, spawnBinding?: AgentConstructionBinding): AgentRecord {
    return this.spawnInternal(input, spawnBinding);
  }

  /**
   * Captures one spawn's cancellation and genuine settlement before publishing
   * it. A legacy contract driver is refused before any record/event/work exists.
   */
  spawnOwned(input: AgentInput, options: { readonly signal?: AbortSignal | undefined } = {}): OwnedAgentExecution {
    return spawnOwnedAgent(input, options, {
      getContractRunner: () => this.contractRunner,
      getRuntimeBus: () => this.runtimeBus,
      delegatesToDaemon: () => this.delegatesToDaemon(),
      startDelegatedWork: (record, signal) => startDelegatedAgentWork(record, signal, {
        workDelegation: this.workDelegation!,
        runtimeBus: this.runtimeBus,
        otherParty: this.otherPartySpawns.get(record),
      }),
      spawnWithOwnedContext: (normalizedInput, owned) => this.spawnInternal(normalizedInput, undefined, owned),
    });
  }

  private spawnInternal(input: AgentInput, spawnBinding?: AgentConstructionBinding, owned?: OwnedSpawnContext): AgentRecord {
    return executeAgentSpawn(input, spawnBinding, owned, {
      agents: this.agents,
      executionModeOwners: this.executionModeOwners,
      triggerSurfaces: this.triggerSurfaces,
      otherPartySpawns: this.otherPartySpawns,
      otherPartyMakers: this.otherPartyMakers,
      ownerPartySpawns: this.ownerPartySpawns,
      spawnTurns: this.spawnTurns,
      executionBoundaries: this.executionBoundaries,
      archetypeLoader: this.archetypeLoader,
      messageBus: this.messageBus,
      configManager: this.configManager,
      providerRegistry: this.providerRegistry,
      contractRunner: this.contractRunner,
      workDelegation: this.workDelegation,
      executor: this.executor,
      getRuntimeBus: () => this.runtimeBus,
      hasAdditionalFleetOwnership: Boolean(this.additionalFleetOwnership),
      delegatesToDaemon: () => this.delegatesToDaemon(),
      guardContractLeafSpawn: (requesterId) => this.guardContractLeafSpawn(requesterId),
      fleetCount: () => this.fleetCount(),
      hasLiveExecution: (id) => this.fleetExecutions.has(id),
      pruneTerminalRecords: () => this.pruneTerminalRecords(),
      reserveExecution: (id) => this.fleetExecutions.reserve(id, (reclaimedId) => this.cancellationBridge.deleteOwned(reclaimedId)),
      setOwnedCancellationController: (id, controller) => this.cancellationBridge.setOwnedController(id, controller),
      contractSessionId: (contractId) => this.contractSessionId(contractId),
      contractSpendingSource: (contractId) => this.contractSpendingSource(contractId),
      runUnderTriggerSurface: (record, run) => this.runUnderTriggerSurface(record, run),
    });
  }

  /**
   * Joins admitted executor/contract work, including async finally cleanup.
   * Cancellation and outward terminal statuses are deliberately not evidence.
   * A later independent wake after this barrier is a new execution.
   */
  join(agentId: string): Promise<void> {
    return this.fleetExecutions.join(agentId);
  }

  /** Re-trigger a wedged agent's processing loop with a steer message as input. */
  wakeWithSteer(agentId: string, steer: string, options: { readonly allowCompleted?: boolean; readonly referenceOnly?: true } = {}): { woke: boolean; reason: string } {
    return wakeAgentWithSteer(agentId, steer, options, {
      agents: this.agents,
      restoredContractUnits: this.restoredContractUnits,
      queuedWakes: this.queuedWakes,
      executionModeOwners: this.executionModeOwners,
      executionBoundaries: this.executionBoundaries,
      executor: this.executor,
      configManager: this.configManager,
      getRuntimeBus: () => this.runtimeBus,
      hasAdditionalFleetOwnership: Boolean(this.additionalFleetOwnership),
      fleetOwnership: () => this.fleetOwnership(),
      fleetCount: () => this.fleetCount(),
      reserveExecution: (id) => this.fleetExecutions.reserve(id, (reclaimedId) => this.cancellationBridge.deleteOwned(reclaimedId)),
      clearAbortedExternalSignal: (id) => this.cancellationBridge.clearAbortedExternal(id),
      setOwnedCancellationController: (id, controller) => this.cancellationBridge.setOwnedController(id, controller),
      summarizeTranscriptTailForWake: (id) => this.conversationBridge.summarizeTranscriptTailForWake(id),
      runUnderTriggerSurface: (record, run) => this.runUnderTriggerSurface(record, run),
    });
  }

  /**
   * Runs as a turn of the agent itself: under the surface (and guest actor)
   * it was started for, so an owner-started agent runs as the owner's even
   * when the waker is a channel turn; with its own id as the caller, so what
   * it spawns names it as the parent; with the request it was started for.
   */
  private runUnderTriggerSurface<T>(record: AgentRecord, run: () => T): T {
    const trigger = this.triggerSurfaces.get(record);
    const spawnTurn = this.spawnTurns.get(record);
    const turn = (): T => withAgentTurn({
      agentId: record.id,
      surface: trigger?.surface,
      ...(trigger?.actor !== undefined ? { actor: trigger.actor } : {}),
      sessionId: record.sessionId ?? spawnTurn?.ownerSessionId ?? null,
      requestText: spawnTurn?.requestText ?? null,
    }, run);
    // An agent of a piece of work acts as whoever caused that work, read from its record now (the owner's approval since
    // it started counts), never as whatever scope started or woke it.
    const workParty = this.workParty?.(record);
    if (workParty !== undefined) return withInputParty(workParty, turn);
    const otherParty = this.otherPartySpawns.get(record);
    if (otherParty !== undefined) return withOtherPartyInput(otherParty, turn);
    // Started by the owner's own turn or a run marked the owner's: the owner's. Started where nothing named whose it is: read from its
    // own turn, which carries no mark of someone else's input (security/turn-input-party.ts: the user's).
    return this.ownerPartySpawns.has(record) ? withInputParty({ party: 'owner' }, turn) : turn();
  }

  /** The id of the turn whose call started an agent; undefined for an agent no turn started (a schedule, a channel spawn outside one). */
  requestTurnOf(agentId: string): string | undefined {
    const record = this.agents.get(agentId);
    return record ? this.spawnTurns.get(record)?.turnId : undefined;
  }

  getStatus(id: string): AgentRecord | null {
    return this.agents.get(id) ?? null;
  }

  /**
   * The caller an agent was started for when that was not the user (its turn's `madeFor`, security/turn-input-party.ts):
   * a guest's or a peer's, never one of the user's credentials. Undefined for the user's and for one nobody recorded.
   * The one reach rule reads it (daemon/record-owners.ts): such a caller stops or retries only its own.
   */
  madeByOf(id: string): string | undefined {
    const record = this.agents.get(id);
    return record ? this.otherPartyMakers.get(record) : undefined;
  }

  cancel(id: string, kind: 'interrupt' | 'kill' = 'kill'): boolean {
    const record = this.agents.get(id);
    if (!record) return false;
    const cancelRecord = moveAgentRun(record, 'cancelled');
    if (cancelRecord) {
      record.terminationKind = kind;
      record.completedAt = Date.now();
    }
    const abortedActiveSlot = this.fleetExecutions.abortSlots(id);
    // Outward failure/completion can precede finally cleanup. The abort above
    // still reaches it without rewriting the terminal record or emitting twice.
    if (cancelRecord) {
      this.cancellationBridge.abortOwnedController(id);
      emitManagerAgentCancelled(this.runtimeBus, record.id, 'operator cancellation');
    }
    this.agents.set(id, record);
    // True only when the cancellation took effect: the run moved to cancelled, or live work for it was aborted.
    // A record that had already finished has nothing left to stop.
    return cancelRecord || abortedActiveSlot;
  }

  /** Register the live conversation-snapshot source for a running agent (conversation-snapshot bridge). */
  registerConversationSource(agentId: string, source: (last?: number) => ConversationMessageSnapshot[]): void {
    this.conversationBridge.register(agentId, source);
  }

  /** Cooperative cancellation bridge: register an orchestration engine's AbortSignal for a work item's current agent. */
  registerCancellationSignal(agentId: string, signal: AbortSignal): void {
    this.cancellationBridge.register(agentId, signal);
  }

  /** Drop the registered signal + owned controller once the run ends (success, failure, or cancel). Safe to call unconditionally. */
  releaseCancellationSignal(agentId: string, expectedSignal?: AbortSignal): void {
    this.cancellationBridge.release(agentId, this.fleetExecutions.has(agentId), expectedSignal);
  }

  /** The cancellation signal for an agent's in-flight work. */
  getCancellationSignal(agentId: string): AbortSignal | undefined {
    return this.cancellationBridge.get(agentId);
  }

  /** Release the live source for an agent whose run has ended, freezing one final snapshot into the bounded retention ring. */
  releaseConversationSource(agentId: string): void {
    this.conversationBridge.release(agentId);
  }

  /** The conversation-snapshot tab attach point: a full-fidelity conversation history for a fleet agent. */
  getConversationSnapshot(agentId: string, options: { readonly last?: number | undefined } = {}): ConversationMessageSnapshot[] {
    return this.conversationBridge.getSnapshot(agentId, options);
  }

  listByGraph(graphId: string): AgentRecord[] {
    return this.list().filter((agent) => agent.orchestrationGraphId === graphId);
  }

  cancelSubtree(rootAgentId: string): string[] {
    const cancelled: string[] = [];
    const queue = [rootAgentId];
    const seen = new Set<string>();
    while (queue.length > 0) {
      const currentId = queue.shift()!;
      if (seen.has(currentId)) continue;
      seen.add(currentId);
      const record = this.agents.get(currentId);
      if (!record) continue;
      if (this.cancel(currentId)) cancelled.push(currentId);
      for (const child of this.agents.values()) {
        if (child.parentAgentId === currentId) queue.push(child.id);
      }
    }
    return cancelled;
  }

  cancelGraph(graphId: string): string[] {
    const cancelled: string[] = [];
    for (const agent of this.listByGraph(graphId)) {
      if (this.cancel(agent.id)) cancelled.push(agent.id);
    }
    return cancelled;
  }

  /** Every record, or with `sessionId` only the agents that session started (AgentRecord.sessionId). */
  list(filter?: { readonly sessionId?: string | undefined }): AgentRecord[] {
    const records = Array.from(this.agents.values());
    const sessionId = filter?.sessionId;
    return sessionId === undefined ? records : records.filter((agent) => agent.sessionId === sessionId);
  }

  /** The session that started a contract, read from its owner record. */
  private contractSessionId(contractId: string): string | undefined {
    for (const agent of this.agents.values()) {
      if (agent.contractId === contractId && agent.contractRole === 'owner') return agent.sessionId;
    }
    return undefined;
  }

  /** What a contract's spending is for: its owner record's (the work, or the schedule or session that started it). */
  private contractSpendingSource(contractId: string): string | undefined {
    for (const agent of this.agents.values()) {
      if (agent.contractId === contractId && agent.contractRole === 'owner') return agent.spendingSource;
    }
    return undefined;
  }

  listByCohort(cohort: string): AgentRecord[] {
    return [...this.agents.values()].filter((agent) => agent.cohort === cohort);
  }

  /** The agents still pending or running. */
  listActive(): AgentRecord[] {
    return [...this.agents.values()].filter((agent) => agent.status === 'pending' || agent.status === 'running');
  }

  /**
   * Forgets every record, running ones included: a running agent keeps running
   * with nothing left to list, message or cancel it. A caller that replaces the
   * records (loading a saved session) refuses first while {@link listActive} is not empty.
   */
  clear(): void {
    for (const id of this.agents.keys()) clearExposure(`agent:${id}`);
    this.agents.clear();
    this.executionBoundaries.clear();
    this.restoredContractUnits.clear();
    this.conversationBridge.clear();
  }

  exportState(): AgentRecord[] {
    return [...this.agents.values()].map((agent) => {
      const { fullOutput, ...rest } = agent;
      return {
        ...rest,
        ...(agent.status === 'running' || agent.status === 'pending'
          ? { status: 'failed' as const, error: agent.error ?? 'interrupted by a restart' }
          : {}),
      };
    });
  }

  importState(records: AgentRecord[]): void {
    for (const record of records) {
      if (record.status === 'running' || record.status === 'pending' || this.executionBoundaries.has(record.id)) continue;
      // A serialized record cannot carry the live native execution fence. The contract runner
      // must recover its checkpoint and obtain current authority before creating a fresh unit.
      if (record.contractUnitId !== undefined) this.restoredContractUnits.add(record.id);
      this.agents.set(record.id, record);
    }
  }

  setExecutor(executor: AgentExecutor | null): void {
    this.executor = executor;
  }

  /** Composes the contract runner that spawns not outside every contract start through. */
  setContractRunner(runner: AgentContractRunner | null): void {
    this.contractRunner = runner;
  }

  /**
   * A terminal program's way to the daemon's runner (work-delegation.ts): with it, a spawn that is not outside every
   * contract becomes a piece of work on the daemon, not a contract here. A program composes it and no contract runner.
   */
  setWorkDelegation(delegation: AgentWorkDelegation | null): void {
    this.workDelegation = delegation;
  }

  /**
   * The daemon's runner of a project's work: whose input each agent of a piece of work acts on, read from that work's
   * record at every run and wake (work-plans.ts `WorkCause`); undefined for an agent no piece of work owns.
   */
  setWorkParty(resolver: ((record: AgentRecord) => TurnInputParty | undefined) | null): void {
    this.workParty = resolver;
  }

  /** True when spawns that are not outside every contract are handed to the daemon as work (a terminal program). */
  delegatesToDaemon(): boolean {
    return this.workDelegation !== null && this.contractRunner === null;
  }

  /**
   * Stop following the work handed to the daemon (a headless run ending or cancelled): each runs on on the daemon and
   * its result waits in Work; a cancel of their records after this never stops a work.
   */
  stopFollowingDelegatedWork(): void {
    this.workDelegation?.close?.();
  }
}
