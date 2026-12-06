import { createContractInputAuthority, onContractInputCallHeld, type ContractInputAuthority, type ContractInputCallHeld } from './input-authority.js';
import { currentTurn } from '../security/turn-boundary.js';

/** What held a step's change back, in words, with what to do. */
const HELD_WORDS: Readonly<Record<Exclude<ContractInputCallHeld, object>, string>> = {
  refused: 'your permission rules do not let the work read or change a file it needed. Change the rule in Permissions and safety, then run the step again',
  'changed-while-judged': 'what its change was judged on changed while it ran. Run the step again',
  'view-changed': 'the work\'s copy of the project changed or could not be checked while it ran. Run the step again; if it is held back again, stop the work and ask for it again',
};

/** Who refused a step's call at the permission gate, in words. */
const GATE_WORDS: Readonly<Record<string, string>> = {
  rule: 'a permission rule', limit: 'a limit you set', jev: 'Jev, deciding for you', owner: 'you', mode: 'the permission mode in force', code: 'a safety check',
};
/** What to do about it, by who refused it. */
const GATE_NEXT: Readonly<Record<string, string>> = {
  rule: 'Change the rule in Permissions and safety, then run the step again',
  limit: 'Raise the limit in Permissions and safety, then run the step again',
  jev: 'Run the step again and answer for yourself, or change who decides in Permissions and safety',
  owner: 'Run the step again and allow it, or stop the work',
  mode: 'Change the permission mode (plan mode lets nothing change), then run the step again',
  code: 'Trust this project\'s folder or change what the check names in Permissions and safety, then run the step again',
};

/** Says on the work that a step's change was held back (routes/work.ts shows it), and saves it with the run's next event. */
function noteHeldChange(run: ContractRun, why: ContractInputCallHeld): void {
  if (run.terminal) return;
  const agentId = currentTurn()?.callerAgentId ?? undefined;
  const unit = agentId === undefined ? undefined : run.allUnits().find((candidate) => candidate.activeAgentId === agentId || candidate.agentIds.includes(agentId));
  const step = unit ? unit.title || unit.brief || unit.id : undefined;
  const said = typeof why === 'object'
    ? `${step ? `The step "${step}"` : 'A step'} was held back from ${why.gate.tool}: ${GATE_WORDS[why.gate.decidedBy] ?? 'the permission check'} refused it (${why.gate.reason.replace(/[.\s]+$/, '')}). ${GATE_NEXT[why.gate.decidedBy] ?? 'Change what refused it, then run the step again'}.`
    : `${step ? `A change of the step "${step}"` : 'A change of a step'} was held back: ${HELD_WORDS[why]}.`;
  run.contract.heldChange = { at: Date.now(), ...(step ? { step } : {}), said };
  run.emit({ type: 'CONTRACT_WAITING', contractId: run.id, reason: said });
}
import { nativeContractRoute } from './native-decisions.js';
/**
 * Groups on the orchestration engine: one engine per contract, a workstream per group started
 * once every group it depends on passed, and the engine's events translated
 * into the contract tree.
 *
 * - Before a group's workstream exists, every unit in it gets its route from
 *   the route selector (there is no default model), and in shared mode the
 *   group takes the shared-tree lock.
 * - Baselines (tree-baseline.ts) are git object ids taken in child processes:
 *   the contract's when it starts (shared with the engine's launch capture),
 *   a group's before its workstream exists, a unit's before its first agent
 *   spawns (the runner's `beforeSpawn`). Nothing waits on the event loop.
 * - When the engine spawns a unit's agent (`item-agent-spawned`), the unit
 *   records the agent and the spawn is reported with its route and purpose.
 * - A contract unit's phase waits on the runner's settlement, so a unit
 *   agent's failure is read by the runner, never by the phase runner.
 * - When every unit of a group passed (and, in worktree mode, merged into the
 *   contract branch), the group goes to the group step (R.6), which passes
 *   it through `RunControl.passGroup` or repairs it.
 * - A best-of-N unit (worktree mode) runs as attempt units, one per sibling
 *   the engine expands it into; when the siblings are all terminal the
 *   selection (best-of-n.ts) takes one, and the unit passes once that attempt
 *   merged. In shared mode the engine cannot run siblings apart, so the unit
 *   runs once and the decision says so.
 */
