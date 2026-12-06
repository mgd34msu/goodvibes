/**
 * The contract runner (docs/design/contract-runner.md sections 1, 2.2, 6.5
 * and 7.3): `createContractRunner(deps)` owns every contract's lifecycle.
 *
 * - `start` resolves repository placement without blocking the host, then
 *   creates the contract and its owner record (the record parents and
 *   surfaces wait on; it runs no model). The contract is
 *   shaped and planned (planner.ts), then its groups run on one orchestration
 *   engine per contract (group-runner.ts) with the full nudge loop
 *   (agent-hooks.ts, unit-failures.ts).
 * - At most `contract.maxActiveContracts` contracts are past `queued`; the
 *   rest wait in a FIFO queue and the oldest starts whenever one ends. A
 *   contract awaiting its owner keeps its slot.
 * - A contract ends passed, failed or cancelled. The owner record ends with
 *   it: its status, answer (`fullOutput`), status line (operator audience
 *   only), usage and tool-call totals are the contract's.
 *
 * Group and deliverable judging, stall routing, owner escalations and the
 * commit are the correction and completion steps (steps.ts). The owner's
 * replies to escalations arrive through `reply`.
 *
 * Session mode: when the user forbids delegation, the contract's
 * one unit is done by the session's own turns (the core turn loop binds its
 * turn to the unit and is held and nudged exactly as a sub-agent is); no
 * engine runs and no sub-agent is spawned.
 *
 * Decomposition:
 * - `runner-types.ts`: public types, constants, status formatting, shared state
 * - `runner-lifecycle.ts`: process leases, settlement, terminal transitions, disposal
 * - `runner-execution.ts`: unit settlement callbacks, input prep, planning, session mode
 * - `runner-start.ts`: standard, from-plan, owner, and idempotent start pipelines
 * - `runner-durable.ts`: durable admission boundary, start, resume, inspect, join
 */
import type { ContractEvent } from '../../events/contract.js';
import { setAgentProgress } from '../agents/progress-audience.js';
import type { BudgetCeiling } from '../orchestration/types.js';
import { noteListChanged } from '../runtime/list-changes.js';
import type { AgentRecord } from '../tools/agent/index.js';
import { logger } from '../utils/logger.js';
import { projectIdentityOf } from '../workspace/project-identity.js';
import { createUnitCheckLoop, queueSessionNudge } from './agent-hooks.js';
import { readContractConfig } from './config.js';
import { DurableContractAdmissions } from './durable-admission.js';
import { OwnerReplyRefusedError } from './escalation.js';
import { emitContractEvent } from './events.js';
import { createContractFleetControls } from './fleet-controls.js';
import { createGroupRunner } from './group-runner.js';
import { inspectContractIntegration } from './integration-inspection.js';
import type { NativeContractServices } from './native-decisions.js';
import { CONTRACT_RUNNER_AGENT_ID } from './nudge.js';
import { createContractPlanSync } from './plan-sync.js';
import { createContractResume } from './resume.js';
import type { ContractRun, RunEnv } from './run-context.js';
import { createRunnerDurable } from './runner-durable.js';
import { createRunnerExecution } from './runner-execution.js';
import { createRunnerLifecycle } from './runner-lifecycle.js';
import { createRunnerStart } from './runner-start.js';
import {
  boundedWait,
  EMPTY_CLOSE_REPORT,
  ownerProgress,
  snapshotContractId,
  WORK_PLAN_FLUSH_LIMIT_MS,
  workStatusWords,
  type ContractRunner,
  type ContractRunnerDeps,
  type RunnerState,
  type UnitRetryOutcome,
} from './runner-types.js';
import { createContractSteps, type ContractStepsWithReplies } from './steps.js';
import { isTerminalContractStatus, isTerminalUnitStatus, type Contract, type ContractView } from './types.js';
import { createUnitActivity } from './unit-activity.js';
import { createUnitFailureHandling } from './unit-failures.js';

