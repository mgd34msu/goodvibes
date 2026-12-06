/**
 * Deliverable-level Jev reviews: final-answer content review (with scoped claim
 * verification and finding localization), goal-obligation proof, and original-obligation
 * coverage verification.
 */
import { isDeepStrictEqual } from 'node:util';
import { judgmentPort } from '@goodvibes/engine/errors';
import { recordedJudgmentInputHash, hashState, JudgmentContextLimitError, JudgmentError, mapLimit, toJson, type JsonValue, type YesNoReading } from '@goodvibes/judgment';
import { assertSynchronousJudgmentGuard } from '@goodvibes/judgment/decisions';
import { setAgentProgress } from '../agents/progress-audience.js';
import { responseFinding } from '../core/batteries/response-finding.js';
import { boundedPassageCandidates, completionFinding, type CompletionFinding } from '../core/response-completion-findings.js';
import { captureOwnedJson } from '../gate/judgment-input.js';
import { FINAL_ANSWER_REVIEWS } from './batteries/final-answer-review.js';
import { GOAL_OBLIGATIONS } from './batteries/goal-obligations.js';
import { ORIGINAL_OBLIGATION_COVERAGE, originalObligationSource } from './batteries/original-obligation-coverage.js';
import { criterionVerdict, emptyJudgmentUsage, meteredPort } from './check.js';
import { decideRecorded, receiptRecord } from './decision-records.js';
import { answerClaimScopes, completeAnswerClaimCoverage, recordAnswerClaimReview, scopedClaimQuestion, type AnswerClaimOutput, type AnswerClaimReview, type AnswerClaimScope } from './final-answer-claims.js';
import { type finalAnswerEvidence, finalContentEvidence } from './final-answer-evidence.js';
import { goalObligationQuestion, goalObligationSource, type GoalObligationProof } from './goal-obligation-proof.js';
import { nativeContractPort } from './native-decisions.js';
import { nativeContractSourceData } from './native-source.js';
import { assertOwnedContractSource } from './owned-source.js';
import type { ContractRun } from './run-context.js';
import type { StepContext } from './steps.js';
import type { Criterion } from './types.js';
import { addJudgmentUsage } from './usage.js';
import {
  judged,
  type FinalAnswerReviewReceipt,
  type OriginalObligationReceipt,
  type TargetCheckInput,
  type TargetReading,
} from './completion-shared.js';

export interface FulfillmentJudgmentShape {
  readonly goal: YesNoReading;
  readonly criteria: readonly YesNoReading[];
  readonly decisionIds: readonly string[];
}