import { initializeContractMemberWorktree } from './input-snapshot.js';
import { mapLimit } from '@goodvibes/judgment';

import type { CreateWorkstreamInput, OrchestrationEngine } from '../orchestration/engine.js';
import type { FleetCapacityFn } from '../orchestration/elastic-pool.js';
import type { ContractUnitSettlement } from '../orchestration/phase-runner.js';
import { captureTreeBaseline, captureTreeBaselineSync, selectBaselineExecutionRoot } from './tree-baseline.js';
import type { AttemptJudge, OrchestrationEvent, WorkItem } from '../orchestration/types.js';
import type { AgentRecord } from '../tools/agent/index.js';
import { attemptUnitsFor, createContractAttemptJudge, selectAttempts, type AttemptSteps } from './best-of-n.js';
import { briefWithPreviousChecks, buildUnitBrief } from './brief.js';
import type { OwnerEvidenceReader } from './owner-evidence.js';
import { failureFromError, isAbortError, type ContractRun, type SpawnPurpose } from './run-context.js';
import { IllegalContractTransitionError, isTerminalUnitStatus, type ContractFailureKind, type ContractGroup, type ContractRouteSelector, type ContractUnit } from './types.js';
import { rollUpContractUsage, type UsagePricing } from './usage.js';
import type { UnitActivity } from './unit-activity.js';
import { groupTakesSharedTree, groupWorkstreamInput, takeSharedTreeForGroup } from './workstreams.js';
import { discardUnrecordedWorkstreamSnapshot } from '../orchestration/persistence.js';

/** What the runner hands `createEngine` for one contract. */
export interface ContractEngineInput {
  /** The contract's worktree in worktree mode, else the project root: where item phases run and integrate. */
  readonly projectRoot: string;
  /** The real project root: workstream snapshots stay there. */
  readonly stateRoot: string;
  /** The contract id: its snapshots get their own directory, since every contract names its groups g1, g2... */
  readonly stateNamespace: string;
  /** The session the contract belongs to: every agent its plan starts is that session's. */
  readonly sessionId: string;
  readonly initializeWorktree?: import('../orchestration/worktree-isolation.js').WorktreeIsolationManagerDeps['initializeWorktree'];
  readonly prepareInputAuthority?: ((worktree: { readonly path: string; readonly branch: string }, signal: AbortSignal) => Promise<ContractInputAuthority>) | undefined;
  readonly contractUnitSettlement: ContractUnitSettlement;
  readonly fleetCapacity: FleetCapacityFn;
  /** The `contract.best-of-n` selector over this contract's attempts, for `fleet.attempts.judge`. */
  readonly judgeAttempts: AttemptJudge;
}

/** The group and deliverable steps (R.6) the runner hands work to. */
export interface GroupSteps extends AttemptSteps {
  /** Every unit of the group passed and merged: judge the group (6.4), then `run.control.passGroup` or repair it. */
  groupUnitsPassed(run: ContractRun, groupId: string): Promise<void>;
  /** Every group passed: judge the deliverable, commit and answer (6.4, 6.5), ending in `run.control.finishPassed`. */
  groupsPassed(run: ContractRun): Promise<void>;
  /** A unit's branch conflicted when it merged into the contract branch (7.4): route it to a planned fix (5.1). */
  unitMergeConflict(run: ContractRun, unitId: string, files: readonly string[]): Promise<void>;
  /** A planned-fix group passed: check its target (a unit, a group or the deliverable) again. */
  fixGroupPassed(run: ContractRun, groupId: string): Promise<void>;
}

export interface GroupRunnerDeps {
  readonly createEngine: (input: ContractEngineInput) => OrchestrationEngine;
  readonly fleetCapacity: FleetCapacityFn;
  readonly routeSelector: ContractRouteSelector;
  readonly getStatus: (agentId: string) => AgentRecord | null;
  readonly activity: UnitActivity;
  readonly settlement: ContractUnitSettlement;
  readonly steps: GroupSteps;
  readonly pricing: UsagePricing;
  readonly failContract: (run: ContractRun, kind: ContractFailureKind, reason: string) => void;
  readonly failUnit: (run: ContractRun, unit: ContractUnit, kind: ContractFailureKind, reason: string) => void;
  readonly readOwnerEvidence?: OwnerEvidenceReader | undefined;
}

