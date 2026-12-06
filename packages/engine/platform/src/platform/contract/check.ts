import { judgedOrNot } from './judged-or-not.js';
/**
 * One check of a unit:
 * evidence in, Jev readings, an outcome out.
 *
 * Jev reads each criterion and the goal (`contract.unit-judge`) and the
 * quality items (`contract.unit-quality`) in two concurrent requests. Code
 * then maps each reading to a verdict by its band (4.5, the mapping declared
 * beside the bands in batteries/unit-judge.ts and batteries/unit-quality.ts)
 * and folds verdicts,
 * gate results and claim verification into the result (4.6), with regression
 * and stall rules from progress.ts. Gates and claims are deterministic inputs:
 * a failing gate or an unverified claim is a nudge whatever the readings say.
 * A pass is the only way a unit reaches `passed`, and it needs every judged
 * criterion and the goal read met at act, every quality item clean, gates
 * passed and claims verified. With no decision model in use, code decides the
 * check from the gates and claims alone, and its readings say the work was not
 * independently checked.
 *
 * Unmet criteria get a severity reading (`contract.unmet-severity`) after the
 * nudge goes out, so it never delays one. The reasons and passage locators a
 * completion nudge carries are read side by side (one round trip); a mid-run
 * nudge carries none.
 */
import { nativeContractPort, type NativeContractServices } from './native-decisions.js';
import { assignedReviewPaths, reviewProjectPath } from './review-inventory.js';
import { reviewedFileFromObservation } from './review-file-observations.js';
import type { Contract } from './types.js';
import { estimateTokens, hashState, type EntryType, type JudgmentPort, type YesNoReading } from '@goodvibes/judgment';
import { judgmentPort } from '@goodvibes/engine/errors';
import { saysYesAtAct } from './batteries/request-shape.js';
import { criterionVerdict, UNIT_JUDGES } from './batteries/unit-judge.js';
import { midRunNudgeItems, qualityVerdict, unitQuality, type QualityVerdict } from './batteries/unit-quality.js';
import { unmetSeverity } from './batteries/unmet-severity.js';
import { unmetGap, UNMET_GAP_SENTENCES } from './batteries/unmet-gap.js';
import { responseFinding } from '../core/batteries/response-finding.js';
import { boundedPassageCandidates } from '../core/response-completion-findings.js';
import type { ContractAcceptanceStakes, ContractConfig } from './config.js';
import { judgeState, qualityState, type UnitEvidence } from './evidence.js';
import { failedGates, refreshGateResults, unverifiedGateAdvice, unverifiedGates } from './gates.js';
import { buildNudge, checkNumberOf, type NudgeFindings } from './nudge.js';
import {
  consecutiveUnsettledChecks,
  detectStall,
  findRegressions,
  standingOf,
  type Regression,
  type StallReason,
} from './progress.js';
import {
  QUALITY_ITEMS,
  type CheckResult,
  type CheckTrigger,
  type ContractUnit,
  type ContractView,
  type CriterionReading,
  type CriterionSeverity,
  type CriterionVerdict,
  type JudgmentUsage,
  type NudgeKind,
  type QualityItem,
  type UnitCheck,
  type YesNoVerdict,
} from './types.js';

/** Decision sites, as the decision log records them. */
export const CHECK_SITES = {
  judge: 'contract.check.unit-judge',
  quality: 'contract.check.unit-quality',
  severity: 'contract.check.unmet-severity',
  gap: 'contract.check.unmet-gap',
} as const;

/** The settings a check reads. */
export interface CheckSettings {
  readonly acceptanceStakes: ContractAcceptanceStakes;
  readonly evidenceNudgeLimit: number;
  readonly stallLimit: number;
  readonly maxNudgesPerUnit: number;
}

export function checkSettings(config: ContractConfig): CheckSettings {
  const { acceptanceStakes, evidenceNudgeLimit, stallLimit, maxNudgesPerUnit } = config;
  return { acceptanceStakes, evidenceNudgeLimit, stallLimit, maxNudgesPerUnit };
}

// ── Readings to verdicts (4.5) ────────────────────────────────────────────────

// The mappings live beside the bands; re-exported for the modules that read verdicts through this one.
export { criterionVerdict, qualityVerdict, type QualityVerdict };

/** Whether a unit has to change files: implementation units do (unless writing is forbidden),
 * and integration units do unless writing is forbidden or the contract is a project review
 * (where integration synthesizes read-only review findings without mutating repository files). */
export function unitMustWrite(contract: Pick<ContractView, 'shape'>, unit: Pick<ContractUnit, 'role'>): boolean {
  const forbidsWriting = contract.shape?.forbids_writing;
  const writingForbidden = forbidsWriting !== undefined && saysYesAtAct(forbidsWriting);
  if (writingForbidden) return false;
  if (unit.role === 'implement') return true;
  const isProjectReview = contract.shape?.project_review !== undefined && saysYesAtAct(contract.shape.project_review);
  return unit.role === 'integration' && !isProjectReview;
}

// ── Usage ─────────────────────────────────────────────────────────────────────

export function emptyJudgmentUsage(): JudgmentUsage {
  return { calls: 0, inputTokens: 0, outputTokens: 0 };
}

/** The port, counting every call's tokens into `usage` for the contract's judgment roll-up. */
export function meteredPort(port: JudgmentPort, usage: JudgmentUsage): JudgmentPort {
  return {
    model: port.model,
    ...(port.recorder === undefined ? {} : { recorder: port.recorder }),
    async ask(request) {
      const result = await port.ask(request);
      usage.calls += 1;
      usage.inputTokens += result.usage.inputTokens;
      usage.outputTokens += result.usage.outputTokens;
      return result;
    },
  };
}

// ── One check ─────────────────────────────────────────────────────────────────

