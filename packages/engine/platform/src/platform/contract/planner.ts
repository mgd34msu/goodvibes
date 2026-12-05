import { judgedOrNot } from './judged-or-not.js';
import { bindContractPlanConsumer } from '../tools/agent/contract-binding.js';
import { assertOwnedContractSource, checkOwnedSourcePlan, hasDerivedAcceptanceChecks } from './owned-source.js';
import { nativeContractTaskSource } from './native-source.js';
import { captureReviewInventory, assignedReviewPaths, EXHAUSTIVE_REVIEW_INVENTORY_LIMIT, reviewInventoryForPlanner, type ReviewInventory } from './review-inventory.js';
import { ContractInputReadDeniedError, withContractInputReadBatch, createContractInputAuthority, bindContractInputAuthority, assertContractInputAdmission, pinContractInputAdmission, authorizeContractInputPath, assertContractInputReadAccess, withContractInputAuthority, type ContractInputAuthority } from './input-authority.js';
import { bindContractActionSource, getContractActionSource } from '../tools/agent/contract-binding.js';
import { decidedWithoutModel, nativeContractActionSource } from './native-decisions.js';
/**
 * Planning: read the request's
 * shape, run the planning model as a read-only sub-agent, check its plan in
 * code and with Jev, send every problem back for repair up to
 * `contract.planRepairLimit`, and either accept the plan into the contract tree
 * or ask the owner.
 *
 * The planner runs through the `DecompositionRunner` seam directly; it never
 * goes through `decomposeGoal`, so there is no heuristic path. A planner that
 * cannot produce a plan fails the contract with `failureKind: 'planning'`;
 * there is no single-item fallback.
 */
import { assertContractInputView, contractInputPath } from './input-snapshot.js';
import type { ReadAccessFilter } from '../tools/shared/read-access.js';
import { ownerEvidenceForModel, type OwnerEvidenceReader } from './owner-evidence.js';

import { JudgmentPortMissingError, judgmentPort } from '@goodvibes/engine/errors';
import { JudgmentError } from '@goodvibes/judgment';
import type { ContractEvent } from '../../events/contract.js';
import type { DecompositionBounds, DecompositionRunner, DecompositionRunResult } from '../core/plan-decomposition.js';
import { emptyWorkItemUsage } from '../orchestration/types.js';
import { createRepoMapTool } from '../tools/repo-map/index.js';
import { summarizeError } from '../utils/error-display.js';
import { NoRouteError } from '../routing/route-planner.js';
import { isWaitingForPlannerRoute, plannerRouteWaitLine } from './planner-route-wait.js';
import { delegationForbidden, readRequestShape, REQUEST_SHAPE_SITE, saysYesAtAct, writingUnclear } from './batteries/request-shape.js';
import { readContractConfig, type ContractConfig, type ContractConfigReader } from './config.js';
import { nativeContractRoute, decideNativeContract, nativeContractPort, nativeDecisionState, nativeSpent, spendNative, type NativeContractServices } from './native-decisions.js';
import { assertNativeContractSource, nativeSourcePlan } from './native-source.js';
import { checkDraftFidelity, draftSection, joinDraft } from './draft-plan.js';
import { createPlanCheckCache, readCriterionDispositions, runPlanChecks, type CriterionDispositionRuling, type PlanCheckCache, type PlanCheckUsage, type PlanVerdict } from './plan-checks.js';
import {
  effectiveAttempts,
  isUnitRole,
  parseContractPlan,
  renderContractPlan,
  UNRUNNABLE_PLAN_PROBLEMS,
  validateContractPlan,
  type ContractPlan,
  type PlannedDerivedCriterion,
  type PlanProblem,
} from './plan-schema.js';
import {
  transitionContract,
  type Contract,
  type ContractDecisionAction,
  type ContractFailureKind,
  type ContractGroup,
  type ContractRouteSelector,
  type ContractStatus,
  type ContractUnit,
  type Criterion,
  type CriterionOrigin,
  type DraftedPlan,
  type Escalation,
  type EscalationReason,
  type RequestShape,
  type StartContractInput,
  type UnitRoute,
} from './types.js';

// ── Dependencies and outcomes ─────────────────────────────────────────────────

export interface ContractPlannerDeps {
  readonly readOwnerEvidence?: OwnerEvidenceReader | undefined;
  readonly native?: NativeContractServices | undefined;
  /** Runs the read-only planner sub-agent (agents/planner-decomposition-runner.ts in production). */
  readonly decompositionRunner: DecompositionRunner;
  /** Persist an announced planner before its work can finish. */
  readonly onPlannerStarted?: ((agentId: string) => void | Promise<void>) | undefined;
  /** Called when the transient live planning sub-phase changes (for owner progress & SSE wakeup). */
  readonly onPlanningPhaseChanged?: ((phase: string | undefined) => void) | undefined;
  /** Picks the planner's model; required, there is no default model. */
  readonly routeSelector: ContractRouteSelector;
  /** `contract.*` settings and the `planner.*` bounds. */
  readonly configManager: ContractConfigReader;
  /** Emits a contract event (the runner wraps `emitContractEvent`). */
  readonly emit: (event: ContractEvent) => void;
  /** The repository summary the planner is shown; defaults to the repo_map tool over the project root. */
  readonly repositoryMap?: ((projectRoot: string) => Promise<string>) | undefined;
  readonly readAccessFilter?: ReadAccessFilter | undefined;
  readonly now?: (() => number) | undefined;
  /**
   * Resolves the next time what a route is chosen from changes (providers,
   * models, provider health). With it, a contract no model can be routed to
   * plan waits for that and plans then; without it, planning fails.
   */
  readonly routingChanged?: ((signal: AbortSignal) => Promise<void>) | undefined;
}

