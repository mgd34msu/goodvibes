/**
 * Evidence assembly and retained native refusal verification for group and deliverable checks.
 */
import { isDeepStrictEqual } from 'node:util';
import { JudgmentError, type JsonValue } from '@goodvibes/judgment';
import { parseCompletionReportParts } from '../agents/completion-report.js';
import { finalAnswerUnit } from './answer.js';
import { projectCheckEvidence } from './check-evidence-projection.js';
import { currentFileObservationsAsync } from './current-file-observations.js';
import { decisionReceipt, decisionReceiptText } from './decision-records.js';
import { CHECK_READING_RULES, collectChanges, compactCompletionCommands, headAndTail, judgeEvidence, trimEvidence, type EvidenceCommand, type FileChange, type UnitEvidence } from './evidence.js';
import { finalAnswerEvidence } from './final-answer-evidence.js';
import { captureGateInput, type GateSourceInputIdentity } from './gate-input.js';
import { gateEventSummary, runContractGates } from './gates.js';
import { ownerEvidenceForModel } from './owner-evidence.js';
import { assertOwnedContractSource } from './owned-source.js';
import { preserveDeclaredReadReceipts, readPrivateReceiptArchives, verifyPrivateReceiptPreservation } from './private-read-receipts.js';
import { reviewInventoryObservationAsync, compactReviewInventory } from './review-inventory.js';
import type { ContractRun } from './run-context.js';
import type { StepContext } from './steps.js';
import { contractSourceScope } from './work-receipts.js';
import {
  PublicationPending,
  judged,
  touchedPathsOf,
  type FinalAnswerReviewReceipt,
  type TargetCheckInput,
  type TargetReading,
} from './completion-shared.js';

/** The paths the given units' write and edit calls named: changes outside git. */
function writtenPathsOf(run: ContractRun, unitIds: ReadonlySet<string>): Set<string> {
  return new Set([...unitIds].flatMap((id) => [...run.unitRuntimes.get(id)?.writtenPaths ?? []]));
}

export interface AssembledTargetEvidence {
  readonly evidence: UnitEvidence;
  readonly rawEvidence: Record<string, JsonValue>;
  readonly primary: ReturnType<typeof finalAnswerEvidence>;
  readonly acceptanceEvidence: Record<string, JsonValue>;
  readonly changes: readonly FileChange[];
}

