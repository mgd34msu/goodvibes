/**
 * Group and deliverable target checking (with or without a decision model).
 */
import { judgmentPort } from '@goodvibes/engine/errors';
import type { JsonValue } from '@goodvibes/judgment';
import type { CompletionFinding } from '../core/response-completion-findings.js';
import { DELIVERABLE_JUDGES } from './batteries/deliverable-judge.js';
import { FINAL_ANSWER_REVIEWS } from './batteries/final-answer-review.js';
import { GOAL_OBLIGATIONS } from './batteries/goal-obligations.js';
import { GROUP_JUDGES } from './batteries/group-judge.js';
import { ORIGINAL_OBLIGATION_COVERAGE } from './batteries/original-obligation-coverage.js';
import { criterionVerdict, emptyJudgmentUsage, meteredPort, notJudgedRationale, UNCHECKED_RATIONALE } from './check.js';
import { completionEvidenceCommitment } from './completion-evidence-binding.js';
import { readContractConfig } from './config.js';
import type { Correction } from './correction.js';
import { decideRecorded, receiptRecord } from './decision-records.js';
import { captureAnswerClaimOutput, type AnswerClaimOutput } from './final-answer-claims.js';
import { finalContentEvidence } from './final-answer-evidence.js';
import { captureGateInput } from './gate-input.js';
import { failedGates, gateEventSummary, gateSourceKey, refreshGateResults, runContractGates, unverifiedGates } from './gates.js';
import type { GoalObligationProof } from './goal-obligation-proof.js';
import { judgedOrNot } from './judged-or-not.js';
import { judgmentExecutionEvidence } from './judgment-execution-evidence.js';
import { nativeContractPort } from './native-decisions.js';
import { nativeContractSourceData } from './native-source.js';
import { assertOwnedContractSource, hasDerivedAcceptanceChecks } from './owned-source.js';
import { verifyPrivateReceiptPreservation } from './private-read-receipts.js';
import type { ContractRun } from './run-context.js';
import type { StepContext } from './steps.js';
import { workingTreeIdentity } from './tree-identity.js';
import type { CriterionReading, CriterionVerdict, NudgeKind, UnitCheck } from './types.js';
import { addJudgmentUsage } from './usage.js';
import { assembleTargetEvidence, checkRetainedNativeRefusal } from './completion-evidence.js';
import { runFinalAnswerReview, runGoalObligationCheck, runOriginalObligationCoverage } from './completion-deliverable-review.js';
import {
  COMPLETION_SITES,
  PublicationPending,
  acceptanceTarget,
  contractTree,
  gateScope,
  judged,
  ownerAcceptanceTarget,
  ownerAccepted,
  touchedPathsOf,
  type AcceptanceRecord,
  type AcceptedSource,
  type FinalAnswerReviewReceipt,
  type OriginalObligationReceipt,
  type OwnerAcceptanceRecord,
  type TargetCheckInput,
  type TargetReading,
} from './completion-shared.js';

export interface TargetCheckDeps {
  readonly context: StepContext;
  readonly correction: Pick<Correction, 'ownerAcceptance'>;
  readonly acceptedSources: WeakMap<ContractRun, AcceptedSource>;
}

interface TargetRefusalTracker {
  negativeDecided: boolean;
  recordedCheck: TargetReading | null | undefined;
  failure: unknown;
}

/**
 * Reads one group or deliverable check: the decision model's judgment, or,
 * with none in use or when the set one cannot judge it, the code check
 * (`readTargetWithoutModel`), which says why.
 */