export type {
  ContractRunner,
  ContractRunnerDeps,
  ContractStartOptions,
  IdempotentStartedContract,
  IdempotentStartRequest,
  OwnedStartedContract,
  StartedContract,
  UnitRetryOutcome,
} from './runner-types.js';
export {
  AGENT_MANAGER_SESSION_ID,
  currentBase,
  failureStatusLine,
  filesModified,
  resolveIsolation,
  workStatusWords,
} from './runner-types.js';
export { dispatchStartFingerprint } from './runner-start.js';

export function createContractRunner(deps: ContractRunnerDeps): ContractRunner & Required<Pick<ContractRunner, 'inspectIntegration' | 'remove'>> {
  const now = deps.now ?? Date.now;
  const state: RunnerState = {
    deps,
    now,
    durableAdmissions: new DurableContractAdmissions(deps.store.projectRoot),
    durableLeases: new Map(),
    processLeases: new Map(),
    heldContracts: new Map(),
    placementAbort: new AbortController(),
    listeners: new Set(),
    runs: new Map(),
    settlements: new Map(),
    settling: new Map(),
    disposalCheckpoints: new Map(),
    admitted: new Set(),
    queue: [],
    pricing: { priceUsage: deps.priceUsage, priceProvenance: deps.priceProvenance },
    getStatus: (agentId: string): AgentRecord | null => deps.agentManager.getStatus(agentId),
    idempotentStarts: new Map(),
    disposed: false,
    hostClosing: false,
    closing: undefined,
  };

  function emit(contract: Contract, event: ContractEvent): void {
    const occurrence = emitContractEvent(deps.runtimeBus, contract.sessionId, event, contract.projectRoot);
    for (const listener of state.listeners) {
      try {
        listener(occurrence);
      } catch {
        // A listener cannot break the runner; the store and surfaces log their own faults.
      }
    }
  }

  function on(listener: (event: ContractEvent) => void): () => void {
    state.listeners.add(listener);
    return () => state.listeners.delete(listener);
  }

  function setOwnerProgress(contract: Contract): void {
    const owner = state.getStatus(contract.ownerAgentId);
    if (owner !== null && owner.status === 'running') setAgentProgress(owner, ownerProgress(contract), 'operator');
  }

  function updateOwnerProgress(run: ContractRun): void {
    setOwnerProgress(run.contract);
  }

  function setLivePhase(run: ContractRun, phase: string | undefined): void {
    if (run.contract.planningPhase === phase) return;
    run.contract.planningPhase = phase;
    updateOwnerProgress(run);
    noteListChanged({
      list: 'work',
      change: 'changed',
      project: projectIdentityOf(run.contract.projectRoot),
    });
  }

  /**
   * A contract whose checkpoint cannot be written reads healthy until the process exits and the work is lost.
   * The read view says so; the stored contract is left as it is, so the warning is never itself persisted.
   */
  function withCheckpointWarning<T extends Pick<ContractView, 'id' | 'status' | 'statusLine'>>(view: T): T {
    const failure = deps.store.writeFailure(view.id);
    if (failure === null) return view;
    const base = view.statusLine ?? workStatusWords(view.status);
    return { ...view, statusLine: `${base} (warning: ${failure.message} What it did since it was last saved is lost if the daemon stops.)` };
  }

  /**
   * A contract paused on its owner after a failed session turn is not running, so it does not count
   * against the active limit: queued contracts, in any session, must not wait indefinitely on an owner
   * who has not answered. Other waits for the owner still hold their slot.
   */
  const activeCount = (): number => {
    let count = 0;
    for (const id of state.admitted) {
      const contract = state.runs.get(id)?.contract;
      // A failed unit's question does not free the slot: the contract's other units go on working.
      const paused = contract?.status === 'awaiting-owner' && contract.escalations.some((item) => item.resolvedAt === undefined && item.failurePause === true
        && (item.scope !== 'unit' || contract.sessionMode === true));
      if (!paused) count++;
    }
    return count;
  };

  /** Takes a slot for the contract and starts it, or, for a resumed contract that waited, takes up its step. */
  function admit(run: ContractRun): void {
    if (run.terminal || state.disposed) return;
    state.admitted.add(run.id);
    if (run.contract.durableAdmission !== undefined) {
      void durable.launchDurable(run).catch((error: unknown) => lifecycle.endOnHostFault(run, 'it could not start from the queue: what it was admitted with no longer holds', error));
    } else void run.work.run('contract work', () => run.contract.resumeFrom === undefined ? execution.activate(run) : resume.continueResumed(run));
  }

  function dequeue(): void {
    const cap = env.config().maxActiveContracts;
    while (state.queue.length > 0 && activeCount() < cap && !state.disposed) {
      const next = state.queue.shift()!;
      if (next.terminal) continue;
      next.decide('queued', next.id, 'a slot opened; starting');
      admit(next);
    }
  }

  const native: NativeContractServices | undefined = deps.nativeDecisions === undefined ? undefined : {
    host: deps.nativeDecisions,
    changed: contract => { deps.store.put(contract); },
    checkpoint: contract => { deps.store.put(contract); if (!deps.store.write(contract.id)) throw new Error('Native semantic checkpoint failed'); },
    cancel: (contract, reason) => { const run = state.runs.get(contract.id); if (run !== undefined) lifecycle.cancelRun(run, reason); },
  };
  const env: RunEnv = {
    native,
    now,
    ...(deps.wait === undefined ? {} : { wait: deps.wait }),
    config: () => readContractConfig(deps.configManager),
    emit,
    touchAgent: (agentId) => activity.touch(agentId),
    contractMoved: (contract) => setOwnerProgress(contract),
  };

  deps.messageBus.registerAgent({ agentId: CONTRACT_RUNNER_AGENT_ID, role: 'orchestrator' });
  const detachStore = deps.store.attach(on);
  const planSync = createContractPlanSync({
    workPlanService: deps.workPlanService,
    planManager: deps.planManager,
    getContract: (contractId) => state.runs.get(contractId)?.contract ?? deps.store.get(contractId) ?? deps.store.ended(contractId),
  });
  const detachPlanSync = on(planSync.onEvent);

  // When each step's agent was last heard from, kept on the step for its row; nothing acts on it by a clock.
  const activity = createUnitActivity({
    runtimeBus: deps.runtimeBus,
    heard: (agentId, at) => {
      for (const run of state.runs.values()) {
        if (run.terminal) continue;
        const found = run.activeUnitOf(agentId);
        if (found !== null) { found.unit.heardAt = at; return; }
      }
    },
    now,
  });

  const lifecycle = createRunnerLifecycle({
    state,
    env,
    groups: () => groups,
    dequeue,
    detachListeners: () => {
      activity.dispose();
      failures.dispose();
      // Disposal preserves a restart checkpoint; explicit cancel persists a
      // terminal outcome instead. Flush and detach writers before in-memory
      // cancellation can publish failed item states or late cleanup events.
      detachStore();
      detachPlanSync();
    },
  });

  const execution = createRunnerExecution({
    state,
    native,
    groups: () => groups,
    steps: () => steps,
    failures: () => failures,
    withCurrentDurableExecution: (run, execute) => durable.withCurrentDurableExecution(run, execute),
    fail: (run, kind, reason) => lifecycle.fail(run, kind, reason),
    endOnHostFault: (run, what, error) => lifecycle.endOnHostFault(run, what, error),
    settleEnded: (run) => lifecycle.settleEnded(run),
    updateOwnerProgress,
  });

  const ownSteps = createContractSteps({
    judgmentLog: deps.judgmentLog,
    readOwnerEvidence: deps.readOwnerEvidence,
    native,
    agentManager: deps.agentManager,
    configManager: deps.configManager,
    runtimeBus: deps.runtimeBus,
    routeSelector: deps.routeSelector,
    decompositionRunner: deps.decompositionRunner,
    plannerDeps: (run) => execution.plannerDeps(run),
    getStatus: state.getStatus,
    groups: () => groups,
    checks: () => checks,
    continuePlanning: (run, outcome) => execution.continuePlanning(run, outcome),
    ownerProgress: (run) => updateOwnerProgress(run),
    setLivePhase: (run, phase) => setLivePhase(run, phase),
    checkpoint: run => { deps.store.put(run.contract); if (!deps.store.write(run.id)) throw new Error('Contract correction checkpoint failed'); },
  });
  const untrackedSteps = { ...ownSteps, ...deps.steps };
  // Every step, including host overrides, runs under the contract's real
  // lifetime. Reserve before calling it: steps can end the contract inline.
  const steps = Object.fromEntries(Object.entries(untrackedSteps).map(([key, step]) => [
    key,
    (run: ContractRun, ...args: unknown[]) => run.work.run('contract work', () =>
      ((run.contract.nativeSource === undefined ? step : ownSteps[key as keyof typeof ownSteps]) as (run: ContractRun, ...args: unknown[]) => Promise<unknown>)(run, ...args)),
  ])) as unknown as ContractStepsWithReplies;

  const checks = createUnitCheckLoop({
    readOwnerEvidence: deps.readOwnerEvidence,
    checkpoint: run => deps.store.scheduleWrite(run.id),
    checkpointSeverity: run => {
      // A shutdown snapshot must not be overwritten by cancellation cleanup.
      // settleWork adds late usage to its detached resumable state instead.
      if (state.disposed) return;
      if (deps.store.get(run.id) !== run.contract || !deps.store.write(run.id)) throw new Error('Contract severity checkpoint failed');
    },
    findRun: (contractId) => state.runs.get(contractId),
    agentManager: deps.agentManager,
    messageBus: deps.messageBus,
    configManager: deps.configManager,
    runtimeBus: deps.runtimeBus,
    activity,
    escalations: steps,
    failContract: (run, kind, reason) => lifecycle.fail(run, kind, reason),
    unitPassed: (run, unit) => (run.contract.sessionMode === true ? execution.sessionUnitPassed(run, unit) : groups.unitPassed(run, unit)),
    respawnUnit: (run, unit, reason, firstTurn) => {
      // Session mode has no agent to respawn: the nudge waits for the session's next turn.
      if (run.contract.sessionMode === true) queueSessionNudge(run, unit, firstTurn, unit.nudges.at(-1)?.id ?? '');
      else groups.requeueUnit(run, unit, reason, 'resume', firstTurn);
    },
    sessionUnit: execution.sessionUnit,
  });

  const groups = createGroupRunner({
    createEngine: deps.createEngine,
    fleetCapacity: deps.fleetCapacity,
    routeSelector: deps.routeSelector,
    getStatus: state.getStatus,
    activity,
    settlement: execution.settlement,
    steps,
    pricing: state.pricing,
    failContract: (run, kind, reason) => lifecycle.fail(run, kind, reason),
    failUnit: (run, unit, kind, reason) => failures.failUnit(run, unit, kind, reason),
    readOwnerEvidence: deps.readOwnerEvidence,
  });

  const failures = createUnitFailureHandling({
    runs: () => state.runs.values(),
    hostClosing: () => state.hostClosing,
    agentManager: deps.agentManager,
    runtimeBus: deps.runtimeBus,
    checks,
    failContract: (run, kind, reason) => lifecycle.fail(run, kind, reason),
    cancelContract: (run, reason) => lifecycle.cancelRun(run, reason),
    pauseFailedUnit: (run, unit, reason) => ownSteps.pauseFailedUnit(run, unit, reason) !== null,
  });

  const starter = createRunnerStart({
    state,
    env,
    activeCount,
    admit,
    reserveSettlement: lifecycle.reserveSettlement,
    newRun: lifecycle.newRun,
    cancelRun: lifecycle.cancelRun,
    endOnHostFault: lifecycle.endOnHostFault,
    withCheckpointWarning,
  });

  const durable = createRunnerDurable({
    state,
    env,
    activeCount,
    assertOwnedExecution: starter.assertOwnedExecution,
    captureStartInput: starter.captureStartInput,
    reserveCreation: starter.reserveCreation,
    spawnOwner: starter.spawnOwner,
    create: starter.create,
    newRun: lifecycle.newRun,
    fail: lifecycle.fail,
    endOnHostFault: lifecycle.endOnHostFault,
    activate: execution.activate,
    continueResumed: (run) => resume.continueResumed(run),
    prepareNative: (run) => resume.prepareNative(run),
  });

  const resume = createContractResume({
    nativeOnly: deps.nativeDecisions !== undefined,
    store: deps.store,
    isLive: (contractId) => state.runs.has(contractId) || state.heldContracts.has(contractId),
    beforeClaim: lifecycle.drainingClaimFor,
    claim: lifecycle.claimProcessLease,
    hold: (contract, code, reason) => {
      deps.store.hold(contract);
      state.heldContracts.set(contract.id, { code, reason, at: now() });
      // A contract held without its claim is not this process's: nothing keeps a claim it never got.
      if (code === 'claim-unavailable') lifecycle.releaseProcessLease(contract.id);
    },
    adopt: (contract) => {
      deps.store.hold(contract);
      const run = lifecycle.newRun(contract);
      const owner = state.getStatus(contract.ownerAgentId);
      if (owner === null || (owner.contractId === contract.id && owner.contractRole === 'owner'
        && owner.status !== 'running' && owner.status !== 'pending')) {
        starter.spawnOwner(contract, contract.id, contract.ownerAgentId);
        updateOwnerProgress(run);
      }
      return run;
    },
    hasSlot: () => activeCount() < env.config().maxActiveContracts,
    takeSlot: (run) => { state.admitted.add(run.id); },
    enqueue: (run) => { state.queue.push(run); },
    fail: lifecycle.fail,
    failUnit: (run, unit, kind, reason) => failures.failUnit(run, unit, kind, reason),
    groups,
    checks,
    steps,
    activate: (run) => run.work.run('activate', () => execution.activate(run)),
    plan: (run) => run.work.run('replan', () => execution.replan(run)),
    sessionUnitPassed: execution.sessionUnitPassed,
    ownerProgress: updateOwnerProgress,
  });

  const fleetControls = createContractFleetControls({
    runs: () => state.runs.values(),
    operatorPick: (run, unitId, attemptId) => steps.operatorPick(run, unitId, attemptId),
  });

  // ── The API ─────────────────────────────────────────────────────────────────

  return {
    nativeMode: deps.nativeDecisions !== undefined,
    startDurable: durable.startDurable,
    resumeDurable: durable.resumeDurable,
    start: starter.start,
    startIdempotent: starter.startIdempotent,
    startFromPlanIdempotent: starter.startFromPlanIdempotent,
    startFromPlan: starter.startFromPlan,
    startForOwner: starter.startForOwner,
    startOwnedForOwner: starter.startOwnedForOwner,
    assertOwnedExecution: starter.assertOwnedExecution,
    inspectDurable: durable.inspectDurable,
    joinDurable: durable.joinDurable,
    join: (contractId) => state.settlements.get(contractId)?.promise ?? Promise.resolve(),
    inspectIntegration: (contractId) => inspectContractIntegration(state.runs.get(contractId), state.disposed),
    get: (contractId) => {
      const contract = deps.store.get(contractId) ?? deps.store.ended(contractId);
      return contract === null ? null : withCheckpointWarning(structuredClone(contract));
    },
    list: (filter = {}) => {
      const held = deps.store.list();
      // Ended contracts are listed from their summaries; only those the filter keeps are read.
      const heldIds = new Set(held.map((contract) => contract.id));
      const ended = filter.includeTerminal !== true ? [] : deps.store.listEnded()
        .filter((summary) => !heldIds.has(summary.id) && (filter.sessionId === undefined || summary.sessionId === filter.sessionId)
          && (filter.admit === undefined || filter.admit(summary)))
        .flatMap((summary) => { const contract = deps.store.ended(summary.id); return contract === null ? [] : [contract]; });
      return [...held.filter((contract) => filter.admit === undefined || filter.admit(contract)), ...ended]
        .filter((contract) => filter.sessionId === undefined || contract.sessionId === filter.sessionId)
        .filter((contract) => filter.includeTerminal === true || !isTerminalContractStatus(contract.status))
        .map((contract) => withCheckpointWarning(structuredClone(filter.includeInputSnapshot === false
          ? { ...contract, inputSnapshot: undefined } : contract)));
    },
    remove: (contractId) => {
      if (state.runs.has(contractId) || state.settling.has(contractId) || state.settlements.has(contractId)) return 'not-ended';
      return deps.store.remove(contractId);
    },
    retryUnit: async (contractId, unitId) => {
      const refused = (reason: string): UnitRetryOutcome => ({ outcome: 'refused', reason });
      const run = state.runs.get(contractId);
      // Said in the words of the work: a step by its title, never "unit u2" or the record's id.
      if (run === undefined || run.terminal) return refused('the work is not running here; work that ended runs again when you ask for it again');
      const unit = run.unit(unitId);
      if (unit === undefined) return refused(`the work has no such step; its steps are ${run.contract.units.map((candidate) => `"${candidate.title || candidate.id}"`).join(', ') || 'not planned yet'}`);
      const step = `step "${unit.title || unit.id}"`;
      if (run.contract.sessionMode === true) return refused(`${step} is worked in the conversation itself; go on there`);
      if (unit.status === 'passed' || unit.status === 'held-merge') {
        const itemId = unit.attemptUnits === undefined ? unit.id : unit.attemptSelection?.pickedId;
        const commit = itemId === undefined || run.engine === null ? null : await run.engine.retryItemCommit(itemId);
        if (commit === null) {
          return refused(itemId === undefined
            ? `${step} waits for the best of its tries to be chosen; there is nothing to run again`
            : unit.status === 'held-merge'
              ? `${step} is done and its changes are committed; it waits for its branch to merge, so there is nothing to run again`
              : `${step} is done and its work is kept; there is nothing to run again`);
        }
        if (commit.status === 'failed') return refused(`the commit of ${step} failed again: ${commit.reason ?? 'no reason given'}; its changes are still uncommitted and its branch is not merged until the commit lands`);
        const merged = run.contract.isolation === 'worktree' ? '; its branch was handed on to merge' : '';
        return { outcome: 'committed', reason: commit.status === 'committed' ? `the changes of ${step} were committed (${commit.hash ?? 'no hash'})${merged}` : `${step} had nothing left to commit${merged}` };
      }
      // A failed unit waits on its owner: running it again is answering its pause "retry".
      const failurePause = run.contract.escalations.find((item) => item.resolvedAt === undefined && item.failurePause === true && item.scope === 'unit' && item.targetId === unit.id);
      if (failurePause !== undefined) {
        try { await steps.reply(run, failurePause.id, 'retry'); }
        catch (error) { if (error instanceof OwnerReplyRefusedError) return refused(error.message); throw error; }
        return { outcome: 'restarted', reason: `${step} failed and runs again with a fresh agent; the steps waiting on it run once it is done` };
      }
      if (isTerminalUnitStatus(unit.status)) return refused(`${step} ${unit.status === 'failed' ? 'failed' : 'was stopped'} and the work ended with it; ask for the work again for what is left`);
      if (unit.status === 'pending' || unit.status === 'blocked') return refused(`${step} has not started yet; it starts once what it waits on is done`);
      if (unit.status === 'fixing') return refused(`a fix is being planned for ${step}; run it again once the fix is in place`);
      groups.requeueUnit(run, unit, 'run again at the owner\'s request', 'fresh-unit');
      return { outcome: 'restarted', reason: `${step} runs again with a fresh agent` };
    },
    raiseBudget: (contractId, ceiling) => {
      const run = state.runs.get(contractId);
      if (run === undefined || run.terminal) return false;
      const previous = run.contract.budget;
      // A limit the owner did not name keeps its value: raising the cost ceiling never drops the token ceiling.
      const tokens = ceiling.maxTokens ?? previous?.maxTokens;
      const cost = ceiling.maxCostUsd ?? previous?.maxCostUsd;
      const budget: BudgetCeiling = { ...(tokens === undefined ? {} : { maxTokens: tokens }), ...(cost === undefined ? {} : { maxCostUsd: cost }) };
      // Each running group was given what remained of the old ceiling; it gets the difference on top.
      const moved = (nowLimit: number | undefined, before: number | undefined, next: number | undefined): number | undefined =>
        next === undefined ? undefined : nowLimit === undefined || before === undefined ? next : Math.max(0, nowLimit + (next - before));
      for (const workstream of run.engine?.listWorkstreams() ?? []) {
        const maxTokens = moved(workstream.budget?.maxTokens, previous?.maxTokens, budget.maxTokens);
        const maxCostUsd = moved(workstream.budget?.maxCostUsd, previous?.maxCostUsd, budget.maxCostUsd);
        const next: BudgetCeiling | undefined = maxTokens === undefined && maxCostUsd === undefined ? undefined
          : { ...(maxTokens === undefined ? {} : { maxTokens }), ...(maxCostUsd === undefined ? {} : { maxCostUsd }) };
        run.engine!.updateBudget(workstream.id, next);
      }
      // A durable run's stored-run check compares the limit it was admitted with; this one is the owner's from now on.
      Object.assign(run.contract, { budget, ...(run.contract.durableAdmission !== undefined ? { budgetSetByOwner: true as const } : {}) });
      run.decide('owner-replied', run.id, `budget set to ${[budget.maxCostUsd === undefined ? '' : `$${budget.maxCostUsd}`, budget.maxTokens === undefined ? '' : `${budget.maxTokens} tokens`].filter(Boolean).join(' and ') || 'no ceiling'} by the owner`);
      if (run.contract.statusLine?.includes('its spending limit is used up') === true || run.contract.statusLine?.includes('its budget is used up') === true) run.contract.statusLine = undefined;
      deps.store.put(run.contract);
      return true;
    },
    cancel: (contractId, reason) => {
      const run = state.runs.get(contractId);
      if (run !== undefined) return lifecycle.cancelRun(run, reason);
      const hold = state.heldContracts.get(contractId);
      const contract = hold === undefined || state.disposed ? null : deps.store.get(contractId);
      // Only a hold this process has the run claim for may be settled here; without the claim another process may run it.
      if (hold === undefined || hold.code !== 'input-unavailable' || contract === null || isTerminalContractStatus(contract.status)) return false;
      state.heldContracts.delete(contractId);
      // The held contract becomes a run of this runner only to end: the ordinary cancel writes it cancelled,
      // settles its owner record and releases its claim once written.
      return lifecycle.cancelRun(lifecycle.newRun(contract), `${reason} (it was held: ${hold.reason})`);
    },
    held: (contractId) => state.heldContracts.get(contractId) ?? null,
    reply: async (contractId, escalationId, text) => {
      const run = state.runs.get(contractId);
      if (run === undefined || run.terminal) throw new OwnerReplyRefusedError(`contract ${contractId} is not running`, 'ended');
      // Only a failure pause (retry or cancel) is answerable on a native contract; it grants no approval.
      const failurePause = run.contract.escalations.some((item) => item.id === escalationId && item.failurePause === true);
      if (run.contract.nativeSource !== undefined && !failurePause) throw new OwnerReplyRefusedError('Native contracts do not accept owner approval replies', 'unsupported');
      return steps.reply(run, escalationId, text);
    },
    pauseForOwnerRetry: (contractId, failure) => {
      const run = state.runs.get(contractId);
      if (run === undefined || run.terminal) throw new Error(`contract ${contractId} is not running`);
      // Synchronous on purpose: the caller must see the pause recorded before it does anything else.
      const escalationId = ownSteps.pauseForOwnerRetry(run, failure).id;
      // The paused contract gives up its slot: start whatever was waiting for one.
      dequeue();
      return { escalationId };
    },
    flushWorkPlan: () => boundedWait(planSync.flush(), WORK_PLAN_FLUSH_LIMIT_MS),
    resumeAll: async () => { await deps.providersReady?.(); return resume.resumeAll(); },
    importContract: (snapshotJson, force = false) => {
      // Replacing the stored object under a live run would leave that run
      // mutating a detached copy whose final checkpoint is then refused.
      const id = snapshotContractId(snapshotJson);
      if (id !== undefined && (state.runs.has(id) || state.settling.has(id))) {
        logger.warn('contract runner: import refused, the contract is running or still settling here; cancel it or wait for it to end first', { contractId: id });
        return false;
      }
      return deps.store.importContract(snapshotJson, force);
    },
    serializeContract: (contractId) => deps.store.serialize(contractId),
    hooks: () => checks.hooks,
    fleetControls: () => fleetControls,
    on,
    prepareToClose: () => { state.hostClosing = true; },
    dispose: lifecycle.dispose,
    closed: () => state.closing ?? Promise.resolve(EMPTY_CLOSE_REPORT),
  };
}