export async function runFinalAnswerReview(params: {
  readonly context: StepContext;
  readonly run: ContractRun;
  readonly input: TargetCheckInput;
  readonly judgedCriteria: readonly Criterion[];
  readonly evidenceOutput: string;
  readonly fulfillmentEvidence: Record<string, JsonValue>;
  readonly primary: ReturnType<typeof finalAnswerEvidence>;
  readonly judgment: FulfillmentJudgmentShape;
  readonly reviewBattery: (typeof FINAL_ANSWER_REVIEWS)[keyof typeof FINAL_ANSWER_REVIEWS];
  readonly reviewPolicy: FinalAnswerReviewReceipt['policy'];
  readonly bindNativeInput: boolean;
  readonly outputOwnerForCurrentAnswer: () => AnswerClaimOutput;
  readonly outputDigestForCurrentAnswer: () => string;
  readonly onNativeRefusal: (receipt: FinalAnswerReviewReceipt) => TargetReading | null;
}): Promise<{ readonly answerReview: FinalAnswerReviewReceipt; readonly recordedCheck: TargetReading | null | undefined } | null> {
  const {
    context, run, input, judgedCriteria, evidenceOutput, fulfillmentEvidence, primary,
    judgment, reviewBattery, reviewPolicy, bindNativeInput,
    outputOwnerForCurrentAnswer, outputDigestForCurrentAnswer, onNativeRefusal,
  } = params;
  const { contract } = run;
  const fulfillmentAssessment = { targetId: input.targetId,
    goal: { probabilityUnmet: judgment.goal.probability, verdict: criterionVerdict(judgment.goal), outcome: judgment.goal.outcome },
    criteria: judgedCriteria.map((criterion, index) => ({ id: criterion.id, probabilityUnmet: judgment.criteria[index]!.probability,
      verdict: criterionVerdict(judgment.criteria[index]!), outcome: judgment.criteria[index]!.outcome })),
    decisionIds: [...judgment.decisionIds],
    meaning: 'Actual just-completed native original-requirements assessment of this exact output and primary evidence. These readings establish only the requirements and work they assessed. They are not permission to publish, approval of this separate final-content review, proof of unshown execution, or acceptance of a later rewritten answer. Every requirement reading, every gate and the final-content review must all pass before owner publication.' };
  const state = { goal: input.goal, criteria: judged(input.criteria).map(criterion => criterion.text), output: evidenceOutput,
    evidence: { ...finalContentEvidence(fulfillmentEvidence), fulfillmentAssessment }, ...(contract.nativeSource === undefined ? {} : { nativeSource: nativeContractSourceData(contract.nativeSource) }) };
  const outputDigest = outputDigestForCurrentAnswer();
  const targetId = `${contract.id}.final-answer-review`;
  const reviewUsage = emptyJudgmentUsage();
  const site = 'contract.check.final-answer-review';
  let recordedCheck: TargetReading | null | undefined;
  try {
    const rawReviewPort = judgmentPort(site);
    let reviewStateHash: string | undefined;
    let reviewInput: { readonly state: typeof state } | undefined;
    const boundReviewPort: typeof rawReviewPort = { ...rawReviewPort, async ask(request) {
      const captured = captureOwnedJson(request.state) as typeof state;
      if (reviewInput !== undefined && !isDeepStrictEqual(reviewInput.state, captured)) throw new Error('Final-answer evidence changed between content batches');
      reviewInput ??= { state: captured };
      const forwarded: typeof request = { ...request, state: reviewInput.state, ...(bindNativeInput ? { inputBinding: 'state' as const } : {}) };
      const result = await rawReviewPort.ask(forwarded);
      if (!bindNativeInput) return result;
      const recorded = recordedJudgmentInputHash(result, forwarded);
      if (recorded === undefined) throw new JudgmentError('unrecorded', 'Final-answer review requires its actual recorded input.');
      if (reviewStateHash !== undefined && reviewStateHash !== recorded) throw new Error('Final-answer recorded input changed between content batches');
      reviewStateHash = recorded;
      return result;
    } };
    const reviewPort = meteredPort(nativeContractPort(contract, context.native, boundReviewPort, run.abort.signal), reviewUsage);
    const readContent = async () => {
      try { return [await reviewBattery.run(reviewPort, state, { site, signal: run.abort.signal })]; }
      catch (error) {
        if (!(error instanceof JudgmentContextLimitError)) throw error;
        const unfinished = await reviewBattery.runSome(reviewPort, state, ['unfinished'], { site, signal: run.abort.signal });
        const unsupported = await reviewBattery.runSome(reviewPort, state, ['unsupported'], { site, signal: run.abort.signal });
        return [unfinished, unsupported];
      }
    };
    const reviews = await readContent();
    assertOwnedContractSource(contract);
    if (run.terminal) { for (const review of reviews) review.recordAction('discarded: the contract already ended'); return null; }
    const readings = Object.assign({}, ...reviews.map(review => review.readings)) as Record<'unfinished' | 'unsupported', YesNoReading>;
    if (!readings.unfinished || !readings.unsupported) throw new Error('Final-answer review is missing a required reading');
    const overviewUnsupported = readings.unsupported;
    let claimReviews: AnswerClaimReview[] | undefined;
    if (criterionVerdict(overviewUnsupported) === 'unmet' && overviewUnsupported.outcome !== 'act') {
      // Resolve a broad uncertain objection with bounded semantic work,
      // not another full draft or another identical overall question.
      const claimAbort = new AbortController();
      const claimSignal = AbortSignal.any([run.abort.signal, claimAbort.signal]);
      const inspect = async (scope: AnswerClaimScope): Promise<AnswerClaimReview[]> => {
        claimSignal.throwIfAborted();
        let stateHash: string | undefined;
        const raw = judgmentPort(site);
        const bound: typeof raw = { ...raw, async ask(request) {
          const forwarded: typeof request = { ...request, ...(bindNativeInput ? { inputBinding: 'state' as const } : {}), questions: { ...request.questions,
            unsupported: scopedClaimQuestion(reviewBattery.items.unsupported.question, scope, outputDigest) } };
          const result = await raw.ask(forwarded);
          if (bindNativeInput) {
            stateHash = recordedJudgmentInputHash(result, forwarded);
            if (stateHash === undefined) throw new JudgmentError('unrecorded', 'Scoped answer review requires its actual recorded input.');
          }
          return result;
        } };
        const review = await reviewBattery.runSome(meteredPort(nativeContractPort(contract, context.native, bound, claimSignal), reviewUsage),
          { ...state, claimScope: { start: scope.start, end: scope.end,
            ...(scope.version === 2 ? { version: 2, outputDigest: scope.outputDigest } : { textDigest: scope.textDigest }),
            text: evidenceOutput.slice(scope.start, scope.end) } },
          ['unsupported'], { site, signal: claimSignal });
        assertOwnedContractSource(contract);
        const reading = review.readings.unsupported;
        if (reading === undefined) throw new Error('Scoped answer review is missing its required reading');
        review.recordAction(criterionVerdict(reading) === 'met' ? 'This exact passage is supported; all other passages, original requirements and publication checks remain required.' : 'Retain this exact passage and primary evidence for focused investigation; a broad suspicion is not a new drafting task.');
        if (bindNativeInput && !stateHash || !review.result.decisionId) throw new Error('Scoped answer review has no required input/decision binding');
        // One request per passage, never split further: an unsettled passage is handed to the
        // correction as a passage to investigate, so the request count follows the answer's length only.
        const { probability, verdict, outcome } = reading;
        return [recordAnswerClaimReview(scope, { ...(stateHash === undefined ? {} : { stateHash }), decisionId: review.result.decisionId, reading: { probability, verdict, outcome } })];
      };
      // At most MAX_ANSWER_PASSAGES requests (answerClaimScopes lengthens
      // passages of a long answer). Only the worst reading is used, so a
      // passage read decisively unsupported settles the answer and the
      // passages not yet started are skipped.
      const pending = new Set<Promise<AnswerClaimReview[]>>();
      let settled: AnswerClaimReview | undefined;
      const decisive = (review: AnswerClaimReview): boolean => review.reading.probability > 0.5 && review.reading.outcome === 'act';
      const scopes = answerClaimScopes(evidenceOutput, 0, evidenceOutput.length, undefined, outputOwnerForCurrentAnswer());
      let started = 0;
      try {
        claimReviews = (await mapLimit(scopes, 4, async scope => {
          if (settled !== undefined) return [];
          started += 1;
          // The owner's status line names the passage being read, so a long answer's check is not a silent wait.
          const owner = context.getStatus(contract.ownerAgentId);
          if (owner !== null && owner.status === 'running') setAgentProgress(owner, `Contract ${contract.id}: checking answer passage ${started} of ${scopes.length}`, 'operator');
          const job = inspect(scope); pending.add(job);
          try {
            const reviewed = await job;
            settled ??= reviewed.find(decisive);
            return reviewed;
          }
          catch (error) { claimAbort.abort(error); throw error; }
          finally { pending.delete(job); }
        })).flat();
      } catch (error) {
        claimAbort.abort(error);
        while (pending.size) await Promise.allSettled([...pending]);
        throw error;
      } finally {
        context.ownerProgress(run);
      }
      if (settled === undefined && !completeAnswerClaimCoverage(evidenceOutput, claimReviews, outputOwnerForCurrentAnswer())) throw new Error('Scoped answer checks do not cover the complete answer');
      const worst = claimReviews.reduce((previous, current) => current.reading.probability > previous.reading.probability ? current : previous);
      readings.unsupported = { kind: 'yes-no', ...worst.reading };
    }
    const passed = Object.values(readings).every(reading => criterionVerdict(reading) === 'met');
    const recordReview = (findings: readonly CompletionFinding[] = []): FinalAnswerReviewReceipt => {
      if (bindNativeInput && reviewStateHash === undefined) throw new Error('Final-answer review has no recorded input binding');
      const receipt: FinalAnswerReviewReceipt = { schemaVersion: 2, policy: reviewPolicy, ...(reviewStateHash === undefined ? {} : { stateHash: reviewStateHash }),
        fulfillmentDecisionIds: fulfillmentAssessment.decisionIds, outputDigest, passed,
        ...(!passed && bindNativeInput ? { negativeHold: 'native-refusal-check-v1' as const } : {}),
        ...(findings.length ? { findings } : {}),
        readings: Object.fromEntries(Object.entries(readings).map(([key, { probability, verdict, outcome }]) => [key, { probability, verdict, outcome }])) as FinalAnswerReviewReceipt['readings'],
        ...(claimReviews ? { overviewUnsupported: { probability: overviewUnsupported.probability, verdict: overviewUnsupported.verdict, outcome: overviewUnsupported.outcome }, claimReviews } : {}),
        decisionIds: [...reviews.flatMap(review => review.result.decisionId ? [review.result.decisionId] : []), ...(claimReviews?.map(review => review.decisionId) ?? [])],
      };
      decideRecorded(run, 'checked', targetId, `final answer review: ${passed ? 'passed' : `refused${findings.length ? ` (${findings.length} finding${findings.length === 1 ? '' : 's'})` : ''}`}`,
        receiptRecord(receipt), [...receipt.decisionIds]);
      return receipt;
    };
    if (!passed && bindNativeInput) {
      const initialReceipt = recordReview();
      recordedCheck = onNativeRefusal(initialReceipt);
      if (recordedCheck === null) return null;
      const checkpoint = context.checkpoint;
      if (!checkpoint) throw new JudgmentError('unrecorded', 'The native content refusal requires its original checkpoint owner.');
      assertSynchronousJudgmentGuard(() => checkpoint.call(context, run), 'retention');
      assertOwnedContractSource(contract);
      if (run.terminal) return null;
    }
    const passages = new Map<string, { reference: string; quote: string }>();
    const candidates: { id: string; content: { reference: string; quotePrefix: string; source: string; start: number; end: number } }[] = [];
    const addPassages = (text: string, source: string, reference: string) => {
      for (const passage of boundedPassageCandidates(text)) {
        const id = `passage-${candidates.length}`;
        const location = `${reference} at character ${passage.start}`;
        passages.set(id, { reference: location, quote: passage.quote });
        // Complete source text is already supplied in the shared state.
        // A bounded search prefix avoids duplicating a very long passage.
        candidates.push({ id, content: { reference: location, quotePrefix: passage.quote.slice(0, 200),
          source, start: passage.start, end: passage.end } });
      }
    };
    addPassages(evidenceOutput, 'context.evidence.output', 'current final answer');
    (primary?.artifacts ?? []).forEach((artifact, index) => addPassages(artifact.content,
      `context.evidence.evidence.currentArtifacts[${index}].content`, `current artifact ${artifact.path}`));
    const pendingFindings = passed ? [] : (Object.keys(readings) as ('unfinished' | 'unsupported')[])
      .filter(key => criterionVerdict(readings[key]) === 'unmet').map(async (key): Promise<CompletionFinding> => {
        const finding = completionFinding(key);
        if (key === 'unsupported' && claimReviews) {
          const held = claimReviews.filter(review => review.reading.probability > 0.5);
          return { ...finding, assessment: held.every(review => review.reading.verdict === 'yes' && review.reading.outcome === 'act') ? 'confirmed' : 'unresolved',
            localization: 'candidate-to-investigate', passage: { reference: `current final answer at characters ${held[0]!.start}-${held[0]!.end}`,
              quote: evidenceOutput.slice(held[0]!.start, held[0]!.end) },
            preserve: ['All passed work, supported answer passages and unchanged artifacts.'],
            remaining: held.map(review => `Investigate only the factual claims at answer characters ${review.start}-${review.end}; compare the exact primary execution/source record. Correct a claim only when that evidence establishes the discrepancy. Do not redraft the whole answer or repeat completed review work.`) };
        }
        try {
          const selected = await responseFinding.select(
            meteredPort(nativeContractPort(contract, context.native, judgmentPort('contract.check.final-answer-finding'), run.abort.signal), reviewUsage),
            { issue: finding.issue, evidence: state, candidateReferenceMeaning: 'Each candidate locates an exact complete passage in the supplied shared evidence. source is its path in this selection request; start/end are UTF-16 offsets into that original string, before trimming surrounding whitespace. quotePrefix is only a bounded search aid. Inspect the entire referenced passage and its context, including qualifiers after the prefix. No original answer or artifact text has been truncated or removed.' }, candidates, { site: 'contract.check.final-answer-finding', signal: run.abort.signal },
          );
          const passage = passages.get(selected.pick.choice);
          selected.recordAction('Localize a rejected final-answer finding; no publication permission is granted.');
          return { ...finding, assessment: readings[key].verdict === 'yes' && readings[key].outcome === 'act' ? 'confirmed' : 'unresolved', localization: passage ? selected.outcome === 'act' ? 'established' : 'candidate-to-investigate' : 'unavailable', ...(passage ? { passage } : {}) };
        } catch {
          run.abort.signal.throwIfAborted();
          // Optional passage localization failure must not discard or overturn an already-decided refusal.
          return {
            ...finding,
            assessment: readings[key].verdict === 'yes' && readings[key].outcome === 'act' ? 'confirmed' : 'unresolved',
            localization: 'unavailable',
          };
        }
      });
    const localized = await Promise.allSettled(pendingFindings);
    const lookupFailure = localized.find(result => result.status === 'rejected');
    if (lookupFailure?.status === 'rejected') throw lookupFailure.reason;
    const findings = localized.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
    assertOwnedContractSource(contract);
    if (run.terminal) return null;
    const answerReview = recordReview(findings);
    for (const review of reviews) review.recordAction(answerReview.passed ? 'final answer content passed; original-requirement readings and gates must also pass before publication' : 'final answer content rejected; publication remains held');
    return { answerReview, recordedCheck };
  } finally { addJudgmentUsage(contract.judgmentUsage, reviewUsage); }
}

