/** Host-only original-source checks. A terminal runner is never its own attestation. */
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readlinkSync, readSync, realpathSync, type BigIntStats } from 'node:fs';
import { isDeepStrictEqual, types as nodeTypes } from 'node:util';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { canonicalJson, hashState, recordedJudgmentInputHash, readYesNo, type YesNoBand, type DecisionLog, type EntryType, type JudgmentPort } from '@goodvibes/judgment';
import { assertSynchronousJudgmentGuard } from '@goodvibes/judgment/decisions';
import { captureOwnedJson } from '../../gate/judgment-input.js';
import { assertDurableCheckpoint, parseDurableAdmission } from '../../contract/durable-admission.js';
import { assertNativeContractSource, nativeContractSourceForAdmission } from '../../contract/native-source.js';
import { UNIT_JUDGE_BANDS } from '../../contract/batteries/unit-judge.js';
import { FINAL_ANSWER_REVIEWS } from '../../contract/batteries/final-answer-review.js';
import { ORIGINAL_OBLIGATION_COVERAGE, originalObligationSource } from '../../contract/batteries/original-obligation-coverage.js';
import { captureAnswerClaimOutput, completeAnswerClaimCoverage, scopedClaimQuestion, type AnswerClaimReview, type AnswerClaimOutput } from '../../contract/final-answer-claims.js';
import { GOAL_OBLIGATIONS } from '../../contract/batteries/goal-obligations.js';
import { decisionReceiptText } from '../../contract/decision-records.js';
import { goalObligationSource, goalObligationQuestion } from '../../contract/goal-obligation-proof.js';
import { UNIT_QUALITY_BAND } from '../../contract/batteries/unit-quality.js';
import { CHECK_SITES, runUnitCheck, type CheckSettings } from '../../contract/check.js';
import { compactCompletionCommands, headAndTail, judgeState, mergeSourceReads, qualityState, trimEvidence, type FileChange, type SourceReadEvidence } from '../../contract/evidence.js';
import { parseCompletionReport } from '../../agents/completion-report.js';
import { QUALITY_ITEMS, type ContractUnit, type ContractView } from '../../contract/types.js';
import type { ContractRunner } from '../../contract/runner.js';
import type { ReadAccessFilter } from '../../tools/shared/read-access.js';
import { emptyWorkItemUsage } from '../../orchestration/types.js';
import { NativeWorkExecutionError, parseNativeWorkExecutionRecord, type NativeWorkExecutionRecord } from './native-execution-types.js';
import type { WorkEvidenceReference } from './types.js';
import { assertNativeRecordedDecision } from './native-recorded-decision.js';
import { nativeJudgeBatches, nativeQuestionBatches } from './native-judge-proof.js';
import type { NativeWorkAttestation } from './native-settlement-types.js';
import type { NativeSettlementFailureCode } from './native-execution-wire.js';
export type { NativeWorkAttestation } from './native-settlement-types.js';

/** A settlement failure whose cause is known, carried as a code rather than read back from the wording. */
export class NativeSettlementFailure extends Error {
  constructor(readonly code: NativeSettlementFailureCode, message: string) {
    super(message);
    this.name = 'NativeSettlementFailure';
  }
}
function fail(code: NativeSettlementFailureCode, message: string): never { throw new NativeSettlementFailure(code, message); }

function freeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') { for (const child of Object.values(value)) freeze(child); Object.freeze(value); }
  return value;
}
function assertSynchronousGuard(check: () => unknown): void {
  assertSynchronousJudgmentGuard(check, () => new NativeWorkExecutionError('invalid'));
}
function contained(root: string, path: string): string {
  if (isAbsolute(path)) fail('artifact-outside-tree', `Touched path ${path} is not relative to the project`);
  const absolute = resolve(root, path); const rel = relative(root, absolute);
  if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) fail('artifact-outside-tree', `Touched path ${path} is outside the project`);
  // A genuine deletion may remove its containing directory too. Check the
  // nearest surviving parent without following a dangling or linked ancestor.
  let parent = dirname(absolute);
  for (;;) {
    try {
      const stat = lstatSync(parent);
      if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(parent) !== parent) fail('artifact-outside-tree', `Touched path ${path} sits under a linked directory`);
      const relParent = relative(root, parent);
      if (relParent === '..' || relParent.startsWith('../') || isAbsolute(relParent)) fail('artifact-outside-tree', `Touched path ${path} is outside the project`);
      return absolute;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === root) throw error;
      parent = dirname(parent);
    }
  }
}
/** Terminal worktree completion can evict its tree only after applying the result. */
function evidenceRoot(contract: ContractView): string {
  if (contract.commit?.status === 'failed') fail('not-applied', 'The deliverable was not applied or committed');
  if (contract.isolation === 'worktree' && contract.sessionMode !== true) {
    if (!contract.commit || !['applied', 'committed', 'skipped'].includes(contract.commit.status)) fail('not-applied', 'The worktree result has not been applied to the project');
    // A skipped application is safe only for output-only work. No branch-only file proves owner-tree completion.
    if (contract.commit?.status === 'skipped' && contract.units.some(unit => unit.touchedPaths.length > 0)) fail('not-applied', 'The changed files were not applied to the project');
  }
  return realpathSync(contract.projectRoot);
}
/** What a file was when it was captured: its identity and times, and a digest of its bytes (a link's: of its text). */
interface ArtifactIdentity { readonly dev: bigint; readonly ino: bigint; readonly size: bigint; readonly mtimeNs: bigint; readonly ctimeNs: bigint; readonly digest: string }
type ArtifactSnapshot =
  | { readonly kind: 'absent'; readonly text: string; readonly byteLength: 0 }
  | { readonly kind: 'file' | 'link'; readonly identity: ArtifactIdentity; readonly text: string; readonly byteLength: number };
