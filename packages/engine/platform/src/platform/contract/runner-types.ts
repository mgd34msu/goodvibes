/**
 * Shared public types, constants, status formatting helpers, and internal
 * state contracts for the contract runner (`runner.ts` and `runner-*.ts`).
 *
 * Leaf module: never imports from `runner.js` or any other `runner-*.js`.
 */
import type { ContractEvent } from '../../events/contract.js';
import type { AgentMessageBus } from '../agents/message-bus.js';
import type { DecompositionRunner } from '../core/plan-decomposition.js';
import type { FleetCapacityFn } from '../orchestration/elastic-pool.js';
import type { OrchestrationEngine } from '../orchestration/engine.js';
import type { BudgetCeiling, PriceProvenanceFn } from '../orchestration/types.js';
import type { RuntimeEventBus } from '../runtime/events/index.js';
import type { WorktreeRegistry } from '../runtime/worktree/registry.js';
import type { AgentManager, AgentRecord } from '../tools/agent/index.js';
import type { CloseReport } from '../utils/owned-work.js';
import type { ContractSessionHooks } from './agent-hooks.js';
import type { ContractConfigReader } from './config.js';
import type {
  DurableContractAdmissions,
  DurableContractBoundary,
  DurableContractExecution,
  DurableContractKey,
  DurableContractRequest,
  DurableStartedContract,
} from './durable-admission.js';
import type { FailurePauseInput, OwnerReplyOutcome } from './escalation.js';
import type { ContractFleetControls } from './fleet-controls.js';
import { resolveContractBase, resolveContractIsolation } from './git-placement.js';
import type { ContractEngineInput } from './group-runner.js';
import type { ContractIntegrationInspection } from './integration-inspection-wire.js';
import type { NativeContractDecisionHost } from './native-decisions.js';
import type { OwnerEvidenceReader } from './owner-evidence.js';
import type { ExecutionPlans, WorkPlanService } from './plan-sync.js';
import type { ContractHold, ResumeReport } from './resume.js';
import type { ContractRun } from './run-context.js';
import type { ContractSteps } from './steps.js';
import type { ContractCreationReservation, ContractRemoval, ContractStore } from './store.js';
import {
  isTerminalContractStatus,
  type Contract,
  type ContractOwnership,
  type ContractRouteSelector,
  type ContractStatus,
  type ContractView,
  type StartContractInput,
  type StartFromPlanInput,
} from './types.js';
import type { PriceUsageFn, UsagePricing } from './usage.js';

/** The key a session-mode contract's shared-tree lock is held under (a group id otherwise). */
export const SESSION_TREE_HOLDER = 'session';

/** How long a disposed runner waits for its runs to drain before releasing their claims and naming them still running. */
export const DISPOSE_DRAIN_LIMIT_MS = 5_000;

/** The longest a shutdown waits for queued work-plan writes; a stuck service must not hold the process open. */
export const WORK_PLAN_FLUSH_LIMIT_MS = 5_000;

export const EMPTY_CLOSE_REPORT: CloseReport = Object.freeze({
  stopped: Object.freeze([]),
  killed: Object.freeze([]),
  stillRunning: Object.freeze([]),
});

/** The session a contract gets when an agent spawn starts it with no conversation session (AgentManager's own event session). */
export const AGENT_MANAGER_SESSION_ID = 'agent-manager';

/** Unmet criteria named in a failure line; the rest are counted. */
const FAILURE_CRITERIA_NAMED = 8;