export async function assembleTargetEvidence(
  context: StepContext,
  run: ContractRun,
  input: TargetCheckInput,
  tree: string,
  scope: readonly string[] | undefined,
): Promise<AssembledTargetEvidence | null> {
  const { contract } = run;
  preserveDeclaredReadReceipts(contract, context.readOwnerEvidence?.(contract, ''));
  const paths = new Set(contract.units.filter((unit) => input.unitIds.has(unit.id)).flatMap((unit) => unit.touchedPaths));
  const changes = (await collectChanges({ baseline: input.baseline }, { cwd: tree, writtenPaths: writtenPathsOf(run, input.unitIds) })).filter((change) => paths.has(change.path));
  const gates = await runContractGates({ configManager: context.configManager, cwd: tree, runtimeBus: context.runtimeBus, sessionId: contract.sessionId, contractId: contract.id, targetId: input.targetId, scope, project: contract.projectRoot,
    changedPaths: touchedPathsOf(contract, input.scope === 'group' ? input.unitIds : undefined), signal: run.abort.signal });
  for (const unit of contract.units.filter(unit => input.unitIds.has(unit.id))) {
    const preservation = verifyPrivateReceiptPreservation(contract, unit, tree);
    if (preservation) gates.push(preservation);
  }
  if (run.terminal) return null;
  assertOwnedContractSource(contract);
  const planChecks = contract.decisions.filter(decision => decision.action === 'plan-accepted' && decision.targetId === contract.id)
    .map(decision => ({ at: decision.at, reason: decision.reason, decisionIds: [...decision.decisionIds] }));
  const evidenceGroups = new Set(contract.units.filter(unit => input.unitIds.has(unit.id)).map(unit => unit.groupId));
  // A later group can depend on receipts from earlier groups. Keep their
  // actual observations and checks available without adding them to this
  // group's changed paths or asking workers to repeat accepted work.
  for (const id of evidenceGroups) {
    for (const dependency of contract.groups.find(group => group.id === id)?.dependsOn ?? []) evidenceGroups.add(dependency);
  }
  const evidenceUnits = contract.units.filter(unit => evidenceGroups.has(unit.groupId));
  const ownerPriorReads = context.readOwnerEvidence?.(contract, input.output + '\n' + changes.map(change => change.diff).join('\n')) ?? null;
  const sourceScope = contractSourceScope({ ...contract, units: evidenceUnits }, tree, ownerPriorReads ?? undefined,
    input.criteria.map(criterion => ({ field: `criterion ${criterion.id}`, text: criterion.text })), contract);
  const answerSource = input.scope === 'deliverable' ? finalAnswerUnit(contract) : undefined;
  const sourceReport = answerSource ? parseCompletionReportParts(answerSource.answer ?? '')?.report : undefined;
  const sourceCheck = answerSource?.checks.at(-1);
  const currentAnswerSource = answerSource && sourceReport && typeof sourceReport.finalAnswer === 'string'
    && sourceReport.finalAnswer.trim() === input.output && sourceCheck?.result === 'pass' && sourceCheck.decisionIds.length > 0
    ? { unitId: answerSource.id,
      reportAt: { storage: 'native-contract-store', contractId: contract.id, unitId: answerSource.id, field: 'answer' },
      reportMetadata: Object.fromEntries(Object.entries(sourceReport).filter(([key]) => key !== 'finalAnswer')) as JsonValue,
      field: 'finalAnswer',
      transformation: 'Trim only surrounding whitespace from the parsed finalAnswer field.',
      nativeUnitCheck: { id: sourceCheck.id, result: sourceCheck.result, decisionIds: [...sourceCheck.decisionIds] },
      meaning: 'Actual native host extraction of this exact output from the stored accepted unit completion report, with its complete other report fields and real passed unit check. The field text is supplied once as output. This establishes answer provenance and normal return of the candidate for host checking, not acceptance of this new root review, owner publication, external execution or substantive facts merely asserted in the report.' }
    : undefined;
  const evidence = trimEvidence({ output: input.output, changes, gates,
    commands: compactCompletionCommands(evidenceUnits.flatMap<EvidenceCommand>(unit => unit.commandEvidence ?? [])), orchestration: {
    contractId: contract.id, createdAt: contract.createdAt, origin: contract.origin, planChecks,
    continuationEvidence: contract.taskEvidence ?? '',
    ...(currentAnswerSource ? { currentAnswerSource } : {}),
    // The model view: the checked units' files and the quoted reads, no call ids or journal sizes.
    ownerPriorReads: ownerPriorReads === null ? null : ownerEvidenceForModel(ownerPriorReads, evidenceUnits.flatMap(unit => unit.files)) ?? null,
    referenceOperations: sourceScope.referenceOperations,
    sourceJsonReferenceComparisons: sourceScope.sourceJsonReferenceComparisons,
    sourceReferenceComparisons: sourceScope.sourceReferenceComparisons,
    repairPlanAdmissions: contract.decisions.filter(decision => decision.action === 'fix-planned' && decision.decisionIds.length > 0)
      .map(decision => ({ id: decision.id, targetId: decision.targetId, at: decision.at, reason: decision.reason, decisionIds: [...decision.decisionIds] })),
    readingRules: CHECK_READING_RULES,
    repairPlanAdmissionsMeaning: 'Each repairPlanAdmissions row is the actual host admission of a repair plan with its validation decision identities; it is not approval of the repaired result or final answer.',
    currentFiles: await currentFileObservationsAsync(tree, changes.map(change => change.path), { includeText: input.scope === 'deliverable', owner: contract }, run.abort.signal),
    ...(contract.reviewInventory ? { reviewInventory: compactReviewInventory((await reviewInventoryObservationAsync(contract,
      await currentFileObservationsAsync(tree, contract.units.flatMap(unit => unit.checks.at(-1)?.reviewedFiles?.map(file => file.path) ?? []), { owner: contract }, run.abort.signal), run.abort.signal))!) as unknown as JsonValue } : {}),
    privateArtifacts: readPrivateReceiptArchives(contract),
    currentValidation: {
      scope: input.scope, targetId: input.targetId, status: 'in-progress',
      validationOrder: input.scope === 'deliverable' ? ['original-requirements', 'final-answer-content', 'original-requirements-with-content-receipt-if-needed', 'owner-publication'] : ['group-requirements'],
      publicationRule: input.scope === 'deliverable'
        ? 'This native Jev judgment is reviewing this exact final contract answer now. The host only commits and delivers this checked answer after this judgment passes. A requirement for native Jev to validate this final answer is performed by this very check; it cannot require an earlier successful record of its own verdict. The final-content review is a separate mandatory step. If this requirements assessment does not pass, the host assesses the unchanged original requirements again with the actual successful content-review receipt before publishing. Pending application of these staged artifacts and delivery of this exact checked answer are mandatory later host operations, not already completed actions or missing substantive work. This is not approval and does not replace independently required project-side validations or checks of later rewritten answers.'
        : 'This native Jev judgment is reviewing the combined group output now. The host advances the group only after this judgment passes. This is not approval or evidence of a later deliverable or rewritten-answer check.',
    },
    inputGeneration: contract.inputSnapshot?.id ?? null,
    firstUnitStartedAt: contract.decisions.find(decision => decision.action === 'spawned' && contract.units.some(unit => unit.id === decision.targetId))?.at ?? null,
    groups: contract.groups.filter(group => evidenceGroups.has(group.id) && group.id !== input.targetId).map(group => ({
      id: group.id, goal: group.goal, status: group.status,
      criteria: judged(group.criteria).map(criterion => ({ id: criterion.id, text: criterion.text, verdict: criterion.status })),
      latestCheck: group.checks.length ? { id: group.checks.at(-1)!.id, result: group.checks.at(-1)!.result,
        decisionIds: [...group.checks.at(-1)!.decisionIds] } : null,
    })),
    units: (() => {
      const totalReadRows = evidenceUnits.reduce((sum, unit) => sum + (unit.readEvidence?.length ?? 0), 0);
      const isAlreadyInOutput = (unit: (typeof evidenceUnits)[number]): boolean => {
        const trimmed = unit.answer?.trim() ?? '';
        if (unit.status !== 'passed' || trimmed.length === 0) return false;
        if (input.scope === 'group' && unit.groupId === input.targetId) return true;
        if (input.output.includes(trimmed)) return true;
        const parsedFinal = parseCompletionReportParts(trimmed)?.report.finalAnswer?.trim();
        return typeof parsedFinal === 'string' && parsedFinal.length > 0 && input.output.includes(parsedFinal);
      };
      const totalOtherAnswers = evidenceUnits.reduce((sum, unit) => {
        if (unit.status !== 'passed' || isAlreadyInOutput(unit)) return sum;
        return sum + (unit.answer?.trim().length ?? 0);
      }, 0);
      // Keep group and deliverable checks inside Jev's 32k normal-context window without ever
      // shortening `input.output`: avoid duplicating answers already present in `output`,
      // summarize large passed-unit read ledgers, and bound peer acceptedAnswers proportionally.
      const peerBudget = Math.max(0, 62_000 - input.output.length - 10_000);
      const peerCount = evidenceUnits.filter(unit => unit.status === 'passed' && (unit.answer?.trim().length ?? 0) > 0 && !isAlreadyInOutput(unit)).length;
      const perPeerAnswerCap = totalOtherAnswers > peerBudget && peerCount > 0
        ? Math.max(800, Math.floor(peerBudget / peerCount))
        : undefined;
      const summarizeReads = totalReadRows > 40;
      return evidenceUnits.map(unit => {
        const answerAlreadyInOutput = isAlreadyInOutput(unit);
        const check = unit.checks.at(-1);
        const passedWithCheck = unit.status === 'passed' && check?.result === 'pass' && check.decisionIds.length > 0;
        return {
          id: unit.id, groupId: unit.groupId, goal: unit.goal, status: unit.status, dependsOn: [...unit.dependsOn],
          criteria: judged(unit.criteria).map(criterion => ({ id: criterion.id, text: criterion.text, verdict: criterion.status,
            serves: [...criterion.serves], ...(criterion.contribution ? { contribution: { ...criterion.contribution } } : {}) })),
          acceptedAnswer: unit.status !== 'passed'
            ? null
            : answerAlreadyInOutput
              ? `Included verbatim in output above under ${unit.id} "${unit.title}".`
              : perPeerAnswerCap !== undefined && (unit.answer ?? '').length > perPeerAnswerCap
                ? headAndTail(unit.answer ?? '', perPeerAnswerCap)
                : unit.answer ?? '',
          // A unit's gates are shown by their outcomes; their output stays on the unit's check.
          latestCheck: unit.checks.length ? JSON.parse(JSON.stringify({ ...unit.checks.at(-1)!, gates: unit.checks.at(-1)!.gates?.map(gateEventSummary) })) as JsonValue : null,
          readObservations: summarizeReads && passedWithCheck && (unit.readEvidence?.length ?? 0) > 0
            ? {
              representation: 'passed-unit-read-summary',
              readCount: unit.readEvidence!.length,
              checkedBy: check.id,
              source: { storage: 'native-contract-store', contractId: contract.id, unitId: unit.id, field: 'readEvidence' },
            }
            : (unit.readEvidence ?? []).map(({ path, returnedRanges, returnedLines, contentKind, returnedContent }, index) => {
              const accepted = input.scope === 'deliverable' && passedWithCheck;
              return {
                path, returnedRanges: [...returnedRanges], returnedLines,
                ...(contentKind === 'declared-reference' && returnedContent !== undefined ? { contentKind, ...(accepted ? {
                  bodySource: { storage: 'native-contract-store', contractId: contract.id, unitId: unit.id, field: 'readEvidence', index },
                  returnedContentBytes: Buffer.byteLength(returnedContent),
                  validatedByCheckId: check.id, decisionIds: [...check.decisionIds],
                } : { returnedContent }) } : {}),
              };
            }),
        };
      });
    })(),
    meaning: 'Actual host records for this contract, the checked units and their dependency groups. Declared reference contents are actual retained reads, allowing the assigned scope to be compared with observed ranges. For the deliverable only, reference text already checked by a passed native unit check is represented by its native storage reference, byte length, observed ranges and actual check/decision identifiers; the full original text remains retained in that unit. These earlier checks establish only their checked scope, never approval of this answer or changed artifacts. Complete accepted answers, latest checks, current artifact changes and command receipts remain supplied here. Continuation evidence supplies context, never extra requirements or authority. Observed returned ranges are read receipts, not proof of review quality or complete requested scope. Plan, unit and earlier-group acceptance remain separate from approval of the group or deliverable now being checked.',
  } }, { goal: input.goal, brief: '', files: [] });
  if (run.terminal) return null;
  assertOwnedContractSource(contract);
  const rawEvidence = judgeEvidence(evidence) as Record<string, JsonValue>;
  const primary = input.scope === 'deliverable' ? finalAnswerEvidence(contract, rawEvidence, input.summaries, changes, input.output) : undefined;
  // The one model-facing rendering (current-file rows as a lossless table); the native rows stay in rawEvidence.
  const acceptanceEvidence = projectCheckEvidence(primary?.evidence ?? rawEvidence);
  return { evidence, rawEvidence, primary, acceptanceEvidence, changes };
}

