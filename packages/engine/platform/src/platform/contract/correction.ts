import { judgedOrNot } from './judged-or-not.js';
import { selectBaselineExecutionRoot } from './tree-baseline.js';
import { bindContractInputAuthority } from './input-authority.js';
import { bindContractActionSource, bindContractPlanConsumer } from '../tools/agent/contract-binding.js';
import { nativeContractActionSource } from './native-decisions.js';
/**
 * Correction when nudging stalls:
 * stall routing, planned-fix groups and fresh agents, for units, groups and
 * the deliverable.
 *
 * Routing a stall (5.1), in code around one Jev reading:
 * - the fix rounds and fresh agents spent reach `contract.maxFixRounds`: the
 *   owner decides (`fix-rounds-exhausted`), without asking Jev;
 * - a merge conflict goes to a planned fix, without asking Jev;
 * - a session-mode contract (6.6) cannot delegate, so a planned fix or a fresh
 *   agent is not possible: the owner decides;
 * - otherwise `contract.stall-route` reads split, fresh or owner; a reading
 *   below act goes to the owner. With no decision model in use a planned fix
 *   is the route, bounded by the same fix rounds.
 *
 * A planned fix (5.2) is ordinary contract structure: the planning model plans
 * one `fix` group, code and Jev check it, and it runs through the same engine
 * with the same nudge loop. When it passes, the target is checked again
 * (`fix-passed`) against its own criteria. In worktree mode a unit's own work
 * merges into the contract branch before its fix group starts, so the fix
 * builds on it; its re-check then reads the contract branch, limited to the
 * files the unit and its fixes touched.
 */
import { waitForTaskRecovery } from '../core/response-completion.js';
import { judgmentPort } from '@goodvibes/engine/errors';
import { hashState, JudgmentError } from '@goodvibes/judgment';
import type { StallRoute } from '../../events/contract.js';
import type { WorkItem } from '../orchestration/types.js';
import { stallRoute } from './batteries/stall-route.js';
import { changedFinalAcceptancePolicy } from './acceptance-policy.js';
import { emptyJudgmentUsage, meteredPort, type DecidedCheck } from './check.js';
import { readContractConfig } from './config.js';
import { failedGates } from './gates.js';
import { buildFixGroup, buildFixPlannerPrompt, buildFixPlannerRequest, buildFreshGroup, validateFixPlan, type FixBrief, type FixScope } from './fix-plan.js';
import { decidedWithoutModel, nativeContractRoute, decideNativeContract, nativeContractPort, nativeDecisionState, nativeSpent, spendNative } from './native-decisions.js';
import { assertNativeContractSource } from './native-source.js';
import { renderContractAnswer } from './answer.js';
import { contractWorkReceipts, workReceiptIdentity } from './work-receipts.js';
import { preserveDeclaredReadReceipts } from './private-read-receipts.js';
import { allocateFixIdentity, hasScheduledFix } from './fix-identity.js';
import { runUnitShapeChecks } from './plan-checks.js';
import { renderContractPlan, type ContractPlan, type PlanProblem } from './plan-schema.js';
import { prepareFixPlannerInput, type FixPlannerInput } from './fix-planner-input.js';
import { readPlannerBounds } from './planner.js';
import { describeStall, detectStall, standingOf, type StallReason } from './progress.js';
import { conflictBranchIsIn } from './conflict-repair.js';
import { failureFromError, isAbortError, type ContractRun } from './run-context.js';
import { buildOwnerAcceptanceQuestion, buildPublicationPauseQuestion, isOwnerAcceptance, isPublicationPause, type Escalations, type OwnerAcceptanceInput, type PublicationPauseInput, type Rejudge } from './escalation.js';
import type { StepContext } from './steps.js';
import type { ContractDecision, ContractGroup, ContractUnit, Criterion, UnitCheck } from './types.js';
import { addJudgmentUsage } from './usage.js';
import { decideRecorded, decisionReceipt, decisionReceiptText, receiptRecord } from './decision-records.js';

/** A final-answer review as the text a planner reads; null when there is none. */
function reviewText(review: ContractDecision | undefined): string | null {
  return review === undefined ? null : decisionReceiptText(review);
}

/** The decision site stall routes are logged under. */
export const STALL_ROUTE_SITE = 'contract.stall-route';

/** Why a session-mode contract cannot take a planned fix or a fresh agent. */
export const SESSION_NO_DELEGATION_NOTE = 'You asked for this work to be done without delegating, so it cannot be split into planned fixes or handed to a fresh agent.';

/** The last nudges and checks a stall reading sees. */
/** Characters of the agent's last report a stall reading or a fix plan sees. */

/** A stall route as correction acts on it; `note` says why when no decision model read it. */
interface StallRouteRead {
  readonly route: StallRoute;
  readonly act: boolean;
  readonly decisionId: string | undefined;
  readonly note?: string;
  recordAction(action: string): void;
}

/** What a failed group or deliverable check found, for correction. */
export interface TargetFinding {
  readonly unmet: readonly string[];
  readonly unshown: readonly string[];
  readonly gates: UnitCheck['gates'];
  readonly output: string;
  readonly decisionIds: readonly string[];
}

export interface Correction {
  resumeNative(run: ContractRun): Promise<void>;
  unitStalled(run: ContractRun, unitId: string, check: DecidedCheck): Promise<void>;
  unitMergeConflict(run: ContractRun, unitId: string, files: readonly string[]): Promise<void>;
  /** A group check did not pass: a planned fix, or the owner. */
  groupFailed(run: ContractRun, groupId: string, finding: TargetFinding): Promise<void>;
  /** The deliverable check did not pass: a planned fix, or the owner. */
  deliverableFailed(run: ContractRun, finding: TargetFinding): Promise<void>;
  /** A fix group passed its group check: check its target again. */
  fixGroupPassed(run: ContractRun, groupId: string): Promise<void>;
  /**
   * A checked result could not be published and retrying an unchanged tree
   * cannot help: the owner is asked, through the same escalation an owner
   * question uses, to clear the obstacle and reply "retry", or "cancel".
   */
  publicationPaused(run: ContractRun, input: PublicationPauseInput): void;
  /**
   * A finished result that no decision model could check: the owner is asked,
   * as a code-answered question, to accept it ("accept") or stop ("cancel").
   * Returns the open question's id.
   */
  ownerAcceptance(run: ContractRun, input: OwnerAcceptanceInput): string;
}

/** One line per check: each criterion's verdict at that check. */
export function checkSummaries(criteria: readonly Criterion[], checks: readonly UnitCheck[]): string[] {
  return checks.filter((check) => check.trigger !== 'turn-end').map((check) => {
    const verdicts = criteria.flatMap((criterion) => {
      const reading = criterion.readings.find((candidate) => candidate.checkId === check.id);
      return reading === undefined ? [] : [`${criterion.id} ${reading.verdict}`];
    });
    const gates = failedGates(check.gates).map((gate) => `gate ${gate.gate} failed`);
    return `${check.id.split('.').at(-1)}: ${[...verdicts, ...gates].join(', ') || check.result}`;
  });
}

/** Failing gates, each with the tail of its output, for a fix plan. */
function gateFailureLines(gates: UnitCheck['gates']): string[] {
  return failedGates(gates).map((gate) => `${gate.gate}:\n${gate.output}`);
}