export interface ContractRunnerDeps {
  /**
   * Awaited before the contracts on disk resume: the providers from the home's
   * provider files load after start, and a resumed unit's agent names its
   * model, which is refused until its provider is registered.
   */
  readonly providersReady?: (() => Promise<void>) | undefined;
  readonly judgmentLog?: Pick<import('@goodvibes/judgment').DecisionLog, 'get'> | undefined;
  readonly readOwnerEvidence?: OwnerEvidenceReader | undefined;
  readonly getSelectedModel?: (() => Pick<import('../providers/registry-types.js').ModelDefinition, 'id' | 'provider' | 'registryKey' | 'displayName'>) | undefined;
  readonly nativeDecisions?: NativeContractDecisionHost | undefined;
  /** Host ledger synchronization and live deterministic validation for native-bound launches. */
  readonly durableAdmission?: DurableContractBoundary | undefined;
  readonly agentManager: Pick<AgentManager, 'spawn' | 'getStatus' | 'list' | 'cancel' | 'wakeWithSteer'> & Partial<Pick<AgentManager, 'join'>>;
  readonly messageBus: Pick<AgentMessageBus, 'send' | 'registerAgent'>;
  readonly runtimeBus: RuntimeEventBus;
  readonly configManager: ContractConfigReader;
  readonly projectRoot: string;
  /** Picks the model for the planner and every unit; required, there is no default model. */
  readonly routeSelector: ContractRouteSelector;
  /** Runs the read-only planner agent (agents/planner-decomposition-runner.ts). */
  readonly decompositionRunner: DecompositionRunner;
  /** One orchestration engine per contract. */
  readonly createEngine: (input: ContractEngineInput) => OrchestrationEngine;
  /** The fleet ceiling every contract's units share. */
  readonly fleetCapacity: FleetCapacityFn;
  readonly priceUsage: PriceUsageFn;
  readonly priceProvenance: PriceProvenanceFn;
  readonly store: ContractStore;
  /**
   * Individual correction and completion steps a host takes over (a surface
   * that answers attempt selections itself, a test); every other step is the
   * runner's own (steps.ts).
   */
  readonly steps?: Partial<ContractSteps> | undefined;
  /** The project work plan: each contract and unit as a task. Absent where the host has no project planning. */
  readonly workPlanService?: WorkPlanService | undefined;
  /** The execution plan: items a unit's agents worked on complete when the unit passes. */
  readonly planManager?: ExecutionPlans | undefined;
  /** The repository summary the planner starts from; defaults to the repo_map tool. */
  readonly readAccessFilter?: import('../tools/shared/read-access.js').ReadAccessFilter | undefined;
  readonly repositoryMap?: ((projectRoot: string) => Promise<string>) | undefined;
  readonly now?: (() => number) | undefined;
  /** Where an ended worktree-mode contract's tree is handed for removal (default: the project's worktree registry). */
  readonly worktrees?: Pick<WorktreeRegistry, 'releaseEnded'> | undefined;
  /** Waits `ms` or until `signal` aborts; defaults to a timer. A test injects its own so no real time passes. */
  readonly wait?: ((ms: number, signal: AbortSignal) => Promise<void>) | undefined;
  /**
   * Resolves the next time what a route is chosen from changes (the provider
   * registry's `routingChanged`). A contract no model can be routed to plan
   * waits on it instead of failing.
   */
  readonly routingChanged?: ((signal: AbortSignal) => Promise<void>) | undefined;
}

export interface StartedContract {
  /** Actual admitted work and cleanup, independent of terminal record status. */
  readonly settled?: Promise<void> | undefined;
  readonly contract: ContractView;
  /** The owner record parents wait on. */
  readonly owner: AgentRecord;
}

/** An owned start certifies real drainage and captures cancellation by contract id. */
export interface OwnedStartedContract extends StartedContract {
  readonly settled: Promise<void>;
  cancel(reason: string): boolean;
}

/** Live host restrictions on asynchronous preparation; never serialized. */
export interface ContractStartOptions {
  readonly signal?: AbortSignal | undefined;
  readonly assertCurrent?: (() => void) | undefined;
}