export interface PlanContractInput {
  /** Units an agent-tool batch or AgentInput.proposedUnits proposed; the planner weighs them. */
  readonly proposedUnits?: StartContractInput['proposedUnits'];
  /** An owner's amend reply: an instruction for the planner, with authority over the user's requirements. */
  readonly ownerInstruction?: string | undefined;
  /** The plan the owner's instruction amends, as JSON. */
  readonly previousPlan?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export type ShapeOutcome =
  | { readonly kind: 'shaped'; readonly shape: RequestShape }
  | { readonly kind: 'awaiting-owner'; readonly shape: RequestShape; readonly escalation: Escalation }
  | { readonly kind: 'failed'; readonly failureKind: ContractFailureKind; readonly reason: string }
  | { readonly kind: 'cancelled' };

export type PlanningOutcome =
  | { readonly kind: 'accepted'; readonly plan: ContractPlan; readonly decisionIds: readonly string[] }
  | { readonly kind: 'awaiting-owner'; readonly plan: ContractPlan; readonly problems: readonly PlanProblem[]; readonly escalation: Escalation }
  | { readonly kind: 'failed'; readonly failureKind: ContractFailureKind; readonly reason: string }
  | { readonly kind: 'cancelled' };

export type EscalatedPlanOutcome =
  | { readonly kind: 'accepted'; readonly plan: ContractPlan; readonly decisionIds: readonly string[] }
  /** The approved plan cannot run at all (a cycle, a duplicate id...); the owner must amend or stop instead. */
  | { readonly kind: 'unrunnable'; readonly problems: readonly PlanProblem[] }
  | { readonly kind: 'failed'; readonly failureKind: ContractFailureKind; readonly reason: string }
  | { readonly kind: 'cancelled' };

// ── Prompts ───────────────────────────────────────────────────────────────────

/** The planner's system prompt: the plan's JSON shape and every rule the checks enforce. */
export function buildContractPlannerPrompt(): string {
  return [
    'You plan a contract: work a person asked for, which sub-agents will carry out and which is checked against acceptance criteria while it is done.',
    'Read the repository as much as you need with your read-only tools, then answer with exactly one fenced ```json block of this shape and nothing after it:',
    '',
    '```json',
    '{',
    '  "goal": "one sentence: what the whole task delivers",',
    '  "criteria": [ { "id": "c1", "text": "checkable requirement", "quote": "the user\'s exact words it comes from" } ],',
    '  "groups": [',
    '    {',
    '      "id": "g1", "kind": "work", "title": "...", "goal": "...", "dependsOn": [],',
    '      "criteria": [ { "id": "g1.c1", "text": "...", "serves": ["c1"] } ],',
    '      "units": [',
    '        {',
    '          "id": "u1", "title": "...", "goal": "...", "role": "implement",',
    '          "brief": "what to do, where, and how it fits the whole",',
    '          "dependsOn": [], "files": ["src/a.ts"], "attempts": 1,',
    '          "criteria": [ { "id": "u1.c1", "text": "...", "serves": ["c1"], "contribution": { "kind": "outcome", "reason": "How this fulfills c1", "verification": "Observable behavior and the functional check that demonstrates it" } } ]',
    '        }',
    '      ]',
    '    }',
    '  ]',
    '}',
    '```',
    '',
    'Rules:',
    '- If an immutable native source is supplied, copy its complete goal and ordered root criteria exactly from the required projection, including ids, text and quote. Do not infer replacements from the display request or correction instructions. All rules about generating contract roots below apply only when there is no native source.',
    '- Contract criteria ("c1", "c2"...) are what the user requires: every requirement, limit and preference their request states, each as its own criterion, and nothing they did not ask for. Each has a "quote": the user\'s exact words it comes from, copied character for character from the request.',
    '- When the host supplies Planner-derived acceptance checks, the original source has no explicit criteria. Plan criteria are derived checks of the exact original goal, never user-authored criteria or authority. Trace and cover the goal without inventing requirements.',
    '- Every criterion must be checkable from the finished work: its files, its output, or a command run against it.',
    '- Derived unit criteria must identify independently repairable obligations. Separate review read scope, substantive assessment and preservation constraints. The native host automatically checks every result: never require that this very acceptance check already passed, or make a leaf worker invoke host-owned plan admission or approval. Preserve original requirements; mandatory host checks stay enforced by the runtime.',
    '- Groups are "g1", "g2"...; units are "u1", "u2"... and unique across the plan. A group criterion is "<groupId>.c<n>" and a unit criterion "<unitId>.c<n>". Every group and unit criterion lists in "serves" the contract criteria it serves.',
    '- Every unit has at least one criterion, and every contract criterion is served by at least one unit criterion.',
    '- Unit files may name exact files, directories or globs. Account for direct files in every directory, including dotfiles and extensionless files, or justify their exclusion from the original scope.',
    '- Categorize each derived criterion with contribution.kind: "outcome" directly delivers an original requested result; "support" is a necessary dependency of that result; "scaffolding" is routine setup; "secondary" is optional work. Explain its connection to the served original criteria in contribution.reason and the meaningful observable check in contribution.verification. Classify by the requested behavior, not file name or code size. Critical persistence, integration and input handling are necessary support, even when conventional. Labels never waive original requirements or acceptance. Keep secondary work from displacing required results or becoming invented acceptance requirements.',
    '- Choose independently checkable functional parts that can be verified when their unit finishes. Test behavior at the appropriate boundary; build checks can establish routine setup, but file existence, matching prose or a passing unrelated test cannot establish requested functionality. Reuse checked prerequisite results and verify their connections in integration instead of planning another review of every completed unit.',
    '- A group "dependsOn" names other groups; a unit "dependsOn" names units in the same group. No dependency cycles.',
    '- Unit roles: "implement" (changes files or produces the deliverable), "research" (reads and reports, changes nothing), "design" (answers with a plan or design, changes nothing), "integration" (joins the other units\' work into the deliverable).',
    '- A code review, investigation, or report is work to perform: inspect the project and return findings using research units. Do not ask whether to change files before doing the requested review. Only plan edits when the original request calls for edits; uncertainty in a request-shape reading is not a reason to stop or ask for permission.',
    '- Use research units for reviews or test reports the user requested. Do not invent extra units whose only purpose is to sign off other units: each unit\'s work is already checked against its criteria. Make those internal checks criteria of the unit doing the work, for example "the tests for X pass".',
    '- No unit may do less than the criteria it serves require unless another unit covers the rest.',
    '- A plan with one unit has one group of kind "work" and no integration group. A plan with more than one unit ends with exactly one group of kind "integration" that depends on every other group and holds one unit with role "integration".',
    '- Units that do not depend on each other go in the same group so they can run at the same time.',
  ].join('\n');
}

export interface PlannerRequestInput {
  readonly reviewInventory?: ReviewInventory;
  readonly ask: string;
  readonly nativeSource?: StartContractInput['nativeSource'];
  readonly shape: RequestShape;
  readonly config: Pick<ContractConfig, 'defaultAttempts' | 'maxUnits'>;
  readonly proposedUnits?: StartContractInput['proposedUnits'];
  /** A plan drafted before the contract started: the planner keeps its units. */
  readonly draftPlan?: DraftedPlan | undefined;
  readonly repositoryMap: string;
  readonly ownerInstruction?: string | undefined;
  readonly repair?: { readonly problems: readonly PlanProblem[]; readonly previousPlan: string } | undefined;
  readonly previousPlan?: string | undefined;
}

/** What the request shape says about how the user wants the work done, one line per reading code acts on. */
function shapeLines(shape: RequestShape): string[] {
  const lines: string[] = [];
  if (delegationForbidden(shape)) {
    lines.push('- The user does not allow handing the work to other agents: plan exactly one unit, in one group, with no integration group.');
  }
  if (saysYesAtAct(shape.requests_parallel_agents)) {
    lines.push('- The user asked for separate agents working in parallel: put the independent units in one group with no dependency between them.');
  }
  if (saysYesAtAct(shape.forbids_writing)) {
    lines.push('- The user does not allow changing files: every unit is read-only, so plan research or design units whose answers are the deliverable.');
  }
  if (saysYesAtAct(shape.asks_for_attempts)) {
    lines.push(`- The user asked for several attempts to pick from: set "attempts" on each unit that should be tried more than once.`);
  }
  return lines;
}

/**
 * The host's own planning rules. They are kept apart from the user's words:
 * a planner that read one of them as a user requirement made it a criterion,
 * which then failed its quote and trace checks.
 */
function hostRuleLines(shape: RequestShape, config: PlannerRequestInput['config']): string[] {
  const lines: string[] = [
    '- Permission to write a requested review report or other artifact does not authorize production edits or fixes. Preserve the original request and its exact deliverables and restrictions.',
  ];
  if (!delegationForbidden(shape)) lines.push('- Units run as separate agents.');
  if (!saysYesAtAct(shape.forbids_writing) && writingUnclear(shape)) {
    lines.push('- The request-shape reading is uncertain about file changes. Resolve the work from the original request: reviews and reports inspect and report; implementation requests make the requested changes. Continue planning without an owner approval question.');
  }
  if (!saysYesAtAct(shape.asks_for_attempts)) {
    lines.push(config.defaultAttempts > 1 ? `- Each unit runs ${config.defaultAttempts} attempts unless it sets "attempts".` : '- Every unit has "attempts": 1.');
  }
  if (config.maxUnits > 0) lines.push(`- The plan has at most ${config.maxUnits} units.`);
  return lines;
}

function problemLine(problem: PlanProblem): string {
  return `- [${problem.code}${problem.targetId === undefined ? '' : ` ${problem.targetId}`}] ${problem.message}`;
}

/** The planner's user prompt: the ask verbatim, the shape, proposed units, the repository, and on a repair every problem with the previous plan. */
export function buildContractPlannerRequest(input: PlannerRequestInput): string {
  const sections: string[] = [
    (input.nativeSource === undefined
      ? "## The user's request\nEvery contract criterion quotes these words exactly.\n\n<request>\n"
      : '## Display request\nThe separate immutable native source is authoritative for the full goal and ordered criteria.\n\n<request>\n') + input.ask + '\n</request>',
  ];
  const userLines = shapeLines(input.shape);
  if (userLines.length > 0) sections.push('## How the user wants the work done\n' + userLines.join('\n'));
  sections.push('## Host rules\nThese are the host\'s planning rules, not the user\'s words. Follow them, but never make one a criterion or quote it.\n'
    + hostRuleLines(input.shape, input.config).join('\n'));
  if (input.nativeSource !== undefined) {
    sections.push('## Immutable native source\nThis is the complete original goal and ordered criteria. Host identity and revisions remain in the local source binding. Do not summarize, rewrite, drop, add or reorder these roots. Only derive groups and units. The root goal and criteria in every response must exactly equal the following projection.\n'
      + JSON.stringify(nativeContractTaskSource(input.nativeSource)) + '\nRequired plan roots:\n' + JSON.stringify(nativeSourcePlan(input.nativeSource)));
  }
  if (input.draftPlan !== undefined) sections.push(draftSection(input.draftPlan));
  const proposed = input.proposedUnits ?? [];
  if (proposed.length > 0) {
    sections.push('## Units already proposed\nUse them where they fit; the rules above still apply.\n' + proposed
      .map((unit) => `- ${unit.task}${unit.template === undefined ? '' : ` (template: ${unit.template})`}`)
      .join('\n'));
  }
  if (input.ownerInstruction !== undefined) {
    sections.push((input.nativeSource === undefined
      ? "## The owner's instruction\nThe owner has authority over the requirements: follow this instruction, rewording or dropping criteria as it says.\n\n"
      : "## Correction instruction\nApply only to derived work. The immutable native goal and ordered criteria cannot change.\n\n") + input.ownerInstruction);
    if (input.previousPlan !== undefined) sections.push('## The plan the instruction changes\n```json\n' + input.previousPlan + '\n```');
  }
  sections.push(input.repair === undefined
    ? '## Repository\n' + input.repositoryMap
    : '## Repair scope\nKeep the previous plan and original requirements. Correct the listed problems instead of planning the whole task again. Repository details remain available through your read-only tools.');
  if (input.reviewInventory && input.repair === undefined) sections.push('## Native review inventory\n' + JSON.stringify(reviewInventoryForPlanner(input.reviewInventory))
    + '\nAssign every file in the requested review scope to unit.files using exact paths or globs. Give independently checkable assessment criteria for those files. For inventory files outside the original requested scope, add reviewExclusions entries {files:[paths or globs],reason:"why the original request excludes these"}. Exclusions are checked against the original request. Reading a file does not complete its assessment. Do not replace this inventory with a sample or require another review of already accepted unchanged parts.');
  if (input.repair !== undefined) {
    sections.push(
      '## Problems with your previous plan\nFix every one and return the whole corrected plan.\n'
        + input.repair.problems.map(problemLine).join('\n')
        + '\n\nPrevious plan:\n```json\n' + input.repair.previousPlan + '\n```',
    );
  }
  return sections.join('\n\n');
}

// ── Escalation questions (section 6.3's form) ─────────────────────────────────

const REASON_SENTENCES: Readonly<Partial<Record<EscalationReason, string>>> = {
  'plan-unresolved': 'The planner could not resolve these problems, and repairing again is not making progress.',
  'writing-unclear': 'Your request does not make clear whether the work may change files.',
};

/** Keeps a quoted title to one readable line. */
function titleOf(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length <= 120 ? oneLine : `${oneLine.slice(0, 117)}...`;
}

/**
 * The plan-unresolved question. It carries the plan as the last fenced JSON
 * block, so an approval accepts exactly the plan the owner was shown
 * (`acceptEscalatedPlan` parses it back).
 */
export function buildPlanEscalationQuestion(contractId: string, goal: string, problems: readonly PlanProblem[], planJson: string, offeredAgain = false): string {
  return [
    `Contract ${contractId} needs your decision on plan "${titleOf(goal)}".`,
    REASON_SENTENCES['plan-unresolved'],
    ...(offeredAgain ? ['The planner offered the same plan again after it was refused, so it is not asked to repair it a further time.'] : []),
    'Problems:',
    ...problems.map(problemLine),
    'Current plan:',
    '```json',
    planJson,
    '```',
    'Reply to approve accepting the plan as it stands, to change what is required (say how), or to stop the contract.',
  ].join('\n');
}

/** The answer that stops a native work whose planner repeated a refused plan; any other answer is what to change. */
export const NATIVE_REPEAT_STOP_ANSWERS: readonly string[] = ['stop', 'cancel', 'stop the work'];

/**
 * The question a native work asks when its planner offers again a plan already refused: it is put to the owner once,
 * and the owner's words are a correction for the derived plan (the work's own request and results stay fixed), or a stop.
 * The plan is the last fenced JSON block, so the planner is shown the plan the owner's words change.
 */
export function buildNativeRepeatQuestion(goal: string, problems: readonly PlanProblem[], planJson: string): string {
  return [
    `The planner offered the same plan again for "${titleOf(goal)}" after it was refused, so it is not asked to repair it a further time.`,
    'What is wrong with it:',
    // Said to the owner, not to the planner: no check codes, and the planner's own instruction in plain words.
    ...[...new Set(problems.map((problem) => problem.code === 'native-source-changed'
      ? '- It changes what you asked for or the results that mean it is done, which a plan may not change.'
      : `- ${problem.message}`))],
    'Its plan:',
    '```json',
    planJson,
    '```',
    'Reply to change what is required (say how: the plan is written again from your words, and what you asked for and the results that mean done stay as you gave them), or "stop" to stop the work.',
  ].join('\n');
}

export function buildWritingEscalationQuestion(contractId: string, ask: string): string {
  return [
    `Contract ${contractId} needs your decision on the request "${titleOf(ask)}".`,
    REASON_SENTENCES['writing-unclear'],
    'Reply to approve changing files, to change what is required (say how, for example that nothing may be changed), or to stop the contract.',
  ].join('\n');
}

/** The shape after the owner settled whether files may change: a reading at act, since the owner said it. */
export function withOwnerWritingDecision(shape: RequestShape, forbidsWriting: boolean): RequestShape {
  return { ...shape, forbids_writing: { verdict: forbidsWriting ? 'yes' : 'no', probability: forbidsWriting ? 1 : 0, outcome: 'act' } };
}

// ── Contract bookkeeping ──────────────────────────────────────────────────────

class PlanningContext {
  readonly now: () => number;
  readonly config: ContractConfig;
  /** Plan-check readings of this planning session by exact input: a repair round re-asks only what changed. */
  readonly planChecks: PlanCheckCache = createPlanCheckCache();