export async function runGoalObligationCheck(params: {
  readonly context: StepContext;
  readonly run: ContractRun;
  readonly judgment: FulfillmentJudgmentShape;
  readonly battery: (typeof GOAL_OBLIGATIONS)[keyof typeof GOAL_OBLIGATIONS];
  readonly bindNativeInput: boolean;
  readonly outputDigestForCurrentAnswer: () => string;
}): Promise<{ readonly goalProof: GoalObligationProof; readonly effectiveGoal: YesNoReading; readonly goalFinding?: CompletionFinding } | null> {
  const { context, run, judgment, battery, bindNativeInput, outputDigestForCurrentAnswer } = params;
  const { contract } = run;
  const state = goalObligationSource(contract), literalSourceDigest = hashState(state);
  const usage = emptyJudgmentUsage(), site = 'contract.check.goal-obligations';
  let stateHash: string | undefined;
  try {
    const raw = judgmentPort(site);
    const bound: typeof raw = { ...raw, async ask(request) {
      const forwarded: typeof request = { ...request, ...(bindNativeInput ? { inputBinding: 'state' as const } : {}), questions: { ...request.questions, omitted: goalObligationQuestion(battery.items.omitted.question, literalSourceDigest) } };
      const result = await raw.ask(forwarded);
      if (bindNativeInput) {
        stateHash = recordedJudgmentInputHash(result, forwarded);
        if (stateHash === undefined) throw new JudgmentError('unrecorded', 'Goal-obligation review requires its actual recorded input.');
      }
      return result;
    } };
    const result = await battery.run(meteredPort(nativeContractPort(contract, context.native, bound, run.abort.signal), usage), state, { site, signal: run.abort.signal });
    assertOwnedContractSource(contract);
    if (run.terminal) { result.recordAction('discarded: contract already ended'); return null; }
    const { probability, verdict, outcome } = result.readings.omitted;
    const passed = criterionVerdict(result.readings.omitted) === 'met';
    if (bindNativeInput && !stateHash) throw new Error('Goal-obligation reading has no original-source binding');
    const goalProof: GoalObligationProof = { schemaVersion: 1, policy: { name: battery.name, version: battery.version }, literalSourceDigest, outputDigest: outputDigestForCurrentAnswer(), ...(stateHash === undefined ? {} : { stateHash }),
      sourceJudgmentDecisionIds: [...judgment.decisionIds], sourceGoal: { probability: judgment.goal.probability, verdict: judgment.goal.verdict, outcome: judgment.goal.outcome },
      reading: { probability, verdict, outcome }, decisionIds: result.result.decisionId ? [result.result.decisionId] : [], passed };
    decideRecorded(run, 'checked', `${contract.id}.goal-obligations`, `original goal obligations: ${passed ? 'covered by the criteria' : 'not established by the criteria'}`,
      receiptRecord(goalProof), [...goalProof.decisionIds]);
    result.recordAction(passed ? 'The literal criteria cover the complete original goal; completion also requires their actual current checks, content approval, gates and successful publication.' : 'The literal criteria do not establish the whole original goal; retain the original goal hold.');
    if (passed) {
      const effectiveGoal = [result.readings.omitted, ...judgment.criteria]
        .reduce((worst, reading) => reading.probability > worst.probability ? reading : worst);
      return { goalProof, effectiveGoal };
    }
    const candidates = boundedPassageCandidates(contract.ask).map((passage, index) => ({
      id: `obligation-${index}`,
      content: { reference: `original request at character ${passage.start}`, quote: passage.quote },
    }));
    let passage: { readonly reference: string; readonly quote: string } | undefined;
    try {
      const selected = await responseFinding.select(meteredPort(nativeContractPort(contract, context.native, judgmentPort('contract.check.goal-obligation-finding'), run.abort.signal), usage),
        { issue: 'The original goal contains an obligation not established by the literal checked criteria. Locate that exact original obligation; this does not prove its actual work is absent.', evidence: { originalSource: state, reading: goalProof.reading } },
        candidates, { site: 'contract.check.goal-obligation-finding', signal: run.abort.signal });
      passage = candidates.find(candidate => candidate.id === selected.pick.choice)?.content;
      selected.recordAction('Identify the original obligation to investigate against retained work, not another complete draft or a new whole-task assignment.');
    } catch {
      run.abort.signal.throwIfAborted();
      // Optional localization failure must not discard an already-decided goal-obligation refusal.
      passage = undefined;
    }
    const goalFinding: CompletionFinding = { ...completionFinding('unfinished'), assessment: 'unresolved',
      issue: 'The checked criteria do not yet establish every original goal obligation; this does not establish that accepted work is missing.',
      repair: 'Compare the quoted original obligation with retained primary observations and completed work first. Add only demonstrated missing work or the specific missing evidence; do not repeat accepted inspections or redraft the whole result.',
      preserve: ['All genuinely passed criteria, accepted results, supported answer passages and unchanged artifacts.'],
      localization: passage ? 'candidate-to-investigate' : 'unavailable', ...(passage ? { passage } : {}) };
    return { goalProof, effectiveGoal: judgment.goal, goalFinding };
  } finally { addJudgmentUsage(contract.judgmentUsage, usage); }
}