export function readTarget(deps: TargetCheckDeps, run: ContractRun, input: TargetCheckInput): Promise<TargetReading | null> {
  const checks = input.checks.length;
  const tracker: TargetRefusalTracker = { negativeDecided: false, recordedCheck: undefined, failure: undefined };
  return judgedOrNot(input.scope === 'group' ? COMPLETION_SITES.group : COMPLETION_SITES.deliverable,
    async () => {
      try {
        return await readTargetWithModel(deps, run, input, tracker);
      } catch (error) {
        if (tracker.negativeDecided || tracker.recordedCheck !== undefined) tracker.failure = error;
        throw error;
      }
    }, (notJudged) => {
      // Never splice out an authoritative Jev refusal or fall back to readTargetWithoutModel
      // once a negative verdict or refusal check has already been produced.
      if (tracker.negativeDecided || tracker.recordedCheck !== undefined) {
        if (tracker.failure !== undefined) throw tracker.failure;
        if (tracker.recordedCheck !== undefined) return tracker.recordedCheck;
        throw new Error(`Authoritative target refusal cannot fall back to unjudged check${notJudged ? `: ${notJudged}` : ''}`);
      }
      // A reading that stopped part way left no check of its own: the code check is this one.
      input.checks.splice(checks);
      return readTargetWithoutModel(deps, run, input, notJudged);
    });
}

/**
 * A group or deliverable check with no decision model in use. The gates run
 * in the contract's tree as for a judged check, and a failing or unverified
 * gate goes to correction. A group whose gates hold passes on its units' work
 * as produced. A deliverable whose gates hold is published only once the
 * owner accepted this exact result: until then the owner is asked, and the
 * check waits (`awaitingOwner`). Criteria are recorded met at `confirm`,
 * never at act, each saying it was not independently checked. No request is made.
 */
