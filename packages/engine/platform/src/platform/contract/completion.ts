import { currentFileObservationsAsync } from './current-file-observations.js';
import { setAgentProgress } from '../agents/progress-audience.js';
import { judgedOrNot } from './judged-or-not.js';
import { nativeContractSourceData } from './native-source.js';
import { reviewInventoryObservationAsync, compactReviewInventory } from './review-inventory.js';
import { projectCheckEvidence } from './check-evidence-projection.js';
import { assertOwnedContractSource, hasDerivedAcceptanceChecks } from './owned-source.js';
/**
 * Groups, the deliverable, and finishing.
 *
 * - Group check: when every unit of a group passed (and merged), Jev judges the
 *   group (`contract.group-judge`) against its criteria: its goal, its units'
 *   answers, the group's diff since it started, gates run in the contract's
 *   tree, and each unit's verdicts. A group with no criteria, or a fix group,
 *   passes without one. Pass at act passes the group; anything else goes to
 *   correction.
 * - Deliverable check: when every group passed, Jev judges the deliverable
 *   (`contract.deliverable-judge`) against the judged contract criteria: the
 *   deliverable unit's whole final output and the answers of any units that
 *   fixed the deliverable, the contract's diff, gates, and the unit verdicts
 *   behind each criterion. Pass at act commits; anything else goes to
 *   correction. A plan whose every criterion is excluded or met by structure
 *   still has its original goal and final content judged; dispositions never
 *   bypass whole-task acceptance.
 * - Commit: worktree mode merges the contract branch into the project's branch
 *   (no fast-forward) or applies it as uncommitted changes; shared mode commits
 *   exactly the touched paths (or everything, or nothing, by
 *   `contract.commitScope`). Acceptance is recorded on the contract (the
 *   passing check and the git tree id of the accepted result), so a failed
 *   worktree publication retries the publication alone: it judges again only
 *   when the result no longer matches what was accepted, also after a restart.
 *   When retrying cannot help, the owner is asked to clear the obstacle and
 *   reply "retry" (or "cancel"); resuming the contracts retries too. An
 *   optional shared-tree Git commit failure is a warning because those files
 *   already reached the owner tree.
 *   Outside git the commit is skipped with a note.
 * - The answer goes to the owner record; the status line to the operator
 *   audience only.
 *
 * Original-scope, content and publication compatibility have separate Jev checks.
 *
 * With no decision model in use (none set, No Decision Model, or Hybrid with
 * the set model unavailable) the gates decide a group or the deliverable: a
 * group whose gates hold passes on its units' work as produced, and a
 * deliverable whose gates hold is put to the owner, who accepts it ("accept")
 * before it is published or stops the contract ("cancel"). Every such check
 * says it was not independently checked.
 */
import { assertContractInputOwner, assertContractInputObjects, assertContractExecutionView, ContractInputOwnerChangedError } from './input-snapshot.js';
import { applyCapturedInputDelta, ContractPublicationConflictError } from './input-apply.js';
import { admitPublicationInput, type PublicationInputAdmission } from './publication-input.js';
import { contractSourceScope } from './work-receipts.js';
import { ownerEvidenceForModel } from './owner-evidence.js';

import { spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { captureOwnedJson } from '../gate/judgment-input.js';
import { judgmentPort, captureJudgmentPort } from '@goodvibes/engine/errors';
import { recordedJudgmentInputHash, hashState, JudgmentContextLimitError, JudgmentError, mapLimit, toJson, type JsonValue, type YesNoReading } from '@goodvibes/judgment';
import { assertSynchronousJudgmentGuard } from '@goodvibes/judgment/decisions';
import { AgentWorktree, IsolatedWorktree } from '../agents/worktree.js';
import { assertBaselineExecutionRootCurrent, partitionBaselinePaths } from './tree-baseline.js';
import { decideRecorded, decisionReceipt, decisionReceiptText, receiptRecord } from './decision-records.js';
import { GitService } from '../git/service.js';
import { summarizeError } from '../utils/error-display.js';
import { logger } from '../utils/logger.js';
import { describeCommitOutcome, describeContractOutcome, finalAnswerUnit, renderContractAnswer, unitCheckingLines, CONTRACT_PASSED_WITHOUT_OUTPUT } from './answer.js';
import { parseCompletionReportParts } from '../agents/completion-report.js';
import { DELIVERABLE_JUDGES } from './batteries/deliverable-judge.js';
import { GROUP_JUDGES } from './batteries/group-judge.js';
import { FINAL_ANSWER_REVIEWS } from './batteries/final-answer-review.js';
import { responseFinding } from '../core/batteries/response-finding.js';
import { boundedPassageCandidates, completionFinding, type CompletionFinding } from '../core/response-completion-findings.js';
import { criterionVerdict, emptyJudgmentUsage, meteredPort, notJudgedRationale, UNCHECKED_RATIONALE } from './check.js';
import { readContractConfig } from './config.js';
import type { Correction } from './correction.js';
import { nativeContractPort } from './native-decisions.js';
import { assertNativeContractSource } from './native-source.js';
import { CHECK_READING_RULES, collectChanges, compactCompletionCommands, headAndTail, judgeEvidence, trimEvidence, type EvidenceCommand } from './evidence.js';
import { failedGates, gateEventSummary, gateSourceKey, refreshGateResults, runContractGates, unverifiedGates, type QualityGateResult } from './gates.js';
import { workingTreeIdentity } from './tree-identity.js';
import { captureGateInput, type GateSourceInputIdentity } from './gate-input.js';
import { failureFromError, isAbortError, type ContractRun } from './run-context.js';
import type { StepContext } from './steps.js';
import type { CheckTrigger, Contract, Criterion, CriterionReading, CriterionVerdict, NudgeKind, TreeBaseline, UnitCheck } from './types.js';
import { addJudgmentUsage } from './usage.js';
import { preserveDeclaredReadReceipts, readPrivateReceiptArchives, verifyPrivateReceiptPreservation } from './private-read-receipts.js';
import { completionEvidenceCommitment } from './completion-evidence-binding.js';
import { finalAnswerEvidence, finalContentEvidence } from './final-answer-evidence.js';
import { captureAnswerClaimOutput, answerClaimScopes, completeAnswerClaimCoverage, recordAnswerClaimReview, scopedClaimQuestion, type AnswerClaimReview, type AnswerClaimScope, type AnswerClaimOutput } from './final-answer-claims.js';
import { judgmentExecutionEvidence } from './judgment-execution-evidence.js';
import { GOAL_OBLIGATIONS } from './batteries/goal-obligations.js';
import { ORIGINAL_OBLIGATION_COVERAGE, originalObligationSource } from './batteries/original-obligation-coverage.js';
import { publicationOwner } from './batteries/publication-owner.js';
import { goalObligationSource, goalObligationQuestion, type GoalObligationProof } from './goal-obligation-proof.js';

/** Decision sites, as the decision log records them. */
export const COMPLETION_SITES = {
  group: 'contract.check.group-judge',
  deliverable: 'contract.check.deliverable-judge',
} as const;

export interface Completion {
  groupUnitsPassed(run: ContractRun, groupId: string): Promise<void>;
  groupsPassed(run: ContractRun): Promise<void>;
  /** Judges a group now (after its units passed, a fix, or an amendment). */
  judgeGroup(run: ContractRun, groupId: string, trigger: CheckTrigger): Promise<void>;
  /** Judges the deliverable now. */
  judgeDeliverable(run: ContractRun, trigger: CheckTrigger): Promise<void>;
  /**
   * The step a contract was on when a restart stopped it in `committing` (design 7.2). When the recorded
   * acceptance still matches the result's tree, the publication runs again with the project's gates re-run
   * and no judgment request; otherwise the deliverable is judged again first.
   */
  commitDeliverable(run: ContractRun): Promise<void>;
}

/** The tree the contract's work sits in: the contract worktree, or the project root. */
export function contractTree(contract: Pick<Contract, 'worktreePath' | 'projectRoot'>): string {
  return contract.worktreePath ?? contract.projectRoot;
}

/**
 * The paths a gate's source identity covers: in a shared tree, the files the
 * contract touched, so the owner's unrelated saves do not change it; in a
 * contract worktree, the whole tree (absent).
 */
export function gateScope(contract: Pick<Contract, 'isolation' | 'units'>): readonly string[] | undefined {
  return contract.isolation === 'shared' ? [...new Set(contract.units.flatMap((unit) => unit.touchedPaths))].sort() : undefined;
}

/** The paths the given units changed (every unit when none are named): what a group's or the deliverable's gates have to check. */
export function touchedPathsOf(contract: Pick<Contract, 'units'>, unitIds?: ReadonlySet<string>): string[] {
  return [...new Set(contract.units.filter((unit) => unitIds === undefined || unitIds.has(unit.id))
    .flatMap((unit) => [unit, ...(unit.attemptUnits ?? [])]).flatMap((unit) => unit.touchedPaths))];
}

function judged(criteria: readonly Criterion[]): Criterion[] {
  return criteria.filter((criterion) => criterion.disposition === 'judged');
}

/** What one group or deliverable check read, folded in code. */
interface TargetReading {
  readonly check: UnitCheck;
  readonly verdicts: ReadonlyMap<string, CriterionVerdict>;
  readonly passed: boolean;
  readonly output: string;
  /** A deliverable no decision model could check waits for the owner to accept it; nothing goes to correction. */
  readonly awaitingOwner?: true;
}

interface FinalAnswerReviewReceipt {
  readonly schemaVersion: 2;
  readonly fulfillmentDecisionIds: readonly string[];
  readonly stateHash?: string;
  readonly policy: { readonly fulfillment: { readonly name: string; readonly version: number }; readonly content: { readonly name: string; readonly version: number }; readonly stakes: string };
  readonly evidenceDigest?: string;
  readonly negativeHold?: 'native-refusal-check-v1';
  readonly outputDigest: string;
  readonly passed: boolean;
  readonly readings: Readonly<Record<'unfinished' | 'unsupported', Pick<YesNoReading, 'probability' | 'verdict' | 'outcome'>>>;
  readonly decisionIds: readonly string[];
  readonly findings?: readonly CompletionFinding[];
  readonly overviewUnsupported?: Pick<YesNoReading, 'probability' | 'verdict' | 'outcome'>;
  readonly claimReviews?: readonly AnswerClaimReview[];
}

interface OriginalObligationReceipt {
  readonly schemaVersion: 2;
  readonly policy: { readonly name: string; readonly version: number };
  readonly sourceDigest: string;
  readonly outputDigest: string;
  readonly stateHash?: string;
  readonly reading: Pick<YesNoReading, 'probability' | 'verdict' | 'outcome'>;
  readonly decisionIds: readonly string[];
  readonly passed: boolean;
}

function git(cwd: string, args: readonly string[]): { readonly ok: boolean; readonly out: string; readonly err: string } {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf-8' });
  return { ok: result.status === 0, out: (result.stdout ?? '').trim(), err: (result.stderr ?? '').trim() || (result.error?.message ?? '') };
}

/** Whether the owner's tree is in the middle of a merge: MERGE_HEAD, or an index with unmerged paths. */
function mergeInProgress(root: string): { readonly merging: boolean; readonly unmerged: boolean } {
  const gitDir = git(root, ['rev-parse', '--absolute-git-dir']);
  const unmerged = git(root, ['diff', '--name-only', '--diff-filter=U']);
  return { merging: gitDir.ok && existsSync(join(gitDir.out, 'MERGE_HEAD')), unmerged: unmerged.ok && unmerged.out !== '' };
}

/**
 * A merge that stopped on a conflict leaves conflict markers, an unmerged index and possibly MERGE_HEAD in the
 * owner's tree. Puts the tree back and says what was done, or why nothing was. A merge the owner had already
 * started (`ownerHadMerge`, read before this one) is theirs and is never undone here.
 */
export function abortFailedMerge(root: string, ownerHadMerge: boolean): string {
  if (ownerHadMerge) return 'the owner has an unfinished merge of their own, which was left untouched; finish or abort it before retrying';
  const state = mergeInProgress(root);
  if (!state.merging && !state.unmerged) return 'the merge changed nothing in the owner tree, so there was nothing to undo';
  const undone = state.merging ? git(root, ['merge', '--abort']) : git(root, ['reset', '--merge']);
  return undone.ok ? 'the unfinished merge was undone and the owner tree is as it was' : `the unfinished merge could not be undone (${undone.err}); inspect owner Git state before retrying`;
}

/** Whether the owner is mid-merge before the contract's own merge starts. */
export function ownerMergeInProgress(root: string): boolean {
  const state = mergeInProgress(root);
  return state.merging || state.unmerged;
}

/** True when the contract branch holds work of its own that the project's HEAD already contains (an earlier publication merged it). */
export function branchAlreadyPublished(root: string, branch: string, inputCommit: string): boolean {
  const tip = git(root, ['rev-parse', '--verify', '--quiet', `${branch}^{commit}`]);
  if (!tip.ok || tip.out === inputCommit) return false;
  return git(root, ['merge-base', '--is-ancestor', tip.out, 'HEAD']).ok;
}

/**
 * After a finished work was published: where it landed, as the end of its done line. A branch whose commits are all in
 * the project's own branch (its tip an ancestor of HEAD) has nothing left of its own and is removed (its worktree is
 * gone by now); a branch whose commits are not there (the work was applied as uncommitted changes) is kept and named.
 */
export function settlePublishedBranch(root: string, branch: string, contractId: string, published = true): string {
  const head = git(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const here = head.ok && head.out && head.out !== 'HEAD' ? head.out : 'the project\'s current branch';
  // Where it landed is said only when something was published now; a work that changed nothing landed nowhere.
  const landed = published ? `it is in ${here}; ` : '';
  const tip = git(root, ['rev-parse', '--verify', '--quiet', `${branch}^{commit}`]);
  if (!tip.ok) return published ? `it is in ${here}` : 'it has no branch of its own left';
  if (!git(root, ['merge-base', '--is-ancestor', tip.out, 'HEAD']).ok) return `its changes are kept on its own branch ${branch}, not in ${here}: in Work, History, merge it into ${here} or discard it`;
  const removed = git(root, ['branch', '-d', branch]);
  if (removed.ok) return `${landed}its own branch was removed`;
  logger.warn('contract runner: a published work\'s branch was not removed', { contractId, branch, error: removed.err });
  return `${landed}its own branch ${branch} could not be removed`;
}

/** A finished or stopped work's own branch whose commits are not in the project's branch: its name and that branch's. */
export interface KeptBranch { readonly branch: string; readonly into: string }

/** The project's current branch by name, or undefined when HEAD names none (detached). */
function currentBranch(root: string): string | undefined {
  const head = git(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  return head.ok && head.out && head.out !== 'HEAD' ? head.out : undefined;
}

/** The worktree that has `branch` checked out, if any (a stopped work keeps its own tree). */
function treeHolding(root: string, branch: string): string | undefined {
  const listed = git(root, ['worktree', 'list', '--porcelain']);
  if (!listed.ok) return undefined;
  let path: string | undefined;
  for (const line of listed.out.split('\n')) {
    if (line.startsWith('worktree ')) path = line.slice('worktree '.length);
    else if (line === `branch refs/heads/${branch}` && path !== undefined && path !== root) return path;
  }
  return undefined;
}

/**
 * Whether an ended work's own branch is still there with commits the project's branch lacks: what Work offers to merge
 * or discard. Null when the branch is gone or already in the project's branch, or HEAD names no branch.
 */
export function readKeptBranch(root: string, branch: string | undefined): KeptBranch | null {
  if (!branch) return null;
  const into = currentBranch(root);
  const tip = git(root, ['rev-parse', '--verify', '--quiet', `${branch}^{commit}`]);
  if (into === undefined || !tip.ok || git(root, ['merge-base', '--is-ancestor', tip.out, 'HEAD']).ok) return null;
  return { branch, into };
}

/** Why a kept branch was left as it is, said to the person (the refusal's reason, then what to do). */
export class KeptBranchRefusal extends Error {
  constructor(message: string, readonly next: string) { super(message); this.name = 'KeptBranchRefusal'; }
}

/**
 * Merges an ended work's kept branch into the project's current branch, then removes the branch and the work's own tree
 * (its commits are in the project now). A merge that conflicts is undone and nothing changes. Returns what landed.
 */
/**
 * Where the work's own commits start on its branch: the snapshot commit of the owner's uncommitted edits the work
 * started from (`inputCommit`), when that is on the branch and not in the project's branch (those edits are the
 * owner's, never the work's); else the point the branch left the project's branch.
 */
function workBase(root: string, branch: string, inputCommit: string | undefined): { readonly base: string; readonly snapshot: boolean } {
  if (inputCommit && git(root, ['merge-base', '--is-ancestor', inputCommit, branch]).ok && !git(root, ['merge-base', '--is-ancestor', inputCommit, 'HEAD']).ok) {
    return { base: inputCommit, snapshot: true };
  }
  return { base: git(root, ['merge-base', 'HEAD', branch]).out, snapshot: false };
}

/**
 * The work's files in the project's working tree. A finished work applied as uncommitted changes left them exactly as
 * its branch has them (`applied`); one whose content differs from the branch's was changed since, by the owner.
 */
function workFilesOnDisk(root: string, branch: string, base: string): { readonly applied: readonly string[]; readonly changedSince: readonly string[] } {
  const touched = git(root, ['diff', '--name-only', base, branch]).out.split('\n').filter(Boolean);
  if (touched.length === 0) return { applied: [], changedSince: [] };
  const dirty = git(root, ['status', '--porcelain', '--untracked-files=all', '--', ...touched]).out.split('\n').filter(Boolean).map((line) => line.slice(3));
  // Compared by blob: the file on disk against the branch's (a file the branch deleted must be gone on disk too).
  const sameAsBranch = (path: string): boolean => {
    const theirs = git(root, ['rev-parse', '--verify', '--quiet', `${branch}:${path}`]);
    if (!existsSync(join(root, path))) return !theirs.ok;
    const ours = git(root, ['hash-object', '--', path]);
    return theirs.ok && ours.ok && ours.out === theirs.out;
  };
  return { applied: dirty.filter(sameAsBranch), changedSince: dirty.filter((path) => !sameAsBranch(path)) };
}

/** Sets the work's applied files back to the project's branch (a file the project's branch does not have is removed). */
function unapply(root: string, paths: readonly string[]): void {
  for (const path of paths) {
    if (git(root, ['cat-file', '-e', `HEAD:${path}`]).ok) git(root, ['checkout', 'HEAD', '--', path]);
    else { git(root, ['rm', '-q', '--cached', '--ignore-unmatch', '--', path]); rmSync(join(root, path), { force: true }); }
  }
}

function removeBranchAndTree(root: string, branch: string, force: boolean): void {
  const tree = treeHolding(root, branch);
  if (tree !== undefined) {
    const removed = git(root, ['worktree', 'remove', ...(force ? ['--force'] : []), tree]);
    if (!removed.ok) throw new KeptBranchRefusal(`the work's own folder ${tree} could not be removed (${removed.err})`, 'Close what has that folder open, then try again.');
  }
  const deleted = git(root, ['branch', '-D', branch]);
  if (!deleted.ok) throw new KeptBranchRefusal(`git could not remove its branch ${branch} (${deleted.err})`, 'Read Work again, then try again.');
}

/**
 * Puts an ended work's kept changes into the project's current branch as one commit, then removes its branch and its
 * own folder. Only the work's own commits come in (never the snapshot of the owner's edits it started from). Files it
 * left applied as uncommitted changes, unchanged since, become that commit; a file changed since refuses it. A change
 * that conflicts with the project's branch is undone and nothing changes. Returns what landed.
 */
export function mergeKeptBranch(root: string, branch: string, title: string, inputCommit?: string): { readonly into: string; readonly commit: string } {
  const kept = readKeptBranch(root, branch);
  if (kept === null) throw new KeptBranchRefusal(`its branch ${branch} is not there any more, or its changes are already in the project`, 'Read Work again.');
  if (ownerMergeInProgress(root)) throw new KeptBranchRefusal(`the project is in the middle of a merge of your own`, 'Finish or abort that merge, then merge it again.');
  const { base, snapshot } = workBase(root, branch, inputCommit);
  const onDisk = workFilesOnDisk(root, branch, base);
  if (onDisk.changedSince.length > 0) throw new KeptBranchRefusal(`${onDisk.changedSince.join(', ')} ${onDisk.changedSince.length === 1 ? 'was' : 'were'} changed in the project since the work ended`, 'Commit or undo those changes, then merge it again.');
  unapply(root, onDisk.applied);
  const message = `Put in the work "${title}"`;
  // From a snapshot: the work's own change (snapshot to branch tip) is applied to the index, three-way, and committed.
  const landed = snapshot
    ? (() => {
      const patch = spawnSync('git', ['-C', root, 'diff', '--binary', base, branch], { encoding: 'utf-8' });
      const applied = spawnSync('git', ['-C', root, 'apply', '--index', '--3way'], { input: patch.stdout ?? '', encoding: 'utf-8' });
      return { ok: patch.status === 0 && applied.status === 0, out: (applied.stdout ?? '').trim(), err: (applied.stderr ?? '').trim() };
    })()
    : git(root, ['merge', '--no-ff', '--no-edit', '-m', message, branch]);
  if (!landed.ok) {
    const conflicted = git(root, ['diff', '--name-only', '--diff-filter=U']).out.split('\n').filter(Boolean);
    const undone = snapshot
      ? (git(root, ['reset', '--merge']).ok ? 'nothing was changed' : 'the unfinished change could not be undone; inspect the project before trying again')
      : abortFailedMerge(root, false);
    throw new KeptBranchRefusal(conflicted.length > 0
      ? `its changes to ${conflicted.join(', ')} conflict with ${kept.into}; ${undone}`
      : `git could not bring it in (${landed.err || landed.out}); ${undone}`, `Change ${kept.into} so it no longer conflicts, or discard the work's branch.`);
  }
  if (snapshot) {
    const committed = git(root, ['commit', '--no-verify', '-m', message]);
    if (!committed.ok) { git(root, ['reset', '--merge']); throw new KeptBranchRefusal(`git could not commit it (${committed.err || committed.out}); nothing was changed`, 'Read Work again, then merge it again.'); }
  }
  const commit = git(root, ['rev-parse', '--short', 'HEAD']).out;
  removeBranchAndTree(root, branch, false);
  return { into: kept.into, commit };
}

/**
 * Throws an ended work's kept changes away: its branch, its own folder, and the files it left applied as uncommitted
 * changes in the project that are unchanged since (set back to the project's branch). A file changed since is the
 * owner's and stays; it is named. Decided by the permission manager under the owner's mode: it cannot be undone.
 */
export function discardKeptBranch(root: string, branch: string, inputCommit?: string): { readonly left: readonly string[] } {
  if (readKeptBranch(root, branch) === null) throw new KeptBranchRefusal(`its branch ${branch} is not there any more, or its changes are already in the project`, 'Read Work again.');
  const { base } = workBase(root, branch, inputCommit);
  const onDisk = workFilesOnDisk(root, branch, base);
  unapply(root, onDisk.applied);
  removeBranchAndTree(root, branch, true);
  return { left: onDisk.changedSince };
}

/** Whether the project still has this branch. */
export function branchPresent(root: string, branch: string): boolean {
  return git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).ok;
}

/**
 * Throws away the other side of a conflict a stopped or failed work kept on a branch of its own: its branch and the
 * folder that holds it. Discarded with the work's own branch ("discard it"), so nothing of the work is left on disk.
 * False when that branch is not there any more.
 */
export function discardConflictBranch(root: string, branch: string): boolean {
  if (!branchPresent(root, branch)) return false;
  removeBranchAndTree(root, branch, true);
  return true;
}

/** The commit message: the goal, the criteria met, gates passed, the units, and what was excluded. */
export function buildContractCommitMessage(contract: Contract): string {
  const firstLine = contract.goal.replace(/\s+/g, ' ').trim();
  const subject = firstLine.length <= 72 ? firstLine : `${firstLine.slice(0, 69)}...`;
  const judgedCriteria = judged(contract.criteria);
  const accepted = contract.checks.at(-1);
  const gates = (accepted?.gates ?? []).filter((gate) => gate.passed && gate.skipped !== true).map((gate) => gate.gate);
  const excluded = contract.criteria.filter((criterion) => criterion.disposition !== 'judged');
  // A result no decision model read was accepted by the owner, not checked against its criteria.
  const unchecked = accepted !== undefined && accepted.decisionIds.length === 0 && accepted.goal.outcome === 'confirm';
  return [
    subject,
    '',
    `Contract ${contract.id}`,
    unchecked ? 'Criteria (accepted by the owner; not independently checked, no decision model was in use):' : 'Criteria met:',
    ...judgedCriteria.map((criterion) => `- [${criterion.id}] ${criterion.text}`),
    ...(gates.length > 0 ? [`Gates passed: ${gates.join(', ')}`] : []),
    'Units:',
    ...contract.units.map((unit) => `- ${unit.id} ${unit.title}`),
    ...(excluded.length > 0 ? ['Not judged:', ...excluded.map((criterion) => `- [${criterion.id}] ${criterion.text} (${criterion.dispositionReason ?? criterion.disposition})`)] : []),
  ].join('\n');
}

class PublicationPending extends Error {
  constructor(reason = 'The checked result has not reached the owner workspace.') { super(reason); }
}

/** A publication that waiting and retrying can never complete: the contract fails and says where the result is. */
class PublicationImpossible extends Error {}

/** The decision target an acceptance record is saved under. */
const acceptanceTarget = (contractId: string): string => `${contractId}.accepted`;

/** What a passing deliverable check accepted, saved on the contract's decisions so it outlives the process. */
interface AcceptanceRecord {
  readonly version: 1;
  readonly checkId: string;
  /** Git tree id of the accepted result's content. */
  readonly tree: string;
  /** Fix rounds spent when it was accepted: a later round means the work changed hands since. */
  readonly fixRounds: number;
}

/** The decision target the owner-acceptance question's binding is saved under. */
const ownerAcceptanceTarget = (contractId: string): string => `${contractId}.owner-acceptance`;

/** Which question asked the owner to accept which exact result, saved so an answer outlives the process. */
interface OwnerAcceptanceRecord {
  readonly version: 1;
  readonly escalationId: string;
  /** The result's gate source identity when the owner was asked. */
  readonly source: string;
  readonly fixRounds: number;
}

/** Whether the owner accepted exactly this result (same source, no fix round since) when no decision model could check it. */
function ownerAccepted(contract: Pick<Contract, 'id' | 'decisions' | 'escalations' | 'fixRounds'>, source: string): boolean {
  const saved = contract.decisions.findLast((decision) => decision.action === 'checked' && decision.targetId === ownerAcceptanceTarget(contract.id));
  const record = saved === undefined ? undefined : decisionReceipt(saved) as Partial<OwnerAcceptanceRecord> | null | undefined;
  if (record === undefined || record === null || record.version !== 1 || record.source !== source || record.fixRounds !== contract.fixRounds) return false;
  const asked = contract.escalations.find((escalation) => escalation.id === record.escalationId);
  return asked?.resolvedAt !== undefined && asked.reply?.reading === 'approve';
}

function readAcceptance(contract: Pick<Contract, 'id' | 'decisions'>): AcceptanceRecord | undefined {
  const saved = contract.decisions.findLast((decision) => decision.action === 'checked' && decision.targetId === acceptanceTarget(contract.id));
  if (saved === undefined) return undefined;
  const parsed = decisionReceipt(saved) as Partial<AcceptanceRecord> | null | undefined;
  return parsed !== undefined && parsed !== null && parsed.version === 1 && typeof parsed.checkId === 'string' && typeof parsed.tree === 'string' && typeof parsed.fixRounds === 'number'
    ? parsed as AcceptanceRecord : undefined;
}

export function createCompletion(context: StepContext, correction: Pick<Correction, 'groupFailed' | 'deliverableFailed' | 'publicationPaused' | 'ownerAcceptance'>): Completion {
  const config = () => readContractConfig(context.configManager);
  const pendingVerifications = new WeakMap<ContractRun, Map<string, Promise<void>>>();
  const publicationRepairs = new WeakMap<ContractRun, { evidence: JsonValue; decisionIds: readonly string[] }>();
  const publicationAssessments = new WeakMap<ContractRun, { evidence: JsonValue; decisionIds: readonly string[] }>();
  // The in-process form of the acceptance record: the exact source observation, and the
  // gates re-run when the acceptance was restored after a restart.
  const acceptedSources = new WeakMap<ContractRun, { checkId: string; tree: string; source: GateSourceInputIdentity; gates?: QualityGateResult[] }>();

  /** A verifier failure stops after the port's configured fallback chain.
   * Checked work that could not be published is put to the owner at once, never retried on a clock. */
  function verify(run: ContractRun, targetId: string, what: string, step: () => Promise<void>): Promise<void> {
    let pending = pendingVerifications.get(run);
    if (pending === undefined) { pending = new Map(); pendingVerifications.set(run, pending); }
    const existing = pending.get(targetId);
    if (existing !== undefined) return existing;
    const operation = run.work.run('contract completion', async () => {
      let failures = 0;
      let reported: string | undefined;
      while (!run.terminal) {
        try { await step(); return; }
        catch (error) {
          if (run.terminal || isAbortError(error, run.abort.signal)) return;
          const publicationPending = error instanceof PublicationPending;
          const failure = failureFromError(error);
          if (!publicationPending) {
            run.control.fail(failure.kind, `${what}: ${failure.reason}`);
            return;
          }
          const note = run.contract.commit?.note ?? failure.reason;
          failures += 1;
          // One decision per distinct obstacle, not one per attempt.
          if (note !== reported) {
            reported = note;
            run.decide('resumed', targetId, `publication pending: ${note}; checked work retained and revalidated before each retry; no answer delivered`);
          }
          logger.warn('contract publication pending; work retained', { contractId: run.id, targetId, attempt: failures, reason: note });
          // Nothing in Work acts on a clock: retrying an unchanged obstacle after a wait cannot succeed, so the owner is
          // asked at once through the escalation path (every surface that shows owner questions shows it); the reply
          // "retry", or a resume, publishes again.
          if (run.contract.status === 'committing') run.moveContract('judging');
          correction.publicationPaused(run, { note, ...(run.contract.isolation === 'worktree' && run.contract.branch !== undefined ? { branch: run.contract.branch } : {}) });
          return;
        }
      }
    });
    pending.set(targetId, operation);
    const release = (): void => { if (pending.get(targetId) === operation) pending.delete(targetId); };
    void operation.then(release, release);
    return operation;
  }

  /** The paths the given units' write and edit calls named: changes outside git. */
  function writtenPathsOf(run: ContractRun, unitIds: ReadonlySet<string>): Set<string> {
    return new Set([...unitIds].flatMap((id) => [...run.unitRuntimes.get(id)?.writtenPaths ?? []]));
  }

  /**
   * Reads one group or deliverable check: the decision model's judgment, or,
   * with none in use or when the set one cannot judge it, the code check
   * (`readTargetWithoutModel`), which says why.
   */
  function readTarget(run: ContractRun, input: Parameters<typeof readTargetWithModel>[1]): Promise<TargetReading | null> {
    const checks = input.checks.length;
    return judgedOrNot(input.scope === 'group' ? COMPLETION_SITES.group : COMPLETION_SITES.deliverable,
      () => readTargetWithModel(run, input), (notJudged) => {
        // A reading that stopped part way left no check of its own: the code check is this one.
        input.checks.splice(checks);
        return readTargetWithoutModel(run, input, notJudged);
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
  async function readTargetWithoutModel(run: ContractRun, input: Parameters<typeof readTargetWithModel>[1], notJudged?: string): Promise<TargetReading | null> {
    const { contract } = run;
    assertOwnedContractSource(contract);
    const tree = contractTree(contract);
    const scope = gateScope(contract);
    const source = input.scope === 'deliverable' ? captureGateInput(tree, undefined, scope) : undefined;
    if (input.scope === 'deliverable') acceptedSources.delete(run);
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
  async function readTargetWithModel(run: ContractRun, input: {
    readonly scope: 'group' | 'deliverable';
    readonly targetId: string;
    readonly goal: string;
    readonly criteria: Criterion[];
    readonly checks: UnitCheck[];
    readonly baseline: TreeBaseline | undefined;
    readonly unitIds: ReadonlySet<string>;
    readonly output: string;
    readonly summaries: JsonValue;
    readonly trigger: CheckTrigger;
  }): Promise<TargetReading | null> {
    const { contract } = run;
    const bindNativeInput = contract.nativeSource !== undefined;
    assertOwnedContractSource(contract);
    const tree = contractTree(contract);
    const scope = gateScope(contract);
    const source = input.scope === 'deliverable' ? captureGateInput(tree, undefined, scope) : undefined;
    if (input.scope === 'deliverable') acceptedSources.delete(run);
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
    // The saved final/claim/goal/original receipts bind one immutable output.
    // Compute its private persisted commitment at most once, only if needed.
    let retainedOutput: AnswerClaimOutput | undefined;
    const outputOwnerForCurrentAnswer = (): AnswerClaimOutput => retainedOutput ??= captureAnswerClaimOutput(evidence.output);
    const outputDigestForCurrentAnswer = (): string => outputOwnerForCurrentAnswer().digest;
    // The one model-facing rendering (current-file rows as a lossless table); the native rows stay in rawEvidence.
    const acceptanceEvidence = projectCheckEvidence(primary?.evidence ?? rawEvidence);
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
    const prior = input.checks.at(-1);
    if (contract.nativeSource !== undefined && prior !== undefined && prior.result !== 'pass' && typeof prior.evidenceDigest === 'string' && prior.evidenceDigest === refusalDigest()) {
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
      return { check: prior, verdicts: new Map(input.criteria.filter(criterion => criterion.disposition === 'judged').map(criterion => [criterion.id, criterion.status === 'unread' ? 'unshown' : criterion.status])), passed: false,
        output: evidence.output + (refusedReview ? '\n\nRetained native final-answer refusal; unchanged evidence cannot resample it into approval:\n' + refusedReview : '') };
    }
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
    let judgment = await readFulfillment();
    assertOwnedContractSource(contract);
    if (run.terminal) { judgment.recordAction('discarded: the contract already ended'); return null; }
    let answerReview: FinalAnswerReviewReceipt | undefined;
    let goalProof: GoalObligationProof | undefined;
    let goalFinding: CompletionFinding | undefined;
    let effectiveGoal = judgment.goal;
    let originalObligations: OriginalObligationReceipt | undefined;
    let recordedCheck: TargetReading | null | undefined;
    if (input.scope === 'deliverable') {
      const fulfillmentAssessment = { targetId: input.targetId,
        goal: { probabilityUnmet: judgment.goal.probability, verdict: criterionVerdict(judgment.goal), outcome: judgment.goal.outcome },
        criteria: judgedCriteria.map((criterion, index) => ({ id: criterion.id, probabilityUnmet: judgment.criteria[index]!.probability,
          verdict: criterionVerdict(judgment.criteria[index]!), outcome: judgment.criteria[index]!.outcome })),
        decisionIds: [...judgment.decisionIds],
        meaning: 'Actual just-completed native original-requirements assessment of this exact output and primary evidence. These readings establish only the requirements and work they assessed. They are not permission to publish, approval of this separate final-content review, proof of unshown execution, or acceptance of a later rewritten answer. Every requirement reading, every gate and the final-content review must all pass before owner publication.' };
      const state = { goal: input.goal, criteria: judged(input.criteria).map(criterion => criterion.text), output: evidence.output,
        evidence: { ...finalContentEvidence(fulfillmentEvidence), fulfillmentAssessment }, ...(contract.nativeSource === undefined ? {} : { nativeSource: nativeContractSourceData(contract.nativeSource) }) };
      const outputDigest = outputDigestForCurrentAnswer();
      const targetId = `${contract.id}.final-answer-review`;
      if (answerReview === undefined) {
        const reviewUsage = emptyJudgmentUsage();
        const site = 'contract.check.final-answer-review';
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
                  text: evidence.output.slice(scope.start, scope.end) } },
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
            const scopes = answerClaimScopes(evidence.output, 0, evidence.output.length, undefined, outputOwnerForCurrentAnswer());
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
            if (settled === undefined && !completeAnswerClaimCoverage(evidence.output, claimReviews, outputOwnerForCurrentAnswer())) throw new Error('Scoped answer checks do not cover the complete answer');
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
            answerReview = recordReview();
            recordedCheck = recordTargetCheck();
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
          addPassages(evidence.output, 'context.evidence.output', 'current final answer');
          (primary?.artifacts ?? []).forEach((artifact, index) => addPassages(artifact.content,
            `context.evidence.evidence.currentArtifacts[${index}].content`, `current artifact ${artifact.path}`));
          const findingAbort = new AbortController();
          const findingSignal = AbortSignal.any([run.abort.signal, findingAbort.signal]);
          const pendingFindings = passed ? [] : (Object.keys(readings) as ('unfinished' | 'unsupported')[])
            .filter(key => criterionVerdict(readings[key]) === 'unmet').map(async (key): Promise<CompletionFinding> => {
              const finding = completionFinding(key);
              if (key === 'unsupported' && claimReviews) {
                const held = claimReviews.filter(review => review.reading.probability > 0.5);
                return { ...finding, assessment: held.every(review => review.reading.verdict === 'yes' && review.reading.outcome === 'act') ? 'confirmed' : 'unresolved',
                  localization: 'candidate-to-investigate', passage: { reference: `current final answer at characters ${held[0]!.start}-${held[0]!.end}`,
                    quote: evidence.output.slice(held[0]!.start, held[0]!.end) },
                  preserve: ['All passed work, supported answer passages and unchanged artifacts.'],
                  remaining: held.map(review => `Investigate only the factual claims at answer characters ${review.start}-${review.end}; compare the exact primary execution/source record. Correct a claim only when that evidence establishes the discrepancy. Do not redraft the whole answer or repeat completed review work.`) };
              }
              try {
                const selected = await responseFinding.select(
                  meteredPort(nativeContractPort(contract, context.native, judgmentPort('contract.check.final-answer-finding'), run.abort.signal), reviewUsage),
                  { issue: finding.issue, evidence: state, candidateReferenceMeaning: 'Each candidate locates an exact complete passage in the supplied shared evidence. source is its path in this selection request; start/end are UTF-16 offsets into that original string, before trimming surrounding whitespace. quotePrefix is only a bounded search aid. Inspect the entire referenced passage and its context, including qualifiers after the prefix. No original answer or artifact text has been truncated or removed.' }, candidates, { site: 'contract.check.final-answer-finding', signal: findingSignal },
                );
                const passage = passages.get(selected.pick.choice);
                selected.recordAction('Localize a rejected final-answer finding; no publication permission is granted.');
                return { ...finding, assessment: readings[key].verdict === 'yes' && readings[key].outcome === 'act' ? 'confirmed' : 'unresolved', localization: passage ? selected.outcome === 'act' ? 'established' : 'candidate-to-investigate' : 'unavailable', ...(passage ? { passage } : {}) };
              } catch (error) {
                run.abort.signal.throwIfAborted();
                // A failed lookup is a verifier failure, not a new task defect.
                // The outer native retry retains this candidate and accepted work.
                findingAbort.abort(error);
                throw error;
              }
            });
          const localized = await Promise.allSettled(pendingFindings);
          if (findingAbort.signal.aborted) throw findingAbort.signal.reason;
          const lookupFailure = localized.find(result => result.status === 'rejected');
          if (lookupFailure?.status === 'rejected') throw lookupFailure.reason;
          const findings = localized.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
          assertOwnedContractSource(contract);
          if (run.terminal) return null;
          answerReview = recordReview(findings);
          for (const review of reviews) review.recordAction(answerReview.passed ? 'final answer content passed; original-requirement readings and gates must also pass before publication' : 'final answer content rejected; publication remains held');
        } finally { addJudgmentUsage(contract.judgmentUsage, reviewUsage); }
      }
    }
    // The separate content review did not exist during the initial requirements
    // assessment. Reassess with its genuine receipt, never by overriding a
    // reading or retrying an identical evidence basis until it happens to pass.
    if (answerReview?.passed && (criterionVerdict(judgment.goal) !== 'met'
      || judgment.criteria.some(reading => criterionVerdict(reading) !== 'met'))) {
      judgment.recordAction('requirements require reassessment with the completed independent content review');
      judgment = await readFulfillment(answerReview, judgment);
      effectiveGoal = judgment.goal;
    }
    if (answerReview?.passed && judgedCriteria.length > 0 && judgment.criteria.every(reading => criterionVerdict(reading) === 'met')
      && input.criteria.filter(criterion => criterion.disposition === 'met-by-structure').every(criterion => criterion.status === 'met')
      && criterionVerdict(judgment.goal) === 'unmet' && judgment.goal.outcome !== 'act') {
      // A hypothetical implication is a separate mandatory premise, never an
      // assumption that the work happened or a reason to repeat the whole task.
      const battery = GOAL_OBLIGATIONS[config().acceptanceStakes];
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
        goalProof = { schemaVersion: 1, policy: { name: battery.name, version: battery.version }, literalSourceDigest, outputDigest: outputDigestForCurrentAnswer(), ...(stateHash === undefined ? {} : { stateHash }),
          sourceJudgmentDecisionIds: [...judgment.decisionIds], sourceGoal: { probability: judgment.goal.probability, verdict: judgment.goal.verdict, outcome: judgment.goal.outcome },
          reading: { probability, verdict, outcome }, decisionIds: result.result.decisionId ? [result.result.decisionId] : [], passed };
        decideRecorded(run, 'checked', `${contract.id}.goal-obligations`, `original goal obligations: ${passed ? 'covered by the criteria' : 'not established by the criteria'}`,
          receiptRecord(goalProof), [...goalProof.decisionIds]);
        result.recordAction(passed ? 'The literal criteria cover the complete original goal; completion also requires their actual current checks, content approval, gates and successful publication.' : 'The literal criteria do not establish the whole original goal; retain the original goal hold.');
        if (passed) effectiveGoal = [result.readings.omitted, ...judgment.criteria]
          .reduce((worst, reading) => reading.probability > worst.probability ? reading : worst);
        else {
          const candidates = boundedPassageCandidates(contract.ask).map((passage, index) => ({
            id: `obligation-${index}`,
            content: { reference: `original request at character ${passage.start}`, quote: passage.quote },
          }));
          const selected = await responseFinding.select(meteredPort(nativeContractPort(contract, context.native, judgmentPort('contract.check.goal-obligation-finding'), run.abort.signal), usage),
            { issue: 'The original goal contains an obligation not established by the literal checked criteria. Locate that exact original obligation; this does not prove its actual work is absent.', evidence: { originalSource: state, reading: goalProof.reading } },
            candidates, { site: 'contract.check.goal-obligation-finding', signal: run.abort.signal });
          const passage = candidates.find(candidate => candidate.id === selected.pick.choice)?.content;
          selected.recordAction('Identify the original obligation to investigate against retained work, not another complete draft or a new whole-task assignment.');
          goalFinding = { ...completionFinding('unfinished'), assessment: 'unresolved',
            issue: 'The checked criteria do not yet establish every original goal obligation; this does not establish that accepted work is missing.',
            repair: 'Compare the quoted original obligation with retained primary observations and completed work first. Add only demonstrated missing work or the specific missing evidence; do not repeat accepted inspections or redraft the whole result.',
            preserve: ['All genuinely passed criteria, accepted results, supported answer passages and unchanged artifacts.'],
            localization: passage ? 'candidate-to-investigate' : 'unavailable', ...(passage ? { passage } : {}) };
        }
      } finally { addJudgmentUsage(contract.judgmentUsage, usage); }
    }
    // Only a deliverable otherwise ready for publication needs this distinct
    // original-source assessment. Units continue to judge their assigned goal.
    // Gates are compared with the tree once, at acceptance below; here the source read at the start stands.
    const beforeCoverageGates = refreshGateResults(evidence.gates, context.configManager,
      source === undefined ? undefined : new Map([[gateSourceKey(tree, scope), source.source]]));
    if (input.scope === 'deliverable' && answerReview?.passed && criterionVerdict(effectiveGoal) === 'met'
      && failedGates(beforeCoverageGates).length === 0 && unverifiedGates(beforeCoverageGates).length === 0
      && judgment.criteria.every(reading => criterionVerdict(reading) === 'met')) {
      const original = originalObligationSource(contract);
      const coverageEvidence = { ...finalContentEvidence(fulfillmentEvidence),
        finalAnswerReview: toJson(answerReview) };
      const state = { original, assignedGoal: input.goal, output: evidence.output, evidence: coverageEvidence,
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
        originalObligations = {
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
      } finally { addJudgmentUsage(contract.judgmentUsage, usage); }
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

  function finding(reading: TargetReading): Parameters<Correction['groupFailed']>[2] {
    return {
      unmet: [...reading.verdicts].filter(([, verdict]) => verdict === 'unmet').map(([id]) => id),
      unshown: [...reading.verdicts].filter(([, verdict]) => verdict === 'unshown').map(([id]) => id),
      gates: reading.check.gates,
      output: reading.output,
      decisionIds: reading.check.decisionIds,
    };
  }

  // ── Groups ────────────────────────────────────────────────────────────────────

  async function judgeGroup(run: ContractRun, groupId: string, trigger: CheckTrigger): Promise<void> {
    const group = run.group(groupId);
    if (group === undefined || run.terminal) return;
    run.moveGroup(group, 'judging');
    const own = run.contract.units.filter((unit) => unit.groupId === group.id);
    // The group's files are its units' and those of every fix for the group or for one of its units.
    const repaired = new Set([group.id, ...own.map((unit) => unit.id)]);
    const fixes = run.contract.units.filter((unit) => repaired.has(run.group(unit.groupId)?.repairs?.targetId ?? ''));
    const unitIds = new Set([...own, ...fixes].map((unit) => unit.id));
    const rawGroupOutput = own.map((unit) => `${unit.id} "${unit.title}": ${unit.answer?.trim() || '(no answer recorded)'}`).join('\n');
    // Keep multi-unit group-judge checks inside Jev's 32k normal-context window (e.g. 7 units × 15 KB = 105 KB
    // otherwise forces long-context mode where verdicts degrade to ~0.52 noise).
    const groupOutputCap = 54_000;
    const boundedGroupOutput = rawGroupOutput.length <= groupOutputCap || own.length === 0
      ? rawGroupOutput
      : own.map((unit) => {
        const perUnitCap = Math.max(1_800, Math.floor(groupOutputCap / own.length));
        const body = unit.answer?.trim() || '(no answer recorded)';
        return `${unit.id} "${unit.title}": ${headAndTail(body, perUnitCap)}`;
      }).join('\n\n');
    const reading = await readTarget(run, {
      scope: 'group',
      targetId: group.id,
      goal: group.goal,
      criteria: group.criteria,
      checks: group.checks,
      baseline: group.baseline,
      unitIds,
      output: boundedGroupOutput,
      summaries: own.map((unit) => ({
        id: unit.id,
        title: unit.title,
        criteria: judged(unit.criteria).map((criterion) => ({ id: criterion.id, text: criterion.text, verdict: criterion.status })),
      })),
      trigger,
    });
    if (reading === null) return;
    if (reading.passed) {
      run.control.passGroup(group.id);
      return;
    }
    await correction.groupFailed(run, group.id, finding(reading));
  }

  async function groupUnitsPassed(run: ContractRun, groupId: string): Promise<void> {
    const group = run.group(groupId);
    if (group === undefined || run.terminal) return;
    // A fix group's own check is its target's re-check; a group with no criteria has nothing to judge.
    if (group.kind === 'fix' || judged(group.criteria).length === 0) {
      run.control.passGroup(group.id);
      return;
    }
    await judgeGroup(run, group.id, 'completion');
  }

  // ── The deliverable ───────────────────────────────────────────────────────────

  async function judgeDeliverable(run: ContractRun, trigger: CheckTrigger): Promise<void> {
    const { contract } = run;
    if (run.terminal) return;
    assertNativeContractSource(contract);
    assertOwnedContractSource(contract);
    // Accepted already (a publication retry, an owner's "retry", a resume): publish again without judging.
    if (await publishAccepted(run)) return;
    if (contract.status !== 'judging') run.moveContract('judging');
    context.ownerProgress(run);
    const judgedCriteria = judged(contract.criteria);
    const answer = renderContractAnswer(contract);
    if (hasDerivedAcceptanceChecks(contract.originalSource) && judgedCriteria.length === 0) throw new Error('Goal-only repair cannot complete without judged acceptance checks');
    {
      const reading = await readTarget(run, {
        scope: 'deliverable',
        targetId: contract.id,
        goal: contract.goal,
        criteria: contract.criteria,
        checks: contract.checks,
        baseline: contract.baseline,
        unitIds: new Set(contract.units.map((unit) => unit.id)),
        output: answer,
        summaries: { reports: contract.units.filter(unit => unit.status === 'passed').map(unit => ({
          unitId: unit.id,
          fullReportAt: { storage: 'native-contract-store', contractId: contract.id, unitId: unit.id, field: 'answer' },
        })), checks: judgedCriteria.map((criterion) => ({
          criterion: criterion.id,
          servedBy: contract.units.flatMap((unit) => unit.criteria).filter((served) => served.serves.includes(criterion.id)).map((served) => ({ id: served.id, text: served.text, verdict: served.status,
            serves: [...served.serves], ...(served.contribution ? { contribution: { ...served.contribution } } : {}) })),
        })) },
        trigger,
      });
      // No decision model checked it: the owner was asked to accept it, and the answer publishes it or stops the contract.
      if (reading === null || reading.awaitingOwner === true) return;
      if (!reading.passed) {
        await correction.deliverableFailed(run, finding(reading));
        return;
      }
    }
    await commitDeliverable(run, answer);
  }

  /**
   * The latest deliverable check passed and what it accepted is still the
   * result: publish it, with no judgment request. In this process that is the
   * held source observation; after a restart it is the saved acceptance record
   * (the result's git tree id must match, and the project's gates run again,
   * since their earlier receipts belong to the process that ran them). A fix
   * round since the acceptance, or a changed result, means judging again.
   */
  async function publishAccepted(run: ContractRun): Promise<boolean> {
    const { contract } = run;
    const check = contract.checks.at(-1);
    if (check?.result !== 'pass') return false;
    const record = readAcceptance(contract);
    if (record === undefined || record.checkId !== check.id || record.fixRounds !== contract.fixRounds) return false;
    if (acceptedSources.get(run)?.checkId !== check.id) {
      const tree = contractTree(contract);
      if (workingTreeIdentity(tree) !== record.tree) return false;
      const scope = gateScope(contract);
      const source = captureGateInput(tree, undefined, scope);
      const gates = await runContractGates({ configManager: context.configManager, cwd: tree, runtimeBus: context.runtimeBus, sessionId: contract.sessionId, contractId: contract.id, targetId: contract.id, scope, project: contract.projectRoot,
        changedPaths: touchedPathsOf(contract), signal: run.abort.signal });
      if (run.terminal) return true;
      if (failedGates(gates).length > 0 || unverifiedGates(gates).length > 0) return false;
      acceptedSources.set(run, { checkId: check.id, tree, source, gates });
      run.decide('resumed', contract.id, `the accepted result (check ${check.id}) is unchanged; the gates ran again and it is published without judging again`);
    }
    try { assertAcceptedResultCurrent(run); }
    catch (error) {
      if (!(error instanceof PublicationPending)) throw error;
      acceptedSources.delete(run);
      return false;
    }
    if (contract.status !== 'judging') run.moveContract('judging');
    await commitDeliverable(run);
    return true;
  }

  function assertAcceptedResultCurrent(run: ContractRun): void {
    const check = run.contract.checks.at(-1);
    const accepted = acceptedSources.get(run);
    const scope = gateScope(run.contract);
    let current: string | undefined;
    try { if (accepted) current = captureGateInput(accepted.tree, accepted.source, scope).source; }
    catch { throw new PublicationPending('The accepted result source is unavailable; verify its current contents before publication.'); }
    if (!accepted || accepted.checkId !== check?.id || accepted.tree !== contractTree(run.contract) || accepted.source.source !== current)
      throw new PublicationPending('The result source changed after acceptance; verify its current contents before publication.');
    const gates = refreshGateResults(accepted.gates ?? check?.gates, context.configManager, new Map([[gateSourceKey(accepted.tree, scope), current!]]));
    if (failedGates(gates).length || unverifiedGates(gates).length) {
      throw new PublicationPending('Required check evidence changed after acceptance; verify the current result before publication.');
    }
  }

  async function commitDeliverable(run: ContractRun, checkedAnswer?: string): Promise<void> {
    const { contract } = run;
    if (run.terminal) return;
    assertOwnedContractSource(contract);
    assertAcceptedResultCurrent(run);
    const answer = checkedAnswer ?? renderContractAnswer(contract);
    run.moveContract('committing');
    context.ownerProgress(run);
    const commit = await commitContract(run);
    if (run.terminal) {
      recordLatePublication(run, commit);
      return;
    }
    assertOwnedContractSource(contract);
    contract.commit = commit;
    run.decide('committed', contract.id, commit.note);
    run.emit({ type: 'CONTRACT_COMMITTED', contractId: contract.id, status: commit.status, ...(commit.hash === undefined ? {} : { hash: commit.hash }), note: commit.note });
    if (commit.status === 'failed' && contract.isolation === 'worktree') {
      context.ownerProgress(run);
      const repair = publicationRepairs.get(run);
      if (repair) {
        publicationRepairs.delete(run);
        run.moveContract('judging');
        await correction.deliverableFailed(run, { unmet: [], unshown: [], gates: [], decisionIds: repair.decisionIds,
          output: JSON.stringify({ preservedAcceptedAnswer: answer, publication: commit, evidence: repair.evidence,
            remaining: 'Resolve only the observed owner/result integration or missing compatibility evidence. Preserve the original captured source, every accepted inspection/result and the newer owner edits. Do not restart the original task or repeat unchanged acceptance/publication attempts. The original result delta must apply cleanly to the current owner and the original requested behavior must still hold.' }) });
        return;
      }
      throw new PublicationPending();
    }
    publicationAssessments.delete(run);
    publicationRepairs.delete(run);
    // When the decision model could not judge some of the work, the result says which units, why, and where the work is.
    const checking = unitCheckingLines(contract).join('\n');
    const delivered = answer.length > 0 ? answer : CONTRACT_PASSED_WITHOUT_OUTPUT;
    run.control.finishPassed({ answer: checking.length > 0 ? `${delivered}\n\n${checking}` : delivered, statusLine: describeContractOutcome(contract) });
  }

  /**
   * The contract ended (cancelled, or failed by a late reading) while its
   * result was being published. Ending cannot undo what reached the owner's
   * tree, so the record says it happened instead of reading as if nothing did.
   */
  function recordLatePublication(run: ContractRun, commit: NonNullable<Contract['commit']>): void {
    if (commit.status !== 'committed' && commit.status !== 'applied') return;
    const { contract } = run;
    contract.commit = commit;
    run.decide('committed', contract.id, `${commit.note}; published before the contract ended ${contract.status}`);
    run.emit({ type: 'CONTRACT_COMMITTED', contractId: contract.id, status: commit.status, ...(commit.hash === undefined ? {} : { hash: commit.hash }), note: commit.note });
    contract.statusLine = `Contract ${contract.id} ${contract.status}${contract.error ? ` (${contract.error})` : ''} after its result was already published: ${commit.note}`;
    const owner = context.getStatus(contract.ownerAgentId);
    if (owner !== null) setAgentProgress(owner, contract.statusLine, 'operator');
  }

  async function groupsPassed(run: ContractRun): Promise<void> {
    if (run.terminal) return;
    await judgeDeliverable(run, run.contract.fixRounds > 0 ? 'fix-passed' : 'completion');
  }

  // ── The commit (6.5) ──────────────────────────────────────────────────────────

  async function commitWorktree(run: ContractRun, commitOn: boolean): Promise<NonNullable<Contract['commit']>> {
    const { contract } = run;
    const root = contract.projectRoot;
    const branch = contract.branch!;
    let publication: PublicationInputAdmission | undefined;
    // Waiting cannot give an old contract the input receipt publication needs: end it and say where the work is.
    if (contract.inputSnapshot === undefined) throw new PublicationImpossible(`its result cannot be published automatically: the contract was recorded without an input receipt; the work stays on branch ${branch}; merge it with: git merge ${branch}`);
    try {
      assertContractInputObjects(contract.inputSnapshot, contract.projectRoot);
      assertContractExecutionView(contract.inputSnapshot, contract.worktreePath!, branch);
      await assertContractInputOwner(contract.inputSnapshot, run.abort.signal);
    }
    catch (error) {
      if (!(error instanceof ContractInputOwnerChangedError))
        return { status: 'failed', note: `not applied: ${summarizeError(error)}; the work stays on branch ${branch}` };
      try {
        const admitted = await admitPublicationInput(contract, context.plannerDeps(run).readAccessFilter, run.abort.signal, evidence => judgedOrNot('contract.publication-owner', async () => {
            const site = 'contract.publication-owner', usage = emptyJudgmentUsage();
            const owner = captureJudgmentPort(site, { signal: run.abort.signal, assertCurrent: () => assertOwnedContractSource(contract) });
            try {
              const checked = await publicationOwner.run(meteredPort(nativeContractPort(contract, context.native, owner.port, run.abort.signal), usage),
                evidence as never, { site, signal: owner.signal, beforeAttempt: owner.assertCurrent });
              owner.assertCurrent();
              const accepted = Object.values(checked.readings).every(reading => reading.verdict === 'no' && reading.outcome === 'act');
              const decisionIds = checked.result.decisionId ? [checked.result.decisionId] : [];
              decideRecorded(run, 'checked', `${contract.id}.publication-owner`, `publication over newer owner changes: ${accepted ? 'compatible' : 'not yet compatible'}`,
                receiptRecord({ policy: { name: publicationOwner.name, version: publicationOwner.version }, readings: checked.readings, passed: accepted }), decisionIds);
              checked.recordAction(accepted ? 'Later owner changes preserve the original requested result; actual permissions, exact current owner/result identities and clean patch application still gate publication.'
                : 'Retain accepted work and newer owner edits; resolve the specific integration/evidence gap instead of repeating the unchanged publication.');
              if (!accepted) {
                publicationRepairs.set(run, { evidence: { originalAssessment: evidence,
                  publicationChecks: JSON.parse(JSON.stringify(checked.readings)) as JsonValue,
                  remaining: Object.entries(checked.readings).filter(([, reading]) => reading.verdict !== 'no' || reading.outcome !== 'act')
                    .map(([check, reading]) => ({ check, verdict: reading.verdict, outcome: reading.outcome,
                      required: reading.outcome !== 'act'
                        ? 'This check remains unsettled. Verify this specific compatibility question from the supplied observations or a targeted read. Do not assume a defect or repeat accepted work.'
                        : check === 'incompatible'
                        ? 'Resolve the actual incompatibility between the proposed publication, original requirements and pending answer claims.'
                        : 'Obtain the missing current-owner file evidence needed to assess the proposed publication.' })) }, decisionIds });
                return null;
              }
              publicationAssessments.set(run, { evidence, decisionIds });
              return () => { assertAcceptedResultCurrent(run); owner.assertCurrent(); };
            } finally { addJudgmentUsage(contract.judgmentUsage, usage); }
        }, () => {
          // No decision model reads whether the newer owner changes and the accepted result fit together:
          // the owner accepted the result, and the exact result delta must still apply cleanly over their changes.
          decideRecorded(run, 'checked', `${contract.id}.publication-owner`, 'publication over newer owner changes: not independently checked, no decision model is in use; the exact accepted result must still apply cleanly',
            receiptRecord({ passed: true, unchecked: 'no decision model is in use' }));
          publicationAssessments.set(run, { evidence, decisionIds: [] });
          return () => { assertAcceptedResultCurrent(run); };
        }));
        if (!admitted) return { status: 'failed', note: `not applied: later owner changes need focused integration verification; the work stays on branch ${branch}` };
        publication = admitted;
      } catch (recoveryError) {
        if (recoveryError instanceof ContractPublicationConflictError) publicationRepairs.set(run, {
          evidence: { conflictPaths: [...recoveryError.paths],
            observation: 'The native three-way publication merge found conflicting owner/result edits. No owner files, staging or history were changed. Preserve both versions and resolve only the actual integration conflict.' },
          decisionIds: [],
        });
        return { status: 'failed', note: `not applied: ${summarizeError(recoveryError)}; the work stays on branch ${branch}` };
      }
    }
    if (contract.inputSnapshot.dirty || publication) {
      try {
        const files = await applyCapturedInputDelta(contract, context.plannerDeps(run).readAccessFilter, run.abort.signal, publication,
          () => assertAcceptedResultCurrent(run));
        if (files === 0) return { status: 'skipped', note: publication
          ? 'commit skipped: the exact accepted file delta is already present; owner changes preserved'
          : 'commit skipped: the contract changed no files; owner changes preserved' };
        return { status: 'applied', note: `its ${files} changed file${files === 1 ? ' is' : 's are'} in the project, not committed, beside your own uncommitted edits, which stay as they were` };
      } catch (error) {
        if (error instanceof PublicationPending) throw error;
        const assessment = publicationAssessments.get(run);
        if (error instanceof ContractPublicationConflictError && assessment)
          publicationRepairs.set(run, { evidence: { originalAssessment: assessment.evidence, conflictPaths: [...error.paths],
            observation: 'Actual git apply --check rejected this original result delta against the current owner. No owner changes were applied. Preserve both versions and repair only this integration.' }, decisionIds: assessment.decisionIds });
        return { status: 'failed', note: `not applied: ${summarizeError(error)}; the work stays on branch ${branch}` };
      }
    }
    const changed = git(root, ['diff', '--name-only', `HEAD...${branch}`]);
    const files = changed.ok ? changed.out.split('\n').filter(Boolean) : [];
    assertAcceptedResultCurrent(run);
    if (changed.ok && files.length === 0) {
      return { status: 'skipped', note: branchAlreadyPublished(root, branch, contract.inputSnapshot.inputCommit)
        ? `commit skipped: branch ${branch} is already part of the project history; nothing is left to publish`
        : describeCommitOutcome(null, [], true) };
    }
    if (commitOn) {
      const ownerHadMerge = ownerMergeInProgress(root);
      const merged = git(root, ['merge', '--no-ff', '-m', buildContractCommitMessage(contract), branch]);
      if (!merged.ok) {
        return { status: 'failed', note: `commit failed: ${merged.err || 'git merge did not complete'}; ${abortFailedMerge(root, ownerHadMerge)}; the work stays on branch ${branch}` };
      }
      const head = git(root, ['rev-parse', 'HEAD']).out;
      return { status: 'committed', hash: head, note: describeCommitOutcome(head, [], false) };
    }
    const ownerHadMerge = ownerMergeInProgress(root);
    const squashed = git(root, ['merge', '--squash', branch]);
    if (!squashed.ok) {
      return { status: 'failed', note: `apply failed: ${squashed.err || 'git merge --squash did not complete'}; ${abortFailedMerge(root, ownerHadMerge)}; the work stays on branch ${branch}` };
    }
    // Unstage exactly what the squash staged: the work is left as uncommitted changes.
    git(root, ['reset', '-q', '--', ...files]);
    return { status: 'applied', note: `applied ${files.length} file${files.length === 1 ? '' : 's'} as uncommitted changes` };
  }

  async function commitShared(run: ContractRun, scope: 'scoped' | 'all'): Promise<NonNullable<Contract['commit']>> {
    const { contract } = run;
    const root = contract.projectRoot;
    const worktree = new AgentWorktree(root);
    const message = buildContractCommitMessage(contract);
    if (scope === 'all') {
      const result = await worktree.commitWorkingTree(message, undefined, () => assertAcceptedResultCurrent(run));
      return result.hash === null
        ? { status: 'skipped', note: describeCommitOutcome(null, result.skippedIgnored, false) }
        : { status: 'committed', hash: result.hash, note: describeCommitOutcome(result.hash, result.skippedIgnored, false) };
    }
    const touched = [...new Set(contract.units.flatMap((unit) => unit.touchedPaths))];
    if (!contract.baseline) return { status: 'skipped', note: 'Scoped commit withheld: no original Git baseline was captured; preserve existing owner edits' };
    const { included, uncertain } = await partitionBaselinePaths(root, touched, contract.baseline);
    if (uncertain.length) return { status: 'skipped', note: 'Scoped commit withheld: original dirty owner edits could not be verified; preserve them and inspect or re-establish the original work baseline' };
    if (included.length === 0) return { status: 'skipped', note: describeCommitOutcome(null, [], true) };
    const baseline = contract.baseline;
    const result = await worktree.commitWorkingTree(message, [...included], () => { assertBaselineExecutionRootCurrent(root, baseline); assertAcceptedResultCurrent(run); });
    return result.hash === null
      ? { status: 'skipped', note: describeCommitOutcome(null, result.skippedIgnored, false) }
      : { status: 'committed', hash: result.hash, note: describeCommitOutcome(result.hash, result.skippedIgnored, false) };
  }

  /** Publish worktree results or optionally commit files already in the owner tree.
   * Only an optional shared-tree Git commit failure may remain a warning. */
  async function commitContract(run: ContractRun): Promise<NonNullable<Contract['commit']>> {
    const { contract } = run;
    if (!GitService.isGitRepo(contract.projectRoot)) return { status: 'skipped', note: 'commit skipped: not a git repository' };
    const settings = config();
    const commitOn = settings.autoCommit && settings.commitScope !== 'off';
    try {
      if (contract.isolation === 'worktree' && contract.branch !== undefined && contract.worktreePath !== undefined) {
        const outcome = await commitWorktree(run, commitOn);
        if (outcome.status === 'committed' || outcome.status === 'applied' || outcome.status === 'skipped') {
          // The branch's work reached the project's tree: the contract worktree goes.
          await new IsolatedWorktree(contract.projectRoot, contract.worktreePath, contract.branch, contract.baseBranch ?? 'main').evict()
            .then(({ keptIgnoredDir, droppedIgnored }) => {
              if (keptIgnoredDir) logger.info('contract runner: ignored files in the contract worktree were kept outside the repository history', { contractId: contract.id, keptIn: keptIgnoredDir });
              if (droppedIgnored.length > 0) logger.warn('contract runner: ignored files in the contract worktree were too large to keep and were removed with it', { contractId: contract.id, dropped: droppedIgnored });
            })
            .catch((error: unknown) => logger.warn('contract runner: the contract worktree was not removed', { contractId: contract.id, error: summarizeError(error) }));
          // Its branch goes once its commits are in the project's own branch; otherwise it is kept, and the line says which.
          return { ...outcome, note: `${outcome.note}; ${settlePublishedBranch(contract.projectRoot, contract.branch, contract.id, outcome.status !== 'skipped')}` };
        }
        return outcome;
      }
      if (!commitOn) return { status: 'skipped', note: 'commit off: the changes are left in the working tree' };
      return await commitShared(run, settings.commitScope === 'all' ? 'all' : 'scoped');
    } catch (error) {
      if (error instanceof PublicationPending || error instanceof PublicationImpossible) throw error;
      const where = contract.branch === undefined ? 'the changes are left in the working tree' : `the work stays on branch ${contract.branch}`;
      return { status: 'failed', note: `commit failed: ${summarizeError(error)}; ${where}` };
    }
  }

  return {
    // Failure reasons a person reads about the work: its steps and its result, never "group g1" or "the deliverable".
    groupUnitsPassed: (run, groupId) => verify(run, groupId, `the steps "${run.group(groupId)?.title || groupId}" could not be checked`, () => groupUnitsPassed(run, groupId)),
    groupsPassed: (run) => verify(run, run.id, 'its result could not be checked', () => groupsPassed(run)),
    judgeGroup: (run, groupId, trigger) => verify(run, groupId, `the steps "${run.group(groupId)?.title || groupId}" could not be checked`, () => judgeGroup(run, groupId, trigger)),
    judgeDeliverable: (run, trigger) => verify(run, run.id, 'its result could not be checked', () => judgeDeliverable(run, trigger)),
    commitDeliverable: (run) => verify(run, run.id, 'its result could not be put in the project', () => judgeDeliverable(run, 'resume')),
  };
}