const ARTIFACT_MAX_BYTES = 20 * 1024 * 1024;
/** A symbolic link is evidence as its link text; it is never followed. */
function readLink(absolute: string): ArtifactSnapshot {
  const before = lstatSync(absolute, { bigint: true });
  const target = readlinkSync(absolute);
  const after = lstatSync(absolute, { bigint: true });
  if (!after.isSymbolicLink() || after.dev !== before.dev || after.ino !== before.ino || after.ctimeNs !== before.ctimeNs) {
    fail('changed-during-verification', `Touched link ${absolute} changed while it was read`);
  }
  const identity = { dev: after.dev, ino: after.ino, size: after.size, mtimeNs: after.mtimeNs, ctimeNs: after.ctimeNs,
    digest: createHash('sha256').update(target).digest('hex') };
  const text = `(symbolic link to ${target})`;
  return { kind: 'link', identity, text, byteLength: Buffer.byteLength(target) };
}
function readArtifact(root: string, path: string): ArtifactSnapshot {
  const absolute = contained(root, path);
  try {
    const stat = lstatSync(absolute);
    if (stat.isSymbolicLink()) return readLink(absolute);
    if (!stat.isFile()) fail('artifact-not-regular', `Touched path ${path} is not a regular file or link`);
    if (stat.size > ARTIFACT_MAX_BYTES) fail('artifact-too-large', `Touched file ${path} is over ${ARTIFACT_MAX_BYTES / 1024 / 1024} MiB`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'absent', text: '(deleted file)', byteLength: 0 };
    throw error;
  }
  const fd = openSync(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true }); const named = lstatSync(contained(root, path), { bigint: true });
    if (!before.isFile() || !named.isFile() || named.isSymbolicLink() || named.dev !== before.dev || named.ino !== before.ino || before.size > BigInt(ARTIFACT_MAX_BYTES)) fail('changed-during-verification', `Touched file ${path} changed before it was read`);
    // A file growing during a read must not allocate beyond the admitted size.
    const buffer = Buffer.alloc(Number(before.size) + 1); let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (!count) break;
      offset += count;
    }
    const after = fstatSync(fd, { bigint: true }), current = lstatSync(contained(root, path), { bigint: true });
    if (offset !== Number(before.size) || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs
      || !current.isFile() || current.isSymbolicLink() || current.dev !== after.dev || current.ino !== after.ino
      || current.size !== after.size || current.mtimeNs !== after.mtimeNs || current.ctimeNs !== after.ctimeNs) fail('changed-during-verification', `Touched file ${path} changed while it was read`);
    const bytes = buffer.subarray(0, offset);
    const identity = { dev: after.dev, ino: after.ino, size: after.size, mtimeNs: after.mtimeNs, ctimeNs: after.ctimeNs,
      digest: createHash('sha256').update(bytes).digest('hex') };
    return { kind: 'file', identity, byteLength: bytes.length, text: bytes.includes(0) ? `(binary file, ${bytes.length} bytes)` : bytes.toString('utf8') };
  } finally { closeSync(fd); }
}
/**
 * The file is still what was judged: one `lstat` compares identity and times,
 * then one read compares the digest. Used once, immediately before publication.
 */
function artifactUnchanged(root: string, path: string, captured: ArtifactSnapshot): boolean {
  const absolute = contained(root, path);
  let named: BigIntStats;
  try { named = lstatSync(absolute, { bigint: true }); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return captured.kind === 'absent';
    throw error;
  }
  if (captured.kind === 'absent') return false;
  const was = captured.identity;
  if ((captured.kind === 'link' ? !named.isSymbolicLink() : !named.isFile()) || named.dev !== was.dev || named.ino !== was.ino || named.size !== was.size
    || named.mtimeNs !== was.mtimeNs || named.ctimeNs !== was.ctimeNs) return false;
  const now = readArtifact(root, path);
  return now.kind !== 'absent' && now.kind === captured.kind && now.identity.digest === was.digest;
}

/** Reference slots a ledger evidence record has (types.ts) beyond the five the verifier always writes, less one spare. */
const MAX_PER_PATH_ARTIFACT_REFERENCES = 94;

/**
 * One reference per touched path while they fit; past that, a single reference
 * to the whole set carrying the digest of its sorted path list, so work that
 * touched many files can still be verified and settled. Every path is still
 * read, access-checked and byte-compared before this runs.
 */
export function artifactReferences(contractId: string, paths: readonly string[]): WorkEvidenceReference[] {
  if (paths.length <= MAX_PER_PATH_ARTIFACT_REFERENCES) return paths.map(path => ({ kind: 'artifact' as const, ref: `artifact:${contractId}:${path}` }));
  const sorted = [...paths].sort();
  return [{ kind: 'artifact' as const, ref: `artifact-set:${contractId}:${sorted.length} files`, digest: hashState(sorted as unknown as EntryType) }];
}

/**
 * The state the unit judge actually sends for a unit (`judge` in @goodvibes/judgment patterns/judge.ts): the goal,
 * the judged criteria's texts in order, the output and the evidence of `judgeState`. The judged criteria sit in the
 * state beside the goal, so an expectation built from `judgeState` alone never equalled what was recorded and every
 * settlement with a decision model failed its provenance check.
 */
export function unitJudgeState(unit: ContractUnit, evidence: Parameters<typeof judgeState>[1]): Record<string, unknown> {
  const judged = judgeState(unit, evidence);
  return JSON.parse(JSON.stringify({ goal: unit.goal, criteria: unit.criteria.filter(criterion => criterion.disposition === 'judged').map(criterion => criterion.text),
    output: judged['output'], ...(judged['evidence'] === undefined ? {} : { evidence: judged['evidence'] }) })) as Record<string, unknown>;
}

