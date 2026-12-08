/**
 * Live process registry, one queryable + subscribable aggregation
 * surface over the already-composed runtime managers. ZERO new store state:
 * every query is an aggregate-on-read over the managers' in-memory maps, and
 * the only registry-owned mutable state is the agent activity side-table fed
 * by EXISTING runtime-bus 'agents' events (no new event contract).
 *
 * The contract tree comes from the contract runner's views (contract, group
 * and unit nodes, docs/design/contract-runner.md section 8.3); every other
 * family from its own manager.
 */

import type { AgentManager, AgentRecord } from '../../tools/agent/manager.js';
import type { ContractRunner } from '../../contract/runner.js';
import { qualifyId } from '../../contract/fleet-controls.js';
import type { ContractView } from '../../contract/types.js';
import type { ProcessManager } from '../../tools/shared/process-manager.js';
import type { WatcherRegistry } from '../../watchers/registry.js';
import type {
  ScheduleEntry,
  ScheduleManager,
  HookActionManager,
  WorkflowManager,
} from '../../tools/workflow/index.js';
import type { AutomationManager } from '../../automation/index.js';
import type { ApprovalBroker } from '../../control-plane/approval-broker.js';
import type { SharedSessionBroker } from '../../control-plane/session-broker.js';
import type { AgentMessageBus } from '../../agents/message-bus.js';
import type { RuntimeEventBus, RuntimeEventEnvelope } from '../events/index.js';
import type { TurnEvent } from '../../../events/turn.js';
import type {
  FleetQueryFilter,
  FleetSnapshot,
  NativeFleetSource,
  ProcessKillOptions,
  ProcessControlFailure,
  ProcessNode,
  ProcessOrigin,
  ProcessRegistry,
  ProcessState,
  ProcessUsage,
  SteerOptions,
  SteerResult,
} from './types.js';
import type { AgentActivityEntry, AgentAdapterContext } from './adapters/agent.js';
import { adaptAgent } from './adapters/agent.js';
import {
  adaptContract,
  adaptContractGroup,
  adaptContractUnit,
  allContractUnits,
  contractGroupNodeId,
  contractNodeId,
  contractUnitNodeId,
  repriceContractOwnerNode,
} from './adapters/contract.js';
import { adaptWorkflow } from './adapters/workflow.js';
import { adaptHookAction } from './adapters/hook-action.js';
import { adaptSchedule, scheduleNodeId } from './adapters/schedule.js';
import { adaptWatcher, watcherServes } from './adapters/watcher.js';
import { adaptWatcherTrigger } from './adapters/watcher-trigger.js';
import type { TriggerManager as WatcherTriggerManager } from '../../triggers/manager.js';
import { adaptBackgroundProcess } from './adapters/background-process.js';
import { adaptAutomationJob, automationJobNodeId, isAutomationJobRaw } from './adapters/automation.js';
import type { CodeIndexProcessSource } from './adapters/code-index.js';
import { adaptCodeIndex, codeIndexNodeId } from './adapters/code-index.js';
import { acpHostNodeId, adaptHostedAcpAgent, killHostedAcpNode, steerHostedAcpNode } from './adapters/acp-host.js';
import {
  adaptHostedHarness,
  hostedHarnessNodeId,
  interruptHostedHarnessNode,
  isHostedHarnessRaw,
  killHostedHarnessNode,
  steerHostedHarnessNode,
} from './adapters/hosted-harness.js';
import { adaptObservedAgent, observedNodeId, steerObservedNode } from './adapters/observed.js';
import type { ObservedAgentSource } from './observed/source.js';
import type { AcpHostService } from '../../acp/host.js';
import type { HostedHarnessManager } from '../../harnesses/index.js';
import { DEFAULT_STALL_TELL_MS, HeadlineTable, deriveStallTell } from './headlines.js';
import { isTerminalProcessState } from './terminal-states.js';
import { hasSourceSeedListeners, notifySourceSeed } from './source-seed-bus.js';
import { logger } from '../../utils/logger.js';
import { outsideEveryCall } from '../../utils/outside-every-call.js';
import { summarizeError } from '../../utils/error-display.js';

/** Default stalled threshold: running agent with no bus activity for this long → 'stalled'. */
export const DEFAULT_STALLED_THRESHOLD_MS = 20_000;
/** Default coalesced tick interval for subscriber notification while something changed. */
export const DEFAULT_TICK_INTERVAL_MS = 750;
/**
 * With a runtime bus, how often the fleet is rebuilt when no bus event marked
 * it changed: the one refresh for sources that announce nothing (background
 * processes, watchers, observed foreign agents).
 */
export const DEFAULT_SLOW_REFRESH_MS = 5_000;

/** Bus domains whose events change what the fleet shows; any event on them marks it for a rebuild. */
const FLEET_SOURCE_DOMAINS = ['agents', 'contracts', 'tasks', 'gate', 'watchers', 'automation', 'session'] as const;
/**
 * TTL for a steer message, deliberately much larger than
 * AgentMessageBus's own DEFAULT_TTL_MS (5 min, message-bus-core.ts). A
 * steer queued against an agent mid long-running tool call (build, test
 * suite) must survive the wait for that tool to return rather than
 * silently expiring before the agent reaches its next turn boundary.
 */
export const STEER_TTL_MS = 30 * 60 * 1000;

/** States in which a node is doing work a daemon restart would cut short. */
const IN_FLIGHT_STATES: readonly ProcessState[] = [
  'thinking', 'executing-tool', 'awaiting-approval', 'streaming', 'stalled', 'retrying', 'queued',
];

/**
 * Node kinds that never hold work a restart would cut short. A watcher is a
 * standing source the daemon re-arms at start: starting shows as `queued` and
 * a degraded one as `stalled`, and a restart is usually what clears it.
 * Observed external sessions are not ours to protect.
 */
const NOT_IN_FLIGHT_KINDS: ReadonlySet<ProcessNode['kind']> = new Set(['observed-external', 'watcher']);

/**
 * Ids of the owned work now in flight: agents, contracts, automation runs,
 * trigger runs, background processes and hosted agents. Empty means the
 * daemon is idle.
 */
export function inFlightWorkIds(registry: Pick<ProcessRegistry, 'query'>): string[] {
  return registry.query({ states: IN_FLIGHT_STATES }).nodes
    .filter((node) => !NOT_IN_FLIGHT_KINDS.has(node.kind))
    .map((node) => node.id);
}

/** Injectable timer seam so tests can drive/observe the coalesced tick. */
export interface RegistryTimers {
  setInterval(callback: () => void, intervalMs: number): unknown;
  clearInterval(handle: unknown): void;
}

/**
 * Narrow structural deps, a pick of each manager's read/control surface, NOT
 * the whole RuntimeServices, so the registry stays testable with stubs and
 * cannot participate in a construction cycle.
 */
