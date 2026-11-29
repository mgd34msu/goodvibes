import { judgedOrNot } from './judged-or-not.js';
import { nativeContractSourceData } from './native-source.js';
import { agentBriefFidelity } from '../agents/brief-fidelity.js';
import { hasDerivedAcceptanceChecks } from './owned-source.js';
/**
 * The Jev checks on a plan (docs/design/contract-runner.md section 3.4), run
 * after the code checks pass, a few at a time: each criterion traces to the
 * user's words, no stated requirement is missing, each criterion is checkable
 * and not only about agent layout, each unit's role, and no unit narrows the
 * scope it serves. The readings are folded here, in code, into plan problems
 * and criterion dispositions.
 *
 * A planning session hands every round the same `PlanCheckCache`: a reading
 * is keyed by the exact input it read, so a repair round asks again only about
 * the criteria and units the planner changed (a Map lookup per item instead of
 * a request).
 */
import { nativeContractPort, type NativeContractServices } from './native-decisions.js';
import type { Contract } from './types.js';
import { captureJudgmentPort } from '@goodvibes/engine/errors';
import { assertJudgmentInput } from '../gate/judgment-input.js';
import { prepareJudgmentResult, retainStrictJudgmentJson } from '../gate/judgment-result.js';
import { type JudgmentPort, type YesNoReading } from '@goodvibes/judgment';
import type { PlanCheck } from '../../events/contract.js';
import { criterionShape } from './batteries/criterion-shape.js';
import { criterionTrace, traceClaim } from './batteries/criterion-trace.js';
import { planCoverage, type CoveragePart } from './batteries/plan-coverage.js';
import { delegationForbidden, saysYesAtAct } from './batteries/request-shape.js';
import { unitShape, unitShapeInput, VERIFICATION_ROLES, type RequirementReading, type UnitShapeInput, type UnitShapeRole } from './batteries/unit-shape.js';
import { findParallelGroup, planUnits, type ContractPlan, type PlannedStatedCriterion, type PlannedUnit, type PlanProblem } from './plan-schema.js';
import type { CriterionDisposition, NativeContractSource, RequestShape } from './types.js';

/** Decision-log sites, one per check. */
export const PLAN_CHECK_SITES = {
  'criterion-trace': 'contract.plan-checks.criterion-trace',
  'plan-coverage': 'contract.plan-checks.plan-coverage',
  'criterion-shape': 'contract.plan-checks.criterion-shape',
  'unit-shape': 'contract.plan-checks.unit-shape',
} as const satisfies Partial<Record<PlanCheck, string>>;

export type JevPlanCheck = keyof typeof PLAN_CHECK_SITES;

/** The disposition reason for a topology-only criterion the plan cannot satisfy (section 3.4). */
export const EXCLUDED_TOPOLOGY_REASON = 'requires an agent arrangement this plan does not use';

/** A criterion code does not judge, and why. */
export interface CriterionDispositionRuling {
  readonly disposition: Exclude<CriterionDisposition, 'judged'>;
  readonly reason: string;
}

/** One Jev check's result, as CONTRACT_PLAN_CHECKED reports it. */
export interface PlanCheckReport {
  readonly check: JevPlanCheck;
  readonly passed: boolean;
  readonly problems: readonly PlanProblem[];
  readonly decisionIds: readonly string[];
}

