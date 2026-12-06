/**
 * Contract execution bridge: orchestration-engine unit settlement callbacks,
 * local input snapshot admission, shaping and planning transitions, and
 * session-mode execution.
 */
import { existsSync } from 'node:fs';
import { IsolatedWorktree } from '../agents/worktree.js';
import type { ContractPreSpawn, ContractUnitOutcome, ContractUnitSettlement } from '../orchestration/phase-runner.js';
import type { WorkItem } from '../orchestration/types.js';
import { noteListChanged } from '../runtime/list-changes.js';
import { getContractActionSource } from '../tools/agent/contract-binding.js';
import { projectIdentityOf } from '../workspace/project-identity.js';
import { delegationForbidden, saysYesAtAct } from './batteries/request-shape.js';
import { briefWithPreviousChecks, buildUnitBrief } from './brief.js';
import { conflictResolvedBy, startConflictMerge } from './conflict-repair.js';
import { DurableContractAdmissionError } from './durable-admission.js';
import type { GroupRunner } from './group-runner.js';
import { pinContractInputAdmission } from './input-authority.js';
import {
  assertContractExecutionView,
  assertContractInputView,
  captureContractInput,
  contractInputPath,
  materializeContractInput,
  prepareContractInputParent,
} from './input-snapshot.js';
import { nativeContractActionSource, nativeContractPort, type NativeContractServices } from './native-decisions.js';
import { assertOwnedContractSource } from './owned-source.js';
import { planContract, shapeContract, type ContractPlannerDeps, type PlanningOutcome, type ShapeOutcome } from './planner.js';
import { failureFromError, type ContractRun } from './run-context.js';
import { SESSION_TREE_HOLDER, type RunnerState } from './runner-types.js';
import type { ContractStepsWithReplies } from './steps.js';
import { captureTreeBaseline } from './tree-baseline.js';
import type { ContractFailureKind } from './types.js';
import type { UnitFailureHandling } from './unit-failures.js';
import { noteAgentUsage } from './usage.js';
import { takeSharedTreeForGroup } from './workstreams.js';

export interface RunnerExecutionDeps {
  readonly state: RunnerState;
  readonly native: NativeContractServices | undefined;
  readonly groups: () => GroupRunner;
  readonly steps: () => ContractStepsWithReplies;
  readonly failures: () => UnitFailureHandling;
  readonly withCurrentDurableExecution: (run: ContractRun, execute: () => Promise<void>) => Promise<void>;
  readonly fail: (run: ContractRun, kind: ContractFailureKind, reason: string) => void;
  readonly endOnHostFault: (run: ContractRun, what: string, error?: unknown) => void;
  readonly settleEnded: (run: ContractRun) => void;
  readonly updateOwnerProgress: (run: ContractRun) => void;
}

export interface RunnerExecution {
  readonly settlement: ContractUnitSettlement;
  plannerDeps(run: ContractRun): ContractPlannerDeps;
  prepareInput(run: ContractRun): Promise<void>;
  activate(run: ContractRun): Promise<void>;
  replan(run: ContractRun): Promise<void>;
  continuePlanning(run: ContractRun, outcome: ShapeOutcome | PlanningOutcome): Promise<void>;
  sessionUnit(sessionId: string, except?: ReadonlySet<string>): { readonly run: ContractRun; readonly unit: ContractRun['contract']['units'][number] } | null;
  sessionUnitPassed(run: ContractRun, unit: ContractRun['contract']['units'][number]): void;
}