export interface ProcessRegistryDeps {
  readonly agentManager: Pick<AgentManager, 'list' | 'cancel'> & Partial<Pick<AgentManager, 'wakeWithSteer'>>;
  /**
   * The contract runner: its views become contract, contract-group and
   * contract-unit nodes, and a contract kill cancels through it.
   */
  /** `fleetControls` is read for merge conflicts; a runner without it shows none. */
  /** Absent in a graph that runs no contracts (a terminal program): the fleet then lists none. */
  readonly contractRunner?: (Pick<ContractRunner, 'list' | 'cancel'> & { readonly fleetControls?: ContractRunner['fleetControls'] | undefined }) | undefined;
  readonly processManager: Pick<ProcessManager, 'list' | 'stop' | 'getStatus'>;
  /** `awaitingOwner` names the platform watchers this process only restored from the store; a registry without it lists every record. */
  readonly watcherRegistry: Pick<WatcherRegistry, 'list' | 'stopWatcher'> & Partial<Pick<WatcherRegistry, 'awaitingOwner'>>;
  readonly workflow: {
    readonly workflowManager: Pick<WorkflowManager, 'list' | 'cancel'>;
    /** `enable` backs ProcessRegistry.resume(), the inverse of `disable`'s interrupt/pause. */
    readonly hookActions: Pick<HookActionManager, 'list' | 'remove' | 'disable' | 'enable'>;
    readonly scheduleManager: Pick<ScheduleManager, 'list' | 'remove' | 'disable' | 'enable'>;
  };
  /**
   * Optional: the trigger family's supervisor (stream watchers, condition
   * checks, on-exit process triggers). When present its records fold in as
   * 'trigger' nodes; the workflow tool's hook actions are 'hook-action' nodes,
   * so the kind alone routes a control verb to its manager. Absent (the default, and the
   * case whenever watchers.triggers.enabled is false) ⇒ exactly today's
   * behavior: zero extra nodes, no new capability.
   */
  readonly triggerSupervisor?: Pick<WatcherTriggerManager, 'list' | 'cancel' | 'reset'> | undefined;
  /** Optional: awaiting-approval derivation. Non-control-plane runtimes still build a fleet. */
  readonly approvalBroker?: Pick<ApprovalBroker, 'listApprovals'> | undefined;
  /** Optional: populates ProcessNode.sessionRef.sessionId (tab attach point). */
  readonly sessionBroker?: Pick<SharedSessionBroker, 'listSessions'> | undefined;
  /**
   * Optional: the repo source-tree code index.
   * When present, its build/idle state surfaces as a single 'code-index'
   * ProcessNode. Without this dep the fleet degrades to exactly today's
   * behavior, zero code-index nodes, no new capability.
   */
  readonly codeIndexService?: CodeIndexProcessSource | undefined;
  /** Optional: hosted third-party ACP agents fold in as 'acp-agent' nodes (steer = next prompt, kill = stop, permission ask = awaiting-approval). Absent ⇒ exactly today's behavior. */
  readonly acpHost?: Pick<AcpHostService, 'list' | 'prompt' | 'stop'> | undefined;
  /** Optional: ToS-safe native CLI hosted harnesses (Claude Code SDK, Codex app-server, Antigravity agy, OpenCode) fold in as steerable, interruptible, stoppable fleet rows. */
  readonly hostedHarnesses?: Pick<HostedHarnessManager, 'list' | 'steer' | 'interrupt' | 'stop'> | undefined;
  /** Optional: externally-launched agents observed read-only on the host fold in as 'observed-external' rows (steer = the foreign session's own channel, e.g. tmux; stop never offered; NOT counted against fleet.maxSize). Absent ⇒ exactly today's behavior. */
  readonly observedAgents?: (Pick<ObservedAgentSource, 'list' | 'steer'> & Partial<Pick<ObservedAgentSource, 'onRefresh'>>) | undefined;
  /**
   * Optional: folds `/schedule` automation jobs
   * (platform/automation, a SEPARATE subsystem from the workflow-tool's
   * ScheduleManager above) into the fleet as 'schedule'-kind nodes, see
   * adapters/automation.ts. Without this dep the fleet degrades to exactly
   * today's behavior, zero automation-job nodes, no new capability.
   */
  readonly automationManager?: Pick<AutomationManager, 'listJobs' | 'setEnabled' | 'removeJob'> | undefined;
  /**
   * Optional: backs `steer()` and the `steerable` capability. The
   * bus already exists in the composed runtime and already feeds every
   * in-process agent's per-turn inbox drain (orchestrator-runner.ts), this
   * just hands the registry a narrow `send`-only pick of it. Without this
   * dep, steer() always refuses and steerable is false everywhere
   * (graceful degrade, matches the approvalBroker/sessionBroker pattern).
   */
  readonly messageBus?: Pick<AgentMessageBus, 'send'> | undefined;
  /** Optional: feeds the fine-grained agent activity side-table. Without it the registry degrades to coarse states. */
  readonly runtimeBus?: RuntimeEventBus | undefined;
  /** Optional: honest cost pricing. Return null when the model is unknown, NEVER fabricate. */
  readonly priceUsage?: ((model: string | undefined, usage: ProcessUsage, provider?: string | undefined) => number | null) | undefined;
  /** Optional: provenance for the same resolution priceUsage prices with (costSource + as-of date on priced nodes). */
  readonly priceProvenance?: ((model: string | undefined, provider?: string | undefined) => { readonly source: 'user' | 'provider' | 'catalog'; readonly asOf?: string | undefined } | null) | undefined;
  readonly now?: (() => number) | undefined;
  readonly stalledThresholdMs?: number | undefined;
  /** Stall-tell threshold: a live node quiet this long gains the marker (default 5 min). */
  readonly stallTellMs?: number | undefined;
  readonly tickIntervalMs?: number | undefined;
  /** With a runtime bus: the rebuild period when no event marked a change (default 5 s). */
  readonly slowRefreshMs?: number | undefined;
  readonly timers?: RegistryTimers | undefined;
}

