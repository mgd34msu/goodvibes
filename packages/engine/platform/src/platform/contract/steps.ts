/**
 * The correction and completion steps (docs/design/contract-runner.md
 * sections 5 and 6), put together: what the runner hands a unit, a group or
 * the contract to when a nudge is not the answer, and what it does when work
 * passes.
 *
 * - correction.ts: stall routing, planned-fix groups, fresh agents.
 * - completion.ts: group and deliverable checks, the commit, the answer.
 * - escalation.ts: owner escalations and reading the owner's replies.
 *
 * Each module acts on a contract through `ContractRun`, its `RunControl`, and
 * the runner parts in `StepContext`.
 */
import type { NativeContractServices } from './native-decisions.js';
import type { RuntimeEventBus } from '../runtime/events/index.js';
import type { AgentManager, AgentRecord } from '../tools/agent/index.js';
import type { DecompositionRunner } from '../core/plan-decomposition.js';
import type { UnitCheckEscalations, UnitCheckLoop } from './agent-hooks.js';
import type { ContractConfigReader } from './config.js';
import { createCompletion } from './completion.js';
import { createCorrection } from './correction.js';
import { createEscalations, type FailurePauseInput, type OwnerReplyOutcome } from './escalation.js';
import type { GroupRunner, GroupSteps } from './group-runner.js';
import type { ContractPlannerDeps, PlanningOutcome, ShapeOutcome } from './planner.js';
import type { ContractRun } from './run-context.js';
import type { OwnerEvidenceReader } from './owner-evidence.js';
import type { CheckTrigger, ContractRouteSelector, ContractUnit, Escalation } from './types.js';

/** The correction and completion steps: what the runner hands a unit, group or contract to when a nudge is not the answer. */
export interface ContractSteps extends UnitCheckEscalations, GroupSteps {}

/** The runner parts the steps act through. */
export interface StepContext {
  readonly judgmentLog?: Pick<import('@goodvibes/judgment').DecisionLog, 'get'> | undefined;
  readonly readOwnerEvidence?: OwnerEvidenceReader | undefined;
  readonly native?: NativeContractServices | undefined;
  readonly agentManager: Pick<AgentManager, 'getStatus' | 'cancel'>;
  readonly configManager: ContractConfigReader;
  readonly runtimeBus: RuntimeEventBus;
  readonly routeSelector: ContractRouteSelector;
  readonly decompositionRunner: DecompositionRunner;
  readonly plannerDeps: (run: ContractRun) => ContractPlannerDeps;
  readonly getStatus: (agentId: string) => AgentRecord | null;
  /** The group runner (created after the steps; read when a step runs). */
  readonly groups: () => GroupRunner;
  /** The unit check loop (created after the steps; read when a step runs). */
  readonly checks: () => UnitCheckLoop;
  /** An owner reply settled the request shape or the plan: plan on, or start the accepted plan. */
  readonly continuePlanning: (run: ContractRun, outcome: ShapeOutcome | PlanningOutcome) => Promise<void>;
  /** The owner record's operator progress follows the contract's status. */
  readonly ownerProgress: (run: ContractRun) => void;
  /** Update transient live planning/finalizing sub-phase and wake work subscribers. */
  readonly setLivePhase?: ((run: ContractRun, phase: string | undefined) => void) | undefined;
  /** Persist actual pending work before a transport-dependent check. */
  readonly checkpoint?: (run: ContractRun) => void;
}

export interface ContractStepsWithReplies extends ContractSteps {
  /** Reconstruct an interrupted fix planner from its existing target, findings and spent counters. */
  resumeNative(run: ContractRun): Promise<void>;
  /** An owner's free-text reply to an open escalation, read with the reply pattern (design 6.3). */
  reply(run: ContractRun, escalationId: string, text: string): Promise<OwnerReplyOutcome>;
  /** A native session contract whose turn keeps failing pauses and asks the owner to retry or cancel. */
  pauseForOwnerRetry(run: ContractRun, input: FailurePauseInput): Escalation;
  /** A failed unit of an agent-run contract waits on the owner (retry or cancel) instead of ending the contract; null when it cannot. */
  pauseFailedUnit(run: ContractRun, unit: ContractUnit, reason: string): Escalation | null;
  /** An operator's pick of a unit's attempt (fleet.attempts.pick); closes the unit's attempts-undecided escalation. */
  operatorPick(run: ContractRun, unitId: string, attemptId: string): Promise<void>;
  /** Judges a group now; a restart stopped it while it was being judged (design 7.2). */
  judgeGroup(run: ContractRun, groupId: string, trigger: CheckTrigger): Promise<void>;
  /** Judges the deliverable now; a restart stopped it while it was being judged. */
  judgeDeliverable(run: ContractRun, trigger: CheckTrigger): Promise<void>;
  /** Commits the passed deliverable; a restart stopped it while it was committing. */
  commitDeliverable(run: ContractRun): Promise<void>;
}

export function createContractSteps(context: StepContext): ContractStepsWithReplies {
  const escalations = createEscalations(context, {
    rejudgeGroup: (run, groupId) => completion.judgeGroup(run, groupId, 'owner-amend'),
    rejudgeDeliverable: (run) => completion.judgeDeliverable(run, 'owner-amend'),
  });
  const correction = createCorrection(context, {
    raise: escalations.raise,
    rejudgeGroup: (run, groupId) => completion.judgeGroup(run, groupId, 'fix-passed'),
    rejudgeDeliverable: (run) => completion.judgeDeliverable(run, 'fix-passed'),
  });
  const completion = createCompletion(context, correction);
  return {
    resumeNative: correction.resumeNative,
    unitStalled: correction.unitStalled,
    unitAwaitsOwner: (run, unitId, check) => run.contract.nativeSource === undefined ? escalations.unitAwaitsOwner(run, unitId, check) : correction.unitStalled(run, unitId, check),
    unitMergeConflict: correction.unitMergeConflict,
    conflictUnresolved: escalations.conflictUnresolved,
    attemptsUndecided: escalations.attemptsUndecided,
    groupUnitsPassed: completion.groupUnitsPassed,
    groupsPassed: completion.groupsPassed,
    fixGroupPassed: correction.fixGroupPassed,
    reply: escalations.reply,
    pauseForOwnerRetry: escalations.pauseForOwnerRetry,
    pauseFailedUnit: escalations.pauseFailedUnit,
    operatorPick: escalations.operatorPick,
    judgeGroup: completion.judgeGroup,
    judgeDeliverable: completion.judgeDeliverable,
    commitDeliverable: completion.commitDeliverable,
  };
}