/** A caller's retry key for one start: the same principal and key name the same contract, across restarts. */
export interface IdempotentStartRequest {
  readonly principalId: string;
  readonly key: string;
  /**
   * `dispatch`: the key names work dispatched into a session made for it
   * (contracts.dispatch), so the request is the ask and the workspace only;
   * each attempt's session differs. Omitted: the whole start request.
   */
  readonly fingerprint?: 'start' | 'dispatch' | undefined;
}

/** A start by retry key: the contract, its owner's id, and whether it was started by an earlier call with the key. */
export interface IdempotentStartedContract {
  readonly contract: ContractView;
  readonly ownerAgentId: string;
  readonly replayed: boolean;
}

/** What `retryUnit` did: `restarted` (a fresh agent), `committed` (a failed commit recorded), or `refused` with the reason. */
export interface UnitRetryOutcome {
  readonly outcome: 'restarted' | 'committed' | 'refused';
  readonly reason: string;
}

export interface ContractRunner {
  /** Source-less legacy entry points/records must not activate approval fallback in a native owner. */
  readonly nativeMode?: boolean;
  /** Atomically bind a native attempt to one durable runner record. Exact replay never starts another execution. */
  startDurable(request: DurableContractRequest): Promise<DurableStartedContract>;
  /** Explicit restart of the same record, after fresh validation; never mint a second native attempt. */
  resumeDurable(key: DurableContractKey): Promise<DurableStartedContract>;
  /** Read-only durable receipt/checkpoint inspection; never loads execution or invokes admission. */
  inspectDurable?(key: DurableContractKey): DurableStartedContract | null;
  /** Non-executing drainage confirmation; a live foreign execution lease fails closed. */
  joinDurable?(key: DurableContractKey): Promise<void>;
  /** Resolves repository placement before publishing the contract and owner. */
  start(input: StartContractInput, options?: ContractStartOptions): Promise<StartedContract>;
  /**
   * `start` with a caller's retry key (contracts.start with an Idempotency-Key,
   * over either HTTP path). The first call starts the contract and records
   * the key with the contract store, so a retry, also one after a daemon
   * restart, gets the same contract back instead of starting the work twice;
   * the same key with a different request is refused (IDEMPOTENCY_KEY_REUSED, 409).
   * Cost: one small file read per start, one exclusive file write per new
   * contract. Optional for custom runners; the factory always supplies it.
   */
  startIdempotent?(input: StartContractInput, request: IdempotentStartRequest, options?: ContractStartOptions): Promise<IdempotentStartedContract>;
  /** {@link startFromPlan} by retry key, as {@link startIdempotent}. */
  startFromPlanIdempotent?(input: StartFromPlanInput, request: IdempotentStartRequest, options?: ContractStartOptions): Promise<IdempotentStartedContract>;
  /**
   * Starts a contract from a plan drafted before it (a launched plan proposal
   * or workstream draft): the planner keeps the drafted units and
   * writes their criteria, and every plan check runs.
   */
  startFromPlan(input: StartFromPlanInput, options?: ContractStartOptions): Promise<StartedContract>;
  /**
   * AgentManager.spawn's seam for a spawn that is not outside every contract:
   * the spawned record becomes the owner of a new contract whose
   * ask is its task. No executor runs for it.
   */
  startForOwner(ownerRecord: AgentRecord, options?: ContractStartOptions): Promise<StartedContract>;
  /** Checks owned-start prerequisites before AgentManager admits an owner record. */
  assertOwnedExecution(): void;
  /** Explicit capability for a scoped spawn; legacy custom runners may omit it. */
  startOwnedForOwner(ownerRecord: AgentRecord, options?: ContractStartOptions): Promise<OwnedStartedContract>;
  /** Waits for the actual work admitted by this contract, after it ends. */
  join(contractId: string): Promise<void>;
  get(contractId: string): ContractView | null;
  /** Detached live facts only; never loads, starts or resumes. Optional for custom runners; the factory always supplies it. */
  inspectIntegration?(contractId: string): ContractIntegrationInspection;
  list(filter?: { readonly sessionId?: string | undefined; readonly includeTerminal?: boolean | undefined;
    /** Display summaries do not need the captured repository's file manifest. Full reads remain the default. */
    readonly includeInputSnapshot?: boolean | undefined;
    /** Keeps only the contracts this accepts; an ended one is asked from its summary, so a refused one is never read from disk. */
    readonly admit?: ((owner: ContractOwnership) => boolean) | undefined }): ContractView[];
  /** Stops a contract and everything it runs. False when it is unknown or already ended. */
  cancel(contractId: string, reason: string): boolean;
  /**
   * Deletes an ended contract's record (its checkpoint, summary and run claim).
   * `not-ended` while it runs or still settles here, `native` for native work
   * (its native execution owns the record), `not-found` for an unknown id.
   * Ended contracts are also removed by retention (contract/store.ts).
   * Optional for custom runners; the factory always supplies it.
   */
  remove?(contractId: string): ContractRemoval;
  /**
   * Runs one unit again: a working unit gets a fresh agent, and a passed unit
   * whose commit failed has it recorded again. Refused, with the reason and
   * what to do instead, for a unit that has not started, is being fixed, or
   * ended with its contract. Optional for custom runners; the factory always supplies it.
   */
  retryUnit?(contractId: string, unitId: string): Promise<UnitRetryOutcome>;
  /**
   * Replaces a running contract's token and cost ceiling. Each running group's
   * remaining allowance moves by the same amount, and units waiting on the old
   * ceiling start. False when the contract is not running here. Optional for
   * custom runners; the factory always supplies it.
   */
  raiseBudget?(contractId: string, ceiling: BudgetCeiling): boolean;
  /**
   * Resolves once the project work plan holds the contracts' latest statuses, or after a bounded wait. A host that
   * is about to exit awaits it after `dispose`, which cannot: `dispose` is synchronous. Optional for custom runners;
   * the factory always supplies it.
   */
  flushWorkPlan?(): Promise<void>;
  /** An owner's free-text reply to an open escalation, read with the reply pattern. */
  reply(contractId: string, escalationId: string, text: string): Promise<OwnerReplyOutcome>;
  /**
   * A native session contract's turn keeps failing: it pauses (awaiting-owner, its
   * work kept) and asks the owner to retry or cancel. The answer goes through
   * `reply`; "retry" returns the contract to running, "cancel" stops it. This is
   * not an approval path: native contracts still have no owner approval of the work.
   * Throws for any contract that is not a running native session contract.
   */
  pauseForOwnerRetry(contractId: string, failure: FailurePauseInput): { readonly escalationId: string };
  /**
   * At startup: every contract on disk that had not ended
   * resumes at the step it was on, or is reaped as a zombie when what it needs
   * to resume is gone. The active-contract cap applies.
   */
  resumeAll(): Promise<ResumeReport>;
  importContract(snapshotJson: string, force?: boolean): boolean;
  serializeContract(contractId: string): string | null;
  /** Installed into AgentOrchestrator's tool dependencies and the core turn loop. */
  hooks(): ContractSessionHooks;
  /** The fleet operator verbs' controller over every running contract's engine, with contract-qualified ids. */
  fleetControls(): ContractFleetControls;
  on(listener: (event: ContractEvent) => void): () => void;
  /**
   * A stored contract this runner holds without running it, with why (its recorded input could not be restored, or
   * no run claim could be taken); null when it is not held. Optional for custom runners; the factory always supplies it.
   */
  held?(contractId: string): ContractHold | null;
  /**
   * The host is about to close (before its agents are cancelled): an agent ending from now on is neither a person
   * stopping the work nor a step failing, so nothing is cancelled or failed for it; `dispose` keeps the restart
   * checkpoint, and the work is gone on with at the next start.
   */
  prepareToClose?(): void;
  dispose(): void;
  /**
   * After `dispose`: resolves once every run's claim is released, each because its work drained or because it is
   * named in `stillRunning` after the drain deadline. A host that exits awaits it and reports what is still running.
   * Optional for custom runners; the factory always supplies it.
   */
  closed?(): Promise<CloseReport>;
}

