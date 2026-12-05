import type { ArchetypeLoader } from '../../agents/archetypes.js';
import { BUILTIN_AGENT_TEMPLATES } from '../../agents/builtin-templates.js';
import type { AgentMessageBus } from '../../agents/message-bus.js';
import type { ContractRunner, ContractStartOptions, OwnedStartedContract, StartedContract } from '../../contract/runner.js';
import type { ConfigManager } from '../../config/manager.js';
import type { ProviderRegistry } from '../../providers/registry.js';
import type { OwnedScope } from '../../utils/owned-work.js';
import type { AgentRecord } from './record.js';

export type AgentExecutor = {
  runAgent(record: AgentRecord): Promise<void>;
};

/** Execution ownership for one real agent, including terminal cleanup. */
export interface AgentFleetOwnership {
  readonly id: string;
  readonly active: boolean;
}

// Only the synchronous live-read/reservation boundary is guarded. The guard
// ends before publishing events or entering an executor, so ordinary reentrant
// spawning still sees the newly reserved record and the real remaining cap.
let readingSharedFleetAdmission = false;

export function reserveSharedFleet<T>(reserve: () => T): T {
  if (readingSharedFleetAdmission) throw new Error('Shared fleet admission is already reading live ownership');
  readingSharedFleetAdmission = true;
  try { return reserve(); } finally { readingSharedFleetAdmission = false; }
}

export interface AgentManagerDependencies {
  readonly archetypeLoader?: Pick<ArchetypeLoader, 'loadArchetype'> | undefined;
  readonly messageBus?: (Pick<AgentMessageBus, 'registerAgent'> & Partial<Pick<AgentMessageBus, 'unregisterAgent'>>) | undefined;
  /** Starts the contract a spawn that is not outside every contract becomes the owner of. */
  readonly contractRunner?: AgentContractRunner | null | undefined;
  readonly executor?: AgentExecutor | null | undefined;
  readonly configManager?: Pick<ConfigManager, 'get'> | undefined;
  /**
   * Bound on how many finished agents' final conversation snapshot are kept
   * in the retention ring (see getConversationSnapshot). Defaults to
   * DEFAULT_CONVERSATION_SNAPSHOT_RETENTION. Test-only knob in practice.
   */
  readonly conversationSnapshotRetention?: number | undefined;
  /**
   * How many finished agent records stay listed and readable; the oldest finished record past
   * this is dropped when a new agent is admitted. Defaults to DEFAULT_TERMINAL_AGENT_RETENTION.
   */
  readonly terminalAgentRetention?: number | undefined;
  /** The live provider registry, when wired up, enables bare model id resolution for spawn() overrides. */
  readonly providerRegistry?: Pick<ProviderRegistry, 'listModels'> | undefined;
  /** Trusted sibling graphs sharing this runtime's existing fleet.maxSize. */
  readonly additionalFleetOwnership?: (() => readonly AgentFleetOwnership[]) | undefined;
}

/**
 * Conversation-snapshot tab attach point: default bound on how many recently
 * finished agents' final conversation snapshot AgentManager keeps around
 * after their live source is released. Without a bound, a long-lived process
 * that spawns many short-lived agents would retain every finished agent's
 * full message history forever, this is the "leaking unbounded memory" the
 * brief calls out. RUNNING agents are unaffected by this bound: their
 * snapshot is read live from the still-open ConversationManager, whose size
 * is already governed by the existing context-window compaction machinery
 * (core/context-compaction.ts), not by this retention ring.
 */
export const DEFAULT_CONVERSATION_SNAPSHOT_RETENTION = 20;

/** Finished agent records kept by default; each holds its full output and usage, so a long-lived process cannot keep them all. */
export const DEFAULT_TERMINAL_AGENT_RETENTION = 500;

/** The built-in agent kinds, by name, from the one template table. */
export const AGENT_TEMPLATES: Record<string, { description: string; defaultTools: string[] }> = Object.fromEntries(
  BUILTIN_AGENT_TEMPLATES.map((template) => [template.name, { description: template.description, defaultTools: [...template.tools] }]),
);

/** Legacy starts remain valid; owned starts require an explicit real receipt. */
export interface AgentContractRunner {
  startForOwner(record: AgentRecord, options?: ContractStartOptions): StartedContract | Promise<StartedContract>;
  assertOwnedExecution?: ContractRunner['assertOwnedExecution'];
  startOwnedForOwner?: ((record: AgentRecord, options?: ContractStartOptions) => OwnedStartedContract | Promise<OwnedStartedContract>);
}

/** One captured invocation, not a later wake of the same mutable agent record. */
export interface OwnedAgentExecution {
  readonly record: AgentRecord;
  /** Immutable-at-settlement snapshot, taken before any queued wake starts. */
  readonly settled: Promise<AgentRecord>;
  cancel(): void;
}

export interface OwnedSpawnContext {
  reserved(record: AgentRecord, slot: AgentExecutionSlot): void;
  startContract(record: AgentRecord, signal: AbortSignal): Promise<{ readonly settled: Promise<void>; cancel(reason: string): boolean }>;
}

export interface AgentExecutionSlot {
  readonly controller: AbortController;
  readonly settled: Promise<void>;
  active: boolean;
}

export interface AgentExecutionState {
  readonly work: OwnedScope;
  readonly slots: Set<AgentExecutionSlot>;
  tail?: Promise<void> | undefined;
}

export interface AgentExecutionReservation {
  readonly begin: (operation: PromiseLike<void> | void) => void;
  readonly controller: AbortController;
  readonly previous: Promise<void> | undefined;
  readonly slot: AgentExecutionSlot;
}