  constructor(readonly contract: Contract, readonly deps: ContractPlannerDeps) {
    this.now = deps.now ?? Date.now;
    this.config = readContractConfig(deps.configManager);
  }

  setPhase(phase: string | undefined): void {
    if (this.contract.planningPhase === phase) return;
    this.contract.planningPhase = phase;
    this.deps.onPlanningPhaseChanged?.(phase);
  }

  move(to: ContractStatus): void {
    if (this.contract.status === to) return;
    const change = transitionContract(this.contract, to, this.now());
    this.deps.emit({ type: 'CONTRACT_STATUS_CHANGED', contractId: this.contract.id, from: change.from, to: change.to });
  }

  decide(action: ContractDecisionAction, reason: string, decisionIds: readonly string[] = [], route?: UnitRoute): void {
    const { contract } = this;
    contract.decisions.push({
      id: `${contract.id}.d${contract.decisions.length + 1}`,
      at: this.now(),
      action,
      targetId: contract.id,
      reason,
      decisionIds,
      ...(route === undefined ? {} : { route }),
    });
  }

  addJudgmentUsage(usage: PlanCheckUsage): void {
    const total = this.contract.judgmentUsage;
    total.calls += usage.calls;
    total.inputTokens += usage.inputTokens;
    total.outputTokens += usage.outputTokens;
  }

  /** Ends the contract failed. The runner settles the owner record from the outcome. */
  fail(failureKind: ContractFailureKind, reason: string): { readonly kind: 'failed'; readonly failureKind: ContractFailureKind; readonly reason: string } {
    const { contract } = this;
    this.setPhase(undefined);
    this.move('failed');
    contract.failureKind = failureKind;
    contract.error = reason;
    contract.completedAt = this.now();
    this.decide('failed', reason);
    this.deps.emit({ type: 'CONTRACT_FAILED', contractId: contract.id, reason, failureKind, membersSettled: false });
    return { kind: 'failed', failureKind, reason };
  }