/** Deferred settlement barrier held for one contract id until all admitted work drains. */
export interface SettlementEntry {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

/** One in-flight idempotent start keyed by principal and idempotency key. */
export interface InFlightIdempotentStart {
  readonly fingerprint: string;
  readonly started: IdempotentStartedContract;
}

/** Extra placement, reservation, and optional bindings passed into contract creation. */
export type CreateContractExtra = Pick<Contract, 'draftPlan' | 'durableAdmission'> & {
  readonly execution: DurableContractExecution;
  readonly creation: ContractCreationReservation;
  readonly signal?: AbortSignal;
  readonly current?: () => void;
};

/** Shared mutable runtime state owned by one `createContractRunner` instance. */
export interface RunnerState {
  readonly deps: ContractRunnerDeps;
  readonly now: () => number;
  readonly durableAdmissions: DurableContractAdmissions;
  readonly durableLeases: Map<string, () => void>;
  /** The claim this runner holds on each contract it runs, so a second process does not resume it. Released once the run's final checkpoint is written. */
  readonly processLeases: Map<string, () => void>;
  /** Stored contracts this runner holds without running, with why; the operator's status and cancel read it. */
  readonly heldContracts: Map<string, ContractHold>;
  /** Placement is prepared before a ContractRun exists. Disposal still owns those children. */
  readonly placementAbort: AbortController;
  readonly listeners: Set<(event: ContractEvent) => void>;
  readonly runs: Map<string, ContractRun>;
  readonly settlements: Map<string, SettlementEntry>;
  readonly settling: Map<string, ContractRun>;
  /** Disposal keeps its resumable control state. Only usage from work already admitted before disposal may be added after cancellation has drained. */
  readonly disposalCheckpoints: Map<string, Contract | null>;
  /** Contracts holding an active slot: admitted past the queue and not yet ended. */
  readonly admitted: Set<string>;
  readonly queue: ContractRun[];
  readonly pricing: UsagePricing;
  readonly getStatus: (agentId: string) => AgentRecord | null;
  readonly idempotentStarts: Map<string, Promise<InFlightIdempotentStart>>;
  disposed: boolean;
  /** Set by `prepareToClose`: the host is closing, and its agents ending say nothing about the work. */
  hostClosing: boolean;
  /** Resolves once every lease dispose kept for a draining run is released: drained, or named still running. */
  closing: Promise<CloseReport> | undefined;
}

/** Awaits `work` up to `limitMs`, clearing the unref'd timer on completion. */
export async function boundedWait(work: Promise<void>, limitMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([work, new Promise<void>((resolve) => { timer = setTimeout(resolve, limitMs); timer.unref?.(); })]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** `auto` isolation: a worktree when the root is a git repository with at least one commit, else the shared tree. */
export async function resolveIsolation(setting: 'auto' | 'worktree' | 'shared', projectRoot: string,
  signal: AbortSignal = new AbortController().signal): Promise<'worktree' | 'shared'> {
  return resolveContractIsolation(setting, projectRoot, signal);
}

/**
 * What the contract branch is measured and merged against: the branch checked
 * out in the project root, or, on a detached HEAD, the commit HEAD names (a
 * branch name the root is not on would measure the work against the wrong
 * history, or against nothing).
 */
export async function currentBase(projectRoot: string, signal: AbortSignal = new AbortController().signal): Promise<string> {
  return resolveContractBase(projectRoot, signal);
}

/** The contract id a snapshot names, when it can be read at all. */
export function snapshotContractId(snapshotJson: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(snapshotJson);
    const contract = parsed !== null && typeof parsed === 'object' && 'contract' in parsed ? parsed.contract : undefined;
    const id = contract !== null && typeof contract === 'object' && contract !== undefined && 'id' in contract ? contract.id : undefined;
    return typeof id === 'string' ? id : undefined;
  } catch {
    return undefined;
  }
}

/** The count of distinct files the contract's units changed, as their checks recorded them. */
export function filesModified(contract: Pick<Contract, 'units'>): number {
  return new Set(contract.units.flatMap((unit) => unit.touchedPaths)).size;
}

/** Where the work stands, in the words of a piece of work (its machine status stays in the record). */
export function workStatusWords(status: ContractStatus): string {
  const words: Readonly<Record<ContractStatus, string>> = {
    queued: 'The work waits for its turn to run', shaping: 'The work is being read', planning: 'The plan of the work is being written',
    'checking-plan': 'The plan of the work is being checked', running: 'The work is running', judging: 'The work\'s results are being checked',
    fixing: 'The work is being fixed', committing: 'The work\'s result is being put in the project', 'awaiting-owner': 'The work waits for you',
    passed: 'The work is done', failed: 'The work failed', cancelled: 'The work was stopped',
  };
  return words[status] ?? `The work is ${status}`;
}

/**
 * A failed contract's status line, from facts the contract holds: what failed
 * (the reason and the criteria still unmet), what work is kept and where, and
 * the next step. The owner did not choose the failure, so the line must let
 * them find and use the work.
 */
export function failureStatusLine(contract: Pick<Contract, 'id' | 'units' | 'groups' | 'criteria' | 'isolation' | 'branch' | 'worktreePath' | 'failureKind'>, reason: string): string {
  const unmet = [...new Set([...contract.criteria, ...contract.groups.flatMap((group) => group.criteria), ...contract.units.flatMap((unit) => unit.criteria)]
    .filter((criterion) => criterion.disposition === 'judged' && (criterion.status === 'unmet' || criterion.status === 'unshown'))
    // Named by their words, as the person wrote them: an id ("c2") tells a person nothing.
    .map((criterion) => `"${criterion.text.replace(/\s+/g, ' ').trim().slice(0, 80)}"`))];
  const unmetPart = unmet.length === 0 ? '' : `; results not met: ${unmet.slice(0, FAILURE_CRITERIA_NAMED).join('; ')}${unmet.length > FAILURE_CRITERIA_NAMED ? ` and ${unmet.length - FAILURE_CRITERIA_NAMED} more` : ''}`;
  const count = filesModified(contract);
  const files = `${count} changed file${count === 1 ? '' : 's'}`;
  const onBranch = contract.isolation === 'worktree' && contract.branch !== undefined;
  const kept = count === 0 ? 'no files were changed'
    : onBranch ? `${files} on its own branch ${contract.branch}`
    : `${files} left in your working tree`;
  const retry = contract.failureKind === 'judgment-unavailable' || contract.failureKind === 'transport'
    ? 'ask for the work again once the model is reachable' : 'ask for the work again, changed to address the reason above';
  // The kept branch is acted on by its controls in Work (merge it in, or discard it), never by a command to type.
  const next = count > 0 && onBranch ? `in Work, on this work, merge its branch into the project's branch or discard it; or ${retry}` : retry;
  // A reason that ends its own sentence is not given a second full stop.
  return `The work failed: ${reason.trim().replace(/[.]+$/u, '')}${unmetPart}. Kept: ${kept}. Next: ${next}.`;
}

/** The status line shown on a running contract's owner record. */
export function ownerProgress(contract: Contract): string {
  // A contract that waits (a budget, the shared tree, a route for its planner) says what for.
  if (contract.statusLine) return contract.statusLine;
  if (contract.status === 'awaiting-owner' || isTerminalContractStatus(contract.status)) return workStatusWords(contract.status);
  return contract.planningPhase ?? workStatusWords(contract.status);
}