export interface VerifiedNativeWorkExecution {
  readonly attestation: NativeWorkAttestation;
  readonly report: string;
  /** Synchronous last guard for the exact frozen proof, including host-read bytes. */
  assertCurrent(): void;
}
/** Captures before joining, never resumes execution, and owns no availability retry loop. */
export async function verifyNativeWorkExecution(options: {
  readonly execution: NativeWorkExecutionRecord;
  readonly runner: Pick<ContractRunner, 'get' | 'join'>;
  readonly port: JudgmentPort;
  readonly decisionLog: Pick<DecisionLog, 'get'>;
  readonly settings: CheckSettings;
  readonly readAccessFilter: ReadAccessFilter;
  readonly signal: AbortSignal;
  readonly assertCurrent: () => void;
  readonly now?: () => number;
}): Promise<VerifiedNativeWorkExecution> {
  // Parse a detached record before any borrowed hook. No original mutable requirement survives.
  const record = parseNativeWorkExecutionRecord(options.execution);
  assertNativeRecordedDecision(record, options.decisionLog);
  const settings = freeze(structuredClone(options.settings));
  if (!record.receipt || record.state !== 'launch-claimed') throw new Error('Native execution has no claimed durable receipt');
  const admission = parseDurableAdmission({ ...record.receipt, input: record.request.input }, record.request);
  const source = record.request.input.nativeSource!;
  const current = () => { options.signal.throwIfAborted(); assertSynchronousGuard(() => options.assertCurrent()); options.signal.throwIfAborted(); };
  current(); await options.runner.join(admission.contractId); current();
  const raw = options.runner.get(admission.contractId);
  if (!raw) throw new Error('Native runner checkpoint is unavailable');
  const contract = freeze(structuredClone(raw));
  // One exact immutable answer is compared with several saved receipt/question
  // bindings. Reuse its commitment within this verification; never re-hash the
  // entire answer per claim or carry it into another verification lifetime.
  let retainedAnswerOutput: AnswerClaimOutput | undefined;
  const answerOutput = (): AnswerClaimOutput => retainedAnswerOutput ??= captureAnswerClaimOutput(contract.answer ?? '');
  const answerCommitment = (): string => answerOutput().digest;
  let retainedGoalSourceDigest: string | undefined;
  const goalSourceCommitment = (): string => retainedGoalSourceDigest ??= hashState(goalObligationSource(contract));
  assertDurableCheckpoint(contract, admission); assertNativeContractSource(contract);
  if (contract.status !== 'passed') throw new Error('Native verifier requires the bound passed contract');
  // Its result accepted by the owner with no decision model in use (the deliverable's check has no reading and asked
  // the owner, contract/answer.ts `describeContractOutcome`): the work is done, and the ledger says so, with evidence that is
  // honest about it, "unavailable" (never "verified"): nothing checked its results. Without this the ledger said "in
  // progress" for ever for work that was done.
  const last = contract.checks.at(-1);
  if (last !== undefined && last.decisionIds.length === 0 && last.goal.outcome === 'confirm' && last.result === 'pass') {
    current();
    return { attestation: freeze({ outcome: 'unavailable' as const, reason: 'Done and accepted by the owner; no decision model was in use, so its results were not checked.', source: 'host_check' as const,
      criteriaResults: source.criteria.map((_text, criterionIndex) => ({ criterionIndex, status: 'unknown' as const, references: [] })),
      references: [{ kind: 'test' as const, ref: `check:${contract.id}:${last.id}` }, { kind: 'test' as const, ref: `execution:${contract.id}` }, { kind: 'test' as const, ref: `receipt:${contract.id}` }] }),
    report: (contract.answer?.trim() || contract.statusLine?.trim() || 'The work is done, its result accepted by the owner.').slice(0, 20_000), assertCurrent: current };
  }
  const units = contract.units.flatMap(unit => unit.attemptUnits?.length ? unit.attemptUnits.filter(attempt => attempt.status === 'passed') : [unit]);
  const object = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  const judgeBand = UNIT_JUDGE_BANDS[options.settings.acceptanceStakes];
  // Match criterionVerdict / qualityVerdict (<= 0.5 passes) while still verifying
  // that every recorded probability, verdict, and confidence outcome matches the
  // genuine decision-log entry byte for byte.
  const rawClean = (value: unknown, band: YesNoBand) => {
    const answer = object(value); const probability = answer?.['noul'];
    if (answer?.['type'] !== 'noul' || typeof probability !== 'number' || !Number.isFinite(probability) || probability < 0 || probability > 0.5) return null;
    return readYesNo({ type: 'noul', noul: probability }, band);
  };
  function priorJudge(check: ContractView['checks'][number], criteria: ContractView['criteria'], site: string, ids = check.decisionIds.slice(0, 1)): boolean {
    const readings = nativeJudgeBatches(ids, criteria, site, options.decisionLog);
    if (!readings) return false;
    const originalGoal = readings.get('goal')!.answer;
    const goal = rawClean(originalGoal, judgeBand);
    if (goal === null || goal.probability !== check.goal.probabilityUnmet || goal.outcome !== check.goal.outcome) {
      if (site !== 'contract.check.deliverable-judge' || !genuineGoalProof(check, ids, originalGoal.noul)) return false;
    }
    return criteria.filter(criterion => criterion.disposition === 'judged').every((criterion, index) => {
      const source = readings.get(`criterion_${index}`)!;
      const raw = rawClean(source.answer, judgeBand);
      const reading = criterion.readings.find(value => value.checkId === check.id && value.decisionId === source.decisionId);
      return raw !== null && reading?.probabilityUnmet === raw.probability && reading.verdict === 'met' && reading.outcome === raw.outcome;
    });
  }
  function genuineGoalProof(check: ContractView['checks'][number], sourceIds: readonly string[], sourceProbability: number): boolean {
    const decision = [...contract.decisions].reverse().find(value => value.action === 'checked' && value.targetId === `${contract.id}.goal-obligations`
      && value.decisionIds.every(id => check.decisionIds.includes(id)));
    let proof: Record<string, unknown> | null = null;
    try { proof = decision ? object(JSON.parse(decisionReceiptText(decision))) : null; } catch { return false; }
    const ids = proof?.['decisionIds'];
    if (!decision || proof?.['schemaVersion'] !== 1 || proof['passed'] !== true || !Array.isArray(ids) || ids.length !== 1 || typeof ids[0] !== 'string'
      || !contract.criteria.some(criterion => criterion.disposition === 'judged')
      || !contract.criteria.filter(criterion => criterion.disposition === 'met-by-structure').every(criterion => criterion.status === 'met')) return false;
    const entry = options.decisionLog.get(ids[0]);
    const battery = entry?.context.battery === GOAL_OBLIGATIONS.critical.name ? GOAL_OBLIGATIONS.critical : GOAL_OBLIGATIONS.high;
    const source = nativeQuestionBatches(ids, ['omitted'], 'contract.check.goal-obligations', options.decisionLog)?.get('omitted');
    const initial = readYesNo({ type: 'noul', noul: sourceProbability }, judgeBand);
    const recordedInitial = object(proof['sourceGoal']), recorded = object(proof['reading']), policy = object(proof['policy']);
    if (!source || !entry || entry.context.battery !== battery.name || entry.context.batteryVersion !== battery.version
      || entry.stateHash !== proof['stateHash'] || typeof proof['literalSourceDigest'] !== 'string'
      || !isDeepStrictEqual(proof['sourceJudgmentDecisionIds'], sourceIds)
      || !isDeepStrictEqual(decision.decisionIds, ids)
      || !isDeepStrictEqual(source.question, goalObligationQuestion(battery.items.omitted.question, proof['literalSourceDigest']))
      || sourceProbability <= 0.5 || initial.outcome === 'act' || recordedInitial?.['probability'] !== sourceProbability
      || recordedInitial['verdict'] !== initial.verdict || recordedInitial['outcome'] !== initial.outcome
      || policy?.['name'] !== battery.name || policy['version'] !== battery.version) return false;
    const omittedReading = rawClean(source.answer, battery.items.omitted.band);
    if (omittedReading === null) return false;
    const actualPremises = nativeJudgeBatches(sourceIds, contract.criteria, 'contract.check.deliverable-judge', options.decisionLog);
    const premiseReadings = actualPremises ? contract.criteria.filter(criterion => criterion.disposition === 'judged')
      .map((_, index) => rawClean(actualPremises.get(`criterion_${index}`)!.answer, judgeBand)) : [];
    if (!actualPremises || premiseReadings.some(reading => reading === null)) return false;
    const worst = [omittedReading, ...premiseReadings.filter((reading): reading is NonNullable<typeof reading> => reading !== null)]
      .reduce((previous, current) => current.probability > previous.probability ? current : previous);
    return recorded?.['probability'] === omittedReading.probability && recorded['verdict'] === omittedReading.verdict && recorded['outcome'] === omittedReading.outcome
      && check.goal.probabilityUnmet === worst.probability && check.goal.verdict === 'met' && check.goal.outcome === worst.outcome
      && proof['literalSourceDigest'] === goalSourceCommitment() && proof['outputDigest'] === answerCommitment();
  }
  function genuine(unit: ContractView['units'][number]): boolean {
    const check = unit.checks.at(-1);
    if (!check || check.result !== 'pass' || check.goal.verdict !== 'met'
      || (check.decisionIds.length !== 2 && check.decisionIds.length !== 3)
      || !priorJudge(check, unit.criteria, CHECK_SITES.judge)) return false;
    const quality = options.decisionLog.get(check.decisionIds[1]!);
    if (!quality || quality.status !== 'answered' || quality.context.site !== CHECK_SITES.quality) return false;
    const answers = object(quality.answers);
    if (!answers || Object.keys(answers).length !== QUALITY_ITEMS.length) return false;
    const findingId = check.decisionIds[2];
    let verifiedUnlocalizedUnsupported = false;
    if (findingId !== undefined) {
      const finding = options.decisionLog.get(findingId);
      if (!finding || finding.status !== 'answered' || finding.context.site !== 'contract.check.unit-quality-finding') return false;
      const findingAnswers = object(finding.answers);
      const pick = object(findingAnswers?.['pick']);
      const pickedNone = pick?.['type'] === 'choice' && pick['choice'] === 'none';
      const fitAnswers = findingAnswers
        ? Object.entries(findingAnswers).filter(([key]) => key.startsWith('fits_')).map(([, value]) => object(value))
        : [];
      const noCandidateFits = fitAnswers.length > 0 && fitAnswers.every(answer =>
        answer?.['type'] === 'noul' && typeof answer['noul'] === 'number' && Number.isFinite(answer['noul']) && answer['noul'] <= 0.5);
      if (!pickedNone && !noCandidateFits) return false;
      verifiedUnlocalizedUnsupported = true;
    }
    return QUALITY_ITEMS.every(item => {
      const raw = rawClean(answers[item], UNIT_QUALITY_BAND);
      if (raw !== null) return check.quality[item]?.verdict === raw.verdict && check.quality[item]?.outcome === raw.outcome;
      if (item === 'unsupported_claims' && verifiedUnlocalizedUnsupported) {
        const answer = object(answers[item]);
        const probability = answer?.['noul'];
        if (answer?.['type'] !== 'noul' || typeof probability !== 'number' || !Number.isFinite(probability) || probability <= 0.5 || probability > 1) return false;
        const reading = readYesNo({ type: 'noul', noul: probability }, UNIT_QUALITY_BAND);
        return reading.outcome !== 'act' && check.quality[item]?.verdict === reading.verdict && check.quality[item]?.outcome === reading.outcome;
      }
      return false;
    });
  }
  if (units.length === 0 || units.some(unit => unit.status !== 'passed' || !genuine(unit))) fail('review-not-genuine', 'Native execution lacks genuine unit and quality checks');
  const deliverable = contract.checks.at(-1);
  const deliverableSite = 'contract.check.deliverable-judge';
  const judgeGroups = new Map<string, string[]>();
  for (const id of deliverable?.decisionIds ?? []) {
    const entry = options.decisionLog.get(id);
    if (entry?.status !== 'answered' || entry.context.site !== deliverableSite) continue;
    if (typeof entry.stateHash !== 'string') continue;
    const ids = judgeGroups.get(entry.stateHash) ?? [];
    ids.push(id); judgeGroups.set(entry.stateHash, ids);
  }
  const deliverableJudgeIds = deliverable ? [...judgeGroups.values()].find(ids => priorJudge(deliverable, contract.criteria, deliverableSite, ids)) : undefined;
  if (!deliverable || deliverable.result !== 'pass' || deliverable.goal.verdict !== 'met'
    || !deliverableJudgeIds) fail('review-not-genuine', 'Native execution lacks a genuine deliverable check');
  // The independent content review is part of completion, not an extra ID that
  // makes an otherwise genuine requirements check invalid. Verify its actual
  // recorded answers and input binding; a checkpoint's passed label is no proof.
  const contentDecision = [...contract.decisions].reverse().find(decision => decision.action === 'checked'
    && decision.targetId === `${contract.id}.final-answer-review`
    && decision.decisionIds.every(id => deliverable.decisionIds.includes(id)));
  let content: Record<string, unknown> | null = null;
  try { content = contentDecision ? object(JSON.parse(decisionReceiptText(contentDecision))) : null; } catch { /* Missing valid evidence fails below. */ }
  const contentIds = content?.['decisionIds'];
  const fulfillmentIds = content?.['fulfillmentDecisionIds'];
  const claims = content?.['claimReviews'];
  const claimIds = Array.isArray(claims) ? claims.map(value => object(value)?.['decisionId']) : [];
  const overviewIds = Array.isArray(contentIds) ? contentIds.filter(id => !claimIds.includes(id)) : [];
  const contentEntries = Array.isArray(contentIds) && contentIds.every(id => typeof id === 'string')
    ? overviewIds.map(id => options.decisionLog.get(id)) : [];
  const contentReadings = object(content?.['readings']);
  const contentQuestions = Array.isArray(contentIds) && contentIds.every(id => typeof id === 'string')
    ? nativeQuestionBatches(overviewIds, ['unfinished', 'unsupported'], 'contract.check.final-answer-review', options.decisionLog) : null;
  const battery = contentEntries[0]?.context.battery === FINAL_ANSWER_REVIEWS.critical.name ? FINAL_ANSWER_REVIEWS.critical : FINAL_ANSWER_REVIEWS.high;
  function genuineClaims(): boolean {
    if (!Array.isArray(claims) || !claims.length || new Set(claimIds).size !== claimIds.length
      || !Array.isArray(contentIds) || !claimIds.every(id => typeof id === 'string' && contentIds.includes(id))
      || !completeAnswerClaimCoverage(contract.answer ?? '', claims as AnswerClaimReview[], answerOutput())) return false;
    const overview = object(content?.['overviewUnsupported']);
    const overviewQuestion = contentQuestions?.get('unsupported');
    const rawOverview = overviewQuestion?.answer.noul;
    if (typeof rawOverview !== 'number' || rawOverview <= 0.5 || overview?.['probability'] !== rawOverview
      || !isDeepStrictEqual(overviewQuestion?.question, battery.items.unsupported.question)
      || readYesNo({ type: 'noul', noul: rawOverview }, battery.items.unsupported.band).outcome === 'act') return false;
    let worst: ReturnType<typeof rawClean> = null;
    for (const rawClaim of claims) {
      const claim = object(rawClaim)!, reading = object(claim['reading']);
      const id = claim['decisionId'] as string;
      const entry = options.decisionLog.get(id);
      const actual = nativeQuestionBatches([id], ['unsupported'], 'contract.check.final-answer-review', options.decisionLog)?.get('unsupported');
      if (!actual || !entry || entry.context.battery !== battery.name || entry.context.batteryVersion !== battery.version
        || entry.stateHash !== claim['stateHash'] || entry.stateHash === content?.['stateHash']
        || !isDeepStrictEqual(actual.question, scopedClaimQuestion(battery.items.unsupported.question,
          rawClaim as AnswerClaimReview, answerCommitment()))) return false;
      const raw = rawClean(actual.answer, battery.items.unsupported.band);
      if (raw === null || reading?.['probability'] !== raw.probability || reading['verdict'] !== raw.verdict || reading['outcome'] !== raw.outcome) return false;
      if (worst === null || raw.probability > worst.probability) worst = raw;
    }
    const effective = object(contentReadings?.['unsupported']);
    return worst !== null && effective?.['probability'] === worst.probability && effective['verdict'] === worst.verdict && effective['outcome'] === worst.outcome;
  }
  const goalDecision = [...contract.decisions].reverse().find(decision => decision.action === 'checked' && decision.targetId === `${contract.id}.goal-obligations`
    && decision.decisionIds.every(id => deliverable.decisionIds.includes(id)));
  const directGoal = nativeJudgeBatches(deliverableJudgeIds, contract.criteria, deliverableSite, options.decisionLog)?.get('goal');
  const directGoalClean = directGoal ? rawClean(directGoal.answer, judgeBand) : null;
  const qualifiedGoalIds = directGoalClean && directGoalClean.probability === deliverable.goal.probabilityUnmet && directGoalClean.outcome === deliverable.goal.outcome ? [] : goalDecision?.decisionIds ?? [];
  const originalDecision = [...contract.decisions].reverse().find(decision => decision.action === 'checked'
    && decision.targetId === `${contract.id}.original-obligations`);
  let original: Record<string, unknown> | null = null;
  try { original = originalDecision ? object(JSON.parse(decisionReceiptText(originalDecision))) : null; } catch { /* Invalid evidence fails below. */ }
  const originalIds = original?.['decisionIds'];
  const originalId = Array.isArray(originalIds) && originalIds.length === 1 && typeof originalIds[0] === 'string' ? originalIds[0] : undefined;
  const originalEntry = originalId ? options.decisionLog.get(originalId) : undefined;
  const originalBattery = originalEntry?.context.battery === ORIGINAL_OBLIGATION_COVERAGE.critical.name
    ? ORIGINAL_OBLIGATION_COVERAGE.critical : ORIGINAL_OBLIGATION_COVERAGE.high;
  const originalQuestion = originalId ? nativeQuestionBatches([originalId], ['original_obligations_unmet'],
    'contract.check.original-obligation-coverage', options.decisionLog)?.get('original_obligations_unmet') : undefined;
  const originalClean = originalQuestion ? rawClean(originalQuestion.answer, originalBattery.items.original_obligations_unmet.band) : null;
  const originalReading = object(original?.['reading']);
  const originalPolicy = object(original?.['policy']);
  // The v1 evidenceDigest was only a presence check, not an independent
  // verification. Read actual older receipts; fresh v2 relies on the genuine
  // recorded complete input plus the separately verified source/output binds.
  const originalVersionValid = original?.['schemaVersion'] === 1 ? typeof original['evidenceDigest'] === 'string'
    : original?.['schemaVersion'] === 2 && !Object.hasOwn(original, 'evidenceDigest');
  if (!original || !originalVersionValid || original['passed'] !== true || !originalId || !originalEntry
    || originalEntry.status !== 'answered' || originalEntry.context.battery !== originalBattery.name
    || originalEntry.context.batteryVersion !== originalBattery.version || originalEntry.stateHash !== original['stateHash']
    || originalPolicy?.['name'] !== originalBattery.name || originalPolicy['version'] !== originalBattery.version
    || !originalQuestion || originalClean === null
    || originalReading?.['probability'] !== originalClean.probability || originalReading['verdict'] !== originalClean.verdict || originalReading['outcome'] !== originalClean.outcome
    || !isDeepStrictEqual(originalQuestion.question, originalBattery.items.original_obligations_unmet.question)
    || !isDeepStrictEqual(originalDecision?.decisionIds, originalIds)
    || !deliverable.decisionIds.includes(originalId)
    || original['sourceDigest'] !== hashState(originalObligationSource(contract)) || original['outputDigest'] !== answerCommitment()) {
    fail('review-not-genuine', 'Native execution lacks genuine original-obligation coverage');
  }
  let claimsValid: boolean | undefined;
  const genuineClaimsOnce = (): boolean => claimsValid ??= genuineClaims();
  const expectedIds = Array.isArray(fulfillmentIds) ? [...new Set([...fulfillmentIds, ...(Array.isArray(contentIds) ? contentIds : []), ...deliverableJudgeIds, ...qualifiedGoalIds, originalId])] : [];
  if (content?.['schemaVersion'] !== 2 || content['passed'] !== true || content['outputDigest'] !== answerCommitment()
    || !contentQuestions || !contentReadings || !contentEntries.length
    || (claims !== undefined && !genuineClaimsOnce())
    || !Array.isArray(contentIds) || new Set(contentIds).size !== contentIds.length
    || !contentEntries.every(entry => entry?.status === 'answered' && entry.context.battery === battery.name
      && entry.context.batteryVersion === battery.version && entry.stateHash === content['stateHash'])
    || !['unfinished', 'unsupported'].every(key => {
      const reading = object(contentReadings[key]); const item = battery.items[key as 'unfinished' | 'unsupported'];
      const source = contentQuestions.get(key)!;
      if (key === 'unsupported' && claims !== undefined) return genuineClaimsOnce();
      const raw = rawClean(source.answer, item.band);
      return raw !== null && reading?.['probability'] === raw.probability && reading['verdict'] === raw.verdict && reading['outcome'] === raw.outcome
        && isDeepStrictEqual(source.question, item.question);
    }) || !Array.isArray(fulfillmentIds) || !fulfillmentIds.every(id => typeof id === 'string')
    || !nativeJudgeBatches(fulfillmentIds, contract.criteria, deliverableSite, options.decisionLog)
    || !contentDecision || !isDeepStrictEqual(contentDecision.decisionIds, contentIds)
    || deliverable.decisionIds.length !== expectedIds.length || !expectedIds.every(id => typeof id === 'string' && deliverable.decisionIds.includes(id))) {
    fail('review-not-genuine', 'Native execution lacks a genuine final-answer content review');
  }
  const root = evidenceRoot(contract);
  const paths = [...new Set(contract.units.flatMap(unit => unit.touchedPaths))];
  const captured: (ArtifactSnapshot & { readonly path: string })[] = [];
  let bytes = 0;
  // While verifying, "still wanted" is the abort signal. What was judged is
  // compared once, by `assertCurrent` below, inside the publishing transaction.
  for (const path of paths) {
    options.signal.throwIfAborted(); const absolute = contained(root, path);
    if (!await options.readAccessFilter(absolute)) fail('artifact-access-restricted', `Reading touched path ${path} is not allowed by the read policy`);
    options.signal.throwIfAborted(); const content = readArtifact(root, path); bytes += content.byteLength;
    if (bytes > ARTIFACT_MAX_BYTES) fail('artifact-budget-exceeded', `The touched files together are over ${ARTIFACT_MAX_BYTES / 1024 / 1024} MiB`);
    captured.push({ path, ...content });
  }
  const assertCurrent = () => {
    current(); const latest = options.runner.get(admission.contractId);
    if (!latest || !isDeepStrictEqual(latest, contract) || evidenceRoot(latest) !== root) fail('changed-during-verification', 'The contract changed while it was verified');
    for (const artifact of captured) if (!artifactUnchanged(root, artifact.path, artifact)) fail('changed-during-verification', `Touched path ${artifact.path} changed while it was verified`);
    current();
  };
  const unit: ContractUnit = { id: 'native', groupId: 'native', title: 'Frozen native acceptance', goal: source.goal, brief: source.goal,
    role: 'research', dependsOn: [], files: [], attempts: 1,
    criteria: source.criteria.map((text, index) => ({ id: `native.c${index}`, text, quote: text, origin: 'stated', serves: [], disposition: 'judged', status: 'unread', readings: [] })),
    status: 'checking', agentIds: [], checks: [], nudges: [], fixRounds: 0, freshAgents: 0, transportRetries: 0, touchedPaths: [], usage: emptyWorkItemUsage() };
  // Only authorized, contained, host-read artifacts enter the prompt. No broad git diff can disclose unrelated files.
  // For read-only and hybrid contracts, also carry forward host-recorded evidence from passed units so
  // `unit-quality` verifies cited source findings against the actual work performed instead of judging
  // against an empty evidence bundle:
  // - Multi-unit contracts: pass host-recorded `orchestration` (passed component units' verified
  //   acceptedAnswers, check receipts, and read counts, skipping the synthesis unit's duplicate answer)
  //   plus any real shell exec commands.
  // - Single-unit contracts: pass access-filtered `sourceReads` and compacted `commands`.
  const changes: FileChange[] = captured.map(item => ({ path: item.path, diff: `${item.path}\n${item.text}` }));
  const answerText = contract.answer ?? '';
  const passedUnits = contract.units.filter(item => item.status === 'passed');
  const isDuplicateOfAnswer = (text: string): boolean => {
    const trimmed = text.trim();
    if (!trimmed) return false;
    if (answerText.includes(trimmed)) return true;
    const parsedFinal = parseCompletionReport(trimmed)?.finalAnswer?.trim();
    return typeof parsedFinal === 'string' && parsedFinal.length > 0 && answerText.includes(parsedFinal);
  };
  let settlementCommands: ReturnType<typeof compactCompletionCommands> = [];
  let settlementSourceReads: SourceReadEvidence[] | undefined;
  let settlementOrchestration: Record<string, unknown> | undefined;
  let truncatedPeerAnswers = false;

  if (passedUnits.length > 1) {
    const componentUnits = passedUnits.filter(item => !isDuplicateOfAnswer(item.answer ?? item.lastOutput ?? ''));
    const peerBudget = Math.max(0, 68_000 - answerText.length - 6_000);
    const perPeerCap = componentUnits.length > 0 ? Math.max(1_200, Math.floor(peerBudget / componentUnits.length)) : 4_000;
    settlementOrchestration = {
      contractId: contract.id,
      goal: contract.goal,
      deliverableCheck: { id: deliverable!.id, result: deliverable!.result, decisionIds: [...deliverable!.decisionIds] },
      plannedUnits: passedUnits.map(item => {
        const rawAns = item.answer ?? item.lastOutput ?? '';
        const dup = isDuplicateOfAnswer(rawAns);
        const latest = item.checks.at(-1);
        const truncated = !dup && rawAns.length > perPeerCap;
        if (truncated) truncatedPeerAnswers = true;
        return {
          id: item.id,
          title: item.title,
          role: item.role,
          status: item.status,
          latestCheck: latest ? { id: latest.id, result: latest.result } : null,
          readObservationCount: item.readEvidence?.length ?? 0,
          ...(dup || !rawAns.trim()
            ? {}
            : { acceptedAnswer: truncated ? headAndTail(rawAns, perPeerCap) : rawAns }),
        };
      }),
      meaning: 'Host-recorded summary of the passed contract units whose verified observations and accepted answers were synthesized into output. Each listed unit passed its own native host check.',
    };
    // Keep any real shell exec commands (tests/builds/checks) that passed units actually ran.
    settlementCommands = passedUnits
      .flatMap(item => item.commandEvidence ?? [])
      .filter(cmd => !cmd.command.startsWith('tool:'));
  } else if (passedUnits.length === 1) {
    const rawPassedReads = passedUnits
      .filter(item => (item.readEvidence?.length ?? 0) > 0)
      .reduce<SourceReadEvidence[]>((acc, item) => mergeSourceReads(acc, item.readEvidence ?? []), []);
    const authorizedSourceReads: SourceReadEvidence[] = [];
    for (const read of rawPassedReads) {
      options.signal.throwIfAborted();
      if (isAbsolute(read.path)) continue;
      const absolute = resolve(root, read.path);
      const rel = relative(root, absolute);
      if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) continue;
      if (!await options.readAccessFilter(absolute)) continue;
      authorizedSourceReads.push(read);
    }
    if (authorizedSourceReads.length > 0) settlementSourceReads = authorizedSourceReads;
    settlementCommands = compactCompletionCommands(
      passedUnits.flatMap(item => item.commandEvidence ?? []),
      {
        perInventoryCap: 1_200,
        totalInventoryCap: 2_800,
        maxInventories: 2,
        readSummaryCap: 1_600,
        searchSummaryCap: 900,
        summarizeInventories: authorizedSourceReads.length > 80,
      },
    );
  }
  const evidence = freeze(trimEvidence({
    output: answerText,
    changes,
    gates: deliverable!.gates,
    commands: settlementCommands,
    ...(settlementSourceReads !== undefined ? { sourceReads: settlementSourceReads } : {}),
    ...(settlementOrchestration !== undefined ? { orchestration: settlementOrchestration as unknown as EntryType } : {}),
  }, unit));
  const originalSource = nativeContractSourceForAdmission(contract);
  const states = new Map<string, { hash: string; state: EntryType; context: unknown; questions: unknown; answers: unknown; decisionId?: string }>();
  const checkAbort = new AbortController(); const checkSignal = AbortSignal.any([options.signal, checkAbort.signal]);
  const pending = new Set<Promise<unknown>>();
  const checkPort: JudgmentPort = { ...options.port, ask(request) {
    const operation = Promise.resolve().then(async () => {
      const active = () => { checkSignal.throwIfAborted(); request.signal?.throwIfAborted(); assertSynchronousGuard(() => request.beforeAttempt?.()); checkSignal.throwIfAborted(); };
      const state = freeze(structuredClone({ ...(request.state as Record<string, EntryType>), originalSource })) as unknown as EntryType;
      const questions = freeze(structuredClone(request.questions));
      const context = freeze(structuredClone(request.context));
      const site = request.context?.site;
      if (!site || (site !== CHECK_SITES.judge && site !== CHECK_SITES.quality)) throw new Error('Unexpected native settlement decision site');
      // Forward the registered runUnitCheck request with detached images. This
      // adapter defines no questions or decision; the generic request type stays intact.
      const forwarded: typeof request = { ...request, state, questions, inputBinding: 'state', ...(context === undefined ? {} : { context }), signal: checkSignal, beforeAttempt: active };
      active();
      // The shared port lends an object. Snapshot before borrowed guards or a
      // later microtask can change what the battery reads after provenance capture.
      const borrowed = await options.port.ask(forwarded);
      const result = freeze(structuredClone(captureOwnedJson(borrowed, nodeTypes.isProxy))) as typeof borrowed;
      const decisionId = result.decisionId;
      if (typeof decisionId !== 'string' || !decisionId) {
        active();
        throw new Error('Native decision provenance is missing or mismatched');
      }
      // Actual recorded results already bind this exact input. A borrowed copy
      // cannot inherit that provenance: compare its actual forwarded input to
      // the independent log once, then still compare questions/answers below.
      active();
      const entry = options.decisionLog.get(decisionId);
      if (!entry || entry.id !== decisionId || entry.status !== 'answered') throw new Error('Native decision provenance is missing or mismatched');
      const savedStateHash: unknown = entry.stateHash;
      if (typeof savedStateHash !== 'string' || !/^[a-f0-9]{64}$/.test(savedStateHash) || entry.context?.site !== site
        || canonicalJson(entry.context as unknown as EntryType) !== canonicalJson(context as unknown as EntryType)
        || !isDeepStrictEqual(questions, entry.questions) || !isDeepStrictEqual(result.answers, entry.answers)) {
        throw new Error('Native decision provenance is missing or mismatched');
      }
      // No borrowed callback or await separates this actual candidate reading
      // from the remaining input comparison. Missing/unrelated rows hash zero.
      const recorded = recordedJudgmentInputHash(borrowed, forwarded) ?? hashState(state);
      if (savedStateHash !== recorded) throw new Error('Native decision provenance is missing or mismatched');
      states.set(site, { hash: recorded, state, context, questions, answers: result.answers, decisionId }); return result;
    });
    pending.add(operation); void operation.then(() => pending.delete(operation), () => pending.delete(operation)); return operation;
  } };
  let result: Awaited<ReturnType<typeof runUnitCheck>>;
  try {
    result = await runUnitCheck({ contract, unit, evidence, trigger: 'completion', settings, now: options.now?.() ?? Date.now(), signal: checkSignal, checkPort });
  } catch (error) {
    checkAbort.abort(); await Promise.allSettled([...pending]); throw error;
  }
  options.signal.throwIfAborted(); if (result.discarded) fail('cancelled', 'Verification was cancelled');
  for (const path of paths) { if (!await options.readAccessFilter(contained(root, path))) fail('artifact-access-revoked', `Reading touched path ${path} was withdrawn by the read policy during verification`); }
  options.signal.throwIfAborted();
  const decisionReferences = result.check.decisionIds.map((id, index): WorkEvidenceReference => {
    const entry = options.decisionLog.get(id); const site = index === 0 ? CHECK_SITES.judge : CHECK_SITES.quality;
    const expected = { ...(index === 0 ? unitJudgeState(unit, evidence) : qualityState(unit, evidence)), originalSource } as unknown as EntryType;
    const observed = states.get(site);
    if (!entry || !observed || entry.id !== id || entry.status !== 'answered') throw new Error('Native decision provenance is missing or mismatched');
    const savedStateHash = entry.stateHash;
    if (entry.context?.site !== site || savedStateHash !== observed.hash || canonicalJson(entry.context as unknown as EntryType) !== canonicalJson(observed.context as unknown as EntryType) || !isDeepStrictEqual(observed.state, expected) || observed.decisionId !== id || !isDeepStrictEqual(observed.questions, entry.questions) || !isDeepStrictEqual(observed.answers, entry.answers)) throw new Error('Native decision provenance is missing or mismatched');
    // The actual independent log already committed this full original input.
    // Reuse that exact compared value, never reread a borrowed property or hash the log row.
    return { kind: 'decision', ref: `decision:${id}`, digest: savedStateHash };
  });
  if (decisionReferences.length !== 2 || new Set(result.check.decisionIds).size !== 2) throw new Error('Native settlement requires both recorded decision batteries');
  const references: WorkEvidenceReference[] = [...decisionReferences,
    { kind: 'test', ref: `check:${contract.id}:${result.check.id}` },
    { kind: 'test', ref: `execution:${contract.id}` },
    { kind: 'test', ref: `receipt:${contract.id}` },
    ...artifactReferences(contract.id, captured.map(item => item.path))];
  const criteriaResults = source.criteria.map((_text, criterionIndex) => ({ criterionIndex,
    status: result.verdicts.get(`native.c${criterionIndex}`) === 'met' ? 'satisfied' as const : result.verdicts.get(`native.c${criterionIndex}`) === 'unmet' ? 'unsatisfied' as const : 'unknown' as const,
    references: decisionReferences.map(item => item.ref) }));
  // When multi-unit component answers had to be truncated for the 32k settlement context window,
  // a non-decisive (`outcome !== 'act'`) `unsupported_claims` reading alone must not fail an
  // otherwise passing settlement whose full-evidence `final-answer-review` was already verified
  // clean above against the exact same `hash(contract.answer)`. Any decisive (`act`) claim issue,
  // any other quality issue, or any unmet goal/criterion still fails verification.
  const onlyNonDecisiveTruncatedUnsupported = truncatedPeerAnswers
    && result.check.goal.verdict === 'met'
    && result.check.problems?.length === 1
    && result.check.problems[0] === 'quality'
    && result.check.qualityProblems?.length === 1
    && result.check.qualityProblems[0] === 'unsupported_claims'
    && result.check.quality.unsupported_claims?.outcome !== 'act';
  const passed = (result.check.result === 'pass' || onlyNonDecisiveTruncatedUnsupported)
    && criteriaResults.every(item => item.status === 'satisfied');
  result.recordAction(`native settlement ${admission.contractId}: ${passed ? 'verified' : 'failed'} against ${admission.payloadRevision}`);
  options.signal.throwIfAborted();
  return { attestation: freeze({ outcome: passed ? 'verified' : 'failed', reason: passed ? 'Every result you asked for and every quality check passed, read from what the work actually did.' : 'A result you asked for, or a quality check, did not pass.', source: 'host_check', criteriaResults, references }),
    report: (contract.answer?.trim() || 'Native execution finished; see revision-bound verification evidence.').slice(0, 20_000), assertCurrent };
}