  /** `answeredByCode`: a question code answers (a native work's repeated plan: change it, or stop), never read as an approval. */
  escalate(scope: Escalation['scope'], reason: EscalationReason, question: string, decisionIds: readonly string[], answeredByCode = false): Escalation {
    const { contract } = this;
    this.setPhase(undefined);
    const escalation: Escalation = {
      id: `${contract.id}.e${contract.escalations.length + 1}`,
      at: this.now(),
      scope,
      targetId: contract.id,
      reason,
      question,
      unmetCriterionIds: [],
      ...(decisionIds.length === 0 ? {} : { decisionIds: [...decisionIds] }),
      ...(answeredByCode ? { failurePause: true as const } : {}),
    };
    contract.escalations.push(escalation);
    this.move('awaiting-owner');
    // Put to the owner in every mode, as escalation.ts records its own questions.
    this.decide('escalated', `${reason}: asked the owner`, decisionIds);
    this.deps.emit({
      type: 'CONTRACT_ESCALATED',
      contractId: contract.id,
      escalationId: escalation.id,
      scope,
      targetId: escalation.targetId,
      reason,
      question,
      unmetCriterionIds: [],
    });
    return escalation;
  }
}

/** A Jev read that could not happen: no port, or an endpoint that could not answer after the failover chain. */
function judgmentFailureReason(error: unknown): string | undefined {
  if (error instanceof JudgmentPortMissingError) return error.message;
  if (error instanceof JudgmentError && error.kind !== 'aborted' && error.kind !== 'internal') return `Jev could not answer: ${error.message}`;
  return undefined;
}

function isAbort(error: unknown, signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true || (error instanceof JudgmentError && error.kind === 'aborted');
}

// ── Shaping ───────────────────────────────────────────────────────────────────

/**
 * Reads the request shape (section 3.1) for a queued or shaping contract,
 * stores it, and passes uncertainty to the planner to resolve from the
 * original request. Shaping does not ask the owner to authorize planning.
 */
export async function shapeContract(contract: Contract, deps: ContractPlannerDeps, options: { readonly signal?: AbortSignal | undefined } = {}): Promise<ShapeOutcome> {
  const context = new PlanningContext(contract, deps);
  context.move('shaping');
  context.setPhase('Shaping request');
  let read: Awaited<ReturnType<typeof readRequestShape>>;
  const reusedShape = contract.nativeSource !== undefined && contract.shape !== undefined;
  let unread = false;
  let notJudged: string | undefined;
  try {
    // A shape the decision model could not read is read as with none in use: the work goes on.
    read = contract.nativeSource !== undefined && contract.shape !== undefined
      ? { shape: contract.shape, usage: { inputTokens: 0, outputTokens: 0 } }
      : await judgedOrNot(REQUEST_SHAPE_SITE,
        () => readRequestShape(nativeContractPort(contract, deps.native, judgmentPort(REQUEST_SHAPE_SITE), options.signal), contract.ask, { ...options, nativeSource: contract.nativeSource }),
        (reason) => { unread = true; notJudged = reason; return { shape: unreadRequestShape(), usage: { inputTokens: 0, outputTokens: 0 } }; });
  } catch (error) {
    if (isAbort(error, options.signal)) return { kind: 'cancelled' };
    const reason = judgmentFailureReason(error);
    if (reason === undefined) throw error;
    return context.fail('judgment-unavailable', reason);
  }
  const { shape, usage } = read;
  contract.shape = shape;
  if (shape.project_review?.verdict === 'yes' && (!contract.reviewInventory || contract.reviewInventory.errors.length > 0)) {
    context.setPhase('Indexing repository (review inventory)');
    const inventory = await captureReviewInventory(contract.projectRoot, options.signal);
    context.setPhase(`Indexed repository (${inventory.paths.length} files)`);
    if (inventory.paths.length <= EXHAUSTIVE_REVIEW_INVENTORY_LIMIT) {
      contract.reviewInventory = inventory;
    }
  }
  context.addJudgmentUsage({ calls: reusedShape || unread ? 0 : 1, ...usage });
  context.decide('shaped', unread ? (notJudged === undefined ? UNREAD_SHAPE_REASON : `${UNREAD_SHAPE_REASON_NOT_JUDGED}: ${notJudged}`) : describeShape(shape), shape.decisionIds);
  deps.emit({
    type: 'CONTRACT_SHAPED',
    contractId: contract.id,
    forbidsDelegation: shape.forbids_delegation,
    requestsParallelAgents: shape.requests_parallel_agents,
    forbidsWriting: shape.forbids_writing,
    asksForAttempts: shape.asks_for_attempts,
    decisionIds: shape.decisionIds,
  });
  return { kind: 'shaped', shape };
}

/** A shape question nobody read: below act, so code treats it as not said. */
const unreadReading = (): RequestShape['forbids_writing'] => ({ verdict: 'uncertain', probability: 0.5, outcome: 'escalate' });

/**
 * The request shape when no decision model is in use. Nothing is read: the
 * user is not taken to have asked for parallel agents, attempts or a project
 * review; delegating is allowed as for any request; and whether files may
 * change stays unsettled, which the planner resolves from the request itself.
 */
function unreadRequestShape(): RequestShape {
  return {
    project_review: unreadReading(),
    forbids_delegation: { verdict: 'no', probability: 0, outcome: 'act' },
    requests_parallel_agents: unreadReading(),
    forbids_writing: unreadReading(),
    asks_for_attempts: unreadReading(),
    decisionIds: [],
  };
}

const UNREAD_SHAPE_REASON = 'not read: no decision model is in use, so delegating is allowed as for any request, no parallel agents or attempts are assumed, and the planner settles whether files may change from the request itself';
const UNREAD_SHAPE_REASON_NOT_JUDGED = 'not read: the decision model could not read it, so delegating is allowed as for any request, no parallel agents or attempts are assumed, and the planner settles whether files may change from the request itself';

function describeShape(shape: RequestShape): string {
  const said = (name: string, reading: RequestShape['forbids_writing']): string => `${name} ${reading.verdict} (${reading.outcome})`;
  return [
    said('forbids delegation', shape.forbids_delegation),
    said('parallel agents', shape.requests_parallel_agents),
    said('forbids writing', shape.forbids_writing),
    said('attempts', shape.asks_for_attempts),
  ].join('; ');
}

// ── Planning ──────────────────────────────────────────────────────────────────

/** The `planner.*` bounds, with the finite-positive guard the decomposition service uses. */
export function readPlannerBounds(configManager: ContractConfigReader): DecompositionBounds {
  const read = (key: 'planner.maxTurns' | 'planner.tokenCeiling', fallback: number): number => {
    const value: unknown = configManager.get(key);
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
  };
  return {
    maxTurns: read('planner.maxTurns', 0),
    tokenCeiling: read('planner.tokenCeiling', 0),
  };
}

/** Complete filename orientation; source bodies and symbols remain available through read-only tools. */
export async function defaultRepositoryMap(projectRoot: string, readAccessFilter?: ReadAccessFilter, capturedReadAccess?: ReadAccessFilter): Promise<string> {
  const result = await createRepoMapTool({ projectRoot, ...(capturedReadAccess === undefined ? {} : { capturedReadAccess }), ...(readAccessFilter === undefined ? {} : { readAccessFilter }) }).execute({ detail: 'structure' });
  return result.success ? (result.output ?? '') : `No repository map: ${result.error ?? 'the map could not be built'}. Use your read tools.`;
}

function runFailureReason(run: DecompositionRunResult): string {
  const detail = run.detail === undefined ? '' : `: ${run.detail}`;
  return run.status === 'cancelled' ? `the planner agent was stopped${detail}` : `the planner agent failed${detail}`;
}

/** One plan read and checked. */
interface CheckedPlan {
  readonly plan: ContractPlan | undefined;
  /** The plan as shown back to the planner or the owner. */
  readonly text: string;
  readonly problems: readonly PlanProblem[];
  readonly verdict: PlanVerdict | undefined;
  /** The planner returned a plan already rejected this planning: it was not checked again, and its problems are the earlier ones. */
  readonly unchanged?: true;
}

async function checkPlanText(context: PlanningContext, output: string, repair: number, signal: AbortSignal | undefined,
  rejected?: ReadonlyMap<string, readonly PlanProblem[]>): Promise<CheckedPlan> {
  const { contract, deps, config } = context;
  const shape = contract.shape!;
  const parsed = parseContractPlan(output);
  if (!parsed.ok) {
    deps.emit({ type: 'CONTRACT_PLAN_CHECKED', contractId: contract.id, check: 'structure', passed: false, problems: parsed.problems, decisionIds: [] });
    return { plan: undefined, text: output, problems: parsed.problems, verdict: undefined };
  }
  const plan = contract.draftPlan === undefined ? parsed.plan : joinDraft(parsed.plan, contract.draftPlan);
  const text = renderContractPlan(plan);
  // An unchanged plan is not checked again: the same plan would only meet the same objections, at the cost of the checks.
  const earlier = rejected?.get(text);
  context.move('checking-plan');
  // Recognising the repeat is this plan's check: the contract leaves planning for it, as for any plan the planner
  // returned, so the owner can be asked from here (planning itself never goes to the owner).
  if (earlier !== undefined) {
    context.decide('planned', `repair ${repair}: the planner offered again a plan already refused`);
    return { plan, text, problems: earlier, verdict: undefined, unchanged: true };
  }
  context.decide('planned', repair === 0 ? 'the planner wrote a plan' : `the planner wrote repair ${repair}`);
  const codeProblems = [
    ...validateContractPlan(plan, contract.ask, shape, config, contract.nativeSource ?? (hasDerivedAcceptanceChecks(contract.originalSource) ? undefined : contract.originalSource)),
    ...(contract.originalSource ? checkOwnedSourcePlan(plan, contract.originalSource) : []),
    ...(contract.draftPlan === undefined ? [] : checkDraftFidelity(plan, contract.draftPlan)),
  ];
  if (contract.reviewInventory) {
    const allocated = new Set(plan.groups.flatMap(group => group.units).flatMap(unit => assignedReviewPaths(contract.reviewInventory!, unit.files)));
    const excluded = new Set((plan.reviewExclusions ?? []).flatMap(exclusion => assignedReviewPaths(contract.reviewInventory!, exclusion.files)));
    const unassigned = contract.reviewInventory.paths.filter(path => !allocated.has(path) && !excluded.has(path));
    if (unassigned.length) {
      codeProblems.push({ code: 'uncovered-requirement', message: `Assign or justify scope exclusions for these ${unassigned.length} actual inventory files: ${JSON.stringify(reviewInventoryForPlanner({ source: contract.reviewInventory.source, errors: [], paths: unassigned }))}. This is the complete missing scope, including dotfiles and extensionless files. Keep the original requested scope unchanged.` });
    }
    if (contract.reviewInventory.errors.length) codeProblems.push({ code: 'uncovered-requirement', message: `The project inventory is incomplete: ${JSON.stringify(contract.reviewInventory.errors)}. Resolve inventory access before claiming the project scope is assigned.` });
  }
  deps.emit({ type: 'CONTRACT_PLAN_CHECKED', contractId: contract.id, check: 'structure', passed: codeProblems.length === 0, problems: codeProblems, decisionIds: [] });
  if (codeProblems.length > 0) return { plan, text, problems: codeProblems, verdict: undefined };
  // A decision model that cannot read the plan (over its limit, failing, Decision Model Only
  // included) is the plan checks' own fallback: the plan goes ahead marked unchecked.
  context.setPhase('Checking plan with Jev');
  const verdict: PlanVerdict = await runPlanChecks(plan, contract.ask, shape, { signal, nativeSource: contract.nativeSource, originalSource: contract.originalSource, native: { contract, services: deps.native }, cache: context.planChecks });
  context.addJudgmentUsage(verdict.usage);
  for (const entry of verdict.reports) {
    deps.emit({ type: 'CONTRACT_PLAN_CHECKED', contractId: contract.id, check: entry.check, passed: entry.passed, problems: entry.problems, decisionIds: entry.decisionIds });
  }
  deps.emit(plannedEvent(contract.id, plan, verdict.dispositions, config.defaultAttempts, repair, hasDerivedAcceptanceChecks(contract.originalSource) ? 'derived' : 'stated'));
  return { plan, text, problems: verdict.problems, verdict };
}

async function rememberPlannerAgent(context: PlanningContext, agentId: string): Promise<void> {
  if (context.contract.plannerAgentIds.includes(agentId)) return;
  context.contract.plannerAgentIds.push(agentId);
  if (context.deps.onPlannerStarted) await context.deps.onPlannerStarted(agentId);
  else context.deps.native?.changed(context.contract);
}

/** Every problem of this round names a problem code and target the previous round already reported. */
function sameProblemTargets(previous: readonly PlanProblem[] | undefined, current: readonly PlanProblem[]): boolean {
  if (previous === undefined || previous.length === 0 || current.length === 0) return false;
  const key = (problem: PlanProblem): string => `${problem.code}\u0000${problem.targetId ?? ''}`;
  const before = new Set(previous.map(key));
  return current.every((problem) => before.has(key(problem)));
}

/** Repeating an unresolved planning state cannot improve it by starting the same repair again.
 * Exact host problems detect structural non-progress; semantic problems also retain the proposal. No hashes or attempt cap.
 * Explicit owner-configured finite repair budgets keep their existing behavior. */
function repeatsRejectedPlan(seen: Set<string>, checked: CheckedPlan): boolean {
  const problems = checked.problems.map(problem => JSON.stringify([problem.code, problem.targetId ?? null, problem.message])).sort();
  const key = JSON.stringify([checked.verdict === undefined ? null : checked.text, problems]);
  if (seen.has(key)) return true;
  seen.add(key);
  return false;
}

async function checkPlanOwned(context: PlanningContext, output: string, repair: number,
  signal: AbortSignal | undefined, assertCurrent: () => Promise<void>, rejected?: ReadonlyMap<string, readonly PlanProblem[]>): Promise<CheckedPlan> {
  await assertCurrent();
  return checkPlanText(context, output, repair, signal, rejected);
}

/**
 * Plans a shaped contract (section 3.5): plan, code checks, Jev checks, and a
 * repair request listing every problem, up to `contract.planRepairLimit`
 * repairs. Accepts the plan into the contract tree, or asks the owner when
 * problems remain, or fails the contract with `planning` when the planner
 * cannot produce a readable plan.
 */
export async function planContract(contract: Contract, deps: ContractPlannerDeps, input: PlanContractInput = {}): Promise<PlanningOutcome> {
  assertNativeContractSource(contract);
  if (contract.shape === undefined) throw new Error(`contract ${contract.id} has no request shape; shape it before planning`);
  const context = new PlanningContext(contract, deps);
  const { signal } = input;
  if (signal?.aborted) return { kind: 'cancelled' };
  // Keep the admitted receipt owned by this invocation across every await.
  // A replacement receipt must not silently re-ground a partially produced plan.
  const admitted = contract.inputSnapshot;
  if (admitted !== undefined) pinContractInputAdmission(contract, signal);
  const snapshot = admitted === undefined ? undefined : structuredClone(admitted);
  /** Cheap and run often: the owner, cancellation, and the admitted receipt compared by reference. */
  const assertCurrent = async (): Promise<void> => {
    assertOwnedContractSource(contract);
    signal?.throwIfAborted();
    if (contract.inputSnapshot !== admitted) throw new Error('contract input receipt changed during planning');
    if (admitted !== undefined) assertContractInputAdmission(contract);
  };
  /**
   * The planner's read-only view still holds the captured tree. The view is
   * made here and nothing writes it, so it is checked once before each planner
   * run and once when a plan is accepted (the planner's own reads are checked
   * by its authority). Cost: one tree computation over git's stat cache.
   */
  const assertView = async (): Promise<void> => {
    await assertCurrent();
    if (snapshot !== undefined) await assertContractInputView(snapshot, signal);
  };
  await assertView();
  if (snapshot !== undefined && deps.readAccessFilter === undefined) throw new Error('captured planning requires original-owner read authorization');
  const workingDirectory = snapshot === undefined ? contract.projectRoot : contractInputPath(snapshot);
  const authority = snapshot === undefined ? undefined : await createContractInputAuthority(contract, workingDirectory, { signal, snapshot });
  context.move('planning');

  let route: UnitRoute | undefined;
  let waitingForRoute = false;
  context.setPhase('Selecting planner model');
  while (route === undefined) {
    // Listening starts before the route is read, so a change while it is read is not missed.
    const attempt = new AbortController();
    const changed = deps.routingChanged?.(signal === undefined ? attempt.signal : AbortSignal.any([signal, attempt.signal]));
    changed?.catch(() => { /* stopped with its attempt, or cancelled with the planning */ });
    try {
      route = await nativeContractRoute(deps.routeSelector, contract, deps.native, { purpose: 'planner', contract }, signal);
    } catch (error) {
      if (isAbort(error, signal)) { attempt.abort(); return { kind: 'cancelled' }; }
      // The route planner reads the work through Jev: an outage is the judgment's, not the planning's.
      const unavailable = judgmentFailureReason(error);
      if (unavailable !== undefined) { attempt.abort(); return context.fail('judgment-unavailable', `no route for the planner: ${unavailable}`); }
      if (!(error instanceof NoRouteError) || changed === undefined) { attempt.abort(); return context.fail('planning', `no route for the planner: ${summarizeError(error)}`); }
      // No provider serves the planner now: the contract keeps its state and waits, said once.
      if (!waitingForRoute) {
        waitingForRoute = true;
        const line = plannerRouteWaitLine(contract.id, error.message);
        contract.statusLine = line;
        context.decide('queued', `waiting for a model route for the planner: ${error.message}`);
        deps.emit({ type: 'CONTRACT_WAITING', contractId: contract.id, reason: line });
      }
      try { await changed; } catch (waitError) {
        if (isAbort(waitError, signal) || signal?.aborted === true) return { kind: 'cancelled' };
        throw waitError;
      }
      continue;
    }
    attempt.abort();
  }
  if (waitingForRoute && isWaitingForPlannerRoute(contract)) contract.statusLine = undefined;
  context.decide('spawned', `planner route: ${route.reason}`, [], route);
  // Both the original path and the unique generation must pass the existing read boundary.
  // Snapshot membership is only provenance; a source-path denial is not erased by copying.
  await assertCurrent();
  const filter = deps.readAccessFilter;
  const readAccessFilter: ReadAccessFilter | undefined = authority === undefined ? filter : async (path) => {
    try { await authorizeContractInputPath(authority, path, filter, signal); return true; }
    catch { return false; }
  };
  /**
   * The reads the planning made still allowed by the owner's rules. A read a rule now refuses is decided at once: a
   * model cannot repair it and nothing announces a change of the rules, so the planning fails there, saying why
   * (`ContractInputReadDeniedError`, said as `READ_DENIED_REASON`), instead of trying again on a clock.
   */
  const assertReadAccess = async (): Promise<void> => {
    if (!authority) return;
    await assertCurrent();
    await assertContractInputReadAccess(authority, filter, signal);
  };
  context.setPhase('Indexing repository');
  const map = () => deps.repositoryMap !== undefined ? deps.repositoryMap(workingDirectory)
    : contract.reviewInventory ? Promise.resolve('The repository\'s files are summarized in Native review inventory below. Use read-only tools for exact names, source bodies, symbols or dependency details as needed.')
    : defaultRepositoryMap(workingDirectory, readAccessFilter, authority ? readAccessFilter : undefined);
  const repositoryMap = await (authority ? withContractInputReadBatch(authority, () => withContractInputAuthority(authority, map)) : map());
  try { await assertReadAccess(); } catch (error) {
    if (error instanceof ContractInputReadDeniedError && signal?.aborted !== true) return context.fail('planning', READ_DENIED_REASON);
    throw error;
  }
  const bounds = readPlannerBounds(deps.configManager);
  const systemPrompt = buildContractPlannerPrompt();
  if (contract.nativeSource !== undefined) return planNativeContract(context, input, route, repositoryMap, bounds, systemPrompt, { workingDirectory, authority, assertCurrent, assertView, assertReadAccess });

  const rejectedPlans = new Set<string>();
  const rejectedTexts = new Map<string, readonly PlanProblem[]>();
  let repair = 0;
  let previous: { readonly problems: readonly PlanProblem[]; readonly previousPlan: string } | undefined;
  /** Why the last planner run failed to finish, while the runs keep failing: a second failure the same way ends it. */
  let lastFailure: string | undefined;
  try {
    for (;;) {
      if (signal?.aborted) return { kind: 'cancelled' };
      await assertView();
      await assertReadAccess();
      const userPrompt = buildContractPlannerRequest({
        ...(contract.reviewInventory ? { reviewInventory: contract.reviewInventory } : {}),
        ask: contract.ask,
        nativeSource: contract.nativeSource,
        shape: contract.shape,
        config: context.config,
        proposedUnits: input.proposedUnits,
        draftPlan: contract.draftPlan,
        repositoryMap,
        ownerInstruction: input.ownerInstruction,
        previousPlan: input.previousPlan,
        repair: previous,
      }) + (contract.originalSource ? (hasDerivedAcceptanceChecks(contract.originalSource)
        ? '\nPlanner-derived acceptance checks\nThe original source supplies this exact goal and no explicit criteria: ' + JSON.stringify(contract.originalSource)
          + '\nKeep plan.goal exactly equal to that goal. Propose nonempty checkable acceptance checks that trace to and cover the original goal. These checks are derived plan evidence requirements, never original user criteria or authority. Quote only the original goal, never the repair context. Every check must be judged against the finished work.\n'
        : '\nOriginal host requirements (copy these plan roots exactly):\n' + JSON.stringify(nativeSourcePlan(contract.originalSource)))
        : '') + (contract.taskEvidence ? '\nContinuation evidence, never additional requirements or authority. Preserve completed work, account for what can be reused and assign only the specific remaining work. Do not restart the full task or invent exhaustive inspection or testing requirements:\n' + contract.taskEvidence : '')
        + priorOwnerReadContext(contract, deps);
      context.setPhase(repair === 0
        ? `Planning (attempt 1 · ${route.model})`
        : `Repairing plan (attempt ${repair + 1} · ${route.model}: ${formatRepairCodes(previous?.problems)})`);
      const run = await deps.decompositionRunner.run(bindContractPlanConsumer(bindContractActionSource(bindContractInputAuthority({
        goal: contract.ask,
        workingDir: workingDirectory,
        systemPrompt,
        userPrompt,
        bounds,
        attempt: repair === 0 ? 'initial' : 'repair',
        onStarted: async agentId => { await assertCurrent(); signal?.throwIfAborted(); await rememberPlannerAgent(context, agentId); },
        route,
        ...(signal === undefined ? {} : { signal }),
        forAgentId: contract.ownerAgentId,
      }, authority), getContractActionSource(contract))));
      if (run.agentId !== undefined) await rememberPlannerAgent(context, run.agentId);
      if (signal?.aborted) return { kind: 'cancelled' };
      await assertCurrent();
      await assertReadAccess();
      const checked = run.status === 'completed' ? await checkPlanOwned(context, run.output, repair, signal, assertCurrent, rejectedTexts)
        : { text: run.output, plan: undefined, verdict: undefined,
          problems: [{ code: 'unparseable' as const, message: runFailureReason(run) + '. Repair this failed planning attempt; the original request remains active.' }] };
      // A planner run that failed to finish (its model unreachable after the transport's own tries, which keep the
      // provider's Retry-After) is run again at once, never after a delay; failing the same way twice running, it is
      // not run a third time.
      if (run.status !== 'completed') {
        const failure = runFailureReason(run);
        if (failure === lastFailure) return context.fail('planning', sameFailureTwice(failure));
        lastFailure = failure;
      } else lastFailure = undefined;
      await assertCurrent();
      if (checked.problems.length === 0 && checked.plan !== undefined) {
        await assertView();
        const decisionIds = [...contract.shape.decisionIds, ...(checked.verdict?.decisionIds ?? [])];
        acceptPlan(contract, checked.plan, checked.verdict?.dispositions ?? new Map(), context, decisionIds,
          checked.verdict?.unchecked === true ? PLAN_UNCHECKED_REASON : undefined);
        return { kind: 'accepted', plan: checked.plan, decisionIds };
      }
      // A run that failed to finish (an outage, a refused call) is run again at once (above); only a plan the planner actually returned can repeat.
      // A repeated rejected plan, or the same problems on the same targets two rounds running: the planner is
      // not converging, so the owner is asked now (whatever the repair limit) rather than repairing in a loop.
      const repeated = run.status === 'completed' && (checked.unchanged === true || repeatsRejectedPlan(rejectedPlans, checked));
      const stuck = repeated || (run.status === 'completed' && checked.plan !== undefined && sameProblemTargets(previous?.problems, checked.problems));
      if (run.status === 'completed' && checked.plan !== undefined) rejectedTexts.set(checked.text, checked.problems);
      if (stuck || (context.config.planRepairLimit > 0 && repair >= context.config.planRepairLimit)) {
        if (checked.plan === undefined) {
          return context.fail('planning', `the planner's answer was not a readable plan after ${repair} repairs: ${checked.problems.map((entry) => entry.message).join(' ')}`);
        }
        const escalation = context.escalate(
          'plan',
          'plan-unresolved',
          buildPlanEscalationQuestion(contract.id, checked.plan.goal, checked.problems, checked.text, checked.unchanged === true),
          checked.verdict?.decisionIds ?? [],
        );
        return { kind: 'awaiting-owner', plan: checked.plan, problems: checked.problems, escalation };
      }
      repair += 1;
      previous = { problems: checked.problems, previousPlan: checked.text };
      context.decide('plan-repaired', `repair ${repair}: ${checked.problems.map((entry) => entry.code).join(', ')}`, checked.verdict?.decisionIds ?? []);
      context.move('planning');
    }
  } catch (error) {
    if (isAbort(error, signal)) return { kind: 'cancelled' };
    if (error instanceof ContractInputReadDeniedError) return context.fail('planning', READ_DENIED_REASON);
    const reason = judgmentFailureReason(error);
    if (reason === undefined) throw error;
    return context.fail('judgment-unavailable', reason);
  }
}

/** A read the planning made, refused now by the owner's rules (`assertReadAccess`). */
const READ_DENIED_REASON = 'the planner may no longer read a file it read for this work: a permission rule refuses it now, so the work is not planned further. Change the rule, then ask for the work again';

/** The planner failed to finish twice running for the same reason: it is not run a third time. */
function sameFailureTwice(failure: string): string {
  return `${failure}, the same way twice running, so it is not run again`;
}

function priorOwnerReadContext(contract: Contract, deps: ContractPlannerDeps): string {
  const evidence = deps.readOwnerEvidence?.(contract, '');
  return evidence === undefined ? '' : '\nActual earlier owner source-read observations, not new requirements, semantic review approval or acceptance. Use the qualified returned scope to preserve completed work and identify genuine remaining work:\n' + JSON.stringify(ownerEvidenceForModel(evidence));
}

/** Native planning consumes durable attempt counters and semantic receipts, never an owner approval. */
async function planNativeContract(context: PlanningContext, input: PlanContractInput, route: UnitRoute, repositoryMap: string, bounds: DecompositionBounds, systemPrompt: string,
  admitted: { readonly workingDirectory: string; readonly authority: ContractInputAuthority | undefined; assertCurrent(): Promise<void>; assertView(): Promise<void>; assertReadAccess(): Promise<void> }): Promise<PlanningOutcome> {
  const { contract, deps } = context;
  const signal = input.signal ?? new AbortController().signal;
  const sourceOf = nativeContractActionSource(contract, deps.native, signal);
  const state = nativeDecisionState(contract);
  const budgetKey = 'plan';
  const rejectedPlans = new Map<string, readonly PlanProblem[]>();
  let output = state.plannerOutputs[budgetKey];
  // The owner's correction (their answer to a repeated plan) is a new planner run, never the stored output checked again.
  let needsPlan = output === undefined || input.ownerInstruction !== undefined;
  /** The output being checked is a planner failure to run again, not a plan to be revised. */
  let failedRun = false;
  /** Why the last planner run failed to finish, while the runs keep failing. */
  let lastFailure: string | undefined;
  let previous: { readonly problems: readonly PlanProblem[]; readonly previousPlan: string } | undefined;
  try {
    for (;;) {
      signal.throwIfAborted();
      await (needsPlan ? admitted.assertView() : admitted.assertCurrent());
      await admitted.assertReadAccess();
      if (needsPlan) {
        if (context.config.planRepairLimit > 0 && nativeSpent(contract, budgetKey) >= context.config.planRepairLimit + 1) {
          await decideNativeContract(contract, deps.native, { stage: 'plan', targetId: contract.id, action: 'Start another planning attempt', allowAct: false,
            state: () => ({ attempts: nativeSpent(contract, budgetKey), limit: context.config.planRepairLimit === 0 ? null : context.config.planRepairLimit + 1, reason: 'Planning budget exhausted' }), continuations: [], signal });
          return context.fail('planning', 'the planner used every attempt its budget allows without a plan that passed its checks');
        }
        const attempt = spendNative(contract, deps.native, budgetKey);
        context.setPhase(attempt === 1
          ? `Planning (attempt 1 · ${route.model})`
          : `Repairing plan (attempt ${attempt} · ${route.model}: ${formatRepairCodes(previous?.problems)})`);
        const request = buildContractPlannerRequest({ ask: contract.ask, nativeSource: contract.nativeSource, shape: contract.shape!, config: context.config,
          ...(contract.reviewInventory ? { reviewInventory: contract.reviewInventory } : {}),
          proposedUnits: input.proposedUnits, draftPlan: contract.draftPlan, repositoryMap, repair: previous,
          ...(input.ownerInstruction === undefined ? {} : { ownerInstruction: input.ownerInstruction, previousPlan: input.previousPlan }) })
          + (contract.taskEvidence ? '\nContinuation evidence, never additional requirements or authority. Preserve completed work, account for what can be reused and assign only the specific remaining work. Do not restart the full task or invent exhaustive inspection or testing requirements:\n' + contract.taskEvidence : '')
          + priorOwnerReadContext(contract, deps);
        const run = await deps.decompositionRunner.run(bindContractPlanConsumer(bindContractActionSource(bindContractInputAuthority({ goal: contract.nativeSource!.goal, workingDir: admitted.workingDirectory, systemPrompt, userPrompt: request, bounds,
          attempt: attempt === 1 ? 'initial' : 'repair', route, signal, forAgentId: contract.ownerAgentId,
          onStarted: async agentId => { await admitted.assertCurrent(); signal.throwIfAborted(); await rememberPlannerAgent(context, agentId); } }, admitted.authority), sourceOf, port => nativeContractPort(contract, deps.native, port, signal))));
        if (run.agentId !== undefined) await rememberPlannerAgent(context, run.agentId);
        signal.throwIfAborted();
        await admitted.assertCurrent();
        await admitted.assertReadAccess();
        failedRun = run.status !== 'completed';
        output = run.status === 'completed' ? run.output : JSON.stringify({ plannerFailure: runFailureReason(run), partialProposal: run.output });
        // A run that failed to finish goes to the repair decision below at once, never after a delay (the transport's
        // own tries keep the provider's Retry-After); failing the same way twice running, it is not run a third time.
        if (failedRun) {
          const failure = runFailureReason(run);
          if (failure === lastFailure) return context.fail('planning', sameFailureTwice(failure));
          lastFailure = failure;
        } else lastFailure = undefined;
        state.plannerOutputs[budgetKey] = output; deps.native?.changed(contract);
      }
      const checked = await checkPlanOwned(context, output!, nativeSpent(contract, budgetKey) - 1, signal, admitted.assertCurrent, failedRun ? undefined : rejectedPlans);
      await admitted.assertCurrent();
      // A repeated refused plan is put to the owner once: their words correct the derived plan (the native roots stay
      // fixed, and nothing approves the plan), or they stop the work. Repairing again would only meet the same objections.
      if (!failedRun && rejectedPlans.has(checked.text)) {
        if (checked.plan === undefined) return context.fail('planning', `the planner's answer was not a readable plan: ${checked.problems.map(entry => entry.message).join(' ')}`);
        const escalation = context.escalate('plan', 'plan-unresolved',
          buildNativeRepeatQuestion(contract.goal || contract.ask || checked.plan.goal, checked.problems, checked.text), checked.verdict?.decisionIds ?? [], true);
        contract.statusLine = 'The planner offered the same plan again after it was refused; it waits for you to say what to change, or to stop the work.';
        deps.native?.changed(contract);
        return { kind: 'awaiting-owner', plan: checked.plan, problems: checked.problems, escalation };
      }
      const valid = checked.problems.length === 0 && checked.plan !== undefined;
      const canRepair = context.config.planRepairLimit === 0 || nativeSpent(contract, budgetKey) < context.config.planRepairLimit + 1;
      const decisionIds = [...contract.shape!.decisionIds, ...(checked.verdict?.decisionIds ?? [])];
      context.setPhase('Confirming plan with Jev');
      const decision = await decideNativeContract(contract, deps.native, { stage: 'plan', targetId: contract.id,
        action: 'Accept this exact checked plan and schedule its derived units against the immutable original roots', allowAct: valid,
        state: () => ({ plan: checked.plan ?? null, problems: checked.problems, attempts: nativeSpent(contract, budgetKey), limit: context.config.planRepairLimit === 0 ? null : context.config.planRepairLimit + 1 }) as unknown as import('@goodvibes/judgment').EntryType,
        continuations: canRepair ? [{ id: 'repair-plan', kind: 'revise-action', description: 'Use one remaining planner attempt to revise the derived plan while preserving all original roots.' }] : [], decisionIds, signal });
      await admitted.assertCurrent();
      decision.assertCurrent();
      if (decision.decision.outcome === 'act' && checked.plan !== undefined) {
        await admitted.assertView();
        decision.assertCurrent();
        decision.recordClaim();
        acceptPlan(contract, checked.plan, checked.verdict?.dispositions ?? new Map(), context, decision.decision.judgmentDecisionIds,
          decidedWithoutModel(decision) ? PLAN_UNCHECKED_REASON : 'native Jev act on the exact checked plan');
        return { kind: 'accepted', plan: checked.plan, decisionIds: decision.decision.judgmentDecisionIds };
      }
      if (decision.decision.outcome === 'reject') return context.fail('planning', decidedWithoutModel(decision)
        ? `the plan did not pass its checks and no planner attempt is left: ${checked.problems.map(entry => entry.message).join(' ')}`
        : 'the decision model rejected the plan, and no repair was eligible');
      if (decision.continuationId !== 'repair-plan' || !canRepair) throw new Error('Native planner continuation is no longer eligible');
      decision.assertCurrent();
      if (!failedRun) rejectedPlans.set(checked.text, checked.problems);
      previous = { problems: checked.problems, previousPlan: checked.text }; needsPlan = true;
      context.decide('plan-repaired', decidedWithoutModel(decision) ? 'the plan did not pass its checks: another planner attempt repairs it' : 'Jev selected registered native plan repair', decision.decision.judgmentDecisionIds);
      context.move('planning');
    }
  } catch (error) {
    if (isAbort(error, signal)) return { kind: 'cancelled' };
    if (error instanceof ContractInputReadDeniedError) return context.fail('planning', READ_DENIED_REASON);
    const reason = judgmentFailureReason(error);
    if (reason === undefined) throw error;
    return context.fail('judgment-unavailable', reason);
  }
}

/**
 * The owner approved an unresolved plan (section 3.5): accept exactly the plan
 * the escalation showed. The owner settles its problems, but a plan the engine
 * cannot run at all is refused, and topology-only criteria are still read so
 * they are never judged.
 */
export async function acceptEscalatedPlan(
  contract: Contract,
  escalation: Escalation,
  deps: ContractPlannerDeps,
  options: { readonly signal?: AbortSignal | undefined } = {},
): Promise<EscalatedPlanOutcome> {
  if (contract.nativeSource !== undefined) return { kind: 'unrunnable', problems: [{ code: 'native-source-changed', message: 'Native plans require a fresh semantic decision; owner approval is unavailable.' }] };
  if (escalation.reason !== 'plan-unresolved') throw new Error(`escalation ${escalation.id} is not about the plan`);
  if (contract.shape === undefined) throw new Error(`contract ${contract.id} has no request shape`);
  const context = new PlanningContext(contract, deps);
  const parsed = parseContractPlan(escalation.question);
  if (!parsed.ok) return { kind: 'unrunnable', problems: parsed.problems };
  const blocking = validateContractPlan(parsed.plan, contract.ask, contract.shape, context.config, contract.nativeSource).filter((entry) => UNRUNNABLE_PLAN_PROBLEMS.has(entry.code));
  if (blocking.length > 0) return { kind: 'unrunnable', problems: blocking };
  try {
    const read = await readCriterionDispositions(parsed.plan, contract.ask, contract.shape, { ...options, nativeSource: contract.nativeSource });
    context.addJudgmentUsage(read.usage);
    // The plan checks the owner settled, the owner's reply, and the dispositions read now.
    const decisionIds = [
      ...contract.shape.decisionIds,
      ...(escalation.decisionIds ?? []),
      ...(escalation.reply?.decisionId === undefined ? [] : [escalation.reply.decisionId]),
      ...read.decisionIds,
    ];
    acceptPlan(contract, parsed.plan, read.dispositions, context, decisionIds, 'approved by the owner as it stands');
    return { kind: 'accepted', plan: parsed.plan, decisionIds };
  } catch (error) {
    if (isAbort(error, options.signal)) return { kind: 'cancelled' };
    const reason = judgmentFailureReason(error);
    if (reason === undefined) throw error;
    return context.fail('judgment-unavailable', reason);
  }
}

// ── The contract tree ─────────────────────────────────────────────────────────

/** How a plan was accepted when no decision model read it. */
const PLAN_UNCHECKED_REASON = 'the code plan checks passed; the semantic plan checks did not run because no decision model is in use or it could not read the plan, so the plan is not independently checked';

function plannedEvent(
  contractId: string,
  plan: ContractPlan,
  dispositions: ReadonlyMap<string, CriterionDispositionRuling>,
  defaultAttempts: number,
  repair: number,
  rootOrigin: 'stated' | 'derived',
): ContractEvent {
  const tree = buildPlanTree(plan, dispositions, defaultAttempts, rootOrigin);
  return {
    type: 'CONTRACT_PLANNED',
    contractId,
    goal: plan.goal,
    criteria: tree.criteria.map((criterion) => ({
      id: criterion.id,
      text: criterion.text,
      origin: criterion.origin,
      quote: criterion.quote,
      serves: criterion.serves,
      disposition: criterion.disposition,
      dispositionReason: criterion.dispositionReason,
    })),
    groups: tree.groups.map((group) => ({ id: group.id, title: group.title, kind: group.kind, dependsOn: group.dependsOn, unitIds: group.unitIds })),
    units: tree.units.map((unit) => ({ id: unit.id, groupId: unit.groupId, title: unit.title, role: unit.role, dependsOn: unit.dependsOn, attempts: unit.attempts })),
    repair,
  };
}

function derivedCriterion(criterion: PlannedDerivedCriterion, origin: CriterionOrigin): Criterion {
  return { id: criterion.id, text: criterion.text, origin, serves: [...criterion.serves],
    ...(criterion.contribution ? { contribution: { ...criterion.contribution } } : {}), disposition: 'judged', status: 'unread', readings: [] };
}

/**
 * The contract tree for a checked plan: stated criteria with their
 * dispositions (a met-by-structure criterion reads met from the start, an
 * excluded one stays unread and is never judged), groups pending or blocked
 * on their dependencies, and units pending.
 */
export function buildPlanTree(
  plan: ContractPlan,
  dispositions: ReadonlyMap<string, CriterionDispositionRuling>,
  defaultAttempts: number,
  rootOrigin: 'stated' | 'derived' = 'stated',
): { readonly goal: string; readonly criteria: Criterion[]; readonly groups: ContractGroup[]; readonly units: ContractUnit[] } {
  const criteria: Criterion[] = plan.criteria.map((criterion) => {
    const ruling = dispositions.get(criterion.id);
    return {
      id: criterion.id,
      text: criterion.text,
      origin: rootOrigin,
      quote: criterion.quote,
      serves: [],
      disposition: ruling?.disposition ?? 'judged',
      ...(ruling === undefined ? {} : { dispositionReason: ruling.reason }),
      status: ruling?.disposition === 'met-by-structure' ? 'met' : 'unread',
      readings: [],
    };
  });
  const groups: ContractGroup[] = plan.groups.map((group) => ({
    id: group.id,
    title: group.title,
    goal: group.goal,
    kind: group.kind,
    dependsOn: [...group.dependsOn],
    criteria: group.criteria.map((criterion) => derivedCriterion(criterion, 'derived')),
    unitIds: group.units.map((unit) => unit.id),
    status: group.dependsOn.length === 0 ? 'pending' : 'blocked',
    checks: [],
    fixRounds: 0,
    usage: emptyWorkItemUsage(),
  }));
  const units: ContractUnit[] = plan.groups.flatMap((group) => group.units.map((unit): ContractUnit => {
    if (!isUnitRole(unit.role)) throw new Error(`unit ${unit.id} has role "${unit.role}", which the code checks refuse`);
    return {
      id: unit.id,
      groupId: group.id,
      title: unit.title,
      goal: unit.goal,
      brief: unit.brief,
      role: unit.role,
      dependsOn: [...unit.dependsOn],
      files: [...unit.files],
      attempts: effectiveAttempts(unit, defaultAttempts),
      criteria: unit.criteria.map((criterion) => derivedCriterion(criterion, unit.role === 'integration' ? 'integration' : 'derived')),
      status: 'pending',
      agentIds: [],
      checks: [],
      nudges: [],
      fixRounds: 0,
      freshAgents: 0,
      transportRetries: 0,
      touchedPaths: [],
      usage: emptyWorkItemUsage(),
    };
  }));
  return { goal: plan.goal, criteria, groups, units };
}

const PLANNING_STATUSES: ReadonlySet<ContractStatus> = new Set(['queued', 'shaping', 'planning', 'checking-plan']);
const UNSTARTED_WORK: ReadonlySet<string> = new Set(['pending', 'blocked']);

/**
 * A plan replaces the whole tree, so it may land only while the contract is
 * still planning and none of its work has started; a late planner result or
 * owner approval must not wipe groups that agents are already working in.
 */
function assertPlanReplaceable(contract: Contract): void {
  // An owner wait is judged by where the contract was before it (the same reading a resume uses).
  const status = contract.status === 'awaiting-owner' ? contract.statusBeforeOwner ?? (contract.groups.length > 0 ? 'running' : 'planning') : contract.status;
  const started = [...contract.groups, ...contract.units].find(entry => !UNSTARTED_WORK.has(entry.status));
  if (PLANNING_STATUSES.has(status) && started === undefined) return;
  const why = started === undefined ? `it is ${contract.status}` : `${started.id} is already ${started.status}`;
  throw new Error(`Contract ${contract.id} is past planning and cannot accept a new plan: ${why}. Amend the running plan or cancel the contract instead.`);
}

function formatRepairCodes(problems: readonly PlanProblem[] | undefined): string {
  if (!problems || problems.length === 0) return 'plan issues';
  const codes = [...new Set(problems.map((problem) => problem.code))];
  return codes.length <= 3 ? codes.join(', ') : `${codes.slice(0, 3).join(', ')} +${codes.length - 3}`;
}

/**
 * Makes the plan the contract tree and records the `plan-accepted` decision
 * with every decision id behind it. The status is left for the runner, which
 * moves the contract to `running` once its groups are created.
 */
function acceptPlan(
  contract: Contract,
  plan: ContractPlan,
  dispositions: ReadonlyMap<string, CriterionDispositionRuling>,
  context: PlanningContext,
  decisionIds: readonly string[],
  how = 'every plan check passed',
): void {
  assertPlanReplaceable(contract);
  context.setPhase(undefined);
  const tree = buildPlanTree(plan, dispositions, context.config.defaultAttempts, hasDerivedAcceptanceChecks(contract.originalSource) ? 'derived' : 'stated');
  if (contract.nativeSource === undefined) {
    contract.goal = tree.goal;
    contract.criteria = tree.criteria;
  } else {
    assertNativeContractSource(contract);
  }
  contract.groups = tree.groups;
  if (plan.reviewExclusions) contract.reviewExclusions = plan.reviewExclusions.map(exclusion => ({ files: [...exclusion.files], reason: exclusion.reason }));
  else delete contract.reviewExclusions;
  contract.units = tree.units;
  const excluded = tree.criteria.filter((criterion) => criterion.disposition === 'excluded').length;
  const structural = tree.criteria.filter((criterion) => criterion.disposition === 'met-by-structure').length;
  const notes = [
    `${tree.units.length} unit${tree.units.length === 1 ? '' : 's'} in ${tree.groups.length} group${tree.groups.length === 1 ? '' : 's'}`,
    ...(excluded > 0 ? [`${excluded} ${excluded === 1 ? 'criterion' : 'criteria'} excluded: requires an agent arrangement`] : []),
    ...(structural > 0 ? [`${structural} ${structural === 1 ? 'criterion' : 'criteria'} met by the plan's structure`] : []),
  ];
  context.decide('plan-accepted', `${how}; ${notes.join('; ')}`, decisionIds);
}