function engineItem(run: ContractRun, itemId: string): WorkItem | undefined {
  for (const workstream of run.engine?.listWorkstreams() ?? []) {
    const item = workstream.items.find((candidate) => candidate.id === itemId);
    if (item !== undefined) return item;
  }
  return undefined;
}

/** How a unit's item integration into the contract branch ended. */
type Integration = { readonly kind: 'merged' } | { readonly kind: 'conflict'; readonly branch: string; readonly files: readonly string[] } | { readonly kind: 'ended' };

/**
 * True when the same problems were already found in an earlier fix plan. A
 * code-check problem repeats whatever the plan says; a problem read by Jev
 * repeats only for the same plan text.
 */
function repeatsRejectedFixPlan(seen: Set<string>, output: string, checked: { readonly plan?: ContractPlan; readonly problems: readonly PlanProblem[] }): boolean {
  const problems = checked.problems.map((problem) => JSON.stringify([problem.code, problem.targetId ?? null, problem.message])).sort();
  const key = JSON.stringify([checked.plan === undefined ? null : output, problems]);
  if (seen.has(key)) return true;
  seen.add(key);
  return false;
}

export function createCorrection(context: StepContext, escalations: Pick<Escalations, 'raise'> & Rejudge): Correction {
  const config = () => readContractConfig(context.configManager);

  /** Retry only the interrupted reading. Replaying a correction step would
   * spend another fix round or run its planner and workers a second time. */
  async function readOwned<T>(run: ContractRun, targetId: string, what: string, read: () => Promise<T>): Promise<T> {
    run.abort.signal.throwIfAborted();
    try { return await read(); }
    catch (error) {
      if (!run.terminal && error instanceof JudgmentError && (error.kind === 'unavailable' || error.kind === 'unrecorded')) {
        run.decide('stalled', targetId, `${what} stopped: ${failureFromError(error).reason}; work is retained and no verdict was invented`);
        context.checkpoint?.(run);
      }
      throw error;
    }
  }

  function readDecision(run: ContractRun, input: Parameters<typeof decideNativeContract>[2]) {
    return readOwned(run, input.targetId, 'native correction verification',
      () => decideNativeContract(run.contract, context.native, input));
  }

  /** The stall route: the decision model's reading, or with none in use a planned fix (`note` says so). */
  async function readRoute(run: ContractRun, state: Record<string, unknown>): Promise<StallRouteRead> {
    const usage = emptyJudgmentUsage();
    try {
      // A route the decision model cannot read (it refused the request, or failed) takes the no-model route, never ends the contract.
      return await judgedOrNot<StallRouteRead>(STALL_ROUTE_SITE, async () => {
        const read = await readOwned(run, run.id, 'correction routing', () => stallRoute.run(meteredPort(nativeContractPort(run.contract, context.native, judgmentPort(STALL_ROUTE_SITE), run.abort.signal), usage), state as Parameters<typeof stallRoute.run>[1], { site: STALL_ROUTE_SITE, signal: run.abort.signal }));
        const reading = read.readings.route;
        return { route: reading.choice, act: reading.outcome === 'act', decisionId: read.result.decisionId, recordAction: (action: string) => read.recordAction(action) };
      }, (notJudged) => ({ route: 'split' as const, act: true, decisionId: undefined,
        note: notJudged === undefined ? 'no decision model is in use, so a planned fix is the route' : `the decision model could not read the route (${notJudged}), so a planned fix is the route`,
        recordAction: () => {} }));
    } finally {
      addJudgmentUsage(run.contract.judgmentUsage, usage);
    }
  }

  function stalled(run: ContractRun, scope: FixScope, targetId: string, route: StallRoute, unmet: readonly string[], reason: string, decisionId?: string): void {
    run.emit({ type: 'CONTRACT_STALLED', contractId: run.id, scope, targetId, route, unmetCriterionIds: unmet, reason, ...(decisionId === undefined ? {} : { decisionId }) });
  }

  // ── Stopping a unit's agent for correction ──────────────────────────────────

  /** Moves the unit into `fixing` and stops its agent: a held agent is released, a running one killed. */
  function stopForFix(run: ContractRun, unit: ContractUnit): void {
    run.moveUnit(unit, 'fixing');
    const runtime = run.runtime(unit);
    const agentId = unit.activeAgentId;
    const itemAgentId = engineItem(run, unit.id)?.agentId;
    if (agentId !== undefined) runtime.expectedCancels.add(agentId);
    if (itemAgentId !== undefined) runtime.expectedCancels.add(itemAgentId);
    if (runtime.hold !== null) runtime.expectedCancels.add(runtime.hold.agentId);
    if (runtime.settlement !== null) runtime.expectedCancels.add(runtime.settlement.agentId);
    if (runtime.hold !== null) {
      run.releaseHold(unit);
      return;
    }
    const status = agentId === undefined ? undefined : context.getStatus(agentId)?.status;
    if (agentId !== undefined && (status === 'running' || status === 'pending')) {
      context.agentManager.cancel(agentId, 'kill');
    }
  }

  /**
   * Worktree mode: the unit's item phase settles as completed, so its work is
   * committed on its branch and merges into the contract branch; resolves when
   * the merge landed or conflicted. Shared mode, or an item already settled:
   * resolves at once.
   */
  async function integrateUnit(run: ContractRun, unit: ContractUnit): Promise<Integration> {
    const runtime = run.runtime(unit);
    const engine = run.engine;
    if (run.contract.isolation !== 'worktree' || engine === null) return { kind: 'merged' };
    const done = (item: WorkItem | undefined): Integration | null => {
      if (item === undefined || item.state === 'failed') return { kind: 'ended' };
      if (item.mergeState === 'merged') return { kind: 'merged' };
      if (item.mergeState === 'conflict') return { kind: 'conflict', branch: item.worktreeBranch ?? item.branch ?? unit.id, files: item.conflictFiles ?? [] };
      return null;
    };
    if (run.abort.signal.aborted) return { kind: 'ended' };
    const outcome = await new Promise<Integration>((resolve) => {
      const unsubscribe = engine.on((event) => {
        if (!('itemId' in event) || event.itemId !== unit.id) return;
        const settled = done(engineItem(run, unit.id));
        if (settled === null) return;
        unsubscribe();
        run.abort.signal.removeEventListener('abort', onAbort);
        resolve(settled);
      });
      function onAbort(): void {
        unsubscribe();
        resolve({ kind: 'ended' });
      }
      run.abort.signal.addEventListener('abort', onAbort, { once: true });
      const now = runtime.settlement === null ? done(engineItem(run, unit.id)) : null;
      if (now !== null) {
        unsubscribe();
        run.abort.signal.removeEventListener('abort', onAbort);
        resolve(now);
        return;
      }
      run.settle(unit, 'completed');
    });
    // The item worktree is gone once merged: checks of this unit read the contract branch from now on.
    if (run.contract.worktreePath !== undefined) { runtime.cwd = run.contract.worktreePath; selectBaselineExecutionRoot(unit.baseline, runtime.cwd); }
    return outcome;
  }

  // ── Planned fixes ─────────────────────────────────────────────────────────────

  async function checkFixPlan(run: ContractRun, brief: FixBrief, output: string): Promise<{ readonly group?: ReturnType<typeof validateFixPlan>['group']; readonly plan?: ContractPlan; readonly problems: readonly PlanProblem[]; readonly decisionIds: readonly string[] }> {
    const checked = validateFixPlan(output, brief, config());
    if (checked.problems.length > 0 || checked.group === undefined || checked.plan === undefined) return { ...checked, decisionIds: [] };
    // The unit checks read each fix unit against the criteria it serves: the target's.
    const shaped: ContractPlan = {
      goal: brief.goal,
      criteria: brief.criteria.map((criterion) => ({ id: criterion.id, text: criterion.text, quote: undefined })),
      groups: [checked.group],
    };
    run.abort.signal.throwIfAborted();
    const jev = await runUnitShapeChecks(shaped, { signal: run.abort.signal, nativeSource: run.contract.nativeSource, native: { contract: run.contract, services: context.native } });
    addJudgmentUsage(run.contract.judgmentUsage, jev.usage);
    return { group: checked.group, plan: checked.plan, problems: jev.problems, decisionIds: jev.decisionIds };
  }

  /**
   * Plans, checks and starts a fix group for the target. Problems left after
   * `contract.planRepairLimit` repairs go to the owner; a planner that cannot
   * run fails the contract with `planning`.
   */
  async function planFix(run: ContractRun, brief: FixBrief, round: number): Promise<void> {
    const input = await prepareFixPlannerInput(run);
    // The planner's checkout and branch exist only while it plans.
    try { await planFixIn(run, brief, round, input); }
    finally { await input.dispose(); }
  }

  async function planFixIn(run: ContractRun, brief: FixBrief, round: number, input: FixPlannerInput): Promise<void> {
    const { contract } = run;
    assertNativeContractSource(contract);
    const route = await readOwned(run, brief.targetId, 'fix planner routing',
      () => nativeContractRoute(context.routeSelector, contract, context.native, { purpose: 'planner', contract: run.contract }, run.abort.signal));
    if (contract.nativeSource !== undefined) { await planNativeFix(run, brief, round, route, input); return; }
    let repair: { problems: readonly PlanProblem[]; previousPlan: string } | undefined;
    const candidateId = `${brief.targetId}.f${round}.candidate`;
    const { output: priorEvidence, ...target } = brief;
    // Only the immutable worktree result can reuse a saved planner candidate.
    // Shared/session results have no such identity and always replan; hashing
    // their complete work/owner-read evidence would have no matching consumer.
    const binding = input.resultRevision === undefined ? undefined : hashState(JSON.stringify({ ask: contract.ask, inputId: contract.inputSnapshot?.id ?? null,
      resultRevision: input.resultRevision ?? null, target,
      output: brief.scope === 'deliverable' ? renderContractAnswer(contract) : priorEvidence,
      finalAnswerReview: brief.scope === 'deliverable' ? reviewText(contract.decisions.findLast(decision => decision.targetId === `${contract.id}.final-answer-review`)) : null,
      work: workReceiptIdentity(contractWorkReceipts(contract, { readObservations: true, ownerEvidence: context.readOwnerEvidence?.(contract, '') })),
    }));
    let retained: string | undefined;
    if (input.resultRevision !== undefined) {
      const saved = contract.decisions.findLast(decision => decision.action === 'planned' && decision.targetId === candidateId);
      try {
        const candidate = saved === undefined ? undefined : decisionReceipt(saved) as { version?: unknown; binding?: unknown; output?: unknown } | undefined;
        if (candidate?.version === 1 && candidate.binding === binding && typeof candidate.output === 'string') retained = candidate.output;
      } catch { /* Invalid candidate records grant no authority and cannot skip planning. */ }
    }
    const rejectedPlans = new Set<string>();
    for (let attempt = 0; ; attempt += 1) {
      await input.assertCurrent();
      let output = retained;
      retained = undefined;
      if (output === undefined) {
        const result = await context.decompositionRunner.run(bindContractPlanConsumer(bindContractInputAuthority({
          goal: contract.ask,
          workingDir: input.workingDirectory,
          systemPrompt: buildFixPlannerPrompt(),
          userPrompt: buildFixPlannerRequest(brief, repair),
          bounds: readPlannerBounds(context.configManager),
          attempt: attempt === 0 ? 'initial' : 'repair',
          route,
          signal: run.abort.signal,
          forAgentId: contract.ownerAgentId,
        }, input.authority)));
        if (result.agentId !== undefined) contract.plannerAgentIds.push(result.agentId);
        if (run.terminal) return;
        if (result.status !== 'completed') {
          run.control.fail('planning', `the fix for ${brief.scope} ${brief.targetId} could not be planned: the planner agent ${result.status === 'cancelled' ? 'was stopped' : 'failed'}${result.detail === undefined ? '' : `: ${result.detail}`}`);
          return;
        }
        output = result.output;
        decideRecorded(run, 'planned', candidateId, `the fix planner wrote a plan for round ${round}`, receiptRecord({ version: 1, ...(binding === undefined ? {} : { binding }), output }));
        context.checkpoint?.(run);
      }
      const checked = await checkFixPlan(run, brief, output);
      if (run.terminal) return;
      await input.assertCurrent();
      if (checked.problems.length === 0 && checked.group !== undefined) {
        const { group, units } = buildFixGroup(brief, round, checked.group);
        startFixGroup(run, brief, round, group, units, checked.decisionIds, route);
        return;
      }
      // With no repair limit a planner that answers with the same rejected plan would be asked again for ever: the owner decides instead.
      if ((config().planRepairLimit > 0 && attempt >= config().planRepairLimit) || (config().planRepairLimit === 0 && repeatsRejectedFixPlan(rejectedPlans, output, checked))) {
        escalations.raise(run, {
          scope: brief.scope,
          targetId: brief.targetId,
          reason: 'stalled',
          unmetCriterionIds: brief.requiredIds,
          decisionIds: checked.decisionIds,
          note: `A planned fix could not be made to pass its checks: ${checked.problems.map((entry) => entry.message).join(' ')}`,
        });
        return;
      }
      repair = { problems: checked.problems, previousPlan: checked.plan === undefined ? output : renderContractPlan(checked.plan) };
      await waitForTaskRecovery(0, run.abort.signal);
    }
  }

  async function planNativeFix(run: ContractRun, brief: FixBrief, round: number, route: Parameters<ContractRun['decide']>[4], prepared?: FixPlannerInput): Promise<void> {
    if (prepared !== undefined) { await planNativeFixIn(run, brief, round, route, prepared); return; }
    const input = await prepareFixPlannerInput(run);
    try { await planNativeFixIn(run, brief, round, route, input); }
    finally { await input.dispose(); }
  }

  async function planNativeFixIn(run: ContractRun, brief: FixBrief, round: number, route: Parameters<ContractRun['decide']>[4], input: FixPlannerInput): Promise<void> {
    const contract = run.contract;
    const sourceOf = nativeContractActionSource(contract, context.native, run.abort.signal);
    const state = nativeDecisionState(contract);
    const key = `fix:${brief.targetId}:${round}`;
    let output = state.plannerOutputs[key];
    let needsPlan = output === undefined;
    let repair: { problems: readonly PlanProblem[]; previousPlan: string } | undefined;
    for (;;) {
      if (run.terminal) return;
      await input.assertCurrent();
      if (needsPlan) {
        if (config().planRepairLimit > 0 && nativeSpent(contract, key) >= config().planRepairLimit + 1) {
          await readDecision(run, { stage: 'fix-plan', targetId: brief.targetId, action: 'Start another fix-planning attempt', allowAct: false,
            state: () => ({ attempts: nativeSpent(contract, key), limit: config().planRepairLimit === 0 ? null : config().planRepairLimit + 1 }), continuations: [], signal: run.abort.signal });
          run.control.fail('planning', 'the fix planner used every attempt its budget allows without a usable fix plan'); return;
        }
        const attempt = spendNative(contract, context.native, key);
        const result = await context.decompositionRunner.run(bindContractPlanConsumer(bindContractActionSource(bindContractInputAuthority({ goal: contract.nativeSource!.goal, workingDir: input.workingDirectory,
          systemPrompt: buildFixPlannerPrompt(), userPrompt: buildFixPlannerRequest(brief, repair), bounds: readPlannerBounds(context.configManager),
          attempt: attempt === 1 ? 'initial' : 'repair', route: route!, signal: run.abort.signal, forAgentId: contract.ownerAgentId }, input.authority), sourceOf, port => nativeContractPort(contract, context.native, port, run.abort.signal))));
        if (result.agentId !== undefined) contract.plannerAgentIds.push(result.agentId);
        if (run.terminal) return;
        if (result.status !== 'completed') { run.control.fail('planning', 'the fix planner stopped before it produced a fix plan'); return; }
        output = result.output; state.plannerOutputs[key] = output; context.native?.changed(contract);
      }
      const checked = await checkFixPlan(run, brief, output!);
      const valid = checked.problems.length === 0 && checked.group !== undefined;
      const canRepair = config().planRepairLimit === 0 || nativeSpent(contract, key) < config().planRepairLimit + 1;
      const decision = await readDecision(run, { stage: 'fix-plan', targetId: brief.targetId,
        action: 'Run this exact checked fix group against the existing target criteria', allowAct: valid,
        state: () => ({ plan: checked.plan ?? null, problems: checked.problems, requiredIds: brief.requiredIds, round, attempts: nativeSpent(contract, key), limit: config().planRepairLimit === 0 ? null : config().planRepairLimit + 1 }) as unknown as import('@goodvibes/judgment').EntryType,
        continuations: canRepair ? [{ id: 'repair-fix-plan', kind: 'revise-action', description: 'Use one remaining fix-planner attempt to repair only this derived group.' }] : [],
        decisionIds: checked.decisionIds, signal: run.abort.signal });
      await input.assertCurrent();
      decision.assertCurrent();
      if (decision.decision.outcome === 'act' && checked.group !== undefined) {
        decision.recordClaim();
        const tree = buildFixGroup(brief, round, checked.group);
        startFixGroup(run, brief, round, tree.group, tree.units, decision.decision.judgmentDecisionIds, route); return;
      }
      if (decision.decision.outcome === 'reject') { run.control.fail('planning', decidedWithoutModel(decision) ? `the fix plan did not pass its checks and no fix-planner attempt is left: ${checked.problems.map(entry => entry.message).join(' ')}` : 'the decision model rejected the fix plan, and no other fix was eligible'); return; }
      if (!canRepair || decision.continuationId !== 'repair-fix-plan') throw new Error('Native fix continuation is no longer eligible');
      decision.assertCurrent(); repair = { problems: checked.problems, previousPlan: checked.plan === undefined ? output! : renderContractPlan(checked.plan) }; needsPlan = true;
      await waitForTaskRecovery(0, run.abort.signal);
    }
  }

  function startFixGroup(
    run: ContractRun,
    brief: FixBrief,
    round: number,
    group: ContractGroup,
    units: ContractUnit[],
    decisionIds: readonly string[],
    route?: Parameters<ContractRun['decide']>[4],
  ): void {
    ({ group, units } = allocateFixIdentity(group, units, new Set([...run.contract.groups.map(existing => existing.id),
      ...run.contract.units.flatMap(unit => [unit.id, ...unit.criteria.map(criterion => criterion.id)])])));
    run.contract.groups.push(group);
    run.contract.units.push(...units);
    preserveDeclaredReadReceipts(run.contract);
    decideRecorded(run, 'fix-planned', brief.targetId, `round ${round}: group ${group.id} with ${units.length} unit${units.length === 1 ? '' : 's'} (${units.map((unit) => unit.id).join(', ')})`,
      { kind: 'fix-scheduled', round, groupId: group.id }, decisionIds, route);
    run.emit({ type: 'CONTRACT_FIX_PLANNED', contractId: run.id, scope: brief.scope, targetId: brief.targetId, groupId: group.id, unitIds: units.map((unit) => unit.id), round });
    context.groups().startGroupNow(run, group.id);
  }

  // ── Briefs for the fix planner ────────────────────────────────────────────────

  function judged(criteria: readonly Criterion[]): Criterion[] {
    return criteria.filter((criterion) => criterion.disposition === 'judged');
  }

  function unitBrief(run: ContractRun, unit: ContractUnit, conflict?: FixBrief['conflict']): FixBrief {
    const criteria = judged(unit.criteria);
    const record = unit.activeAgentId === undefined ? null : context.getStatus(unit.activeAgentId);
    return {
      nativeSource: run.contract.nativeSource,
      scope: 'unit',
      targetId: unit.id,
      title: unit.title,
      goal: unit.goal,
      criteria,
      requiredIds: criteria.filter((criterion) => criterion.status !== 'met').map((criterion) => criterion.id),
      lastNudges: unit.nudges.map((nudge) => nudge.text),
      gateFailures: gateFailureLines(unit.checks.at(-1)?.gates),
      output: record?.fullOutput ?? unit.answer ?? run.runtime(unit).lastAssistantText,
      touchedPaths: unit.touchedPaths,
      ...(conflict === undefined ? {} : { conflict }),
    };
  }

  function targetBrief(run: ContractRun, scope: 'group' | 'deliverable', targetId: string, finding: TargetFinding): FixBrief {
    const { contract } = run;
    const group = scope === 'group' ? run.group(targetId) : undefined;
    const target = group === undefined
      ? { id: contract.id, title: contract.goal, goal: contract.goal, criteria: judged(contract.criteria), units: contract.units }
      : { id: group.id, title: group.title, goal: group.goal, criteria: judged(group.criteria), units: contract.units.filter((unit) => unit.groupId === group.id) };
    return {
      nativeSource: contract.nativeSource,
      scope,
      targetId: target.id,
      title: target.title,
      goal: target.goal,
      criteria: target.criteria,
      requiredIds: [...finding.unmet, ...finding.unshown],
      lastNudges: [],
      gateFailures: gateFailureLines(finding.gates),
      output: `${finding.output}\n\nActual host work records (not approval of this repair):\n${JSON.stringify(contractWorkReceipts(contract, { readObservations: true, ownerEvidence: context.readOwnerEvidence?.(contract, '') }))}`,
      touchedPaths: [...new Set(target.units.flatMap((unit) => unit.touchedPaths))],
    };
  }

  // ── Units ─────────────────────────────────────────────────────────────────────

  async function splitUnit(run: ContractRun, unit: ContractUnit, conflict?: FixBrief['conflict']): Promise<void> {
    if (unit.status !== 'fixing') stopForFix(run, unit);
    unit.fixRounds += 1;
    const round = unit.fixRounds;
    const integration = await integrateUnit(run, unit);
    if (run.terminal) return;
    const merged = integration.kind === 'conflict' ? { branch: integration.branch, files: integration.files } : conflict;
    await planFix(run, unitBrief(run, unit, merged), round);
  }

  /** Whether the unit's own work item already closed, so no agent can run for it again (worktree mode, after its work merged). */
  function itemClosed(run: ContractRun, unit: ContractUnit): boolean {
    const item = engineItem(run, unit.id);
    return item !== undefined && (item.state === 'passed' || item.state === 'failed');
  }

  async function freshUnit(run: ContractRun, unit: ContractUnit, reason: string, decisionIds: readonly string[]): Promise<void> {
    const route = await readOwned(run, unit.id, 'fresh worker routing',
      () => nativeContractRoute(context.routeSelector, run.contract, context.native, { purpose: 'fresh-unit', contract: run.contract, unit }, run.abort.signal));
    if (run.contract.nativeSource !== undefined) {
      const cost = itemClosed(run, unit) ? 2 : 1;
      const lastCheck = unit.checks.at(-1);
      const decision = await readDecision(run, { stage: 'stall', targetId: unit.id, action: 'Start a fresh worker with this exact unit brief, criteria and selected route',
        allowAct: run.contract.sessionMode !== true && (config().maxFixRounds === 0 || unit.fixRounds + unit.freshAgents + cost <= config().maxFixRounds),
        state: () => ({
          goal: unit.goal,
          brief: unit.brief,
          criteria: unit.criteria.map(c => ({ id: c.id, text: c.text, status: c.status })),
          reason,
          ...(lastCheck === undefined ? {} : {
            latestCheck: {
              id: lastCheck.id,
              result: lastCheck.result,
              ...(lastCheck.problems ? { problems: [...lastCheck.problems] } : {}),
              ...(lastCheck.qualityProblems ? { qualityProblems: [...lastCheck.qualityProblems] } : {}),
              goal: lastCheck.goal,
              quality: lastCheck.quality,
            },
          }),
          route,
          spent: unit.fixRounds + unit.freshAgents,
          limit: config().maxFixRounds === 0 ? null : config().maxFixRounds,
          cost,
        }) as unknown as import('@goodvibes/judgment').EntryType,
        continuations: [], decisionIds, signal: run.abort.signal });
      if (decision.decision.outcome !== 'act') { run.control.fail('other', decidedWithoutModel(decision) ? 'no fresh worker can start on this unit: its fix rounds are used up or the work must stay in the session, so the unmet criteria were not repaired' : 'the decision model would not start another worker on this unit, so the unmet criteria were not repaired'); return; }
      decision.recordClaim();
    }
    unit.freshAgents += 1;
    if (run.terminal) return;
    unit.route = route;
    run.decide('fresh-agent', unit.id, reason, decisionIds, route);
    if (itemClosed(run, unit)) {
      if (unit.status !== 'fixing') stopForFix(run, unit);
      unit.fixRounds += 1;
      const { group, units } = buildFreshGroup(unit, unit.fixRounds);
      startFixGroup(run, { scope: 'unit', targetId: unit.id, title: unit.title, goal: unit.goal, criteria: [], requiredIds: [], lastNudges: [], gateFailures: [], output: '', touchedPaths: [] }, unit.fixRounds, group, units, decisionIds, route);
      return;
    }
    // The requeued item takes the unit's new route.
    context.groups().requeueUnit(run, unit, `fresh agent: ${reason}`, 'fresh-unit');
  }

  function toOwner(run: ContractRun, scope: FixScope, targetId: string, reason: 'stalled' | 'fix-rounds-exhausted', unmet: readonly string[], unshown: readonly string[], decisionIds: readonly string[], note?: string): void {
    const budget = reason === 'fix-rounds-exhausted' ? budgetNote(run) : undefined;
    const said = [budget, note].filter((line): line is string => line !== undefined).join(' ');
    escalations.raise(run, { scope, targetId, reason, unmetCriterionIds: unmet, unshownCriterionIds: unshown, decisionIds, ...(said.length === 0 ? {} : { note: said }) });
  }

  /**
   * The contract's decision-model budget (`contract.judgmentCallBudget`) is
   * spent. Every repeating cycle (nudge, stall, fix round or fresh agent)
   * passes through correction, so this one integer compare on the counter
   * the checks already add to bounds what a contract can spend unattended.
   */
  function budgetSpent(run: ContractRun): boolean {
    const budget = config().judgmentCallBudget;
    return budget > 0 && run.contract.judgmentUsage.calls >= budget;
  }

  /** What was spent, for the owner's question; undefined while the budget holds. */
  function budgetNote(run: ContractRun): string | undefined {
    if (!budgetSpent(run)) return undefined;
    const usage = run.contract.judgmentUsage;
    return `This contract has spent its decision-model budget: ${usage.calls} calls (${usage.inputTokens + usage.outputTokens} tokens) of ${config().judgmentCallBudget} allowed by contract.judgmentCallBudget, so no further fix round starts without you.`;
  }

  function exhausted(run: ContractRun, spent: number): boolean {
    return (config().maxFixRounds > 0 && spent >= config().maxFixRounds) || budgetSpent(run);
  }

  async function unitStalled(run: ContractRun, unitId: string, check: DecidedCheck): Promise<void> {
    const unit = run.unit(unitId);
    if (unit === undefined || run.terminal) return;
    if (run.contract.nativeSource !== undefined) { await nativeUnitCorrection(run, unit, check); return; }
    const unmet = [...check.verdicts].filter(([, verdict]) => verdict === 'unmet').map(([id]) => id);
    const unshown = [...check.verdicts].filter(([, verdict]) => verdict === 'unshown').map(([id]) => id);
    const why = check.stall === undefined ? `check ${check.check.id} did not pass after the unit's own agent finished` : describeStall(check.stall);
    if (run.contract.sessionMode === true) {
      stalled(run, 'unit', unit.id, 'owner', unmet, `${why}; ${SESSION_NO_DELEGATION_NOTE}`);
      check.recordAction('stalled: to the owner (session mode)');
      toOwner(run, 'unit', unit.id, 'stalled', unmet, unshown, check.check.decisionIds, SESSION_NO_DELEGATION_NOTE);
      return;
    }
    if (exhausted(run, unit.fixRounds + unit.freshAgents)) {
      stalled(run, 'unit', unit.id, 'owner', unmet, `${why}; ${unit.fixRounds + unit.freshAgents} fix rounds and fresh agents spent`);
      check.recordAction('stalled: fix rounds exhausted, to the owner');
      toOwner(run, 'unit', unit.id, 'fix-rounds-exhausted', unmet, unshown, check.check.decisionIds);
      return;
    }
    const record = unit.activeAgentId === undefined ? null : context.getStatus(unit.activeAgentId);
    const judgedCriteria = judged(unit.criteria);
    const read = await readRoute(run, {
      unit: { goal: unit.goal, criteria: judgedCriteria.map((criterion) => `${criterion.id} ${criterion.text}`) },
      unmet,
      unshown,
      lastNudges: unit.nudges.map((nudge) => nudge.text),
      checks: checkSummaries(judgedCriteria, unit.checks),
      lastOutput: record?.fullOutput ?? run.runtime(unit).lastAssistantText,
    });
    if (run.terminal) return;
    const route: StallRoute = read.act ? read.route : 'owner';
    const decisionIds = [...check.check.decisionIds, ...(read.decisionId === undefined ? [] : [read.decisionId])];
    stalled(run, 'unit', unit.id, route, unmet, read.note !== undefined ? `${why}; ${read.note}` : read.act ? why : `${why}; the route read ${read.route} below act`, read.decisionId);
    read.recordAction(`route ${route}`);
    check.recordAction(`stalled: ${route}`);
    if (route === 'split') await splitUnit(run, unit);
    else if (route === 'fresh') await freshUnit(run, unit, why, decisionIds);
    else toOwner(run, 'unit', unit.id, 'stalled', unmet, unshown, decisionIds);
  }

  async function nativeUnitCorrection(run: ContractRun, unit: ContractUnit, check: DecidedCheck): Promise<void> {
    const canSplit = run.contract.sessionMode !== true && !exhausted(run, unit.fixRounds + unit.freshAgents);
    const canFresh = canSplit && (config().maxFixRounds === 0 || unit.fixRounds + unit.freshAgents + (itemClosed(run, unit) ? 2 : 1) <= config().maxFixRounds);
    const decision = await readDecision(run, { stage: check.check.result === 'native-decision' || check.check.result === 'await-owner' ? 'evidence' : 'stall', targetId: unit.id,
      action: 'Plan a bounded correction that must preserve all criteria and produce actual new evidence', allowAct: canSplit,
      state: () => ({ goal: unit.goal, criteria: unit.criteria.map(c => ({ id: c.id, text: c.text, status: c.status })), check: { id: check.check.id, result: check.check.result, goal: check.check.goal, quality: check.check.quality },
        fixRounds: unit.fixRounds, freshAgents: unit.freshAgents, limit: config().maxFixRounds === 0 ? null : config().maxFixRounds, sessionMode: run.contract.sessionMode === true }) as unknown as import('@goodvibes/judgment').EntryType,
      continuations: canFresh ? [{ id: 'fresh-worker', kind: 'revise-action', description: 'Prepare a fresh worker for the same requirements and obtain a new exact-action decision before starting it.' }] : [],
      decisionIds: check.check.decisionIds, signal: run.abort.signal });
    if (decision.decision.outcome === 'reject') { run.control.fail('other', decidedWithoutModel(decision) ? 'no correction round is left for this unit: its fix rounds are used up or the work must stay in the session' : 'the decision model stopped correcting the work: the evidence or the remaining budget was not enough for another round'); return; }
    if (decision.decision.outcome === 'act') { decision.recordClaim(); await splitUnit(run, unit); return; }
    if (decision.continuationId !== 'fresh-worker' || !canFresh) throw new Error('Native correction continuation is no longer eligible');
    decision.assertCurrent(); await freshUnit(run, unit, 'registered native fresh-worker continuation', decision.decision.judgmentDecisionIds);
  }

  async function unitMergeConflict(run: ContractRun, unitId: string, files: readonly string[]): Promise<void> {
    const unit = run.unit(unitId);
    // A unit already being fixed merged for its fix; its fix planning reads the conflict itself.
    if (unit === undefined || run.terminal || unit.status === 'fixing') return;
    const item = engineItem(run, unit.id);
    const conflict = { branch: item?.worktreeBranch ?? item?.branch ?? unit.id, files };
    const unmet = judged(unit.criteria).filter((criterion) => criterion.status !== 'met').map((criterion) => criterion.id);
    const why = `its branch conflicts with the contract branch in ${files.join(', ') || 'unknown files'}`;
    if (run.contract.nativeSource !== undefined) {
      const decision = await readDecision(run, { stage: 'stall', targetId: unit.id, action: 'Plan a bounded repair of this exact merge conflict without weakening criteria',
        allowAct: run.contract.sessionMode !== true && !exhausted(run, unit.fixRounds + unit.freshAgents),
        state: () => ({ conflict: { ...conflict, files: [...conflict.files] }, goal: unit.goal, spent: unit.fixRounds + unit.freshAgents, limit: config().maxFixRounds === 0 ? null : config().maxFixRounds }), continuations: [], signal: run.abort.signal });
      if (decision.decision.outcome !== 'act') { run.control.fail('other', decidedWithoutModel(decision) ? 'the conflicting merge of the units\' work cannot be repaired: the fix rounds are used up or the work must stay in the session' : 'the decision model would not repair the conflicting merge of the units\' work'); return; }
      decision.recordClaim(); const runtime = run.runtime(unit); runtime.cwd = run.contract.worktreePath ?? run.contract.projectRoot;
      selectBaselineExecutionRoot(unit.baseline, runtime.cwd); stopForFix(run, unit); unit.fixRounds += 1;
      await planFix(run, unitBrief(run, unit, conflict), unit.fixRounds); return;
    }
    if (exhausted(run, unit.fixRounds + unit.freshAgents)) {
      stalled(run, 'unit', unit.id, 'owner', unmet, `${why}; fix rounds exhausted`);
      toOwner(run, 'unit', unit.id, 'fix-rounds-exhausted', unmet, [], [], `Its branch ${conflict.branch} conflicts with the contract branch in: ${files.join(', ')}.`);
      return;
    }
    stalled(run, 'unit', unit.id, 'split', unmet, why);
    const runtime = run.runtime(unit); runtime.cwd = run.contract.worktreePath ?? run.contract.projectRoot;
    selectBaselineExecutionRoot(unit.baseline, runtime.cwd);
    stopForFix(run, unit);
    unit.fixRounds += 1;
    await planFix(run, unitBrief(run, unit, conflict), unit.fixRounds);
  }

  // ── Groups and the deliverable ────────────────────────────────────────────────

  /** Whether a deliverable check passed all judged criteria, goal and gates, failing strictly on `original-obligations`. */
  function failedOnlyOnOriginalObligations(
    contract: ContractRun['contract'],
    target: { readonly id: string; readonly criteria: readonly Criterion[] },
    check: UnitCheck,
  ): boolean {
    if (check.result === 'pass' || check.goal.verdict !== 'met' || failedGates(check.gates).length > 0) return false;
    const judgedCriteria = judged(target.criteria);
    if (!judgedCriteria.every((criterion) => criterion.readings.find((reading) => reading.checkId === check.id)?.verdict === 'met')) return false;
    const obligationTarget = `${target.id}.original-obligations`;
    return contract.decisions.some((decision) => {
      if (decision.targetId !== obligationTarget || decision.decisionIds.length === 0) return false;
      if (!decision.decisionIds.every((id) => check.decisionIds.includes(id))) return false;
      try {
        const receipt = decisionReceipt(decision) as { passed?: unknown } | undefined;
        return receipt?.passed === false;
      } catch {
        return false;
      }
    });
  }

  /** A group or the deliverable whose check did not pass: a planned fix, unless its rounds are spent or it stalled. */
  async function targetFailed(run: ContractRun, scope: 'group' | 'deliverable', target: { readonly id: string; readonly goal: string; readonly criteria: readonly Criterion[]; readonly checks: readonly UnitCheck[]; fixRounds: number }, finding: TargetFinding): Promise<void> {
    const unmet = finding.unmet;
    const repeatedOriginalObligationStall = scope === 'deliverable'
      && target.fixRounds >= 1
      && finding.unmet.length === 0
      && finding.unshown.length === 0
      && failedGates(finding.gates).length === 0
      && target.checks.length >= 2
      && failedOnlyOnOriginalObligations(run.contract, target, target.checks.at(-2)!)
      && failedOnlyOnOriginalObligations(run.contract, target, target.checks.at(-1)!);
    if (run.contract.nativeSource !== undefined) {
      const lastCheck = target.checks.at(-1);
      const decision = await readDecision(run, { stage: 'stall', targetId: target.id, action: 'Plan a bounded correction of this failed target, preserving all original criteria',
        allowAct: run.contract.sessionMode !== true && !exhausted(run, target.fixRounds) && !repeatedOriginalObligationStall,
        state: () => ({
          scope,
          goal: target.goal,
          criteria: target.criteria.map(c => ({ id: c.id, text: c.text, status: c.status })),
          unmet: [...finding.unmet],
          unshown: [...finding.unshown],
          ...(lastCheck === undefined ? {} : {
            latestCheck: {
              id: lastCheck.id,
              result: lastCheck.result,
              ...(lastCheck.problems ? { problems: [...lastCheck.problems] } : {}),
              ...(lastCheck.qualityProblems ? { qualityProblems: [...lastCheck.qualityProblems] } : {}),
              goal: lastCheck.goal,
              quality: lastCheck.quality,
            },
          }),
          repeatedOriginalObligationStall,
          spent: target.fixRounds,
          limit: config().maxFixRounds === 0 ? null : config().maxFixRounds,
          sessionMode: run.contract.sessionMode === true,
        }) as unknown as import('@goodvibes/judgment').EntryType,
        continuations: [], decisionIds: finding.decisionIds, signal: run.abort.signal });
      if (decision.decision.outcome !== 'act') {
        const reason = repeatedOriginalObligationStall
          ? 'original-obligation coverage failed again with no remaining unmet criteria after a fix round, so no further fix round will run'
          : decidedWithoutModel(decision)
            ? 'no correction of the unmet work can start: the fix rounds are used up or the work must stay in the session'
            : 'the decision model would not start another correction of the unmet work';
        run.control.fail('other', reason);
        return;
      }
      decision.recordClaim(); target.fixRounds += 1;
      if (scope === 'group') { const group = run.group(target.id); if (group !== undefined) run.moveGroup(group, 'fixing'); }
      else run.moveContract('fixing');
      await planFix(run, targetBrief(run, scope, target.id, finding), target.fixRounds); return;
    }
    if (run.contract.sessionMode === true) {
      stalled(run, scope, target.id, 'owner', unmet, SESSION_NO_DELEGATION_NOTE);
      toOwner(run, scope, target.id, 'stalled', unmet, finding.unshown, finding.decisionIds, SESSION_NO_DELEGATION_NOTE);
      return;
    }
    if (repeatedOriginalObligationStall) {
      const note = 'Original-obligation coverage failed again with no remaining unmet criteria after a fix round.';
      stalled(run, scope, target.id, 'owner', unmet, note);
      toOwner(run, scope, target.id, 'stalled', unmet, finding.unshown, finding.decisionIds, note);
      return;
    }
    if (exhausted(run, target.fixRounds)) {
      stalled(run, scope, target.id, 'owner', unmet, `${target.fixRounds} fix rounds spent`);
      toOwner(run, scope, target.id, 'fix-rounds-exhausted', unmet, finding.unshown, finding.decisionIds);
      return;
    }
    const stall: StallReason | null = target.checks.length === 0
      ? null
      : detectStall({ criteria: [...target.criteria], checks: target.checks.slice(0, -1), nudges: [] }, standingOf({ criteria: [...target.criteria] }, target.checks.at(-1)!), [], { stallLimit: config().stallLimit, maxNudgesPerUnit: Number.POSITIVE_INFINITY });
    let route: StallRoute = 'split';
    let decisionId: string | undefined;
    let reason = 'the check did not pass';
    if (stall !== null) {
      reason = describeStall(stall);
      const judgedCriteria = judged(target.criteria);
      const read = await readRoute(run, {
        unit: { goal: target.goal, criteria: judgedCriteria.map((criterion) => `${criterion.id} ${criterion.text}`) },
        unmet,
        unshown: finding.unshown,
        lastNudges: [],
        checks: checkSummaries(judgedCriteria, target.checks),
        lastOutput: finding.output,
      });
      if (run.terminal) return;
      decisionId = read.decisionId;
      if (read.note !== undefined) reason = `${reason}; ${read.note}`;
      // A group has no agent of its own: a fresh start is a new planned fix.
      route = !read.act || read.route === 'owner' ? 'owner' : 'split';
      read.recordAction(`route ${route}${read.route === 'fresh' ? ' (a fresh start for a group is a new planned fix)' : ''}`);
    }
    stalled(run, scope, target.id, route, unmet, reason, decisionId);
    const decisionIds = [...finding.decisionIds, ...(decisionId === undefined ? [] : [decisionId])];
    if (route === 'owner') {
      toOwner(run, scope, target.id, 'stalled', unmet, finding.unshown, decisionIds);
      return;
    }
    target.fixRounds += 1;
    if (scope === 'group') {
      const group = run.group(target.id);
      if (group !== undefined) run.moveGroup(group, 'fixing');
    } else {
      run.moveContract('fixing');
    }
    await planFix(run, targetBrief(run, scope, target.id, finding), target.fixRounds);
  }

  async function groupFailed(run: ContractRun, groupId: string, finding: TargetFinding): Promise<void> {
    const group = run.group(groupId);
    if (group === undefined || run.terminal) return;
    await targetFailed(run, 'group', group, finding);
  }

  async function deliverableFailed(run: ContractRun, finding: TargetFinding): Promise<void> {
    if (run.terminal) return;
    const { contract } = run;
    await targetFailed(run, 'deliverable', { id: contract.id, goal: contract.goal, criteria: contract.criteria, checks: contract.checks, get fixRounds() { return contract.fixRounds; }, set fixRounds(value: number) { contract.fixRounds = value; } }, finding);
  }

  async function fixGroupPassed(run: ContractRun, groupId: string): Promise<void> {
    const group = run.group(groupId);
    const repairs = group?.repairs;
    if (group === undefined || repairs === undefined || run.terminal) return;
    if (repairs.scope === 'unit') {
      const unit = run.unit(repairs.targetId);
      if (unit === undefined || unit.status !== 'fixing') return;
      const fixed = run.contract.units.filter((candidate) => candidate.groupId === groupId);
      const runtime = run.runtime(unit);
      if (repairs.conflict !== undefined && run.contract.worktreePath !== undefined) {
        // The unit's own branch must now be in the work's branch: a repair that passed without it would lose that step's change.
        if (!(await conflictBranchIsIn(run.contract.worktreePath, repairs.conflict))) {
          run.control.fail('other', `the change of step "${unit.title || unit.id}" to ${repairs.conflict.files.join(', ')} did not reach the work after its conflict was repaired, so it is kept on its own branch ${repairs.conflict.branch}`);
          return;
        }
        // Its branch is in: the step's held merge is settled and its kept tree removed.
        await run.engine?.retryItemIntegration(unit.id);
        // Its change to the conflicting files was dropped (the other side was kept): it ends on the check it passed
        // before the conflict, said as dropped; it is not checked again or nudged for a change that is not there.
        if (unit.dropped !== undefined) {
          // A step being fixed reaches passed through checking; nothing is checked here.
          if (!run.tryMoveUnit(unit, 'checking') || !run.tryMoveUnit(unit, 'passed')) return;
          if (run.runtime(unit).hold !== null) run.releaseHold(unit);
          else run.settle(unit, 'completed');
          run.decide('checked', unit.id, unit.dropped);
          context.groups().unitPassed(run, unit);
          return;
        }
      }
      // The re-check reads the unit's own files and those its fixes changed, nothing a sibling did.
      runtime.evidencePaths = new Set([...unit.touchedPaths, ...fixed.flatMap((candidate) => candidate.touchedPaths)]);
      const record = unit.activeAgentId === undefined ? null : context.getStatus(unit.activeAgentId);
      const own = record?.fullOutput ?? unit.answer ?? runtime.lastAssistantText;
      const output = [own, `Planned fix ${group.id}:`, ...fixed.map((candidate) => `- ${candidate.id} "${candidate.title}": ${candidate.answer?.trim() || '(no answer recorded)'}`)].join('\n');
      await context.checks().runCheck(run, unit, 'fix-passed', output);
      return;
    }
    if (repairs.scope === 'group') {
      await escalations.rejudgeGroup(run, repairs.targetId);
      return;
    }
    await escalations.rejudgeDeliverable(run);
  }

  async function resumeNative(run: ContractRun): Promise<void> {
    const contract = run.contract;
    // A target the owner was asked about waits for the reply; every other
    // target whose repair round was interrupted before its fix was scheduled is planned again.
    // Native contracts never wait on an owner reply.
    const asked = new Set(contract.nativeSource !== undefined ? [] : contract.escalations.filter(item => item.resolvedAt === undefined).map(item => item.targetId));
    // A changed acceptance policy requires a real check of the retained result,
    // rather than asking workers to repair a rejection made under old questions.
    // Active or already scheduled repairs keep their existing identities.
    if (contract.status === 'fixing' && contract.units.length > 0 && contract.units.every(unit => unit.status === 'passed')
      && contract.groups.length > 0 && contract.groups.every(group => group.status === 'passed')
      && changedFinalAcceptancePolicy(contract, config().acceptanceStakes)) {
      run.decide('resumed', contract.id, 'Final acceptance policy changed or was not recorded; recheck the retained answer and original requirements before planning any repair. No prior rejection becomes approval.');
      await escalations.rejudgeDeliverable(run);
      return;
    }
    const targets: { scope: 'unit' | 'group' | 'deliverable'; targetId: string; round: number }[] = [
      ...contract.units.filter(unit => unit.status === 'fixing' && unit.fixRounds > 0).map(unit => ({ scope: 'unit' as const, targetId: unit.id, round: unit.fixRounds })),
      ...contract.groups.filter(group => group.status === 'fixing' && group.fixRounds > 0).map(group => ({ scope: 'group' as const, targetId: group.id, round: group.fixRounds })),
      ...(contract.status === 'fixing' && contract.fixRounds > 0 ? [{ scope: 'deliverable' as const, targetId: contract.id, round: contract.fixRounds }] : []),
    ];
    for (const target of targets) {
      if (run.terminal) return;
      if (asked.has(target.targetId) || hasScheduledFix(contract, target.targetId, target.round)) continue;
      if (target.scope === 'unit') { const unit = run.unit(target.targetId); if (unit !== undefined) await planFix(run, unitBrief(run, unit), target.round); }
      else {
        const group = target.scope === 'group' ? run.group(target.targetId) : undefined;
        const criteria = group?.criteria ?? contract.criteria;
        const check = (group?.checks ?? contract.checks).at(-1);
        const review = target.scope === 'deliverable' ? contract.decisions.findLast(decision => decision.targetId === `${contract.id}.final-answer-review`) : undefined;
        const output = target.scope === 'deliverable' ? renderContractAnswer(contract)
          : contract.units.filter(unit => unit.groupId === target.targetId).map(unit => unit.answer ?? unit.lastOutput ?? '').join('\n\n');
        const finding: TargetFinding = { unmet: criteria.filter(c => c.disposition === 'judged' && c.status === 'unmet').map(c => c.id),
          unshown: criteria.filter(c => c.disposition === 'judged' && (c.status === 'unshown' || c.status === 'unread')).map(c => c.id),
          gates: check?.gates ?? [], output: review ? `${output}\n\nNative final-answer review findings (not approval):\n${decisionReceiptText(review)}` : output,
          decisionIds: check?.decisionIds ?? [] };
        await planFix(run, targetBrief(run, target.scope, target.targetId, finding), target.round);
      }
    }
  }

  return {
    resumeNative: run => guarded(run, 'interrupted correction could not resume', () => resumeNative(run)),
    unitStalled: (run, unitId, check) => guarded(run, `unit ${unitId}'s stall could not be routed`, () => unitStalled(run, unitId, check)),
    unitMergeConflict: (run, unitId, files) => guarded(run, `unit ${unitId}'s merge conflict could not be routed`, () => unitMergeConflict(run, unitId, files)),
    groupFailed: (run, groupId, finding) => guarded(run, `group ${groupId}'s failed check could not be routed`, () => groupFailed(run, groupId, finding)),
    deliverableFailed: (run, finding) => guarded(run, "the deliverable's failed check could not be routed", () => deliverableFailed(run, finding)),
    fixGroupPassed: (run, groupId) => guarded(run, `fix group ${groupId}'s target could not be checked again`, () => fixGroupPassed(run, groupId)),
    publicationPaused,
    ownerAcceptance,
  };

  function ownerAcceptance(run: ContractRun, input: OwnerAcceptanceInput): string {
    const open = run.contract.escalations.find(item => item.resolvedAt === undefined && isOwnerAcceptance(item));
    if (open !== undefined) return open.id;
    const escalation = escalations.raise(run, {
      scope: 'deliverable',
      targetId: run.id,
      reason: 'unsettled',
      unmetCriterionIds: [],
      decisionIds: [],
      question: buildOwnerAcceptanceQuestion(run.contract, input),
      retryOrCancel: true,
    });
    // The caller saves the question's binding and writes the checkpoint once. The question is asked in every mode as
    // released, so the work waits for the owner's answer and its line says so.
    if (escalation.resolvedAt === undefined) run.contract.statusLine = 'The work finished; no decision model is in use, so its result waits for you to accept it or stop the work.';
    return escalation.id;
  }

  function publicationPaused(run: ContractRun, input: PublicationPauseInput): void {
    if (run.terminal || run.contract.escalations.some(isPublicationPause)) return;
    escalations.raise(run, {
      scope: 'deliverable',
      targetId: run.id,
      reason: 'owner-decision-needed',
      unmetCriterionIds: [],
      decisionIds: [],
      question: buildPublicationPauseQuestion(run.contract, input),
      retryOrCancel: true,
    });
    // The work may have ended while the question was raised: its end line says what failed and what is kept where.
    if (run.terminal) { context.checkpoint?.(run); return; }
    const what = `The work's result passed its checks but could not be put in the project (${input.note})${input.branch === undefined ? '' : `; it is kept on branch ${input.branch}`}.`;
    // Put to the owner in every mode (contract/escalation.ts `asksOwner`).
    run.contract.statusLine = `${what} Clear what blocks it, then put it in again or stop the work.`;
    context.checkpoint?.(run);
  }
}

/** Fails an invalid correction step; temporary reading failures recover at their exact call sites. */
export async function guarded(run: ContractRun, what: string, step: () => Promise<void>): Promise<void> {
  try {
    await step();
  } catch (error) {
    if (run.terminal || isAbortError(error, run.abort.signal)) return;
    const failure = failureFromError(error);
    run.control.fail(failure.kind, `${what}: ${failure.reason}`);
  }
}