async function readTargetWithoutModel(deps: TargetCheckDeps, run: ContractRun, input: TargetCheckInput, notJudged?: string): Promise<TargetReading | null> {
  const { context, correction, acceptedSources } = deps;
  const { contract } = run;
  assertOwnedContractSource(contract);
  const tree = contractTree(contract);
  const scope = gateScope(contract);
  const source = input.scope === 'deliverable' ? captureGateInput(tree, undefined, scope) : undefined;
  if (input.scope === 'deliverable') acceptedSources.delete(run);
  context.setLivePhase?.(run, input.scope === 'group' ? 'Running group checks' : 'Running verification gates');
  const gates = await runContractGates({ configManager: context.configManager, cwd: tree, runtimeBus: context.runtimeBus, sessionId: contract.sessionId, contractId: contract.id, targetId: input.targetId, scope, project: contract.projectRoot,
    changedPaths: touchedPathsOf(contract, input.scope === 'group' ? input.unitIds : undefined), signal: run.abort.signal });
  for (const unit of contract.units.filter(unit => input.unitIds.has(unit.id))) {
    const preservation = verifyPrivateReceiptPreservation(contract, unit, tree);
    if (preservation) gates.push(preservation);
  }
  if (run.terminal) return null;
  assertOwnedContractSource(contract);
  const currentSource = source === undefined ? undefined : captureGateInput(tree, source, scope).source;
  if (source !== undefined && currentSource !== source.source)
    throw new PublicationPending('The result source changed during acceptance; verify its current contents before publication.');
  const currentGates = refreshGateResults(gates, context.configManager,
    currentSource === undefined ? undefined : new Map([[gateSourceKey(tree, scope), currentSource]]));
  const problems: NudgeKind[] = [
    ...(unverifiedGates(currentGates).length > 0 ? ['unshown' as const] : []),
    ...(failedGates(currentGates).length > 0 ? ['gate' as const] : []),
  ];
  // A finished result no decision model checked waits for the owner to accept it, in every mode (as released).
  const unaccepted = source !== undefined && problems.length === 0 && !ownerAccepted(contract, source.source);
  const awaitingOwner = unaccepted;
  const passed = problems.length === 0 && !awaitingOwner;
  const checkId = `${input.targetId}.k${input.checks.length + 1}`;
  const now = run.env.now();
  const judgedCriteria = judged(input.criteria);
  const verdicts = new Map<string, CriterionVerdict>(judgedCriteria.map((criterion) => [criterion.id, 'met']));
  for (const criterion of judgedCriteria) {
    criterion.readings.push({ checkId, at: now, probabilityUnmet: 0.5, verdict: 'met', outcome: 'confirm', decisionId: undefined,
      rationale: notJudged === undefined ? UNCHECKED_RATIONALE : notJudgedRationale(notJudged) });
    criterion.status = 'met';
  }
  const check: UnitCheck = {
    id: checkId,
    at: now,
    trigger: input.trigger,
    gates: currentGates,
    goal: { probabilityUnmet: 0.5, verdict: 'met', outcome: 'confirm' },
    quality: {},
    result: passed ? 'pass' : awaitingOwner ? 'await-owner' : 'stall',
    problems,
    qualityProblems: [],
    decisionIds: [],
    ...(notJudged === undefined ? {} : { notJudged }),
  };
  input.checks.push(check);
  if (passed && source !== undefined) {
    acceptedSources.set(run, { checkId, tree, source });
    const treeId = source.source.startsWith('tree:') ? source.source.slice('tree:'.length) : workingTreeIdentity(tree);
    if (treeId !== null) {
      const record: AcceptanceRecord = { version: 1, checkId, tree: treeId, fixRounds: contract.fixRounds };
      decideRecorded(run, 'checked', acceptanceTarget(contract.id), `accepted result recorded (check ${checkId}, tree ${treeId.slice(0, 12)}): accepted by the owner, not independently checked`, receiptRecord(record));
    }
  }
  const said = passed ? (source === undefined ? 'pass' : 'pass, accepted by the owner') : awaitingOwner ? 'the owner is asked to accept the result' : problems.join(', ');
  run.decide('checked', input.targetId, `check ${checkId} (${input.trigger}): ${said}; ${notJudged === undefined ? 'not independently checked: no decision model is in use' : `not judged: ${notJudged}`}`);
  run.emit({
    type: 'CONTRACT_CHECKED',
    contractId: contract.id,
    scope: input.scope,
    targetId: input.targetId,
    checkId,
    trigger: input.trigger,
    result: check.result,
    criteria: judgedCriteria.map((criterion) => ({ criterionId: criterion.id, verdict: 'met' as const, probabilityUnmet: 0.5, outcome: 'confirm' as const })),
    goal: { verdict: 'met', outcome: 'confirm' },
    quality: [],
    gates: currentGates.map(gateEventSummary),
    decisionIds: [],
  });
  if (awaitingOwner && source !== undefined) {
    const escalationId = correction.ownerAcceptance(run, {
      gates: currentGates.filter((gate) => gate.passed && gate.skipped !== true).map((gate) => gate.gate),
      ...(contract.isolation === 'worktree' && contract.branch !== undefined ? { branch: contract.branch } : {}),
      answer: input.output,
      notJudged,
    });
    const record: OwnerAcceptanceRecord = { version: 1, escalationId, source: source.source, fixRounds: contract.fixRounds };
    decideRecorded(run, 'checked', ownerAcceptanceTarget(contract.id), `the owner is asked to accept the result (${escalationId}): no decision model is in use to check it`, receiptRecord(record));
    context.checkpoint?.(run);
  }
  return { check, verdicts, passed, output: input.output, ...(awaitingOwner ? { awaitingOwner: true as const } : {}) };
}

/**
 * Reads one group or deliverable check: the diff of `paths` since
 * `baseline`, gates in the contract's tree, and the judge. The criteria get
 * their readings and the check is recorded on `checks`.
 */