export interface PlanCheckUsage {
  readonly calls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/** Every Jev check folded into one verdict on the plan. */
export interface PlanVerdict {
  readonly problems: readonly PlanProblem[];
  /** Criteria that are not judged, by id; every other criterion is judged. */
  readonly dispositions: ReadonlyMap<string, CriterionDispositionRuling>;
  readonly reports: readonly PlanCheckReport[];
  readonly decisionIds: readonly string[];
  readonly usage: PlanCheckUsage;
  /** Set when no decision model is in use: only the code checks ran, so the plan is not independently checked. */
  readonly unchecked?: true;
}

export interface PlanCheckOptions {
  readonly originalSource?: import('../permissions/autonomous.js').AutonomousToolSource | undefined;
  readonly native?: { readonly contract: Contract; readonly services: NativeContractServices | undefined } | undefined;
  /** Native trace and coverage are exact structural checks, never model-generated requirements. */
  readonly nativeSource?: NativeContractSource | undefined;
  readonly signal?: AbortSignal | undefined;
  /** The planning session's readings by exact input; absent, every item is read. */
  readonly cache?: PlanCheckCache | undefined;
}

/** Readings of one planning session, keyed by the exact input each read. */
export type PlanCheckCache = Map<string, unknown>;

export function createPlanCheckCache(): PlanCheckCache {
  return new Map();
}

/**
 * The reading for `key`: from the session's cache when this exact input was
 * read in an earlier round, else read now and kept. `fresh` is false for a
 * reused reading, whose request, usage and logged action belong to the round
 * that made it.
 */
async function reading<T>(options: PlanCheckOptions, key: readonly unknown[], read: () => Promise<T>): Promise<{ readonly value: T; readonly fresh: boolean }> {
  const cache = options.nativeSource === undefined ? options.cache : undefined;
  if (cache === undefined) return { value: await read(), fresh: true };
  const id = JSON.stringify(key);
  if (cache.has(id)) return { value: cache.get(id) as T, fresh: false };
  const value = await read();
  cache.set(id, value);
  return { value, fresh: true };
}

type Usage = { readonly inputTokens: number; readonly outputTokens: number };

/** What one check's reads produced before folding. */
interface CheckOutput {
  readonly problems: PlanProblem[];
  readonly decisionIds: string[];
  readonly usages: Usage[];
}

function emptyOutput(): CheckOutput {
  return { problems: [], decisionIds: [], usages: [] };
}

function record(output: CheckOutput, decisionId: string | undefined, usage: Usage | undefined): void {
  if (decisionId !== undefined) output.decisionIds.push(decisionId);
  if (usage !== undefined) output.usages.push(usage);
}

function callOptions(site: string, options: PlanCheckOptions): { readonly site: string; readonly signal?: AbortSignal } {
  return { site, ...(options.signal === undefined ? {} : { signal: options.signal }) };
}

// ── Criteria trace to the user's words ────────────────────────────────────────

function traceProblemMessage(criterion: PlannedStatedCriterion, fidelity: string): string {
  switch (fidelity) {
    case 'fabricated':
      return `The quote for ${criterion.id} is not in the user's request; quote their exact words.`;
    case 'contradicted':
      return `Criterion ${criterion.id} ("${criterion.text}") goes against what the user's request says; restate it as the user asked.`;
    case 'unsupported':
      return `Criterion ${criterion.id} ("${criterion.text}") is not something the user's request asks for; remove it, or tie it to what the user said.`;
    default:
      return `It is not clear that the user's request asks for criterion ${criterion.id} ("${criterion.text}"); restate it closer to the user's words.`;
  }
}

async function checkTrace(port: JudgmentPort, plan: ContractPlan, ask: string, options: PlanCheckOptions): Promise<CheckOutput> {
  const output = emptyOutput();
  const site = PLAN_CHECK_SITES['criterion-trace'];
  const results = await Promise.all(plan.criteria.map(async (criterion) => {
    const claim = hasDerivedAcceptanceChecks(options.originalSource)
      ? `This derived acceptance check faithfully operationalizes the original goal without adding or narrowing requirements: ${criterion.text}`
      : traceClaim(criterion.text);
    const read = await reading(options, ['trace', claim, ask, criterion.quote], () => criterionTrace.check(port, claim, ask, criterion.quote, callOptions(site, options)));
    return { criterion, result: read.value, fresh: read.fresh };
  }));
  for (const { criterion, result, fresh } of results) {
    record(output, result.decisionId, fresh ? result.usage : undefined);
    const traced = result.fidelity === 'supported';
    if (fresh) result.recordAction(traced ? 'traced' : 'repair: untraced');
    if (!traced) output.problems.push({ code: 'untraced', targetId: criterion.id, message: traceProblemMessage(criterion, result.fidelity) });
  }
  return output;
}

// ── No stated requirement missing ─────────────────────────────────────────────

/** How a criterion is named in a problem message. */
const named = (criteria: readonly { readonly id: string; readonly text: string }[]): string =>
  criteria.map((criterion) => `${criterion.id} ("${criterion.text}")`).join(', ');

/** The planner's repair for one part of the request that did not clear. */
function coverageProblem(part: CoveragePart): PlanProblem {
  const sure = part.reading.verdict === 'yes';
  if (part.kind === 'unquoted') {
    return {
      code: 'uncovered-requirement',
      message: sure
        ? `The user's words "${part.words}" state a requirement, limit or preference that no contract criterion quotes; add a criterion for it, quoting those words.`
        : `It is not clear whether the user's words "${part.words}" state a requirement, limit or preference; if they do, add a criterion for it, quoting those words.`,
    };
  }
  const plural = part.criteria.length > 1;
  return {
    code: 'uncovered-requirement',
    targetId: part.criteria[0]!.id,
    message: sure
      ? `Contract ${plural ? 'criteria' : 'criterion'} ${named(part.criteria)} require${plural ? '' : 's'} less than the user's words "${part.words}" ask for; restate ${plural ? 'them' : 'it'} to require all of it, in the user's words.`
      : `It is not clear that contract ${plural ? 'criteria' : 'criterion'} ${named(part.criteria)} require${plural ? '' : 's'} all that the user's words "${part.words}" ask for; restate ${plural ? 'them' : 'it'} in the user's words.`,
  };
}

/** Rank the two answers; uncertainty alone is not a missing requirement. */
async function checkCoverage(port: JudgmentPort, plan: ContractPlan, ask: string, options: PlanCheckOptions): Promise<CheckOutput> {
  const output = emptyOutput();
  const read = await reading(options, ['coverage', ask, plan.criteria], () => planCoverage.read(port, { request: ask, criteria: plan.criteria }, callOptions(PLAN_CHECK_SITES['plan-coverage'], options)));
  const run = read.value;
  record(output, run.decisionId, read.fresh ? run.usage : undefined);
  const open = run.parts.filter((part) => part.reading.probability > 0.5);
  output.problems.push(...open.map(coverageProblem));
  if (read.fresh) run.recordAction(open.length > 0 ? `repair: uncovered requirement (${open.length} of ${run.parts.length} parts)` : `covered`);
  return output;
}

// ── Criterion is checkable and not topology-only ──────────────────────────────

/** The reason a solo criterion is met in session mode. */
export const SESSION_MODE_REASON = "met by the plan's structure: session mode, where the session does the work itself and no sub-agent is spawned";

/**
 * The disposition a topology-only criterion gets: met by structure when the
 * plan's arrangement is the one it asks for, else excluded. A criterion asking
 * for one agent to work alone (`solo` yes at act) is met when the contract
 * runs in session mode, under the runner's own rule (`delegationForbidden`,
 * section 6.6); any other is met by the plan's parallel group when the plan
 * honours a parallel request.
 */
function topologyRuling(plan: ContractPlan, shape: RequestShape, solo: YesNoReading): CriterionDispositionRuling {
  if (solo.verdict === 'yes' && solo.outcome === 'act' && delegationForbidden(shape)) return { disposition: 'met-by-structure', reason: SESSION_MODE_REASON };
  const parallel = saysYesAtAct(shape.requests_parallel_agents) ? findParallelGroup(plan) : undefined;
  return parallel === undefined
    ? { disposition: 'excluded', reason: EXCLUDED_TOPOLOGY_REASON }
    : { disposition: 'met-by-structure', reason: `met by the plan's structure: group ${parallel.id} runs its units in parallel` };
}

async function readCriterionShapes(
  port: JudgmentPort,
  plan: ContractPlan,
  ask: string,
  shape: RequestShape,
  options: PlanCheckOptions,
): Promise<CheckOutput & { readonly dispositions: Map<string, CriterionDispositionRuling> }> {
  const output = { ...emptyOutput(), dispositions: new Map<string, CriterionDispositionRuling>() };
  const site = PLAN_CHECK_SITES['criterion-shape'];
  const runs = await Promise.all(plan.criteria.map(async (criterion) => {
    const state = { request: ask, criterion: criterion.text, ...(options.nativeSource === undefined ? options.originalSource ? { originalSource: { goal: options.originalSource.goal, criteria: [...options.originalSource.criteria] } } : {} : { nativeSource: nativeContractSourceData(options.nativeSource) }) };
    const read = await reading(options, ['shape', state], () => criterionShape.run(port, state, callOptions(site, options)));
    return { criterion, run: read.value, fresh: read.fresh };
  }));
  for (const { criterion, run, fresh } of runs) {
    record(output, run.result.decisionId, fresh ? run.result.usage : undefined);
    const { checkable, topology_only: topologyOnly, solo } = run.readings;
    // A topology-only criterion is met or missed by the plan's shape, so it is
    // never judged; that it cannot be checked from the work is expected.
    if (options.nativeSource === undefined && options.originalSource === undefined && topologyOnly.verdict === 'yes' && topologyOnly.outcome === 'act') {
      const ruling = topologyRuling(plan, shape, solo);
      output.dispositions.set(criterion.id, ruling);
      if (fresh) run.recordAction(ruling.disposition);
      continue;
    }
    const notCheckable = checkable.probability < 0.5;
    if (fresh) run.recordAction(notCheckable ? 'repair: not checkable' : 'judged');
    if (notCheckable) {
      output.problems.push({
        code: 'not-checkable',
        targetId: criterion.id,
        message: `Criterion ${criterion.id} ("${criterion.text}") has not been established as checkable from the finished work; restate it as something its files, output or a command can show.`,
      });
    }
  }
  return output;
}

// ── Unit role and scope ───────────────────────────────────────────────────────

/**
 * Whether Jev's role reading agrees with the planner's role field.
 * `plan-schema` structurally mandates `role: "integration"` for the final
 * combining unit of every multi-unit contract (whether it integrates code,
 * design, research, or a read-only review), so `integration` agrees with any
 * semantic role read from its brief.
 */
export function roleAgrees(planned: string, read: UnitShapeRole): boolean {
  if (planned === 'integration') return true;
  // Reviewing, testing and verifying existing work are valid read-only
  // deliverables. They use the research execution role, not a veto on review.
  if (VERIFICATION_ROLES.includes(read)) return planned === 'research';
  return planned === read;
}

/** What `contract.unit-shape` reads for one unit: the unit, the other units with their criteria, and the contract criteria it serves. */
export function unitShapeState(plan: ContractPlan, unit: PlannedUnit): UnitShapeInput {
  return unitShapeInput(plan.goal, plan.criteria, planUnits(plan), unit);
}

/** The planner's repair for a unit with requirements whose narrows reading leans yes. */
function narrowsProblem(unit: PlannedUnit, leaning: readonly RequirementReading[]): PlanProblem {
  const sure = leaning.some((entry) => entry.reading.verdict === 'yes');
  const plural = leaning.length > 1;
  const which = `contract ${plural ? 'criteria' : 'criterion'} ${named(leaning)}`;
  return {
    code: 'narrows',
    targetId: unit.id,
    message: sure
      ? `Unit ${unit.id} ("${unit.title}") does less than ${which} require${plural ? '' : 's'} (fewer items, a smaller area or a weaker standard), and no other unit does the rest; widen it to all that ${plural ? 'they require' : 'it requires'}, or add the missing work.`
      : `It is not clear that unit ${unit.id} ("${unit.title}") or another unit does all that ${which} require${plural ? '' : 's'}; state that full scope in the unit's brief and criteria.`,
  };
}

async function checkUnits(port: JudgmentPort, plan: ContractPlan, options: PlanCheckOptions): Promise<CheckOutput> {
  const output = emptyOutput();
  const site = PLAN_CHECK_SITES['unit-shape'];
  const runs = await Promise.all(planUnits(plan).map(async (unit) => {
    const state = { ...unitShapeState(plan, unit), ...(plan.reviewExclusions ? { reviewExclusions: plan.reviewExclusions } : {}), ...(options.nativeSource === undefined ? options.originalSource ? { originalSource: { goal: options.originalSource.goal, criteria: [...options.originalSource.criteria] } } : {} : { nativeSource: nativeContractSourceData(options.nativeSource) }) };
    // The unit's rendered input (its brief, its criteria, the other units and the criteria it serves) is the key.
    const read = await reading(options, ['unit', state], () => unitShape.read(port, state, callOptions(site, options)));
    return { unit, run: read.value, fresh: read.fresh };
  }));
  for (const { unit, run, fresh } of runs) {
    record(output, run.decisionId, fresh ? run.usage : undefined);
    const { role, narrows, acceptanceProblem } = run;
    const found: PlanProblem[] = [];
    if (acceptanceProblem.probability > 0.5) {
      found.push({ code: 'not-checkable', targetId: unit.id,
        message: `Repair unit ${unit.id}'s derived acceptance criteria: describe independently checkable substantive work, separate independent obligations, remove circular host-approval prerequisites, and ensure contribution classifications and verification methods reflect the original requested behavior. Required functionality and its necessary dependencies need relevant behavior checks; routine setup or optional labels cannot excuse missing work. Preserve all original requirements and required work.` });
    }
    if (role.outcome === 'act' && !roleAgrees(unit.role, role.choice)) {
      found.push({
        code: 'role-mismatch',
        targetId: unit.id,
        message: `Unit ${unit.id} ("${unit.title}") has role "${unit.role}", but the reading did not establish agreement with its brief; clarify the role and brief.`,
      });
    }
    const unresolved = narrows.filter(entry => entry.reading.probability > 0.5
      && !(entry.hostCovered?.verdict === 'yes' && entry.hostCovered.outcome === 'act'));
    if (unresolved.length > 0) found.push(narrowsProblem(unit, unresolved));
    if (fresh) run.recordAction(found.length === 0 ? 'unit accepted' : `repair: ${found.map((entry) => entry.code).join(', ')}`);
    output.problems.push(...found);
  }
  return output;
}

// ── Folding ───────────────────────────────────────────────────────────────────

function report(check: JevPlanCheck, output: CheckOutput): PlanCheckReport {
  return { check, passed: output.problems.length === 0, problems: output.problems, decisionIds: output.decisionIds };
}

function totalUsage(outputs: readonly CheckOutput[]): PlanCheckUsage {
  const usages = outputs.flatMap((output) => output.usages);
  return {
    calls: usages.length,
    inputTokens: usages.reduce((sum, usage) => sum + usage.inputTokens, 0),
    outputTokens: usages.reduce((sum, usage) => sum + usage.outputTokens, 0),
  };
}

/** The port every plan check reads through. */
function planCheckOwner(options: PlanCheckOptions, evidence: object) {
  const taskEvidence = options.native?.contract.taskEvidence;
  const original = retainStrictJudgmentJson({ ...evidence, originalSource: options.originalSource, taskEvidence });
  assertJudgmentInput(original.snapshot);
  const native = options.native, signal = options.signal, nativeSource = options.nativeSource, originalSource = options.originalSource;
  const owner = captureJudgmentPort('contract.plan-checks', { signal, prepareResultCapture: prepareJudgmentResult,
    assertCurrent() {
      original.assertCurrent();
      if (options.native?.contract.taskEvidence !== taskEvidence) throw new Error('Plan continuation evidence changed');
      if (options.native !== native || options.signal !== signal || options.nativeSource !== nativeSource || options.originalSource !== originalSource) throw new Error('Plan check ownership changed');
    } });
  return { assertCurrent: owner.assertCurrent,
    port: native === undefined ? owner.port : nativeContractPort(native.contract, native.services, owner.port, owner.signal) };
}

/** Check the actual generated plan, including when the planner broadens a
 * focused assignment. The original requirements remain fully binding. */
async function checkRepairContinuation(port: JudgmentPort, plan: ContractPlan, ask: string, options: PlanCheckOptions): Promise<CheckOutput> {
  const output = emptyOutput(), repairContext = options.native?.contract.taskEvidence;
  if (!repairContext?.includes('"kind":"completion-repair"')) return output;
  const run = await agentBriefFidelity.runSome(port, { originalUserRequest: ask, repairContext,
    specialistAssignments: planUnits(plan).map(unit => ({ task: [unit.title, unit.goal, unit.brief].join('\n') })) } as never,
    ['repair_restart'], callOptions(agentBriefFidelity.name, options));
  record(output, run.result.decisionId, run.result.usage);
  // An absent reading is not an acceptance: the plan is sent back for repair.
  const restart = run.readings.repair_restart;
  const accepted = restart !== undefined && restart.verdict === 'no' && restart.outcome === 'act';
  run.recordAction(accepted ? 'Continue only the remaining work while retaining completed results.' : 'Repair this plan before execution: account for reusable results and assign only the specific remaining work.');
  if (!accepted) output.problems.push({ code: 'uncovered-requirement', message: 'Completion repair is not a fresh task. Identify and preserve completed inspections, findings and artifacts; establish the specific remaining work from primary receipts and assign only that work. Do not replace the existing report or require a new full review without evidence that the affected work must be reopened.' });
  return output;
}

/** Plan-check requests in flight at once: a plan with many criteria and units must not burst the provider. */
const PLAN_CHECK_CONCURRENCY = 4;

/** `port` with at most `limit` requests in flight; the rest wait their turn in order. */
function concurrencyLimited(port: JudgmentPort, limit: number): JudgmentPort {
  let active = 0;
  const waiting: (() => void)[] = [];
  return {
    get model() { return port.model; },
    async ask(request) {
      // A finished request hands its slot straight to the next waiter.
      if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
      else active += 1;
      try { return await port.ask(request); }
      finally { const next = waiting.shift(); if (next) next(); else active -= 1; }
    },
    ...(port.recorder === undefined ? {} : { recorder: port.recorder }),
    ...(port.health === undefined ? {} : { health: port.health.bind(port) }),
    ...(port.revision === undefined ? {} : { revision: port.revision.bind(port) }),
  };
}

const NO_USAGE: PlanCheckUsage = Object.freeze({ calls: 0, inputTokens: 0, outputTokens: 0 });

/**
 * Runs every Jev plan check, at most PLAN_CHECK_CONCURRENCY requests at once,
 * and folds the readings into problems and dispositions. Call it only on a
 * plan whose code checks passed. With no decision model in use the planner's
 * plan stands on its code checks: no problems, every criterion judged, and the
 * verdict marked `unchecked`.
 */
export function runPlanChecks(plan: ContractPlan, ask: string, shape: RequestShape, options: PlanCheckOptions = {}): Promise<PlanVerdict> {
  // A plan the decision model could not check stands on its code checks, as with none in use.
  return judgedOrNot('contract.plan-checks', () => runPlanChecksWithModel(plan, ask, shape, options),
    (): PlanVerdict => ({ problems: [], dispositions: new Map<string, CriterionDispositionRuling>(), reports: [], decisionIds: [], usage: NO_USAGE, unchecked: true }));
}

async function runPlanChecksWithModel(plan: ContractPlan, ask: string, shape: RequestShape, options: PlanCheckOptions): Promise<PlanVerdict> {
  const owner = planCheckOwner(options, { plan, ask, shape });
  const port = concurrencyLimited(owner.port, PLAN_CHECK_CONCURRENCY);
  const derived = hasDerivedAcceptanceChecks(options.originalSource);
  const checkRootMeaning = options.nativeSource === undefined && (options.originalSource === undefined || derived);
  const emptyShapes = (): CheckOutput & { readonly dispositions: Map<string, CriterionDispositionRuling> } => ({ ...emptyOutput(), dispositions: new Map<string, CriterionDispositionRuling>() });
  const [trace, coverage, shapes, units, continuation] = await Promise.all([
    checkRootMeaning ? checkTrace(port, plan, ask, options) : emptyOutput(),
    checkRootMeaning ? checkCoverage(port, plan, ask, options) : emptyOutput(),
    // Immutable native/original root criteria cannot be restated by the planner;
    // reporting `not-checkable` on them deadlocks against checkNativeSourcePlan.
    // Derived unit criteria and coverage of those roots are still checked by checkUnits.
    checkRootMeaning ? readCriterionShapes(port, plan, ask, shape, options) : emptyShapes(),
    checkUnits(port, plan, options),
    checkRepairContinuation(port, plan, ask, options),
  ]);
  owner.assertCurrent();
  units.problems.push(...continuation.problems); units.decisionIds.push(...continuation.decisionIds); units.usages.push(...continuation.usages);
  if (derived && !plan.criteria.some(criterion => !shapes.dispositions.has(criterion.id))) {
    shapes.problems.push({ code: 'no-criteria', message: 'A goal-only source requires nonempty judged planner-derived acceptance checks; structural or absent checks cannot complete its goal.' });
  }
  const outputs = [trace, coverage, shapes, units];
  const reports = [
    ...(checkRootMeaning ? [report('criterion-trace', trace), report('plan-coverage', coverage), report('criterion-shape', shapes)] : []),
    report('unit-shape', units),
  ];
  return {
    problems: reports.flatMap((entry) => entry.problems),
    dispositions: shapes.dispositions,
    reports,
    decisionIds: outputs.flatMap((output) => output.decisionIds),
    usage: totalUsage(outputs),
  };
}

/**
 * Only the unit checks (role and scope), for a planned-fix group:
 * its criteria trace to criteria that already trace to the user, so
 * trace and coverage are not asked again. With no decision model in use the
 * fix plan stands on its code checks (no problems).
 */
export function runUnitShapeChecks(
  plan: ContractPlan,
  options: PlanCheckOptions = {},
): Promise<{ readonly problems: readonly PlanProblem[]; readonly decisionIds: readonly string[]; readonly usage: PlanCheckUsage }> {
  return judgedOrNot('contract.plan-checks.unit-shape', () => runUnitShapeChecksWithModel(plan, options), () => ({ problems: [], decisionIds: [], usage: NO_USAGE }));
}

async function runUnitShapeChecksWithModel(
  plan: ContractPlan,
  options: PlanCheckOptions,
): Promise<{ readonly problems: readonly PlanProblem[]; readonly decisionIds: readonly string[]; readonly usage: PlanCheckUsage }> {
  const owner = planCheckOwner(options, { plan });
  const units = await checkUnits(owner.port, plan, options);
  owner.assertCurrent();
  return { problems: units.problems, decisionIds: units.decisionIds, usage: totalUsage([units]) };
}

/**
 * Only the dispositions, for a plan the owner approved as it stands: the
 * owner settles the plan's problems, but which criteria are topology-only is
 * still read, since those are never judged. With no decision model in use
 * nothing is read and every criterion stays judged.
 */
export function readCriterionDispositions(
  plan: ContractPlan,
  ask: string,
  shape: RequestShape,
  options: PlanCheckOptions = {},
): Promise<{ readonly dispositions: ReadonlyMap<string, CriterionDispositionRuling>; readonly decisionIds: readonly string[]; readonly usage: PlanCheckUsage }> {
  return judgedOrNot('contract.plan-checks.dispositions', () => readCriterionDispositionsWithModel(plan, ask, shape, options), () => ({ dispositions: new Map<string, CriterionDispositionRuling>(), decisionIds: [], usage: NO_USAGE }));
}

async function readCriterionDispositionsWithModel(
  plan: ContractPlan,
  ask: string,
  shape: RequestShape,
  options: PlanCheckOptions,
): Promise<{ readonly dispositions: ReadonlyMap<string, CriterionDispositionRuling>; readonly decisionIds: readonly string[]; readonly usage: PlanCheckUsage }> {
  const owner = planCheckOwner(options, { plan, ask, shape });
  const shapes = await readCriterionShapes(owner.port, plan, ask, shape, options);
  owner.assertCurrent();
  return { dispositions: shapes.dispositions, decisionIds: shapes.decisionIds, usage: totalUsage([shapes]) };
}