export interface GroupRunner {
  /** Creates the contract's engine, moves it to running and starts every group that is ready. */
  startRun(run: ContractRun): void;
  /** A unit passed; its group may be done. */
  unitPassed(run: ContractRun, unit: ContractUnit): void;
  passGroup(run: ContractRun, groupId: string): void;
  /** Starts a group now, whatever it depends on: a planned-fix group added while the contract runs (5.2). */
  startGroupNow(run: ContractRun, groupId: string): void;
  /** Gives a unit a fresh agent: its brief with "Previous checks", and `firstTurn` after it when given. */
  requeueUnit(run: ContractRun, unit: ContractUnit, reason: string, purpose: SpawnPurpose, firstTurn?: string): void;
  /** Stops every unit agent still working, and the engine. */
  stopRun(run: ContractRun): void;
  /**
   * After a restart: creates the contract's engine and reloads
   * its workstreams from their snapshots. Returns how many were resumed.
   */
  resumeEngine(run: ContractRun): number;
  /** Starts every pending group whose dependencies passed. */
  startReadyGroups(run: ContractRun): void;
  /** A passing unit whose branch merged while the runner was not listening passes now. */
  reconcileMerged(run: ContractRun, unit: ContractUnit): void;
  /** Reads the selection over a best-of-N unit's attempts again (its reading did not finish before a restart). */
  selectAttempts(run: ContractRun, unitId: string): void;
}

/** Route picks of one group in flight at once. */
const GROUP_ROUTE_CONCURRENCY = 8;

/**
 * A baseline taken synchronously, for a caller that cannot wait (a session
 * turn that found none). Everything this module starts uses `captureTreeBaseline`.
 */
export function takeBaseline(cwd: string): ContractUnit['baseline'] {
  return captureTreeBaselineSync(cwd);
}

/** A step named as a person reads it: its title, never its id. */
function stepName(unit: Pick<ContractUnit, 'id' | 'title'>): string {
  return `"${(unit.title || unit.id).replace(/\s+/g, ' ').trim()}"`;
}

/** Whether the owner went on without this unit after it failed: it was set aside, its pause answered "go on". */
export function wentOnWithout(contract: Pick<ContractRun['contract'], 'escalations'>, unit: Pick<ContractUnit, 'id' | 'status'>): boolean {
  return unit.status === 'cancelled' && contract.escalations.some((entry) => entry.failurePause === true && entry.scope === 'unit'
    && entry.targetId === unit.id && entry.resolvedAt !== undefined && entry.reply?.text === 'go on');
}

/** The contract baseline each running contract is taking, so its groups start only once it is recorded. */
const contractBaselines = new WeakMap<ContractRun, Promise<void>>();

/** The engine item whose state is the unit's: its own, or for a best-of-N unit the attempt it took. */
function unitItemId(unit: ContractUnit): string | undefined {
  return unit.attemptUnits === undefined ? unit.id : unit.attemptSelection?.pickedId;
}

/** The live engine item with this id, in any of the contract's workstreams. */
export function engineItem(run: ContractRun, itemId: string): WorkItem | undefined {
  for (const workstream of run.engine?.listWorkstreams() ?? []) {
    const item = workstream.items.find((candidate) => candidate.id === itemId);
    if (item !== undefined) return item;
  }
  return undefined;
}