export function createRunnerExecution(execDeps: RunnerExecutionDeps): RunnerExecution {
  const { state, native } = execDeps;
  const { deps } = state;

  /** What a contract unit's phase does before it spawns: spawn (with the current brief), wait for the runner after a restart, or settle. */
  function decideSpawn(item: WorkItem, signal: AbortSignal): Promise<ContractPreSpawn> {
    const run = item.contractId === undefined ? undefined : state.runs.get(item.contractId);
    const unit = item.contractUnitId === undefined ? undefined : run?.unit(item.contractUnitId);
    const cancelled: ContractPreSpawn = { kind: 'settled', outcome: 'cancelled' };
    if (run === undefined || unit === undefined || run.terminal || signal.aborted) return Promise.resolve(cancelled);
    const runtime = run.runtime(unit);
    const decided = runtime.preSpawn;
    if (decided === null) {
      const group = run.group(unit.groupId);
      if (group === undefined) return Promise.resolve(cancelled);
      // Items can wait behind peers, or survive a restart, with an old task.
      // Bind current accepted results when the worker is actually admitted.
      return Promise.resolve({ kind: 'spawn', task: briefWithPreviousChecks(buildUnitBrief(run.contract, group, unit, deps.readOwnerEvidence?.(run.contract, '')), unit) });
    }
    if (decided !== 'wait') {
      runtime.preSpawn = null;
      return Promise.resolve(decided);
    }
    // After a restart: the phase waits until a check, a respawn or the owner decides.
    return new Promise<ContractPreSpawn>((resolve) => {
      const entry = {
        resolve: (decision: ContractPreSpawn) => {
          signal.removeEventListener('abort', onAbort);
          resolve(decision);
        },
      };
      function onAbort(): void {
        if (runtime.spawnGate === entry) runtime.spawnGate = null;
        resolve(cancelled);
      }
      signal.addEventListener('abort', onAbort, { once: true });
      runtime.spawnGate = entry;
    });
  }

  const settlement: ContractUnitSettlement = {
    autonomousPort(item) {
      const run = item.contractId === undefined ? undefined : state.runs.get(item.contractId);
      return run?.contract.nativeSource === undefined ? undefined : port => nativeContractPort(run.contract, native, port, run.abort.signal);
    },
    autonomousSource(item) {
      const run = item.contractId === undefined ? undefined : state.runs.get(item.contractId);
      if (run === undefined) return undefined;
      if (run.contract.originalSource) return () => { run.abort.signal.throwIfAborted(); assertOwnedContractSource(run.contract); return getContractActionSource(run.contract)!(); };
      if (run.contract.nativeSource === undefined) return undefined;
      return nativeContractActionSource(run.contract, native, run.abort.signal);
    },
    clientOrigin(item) {
      const run = item.contractId === undefined ? undefined : state.runs.get(item.contractId);
      return run?.contract.clientOrigin;
    },
    withCurrentExecution(item, execute) {
      const run = item.contractId === undefined ? undefined : state.runs.get(item.contractId);
      if (run === undefined || run.terminal || run.abort.signal.aborted) return Promise.reject(new DurableContractAdmissionError('boundary'));
      if (run.contract.durableAdmission === undefined) return execute();
      // A refusal of the binding ends the run inside `withCurrentDurableExecution` (failed, said why). What rejects
      // after the binding admitted the step is the step's own agent run (its failure, or the bookkeeping of a failed
      // run that was replaced): the step's failure handling owns that, and the work is not ended for it here.
      return execDeps.withCurrentDurableExecution(run, execute);
    },
    settle(item, agentId, signal) {
      const run = item.contractId === undefined ? undefined : state.runs.get(item.contractId);
      const unit = item.contractUnitId === undefined ? undefined : run?.unit(item.contractUnitId);
      if (run === undefined || unit === undefined || run.terminal || signal.aborted) return Promise.resolve('cancelled');
      const runtime = run.runtime(unit);
      return new Promise<ContractUnitOutcome>((resolve) => {
        const entry = {
          agentId,
          resolve: (outcome: ContractUnitOutcome) => {
            signal.removeEventListener('abort', onAbort);
            resolve(outcome);
          },
        };
        function onAbort(): void {
          if (runtime.settlement === entry) runtime.settlement = null;
          resolve('cancelled');
        }
        signal.addEventListener('abort', onAbort, { once: true });
        runtime.settlement = entry;
        // Once the agent's execution drained, an end that published no event still settles the unit.
        void deps.agentManager.join?.(agentId).then(() => {
          // The contract keeps what the agent used, whatever later happens to its record.
          noteAgentUsage(run.contract, agentId, state.getStatus, state.pricing);
          setTimeout(() => { if (!run.terminal) execDeps.failures().reconcile(agentId); }, 0).unref?.();
        });
      });
    },
    async beforeSpawn(item, signal) {
      const decision = await decideSpawn(item, signal);
      if (decision.kind !== 'spawn') return decision;
      // The unit's diff is measured from here: taken before its first agent can write.
      const run = item.contractId === undefined ? undefined : state.runs.get(item.contractId);
      const unit = item.contractUnitId === undefined ? undefined : run?.unit(item.contractUnitId);
      if (run !== undefined && unit !== undefined && unit.baseline === undefined && !run.terminal) {
        // A step that repairs a conflicting merge starts with the other branch brought into its own tree (its agent
        // cannot run git there): the conflicting files hold both sides between markers for it to edit.
        const conflict = item.worktreePath === undefined ? undefined : conflictResolvedBy(run.group(unit.groupId), unit.id);
        if (conflict !== undefined) await startConflictMerge(item.worktreePath!, conflict);
        unit.baseline = await captureTreeBaseline(item.worktreePath ?? run.contract.worktreePath ?? run.contract.projectRoot);
      }
      return decision;
    },
  };

  function plannerDeps(run: ContractRun): ContractPlannerDeps {
    return {
      readOwnerEvidence: deps.readOwnerEvidence,
      native,
      onPlannerStarted: () => {
        deps.store.put(run.contract);
        if (!deps.store.write(run.contract.id)) throw new Error('Active planner checkpoint failed');
      },
      onPlanningPhaseChanged: () => {
        execDeps.updateOwnerProgress(run);
        noteListChanged({
          list: 'work',
          change: 'changed',
          project: projectIdentityOf(run.contract.projectRoot),
        });
      },
      decompositionRunner: deps.decompositionRunner,
      routeSelector: deps.routeSelector,
      configManager: deps.configManager,
      emit: (event) => {
        run.emit(event);
        // A contract that waits says why on its owner's row too, where its session's model reads it.
        if (event.type === 'CONTRACT_WAITING') execDeps.updateOwnerProgress(run);
      },
      ...(deps.repositoryMap === undefined ? {} : { repositoryMap: deps.repositoryMap }),
      readAccessFilter: deps.readAccessFilter,
      now: state.now,
      ...(deps.routingChanged === undefined ? {} : { routingChanged: deps.routingChanged }),
    };
  }

  /** Admit one local generation before shaping, repository mapping or planner execution. */
  async function prepareInput(run: ContractRun): Promise<void> {
    const { contract } = run;
    if (contract.inputSnapshot !== undefined) {
      pinContractInputAdmission(contract, run.abort.signal);
      await assertContractInputView(contract.inputSnapshot, run.abort.signal);
      if (contract.isolation === 'worktree') assertContractExecutionView(contract.inputSnapshot, contract.worktreePath!, contract.branch!);
      return;
    }
    if (contract.isolation !== 'worktree') return;
    if (contract.schemaVersion < 2) throw new Error('legacy worktree contract has no recorded input receipt; manual recovery is required');
    const snapshot = await captureContractInput(contract.projectRoot, { signal: run.abort.signal });
    contract.inputSnapshot = snapshot;
    pinContractInputAdmission(contract, run.abort.signal);
    // Persist provenance before any workspace/model admission. Partial creation is retained and holds recovery.
    if (!deps.store.write(contract.id)) throw new Error('contract input receipt could not be persisted');
    run.abort.signal.throwIfAborted();
    const inputPath = contractInputPath(snapshot);
    await prepareContractInputParent(snapshot, inputPath);
    await prepareContractInputParent(snapshot, contract.worktreePath!);
    await new IsolatedWorktree(contract.projectRoot, inputPath, `contract-input/${snapshot.id}`, contract.baseBranch ?? 'main').create(snapshot.inputCommit, false);
    await materializeContractInput(snapshot, inputPath, run.abort.signal);
    run.abort.signal.throwIfAborted();
    await new IsolatedWorktree(contract.projectRoot, contract.worktreePath!, contract.branch!, contract.baseBranch ?? 'main').create(snapshot.inputCommit, false);
    await materializeContractInput(snapshot, contract.worktreePath!, run.abort.signal);
    run.decide('created', contract.id, `admitted local input generation ${snapshot.id}; captured tree ${snapshot.inputTree}`);
  }

  /**
   * The user forbade delegation (6.6): the session's own turns do the one
   * unit in the project's own tree, so the contract runs in shared mode with
   * no contract branch.
   */
  function settleSessionMode(run: ContractRun): void {
    const { contract } = run;
    if (contract.shape === undefined || !delegationForbidden(contract.shape) || contract.sessionMode === true) return;
    contract.sessionMode = true;
    contract.isolation = 'shared';
    contract.branch = undefined;
    contract.worktreePath = undefined;
    contract.baseBranch = undefined;
    run.decide('shaped', contract.id, 'session mode: the user does not allow delegating, so the session does the work and no sub-agent is spawned');
  }

  /**
   * Read-only contracts whose isolation was not explicitly pinned to `'worktree'`
   * inspect the live checkout in shared mode (preserving uncommitted dirty files)
   * without creating an isolated worktree or snapshot.
   */
  function settleReadOnlyMode(run: ContractRun): void {
    const { contract } = run;
    if (contract.isolation !== 'worktree' || contract.inputSnapshot !== undefined || contract.shape === undefined) return;
    if (!saysYesAtAct(contract.shape.forbids_writing)) return;
    const requested = contract.durableAdmission?.input.isolation ?? contract.requestedIsolation;
    if (requested === 'worktree' || (requested === undefined && run.env.config().isolation === 'worktree')) return;
    contract.isolation = 'shared';
    contract.branch = undefined;
    contract.worktreePath = undefined;
    contract.baseBranch = undefined;
    run.decide('shaped', contract.id, 'read-only mode: writing is forbidden, so the contract inspects the live checkout in shared mode without creating a worktree');
  }

  /** Whether planning goes on after a shaping or planning outcome; settles the contract when it ended there. */
  function proceed(run: ContractRun, outcome: ShapeOutcome | PlanningOutcome): boolean {
    if (outcome.kind === 'shaped' || outcome.kind === 'accepted') return !run.terminal;
    if (outcome.kind === 'failed') execDeps.settleEnded(run);
    if (outcome.kind === 'cancelled' && run.contract.nativeSource !== undefined && !run.terminal) execDeps.endOnHostFault(run, 'a decision its plan needed was withdrawn before it answered');
    // A planner stopped while the contract still runs leaves nothing to run: say so instead of waiting.
    else if (outcome.kind === 'cancelled' && !run.terminal) execDeps.fail(run, 'planning', 'it has no plan: the agent writing its plan was stopped before it wrote one');
    if (outcome.kind === 'awaiting-owner') execDeps.updateOwnerProgress(run);
    return false;
  }

  /**
   * A session-mode contract runs: its one unit waits for the session's next
   * turn. The session's turns write in the shared tree, so the contract holds
   * the same shared-tree lock a shared-mode group takes, until it settles
   * (waiting for another holder is recorded). Its baseline is taken once and
   * is also each unit's, so a session turn finds it set.
   */
  async function startSession(run: ContractRun): Promise<void> {
    const { contract } = run;
    await takeSharedTreeForGroup(run, SESSION_TREE_HOLDER);
    if (run.terminal) return;
    contract.baseline ??= await captureTreeBaseline(contract.projectRoot);
    if (run.terminal) return;
    for (const unit of contract.units) unit.baseline ??= contract.baseline;
    run.moveContract('running');
    for (const group of contract.groups) run.moveGroup(group, 'running');
    for (const unit of contract.units) run.moveUnit(unit, 'running');
    run.decide('spawned', contract.id, 'session mode: the session\'s next turn takes the work; no sub-agent is spawned');
  }

  /** After planning, or an owner reply that settled the shape or the plan: plan on, or start the accepted plan. */
  async function continuePlanning(run: ContractRun, outcome: ShapeOutcome | PlanningOutcome): Promise<void> {
    const { contract } = run;
    if (outcome.kind === 'shaped') {
      settleSessionMode(run);
      settleReadOnlyMode(run);
      await prepareInput(run);
      if (run.terminal) return;
      const planned = await planContract(contract, plannerDeps(run), { proposedUnits: run.proposedUnits, signal: run.abort.signal });
      await continuePlanning(run, planned);
      return;
    }
    if (!proceed(run, outcome)) return;
    if (contract.sessionMode === true) {
      await startSession(run);
      execDeps.updateOwnerProgress(run);
      return;
    }
    if (contract.isolation === 'worktree' && (contract.inputSnapshot === undefined || contract.worktreePath === undefined || !existsSync(contract.worktreePath))) throw new Error('contract input workspace is missing; automatic recapture is not allowed');
    execDeps.groups().startRun(run);
    execDeps.updateOwnerProgress(run);
  }

  /** Shapes and plans a contract, then runs its groups. */
  async function activate(run: ContractRun): Promise<void> {
    const { contract } = run;
    try {
      run.abort.signal.throwIfAborted();
      const shaped = await shapeContract(contract, plannerDeps(run), { signal: run.abort.signal });
      if (contract.shape !== undefined) {
        settleSessionMode(run);
        settleReadOnlyMode(run);
      }
      if (!proceed(run, shaped)) return;
      await prepareInput(run);
      if (run.terminal) return;
      const planned = await planContract(contract, plannerDeps(run), { proposedUnits: run.proposedUnits, signal: run.abort.signal });
      await continuePlanning(run, planned);
    } catch (error) {
      if (run.terminal) return;
      const failure = failureFromError(error);
      execDeps.fail(run, failure.kind, `it could not start: ${failure.reason}`);
    }
  }

  /** Plans a shaped contract from the beginning (a restart stopped its planning), then runs the accepted plan. */
  async function replan(run: ContractRun): Promise<void> {
    try {
      run.abort.signal.throwIfAborted();
      if (run.contract.shape !== undefined) {
        settleSessionMode(run);
        settleReadOnlyMode(run);
      }
      await prepareInput(run);
      if (run.terminal) return;
      const planned = await planContract(run.contract, plannerDeps(run), { proposedUnits: run.proposedUnits, signal: run.abort.signal });
      await continuePlanning(run, planned);
    } catch (error) {
      if (run.terminal) return;
      const failure = failureFromError(error);
      execDeps.fail(run, failure.kind, `its plan could not be written again: ${failure.reason}`);
    }
  }

  /**
   * The session-mode unit waiting for work in a session. `except` names contracts the caller has fenced (a
   * cancel still in flight), so the next waiting contract is not held behind one that is already ending.
   */
  function sessionUnit(sessionId: string, except?: ReadonlySet<string>): { readonly run: ContractRun; readonly unit: ContractRun['contract']['units'][number] } | null {
    for (const run of state.runs.values()) {
      if (run.terminal || run.contract.sessionMode !== true || run.contract.sessionId !== sessionId || except?.has(run.id) === true) continue;
      const unit = run.contract.units.find((candidate) => candidate.status === 'running' || candidate.status === 'nudged');
      if (unit !== undefined) return { run, unit };
    }
    return null;
  }

  /** A session-mode unit passed: its group is judged, as a group whose units all passed. */
  function sessionUnitPassed(run: ContractRun, unit: ContractRun['contract']['units'][number]): void {
    const group = run.group(unit.groupId);
    if (group === undefined || group.status !== 'running' || run.settledGroups.has(group.id)) return;
    if (!run.contract.units.filter((candidate) => candidate.groupId === group.id).every((candidate) => candidate.status === 'passed')) return;
    run.settledGroups.add(group.id);
    void execDeps.steps().groupUnitsPassed(run, group.id);
  }

  return {
    settlement,
    plannerDeps,
    prepareInput,
    activate,
    replan,
    continuePlanning,
    sessionUnit,
    sessionUnitPassed,
  };
}