export interface UnitCheckInput {
  /** Host-owned non-executing settlement lifetime. Never provided by contract input. */
  readonly checkPort?: JudgmentPort | undefined;
  readonly native?: { readonly contract: Contract; readonly services: NativeContractServices | undefined } | undefined;
  readonly contract: Pick<ContractView, 'shape' | 'nativeSource'> & Partial<Pick<ContractView, 'reviewInventory' | 'projectRoot'>>;
  /** The unit as it stands before this check: its criteria's readings and its checks and nudges are the history. */
  readonly unit: ContractUnit;
  readonly trigger: CheckTrigger;
  readonly evidence: UnitEvidence;
  readonly settings: CheckSettings;
  readonly now: number;
  /** The runner's controller for the unit, aborted on cancel. */
  readonly signal?: AbortSignal | undefined;
}

/** The nudge a check calls for: its text, kinds and the criteria it names. */
export interface CheckNudge {
  readonly text: string;
  readonly kinds: readonly NudgeKind[];
  readonly criterionIds: readonly string[];
}

export interface DecidedCheck {
  readonly discarded: false;
  /** The check record, ready to append to the unit. */
  readonly check: UnitCheck;
  /** This check's reading of each judged criterion, by id. */
  readonly readings: ReadonlyMap<string, CriterionReading>;
  readonly verdicts: ReadonlyMap<string, CriterionVerdict>;
  readonly goalVerdict: CriterionVerdict;
  readonly regressions: readonly Regression[];
  /** Criteria read unmet (including regressed ones): the ones a severity reading is asked about. */
  readonly unmetCriterionIds: readonly string[];
  /** Present when the result is `nudge`, and when it is `stall` (the nudge that stalled). */
  readonly nudge?: CheckNudge | undefined;
  readonly stall?: StallReason | undefined;
  /** Every path the evidence showed changed, for the unit's touched paths. */
  readonly changedPaths: readonly string[];
  readonly usage: JudgmentUsage;
  /** Records what the runner did with this check's readings in the decision log. */
  recordAction(action: string): void;
}

/** Reuses recorded findings when no evidence changed; no new reading is fabricated or promoted. */
export function nativeRecordedCheck(unit: ContractUnit, check: UnitCheck): DecidedCheck {
  const readings = new Map(unit.criteria.flatMap(criterion => { const reading = criterion.readings.find(item => item.checkId === check.id); return reading === undefined ? [] : [[criterion.id, reading] as const]; }));
  const verdicts = new Map(unit.criteria.filter(criterion => criterion.disposition === 'judged').map(criterion => [criterion.id, readings.get(criterion.id)?.verdict ?? (criterion.status === 'unread' ? 'unshown' : criterion.status)] as const));
  return { discarded: false, check, readings, verdicts, goalVerdict: check.goal.verdict, regressions: [],
    unmetCriterionIds: [...verdicts].filter(([, verdict]) => verdict === 'unmet').map(([id]) => id), changedPaths: [...unit.touchedPaths], usage: emptyJudgmentUsage(), recordAction: () => {} };
}

/** A check whose unit was cancelled while it ran: its readings are dropped. */
export interface DiscardedCheck {
  readonly discarded: true;
  readonly usage: JudgmentUsage;
}

export type UnitCheckOutcome = DecidedCheck | DiscardedCheck;

/** The findings behind a check, before the result is chosen. */
interface Findings {
  readonly verdicts: ReadonlyMap<string, CriterionVerdict>;
  readonly goalVerdict: CriterionVerdict;
  readonly qualityVerdicts: Readonly<Record<QualityItem, QualityVerdict>>;
  readonly qualityProblems: readonly QualityItem[];
  readonly qualityUnshown: readonly QualityItem[];
  readonly regressions: readonly Regression[];
  readonly claimsFailed: boolean;
  readonly kinds: readonly NudgeKind[];
}

/** Kinds a finished check nudges on whatever else it finds (4.6 rows 3 to 5). */
const HARD_KINDS: ReadonlySet<NudgeKind> = new Set(['gate', 'claims', 'unmet', 'quality', 'regression']);

/** The problem kinds present, in the order NUDGE_KINDS lists them. */
function problemKinds(present: Readonly<Record<NudgeKind, boolean>>): NudgeKind[] {
  return (['unmet', 'unshown', 'regression', 'quality', 'gate', 'claims'] as const).filter((kind) => present[kind]);
}

function claimsFailed(input: UnitCheckInput): boolean {
  const claims = input.evidence.claims;
  if (claims === undefined) return false;
  if (claims.kind === 'unverified') return true;
  return claims.kind === 'unverifiable_no_claims' && input.evidence.changedPaths.length === 0 && unitMustWrite(input.contract, input.unit);
}

/** The result and the kinds it nudges on (4.6), before the stall rule. */
function chooseResult(
  input: UnitCheckInput,
  findings: Findings,
  qualityReadings: Readonly<Record<QualityItem, YesNoReading>>,
): { readonly result: CheckResult; readonly nudgeKinds: readonly NudgeKind[]; readonly nudgeQuality: readonly QualityItem[] } {
  if (input.trigger === 'turn-end') {
    const midRun = midRunNudgeItems(qualityReadings);
    const nudgeKinds = problemKinds({
      unmet: false, unshown: false, gate: false, claims: false,
      regression: findings.regressions.length > 0,
      quality: midRun.length > 0,
    });
    return { result: nudgeKinds.length > 0 ? 'nudge' : 'recorded', nudgeKinds, nudgeQuality: midRun };
  }
  if (findings.kinds.some((kind) => HARD_KINDS.has(kind))) {
    return { result: 'nudge', nudgeKinds: findings.kinds, nudgeQuality: findings.qualityProblems };
  }
  if (findings.kinds.includes('unshown')) {
    const underLimit = input.settings.evidenceNudgeLimit === 0 || consecutiveUnsettledChecks(input.unit) < input.settings.evidenceNudgeLimit;
    return underLimit ? { result: 'nudge', nudgeKinds: ['unshown'], nudgeQuality: [] } : { result: input.contract.nativeSource === undefined ? 'await-owner' : 'native-decision', nudgeKinds: [], nudgeQuality: [] };
  }
  return { result: 'pass', nudgeKinds: [], nudgeQuality: [] };
}