async function readTargetWithModel(deps: TargetCheckDeps, run: ContractRun, input: TargetCheckInput, tracker: TargetRefusalTracker): Promise<TargetReading | null> {
  const { context, acceptedSources } = deps;
  const config = () => readContractConfig(context.configManager);
  const { contract } = run;
  const bindNativeInput = contract.nativeSource !== undefined;
  assertOwnedContractSource(contract);
  const tree = contractTree(contract);
  const scope = gateScope(contract);
  const source = input.scope === 'deliverable' ? captureGateInput(tree, undefined, scope) : undefined;
  if (input.scope === 'deliverable') acceptedSources.delete(run);
  context.setLivePhase?.(run, input.scope === 'group' ? 'Reviewing group evidence' : 'Reviewing deliverable evidence');
  const assembled = await assembleTargetEvidence(context, run, input, tree, scope);
  if (assembled === null) return null;
  const { evidence, rawEvidence, primary, acceptanceEvidence } = assembled;
  // The saved final/claim/goal/original receipts bind one immutable output.
  // Compute its private persisted commitment at most once, only if needed.
  let retainedOutput: AnswerClaimOutput | undefined;
  const outputOwnerForCurrentAnswer = (): AnswerClaimOutput => retainedOutput ??= captureAnswerClaimOutput(evidence.output);
  const outputDigestForCurrentAnswer = (): string => outputOwnerForCurrentAnswer().digest;
  const judgedCriteria = judged(input.criteria);
  const site = input.scope === 'group' ? COMPLETION_SITES.group : COMPLETION_SITES.deliverable;
  const judges = input.scope === 'group' ? GROUP_JUDGES : DELIVERABLE_JUDGES;
  const fulfillmentEvidence = { ...acceptanceEvidence, ...(input.scope === 'deliverable' ? { originalRequest: contract.ask } : {}), ...(contract.nativeSource === undefined ? {} : { nativeSource: nativeContractSourceData(contract.nativeSource) }),
    ...(contract.originalSource ? { originalSource: { goal: contract.originalSource.goal, criteria: [...contract.originalSource.criteria] },
      acceptanceChecksOrigin: hasDerivedAcceptanceChecks(contract.originalSource) ? 'planner-derived' : 'original-source' } : {}),
    ...(input.scope === 'group' ? { units: input.summaries } : primary === undefined ? { criteria: input.summaries } : {}) };
  const fulfillmentJudge = judges[config().acceptanceStakes];
  const originalCoverage = ORIGINAL_OBLIGATION_COVERAGE[config().acceptanceStakes];
  const reviewBattery = FINAL_ANSWER_REVIEWS[config().acceptanceStakes];
  const reviewPolicy = { fulfillment: { name: fulfillmentJudge.name, version: fulfillmentJudge.version },
    content: { name: reviewBattery.name, version: reviewBattery.version }, stakes: config().acceptanceStakes };
  // Bind the facts and policies being assessed, independently of fresh
  // reading identities. An unchanged rejection cannot become approval by polling.
  const refusalEvaluation = { goal: input.goal, output: evidence.output, evidence: fulfillmentEvidence,
    criteria: input.criteria.map(({ id, text, serves, disposition }) => ({ id, text, serves: [...serves], disposition })),
    policy: { fulfillment: { name: fulfillmentJudge.name, version: fulfillmentJudge.version },
      ...(input.scope === 'deliverable' ? { content: { name: reviewBattery.name, version: reviewBattery.version },
        originalCoverage: { name: originalCoverage.name, version: originalCoverage.version } } : {}) } };
  let retainedRefusalDigest: string | undefined;
  const refusalDigest = (): string => retainedRefusalDigest ??= completionEvidenceCommitment(refusalEvaluation, rawEvidence);
  const retainedRefusal = checkRetainedNativeRefusal({ context, run, input, evidenceOutput: evidence.output, site, tree, scope, source, refusalDigest });
  if (retainedRefusal !== undefined) return retainedRefusal;
  const readFulfillment = async (review?: FinalAnswerReviewReceipt, previous?: Awaited<ReturnType<typeof fulfillmentJudge.judge>>) => {
    const usage = emptyJudgmentUsage();
    try {
      const recheckEvidence = review === undefined ? undefined : finalContentEvidence(fulfillmentEvidence);
      const recheckHost = recheckEvidence?.['orchestration'];
      const execution = review === undefined ? undefined : judgmentExecutionEvidence(contract, context.judgmentLog, review.decisionIds);
      const raw = judgmentPort(site);
      // Native execution independently verifies these saved judge batches.
      // Ordinary non-native assessments need no persisted input commitment.
      const fulfillmentPort: typeof raw = contract.nativeSource === undefined ? raw : { ...raw, async ask(request) {
        return raw.ask({ ...request, inputBinding: 'state' });
      } };
      return await fulfillmentJudge.judge(
        meteredPort(nativeContractPort(contract, context.native, fulfillmentPort, run.abort.signal), usage),
        { goal: input.goal, criteria: judgedCriteria.map(criterion => criterion.text), output: evidence.output,
          evidence: review === undefined ? fulfillmentEvidence : { ...recheckEvidence,
            ...(execution === undefined ? {} : { nativeJudgmentExecutions: execution }),
            ...(recheckHost && typeof recheckHost === 'object' && !Array.isArray(recheckHost) ? { orchestration: { ...recheckHost,
              currentValidation: { scope: input.scope, targetId: input.targetId, status: 'in-progress',
                stage: 'original-requirements-after-content-review', completedContentReview: { passed: review.passed, decisionIds: [...review.decisionIds], outputDigest: review.outputDigest },
                pendingStages: ['this original-requirements decision', 'owner-publication'],
                acceptanceRule: 'The unchanged configured contract check rule maps probabilityUnmet > 0.5 to unmet. Historical confidence/outcome labels remain recorded metadata, not evidence that an executed host check did not run or did not pass its configured rule. This current requirements assessment is itself the actual native evaluation now; its own prior approval cannot be a precondition. Missing substantive work and independent project validations still fail.',
              } } } : {}),
            finalAnswerReview: JSON.parse(JSON.stringify(review)) as JsonValue,
            previousFulfillmentAssessment: {
              goal: { probabilityUnmet: previous!.goal.probability, verdict: criterionVerdict(previous!.goal) },
              criteria: judgedCriteria.map((criterion, index) => ({ id: criterion.id, probabilityUnmet: previous!.criteria[index]!.probability,
                verdict: criterionVerdict(previous!.criteria[index]!) })),
              decisionIds: [...previous!.decisionIds],
              meaning: 'Actual initial assessment of the identical output, original requirements and primary facts. The only new evidence is the completed independent content-review receipt. Reconsider a failed requirement only to the extent that this new receipt actually resolves it. Content approval does not repair missing substantive work, supply unshown execution or undo a factual failure. All original obligations still apply.',
            } } },
        { site, signal: run.abort.signal },
      );
    } finally { addJudgmentUsage(contract.judgmentUsage, usage); }
  };
  context.setLivePhase?.(run, input.scope === 'group' ? 'Checking group with Jev' : 'Checking deliverables with Jev');
  let judgment = await readFulfillment();
  assertOwnedContractSource(contract);
  if (run.terminal) { judgment.recordAction('discarded: the contract already ended'); return null; }
  const hasFulfillmentRefusal = () => criterionVerdict(judgment.goal) !== 'met'
    || judgment.criteria.some(reading => criterionVerdict(reading) !== 'met');
  if (hasFulfillmentRefusal()) tracker.negativeDecided = true;
  let answerReview: FinalAnswerReviewReceipt | undefined;
  let goalProof: GoalObligationProof | undefined;
  let goalFinding: CompletionFinding | undefined;
  let effectiveGoal = judgment.goal;
  let originalObligations: OriginalObligationReceipt | undefined;
  let recordedCheck: TargetReading | null | undefined;
  if (input.scope === 'deliverable') {
    context.setLivePhase?.(run, 'Reviewing final answer with Jev');
    const reviewed = await runFinalAnswerReview({
      context, run, input, judgedCriteria, evidenceOutput: evidence.output, fulfillmentEvidence, primary,
      judgment, reviewBattery, reviewPolicy, bindNativeInput,
      outputOwnerForCurrentAnswer, outputDigestForCurrentAnswer,
      onNativeRefusal: (receipt) => {
        answerReview = receipt;
        tracker.negativeDecided = true;
        const recorded = recordTargetCheck();
        tracker.recordedCheck = recorded;
        return recorded;
      },
    });
    if (reviewed === null) return null;
    answerReview = reviewed.answerReview;
    recordedCheck = reviewed.recordedCheck;
    if (!answerReview.passed) tracker.negativeDecided = true;
    if (recordedCheck !== undefined) tracker.recordedCheck = recordedCheck;
  }
  // The separate content review did not exist during the initial requirements
  // assessment. Reassess with its genuine receipt, never by overriding a
  // reading or retrying an identical evidence basis until it happens to pass.
  if (answerReview?.passed && hasFulfillmentRefusal()) {
    judgment.recordAction('requirements require reassessment with the completed independent content review');
    context.setLivePhase?.(run, 'Re-checking deliverables with Jev');
    judgment = await readFulfillment(answerReview, judgment);
    effectiveGoal = judgment.goal;
    tracker.negativeDecided = hasFulfillmentRefusal();
  }
  if (answerReview?.passed && judgedCriteria.length > 0 && judgment.criteria.every(reading => criterionVerdict(reading) === 'met')
    && input.criteria.filter(criterion => criterion.disposition === 'met-by-structure').every(criterion => criterion.status === 'met')
    && criterionVerdict(judgment.goal) === 'unmet' && judgment.goal.outcome !== 'act') {
    // A hypothetical implication is a separate mandatory premise, never an
    // assumption that the work happened or a reason to repeat the whole task.
    const checkedGoal = await runGoalObligationCheck({
      context, run, judgment, battery: GOAL_OBLIGATIONS[config().acceptanceStakes],
      bindNativeInput, outputDigestForCurrentAnswer,
    });
    if (checkedGoal === null) return null;
    goalProof = checkedGoal.goalProof;
    effectiveGoal = checkedGoal.effectiveGoal;
    goalFinding = checkedGoal.goalFinding;
    tracker.negativeDecided = !goalProof.passed || criterionVerdict(effectiveGoal) !== 'met'
      || judgment.criteria.some(reading => criterionVerdict(reading) !== 'met');
  }
  // Only a deliverable otherwise ready for publication needs this distinct
  // original-source assessment. Units continue to judge their assigned goal.
  // Gates are compared with the tree once, at acceptance below; here the source read at the start stands.
  const beforeCoverageGates = refreshGateResults(evidence.gates, context.configManager,
    source === undefined ? undefined : new Map([[gateSourceKey(tree, scope), source.source]]));
  if (input.scope === 'deliverable' && answerReview?.passed && criterionVerdict(effectiveGoal) === 'met'
    && failedGates(beforeCoverageGates).length === 0 && unverifiedGates(beforeCoverageGates).length === 0
    && judgment.criteria.every(reading => criterionVerdict(reading) === 'met')) {
    const coverage = await runOriginalObligationCoverage({
      context, run, input, evidenceOutput: evidence.output, fulfillmentEvidence,
      answerReview, originalCoverage, bindNativeInput, outputDigestForCurrentAnswer,
    });
    if (coverage === null) return null;
    originalObligations = coverage;
    if (!coverage.passed) tracker.negativeDecided = true;
  }
  return recordedCheck === undefined ? recordTargetCheck() : recordedCheck === null ? null
    : { ...recordedCheck, output: targetOutput() };

  function targetOutput(): string {
    return evidence.output
      + (answerReview?.passed === false ? '\n\nNative final-answer content findings (unfinished substantive work or unsupported claims):\n' + JSON.stringify(answerReview) : '')
      + (goalFinding ? '\n\nNative original-goal obligation to investigate against retained work:\n' + JSON.stringify(goalFinding) : '')
      + (originalObligations?.passed === false ? '\n\nOriginal obligations remain unmet or unverified by the current staged work; preserve completed work and establish the missing original result or evidence:\n'
        + JSON.stringify(originalObligations) : '');
  }
  // A genuine native content refusal is durable before optional localization
  // can fail. This is the same actual failed check, never an approval cache.
  function recordTargetCheck(): TargetReading | null {
    assertOwnedContractSource(contract);
    if (run.terminal) {
      judgment.recordAction('discarded: the contract already ended');
      return null;
    }
    // The one comparison at acceptance: the source the gates and readings saw is still the tree's.
    const currentSource = source === undefined ? undefined : captureGateInput(tree, source, scope).source;
    if (source !== undefined && currentSource !== source.source)
      throw new PublicationPending('The result source changed during acceptance; verify its current contents before publication.');
    const checkId = `${input.targetId}.k${input.checks.length + 1}`;
    const now = run.env.now();
    const verdicts = new Map(judgedCriteria.map((criterion, index) => [criterion.id, criterionVerdict(judgment.criteria[index]!)]));
    const goalVerdict = criterionVerdict(effectiveGoal);
    const currentGates = refreshGateResults(evidence.gates, context.configManager,
      currentSource === undefined ? undefined : new Map([[gateSourceKey(tree, scope), currentSource]]));
    const failing = failedGates(currentGates);
    const unverified = unverifiedGates(currentGates);
    judgedCriteria.forEach((criterion, index) => {
      const reading = judgment.criteria[index]!;
      const recorded: CriterionReading = { checkId, at: now, probabilityUnmet: reading.probability, verdict: verdicts.get(criterion.id)!, outcome: reading.outcome, decisionId: judgment.criteriaDecisionIds[index] };
      criterion.readings.push(recorded);
      criterion.status = recorded.verdict;
    });
    const verdictList = [...verdicts.values()];
    const problems: NudgeKind[] = [
      ...(verdictList.includes('unmet') || goalVerdict === 'unmet' || answerReview?.passed === false
        || originalObligations?.reading.verdict === 'yes' ? ['unmet' as const] : []),
      ...(verdictList.includes('unshown') || goalVerdict === 'unshown'
        || originalObligations?.reading.verdict === 'uncertain' || unverified.length > 0 ? ['unshown' as const] : []),
      ...(failing.length > 0 ? ['gate' as const] : []),
    ];
    const passed = problems.length === 0;
    const check: UnitCheck = {
      id: checkId,
      at: now,
      trigger: input.trigger,
      ...(currentGates === undefined ? {} : { gates: currentGates }),
      goal: { probabilityUnmet: effectiveGoal.probability, verdict: goalVerdict, outcome: effectiveGoal.outcome },
      quality: {},
      // A check that does not pass is handed to correction: a planned fix or the owner.
      result: passed ? 'pass' : 'stall',
      problems,
      qualityProblems: [],
      decisionIds: [...new Set([...(answerReview?.fulfillmentDecisionIds ?? []), ...(answerReview?.decisionIds ?? []), ...judgment.decisionIds, ...(goalProof?.decisionIds ?? []), ...(originalObligations?.decisionIds ?? [])])],
      ...(passed || !bindNativeInput ? {} : { evidenceDigest: refusalDigest() }),
    };
    input.checks.push(check);
    if (passed && source !== undefined) {
      acceptedSources.set(run, { checkId, tree, source });
      const treeId = source.source.startsWith('tree:') ? source.source.slice('tree:'.length) : workingTreeIdentity(tree);
      if (treeId !== null) {
        const record: AcceptanceRecord = { version: 1, checkId, tree: treeId, fixRounds: contract.fixRounds };
        decideRecorded(run, 'checked', acceptanceTarget(contract.id), `accepted result recorded (check ${checkId}, tree ${treeId.slice(0, 12)})`, receiptRecord(record), check.decisionIds);
      }
    }
    judgment.recordAction(`${input.scope} check ${checkId}: ${passed ? 'pass' : 'to correction'}`);
    run.decide('checked', input.targetId, `check ${checkId} (${input.trigger}): ${passed ? 'pass' : problems.join(', ')}`, check.decisionIds);
    run.emit({
      type: 'CONTRACT_CHECKED',
      contractId: contract.id,
      scope: input.scope,
      targetId: input.targetId,
      checkId,
      trigger: input.trigger,
      result: check.result,
      criteria: judgedCriteria.map((criterion, index) => ({ criterionId: criterion.id, verdict: verdicts.get(criterion.id)!, probabilityUnmet: judgment.criteria[index]!.probability, outcome: judgment.criteria[index]!.outcome })),
      goal: { verdict: goalVerdict, outcome: effectiveGoal.outcome },
      quality: [],
      gates: currentGates.map(gateEventSummary),
      decisionIds: check.decisionIds,
    });
    return { check, verdicts, passed, output: targetOutput() };
  }
}
