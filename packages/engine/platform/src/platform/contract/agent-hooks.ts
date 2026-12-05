import { isDeepStrictEqual as sameUnitCheckEvidence } from 'node:util';
import { isClassicOperation } from '../runtime/decision-policy.js';
import { judgedOrNot } from './judged-or-not.js';
import { selectBaselineExecutionRoot } from './tree-baseline.js';
import { nativeContractActionSource, nativeContractPort } from './native-decisions.js';
import { captureJudgmentPort, judgmentPort, type JudgmentPortCapture } from '@goodvibes/engine/errors';
import { selectSourceCitationEvidence } from './source-citation-selection.js';
import { getContractActionSource } from '../tools/agent/contract-binding.js';
import { assertOwnedContractSource } from './owned-source.js';
import { hashState } from '@goodvibes/judgment';
import { judgeState } from './evidence.js';
import { captureUnitCheckEvidence, createUnitCheckEvidenceCache, type UnitCheckEvidence } from './unit-check-evidence.js';
import { nativeRecordedCheck } from './check.js';
import { gateEventSummary } from './gates.js';
import type { AutonomousToolSource } from '../permissions/autonomous.js';
import { nativeContractSourceForAdmission } from './native-source.js';
import { conflictResolvedBy, finishConflictMerge, readConflictStanding, type MergeConflictRepair } from './conflict-repair.js';
/**
 * The seams the sub-agent loop (`runAgentTask`, agents/orchestrator-runner.ts)
 * calls for a contract-bound agent (docs/design/contract-runner.md section
 * 4.1), and the runner's side of them: the nudge loop (sections 4.2 to 4.7).
 *
 * The runner installs one implementation through `AgentOrchestrator`'s tool
 * dependencies; the loop calls it only for an agent whose record carries a
 * `contractUnitId`, so every other agent runs exactly as before.
 *
 * - A turn that wrote, edited or ran a command starts a mid-run check (when
 *   `contract.midRunChecks` is on). At most one check per unit is in flight: a
 *   turn end during a check asks for one more check after it.
 * - When the agent would complete, it is held. A completion check supersedes a
 *   mid-run check still in flight (that result is discarded) and runs with
 *   full evidence. The hold releases only on a pass; any other finding goes
 *   back to the agent as a nudge and it keeps working.
 * - A nudge reaches a held agent through its hold, a running agent through the
 *   message bus as a steer, and a stopped agent by waking it.
 * - Session mode (design 6.6): the session's own turn does the unit's work.
 *   The core turn loop binds its turn to the unit (`sessionTurn`), reports
 *   tool turns and holds at completion exactly as a sub-agent does, and takes
 *   mid-run nudges at its next model call (`takeSessionNudge`). No sub-agent
 *   is spawned.
 *
 * Nothing here judges: the readings come from check.ts, and the mapping from
 * readings to outcomes is code there and in progress.ts.
 */
import type { AgentMessageBus } from '../agents/message-bus.js';
import type { AgentRecord } from '../tools/agent/index.js';
import type { RuntimeEventBus } from '../runtime/events/index.js';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';
import { applySeverities, applyUnitCheck, checkSettings, emptyJudgmentUsage, readUnmetSeverities, runUnitCheck, unitMustWrite, type DecidedCheck, type UnitCheckOutcome } from './check.js';
import type { ContractConfigReader } from './config.js';
import { parseUnitCompletionReport } from './claims.js';
import { collectUnitEvidence, commandReceiptsFromTurns, foldTurnReads, foldWrittenPaths, headAndTail, mergeCommandReceipts, mergeSourceReads, sourceReadsFromFolded, OUTPUT_CAP_CHARS, type ContractTurnRecord, type FoldedReads } from './evidence.js';
import { createNudge, dispatchNudge, type NudgeTargetState } from './nudge.js';
import { engineItem, takeBaseline } from './group-runner.js';
import { describeStall } from './progress.js';
import { failureFromError, isAbortError, type ContractRun, type InFlightCheck, type UnitRuntime } from './run-context.js';
import { isTerminalUnitStatus, type CheckTrigger, type ContractFailureKind, type ContractUnit } from './types.js';
import { addJudgmentUsage } from './usage.js';
import type { UnitActivity } from './unit-activity.js';
import type { OwnerEvidenceReader } from './owner-evidence.js';

/**
 * What the completion hold returns. `release` lets the agent complete;
 * `continue` keeps its loop open and adds `message` (the nudge text, verbatim)
 * as the next user turn, and the loop reports `nudgeId` consumed once the
 * following model call succeeds.
 */
export type ContractHoldOutcome =
  | { readonly kind: 'release' }
  | { readonly kind: 'continue'; readonly message: string; readonly nudgeId: string };

export interface ContractAgentHooks {
  /**
   * After a turn's tool calls ran and their results joined the conversation.
   * Never awaited by the loop, and a throw is logged, not propagated.
   */
  onTurnEnd(record: AgentRecord, turn: ContractTurnRecord): void;
  /** When the agent would complete. The loop awaits it before finishing. */
  holdCompletion(record: AgentRecord, candidateOutput?: string): Promise<ContractHoldOutcome>;
}