/**
 * If a native contract already recorded a non-passing check for this exact refusal digest,
 * verify the retained refusal receipt and return it without resampling.
 */
export function checkRetainedNativeRefusal(params: {
  readonly context: StepContext;
  readonly run: ContractRun;
  readonly input: TargetCheckInput;
  readonly evidenceOutput: string;
  readonly site: string;
  readonly tree: string;
  readonly scope: readonly string[] | undefined;
  readonly source: GateSourceInputIdentity | undefined;
  readonly refusalDigest: () => string;
}): TargetReading | undefined {
  const { context, run, input, evidenceOutput, site, tree, scope, source, refusalDigest } = params;
  const { contract } = run;
  const prior = input.checks.at(-1);
  if (contract.nativeSource === undefined || prior === undefined || prior.result === 'pass'
    || typeof prior.evidenceDigest !== 'string' || prior.evidenceDigest !== refusalDigest()) {
    return undefined;
  }
  const review = input.scope === 'deliverable' ? contract.decisions.findLast(decision => decision.action === 'checked'
    && decision.targetId === `${contract.id}.final-answer-review` && decision.decisionIds.every(id => prior.decisionIds.includes(id))) : undefined;
  let refusedReview: string | undefined;
  if (review) {
    let receipt: FinalAnswerReviewReceipt;
    try {
      const parsed: unknown = decisionReceipt(review);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid retained review');
      receipt = parsed as FinalAnswerReviewReceipt;
    }
    catch { throw new JudgmentError('unrecorded', 'The retained native refusal is unavailable.'); }
    if (receipt.negativeHold === 'native-refusal-check-v1') {
      const log = context.judgmentLog;
      const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
      const claims = new Map<string, string>();
      if (receipt.claimReviews !== undefined) {
        if (!Array.isArray(receipt.claimReviews)) throw new JudgmentError('unrecorded', 'The retained native refusal is unavailable.');
        for (const claim of receipt.claimReviews) {
          if (!claim || typeof claim !== 'object' || typeof claim.decisionId !== 'string' || !digest(claim.stateHash) || claims.has(claim.decisionId))
            throw new JudgmentError('unrecorded', 'The retained native refusal is unavailable.');
          claims.set(claim.decisionId, claim.stateHash);
        }
      }
      if (!log || receipt.passed !== false || !digest(receipt.stateHash)
        || !Array.isArray(receipt.decisionIds) || receipt.decisionIds.length === 0
        || !isDeepStrictEqual(receipt.decisionIds, review.decisionIds)
        || !Array.isArray(receipt.fulfillmentDecisionIds) || receipt.fulfillmentDecisionIds.length === 0
        || !receipt.fulfillmentDecisionIds.every(id => {
          const entry = log.get(id);
          return typeof id === 'string' && prior.decisionIds.includes(id) && entry?.status === 'answered' && entry.context.site === site && digest(entry.stateHash);
        })
        || !receipt.decisionIds.every(id => {
          const entry = log.get(id), expected = claims.has(id) ? claims.get(id) : receipt.stateHash;
          return typeof id === 'string' && digest(expected) && entry?.status === 'answered' && entry.context.site === 'contract.check.final-answer-review' && entry.stateHash === expected;
        })) throw new JudgmentError('unrecorded', 'The retained native refusal lacks its original recorded input.');
    }
    if (receipt.passed === false) refusedReview = decisionReceiptText(review);
  }
  assertOwnedContractSource(contract);
  if (source !== undefined && captureGateInput(tree, source, scope).source !== source.source)
    throw new PublicationPending('The result source changed while checking its retained refusal.');
  return {
    check: prior,
    verdicts: new Map(input.criteria.filter(criterion => criterion.disposition === 'judged').map(criterion => [criterion.id, criterion.status === 'unread' ? 'unshown' : criterion.status])),
    passed: false,
    output: evidenceOutput + (refusedReview ? '\n\nRetained native final-answer refusal; unchanged evidence cannot resample it into approval:\n' + refusedReview : ''),
  };
}