export async function runOriginalObligationCoverage(params: {
  readonly context: StepContext;
  readonly run: ContractRun;
  readonly input: TargetCheckInput;
  readonly evidenceOutput: string;
  readonly fulfillmentEvidence: Record<string, JsonValue>;
  readonly answerReview: FinalAnswerReviewReceipt;
  readonly originalCoverage: (typeof ORIGINAL_OBLIGATION_COVERAGE)[keyof typeof ORIGINAL_OBLIGATION_COVERAGE];
  readonly bindNativeInput: boolean;
  readonly outputDigestForCurrentAnswer: () => string;
}): Promise<OriginalObligationReceipt | null> {
  const {
    context, run, input, evidenceOutput, fulfillmentEvidence,
    answerReview, originalCoverage, bindNativeInput, outputDigestForCurrentAnswer,
  } = params;
  const { contract } = run;
  const original = originalObligationSource(contract);
  const coverageEvidence = { ...finalContentEvidence(fulfillmentEvidence),
    finalAnswerReview: toJson(answerReview) };
  const state = { original, assignedGoal: input.goal, output: evidenceOutput, evidence: coverageEvidence,
    hostStages: ['native-acceptance', 'artifact-application', 'answer-delivery'] };
  const binding = { sourceDigest: hashState(original), outputDigest: outputDigestForCurrentAnswer() };
  const usage = emptyJudgmentUsage();
  try {
    const site = 'contract.check.original-obligation-coverage';
    const port = judgmentPort(site);
    let stateHash: string | undefined;
    const boundPort: typeof port = { ...port, async ask(request) {
      const forwarded: typeof request = { ...request, ...(bindNativeInput ? { inputBinding: 'state' as const } : {}) };
      const result = await port.ask(forwarded);
      if (bindNativeInput) {
        stateHash = recordedJudgmentInputHash(result, forwarded);
        if (stateHash === undefined) throw new JudgmentError('unrecorded', 'Original-obligation review requires its actual recorded input.');
      }
      return result;
    } };
    const result = await originalCoverage.run(
      meteredPort(nativeContractPort(contract, context.native, boundPort, run.abort.signal), usage),
      state, { site, signal: run.abort.signal },
    );
    assertOwnedContractSource(contract);
    if (run.terminal) { result.recordAction('discarded: the contract already ended'); return null; }
    if (bindNativeInput && !stateHash || !result.result.decisionId) throw new JudgmentError('unrecorded', 'Original-obligation coverage requires its actual recorded input and decision.');
    const { probability, verdict, outcome } = result.readings.original_obligations_unmet;
    const originalObligations: OriginalObligationReceipt = {
      schemaVersion: 2, policy: { name: originalCoverage.name, version: originalCoverage.version },
      ...binding, ...(stateHash === undefined ? {} : { stateHash }),
      reading: { probability, verdict, outcome },
      decisionIds: [result.result.decisionId],
      passed: criterionVerdict(result.readings.original_obligations_unmet) === 'met',
    };
    decideRecorded(run, 'checked', `${input.targetId}.original-obligations`, `original obligations: ${originalObligations.passed ? 'supported by the result' : 'unmet or unverified'}`,
      receiptRecord(originalObligations), [...originalObligations.decisionIds]);
    result.recordAction(originalObligations.passed
      ? 'Original obligations supported by the staged result; actual artifact application and answer delivery remain mandatory host stages.'
      : 'Original obligations unmet or unverified; retain staged work and withhold publication.');
    return originalObligations;
  } finally { addJudgmentUsage(contract.judgmentUsage, usage); }
}