/** The hooks the core turn loop calls: the agent hooks, and binding a session's turn to a session-mode unit (design 6.6). */
export interface ContractSessionHooks extends ContractAgentHooks {
  /** Read the original request/ordered source criteria from the live native owner. */
  actionSource?(record: AgentRecord): AutonomousToolSource | null;
  /**
   * Session mode: binds a session's turn to the session-mode unit waiting for
   * work in that session, and returns the turn's stand-in record (its id is the
   * turn id). Null when no session-mode unit waits in the session.
   */
  sessionTurn(sessionId: string, turnId: string, except?: ReadonlySet<string>): AgentRecord | null;
  /** Session mode: the oldest mid-run nudge waiting for the turn, taken once. */
  takeSessionNudge(record: AgentRecord): { readonly message: string; readonly nudgeId: string } | null;
  /** Session mode: a taken nudge whose request was never dispatched goes back to the front of the queue for the next turn. */
  returnSessionNudge?(record: AgentRecord, nudge: { readonly message: string; readonly nudgeId: string }): void;
}

// ── The runner's side ─────────────────────────────────────────────────────────

/** The tools whose use makes a turn worth a mid-run check (design 4.2). */
export const CHANGING_TOOLS: ReadonlySet<string> = new Set(['write', 'edit', 'exec']);

/** What the correction and completion steps (R.6) are asked to do; the runner calls them when a check needs more than a nudge. */
export interface UnitCheckEscalations {
  /** The unit stalled (4.8): route it to a planned fix, a fresh agent or the owner (5.1). Its hold stays until correction takes over. */
  unitStalled(run: ContractRun, unitId: string, check: DecidedCheck): Promise<void>;
  /** Unsettled readings reached `contract.evidenceNudgeLimit` (4.6): ask the owner to confirm (6.3). */
  unitAwaitsOwner(run: ContractRun, unitId: string, check: DecidedCheck): Promise<void>;
  /**
   * The step that resolves a conflicting merge ended its turn with conflict markers left in `files`: the owner is asked
   * once which change to keep, or to stop. The step stays held; it is not nudged again.
   */
  conflictUnresolved(run: ContractRun, unitId: string, files: readonly string[]): Promise<void>;
}

export interface UnitCheckLoopDeps {
  readonly readOwnerEvidence?: OwnerEvidenceReader | undefined;
  /** Persist actual tool observations independently of acceptance checks. */
  readonly checkpoint?: ((run: ContractRun) => void) | undefined;
  /** Persist late severity/usage updates before releasing this owned task. */
  readonly checkpointSeverity?: ((run: ContractRun) => void) | undefined;
  readonly findRun: (contractId: string) => ContractRun | undefined;
  readonly agentManager: {
    getStatus(agentId: string): AgentRecord | null;
    wakeWithSteer(agentId: string, steer: string, options?: { readonly allowCompleted?: boolean }): { readonly woke: boolean; readonly reason: string };
  };
  readonly messageBus: Pick<AgentMessageBus, 'send'>;
  readonly configManager: ContractConfigReader;
  readonly runtimeBus: RuntimeEventBus;
  readonly activity: UnitActivity;
  readonly escalations: UnitCheckEscalations;
  readonly failContract: (run: ContractRun, kind: ContractFailureKind, reason: string) => void;
  /** A unit reached passed (or held-merge): the group may be done. */
  readonly unitPassed: (run: ContractRun, unit: ContractUnit) => void;
  /** Gives the unit a fresh agent with its brief, "Previous checks" and `firstTurn` after them. */
  readonly respawnUnit: (run: ContractRun, unit: ContractUnit, reason: string, firstTurn: string) => void;
  /** Session mode: the session-mode contract and its unit waiting for work in `sessionId`. */
  readonly sessionUnit: (sessionId: string, except?: ReadonlySet<string>) => { readonly run: ContractRun; readonly unit: ContractUnit } | null;
}

export interface UnitCheckLoop {
  readonly hooks: ContractSessionHooks;
  /** Runs one check of a unit now; `output`, when given, is what the check reads as the unit's output (a re-check after a planned fix). */
  runCheck(run: ContractRun, unit: ContractUnit, trigger: CheckTrigger, output?: string): Promise<void>;
  /** Marks a check in flight as superseded and stops it. */
  supersede(runtime: UnitRuntime): void;
  /** Passes a unit whose every criterion reads met (a check's pass, or the owner confirming unshown readings). */
  passUnit(run: ContractRun, unit: ContractUnit, output: string, action: string): void;
}

/** Statuses in which a unit's agent is working and a mid-run check may start. */
const WORKING: ReadonlySet<ContractUnit['status']> = new Set(['running', 'nudged']);