const defaultTimers: RegistryTimers = {
  setInterval: (callback, intervalMs) => {
    const handle = setInterval(callback, intervalMs);
    // Unref at the creation site so a dangling tick never keeps the process
    // alive if a consumer forgets to dispose. The registry also unrefs the
    // returned handle via unrefHandle() for injected timer impls; this inline
    // unref keeps the raw setInterval site self-contained (invariant guard).
    handle.unref?.();
    return handle;
  },
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

function unrefHandle(handle: unknown): void {
  if (handle !== null && typeof handle === 'object' && 'unref' in handle) {
    const unref = (handle as { unref: unknown }).unref;
    if (typeof unref === 'function') (unref as () => void).call(handle);
  }
}

/**
 * Change signature over the fields that constitute a MATERIAL change.
 * Deliberately excludes elapsedMs/capturedAt/activity.at, continuously
 * varying derived values must not wake subscribers every tick.
 * Joined with an escaped NUL so no printable field value can collide.
 */
function snapshotSignature(nodes: readonly ProcessNode[]): string {
  const parts: string[] = [];
  for (const node of nodes) {
    parts.push(
      node.id,
      node.kind,
      node.parentId ?? '',
      node.state,
      node.label,
      String(node.completedAt ?? ''),
      node.usage
        ? `${node.usage.inputTokens}:${node.usage.outputTokens}:${node.usage.toolCallCount}:${node.usage.turnCount}`
        : '',
      node.currentActivity ? `${node.currentActivity.kind}=${node.currentActivity.text}` : '', node.needsAttention ? `!${node.needsAttention.reason}` : '',
      String(node.costUsd ?? ''),
      node.costState,
      node.sessionRef?.sessionId ?? '',
      node.controlFailure ? `${node.controlFailure.op}@${node.controlFailure.at}` : '',
    );
  }
  return parts.join('\u0000');
}

/**
 * Attention detail for each work item that failed to merge, keyed by its
 * qualified id (`<contractId>:<unitId>`, the id the conflicts verbs use; a
 * unit and its engine item share one local id): the first conflicting file,
 * else the item title.
 */
function conflictedUnitDetails(controls: ReturnType<ContractRunner['fleetControls']> | undefined): ReadonlyMap<string, { readonly detail: string }> {
  const out = new Map<string, { readonly detail: string }>();
  if (controls === undefined) return out;
  for (const workstream of controls.listWorkstreams()) {
    for (const item of workstream.items) {
      if (item.mergeState === 'conflict') out.set(item.id, { detail: item.conflictFiles?.[0] ?? item.title });
    }
  }
  return out;
}

/** Create the live process registry over the already-composed managers. */
export function createProcessRegistry(deps: ProcessRegistryDeps): ProcessRegistry {
  const now = deps.now ?? ((): number => Date.now());
  const stalledThresholdMs = deps.stalledThresholdMs ?? DEFAULT_STALLED_THRESHOLD_MS;
  const stallTellMs = deps.stallTellMs ?? DEFAULT_STALL_TELL_MS;
  const tickIntervalMs = deps.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS;
  const slowRefreshMs = Math.max(deps.slowRefreshMs ?? DEFAULT_SLOW_REFRESH_MS, tickIntervalMs);
  const timers = deps.timers ?? defaultTimers;
  // A platform watcher this process only restored from a store it shares with
  // the daemon (the daemon heartbeat, the CI watch poller) runs in the process
  // that registered it. Its copy here never beats, so judged here it would read
  // "stopped answering" while it is healthy; the owner's own row (the daemon's,
  // merged into the board) says how it is.
  const isOtherProcessService = (id: string): boolean => watcherServes(id) === 'system' && deps.watcherRegistry.awaitingOwner?.(id) === true;
  // Demand-driven refresh: with a runtime bus, the events that change the fleet
  // mark it dirty and the next tick rebuilds; otherwise a tick rebuilds only
  // after slowRefreshMs. Without a bus nothing announces a change, so every
  // tick rebuilds.
  const demandDriven = deps.runtimeBus !== undefined;
  let dirty = true;
  let lastBuiltAt = Number.NEGATIVE_INFINITY;

  // ── Activity side-table (the only liveness mechanism, registry-owned) ─────
  const activity = new Map<string, AgentActivityEntry>();
  // Headline side-table: task/phase-identity-keyed, replaced in place on
  // transitions only (see headlines.ts, the anti-feed contract lives there).
  const headlines = new HeadlineTable();
  const busUnsubscribers: Array<() => void> = [];
  // Asynchronous control requests that failed after their verb already answered.
  const controlFailures = new Map<string, ProcessControlFailure>();
  // Dynamically attached per-project native work sources (AgentManager + AgentMessageBus + optional ContractRunner).
  const nativeSources = new Map<string, NativeFleetSource>();
  let disposed = false;

  interface AgentOwner {
    readonly agentManager: ProcessRegistryDeps['agentManager'];
    readonly messageBus?: Pick<AgentMessageBus, 'send'> | undefined;
    readonly projectRoot?: string | undefined;
  }

  interface ContractOwner {
    readonly contractRunner: NonNullable<ProcessRegistryDeps['contractRunner']>;
    readonly agentManager: ProcessRegistryDeps['agentManager'];
    readonly messageBus?: Pick<AgentMessageBus, 'send'> | undefined;
  }

  let registryHandle: ProcessRegistry | undefined;

  function collectSourcePreexistingTerminalNodes(
    source: NativeFleetSource,
    previousSource: NativeFleetSource | undefined,
  ): ProcessNode[] {
    const capturedAt = now();
    const terminalNodes: ProcessNode[] = [];
    const newAgentManager = previousSource?.agentManager !== source.agentManager;
    const newContractRunner = source.contractRunner !== undefined && previousSource?.contractRunner !== source.contractRunner;
    if (!newAgentManager && !newContractRunner) return terminalNodes;

    const agents = newAgentManager ? source.agentManager.list() : [];
    const contracts = newContractRunner
      ? source.contractRunner!.list({ includeTerminal: true, includeInputSnapshot: false })
      : [];
    const ownerByAgentId = new Map<string, AgentOwner>();
    for (const record of agents) {
      ownerByAgentId.set(record.id, {
        agentManager: source.agentManager,
        messageBus: source.messageBus,
        ...(source.projectRoot !== undefined ? { projectRoot: source.projectRoot } : {}),
      });
    }
    const ownerByContractId = new Map<string, ContractOwner>();
    if (source.contractRunner) {
      for (const contract of contracts) {
        ownerByContractId.set(contract.id, {
          contractRunner: source.contractRunner,
          agentManager: source.agentManager,
          messageBus: source.messageBus,
        });
      }
    }
    const agentCtx = agentContext(capturedAt, agents, ownerByAgentId, contracts, false);
    const agentNodeById = new Map<string, ProcessNode>();
    for (const record of agents) {
      const node = adaptAgent(record, agentCtx);
      agentNodeById.set(node.id, node);
      if (isTerminalProcessState(node.state)) terminalNodes.push(node);
    }
    for (const contract of contracts) {
      const units = allContractUnits(contract);
      const memberNodes = [...new Set([...contract.plannerAgentIds, ...units.flatMap((unit) => unit.agentIds)])]
        .map((agentId) => agentNodeById.get(agentId))
        .filter((node): node is ProcessNode => node !== undefined && node.id !== contract.ownerAgentId);
      const ownerNode = agentNodeById.get(contract.ownerAgentId);
      const contractNode = adaptContract(contract, memberNodes, capturedAt, ownerNode);
      if (isTerminalProcessState(contractNode.state)) terminalNodes.push(contractNode);
      for (const group of contract.groups) {
        const groupAgents = units
          .filter((unit) => unit.groupId === group.id)
          .flatMap((unit) => unit.agentIds)
          .map((agentId) => agentNodeById.get(agentId))
          .filter((node): node is ProcessNode => node !== undefined);
        const groupNode = adaptContractGroup(group, contract, groupAgents, capturedAt);
        if (isTerminalProcessState(groupNode.state)) terminalNodes.push(groupNode);
      }
      for (const unit of units) {
        const unitAgents = unit.agentIds
          .map((agentId) => agentNodeById.get(agentId))
          .filter((node): node is ProcessNode => node !== undefined);
        const unitNode = adaptContractUnit(unit, contract, {
          activeAgent: unit.activeAgentId !== undefined ? agentNodeById.get(unit.activeAgentId) : undefined,
          memberNodes: unitAgents,
          messageBusPresent: source.messageBus !== undefined,
          now: capturedAt,
        });
        if (isTerminalProcessState(unitNode.state)) terminalNodes.push(unitNode);
      }
    }
    return terminalNodes;
  }

  function attachNativeFleetSource(source: NativeFleetSource): () => void {
    if (disposed) return () => undefined;
    const previousSource = nativeSources.get(source.id);
    // Pre-existing terminal nodes on a lazily attached source (such as historical
    // ended contracts loaded from disk when a project first runs work) must seed
    // any attached emit-bridge before the next snapshot fires so they do not
    // fabricate STARTED + FINISHED bursts. Scoped strictly to newly attached
    // managers so live fast-finishing nodes on unrelated sources are untouched.
    if (registryHandle && hasSourceSeedListeners(registryHandle)) {
      try {
        const terminalNodes = collectSourcePreexistingTerminalNodes(source, previousSource);
        notifySourceSeed(registryHandle, terminalNodes);
      } catch (error) {
        logger.warn('[fleet] pre-existing terminal seed failed on native source attach', {
          sourceId: source.id,
          error: summarizeError(error),
        });
      }
    }
    nativeSources.set(source.id, source);
    markDirty();
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (nativeSources.get(source.id) === source) {
        nativeSources.delete(source.id);
        markDirty();
      }
    };
  }

  function collectAgents(): { readonly agents: AgentRecord[]; readonly ownerByAgentId: Map<string, AgentOwner> } {
    const agents: AgentRecord[] = [];
    const ownerByAgentId = new Map<string, AgentOwner>();
    for (const record of deps.agentManager.list()) {
      if (ownerByAgentId.has(record.id)) continue;
      agents.push(record);
      ownerByAgentId.set(record.id, { agentManager: deps.agentManager, messageBus: deps.messageBus });
    }
    for (const source of nativeSources.values()) {
      for (const record of source.agentManager.list()) {
        if (ownerByAgentId.has(record.id)) continue;
        agents.push(record);
        ownerByAgentId.set(record.id, {
          agentManager: source.agentManager,
          messageBus: source.messageBus,
          ...(source.projectRoot !== undefined ? { projectRoot: source.projectRoot } : {}),
        });
      }
    }
    return { agents, ownerByAgentId };
  }

  function collectContracts(): { readonly contracts: ContractView[]; readonly ownerByContractId: Map<string, ContractOwner> } {
    const contracts: ContractView[] = [];
    const ownerByContractId = new Map<string, ContractOwner>();
    if (deps.contractRunner) {
      for (const contract of deps.contractRunner.list({ includeTerminal: true, includeInputSnapshot: false })) {
        if (ownerByContractId.has(contract.id)) continue;
        contracts.push(contract);
        ownerByContractId.set(contract.id, { contractRunner: deps.contractRunner, agentManager: deps.agentManager, messageBus: deps.messageBus });
      }
    }
    for (const source of nativeSources.values()) {
      if (!source.contractRunner) continue;
      for (const contract of source.contractRunner.list({ includeTerminal: true, includeInputSnapshot: false })) {
        if (ownerByContractId.has(contract.id)) continue;
        contracts.push(contract);
        ownerByContractId.set(contract.id, { contractRunner: source.contractRunner, agentManager: source.agentManager, messageBus: source.messageBus });
      }
    }
    return { contracts, ownerByContractId };
  }

  function collectMergeConflicts(): Map<string, { readonly detail: string }> {
    const merged = new Map<string, { readonly detail: string }>();
    for (const [id, detail] of conflictedUnitDetails(deps.contractRunner?.fleetControls?.())) merged.set(id, detail);
    for (const source of nativeSources.values()) {
      for (const [id, detail] of conflictedUnitDetails(source.contractRunner?.fleetControls?.())) {
        if (!merged.has(id)) merged.set(id, detail);
      }
    }
    return merged;
  }

  function agentOwnerOf(agentId: string): AgentOwner {
    if (deps.agentManager.list().some((record) => record.id === agentId)) {
      return { agentManager: deps.agentManager, messageBus: deps.messageBus };
    }
    for (const source of nativeSources.values()) {
      if (source.agentManager.list().some((record) => record.id === agentId)) {
        return { agentManager: source.agentManager, messageBus: source.messageBus };
      }
    }
    return { agentManager: deps.agentManager, messageBus: deps.messageBus };
  }

  function unitMessageBus(
    contractId: string,
    activeAgentId: string | undefined,
    ownerByAgentId: ReadonlyMap<string, AgentOwner>,
    ownerByContractId: ReadonlyMap<string, ContractOwner>,
  ): Pick<AgentMessageBus, 'send'> | undefined {
    if (activeAgentId !== undefined && ownerByAgentId.has(activeAgentId)) {
      return ownerByAgentId.get(activeAgentId)?.messageBus;
    }
    if (ownerByContractId.has(contractId)) {
      return ownerByContractId.get(contractId)?.messageBus;
    }
    return deps.messageBus;
  }

  function cancelAgent(agentId: string, kind: 'kill' | 'interrupt'): boolean {
    const owner = agentOwnerOf(agentId);
    if (owner.agentManager.cancel(agentId, kind)) return true;
    if (owner.agentManager !== deps.agentManager && deps.agentManager.cancel(agentId, kind)) return true;
    for (const source of nativeSources.values()) {
      if (source.agentManager !== owner.agentManager && source.agentManager.cancel(agentId, kind)) return true;
    }
    return false;
  }

  function cancelContract(contractId: string, reason: string): boolean {
    if (deps.contractRunner?.cancel(contractId, reason)) return true;
    for (const source of nativeSources.values()) {
      if (source.contractRunner?.cancel(contractId, reason)) return true;
    }
    return false;
  }

  function recordActivity(agentId: string, entry: Omit<AgentActivityEntry, 'at'>): void {
    activity.set(agentId, { ...entry, at: now() });
  }

  if (deps.runtimeBus) {
    busUnsubscribers.push(
      deps.runtimeBus.onDomain('agents', (envelope) => {
        markDirty();
        const event = envelope.payload;
        const prior = activity.get(event.agentId);
        switch (event.type) {
          case 'AGENT_SPAWNING':
            recordActivity(event.agentId, { state: 'queued' });
            break;
          case 'AGENT_RUNNING':
            recordActivity(event.agentId, { state: 'thinking', activity: prior?.activity });
            break;
          // Emitted by a terminal while a background agent's ask card waits for
          // the person: the agent waits for you until the answer (then AWAITING_TOOL).
          case 'AGENT_AWAITING_MESSAGE':
            recordActivity(event.agentId, { state: 'awaiting-approval', activity: prior?.activity });
            break;
          case 'AGENT_AWAITING_TOOL':
            recordActivity(event.agentId, {
              state: 'executing-tool',
              activity: { kind: 'tool', text: event.tool, toolName: event.tool, at: now() },
              toolInFlight: true,
            });
            break;
          case 'AGENT_STREAM_DELTA':
            recordActivity(event.agentId, { state: 'streaming', activity: prior?.activity });
            break;
          case 'AGENT_PROGRESS':
            // progress is already `Turn N · ToolName` (orchestrator-runner).
            recordActivity(event.agentId, {
              state: 'executing-tool',
              activity: { kind: 'phase', text: event.progress, at: now() },
              // A tool's own progress reports do not end the call; the next other event does.
              ...(prior?.toolInFlight ? { toolInFlight: true } : {}),
            });
            break;
          case 'AGENT_COMPLETED':
            recordActivity(event.agentId, { state: 'done', activity: prior?.activity });
            break;
          case 'AGENT_FAILED':
            recordActivity(event.agentId, { state: 'failed', activity: prior?.activity });
            break;
          case 'AGENT_CANCELLED':
            // Cancelled is terminal and not a live overlay state: drop the last live
            // one so it is not shown after the cancel. The record's own cancelled
            // status (killed / interrupted) is what the adapter reports.
            activity.delete(event.agentId);
            break;
          default:
            break;
        }
      }),
    );
    busUnsubscribers.push(
      deps.runtimeBus.on(
        'STREAM_RETRY',
        (envelope: RuntimeEventEnvelope<'STREAM_RETRY', Extract<TurnEvent, { type: 'STREAM_RETRY' }>>) => {
          const agentId = envelope.agentId;
          if (!agentId) return;
          const prior = activity.get(agentId);
          // A finished agent is not retrying: done/failed is not overwritten by a late retry.
          if (prior?.state === 'done' || prior?.state === 'failed') return;
          recordActivity(agentId, { state: 'retrying', activity: prior?.activity });
        },
      ),
    );
  }

  // Observed sessions are scanned in the background; a scan that changed them is a change to show.
  if (deps.observedAgents?.onRefresh) busUnsubscribers.push(deps.observedAgents.onRefresh(() => markDirty()));

  if (deps.runtimeBus) {
    for (const domain of FLEET_SOURCE_DOMAINS) {
      if (domain === 'agents') continue; // marked by the activity handler above
      busUnsubscribers.push(deps.runtimeBus.onDomain(domain, () => markDirty()));
    }
  }

  // ── Query assembly (aggregate-on-read, all O(n) in-memory scans) ──────────

  function collectPendingApprovals(): { agentIds: Set<string>; sessionIds: Set<string> } {
    const agentIds = new Set<string>();
    const sessionIds = new Set<string>();
    if (!deps.approvalBroker) return { agentIds, sessionIds };
    try {
      for (const approval of deps.approvalBroker.listApprovals(200)) {
        if (approval.status !== 'pending') continue;
        const metaAgentId = approval.metadata['agentId'];
        if (typeof metaAgentId === 'string' && metaAgentId.length > 0) agentIds.add(metaAgentId);
        if (approval.sessionId) sessionIds.add(approval.sessionId);
      }
    } catch (error) {
      logger.warn('[fleet] approval cross-reference failed', { error: summarizeError(error) });
    }
    return { agentIds, sessionIds };
  }

  function collectSessionBindings(): Map<string, string> {
    const byAgentId = new Map<string, string>();
    if (!deps.sessionBroker) return byAgentId;
    try {
      for (const session of deps.sessionBroker.listSessions(500)) {
        if (session.activeAgentId) byAgentId.set(session.activeAgentId, session.id);
        if (session.lastAgentId && !byAgentId.has(session.lastAgentId)) {
          byAgentId.set(session.lastAgentId, session.id);
        }
      }
    } catch (error) {
      logger.warn('[fleet] session binding scan failed', { error: summarizeError(error) });
    }
    return byAgentId;
  }

  /**
   * What the agent adapter reads besides the record. `withBindings` adds the
   * pending approvals and session bindings (a scan of each); a control verb
   * needs neither, because they change only how a node is labelled, never what
   * may be done to it.
   */
  function agentContext(
    capturedAt: number,
    agents: readonly AgentRecord[],
    ownerByAgentId: ReadonlyMap<string, AgentOwner>,
    contracts: readonly ContractView[],
    withBindings: boolean,
  ): AgentAdapterContext {
    const contractIds = new Set<string>(contracts.map((contract) => contract.id));
    const contractOriginById = new Map<string, ProcessOrigin>();
    const unitNodeIds = new Set<string>();
    const plannerContractByAgentId = new Map<string, string>();
    for (const contract of contracts) {
      contractOriginById.set(
        contract.id,
        contract.clientOrigin
          ? (contract.clientOrigin.projectRoot ? contract.clientOrigin : { ...contract.clientOrigin, projectRoot: contract.projectRoot })
          : { program: contract.origin, projectRoot: contract.projectRoot },
      );
      for (const plannerId of contract.plannerAgentIds) {
        if (!plannerContractByAgentId.has(plannerId)) plannerContractByAgentId.set(plannerId, contract.id);
      }
      for (const unit of allContractUnits(contract)) unitNodeIds.add(contractUnitNodeId(contract.id, unit.id));
    }
    const agentIds = new Set<string>(agents.map((record) => record.id));
    const agentIdByOrchestrationNodeId = new Map<string, string>();
    for (const record of agents) {
      if (record.orchestrationNodeId) agentIdByOrchestrationNodeId.set(record.orchestrationNodeId, record.id);
    }
    const { agentIds: pendingApprovalAgentIds, sessionIds: pendingApprovalSessionIds } = withBindings
      ? collectPendingApprovals()
      : { agentIds: new Set<string>(), sessionIds: new Set<string>() };
    const sessionIdByAgentId = withBindings ? collectSessionBindings() : new Map<string, string>();
    return {
      now: capturedAt,
      stalledThresholdMs,
      activity,
      liveness: deps.runtimeBus !== undefined,
      pendingApprovalAgentIds,
      pendingApprovalSessionIds,
      sessionIdByAgentId,
      contractIds,
      unitNodeIds,
      plannerContractByAgentId,
      agentIdByOrchestrationNodeId,
      agentIds,
      priceUsage: deps.priceUsage,
      priceProvenance: deps.priceProvenance,
      messageBusPresent: deps.messageBus !== undefined,
      messageBusForAgent: (agentId) => (ownerByAgentId.has(agentId) ? ownerByAgentId.get(agentId)?.messageBus : deps.messageBus) !== undefined,
      projectRootForAgent: (agentId) => ownerByAgentId.get(agentId)?.projectRoot,
      contractOriginFor: (contractId) => contractOriginById.get(contractId),
    };
  }

  /** The read-model projections every surface inherits: headline, stall tell and a recorded control failure. */
  function decorate(node: ProcessNode, capturedAt: number): ProcessNode {
    const headline = headlines.derive(node, capturedAt);
    const stall = deriveStallTell(node, capturedAt, stallTellMs);
    const controlFailure = controlFailures.get(node.id);
    if (!headline && !stall && !controlFailure) return node;
    return { ...node, ...(headline ? { headline } : {}), ...(stall ? { stall } : {}), ...(controlFailure ? { controlFailure } : {}) };
  }

  function assemble(): { capturedAt: number; nodes: ProcessNode[] } {
    const capturedAt = now();
    const { agents, ownerByAgentId } = collectAgents();
    const { contracts, ownerByContractId } = collectContracts();
    const agentCtx = agentContext(capturedAt, agents, ownerByAgentId, contracts, true);
    const agentIds = agentCtx.agentIds;

    const nodes: ProcessNode[] = [];
    const agentNodeById = new Map<string, ProcessNode>();
    for (const record of agents) {
      const node = adaptAgent(record, agentCtx);
      agentNodeById.set(node.id, node);
      nodes.push(node);
    }

    // Owner agent nodes to replace with a repriced copy after the contract loop
    // (ProcessNode is readonly, collect overrides, apply in one pass at the end).
    const ownerNodeOverrides = new Map<string, ProcessNode>();
    const agentNodesOf = (agentIds: readonly string[]): ProcessNode[] => [...new Set(agentIds)]
      .map((agentId) => agentNodeById.get(agentId))
      .filter((node): node is ProcessNode => node !== undefined);
    const mergeConflicts = collectMergeConflicts();
    for (const contract of contracts) {
      const units = allContractUnits(contract);
      // Members exclude the owner: it runs no model, and its usage is filled
      // FROM these agents when the contract ends, so counting it would double.
      const memberNodes = agentNodesOf([...contract.plannerAgentIds, ...units.flatMap((unit) => unit.agentIds)])
        .filter((node) => node.id !== contract.ownerAgentId);
      const ownerNode = agentNodeById.get(contract.ownerAgentId);
      const contractNode = adaptContract(contract, memberNodes, capturedAt, ownerNode);
      nodes.push(contractNode);
      if (ownerNode) {
        const repriced = repriceContractOwnerNode(ownerNode, contractNode);
        if (repriced !== ownerNode) ownerNodeOverrides.set(ownerNode.id, repriced);
      }
      for (const group of contract.groups) {
        const groupAgents = units.filter((unit) => unit.groupId === group.id).flatMap((unit) => unit.agentIds);
        nodes.push(adaptContractGroup(group, contract, agentNodesOf(groupAgents), capturedAt));
      }
      for (const unit of units) {
        const unitBus = unitMessageBus(contract.id, unit.activeAgentId, ownerByAgentId, ownerByContractId);
        nodes.push(adaptContractUnit(unit, contract, {
          activeAgent: unit.activeAgentId !== undefined ? agentNodeById.get(unit.activeAgentId) : undefined,
          memberNodes: agentNodesOf(unit.agentIds),
          messageBusPresent: unitBus !== undefined,
          mergeConflict: mergeConflicts.get(qualifyId(contract.id, unit.id)),
          now: capturedAt,
        }));
      }
    }

    for (const instance of deps.workflow.workflowManager.list()) {
      nodes.push(adaptWorkflow(instance, capturedAt));
    }
    for (const action of deps.workflow.hookActions.list()) {
      nodes.push(adaptHookAction(action, capturedAt));
    }
    if (deps.triggerSupervisor) {
      for (const record of deps.triggerSupervisor.list()) {
        nodes.push(adaptWatcherTrigger(record, capturedAt));
      }
    }
    for (const schedule of deps.workflow.scheduleManager.list()) {
      nodes.push(adaptSchedule(schedule));
    }
    if (deps.automationManager) {
      for (const job of deps.automationManager.listJobs()) {
        nodes.push(adaptAutomationJob(job));
      }
    }
    for (const watcher of deps.watcherRegistry.list()) {
      if (isOtherProcessService(watcher.id)) continue;
      nodes.push(adaptWatcher(watcher, capturedAt));
    }
    for (const summary of deps.processManager.list()) {
      const record = deps.processManager.getStatus(summary.id);
      if (record) nodes.push(adaptBackgroundProcess(record, capturedAt));
    }
    if (deps.acpHost) {
      for (const hosted of deps.acpHost.list()) nodes.push(adaptHostedAcpAgent(hosted, capturedAt));
    }
    if (deps.hostedHarnesses) {
      for (const harness of deps.hostedHarnesses.list()) {
        if (harness.ownerAgentId !== undefined) continue;
        nodes.push(adaptHostedHarness(harness, capturedAt));
      }
    }
    if (deps.observedAgents) {
      for (const row of deps.observedAgents.list()) nodes.push(adaptObservedAgent(row, capturedAt));
    }
    if (deps.codeIndexService) {
      nodes.push(adaptCodeIndex(deps.codeIndexService, capturedAt));
    }

    const withOverrides = ownerNodeOverrides.size > 0
      ? nodes.map((node) => ownerNodeOverrides.get(node.id) ?? node)
      : nodes;
    // Read-model projections every surface inherits: the per-node headline
    // (task/phase identity only, replaced in place, never a feed) and the
    // stall tell (pure timestamp comparison, no generated text).
    const liveIds = new Set<string>();
    const finalNodes = withOverrides.map((node) => {
      liveIds.add(node.id);
      return decorate(node, capturedAt);
    });
    for (const id of controlFailures.keys()) if (!liveIds.has(id)) controlFailures.delete(id);
    headlines.prune(liveIds);
    // An agent the manager no longer lists can never be queried again, so its
    // liveness entry would only accumulate.
    for (const agentId of activity.keys()) if (!agentIds.has(agentId)) activity.delete(agentId);
    return { capturedAt, nodes: finalNodes };
  }

  function query(filter?: FleetQueryFilter): FleetSnapshot {
    const { capturedAt, nodes } = assemble();
    let selected: readonly ProcessNode[] = nodes;
    if (filter?.kinds && filter.kinds.length > 0) {
      const kinds = new Set(filter.kinds);
      selected = selected.filter((node) => kinds.has(node.kind));
    }
    if (filter?.states && filter.states.length > 0) {
      const states = new Set(filter.states);
      selected = selected.filter((node) => states.has(node.state));
    }
    return { capturedAt, nodes: selected };
  }

  /**
   * The one node with this id, built from its owning source alone, in the
   * order assemble() lists sources (so an id two sources share resolves the
   * same way). Only the matching record is adapted; the rest of the fleet is
   * not rebuilt. `forRead` adds what a reader sees beyond what control needs:
   * approval and session labels, a contract owner's repricing and the
   * headline projections.
   */
  function resolveNode(id: string, forRead: boolean): ProcessNode | null {
    const capturedAt = now();
    const finish = (node: ProcessNode): ProcessNode => (forRead ? decorate(node, capturedAt) : node);
    const { agents, ownerByAgentId } = collectAgents();
    let contractsRead: ReturnType<typeof collectContracts> | undefined;
    const contractsBundle = (): ReturnType<typeof collectContracts> => (contractsRead ??= collectContracts());
    const contracts = (): readonly ContractView[] => contractsBundle().contracts;
    let ctxRead: AgentAdapterContext | undefined;
    const ctx = (): AgentAdapterContext => (ctxRead ??= agentContext(capturedAt, agents, ownerByAgentId, contracts(), forRead));
    const agentNode = (agentId: string | undefined): ProcessNode | undefined => {
      const record = agentId === undefined ? undefined : agents.find((candidate) => candidate.id === agentId);
      return record ? adaptAgent(record, ctx()) : undefined;
    };
    const agentNodesOf = (agentIds: readonly string[]): ProcessNode[] => [...new Set(agentIds)]
      .map((agentId) => agentNode(agentId))
      .filter((node): node is ProcessNode => node !== undefined);
    const contractNodeFor = (contract: ContractView): ProcessNode => adaptContract(contract,
      agentNodesOf([...contract.plannerAgentIds, ...allContractUnits(contract).flatMap((unit) => unit.agentIds)])
        .filter((node) => node.id !== contract.ownerAgentId),
      capturedAt,
      agentNode(contract.ownerAgentId));

    const asAgent = agentNode(id);
    if (asAgent) {
      if (!forRead) return asAgent;
      const owned = contracts().find((contract) => contract.ownerAgentId === id);
      return finish(owned ? repriceContractOwnerNode(asAgent, contractNodeFor(owned)) : asAgent);
    }
    for (const contract of contracts()) {
      if (contractNodeId(contract.id) === id) return finish(contractNodeFor(contract));
      const units = allContractUnits(contract);
      for (const group of contract.groups) {
        if (contractGroupNodeId(contract.id, group.id) !== id) continue;
        const groupAgents = units.filter((unit) => unit.groupId === group.id).flatMap((unit) => unit.agentIds);
        return finish(adaptContractGroup(group, contract, agentNodesOf(groupAgents), capturedAt));
      }
      for (const unit of units) {
        if (contractUnitNodeId(contract.id, unit.id) !== id) continue;
        const unitBus = unitMessageBus(contract.id, unit.activeAgentId, ownerByAgentId, contractsBundle().ownerByContractId);
        return finish(adaptContractUnit(unit, contract, {
          activeAgent: agentNode(unit.activeAgentId),
          memberNodes: agentNodesOf(unit.agentIds),
          messageBusPresent: unitBus !== undefined,
          mergeConflict: collectMergeConflicts().get(qualifyId(contract.id, unit.id)),
          now: capturedAt,
        }));
      }
    }
    const instance = deps.workflow.workflowManager.list().find((candidate) => candidate.id === id);
    if (instance) return finish(adaptWorkflow(instance, capturedAt));
    const action = deps.workflow.hookActions.list().find((candidate) => candidate.id === id);
    if (action) return finish(adaptHookAction(action, capturedAt));
    const trigger = deps.triggerSupervisor?.list().find((record) => record.definition.id === id);
    if (trigger) return finish(adaptWatcherTrigger(trigger, capturedAt));
    const schedule = deps.workflow.scheduleManager.list().find((entry) => scheduleNodeId(entry.name) === id);
    if (schedule) return finish(adaptSchedule(schedule));
    const job = deps.automationManager?.listJobs().find((candidate) => automationJobNodeId(candidate.id) === id);
    if (job) return finish(adaptAutomationJob(job));
    const watcher = deps.watcherRegistry.list().find((candidate) => candidate.id === id && !isOtherProcessService(candidate.id));
    if (watcher) return finish(adaptWatcher(watcher, capturedAt));
    const processRecord = deps.processManager.getStatus(id);
    if (processRecord) return finish(adaptBackgroundProcess(processRecord, capturedAt));
    const hosted = deps.acpHost?.list().find((candidate) => acpHostNodeId(candidate.id) === id);
    if (hosted) return finish(adaptHostedAcpAgent(hosted, capturedAt));
    const harness = deps.hostedHarnesses?.list().find(
      (candidate) => candidate.ownerAgentId === undefined && hostedHarnessNodeId(candidate.id) === id,
    );
    if (harness) return finish(adaptHostedHarness(harness, capturedAt));
    const observed = deps.observedAgents?.list().find((row) => observedNodeId(row.pid) === id);
    if (observed) return finish(adaptObservedAgent(observed, capturedAt));
    if (deps.codeIndexService && codeIndexNodeId() === id) return finish(adaptCodeIndex(deps.codeIndexService, capturedAt));
    return null;
  }

  function getNode(id: string): ProcessNode | null {
    return resolveNode(id, true);
  }

  // ── Coalesced tick + subscription ──────────────────────────────────────────

  const listeners = new Set<(snapshot: FleetSnapshot) => void>();
  let tickHandle: unknown = null;
  let tickPeriod = 0;
  let quietTicks = 0;
  let lastSignature: string | null = null;
  let refreshUnavailable = false;

  /** A change was announced: rebuild on the next coalesced tick, ticking fast until things settle. */
  function markDirty(): void {
    dirty = true;
    if (tickHandle !== null && tickPeriod !== tickIntervalMs) restartTicking(tickIntervalMs);
  }

  function tick(): void {
    if (listeners.size === 0) return;
    if (demandDriven && !dirty && now() - lastBuiltAt < slowRefreshMs) {
      // Nothing announced a change: after two quiet fast ticks, drop to the slow period.
      if (tickPeriod === tickIntervalMs && ++quietTicks >= 2) restartTicking(slowRefreshMs);
      return;
    }
    dirty = false;
    quietTicks = 0;
    lastBuiltAt = now();
    let snapshot: FleetSnapshot;
    try { snapshot = query(); }
    catch {
      // A retired/unreadable native source is an unavailable observation, never
      // an empty fleet. Direct query/control calls still report their failure.
      // Report once per outage and publish a fresh real snapshot after recovery.
      lastSignature = null;
      if (!refreshUnavailable) {
        refreshUnavailable = true;
        try { logger.warn('[fleet] refresh unavailable: an original source refused observation'); }
        catch { /* Reporting cannot grant a fleet observation. */ }
      }
      return;
    }
    refreshUnavailable = false;
    const signature = snapshotSignature(snapshot.nodes);
    if (signature === lastSignature) return;
    lastSignature = signature;
    for (const listener of listeners) {
      try {
        listener(snapshot);
      } catch (error) {
        logger.warn('[fleet] subscriber threw', { error: summarizeError(error) });
      }
    }
  }

  function restartTicking(period: number): void {
    if (tickHandle !== null) timers.clearInterval(tickHandle);
    tickPeriod = period;
    quietTicks = 0;
    // Re-armed by whichever subscriber or announced change asked (a request, a turn): in the process's own context.
    tickHandle = outsideEveryCall(() => timers.setInterval(tick, period));
    // Never pin the event loop: an idle runtime must be able to exit even if
    // a consumer forgot to dispose (mirrors ScheduleManager.destroy hygiene).
    unrefHandle(tickHandle);
  }

  function startTicking(): void {
    if (tickHandle !== null) return;
    dirty = true;
    restartTicking(tickIntervalMs);
  }

  function stopTicking(): void {
    if (tickHandle === null) return;
    timers.clearInterval(tickHandle);
    tickHandle = null;
    tickPeriod = 0;
    lastSignature = null; refreshUnavailable = false;
  }

  function subscribe(listener: (snapshot: FleetSnapshot) => void): () => void {
    if (disposed) return () => undefined;
    listeners.add(listener);
    startTicking();
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      listeners.delete(listener);
      if (listeners.size === 0) stopTicking();
    };
  }

  // ── Control dispatch (existing manager paths only) ─────────────────────────

  /** A contract unit node's working agent: the one its capabilities were derived from. */
  function activeUnitAgentId(node: ProcessNode): string | undefined {
    if (!node.capabilities.killable) return undefined;
    const { unit } = node.raw as { unit: { activeAgentId?: string | undefined } };
    return unit.activeAgentId;
  }

  /** Cascade kill over member agents, always a hard kill, never an interrupt. */
  function cancelAgents(agentIds: readonly (string | undefined)[]): string[] {
    const affected: string[] = [];
    for (const agentId of agentIds) {
      if (agentId && cancelAgent(agentId, 'kill')) affected.push(agentId);
    }
    return affected;
  }

  /**
   * Dispatch an AutomationManager async control call. The registry's own
   * kill/interrupt/resume verbs are synchronous, so they answer "requested"
   * before the call settles. A rejection is logged and recorded against the
   * node (`controlFailure`), where the next tick publishes it, so a job that
   * was not actually stopped or paused is never left looking as if it was.
   */
  function dispatchAutomationOp(op: 'kill' | 'pause' | 'resume', jobId: string, promise: Promise<unknown>): void {
    const nodeId = automationJobNodeId(jobId);
    controlFailures.delete(nodeId);
    promise.catch((error) => {
      const message = summarizeError(error);
      logger.warn(`[fleet] automation job ${op} failed`, { jobId, error: message });
      if (!disposed) { controlFailures.set(nodeId, { op, message, at: now() }); markDirty(); }
    });
  }

  /** Primitive per-kind kill. Returns the node ids actually acted on. */
  function killNode(node: ProcessNode): string[] {
    switch (node.kind) {
      case 'agent':
        return cancelAgent(node.id, 'kill') ? [node.id] : [];
      case 'background-process':
        return deps.processManager.stop(node.id) ? [node.id] : [];
      case 'watcher':
        return deps.watcherRegistry.stopWatcher(node.id) !== null ? [node.id] : [];
      case 'workflow':
        return deps.workflow.workflowManager.cancel(node.id) ? [node.id] : [];
      case 'trigger':
        if (!deps.triggerSupervisor) return [];
        return deps.triggerSupervisor.cancel(node.id) !== null ? [node.id] : [];
      case 'hook-action':
        return deps.workflow.hookActions.remove(node.id) ? [node.id] : [];
      case 'schedule': {
        if (isAutomationJobRaw(node.raw)) {
          if (!deps.automationManager) return [];
          const jobId = node.raw.job.id;
          dispatchAutomationOp('kill', jobId, deps.automationManager.removeJob(jobId));
          return [node.id];
        }
        const entry = node.raw as ScheduleEntry;
        return deps.workflow.scheduleManager.remove(entry.name) ? [node.id] : [];
      }
      case 'contract': {
        const contract = node.raw as ContractView;
        return cancelContract(contract.id, 'stopped by the operator') ? [node.id] : [];
      }
      case 'contract-group': {
        // The group's working unit agents. The runner reads an operator
        // cancel of a unit agent as a stop of its contract (design 6.5).
        const { contract, group } = node.raw as { contract: ContractView; group: { id: string } };
        const agentIds = allContractUnits(contract)
          .filter((unit) => unit.groupId === group.id && unit.activeAgentId !== undefined)
          .map((unit) => unit.activeAgentId);
        const affected = cancelAgents(agentIds);
        return affected.length > 0 ? [node.id, ...affected] : [];
      }
      case 'contract-unit': {
        const agentId = activeUnitAgentId(node);
        return agentId !== undefined && cancelAgent(agentId, 'kill') ? [node.id, agentId] : [];
      }
      case 'acp-agent':
        if (isHostedHarnessRaw(node.raw)) {
          return killHostedHarnessNode(deps.hostedHarnesses, node, (harnessId, error) => logger.warn('[fleet] hosted CLI harness stop failed', { id: harnessId, error: summarizeError(error) }));
        }
        return killHostedAcpNode(deps.acpHost, node, (hostedId, error) => logger.warn('[fleet] hosted ACP agent stop failed', { id: hostedId, error: summarizeError(error) }));
      default:
        return [];
    }
  }

  function kill(id: string, opts?: ProcessKillOptions): readonly string[] {
    // A cascade needs every node's parent link, so it reads the whole fleet;
    // a single kill resolves only its target.
    const nodes = opts?.cascade ? assemble().nodes : undefined;
    const target = nodes ? nodes.find((node) => node.id === id) : resolveNode(id, false);
    if (!target) return [];
    const affected = new Set<string>();
    const targets: ProcessNode[] = [target];
    if (nodes) {
      // Children first, depth-first, so leaves stop before their parents.
      const byParent = new Map<string, ProcessNode[]>();
      for (const node of nodes) {
        if (!node.parentId) continue;
        const siblings = byParent.get(node.parentId) ?? [];
        siblings.push(node);
        byParent.set(node.parentId, siblings);
      }
      const stack = [target];
      const descendants: ProcessNode[] = [];
      const seen = new Set<string>([target.id]);
      while (stack.length > 0) {
        const current = stack.pop()!;
        for (const child of byParent.get(current.id) ?? []) {
          if (seen.has(child.id)) continue;
          seen.add(child.id);
          descendants.push(child);
          stack.push(child);
        }
      }
      targets.unshift(...descendants.reverse());
    }
    for (const node of targets) {
      for (const affectedId of killNode(node)) affected.add(affectedId);
    }
    // Contract-kill consistency: under cascade, unit agents are terminated by
    // the descendant pass BEFORE the contract's own killNode runs, and the
    // runner reads that as a stop of the contract, so the contract's own
    // cancel then finds it already ended and omits 'contract:<id>', even
    // though the contract was the kill target and a termination did occur.
    // Include the contract id whenever it was targeted and either a
    // termination occurred or it was still live.
    if (target.kind === 'contract' && (affected.size > 0 || target.capabilities.killable)) {
      affected.add(target.id);
    }
    return [...affected];
  }

  function interrupt(id: string): boolean {
    const target = resolveNode(id, false);
    if (!target) return false;
    switch (target.kind) {
      case 'agent':
        return cancelAgent(target.id, 'interrupt');
      case 'trigger':
        // The trigger family has no disable/enable pause cycle, its records
        // are either armed, walking the backoff ladder, or parked by the
        // breaker. Refuse honestly instead of pretending to pause one.
        return false;
      case 'hook-action':
        return deps.workflow.hookActions.disable(target.id);
      case 'schedule': {
        if (isAutomationJobRaw(target.raw)) {
          if (!deps.automationManager) return false;
          const jobId = target.raw.job.id;
          dispatchAutomationOp('pause', jobId, deps.automationManager.setEnabled(jobId, false));
          return true;
        }
        const entry = target.raw as ScheduleEntry;
        return deps.workflow.scheduleManager.disable(entry.name);
      }
      case 'contract-unit': {
        const agentId = activeUnitAgentId(target);
        return agentId !== undefined ? cancelAgent(agentId, 'interrupt') : false;
      }
      case 'acp-agent':
        if (isHostedHarnessRaw(target.raw)) {
          return interruptHostedHarnessNode(deps.hostedHarnesses, target, (harnessId, error) => logger.warn('[fleet] hosted CLI harness interrupt failed', { id: harnessId, error: summarizeError(error) }));
        }
        return false;
      default:
        return false;
    }
  }

  /**
   * Re-arm a `paused` trigger/schedule via the owning
   * manager's `enable()`, the inverse of interrupt()'s disable. Re-assemble
   * + dispatch-by-kind mirrors interrupt()/kill()'s own shape exactly (same
   * synchronous, no-owned-state pattern as every other control verb here).
   * Honest refusal (false, never throws) for anything not currently
   * resumable: not found, already armed, terminal, or a kind with no
   * enable-based pause/resume cycle at all (e.g. an agent).
   */
  function resume(id: string): boolean {
    const target = resolveNode(id, false);
    if (!target || !target.capabilities.resumable) return false;
    switch (target.kind) {
      case 'trigger':
        // For a trigger-family node, resumable means "the breaker is open".
        // Resuming it IS the explicit operator reset the breaker waits for.
        if (!deps.triggerSupervisor) return false;
        return deps.triggerSupervisor.reset(target.id) !== null;
      case 'hook-action':
        return deps.workflow.hookActions.enable(target.id);
      case 'schedule': {
        if (isAutomationJobRaw(target.raw)) {
          if (!deps.automationManager) return false;
          const jobId = target.raw.job.id;
          dispatchAutomationOp('resume', jobId, deps.automationManager.setEnabled(jobId, true));
          return true;
        }
        const entry = target.raw as ScheduleEntry;
        return deps.workflow.scheduleManager.enable(entry.name);
      }
      default:
        return false;
    }
  }

  /**
   * Queue a human message onto a live in-process agent's inbox (or the
   * live agent of a contract unit). Mirrors interrupt()/kill()
   * dispatch shape: re-assemble, find the target, switch on kind.
   *
   * Honest refusal for anything that cannot take mid-run input: no
   * messageBus dep, a terminal/non-conversational kind, or a contract or
   * contract group (no conversation loop of their own, steer a unit
   * instead).
   */
  function steer(id: string, text: string, options?: SteerOptions): SteerResult {
    const target = resolveNode(id, false);
    if (!target) return { queued: false, reason: 'no such process' };
    // A hosted ACP or CLI harness agent's steer travels over its own stdio/SDK connection (no message bus needed).
    if (target.kind === 'acp-agent') {
      if (isHostedHarnessRaw(target.raw)) {
        return steerHostedHarnessNode(deps.hostedHarnesses, target, text);
      }
      return steerHostedAcpNode(deps.acpHost, target, text);
    }
    // An observed foreign agent's steer travels over its own control channel (tmux send-keys); stop is never offered.
    if (target.kind === 'observed-external') return steerObservedNode(deps.observedAgents, target, text, options);
    switch (target.kind) {
      case 'agent': {
        const owner = agentOwnerOf(target.id);
        if (!target.capabilities.steerable) {
          // A wedged agent whose loop has definitively exited ('failed':
          // exhausted turn/circuit-breaker loop, idle-after-error, watchdog kill)
          // is re-triggered from its retained context with the steer as input,
          // rather than silently refused. A 'stalled' (still-running, no
          // heartbeat) agent is NOT re-run, that would race a live promise; its
          // steer stays refused honestly rather than falsely claimed delivered.
          if (target.state === 'failed' && owner.agentManager.wakeWithSteer) {
            const woke = owner.agentManager.wakeWithSteer(target.id, text);
            return woke.woke
              ? { queued: true, messageId: crypto.randomUUID(), woke: true }
              : { queued: false, reason: woke.reason };
          }
          if (!owner.messageBus) {
            return { queued: false, reason: 'steering is unavailable: no message bus configured' };
          }
          return { queued: false, reason: 'agent is not active and cannot be steered' };
        }
        if (!owner.messageBus) {
          return { queued: false, reason: 'steering is unavailable: no message bus configured' };
        }
        const messageId = crypto.randomUUID();
        const sent = owner.messageBus.send('operator', target.id, text, {
          kind: 'steer',
          ttlMs: STEER_TTL_MS,
          id: messageId,
        });
        return sent ? { queued: true, messageId } : { queued: false, reason: 'steering message was blocked' };
      }
      case 'contract-unit': {
        const agentId = activeUnitAgentId(target);
        if (agentId === undefined) {
          return { queued: false, reason: 'no live agent to steer for this unit' };
        }
        const owner = agentOwnerOf(agentId);
        if (!owner.messageBus) {
          return { queued: false, reason: 'steering is unavailable: no message bus configured' };
        }
        if (!target.capabilities.steerable) {
          return { queued: false, reason: 'no live agent to steer for this unit' };
        }
        const messageId = crypto.randomUUID();
        const sent = owner.messageBus.send('operator', agentId, text, { kind: 'steer', ttlMs: STEER_TTL_MS, id: messageId });
        return sent ? { queued: true, messageId } : { queued: false, reason: 'steering message was blocked' };
      }
      case 'contract':
        return { queued: false, reason: 'steer a unit, not the contract' };
      case 'contract-group':
        return { queued: false, reason: 'steer a unit, not the group' };
      default:
        return { queued: false, reason: `${target.kind} cannot take steering input` };
    }
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    stopTicking();
    for (const unsubscribe of busUnsubscribers) {
      try {
        unsubscribe();
      } catch (error) {
        logger.warn('[fleet] bus unsubscribe failed on dispose', { error: summarizeError(error) });
      }
    }
    busUnsubscribers.length = 0;
    listeners.clear();
    activity.clear();
    controlFailures.clear();
    nativeSources.clear();
  }

  // A control act changes what the fleet shows; the next tick rebuilds.
  const afterControl = <A extends unknown[], R>(act: (...args: A) => R) => (...args: A): R => {
    try { return act(...args); } finally { markDirty(); }
  };

  registryHandle = {
    query, getNode, subscribe,
    interrupt: afterControl(interrupt), kill: afterControl(kill), resume: afterControl(resume), steer: afterControl(steer),
    attachNativeFleetSource,
    dispose,
  };
  return registryHandle;
}