/** The criteria a nudge names, for the given kinds. */
/** The most criteria one nudge explains; the rest are listed without a reason so a long list cannot make a check slow. */
const MAX_RATIONALES = 6;

/**
 * Reads, for each criterion the nudge lists as unmet or not shown, what kind of
 * evidence is missing, and returns it as one sentence. A reading that cannot be
 * made leaves its criterion without a reason: the nudge is complete without it,
 * so only a cancel stops the check here. At most four readings run at once.
 */
async function readNudgeRationales(input: {
  readonly port: JudgmentPort;
  readonly goal: string;
  readonly criteria: readonly { readonly id: string; readonly text: string }[];
  readonly output: EntryType;
  readonly evidence: EntryType;
  readonly signal: AbortSignal | undefined;
}): Promise<{ readonly rationales: ReadonlyMap<string, string>; readonly decisionIds: readonly string[] }> {
  const rationales = new Map<string, string>();
  const decisionIds: string[] = [];
  const queue = input.criteria.slice(0, MAX_RATIONALES);
  let next = 0;
  async function worker(): Promise<void> {
    for (;;) {
      const criterion = queue[next++];
      if (criterion === undefined) return;
      try {
        input.signal?.throwIfAborted();
        const run = await unmetGap.run(input.port, { goal: input.goal, criterion: criterion.text, output: input.output, evidence: input.evidence },
          { site: CHECK_SITES.gap, ...(input.signal === undefined ? {} : { signal: input.signal }) });
        input.signal?.throwIfAborted();
        const reading = run.readings.gap;
        if (run.result.decisionId !== undefined) decisionIds.push(run.result.decisionId);
        if (reading.outcome === 'act') {
          rationales.set(criterion.id, UNMET_GAP_SENTENCES[reading.choice as keyof typeof UNMET_GAP_SENTENCES]);
          run.recordAction(`reason ${reading.choice} recorded for ${criterion.id}`);
        } else run.recordAction('reason not settled; the nudge lists the criterion without one');
      } catch (error) {
        if (input.signal?.aborted === true) throw error;
        // The nudge is complete without its reasons.
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, () => worker()));
  input.signal?.throwIfAborted();
  return { rationales, decisionIds };
}

/** A passage locator's nudge paragraph and the decision that chose it. */
interface LocatedFinding {
  readonly decisionId: string | undefined;
  readonly text: string | undefined;
  readonly nonePicked?: boolean;
}

function nudgedCriteria(findings: Findings, kinds: readonly NudgeKind[]): string[] {
  const regressed = new Set(findings.regressions.map((regression) => regression.criterionId));
  return [...findings.verdicts].flatMap(([id, verdict]) => {
    if (verdict === 'unmet' && regressed.has(id)) return kinds.includes('regression') ? [id] : [];
    if (verdict === 'unmet') return kinds.includes('unmet') ? [id] : [];
    if (verdict === 'unshown') return kinds.includes('unshown') ? [id] : [];
    return [];
  });
}

/** What a criterion reading says when no decision model read the work. */
export const UNCHECKED_RATIONALE = 'Not independently checked: no decision model is in use, so the work is accepted as produced; gates and claim verification still apply.';

/** What a criterion reading says when the set decision model could not judge the work. */
export function notJudgedRationale(reason: string): string {
  return `Not judged: the decision model could not judge this check (${reason}), so the work is kept as delivered; gates and claim verification still apply.`;
}

/**
 * Runs one check: asks Jev, maps readings to verdicts, and decides the result
 * with the regression and stall rules. The unit is not changed; the runner
 * applies the outcome with {@link applyUnitCheck}. With no decision model in
 * use, or when the set one cannot judge this check, the check is decided in
 * code ({@link runUnitCheckWithoutModel}) and says why: a check that could not
 * be judged never fails the unit or its contract.
 */
export function runUnitCheck(input: UnitCheckInput): Promise<UnitCheckOutcome> {
  return judgedOrNot(CHECK_SITES.judge, () => runUnitCheckWithModel(input), (notJudged) => runUnitCheckWithoutModel(input, notJudged));
}

/**
 * A check with no decision model in use. The facts code holds decide it: a
 * failing gate or an unverified claim nudges, a required check without current
 * execution evidence asks for it (then the owner), and otherwise the unit
 * passes. Its criteria and goal are accepted as produced at `confirm`, never at
 * act, each reading saying it was not independently checked, or, with
 * `notJudged`, why the set decision model could not judge it; nothing is
 * requested. A mid-run check only records what code found.
 */
function runUnitCheckWithoutModel(input: UnitCheckInput, notJudged?: string): UnitCheckOutcome {
  const { unit, settings } = input;
  const usage = emptyJudgmentUsage();
  if (input.signal?.aborted === true || unit.status === 'cancelled') return { discarded: true, usage };
  const evidence = input.evidence.gates === undefined ? input.evidence : { ...input.evidence, gates: refreshGateResults(input.evidence.gates) };
  const judged = unit.criteria.filter((criterion) => criterion.disposition === 'judged');
  const checkId = `${unit.id}.k${unit.checks.length + 1}`;
  const midRun = input.trigger === 'turn-end';
  const failing = failedGates(evidence.gates);
  const unverified = unverifiedGates(evidence.gates);
  const claimsDidFail = claimsFailed(input);
  const kinds = problemKinds({ unmet: false, unshown: unverified.length > 0, regression: false, quality: false, gate: failing.length > 0, claims: claimsDidFail });
  let chosen: CheckResult = 'pass';
  let nudgeKinds: readonly NudgeKind[] = [];
  if (midRun) chosen = 'recorded';
  else if (kinds.some((kind) => HARD_KINDS.has(kind))) { chosen = 'nudge'; nudgeKinds = kinds; }
  else if (kinds.includes('unshown')) {
    const underLimit = settings.evidenceNudgeLimit === 0 || consecutiveUnsettledChecks(unit) < settings.evidenceNudgeLimit;
    chosen = underLimit ? 'nudge' : input.contract.nativeSource === undefined ? 'await-owner' : 'native-decision';
    nudgeKinds = underLimit ? ['unshown'] : [];
  }
  // A mid-run check reads nothing about the criteria; a finished one accepts them as produced.
  const verdicts = new Map<string, CriterionVerdict>(midRun ? [] : judged.map((criterion) => [criterion.id, 'met' as const]));
  const baseCheck: UnitCheck = {
    id: checkId,
    at: input.now,
    trigger: input.trigger,
    ...(evidence.claims === undefined ? {} : { claims: { kind: evidence.claims.kind, summary: evidence.claims.summary } }),
    ...(evidence.gates === undefined ? {} : { gates: evidence.gates }),
    goal: { probabilityUnmet: 0.5, verdict: 'met', outcome: 'confirm' },
    quality: {},
    result: chosen,
    // A mid-run check holds nothing back; the completion check acts on what code finds.
    problems: midRun ? [] : kinds,
    qualityProblems: [],
    decisionIds: [],
    ...(notJudged === undefined ? {} : { notJudged }),
  };
  let result: CheckResult = chosen;
  let stall: StallReason | undefined;
  if (result === 'nudge') {
    stall = detectStall(unit, standingOf({ criteria: withReadings(unit, checkId, verdicts) }, baseCheck), [], settings) ?? undefined;
    if (stall !== undefined) result = 'stall';
  }
  const check: UnitCheck = { ...baseCheck, result };
  let nudge: CheckNudge | undefined;
  if (nudgeKinds.length > 0) {
    const findings: NudgeFindings = {
      checkNumber: checkNumberOf(checkId), kinds: nudgeKinds, verdicts, regressions: [], goalVerdict: 'met',
      qualityProblems: [], qualityUnshown: [], failedGates: failing,
      ...(evidence.claims === undefined ? {} : { claims: { missingPaths: evidence.claims.missingPaths, noChanges: evidence.claims.missingPaths.length === 0 && claimsDidFail } }),
    };
    nudge = { text: buildNudge(unit, findings), kinds: nudgeKinds, criterionIds: [] };
    if (unverified.length) nudge = { ...nudge, text: nudge.text + '\n\nRequired checks still need current execution evidence:\n'
      + unverified.map(gate => `- ${gate.gate}: ${unverifiedGateAdvice(gate)}`).join('\n') };
  }
  const readings = new Map([...verdicts].map(([id, verdict]): [string, CriterionReading] => [id,
    { checkId, at: input.now, probabilityUnmet: 0.5, verdict, outcome: 'confirm', decisionId: undefined, rationale: notJudged === undefined ? UNCHECKED_RATIONALE : notJudgedRationale(notJudged) }]));
  return {
    discarded: false,
    check,
    readings,
    verdicts,
    goalVerdict: check.goal.verdict,
    regressions: [],
    unmetCriterionIds: [],
    ...(nudge === undefined ? {} : { nudge }),
    ...(stall === undefined ? {} : { stall }),
    changedPaths: evidence.changedPaths,
    usage,
    recordAction: () => {},
  };
}

async function runUnitCheckWithModel(input: UnitCheckInput): Promise<UnitCheckOutcome> {
  const { unit, settings } = input;
  // Gate results were identified when they ran; they are compared once, after the readings returned.
  let evidence = input.evidence;
  const usage = emptyJudgmentUsage();
  const judged = unit.criteria.filter((criterion) => criterion.disposition === 'judged');
  const signal = input.signal === undefined ? {} : { signal: input.signal };
  const state = judgeState(unit, evidence);
  const nativeBinding = input.native !== undefined && input.native.contract.nativeSource !== undefined;
  const checkedPort = (site: string): JudgmentPort => {
    const original = input.checkPort ?? judgmentPort(site);
    // Native execution groups the saved judge batches by their exact input.
    // Unit quality is read by answers only; the independent settlement adapter
    // explicitly requests both bindings when it compares its captured inputs.
    // Preserve any such caller-owned binding without adding an unused one.
    const proof: JudgmentPort = !nativeBinding || site !== CHECK_SITES.judge ? original : { ...original, async ask(request) {
      return original.ask({ ...request, inputBinding: 'state' });
    } };
    return meteredPort(input.checkPort !== undefined || input.native === undefined ? proof
      : nativeContractPort(input.native.contract, input.native.services, proof, input.signal), usage);
  };
  const [judgment, quality] = await Promise.all([
    UNIT_JUDGES[settings.acceptanceStakes].judge(
      checkedPort(CHECK_SITES.judge),
      { goal: unit.goal, criteria: judged.map((criterion) => criterion.text), output: state['output']!, evidence: state['evidence']! },
      { ...signal, site: CHECK_SITES.judge },
    ),
    unitQuality.run(checkedPort(CHECK_SITES.quality), qualityState(unit, evidence), { ...signal, site: CHECK_SITES.quality }),
  ]);
  if (input.signal?.aborted === true || unit.status === 'cancelled') {
    judgment.recordAction('discarded: unit cancelled');
    quality.recordAction('discarded: unit cancelled');
    return { discarded: true, usage };
  }
  if (evidence.gates !== undefined) evidence = { ...evidence, gates: refreshGateResults(evidence.gates) };

  const checkId = `${unit.id}.k${unit.checks.length + 1}`;
  const verdicts = new Map(judged.map((criterion, index) => [criterion.id, criterionVerdict(judgment.criteria[index]!)]));
  const goalVerdict = criterionVerdict(judgment.goal);
  const qualityReadings = quality.readings as Readonly<Record<QualityItem, YesNoReading>>;
  const qualityVerdicts = Object.fromEntries(QUALITY_ITEMS.map((item) => [item, qualityVerdict(qualityReadings[item])])) as Record<QualityItem, QualityVerdict>;
  const qualityProblems = QUALITY_ITEMS.filter((item) => qualityVerdicts[item] === 'problem');
  const qualityUnshown = QUALITY_ITEMS.filter((item) => qualityVerdicts[item] === 'unshown');
  // Unsettled leaning verdicts still require correction, but do not prove
  // that previously completed work regressed.
  const regressions = findRegressions(unit, new Map(judged.flatMap((criterion, index) =>
    judgment.criteria[index]!.outcome === 'act' ? [[criterion.id, verdicts.get(criterion.id)!] as const] : [])));
  const regressed = new Set(regressions.map((regression) => regression.criterionId));
  const failing = failedGates(evidence.gates);
  const unverified = unverifiedGates(evidence.gates);
  const claimsDidFail = claimsFailed(input);
  const kinds = problemKinds({
    unmet: goalVerdict === 'unmet' || [...verdicts].some(([id, verdict]) => verdict === 'unmet' && !regressed.has(id)),
    unshown: goalVerdict === 'unshown' || qualityUnshown.length > 0 || [...verdicts.values()].includes('unshown') || unverified.length > 0,
    regression: regressions.length > 0,
    quality: qualityProblems.length > 0,
    gate: failing.length > 0,
    claims: claimsDidFail,
  });
  const findings: Findings = { verdicts, goalVerdict, qualityVerdicts, qualityProblems, qualityUnshown, regressions, claimsFailed: claimsDidFail, kinds };

  const chosen = chooseResult(input, findings, qualityReadings);
  // Only actual native uncertainty has a persisted unchanged-refusal consumer.
  // Its original private evidence is released at shutdown; the saved check has
  // no raw image to compare on recovery. Keep that compact binding, while
  // ordinary/non-unshown failures and live same-owner comparisons need none.
  // This established recipe excludes nativeContractPort's originalSource and
  // must not be confused with the separate execution log's wire-input hash.
  const needsSavedHold = nativeBinding && chosen.result !== 'pass' && kinds.includes('unshown');
  const decisionIds = [judgment.decisionId, quality.result.decisionId].filter((id): id is string => id !== undefined);
  const assignedFiles = new Set(input.contract.reviewInventory ? assignedReviewPaths(input.contract.reviewInventory, unit.files) : []);
  const inspectedFiles = new Set((evidence.sourceReads ?? []).filter(read => read.returnedLines > 0)
    .map(read => input.contract.projectRoot ? reviewProjectPath(input.contract.projectRoot, read.path) : read.path));
  const computeReviewedFiles = (): UnitCheck['reviewedFiles'] => (
    unit.role === 'research' && input.contract.reviewInventory && evidence.orchestration
    && typeof evidence.orchestration === 'object' && !Array.isArray(evidence.orchestration) && Array.isArray(evidence.orchestration['currentFiles'])
      ? evidence.orchestration['currentFiles'].flatMap(file => {
        if (!file || typeof file !== 'object' || Array.isArray(file) || file['operation'] !== 'read-current-file' || file['source'] !== 'native-host-filesystem'
          || file['success'] !== true || typeof file['path'] !== 'string'
          || !assignedFiles.has(file['path']) || !inspectedFiles.has(file['path'])) return [];
        const descriptor = reviewedFileFromObservation(file);
        return descriptor ? [descriptor] : [];
      })
      : undefined
  );
  const initialReviewedFiles = chosen.result === 'pass' ? computeReviewedFiles() : undefined;
  const baseCheck: UnitCheck = {
    ...(initialReviewedFiles === undefined ? {} : { reviewedFiles: initialReviewedFiles }),
    id: checkId,
    at: input.now,
    trigger: input.trigger,
    ...(evidence.claims === undefined ? {} : { claims: { kind: evidence.claims.kind, summary: evidence.claims.summary } }),
    ...(evidence.gates === undefined ? {} : { gates: evidence.gates }),
    goal: { probabilityUnmet: judgment.goal.probability, verdict: goalVerdict, outcome: judgment.goal.outcome },
    quality: Object.fromEntries(QUALITY_ITEMS.map((item) => [item, { verdict: qualityReadings[item].verdict as YesNoVerdict, outcome: qualityReadings[item].outcome }])) as UnitCheck['quality'],
    result: chosen.result,
    problems: kinds,
    qualityProblems,
    decisionIds,
    ...(needsSavedHold ? { evidenceDigest: hashState(judgeState(unit, evidence)) } : {}),
  };

  let result = chosen.result;
  let stall: StallReason | undefined;
  if (result === 'nudge') {
    stall = detectStall(unit, standingOf({ criteria: withReadings(unit, checkId, verdicts) }, baseCheck), regressions, settings) ?? undefined;
    if (stall !== undefined) result = 'stall';
  }
  let check: UnitCheck = { ...baseCheck, result };

  let nudge: CheckNudge | undefined;
  let rationales: ReadonlyMap<string, string> = new Map();
  if (chosen.nudgeKinds.length > 0) {
    // Why each listed criterion still reads unmet or not shown, and where in
    // the answer the goal or quality problem sits. All three readings run
    // side by side, so the nudge waits one round trip, not three. A mid-run
    // nudge (a regression or a quality item while the agent still works)
    // goes out with the verdicts alone: the agent is not held, and the
    // completion check explains whatever still reads unmet.
    const explainIds = new Set(nudgedCriteria(findings, chosen.nudgeKinds));
    const explained = input.trigger === 'turn-end' ? [] : judged.filter((criterion) => explainIds.has(criterion.id));
    const [read, goalFinding, qualityFinding] = await Promise.all([
      explained.length > 0
        ? readNudgeRationales({ port: checkedPort(CHECK_SITES.gap), goal: unit.goal, criteria: explained, output: state['output'] as EntryType, evidence: state['evidence'] as EntryType, signal: input.signal })
        : Promise.resolve(undefined),
      input.trigger !== 'turn-end' && goalVerdict === 'unmet' && [...verdicts.values()].every(verdict => verdict === 'met')
        ? locateGoalIssue() : Promise.resolve(undefined),
      input.trigger !== 'turn-end' && chosen.nudgeQuality.includes('unsupported_claims')
        ? locateUnsupportedClaim() : Promise.resolve(undefined),
    ]);
    if (read !== undefined) {
      rationales = read.rationales;
      decisionIds.push(...read.decisionIds);
    }
    for (const finding of [goalFinding, qualityFinding]) if (finding?.decisionId !== undefined) decisionIds.push(finding.decisionId);
    // When a broad non-decisive `unsupported_claims` reading (< act) cannot
    // localize any unsupported passage in the report (`pick: 'none'` or every
    // passage's independent `fits` probability is <= 0.5), drop that phantom
    // quality problem: if nothing else failed, resolve as `pass`; if real unmet
    // criteria remain, keep the nudge focused on those criteria instead of
    // distracting the worker with an unlocalized phantom claim.
    const unlocalizedNonDecisiveUnsupported = input.trigger !== 'turn-end'
      && chosen.nudgeQuality.includes('unsupported_claims')
      && qualityReadings.unsupported_claims.outcome !== 'act'
      && qualityFinding?.nonePicked === true
      && (input.native === undefined || qualityFinding.decisionId !== undefined);
    const effectiveQualityProblems = unlocalizedNonDecisiveUnsupported
      ? qualityProblems.filter(item => item !== 'unsupported_claims')
      : qualityProblems;
    const effectiveQualityUnshown = unlocalizedNonDecisiveUnsupported
      ? qualityUnshown.filter(item => item !== 'unsupported_claims')
      : qualityUnshown;
    const effectiveProblems = unlocalizedNonDecisiveUnsupported
      ? problemKinds({
          unmet: goalVerdict === 'unmet' || [...verdicts].some(([id, verdict]) => verdict === 'unmet' && !regressed.has(id)),
          unshown: goalVerdict === 'unshown' || effectiveQualityUnshown.length > 0 || [...verdicts.values()].includes('unshown') || unverified.length > 0,
          regression: regressions.length > 0,
          quality: effectiveQualityProblems.length > 0,
          gate: failing.length > 0,
          claims: claimsDidFail,
        })
      : kinds;
    const effectiveFindings: Findings = unlocalizedNonDecisiveUnsupported
      ? { ...findings, qualityProblems: effectiveQualityProblems, qualityUnshown: effectiveQualityUnshown, kinds: effectiveProblems }
      : findings;
    const effectiveChosen = unlocalizedNonDecisiveUnsupported
      ? chooseResult(input, effectiveFindings, qualityReadings)
      : chosen;
    const effectiveNudgeKinds = effectiveChosen.nudgeKinds;
    const effectiveNudgeQuality = effectiveChosen.nudgeQuality;
    if (unlocalizedNonDecisiveUnsupported && effectiveChosen.result === 'pass') {
      result = 'pass';
      stall = undefined;
      const promotedReviewedFiles = computeReviewedFiles();
      const { evidenceDigest: _droppedDigest, ...baseWithoutDigest } = baseCheck;
      check = {
        ...baseWithoutDigest,
        ...(promotedReviewedFiles === undefined ? {} : { reviewedFiles: promotedReviewedFiles }),
        result: 'pass',
        problems: [],
        qualityProblems: [],
        decisionIds,
      };
    } else {
      if (unlocalizedNonDecisiveUnsupported) {
        const { evidenceDigest: existingDigest, ...baseWithoutDigest } = baseCheck;
        const effectiveNeedsSavedHold = nativeBinding && effectiveChosen.result !== 'pass' && effectiveProblems.includes('unshown');
        const updatedBase: UnitCheck = {
          ...baseWithoutDigest,
          problems: effectiveProblems,
          qualityProblems: effectiveQualityProblems,
          ...(effectiveNeedsSavedHold
            ? { evidenceDigest: existingDigest ?? hashState(judgeState(unit, evidence)) }
            : {}),
        };
        result = effectiveChosen.result;
        stall = undefined;
        if (result === 'nudge') {
          stall = detectStall(unit, standingOf({ criteria: withReadings(unit, checkId, verdicts) }, updatedBase), regressions, settings) ?? undefined;
          if (stall !== undefined) result = 'stall';
        }
        check = { ...updatedBase, result };
      }
      if (effectiveNudgeKinds.length > 0) {
        const nudgeFindings: NudgeFindings = {
          checkNumber: checkNumberOf(checkId),
          kinds: effectiveNudgeKinds,
          verdicts,
          regressions,
          goalVerdict,
          qualityProblems: effectiveNudgeQuality,
          qualityUnshown: effectiveQualityUnshown,
          failedGates: failing,
          ...(rationales.size === 0 ? {} : { rationales }),
          ...(evidence.claims === undefined ? {} : { claims: { missingPaths: evidence.claims.missingPaths, noChanges: evidence.claims.missingPaths.length === 0 && claimsDidFail } }),
        };
        nudge = { text: buildNudge(unit, nudgeFindings), kinds: effectiveNudgeKinds, criterionIds: nudgedCriteria(effectiveFindings, effectiveNudgeKinds) };
        if (unverified.length) nudge = { ...nudge, text: nudge.text + '\n\nRequired checks still need current execution evidence:\n'
          + unverified.map(gate => `- ${gate.gate}: ${unverifiedGateAdvice(gate)}`).join('\n') };
        const host = evidence.orchestration;
        const requirements = host && typeof host === 'object' && !Array.isArray(host) ? host['requirements'] : undefined;
        const comparisons = requirements && typeof requirements === 'object' && !Array.isArray(requirements)
          ? requirements['sourceJsonReferenceComparisons'] : undefined;
        if (Array.isArray(comparisons) && comparisons.length) nudge = { ...nudge, text: nudge.text
          + '\n\nActual native host arithmetic over complete byte-bound JSON references and retained returned observations (not semantic approval or worker script execution):\n'
          + JSON.stringify(comparisons) };
        for (const finding of [goalFinding, unlocalizedNonDecisiveUnsupported ? undefined : qualityFinding]) if (finding?.text !== undefined) nudge = { ...nudge, text: nudge.text + '\n\n' + finding.text };
      }
    }
  }

  /** Where in the current answer an unmet unit goal shows, as the nudge paragraph that names it. */
  async function locateGoalIssue(): Promise<LocatedFinding | undefined> {
    const output = typeof state['output'] === 'string' ? state['output'] : evidence.output;
    const candidates = boundedPassageCandidates(output).map((passage, index) => ({
      id: `sentence-${index}`,
      content: { reference: `current proposed answer at character ${passage.start}`, quote: passage.quote },
    }));
    if (!candidates.length) return undefined;
    try {
      const site = 'contract.check.unit-goal-finding';
      // Keep full `output` when state + candidates fit comfortably inside Jev's 32k single-call
      // budget; only replace the duplicate `output` copy when duplicating it would trigger 20-40 call tournaments.
      const goalEvidence = estimateTokens(state) + estimateTokens(candidates) > 27_000
        ? { ...state, output: 'See candidates[] below: the complete current proposed answer segmented into contiguous passages.' }
        : state;
      const selected = await responseFinding.select(
        meteredPort(input.checkPort ?? (input.native === undefined ? judgmentPort(site)
          : nativeContractPort(input.native.contract, input.native.services, judgmentPort(site), input.signal)), usage),
        { issue: `The current work was read as failing this assigned unit goal: ${unit.goal}. All explicit unit criteria were read met. Locate a concrete missing substantive result, scope reduction or incorrect attribution in the CURRENT answer. Do not substitute the parent task or later host acceptance/publication for this assigned goal. Choose none rather than inventing a problem.`,
          evidence: goalEvidence, metCriteria: judged.map(criterion => criterion.text) }, candidates, { ...signal, site },
      );
      const passage = candidates.find(candidate => candidate.id === selected.pick.choice)?.content;
      selected.recordAction('Localize an unmet assigned unit goal; preserve the original rejection and all acceptance requirements.');
      return { decisionId: selected.decisionId, text: passage
        ? (selected.outcome === 'act' ? 'Specific goal issue to address' : 'Candidate goal issue to investigate (localization is uncertain)')
          + ` at ${passage.reference}:\n${JSON.stringify(passage.quote)}\nAddress this passage against the assigned goal and actual evidence, preserving completed work and already-met criteria.`
        : 'The goal reading did not localize a concrete passage. Do not invent omitted work or restart completed reviews from this unlocalized reading. Reconcile the assigned goal with the supplied evidence; this feedback grants no acceptance.' };
    } catch {
      input.signal?.throwIfAborted();
      // A failed diagnostic cannot waive the original unmet-goal finding.
      return undefined;
    }
  }

  /** Where in the unit report an unsupported claim sits, as the nudge paragraph that names it. */
  async function locateUnsupportedClaim(): Promise<LocatedFinding | undefined> {
    const candidates = boundedPassageCandidates(evidence.output).map((passage, index) => ({
      id: `sentence-${index}`,
      content: { reference: `current unit report at character ${passage.start}`, quote: passage.quote },
    }));
    if (!candidates.length) return undefined;
    try {
      const site = 'contract.check.unit-quality-finding';
      const qState = qualityState(unit, evidence);
      const qualityEvidence = estimateTokens(qState) + estimateTokens(candidates) > 27_000
        ? {
          ...qState,
          output: 'See candidates[] below: the complete current unit report segmented into contiguous passages.',
          ...(typeof qState['proposedFinalAnswer'] === 'string'
            ? { proposedFinalAnswer: 'See candidates[] below.' }
            : {}),
        }
        : qState;
      const selected = await responseFinding.select(
        meteredPort(input.checkPort ?? (input.native === undefined ? judgmentPort(site)
          : nativeContractPort(input.native.contract, input.native.services, judgmentPort(site), input.signal)), usage),
        { issue: 'The current unit report claims performed actions or verified results that the actual evidence does not establish. Locate the specific unsupported claim, including attributing retained earlier operations to the current worker.',
          evidence: qualityEvidence }, candidates, { ...signal, site },
      );
      const fitEntries = Object.entries(selected.fits);
      const noCandidateFits = fitEntries.length > 0 && fitEntries.every(([, fit]) => fit.probability <= 0.5);
      const pickedCandidate = candidates.find(candidate => candidate.id === selected.pick.choice);
      const bestFittingId = !noCandidateFits && (pickedCandidate === undefined || (selected.fits[pickedCandidate.id]?.probability ?? 0) <= 0.5)
        ? fitEntries.reduce<[string, number] | undefined>((best, [id, fit]) =>
          fit.probability > 0.5 && (best === undefined || fit.probability > best[1]) ? [id, fit.probability] : best, undefined)?.[0]
        : pickedCandidate?.id;
      const passage = candidates.find(candidate => candidate.id === bestFittingId)?.content;
      const nonePicked = (selected.pick.choice === 'none' && pickedCandidate === undefined) || noCandidateFits;
      selected.recordAction('Localize an unsupported unit-report claim for correction; the quality hold and acceptance requirements are unchanged.');
      return { decisionId: selected.decisionId, nonePicked, text: !nonePicked && passage
        ? (selected.outcome === 'act' ? 'Specific claim to correct' : 'Candidate claim to investigate (localization is uncertain)')
          + ` at ${passage.reference}:\n${JSON.stringify(passage.quote)}\n`
          + 'Make this claim match the actual evidence. Attribute retained observations to the earlier work; claim new operations only when their actual execution records establish them. Preserve completed work and already-met criteria. This feedback grants no acceptance.'
        : undefined };
    } catch {
      input.signal?.throwIfAborted();
      // Localization failure leaves the original held check and its feedback intact.
      return undefined;
    }
  }

  const readings = new Map(judged.map((criterion, index): [string, CriterionReading] => {
    const reading = judgment.criteria[index]!;
    return [criterion.id, { checkId, at: input.now, probabilityUnmet: reading.probability, verdict: verdicts.get(criterion.id)!, outcome: reading.outcome, decisionId: judgment.decisionId,
      ...(rationales.has(criterion.id) ? { rationale: rationales.get(criterion.id)! } : {}) }];
  }));
  const action = `check ${checkId}: ${result}`;
  judgment.recordAction(action);
  quality.recordAction(action);
  return {
    discarded: false,
    check,
    readings,
    verdicts,
    goalVerdict,
    regressions,
    unmetCriterionIds: [...verdicts].filter(([, verdict]) => verdict === 'unmet').map(([id]) => id),
    ...(nudge === undefined ? {} : { nudge }),
    ...(stall === undefined ? {} : { stall }),
    changedPaths: evidence.changedPaths,
    usage,
    recordAction: (runnerAction) => {
      judgment.recordAction(runnerAction);
      quality.recordAction(runnerAction);
    },
  };
}

/** The unit's criteria with this check's verdicts appended as readings, for the standing of a check not yet applied. */
function withReadings(unit: ContractUnit, checkId: string, verdicts: ReadonlyMap<string, CriterionVerdict>): ContractUnit['criteria'] {
  return unit.criteria.map((criterion) => {
    const verdict = verdicts.get(criterion.id);
    if (verdict === undefined) return criterion;
    return { ...criterion, readings: [...criterion.readings, { checkId, at: 0, probabilityUnmet: 0, verdict, outcome: 'act', decisionId: undefined }] };
  });
}

/**
 * Applies a decided check to the unit: appends each criterion's reading and
 * sets its status to this verdict, appends the check, and adds the changed
 * paths to the unit's touched paths.
 */
export function applyUnitCheck(unit: ContractUnit, outcome: DecidedCheck): void {
  for (const criterion of unit.criteria) {
    const reading = outcome.readings.get(criterion.id);
    if (reading === undefined) continue;
    criterion.readings.push(reading);
    criterion.status = reading.verdict;
  }
  unit.checks.push(outcome.check);
  const touched = new Set(unit.touchedPaths);
  for (const path of outcome.changedPaths) touched.add(path);
  unit.touchedPaths = [...touched];
}

// ── Severity of unmet criteria ────────────────────────────────────────────────

export interface SeverityReading {
  /** Only a reading at act is used; below act the severity stays unknown. */
  readonly severity: CriterionSeverity | undefined;
  readonly decisionId: string | undefined;
}

/**
 * Reads the severity of each unmet criterion after the nudge is sent. At most
 * four readings run concurrently. A failed/cancelled batch drains every
 * admitted reading before returning, so its completed usage is final.
 */
export async function readUnmetSeverities(input: {
  readonly contract: Pick<ContractView, 'ask'>;
  readonly native?: { readonly contract: Contract; readonly services: NativeContractServices | undefined } | undefined;
  readonly unit: Pick<ContractUnit, 'goal' | 'criteria'>;
  readonly criterionIds: readonly string[];
  readonly signal?: AbortSignal | undefined;
  /** Caller-owned accounting remains available even when this batch throws. */
  readonly usage?: JudgmentUsage | undefined;
}): Promise<{ readonly severities: ReadonlyMap<string, SeverityReading>; readonly usage: JudgmentUsage }> {
  // With no decision model in use, or one that cannot read them, the severities stay unknown (unassessed).
  return judgedOrNot(CHECK_SITES.severity, () => readUnmetSeveritiesWithModel(input),
    () => ({ severities: new Map<string, SeverityReading>(), usage: input.usage ?? emptyJudgmentUsage() }));
}

async function readUnmetSeveritiesWithModel(input: Parameters<typeof readUnmetSeverities>[0]): Promise<{ readonly severities: ReadonlyMap<string, SeverityReading>; readonly usage: JudgmentUsage }> {
  const signal = input.signal;
  signal?.throwIfAborted();
  const usage = input.usage ?? emptyJudgmentUsage();
  const metered = meteredPort(judgmentPort(CHECK_SITES.severity), usage);
  // Meter before the native post-await authority check can discard a response.
  // A discarded semantic result still consumed its reported tokens.
  const port = input.native === undefined ? metered : nativeContractPort(input.native.contract, input.native.services, metered, signal);
  // Queued readings retain this check's words and cancellation owner even if
  // the live unit is amended or starts another turn while a reading awaits.
  const request = input.contract.ask;
  const goal = input.unit.goal;
  const criteria = input.unit.criteria.filter(criterion => input.criterionIds.includes(criterion.id))
    .map(({ id, text }) => ({ id, text }));
  const entries: Array<readonly [string, SeverityReading] | undefined> = new Array(criteria.length);
  const batch: { next: number; failure?: { readonly error: unknown } } = { next: 0 };
  async function worker(): Promise<void> {
    while (batch.failure === undefined) {
      const index = batch.next++;
      const criterion = criteria[index];
      if (criterion === undefined) return;
      try {
        signal?.throwIfAborted();
        const run = await unmetSeverity.run(port, { request, goal, criterion: criterion.text }, { site: CHECK_SITES.severity, ...(signal === undefined ? {} : { signal }) });
        signal?.throwIfAborted();
        const reading = run.readings.severity;
        const severity = reading.outcome === 'act' ? reading.choice : undefined;
        run.recordAction(severity === undefined ? 'severity not settled; left unknown' : `severity ${severity} recorded on ${criterion.id}`);
        entries[index] = [criterion.id, { severity, decisionId: run.result.decisionId }];
      } catch (error) {
        batch.failure ??= { error };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, criteria.length) }, () => worker()));
  if (batch.failure !== undefined) throw batch.failure.error;
  signal?.throwIfAborted();
  const severities = new Map<string, SeverityReading>();
  for (const entry of entries) {
    if (entry !== undefined) severities.set(...entry);
  }
  return { severities, usage };
}

/** Records severities on the readings of check `checkId`. */
export function applySeverities(unit: ContractUnit, checkId: string, severities: ReadonlyMap<string, SeverityReading>): void {
  for (const criterion of unit.criteria) {
    const read = severities.get(criterion.id);
    if (read === undefined) continue;
    const index = criterion.readings.findIndex((reading) => reading.checkId === checkId);
    if (index === -1) continue;
    // The reading is named whether or not it settled; only a severity read at act is kept.
    criterion.readings[index] = {
      ...criterion.readings[index]!,
      ...(read.severity === undefined ? {} : { severity: read.severity }),
      ...(read.decisionId === undefined ? {} : { severityDecisionId: read.decisionId }),
    };
  }
}