export function createUnitCheckLoop(deps: UnitCheckLoopDeps): UnitCheckLoop {
  const refusalEvidence = createUnitCheckEvidenceCache();
  function locate(record: AgentRecord): { readonly run: ContractRun; readonly unit: ContractUnit; readonly runtime: UnitRuntime } | null {
    if (record.contractId === undefined || record.contractUnitId === undefined) return null;
    const run = deps.findRun(record.contractId);
    if (run === undefined || run.terminal) return null;
    const unit = run.unit(record.contractUnitId);
    if (unit === undefined || unit.activeAgentId !== record.id) return null;
    return { run, unit, runtime: run.runtime(unit) };
  }

  function judgmentBudgetExhausted(run: ContractRun): boolean {
    const budget = run.env.config().judgmentCallBudget;
    return budget > 0 && run.contract.judgmentUsage.calls >= budget;
  }

  function supersede(runtime: UnitRuntime): void {
    const check = runtime.check;
    if (check === null) return;
    check.superseded = true;
    check.abort.abort();
    runtime.check = null;
    runtime.recheckPending = false;
  }

  function onTurnEnd(record: AgentRecord, turn: ContractTurnRecord): void {
    const found = locate(record);
    if (found === null) return;
    const { run, unit, runtime } = found;
    // Fold the turn into the unit's evidence now; the raw turn is dropped.
    const turnReads: FoldedReads = new Map();
    foldTurnReads(turnReads, turn);
    for (const [path, rows] of turnReads) {
      const kept = runtime.reads.get(path);
      if (kept === undefined) runtime.reads.set(path, new Map(rows));
      else for (const [line, row] of rows) kept.set(line, row);
    }
    foldWrittenPaths(runtime.writtenPaths, turn);
    if (turn.assistantText.trim().length > 0) runtime.lastAssistantText = turn.assistantText;
    let observed = false;
    const commands = commandReceiptsFromTurns(record.id, [turn]);
    if (commands.length > 0) {
      unit.commandEvidence = mergeCommandReceipts(unit.commandEvidence ?? [], commands);
      observed = true;
    }
    if (!unitMustWrite(run.contract, unit)) {
      const reads = sourceReadsFromFolded(turnReads, unit.files, runtime.lastAssistantText || unit.lastOutput || '');
      if (reads.length > 0) {
        unit.readEvidence = mergeSourceReads(unit.readEvidence ?? [], reads);
        observed = true;
      }
    }
    if (observed) deps.checkpoint?.(run);
    deps.activity.touch(record.id);
    if (!turn.toolCalls.some((call) => CHANGING_TOOLS.has(call.name))) return;
    if (!run.env.config().midRunChecks || !WORKING.has(unit.status)) return;
    if (judgmentBudgetExhausted(run)) return;
    // A mid-run check cannot pass or fail the unit; what it exists to catch is
    // a criterion an earlier check read as met that this turn broke. Until one
    // was met nothing can regress, so the turn costs no judgment request and
    // the completion check reads the work once it is offered.
    if (!unit.criteria.some((criterion) => criterion.disposition === 'judged' && criterion.status === 'met')) return;
    if (runtime.check !== null) {
      runtime.recheckPending = true;
      return;
    }
    void runCheck(run, unit, 'turn-end');
  }

  function holdCompletion(record: AgentRecord, candidateOutput?: string): Promise<ContractHoldOutcome> {
    const found = locate(record);
    if (found === null) return Promise.resolve({ kind: 'release' });
    const { run, unit, runtime } = found;
    if (!WORKING.has(unit.status) && unit.status !== 'checking') return Promise.resolve({ kind: 'release' });
    supersede(runtime);
    return new Promise<ContractHoldOutcome>((resolve) => {
      runtime.hold = {
        agentId: record.id,
        resolve: (outcome) => {
          // A session turn released at its completion point ends; the next turn binds again.
          if (outcome.kind === 'release' && runtime.session !== null) runtime.session.active = false;
          resolve(outcome);
        },
      };
      run.moveUnit(unit, 'held');
      const conflict = conflictResolvedBy(run.group(unit.groupId), unit.id);
      if (conflict === undefined) { void runCheck(run, unit, 'completion', candidateOutput); return; }
      void run.work.run('conflict repair', () => settleConflictThenCheck(run, unit, runtime.cwd, conflict, candidateOutput)).catch((error: unknown) => { abandonCheck(run, unit, 'completion', error); });
    });
  }

  /**
   * The turn of the step that resolves a conflicting merge ended: the host reads its tree. Resolved (no conflict marker
   * left), the host concludes the merge and the step is checked as any other. Not resolved, the owner is asked once and
   * the step stays held: it is not nudged again, and nothing comes back to it on a clock.
   */
  async function settleConflictThenCheck(run: ContractRun, unit: ContractUnit, cwd: string, conflict: MergeConflictRepair, candidateOutput?: string): Promise<void> {
    const standing = await readConflictStanding(cwd, conflict);
    logger.info('contract runner: the conflict repair step ended its turn', { contractId: run.id, unitId: unit.id, standing: standing.kind, branch: conflict.branch });
    if (run.terminal || unit.status !== 'held') return;
    if (standing.kind === 'unresolved') {
      run.decide('stalled', unit.id, `its turn ended with the two changes to ${standing.files.join(', ')} not combined: the owner is asked which to keep`);
      await deps.escalations.conflictUnresolved(run, unit.id, standing.files);
      return;
    }
    if (standing.kind === 'resolved') {
      await finishConflictMerge(cwd, conflict);
      run.decide('checked', unit.id, `the two changes to ${conflict.files.join(', ')} are combined; the host finished the merge of ${conflict.branch}`);
    }
    await runCheck(run, unit, 'completion', candidateOutput);
  }

  /** Where the unit's agent is, for delivering a nudge (4.7). A session turn that ended takes its next nudge at the next completion check. */
  function targetState(unit: ContractUnit, runtime: UnitRuntime): NudgeTargetState | 'stopped' {
    if (runtime.hold !== null) return 'held';
    if (runtime.session !== null) return runtime.session.active && runtime.session.record.id === unit.activeAgentId ? 'running' : 'stopped';
    // The agent ran before a restart: no loop of it runs here, whatever a restored record says (design 7.2).
    if (runtime.agentLost) return 'gone';
    const record = unit.activeAgentId === undefined ? null : deps.agentManager.getStatus(unit.activeAgentId);
    if (record === null) return 'gone';
    if (record.status === 'running' || record.status === 'pending') return 'running';
    if (record.status === 'failed') return 'failed';
    if (record.status === 'completed') return 'completed';
    return 'stopped';
  }

  /**
   * Runs a check and never rejects: callers start it detached (`void`), so a
   * throw after the judgment (a refused move, an event listener, a missing
   * nudge text) would otherwise be an unhandled rejection, with the unit held
   * and its agent waiting on a hold nobody resolves.
   */
  function runCheck(run: ContractRun, unit: ContractUnit, trigger: CheckTrigger, given?: string): Promise<void> {
    if (run.terminal) return Promise.resolve();
    return run.work.run('check unit', () => checkUnit(run, unit, trigger, given)).catch((error: unknown) => { abandonCheck(run, unit, trigger, error); });
  }

  /** A check threw outside its guarded block: say so, fail the contract with the reason, and never leave the agent on its hold. */
  function abandonCheck(run: ContractRun, unit: ContractUnit, trigger: CheckTrigger, error: unknown): void {
    if (run.terminal) return;
    logger.error('contract runner: a unit check stopped unexpectedly', { contractId: run.id, unitId: unit.id, trigger, error: summarizeError(error) });
    try {
      const failure = failureFromError(error);
      deps.failContract(run, failure.kind, `the check of unit ${unit.id} stopped unexpectedly: ${failure.reason}`);
    } catch (failError) {
      logger.error('contract runner: the contract could not be failed after a unit check stopped', { contractId: run.id, unitId: unit.id, error: summarizeError(failError) });
    } finally {
      // Failing the contract releases every hold; this covers the contract already being past that.
      run.releaseHold(unit);
    }
  }

  /** A check that ended without a result frees the unit's check slot, or later mid-run checks only queue behind it. */
  function retire(runtime: UnitRuntime, check: InFlightCheck): void {
    if (runtime.check === check) runtime.check = null;
  }

  async function checkUnit(run: ContractRun, unit: ContractUnit, trigger: CheckTrigger, given?: string): Promise<void> {
    const runtime = run.runtime(unit);
    const config = run.env.config();
    if (trigger === 'turn-end' && judgmentBudgetExhausted(run)) return;
    // A check asked for after the unit moved on (passed, ended, or taken by correction) has nothing to check.
    if (unit.status !== 'held' && !run.tryMoveUnit(unit, 'checking')) return;
    const check: InFlightCheck = { trigger, abort: new AbortController(), superseded: false };
    runtime.check = check;
    const signal = AbortSignal.any([runtime.abort.signal, check.abort.signal, run.abort.signal]);
    const evidenceOwner = { run, unit, runtime, runSignal: run.abort.signal, unitSignal: runtime.abort.signal,
      active: () => !run.terminal && !isTerminalUnitStatus(unit.status) && run.runtime(unit) === runtime };
    let comparedEvidence: UnitCheckEvidence | undefined;
    let evidenceAuthority: JudgmentPortCapture | undefined;
    let outcome: UnitCheckOutcome;
    let reusedNativeEvidence = false;
    let output: string;
    try {
      const record = runtime.session?.record ?? (unit.activeAgentId === undefined ? null : deps.agentManager.getStatus(unit.activeAgentId));
      output = given ?? (trigger === 'turn-end' ? runtime.lastAssistantText : (record?.fullOutput ?? (runtime.lastAssistantText || unit.lastOutput || '')));
      // The agent's final report outlives its record only on the unit: a check after a restart reads it.
      // The report is stored whole with it: lastOutput is capped, so a long report is cut there.
      const read = parseUnitCompletionReport(output).report;
      if (trigger !== 'turn-end' && trigger !== 'resume' && output.trim().length > 0) {
        unit.lastOutput = headAndTail(output, OUTPUT_CAP_CHARS);
        if (read === null) delete unit.lastReport;
        else unit.lastReport = read;
      }
      let evidence = await collectUnitEvidence(run.contract, unit, trigger, {
        ownerEvidence: deps.readOwnerEvidence?.(run.contract, output),
        output,
        // A check after a restart reads the report stored on the unit (design 7.2), not the capped output.
        report: trigger === 'resume' ? (unit.lastReport ?? null) : read,
        mustWrite: unitMustWrite(run.contract, unit),
        reads: runtime.reads,
        writtenPaths: runtime.writtenPaths,
        cwd: runtime.cwd,
        configManager: deps.configManager,
        runtimeBus: deps.runtimeBus,
        paths: runtime.evidencePaths,
        signal,
      });
      if (check.superseded || signal.aborted) { retire(runtime, check); return; }
      if (!unitMustWrite(run.contract, unit)) unit.readEvidence = structuredClone(evidence.sourceReads ?? []);
      // With no decision model in use, or one that cannot read them, every cited read stays whole.
      const whole = evidence;
      const selection = await judgedOrNot('contract.check.source-citation-purpose',
        () => selectSourceCitationEvidence(unit, whole, nativeContractPort(run.contract, run.env.native, judgmentPort('contract.check.source-citation-purpose'), signal), signal),
        () => ({ evidence: whole, usage: emptyJudgmentUsage() }));
      if (check.superseded || signal.aborted) { retire(runtime, check); return; }
      addJudgmentUsage(run.contract.judgmentUsage, selection.usage);
      evidence = selection.evidence;
      const settings = checkSettings(config);
      // A held native refusal binds a decision model's reading; with none in use there is nothing to hold.
      if (run.contract.nativeSource !== undefined && !isClassicOperation()) {
        comparedEvidence = captureUnitCheckEvidence({ contract: run.contract, unit, trigger, evidence, settings });
        evidenceAuthority = captureJudgmentPort('contract.check.unit-judge', { signal: run.abort.signal });
      }
      const prior = unit.checks.at(-1);
      if (run.contract.nativeSource !== undefined && prior !== undefined && prior.result !== 'pass'
        && (prior.problems?.includes('unshown') || prior.goal.verdict === 'unshown' || unit.criteria.some(criterion => criterion.status === 'unshown'))
        && comparedEvidence !== undefined && evidenceAuthority !== undefined
        && (refusalEvidence.matches(evidenceOwner, prior, comparedEvidence, evidenceAuthority)
          // After the original process releases its private evidence, an actual
          // saved native refusal has only its recorded one-way binding. Verify
          // that specific candidate once; do not resample an unchanged refusal.
          || !refusalEvidence.hasOriginal(evidenceOwner, prior) && typeof prior.evidenceDigest === 'string' && /^[a-f0-9]{64}$/.test(prior.evidenceDigest)
            && refusalEvidence.matchesSaved(evidenceOwner, prior, comparedEvidence, evidenceAuthority,
              () => prior.evidenceDigest === hashState(judgeState(unit, evidence))))) {
        // Only the exact active owner's recorded uncertainty can be reused.
        // A saved unchanged hold stays a hold; it never grants execution.
        outcome = nativeRecordedCheck(unit, { ...prior, result: 'native-decision' }); reusedNativeEvidence = true;
      } else {
        outcome = await runUnitCheck({ native: { contract: run.contract, services: run.env.native }, contract: run.contract, unit, trigger, evidence, settings, now: run.env.now(), signal });
        if (comparedEvidence !== undefined && evidenceAuthority !== undefined) {
          try {
            evidenceAuthority.assertCurrent();
            const current = captureUnitCheckEvidence({ contract: run.contract, unit, trigger, evidence, settings });
            if (!sameUnitCheckEvidence(comparedEvidence, current)) comparedEvidence = undefined;
          } catch {
            // Cache retirement cannot change the completed native check. A
            // later check must obtain a new current model observation.
            comparedEvidence = undefined;
          }
        }
      }
    } catch (error) {
      if (runtime.check === check) runtime.check = null;
      if (check.superseded || isAbortError(error, signal) || run.terminal) return;
      const failure = failureFromError(error);
      // A decision the model could not make is decided in code (runUnitCheck);
      // what reaches here is the check itself failing (its evidence could not
      // be collected). The failed contract retains its output and files.
      deps.failContract(run, failure.kind, `the check of unit ${unit.id} could not run: ${failure.reason}`);
      return;
    }
    if (runtime.check === check) runtime.check = null;
    addJudgmentUsage(run.contract.judgmentUsage, outcome.usage);
    if (outcome.discarded) return;
    if (check.superseded || run.terminal || isTerminalUnitStatus(unit.status)) {
      outcome.recordAction(check.superseded ? 'discarded: superseded by the completion check' : 'discarded: the unit already ended');
      return;
    }
    if (outcome.check.result === 'nudge' && outcome.check.trigger !== 'turn-end' && judgmentBudgetExhausted(run)) {
      const budget = run.env.config().judgmentCallBudget;
      outcome = {
        ...outcome,
        check: { ...outcome.check, result: 'stall' },
        stall: { kind: 'judgment-budget', calls: run.contract.judgmentUsage.calls, budget },
      };
    }
    if (!reusedNativeEvidence) record(run, unit, outcome);
    if (comparedEvidence !== undefined && evidenceAuthority !== undefined && outcome.check.result !== 'pass'
      && (outcome.check.problems?.includes('unshown') || outcome.check.goal.verdict === 'unshown' || unit.criteria.some(criterion => criterion.status === 'unshown'))) {
      refusalEvidence.remember(evidenceOwner, reusedNativeEvidence ? unit.checks.at(-1)! : outcome.check, comparedEvidence, evidenceAuthority);
    } else if (!reusedNativeEvidence) refusalEvidence.forget(runtime);
    await act(run, unit, runtime, outcome, output);
    if (runtime.recheckPending && runtime.check === null && WORKING.has(unit.status) && !judgmentBudgetExhausted(run)) {
      runtime.recheckPending = false;
      void runCheck(run, unit, 'turn-end');
    }
  }

  /** Applies a decided check to the tree and reports it. */
  function record(run: ContractRun, unit: ContractUnit, outcome: DecidedCheck): void {
    const { check } = outcome;
    applyUnitCheck(unit, outcome);
    for (const regression of outcome.regressions) {
      run.decide('regressed', regression.criterionId, `met at ${regression.metAtCheckId}, unmet at ${check.id}`, check.decisionIds);
      run.emit({ type: 'CONTRACT_CRITERION_REGRESSED', contractId: run.id, unitId: unit.id, criterionId: regression.criterionId, metAtCheckId: regression.metAtCheckId, checkId: check.id });
    }
    run.decide('checked', unit.id, `check ${check.id} (${check.trigger}): ${check.result}`, check.decisionIds);
    run.emit({
      type: 'CONTRACT_CHECKED',
      contractId: run.id,
      scope: 'unit',
      targetId: unit.id,
      checkId: check.id,
      trigger: check.trigger,
      result: check.result,
      criteria: [...outcome.readings].map(([criterionId, reading]) => ({ criterionId, verdict: reading.verdict, probabilityUnmet: reading.probabilityUnmet, outcome: reading.outcome })),
      goal: { verdict: check.goal.verdict, outcome: check.goal.outcome },
      quality: Object.entries(check.quality).map(([item, reading]) => ({ item: item as keyof typeof check.quality, verdict: reading.verdict, outcome: reading.outcome })),
      gates: (check.gates ?? []).map(gateEventSummary),
      ...(check.claims === undefined ? {} : { claims: check.claims.kind }),
      decisionIds: check.decisionIds,
    });
  }

  async function act(run: ContractRun, unit: ContractUnit, runtime: UnitRuntime, outcome: DecidedCheck, output: string): Promise<void> {
    const { check } = outcome;
    if (check.result === 'recorded') {
      if (unit.status === 'checking') run.moveUnit(unit, 'running');
      outcome.recordAction('recorded');
      return;
    }
    if (check.result === 'nudge' && ownAgentClosed(run, unit)) {
      // The unit's work merged for a planned fix and its item closed: no agent
      // of its own can take a nudge, so correction takes the problems (5.2).
      run.decide('stalled', unit.id, `check ${check.id} did not pass and the unit's own agent can no longer work on it`, check.decisionIds);
      await routeToCorrection(run, unit, outcome);
      return;
    }
    if (check.result === 'nudge') {
      deliver(run, unit, runtime, outcome);
      return;
    }
    if (check.result === 'pass') {
      outcome.recordAction('passed');
      passUnit(run, unit, output);
      return;
    }
    if (check.result === 'stall' && check.trigger === 'turn-end') {
      // The agent is still working and this check no longer holds the unit's
      // check slot, so routing it to correction now would race the agent's own
      // completion check. That check reads the same history and routes the stall.
      if (unit.status === 'checking') run.moveUnit(unit, 'running');
      outcome.recordAction('recorded: a stall seen mid-run is routed at the completion check');
      return;
    }
    if (check.result === 'stall') {
      run.decide('stalled', unit.id, describeStall(outcome.stall!), check.decisionIds);
      await routeToCorrection(run, unit, outcome);
      return;
    }
    try {
      await deps.escalations.unitAwaitsOwner(run, unit.id, outcome);
    } catch (error) {
      if (run.terminal) return;
      const failure = failureFromError(error);
      deps.failContract(run, failure.kind, `unit ${unit.id} could not be routed after check ${check.id}: ${failure.reason}`);
    }
  }

  async function routeToCorrection(run: ContractRun, unit: ContractUnit, outcome: DecidedCheck): Promise<void> {
    try {
      await deps.escalations.unitStalled(run, unit.id, outcome);
    } catch (error) {
      if (run.terminal) return;
      const failure = failureFromError(error);
      deps.failContract(run, failure.kind, `unit ${unit.id} could not be routed after check ${outcome.check.id}: ${failure.reason}`);
    }
  }

  /** The unit's own work item already closed (worktree mode, its work merged for a planned fix): no agent of its own can work on it. */
  function ownAgentClosed(run: ContractRun, unit: ContractUnit): boolean {
    if (run.contract.isolation !== 'worktree' || run.contract.sessionMode === true) return false;
    const item = engineItem(run, unit.id);
    return item !== undefined && (item.state === 'passed' || item.state === 'failed');
  }

  /**
   * Whether a passing unit still waits for its branch to merge into the
   * contract branch: worktree mode, unless its item already integrated (a
   * unit whose work merged, or conflicted, before a planned fix).
   */
  function awaitsMerge(run: ContractRun, unit: ContractUnit): boolean {
    if (run.contract.isolation !== 'worktree' || run.contract.sessionMode === true) return false;
    const item = engineItem(run, unit.id);
    return item?.mergeState !== 'merged' && item?.mergeState !== 'conflict';
  }

  function passUnit(run: ContractRun, unit: ContractUnit, output: string, action?: string): void {
    const runtime = run.runtime(unit);
    // A pass read after correction or the owner took the unit is not applied: they decide it now.
    if (!run.tryMoveUnit(unit, awaitsMerge(run, unit) ? 'held-merge' : 'passed')) return;
    unit.answer = output;
    if (action !== undefined) run.decide('checked', unit.id, action);
    if (runtime.hold !== null) {
      run.releaseHold(unit);
    } else {
      // The agent already stopped (a turn-budget stop whose work passes, or an
      // agent that completed without a hold): its phase settles now.
      run.settle(unit, 'completed');
    }
    deps.unitPassed(run, unit);
  }

  function deliver(run: ContractRun, unit: ContractUnit, runtime: UnitRuntime, outcome: DecidedCheck): void {
    const { check } = outcome;
    const found = outcome.nudge;
    if (found === undefined) throw new Error(`check ${check.id} decided a nudge without its text`);
    const state = targetState(unit, runtime);
    if (state === 'stopped' || (check.trigger === 'turn-end' && state !== 'running')) {
      if (runtime.session !== null && check.trigger !== 'turn-end') {
        // A session turn that ended: the next turn takes the work up and its completion check reads everything again.
        if (unit.status === 'checking') run.moveUnit(unit, 'running');
        outcome.recordAction('recorded: the session turn ended; the next turn is checked at its completion');
        return;
      }
      // A mid-run nudge for an agent that has since stopped: its next check (completion or failure) reads everything again.
      if (unit.status === 'checking') run.moveUnit(unit, 'running');
      outcome.recordAction('recorded: the agent stopped before a mid-run nudge could reach it');
      return;
    }
    const agentId = unit.activeAgentId!;
    if (!run.tryMoveUnit(unit, 'nudged')) {
      outcome.recordAction(`discarded: the unit is ${unit.status} and no longer takes a nudge from this check`);
      return;
    }
    const nudge = createNudge({
      unit,
      checkId: check.id,
      kinds: found.kinds,
      criterionIds: found.criterionIds,
      text: check.trigger === 'owner-amend'
        ? `${found.text}\n\nCurrent amended unit brief (continue this work with the criteria above):\n${unit.brief}`
        : found.text,
      delivery: state === 'held' ? 'hold' : state === 'running' ? 'bus' : 'wake',
      agentId,
      at: run.env.now(),
    });
    unit.nudges.push(nudge);
    run.decide('nudged', unit.id, `check ${check.id}: ${found.kinds.join(', ')} (${nudge.delivery})`, check.decisionIds);
    run.emit({ type: 'CONTRACT_NUDGED', contractId: run.id, unitId: unit.id, nudgeId: nudge.id, checkId: check.id, kinds: nudge.kinds, criterionIds: nudge.criterionIds, delivery: nudge.delivery, agentId });
    outcome.recordAction(`nudged (${nudge.delivery})`);
    if (runtime.session !== null && state === 'running') {
      // A live session turn: the turn loop adds the nudge before its next model call.
      runtime.session.queued.push({ message: nudge.text, nudgeId: nudge.id });
    } else if (state === 'gone') {
      deps.respawnUnit(run, unit, `the agent for unit ${unit.id} is gone; a fresh agent takes the nudge`, nudge.text);
    } else {
      const sent = dispatchNudge(nudge, state, { messageBus: deps.messageBus, agentManager: deps.agentManager, nudgeTtlMs: run.env.config().nudgeTtlMs });
      if (sent.kind === 'continue') run.releaseHold(unit, sent);
      else if (sent.kind === 'woke') run.decide('woke', unit.id, `woke ${agentId} from ${state} with nudge ${nudge.id}`, check.decisionIds);
      else if (sent.kind === 'undelivered') deps.respawnUnit(run, unit, `nudge ${nudge.id} could not reach ${agentId}: ${sent.reason}`, nudge.text);
    }
    if (outcome.unmetCriterionIds.length > 0) void run.work.run('read severities', () => readSeverities(run, unit, runtime, check.id, outcome.unmetCriterionIds));
  }

  /** Severity of the unmet criteria, read after the nudge went out so it never delays one. */
  async function readSeverities(run: ContractRun, unit: ContractUnit, runtime: UnitRuntime, checkId: string, criterionIds: readonly string[]): Promise<void> {
    const usage = emptyJudgmentUsage();
    try {
      const signal = AbortSignal.any([runtime.abort.signal, run.abort.signal]);
      const read = await readUnmetSeverities({ native: { contract: run.contract, services: run.env.native }, contract: run.contract, unit, criterionIds, signal, usage });
      if (run.terminal || isTerminalUnitStatus(unit.status) || run.unit(unit.id) !== unit || run.unitRuntimes.get(unit.id) !== runtime) return;
      applySeverities(unit, checkId, read.severities);
    } catch (error) {
      if (isAbortError(error, runtime.abort.signal) || run.terminal) return;
      // A severity that could not be read stays unknown; the nudge already went out and the work goes on.
      logger.warn('contract runner: severity reading did not complete', { contractId: run.id, unitId: unit.id, error: summarizeError(error) });
    } finally {
      // readUnmetSeverities has drained its workers on either path. Count each
      // completed response once, including responses discarded on cancellation.
      addJudgmentUsage(run.contract.judgmentUsage, usage);
      if (usage.calls > 0) {
        try {
          deps.checkpointSeverity?.(run);
        } catch {
          logger.error('contract runner: severity checkpoint failed', { contractId: run.id, unitId: unit.id });
          if (!run.terminal) deps.failContract(run, 'other', 'The severity usage checkpoint could not be saved');
        }
      }
    }
  }

  function sessionTurn(sessionId: string, turnId: string, except?: ReadonlySet<string>): AgentRecord | null {
    const found = deps.sessionUnit(sessionId, except);
    if (found === null) return null;
    const { run, unit } = found;
    const runtime = run.runtime(unit);
    const record = sessionRecord(run, unit, turnId);
    runtime.session = { record, active: true, queued: [...(runtime.session?.queued ?? [])] };
    unit.activeAgentId = turnId;
    unit.agentIds.push(turnId);
    runtime.cwd = run.contract.projectRoot;
    unit.heardAt = run.env.now();
    unit.baseline ??= takeBaseline(run.contract.projectRoot);
    selectBaselineExecutionRoot(unit.baseline, runtime.cwd);
    return record;
  }

  function takeSessionNudge(record: AgentRecord): { readonly message: string; readonly nudgeId: string } | null {
    const found = locate(record);
    return found?.runtime.session?.queued.shift() ?? null;
  }

  function returnSessionNudge(record: AgentRecord, nudge: { readonly message: string; readonly nudgeId: string }): void {
    locate(record)?.runtime.session?.queued.unshift(nudge);
  }

  function actionSource(record: AgentRecord): AutonomousToolSource | null {
    const found = locate(record);
    if (!found) return null;
    if (found.run.contract.originalSource) { assertOwnedContractSource(found.run.contract); return getContractActionSource(found.run.contract)!(); }
    if (found.run.contract.criteria.length === 0) return null;
    if (found.run.contract.nativeSource !== undefined) return nativeContractActionSource(found.run.contract, found.run.env.native, found.run.abort.signal)();
    const criteria: string[] = [];
    for (const criterion of found.run.contract.criteria) {
      // A planner's rewritten text or a unit brief is not the source request.
      const text = criterion.origin === 'stated' ? criterion.quote
        : criterion.origin === 'owner' ? criterion.text : undefined;
      if (typeof text !== 'string' || !text.trim()) return null;
      criteria.push(text);
    }
    return Object.freeze({ goal: found.run.contract.ask, criteria: Object.freeze(criteria) });
  }

  return { hooks: { onTurnEnd, holdCompletion, sessionTurn, takeSessionNudge, returnSessionNudge, actionSource }, runCheck, supersede, passUnit };
}

/**
 * Session mode with no live turn (after a restart, design 7.2): the nudge
 * waits for the session's next turn, which binds to the unit and takes it
 * before its first model call.
 */
export function queueSessionNudge(run: ContractRun, unit: ContractUnit, message: string, nudgeId: string): void {
  const runtime = run.runtime(unit);
  const queued = [...(runtime.session?.queued ?? []), { message, nudgeId }];
  runtime.session = { record: sessionRecord(run, unit, unit.activeAgentId ?? unit.id), active: false, queued };
}

/** The stand-in record for a session turn working on a session-mode unit: it runs no agent of its own. */
function sessionRecord(run: ContractRun, unit: ContractUnit, turnId: string): AgentRecord {
  return {
    id: turnId,
    task: unit.brief,
    template: 'session',
    tools: [],
    status: 'running',
    startedAt: run.env.now(),
    toolCallCount: 0,
    orchestrationDepth: 0,
    executionProtocol: 'direct',
    reviewMode: 'contract',
    communicationLane: 'parent-only',
    contractId: run.id,
    contractRole: 'unit',
    contractUnitId: unit.id,
  };
}