export function createGroupRunner(deps: GroupRunnerDeps): GroupRunner {
  function unitOfItem(run: ContractRun, itemId: string): ContractUnit | undefined {
    const item = engineItem(run, itemId);
    return run.unit(item?.contractUnitId ?? itemId);
  }

  function attachEngine(run: ContractRun): OrchestrationEngine {
    const { contract } = run;
    // A second engine would own none of the first one's workstreams, so no unit could ever pass.
    if (run.engine !== null) throw new Error(`contract ${contract.id} already runs its plan on an engine; it cannot start the plan again`);
    const engine = deps.createEngine({
      projectRoot: contract.worktreePath ?? contract.projectRoot,
      stateRoot: contract.projectRoot,
      stateNamespace: contract.id,
      sessionId: contract.sessionId,
      ...(contract.inputSnapshot === undefined ? {} : { prepareInputAuthority: async (worktree: { readonly path: string; readonly branch: string }, signal: AbortSignal) => {
        signal.throwIfAborted();
        const authority = await createContractInputAuthority(contract, worktree.path, { signal: AbortSignal.any([run.abort.signal, signal]), mutable: true, branch: worktree.branch });
        signal.throwIfAborted();
        // A change of a step held back is said on the work, in words with what to do (never only to the step's model).
        onContractInputCallHeld(authority, (why) => noteHeldChange(run, why));
        return authority;
      }, initializeWorktree: (worktree: import('../agents/worktree.js').IsolatedWorktree) => initializeContractMemberWorktree(contract.worktreePath!, worktree) }),
      contractUnitSettlement: deps.settlement,
      fleetCapacity: deps.fleetCapacity,
      judgeAttempts: createContractAttemptJudge(run),
    });
    if (run.requireSettlement && typeof engine.join !== 'function') {
      const owner = deps.getStatus(run.contract.ownerAgentId);
      if (owner) owner.failureReason = 'OWNED_AGENT_EXECUTION_UNSUPPORTED';
      engine.dispose();
      throw new Error('Owned contract requires an orchestration engine with execution settlement');
    }
    run.engine = engine;
    run.unsubscribeEngine = engine.on((event) => onEngineEvent(run, event));
    return engine;
  }

  function startRun(run: ContractRun): void {
    const { contract } = run;
    attachEngine(run);
    // The deliverable's diff and the shared-mode commit are measured from here;
    // the capture overlaps the engine's own launch capture of the same tree and shares it.
    if (contract.baseline === undefined) {
      const taking = captureTreeBaseline(contract.worktreePath ?? contract.projectRoot).then((baseline) => { contract.baseline ??= baseline; });
      // A failure is reported by the first group that waits for it.
      taking.catch(() => undefined);
      contractBaselines.set(run, taking);
    }
    run.moveContract('running');
    startReadyGroups(run);
  }

  function startReadyGroups(run: ContractRun): void {
    if (run.terminal) return;
    for (const group of run.contract.groups) {
      if (group.status !== 'pending' && group.status !== 'blocked') continue;
      if (run.startingGroups.has(group.id)) continue;
      const ready = group.dependsOn.every((id) => run.group(id)?.status === 'passed');
      if (ready) void run.work.run('start group', () => startGroup(run, group));
    }
  }

  async function startGroup(run: ContractRun, group: ContractGroup): Promise<void> {
    const { contract } = run;
    run.startingGroups.add(group.id);
    try {
      const units = contract.units.filter((unit) => unit.groupId === group.id);
      // A fix group for a unit runs inside the unit's group, which already holds the shared tree.
      // Waiting for another holder is recorded on the contract (a decision and its status line).
      if (groupTakesSharedTree(contract, group)) {
        await takeSharedTreeForGroup(run, group.id);
        if (run.terminal) return;
      }
      await contractBaselines.get(run);
      if (run.terminal) return;
      for (const unit of units) expandAttempts(run, unit);
      // Every unit that runs an agent is routed before it spawns: a unit on its
      // own, or each attempt of a best-of-N unit (each its own pick). A plan
      // unit with attempts runs no agent, so it is not routed. The picks are
      // independent, so they run side by side; the selector reads the live
      // contract and unit, never a copy.
      const unrouted = units.flatMap((unit) => unit.attemptUnits ?? [unit]).filter((unit) => unit.route === undefined);
      await mapLimit(unrouted, GROUP_ROUTE_CONCURRENCY, async (unit) => {
        const route = await nativeContractRoute(deps.routeSelector, run.contract, run.env.native, { purpose: unit.role === 'integration' ? 'integration' : 'unit', contract: run.contract, unit }, run.abort.signal);
        if (!run.terminal) unit.route = route;
      });
      if (run.terminal) return;
      rollUpContractUsage(contract, deps.getStatus, deps.pricing);
      // The group check's diff is measured from here (6.4).
      group.baseline ??= await captureTreeBaseline(contract.worktreePath ?? contract.projectRoot);
      if (run.terminal) return;
      const input: CreateWorkstreamInput = groupWorkstreamInput(contract, group, run.env.config(), contract.usage, deps.readOwnerEvidence?.(contract, ''));
      const engine = run.engine;
      if (engine === null) throw new Error(`contract ${contract.id} has no engine`);
      // A snapshot of this group that the contract never recorded as started is left from a start a crash cut
      // off (the workstream was written, the contract's record of it was not): the group starts again from the contract.
      if (discardUnrecordedWorkstreamSnapshot({ root: contract.projectRoot, namespace: contract.id }, group.id)) {
        run.decide('resumed', group.id, `group ${group.id} starts again: its workstream from a start cut off by a restart was not recorded by the contract and is replaced`);
      }
      engine.createWorkstream(input);
      run.moveGroup(group, 'running');
      engine.start(group.id);
    } catch (error) {
      if (run.terminal || isAbortError(error, run.abort.signal)) return;
      const failure = failureFromError(error);
      deps.failContract(run, failure.kind, `its steps "${group.title || group.id}" could not start: ${failure.reason}`);
    } finally {
      run.startingGroups.delete(group.id);
    }
  }

  /** A best-of-N unit gets its attempt units (worktree mode), or runs once in a shared tree. */
  function expandAttempts(run: ContractRun, unit: ContractUnit): void {
    if (unit.attempts <= 1 || unit.attemptUnits !== undefined) return;
    if (run.contract.isolation === 'worktree') {
      unit.attemptUnits = attemptUnitsFor(unit);
      return;
    }
    run.decide('attempts-reduced', unit.id, `unit ${unit.id} asks for ${unit.attempts} attempts, but attempts need worktree isolation to run apart; in the shared working tree it runs once`);
  }

  /** The plan unit an attempt unit belongs to. */
  function planUnitOf(run: ContractRun, unit: ContractUnit): ContractUnit | undefined {
    return unit.attemptOf === undefined ? undefined : run.unit(unit.attemptOf);
  }

  function unitSpawned(run: ContractRun, itemId: string, agentId: string): void {
    const item = engineItem(run, itemId);
    const unit = run.unit(item?.contractUnitId ?? itemId);
    if (unit === undefined || run.terminal) return;
    const runtime = run.runtime(unit);
    // The steps that can fail run before the unit records its agent, so a
    // failure leaves the unit as it was and the caller fails it with the reason.
    const route = unit.route;
    if (route === undefined) throw new Error(`unit ${unit.id} spawned without a route`);
    const cwd = item?.worktreePath ?? run.contract.worktreePath ?? run.contract.projectRoot;
    // The baseline was taken before the spawn (the runner's beforeSpawn).
    selectBaselineExecutionRoot(unit.baseline, cwd);
    runtime.cwd = cwd;
    unit.agentIds.push(agentId);
    const planUnit = planUnitOf(run, unit);
    if (planUnit !== undefined) {
      // The plan unit's agents are its attempts' agents: its usage and the contract's count them once each.
      planUnit.agentIds.push(agentId);
      if (planUnit.status === 'pending' || planUnit.status === 'blocked') run.moveUnit(planUnit, 'running');
    }
    unit.activeAgentId = agentId;
    runtime.agentLost = false;
    unit.heardAt = run.env.now();
    const purpose = runtime.nextSpawnPurpose;
    runtime.nextSpawnPurpose = 'unit';
    run.moveUnit(unit, 'running');
    run.decide('spawned', unit.id, `agent ${agentId} (${purpose}): ${route.reason}`, [], route);
    run.emit({
      type: 'CONTRACT_UNIT_SPAWNED',
      contractId: run.id,
      unitId: unit.id,
      agentId,
      route: { model: route.model, provider: route.provider, ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }), reason: route.reason },
      purpose,
    });
    deps.activity.touch(agentId);
  }

  function markMerged(run: ContractRun, itemId: string): void {
    const unit = unitOfItem(run, itemId);
    if (unit === undefined || unit.status !== 'held-merge') return;
    run.moveUnit(unit, 'passed');
    unitPassed(run, unit);
    // The attempt a best-of-N unit took merged: the unit passes with it.
    const planUnit = planUnitOf(run, unit);
    if (planUnit?.attemptSelection?.pickedId === unit.id && planUnit.status === 'held-merge') {
      run.moveUnit(planUnit, 'passed');
      unitPassed(run, planUnit);
    }
  }

  /** A plan unit waiting on its attempts mirrors whether they are blocked. */
  function mirrorBlocked(run: ContractRun, unit: ContractUnit): void {
    const planUnit = planUnitOf(run, unit);
    if (planUnit === undefined) return;
    const attempts = planUnit.attemptUnits ?? [];
    if (planUnit.status === 'pending' && attempts.every((attempt) => attempt.status === 'blocked')) run.moveUnit(planUnit, 'blocked');
    else if (planUnit.status === 'blocked' && attempts.some((attempt) => attempt.status !== 'blocked')) run.moveUnit(planUnit, 'pending');
  }

  function attemptsReady(run: ContractRun, event: Extract<OrchestrationEvent, { type: 'attempts-ready' }>): void {
    void run.work.run('select attempts', () => selectAttempts(run, event.groupId, {
      steps: deps.steps,
      failUnit: deps.failUnit,
      failContract: deps.failContract,
    })).catch((error: unknown) => stepFailed(run, 'the best of a step\'s tries could not be chosen', error));
  }

  function onEngineEvent(run: ContractRun, event: OrchestrationEvent): void {
    if (run.terminal) return;
    try {
      translateEngineEvent(run, event);
    } catch (error) {
      // The engine only logs a listener's throw; a unit that silently diverged
      // from its item would never finish, so every error ends the unit it is
      // about, or the contract when the event names no live unit.
      if (run.terminal) return;
      const itemId = 'itemId' in event ? event.itemId : undefined;
      const failure = error instanceof IllegalContractTransitionError ? { kind: 'other' as const, reason: error.message } : failureFromError(error);
      const what = `${event.type}${itemId === undefined ? '' : ` for ${itemId}`}`;
      const unit = itemId === undefined ? undefined : unitOfItem(run, itemId);
      if (unit !== undefined && !isTerminalUnitStatus(unit.status) && !(error instanceof IllegalContractTransitionError)) {
        deps.failUnit(run, unit, failure.kind, `step ${stepName(unit)} failed: its progress could not be followed (${what}): ${failure.reason}`);
        return;
      }
      deps.failContract(run, failure.kind, `the contract could not follow its work (${what}): ${failure.reason}`);
    }
  }

  function translateEngineEvent(run: ContractRun, event: OrchestrationEvent): void {
    switch (event.type) {
      case 'item-agent-spawned':
        unitSpawned(run, event.itemId, event.agentId);
        return;
      case 'item-blocked-budget': {
        // The contract waits for the owner: raising the budget (runner.raiseBudget,
        // contracts.budget, /workstream budget) lets the unit start; cancelling ends it.
        const unit = unitOfItem(run, event.itemId);
        if (unit?.status === 'pending') run.moveUnit(unit, 'blocked');
        run.contract.statusLine = `The work is waiting: its spending limit is used up (${event.reason}), so step ${unit === undefined ? 'its next step' : stepName(unit)} cannot start. Raise the limit or stop the work; what it did so far is kept.`;
        run.decide('queued', unit?.id ?? run.id, `waiting for a budget raise: ${event.reason}`);
        return;
      }
      case 'item-blocked-dependency': {
        const unit = unitOfItem(run, event.itemId);
        if (unit?.status === 'pending') run.moveUnit(unit, 'blocked');
        if (unit !== undefined) mirrorBlocked(run, unit);
        return;
      }
      case 'item-dependency-cleared': {
        const unit = unitOfItem(run, event.itemId);
        if (unit?.status === 'blocked') run.moveUnit(unit, 'pending');
        if (unit !== undefined) mirrorBlocked(run, unit);
        return;
      }
      case 'attempts-ready':
        attemptsReady(run, event);
        return;
      case 'item-passed': {
        const unit = unitOfItem(run, event.itemId);
        if (unit !== undefined) unitPassed(run, unit);
        return;
      }
      case 'item-merged':
        markMerged(run, event.itemId);
        return;
      case 'item-worktree-removed':
      case 'item-worktree-kept':
        // A branch with nothing to merge integrates as an empty merge: no merged event, the worktree is just
        // removed, or kept when its removal did not complete. Either way the item merged.
        if (engineItem(run, event.itemId)?.mergeState === 'merged') markMerged(run, event.itemId);
        return;
      case 'item-merge-conflict': {
        // The attempt a best-of-N unit took conflicted: the unit is what conflicts.
        const attempt = unitOfItem(run, event.itemId);
        const unit = attempt === undefined ? undefined : (planUnitOf(run, attempt) ?? attempt);
        if (unit === undefined) return;
        run.emit({ type: 'CONTRACT_MERGE_CONFLICT', contractId: run.id, unitId: unit.id, branch: event.branch, path: event.path, files: event.files });
        void deps.steps.unitMergeConflict(run, unit.id, event.files).catch((error: unknown) => stepFailed(run, `the conflicting changes of step ${stepName(unit)} could not be handed on`, error));
        return;
      }
      case 'item-failed': {
        // The engine failed an item the runner did not end (a worktree that
        // could not be set up, a spawn that threw): the unit fails with it.
        const unit = unitOfItem(run, event.itemId);
        if (unit !== undefined && !isTerminalUnitStatus(unit.status)) deps.failUnit(run, unit, 'other', `step ${stepName(unit)} failed before its agent could work: ${event.reason}`);
        return;
      }
      default:
        return;
    }
  }

  function stepFailed(run: ContractRun, what: string, error: unknown): void {
    if (run.terminal) return;
    const failure = failureFromError(error);
    deps.failContract(run, failure.kind, `${what}: ${failure.reason}`);
  }

  function unitPassed(run: ContractRun, unit: ContractUnit): void {
    const group = run.group(unit.groupId);
    if (group === undefined || group.status !== 'running' || run.settledGroups.has(group.id)) return;
    // A unit the owner went on without (its failure pause answered "go on") counts as finished, with no result.
    const units = run.contract.units.filter((candidate) => candidate.groupId === group.id && !wentOnWithout(run.contract, candidate));
    if (!units.every((candidate) => candidate.status === 'passed')) return;
    if (!units.every((candidate) => {
      const itemId = unitItemId(candidate);
      return itemId !== undefined && engineItem(run, itemId)?.state === 'passed';
    })) return;
    run.settledGroups.add(group.id);
    run.sharedTreeReleases.get(group.id)?.();
    run.sharedTreeReleases.delete(group.id);
    void deps.steps.groupUnitsPassed(run, group.id).catch((error: unknown) => stepFailed(run, `the steps "${group.title || group.id}" could not be checked`, error));
  }

  function passGroup(run: ContractRun, groupId: string): void {
    const group = run.group(groupId);
    if (group === undefined || run.terminal) return;
    run.moveGroup(group, 'passed');
    run.decide('group-passed', group.id, `every unit of ${group.id} passed${group.criteria.length === 0 ? '' : ' and the group check passed'}`);
    if (group.kind === 'fix') {
      // A planned fix passed: its target is checked again; the target decides what runs next.
      void deps.steps.fixGroupPassed(run, group.id).catch((error: unknown) => stepFailed(run, `what the fix "${group.title || group.id}" fixed could not be checked again`, error));
      return;
    }
    if (run.contract.groups.every((candidate) => candidate.status === 'passed')) {
      void deps.steps.groupsPassed(run).catch((error: unknown) => stepFailed(run, 'its result could not be checked', error));
      return;
    }
    startReadyGroups(run);
  }

  function requeueUnit(run: ContractRun, unit: ContractUnit, reason: string, purpose: SpawnPurpose, firstTurn?: string): void {
    const engine = run.engine;
    const group = run.group(unit.groupId);
    if (engine === null || group === undefined || run.terminal) return;
    const runtime = run.runtime(unit);
    const agentId = unit.activeAgentId;
    const itemAgentId = engineItem(run, unit.id)?.agentId;
    // Mark every current, held, or settling agent id as an expected runner-initiated cancel
    // so `releaseHold` / `requeueItem` / `cancel` never trips the operator-stop cancellation path.
    if (agentId !== undefined) runtime.expectedCancels.add(agentId);
    if (itemAgentId !== undefined) runtime.expectedCancels.add(itemAgentId);
    if (runtime.hold !== null) runtime.expectedCancels.add(runtime.hold.agentId);
    if (runtime.settlement !== null) runtime.expectedCancels.add(runtime.settlement.agentId);
    if (runtime.check !== null) {
      runtime.check.superseded = true;
      runtime.check.abort.abort();
      runtime.check = null;
    }
    runtime.recheckPending = false;
    run.releaseHold(unit);
    runtime.nextSpawnPurpose = purpose;
    if (agentId !== undefined) deps.activity.forget(agentId);
    run.moveUnit(unit, 'pending');
    const task = [briefWithPreviousChecks(buildUnitBrief(run.contract, group, unit, deps.readOwnerEvidence?.(run.contract, '')), unit), firstTurn].filter((part): part is string => part !== undefined && part.length > 0).join('\n\n');
    if (run.spawnWaits(unit)) {
      // After a restart the unit's phase waits before spawning: it spawns the fresh agent itself.
      run.decide('resumed', unit.id, reason);
      run.decidePreSpawn(unit, { kind: 'spawn', task, route: unit.route });
      return;
    }
    // An item the engine already failed (its dependents skipped) is reset instead: its dependents wait on it again.
    if (!engine.requeueItem(unit.id, reason, task, unit.route) && !engine.retryItem(unit.id, task, unit.route)) {
      deps.failUnit(run, unit, 'other', `step ${stepName(unit)} failed: it could not be given a fresh agent (${reason})`);
    }
  }

  function resumeEngine(run: ContractRun): number {
    return (run.engine ?? attachEngine(run)).resumeAllFromDisk();
  }

  function reconcileMerged(run: ContractRun, unit: ContractUnit): void {
    const itemId = unitItemId(unit);
    if (unit.status === 'held-merge' && itemId !== undefined && engineItem(run, itemId)?.mergeState === 'merged') markMerged(run, itemId);
  }

  function selectAttemptsAgain(run: ContractRun, unitId: string): void {
    const unit = run.unit(unitId);
    const first = unit?.attemptUnits?.[0];
    const engineGroupId = first === undefined ? undefined : engineItem(run, first.id)?.attemptGroupId;
    if (unit === undefined || engineGroupId === undefined) return;
    attemptsReady(run, { type: 'attempts-ready', workstreamId: unit.groupId, groupId: engineGroupId, candidateItemIds: [] });
  }

  function stopRun(run: ContractRun): void {
    const engine = run.engine;
    if (engine !== null) {
      for (const workstream of engine.listWorkstreams()) {
        for (const item of workstream.items) {
          if (item.state === 'passed' || item.state === 'failed') continue;
          const unit = run.unit(item.contractUnitId ?? item.id);
          if (unit !== undefined && item.agentId !== undefined) run.runtime(unit).expectedCancels.add(item.agentId);
          engine.kill(item.id);
        }
      }
      run.unsubscribeEngine?.();
      run.unsubscribeEngine = null;
      engine.dispose();
    }
    for (const unit of run.allUnits()) {
      run.settle(unit, 'cancelled');
      if (unit.activeAgentId !== undefined) deps.activity.forget(unit.activeAgentId);
    }
    // Locks are released by the runner only after real executor, phase and
    // contract cleanup has joined. Terminal statuses are too early.
  }

  function startGroupNow(run: ContractRun, groupId: string): void {
    const group = run.group(groupId);
    if (group === undefined || run.terminal || run.startingGroups.has(group.id) || (group.status !== 'pending' && group.status !== 'blocked')) return;
    void run.work.run('start group', () => startGroup(run, group));
  }

  return { startRun, unitPassed, passGroup, startGroupNow, requeueUnit, stopRun, resumeEngine, startReadyGroups, reconcileMerged, selectAttempts: selectAttemptsAgain };
}
