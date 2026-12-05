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
import { spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { logger } from '../utils/logger.js';
import { renderContractAnswer } from './answer.js';
import type { Correction } from './correction.js';
import { headAndTail } from './evidence.js';
import { assertNativeContractSource } from './native-source.js';
import { assertOwnedContractSource, hasDerivedAcceptanceChecks } from './owned-source.js';
import { failureFromError, isAbortError, type ContractRun } from './run-context.js';
import type { StepContext } from './steps.js';
import type { CheckTrigger } from './types.js';
import { createPublicationCoordinator } from './completion-publication.js';
import {
  COMPLETION_SITES,
  PublicationPending,
  buildContractCommitMessage,
  contractTree,
  gateScope,
  judged,
  touchedPathsOf,
  type AcceptedSource,
  type TargetReading,
} from './completion-shared.js';
import { readTarget } from './completion-target-check.js';

export { COMPLETION_SITES, buildContractCommitMessage, contractTree, gateScope, touchedPathsOf };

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
  invalidateKeptBranchCache(root, branch);
  if (removed.ok) return `${landed}its own branch was removed`;
  logger.warn('contract runner: a published work\'s branch was not removed', { contractId, branch, error: removed.err });
  return `${landed}its own branch ${branch} could not be removed`;
}

/** A finished or stopped work's own branch whose commits are not in the project's branch: its name and that branch's. */
export interface KeptBranch { readonly branch: string; readonly into: string }

/** Short TTL cache for `readKeptBranch` / `branchPresent` so `work.list` does not synchronously fork `git` for every historical ended contract on every SSE event. */
const KEPT_BRANCH_CACHE_TTL_MS = 20_000;
const KEPT_BRANCH_CACHE_MAX = 500;
const keptBranchCache = new Map<string, { readonly at: number; readonly value: KeptBranch | null }>();
const branchPresentCache = new Map<string, { readonly at: number; readonly value: boolean }>();

function branchCacheKey(root: string, branch: string): string {
  return `${root}\u0000${branch}`;
}

function trimBranchCache<T>(cache: Map<string, T>): void {
  while (cache.size > KEPT_BRANCH_CACHE_MAX) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
}

/** Drop cached kept-branch / branch-presence entries (for one branch, one repo, or all). */
export function invalidateKeptBranchCache(root?: string, branch?: string): void {
  if (root === undefined) {
    keptBranchCache.clear();
    branchPresentCache.clear();
    return;
  }
  if (branch !== undefined) {
    const key = branchCacheKey(root, branch);
    keptBranchCache.delete(key);
    branchPresentCache.delete(key);
    return;
  }
  const prefix = `${root}\u0000`;
  for (const key of keptBranchCache.keys()) if (key.startsWith(prefix)) keptBranchCache.delete(key);
  for (const key of branchPresentCache.keys()) if (key.startsWith(prefix)) branchPresentCache.delete(key);
}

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

function readKeptBranchUncached(root: string, branch: string): KeptBranch | null {
  const into = currentBranch(root);
  const tip = git(root, ['rev-parse', '--verify', '--quiet', `${branch}^{commit}`]);
  if (into === undefined || !tip.ok || git(root, ['merge-base', '--is-ancestor', tip.out, 'HEAD']).ok) return null;
  return { branch, into };
}

/**
 * Whether an ended work's own branch is still there with commits the project's branch lacks: what Work offers to merge
 * or discard. Null when the branch is gone or already in the project's branch, or HEAD names no branch.
 * Cached briefly per `(root, branch)` so frequent `work.list` reads do not starve the daemon event loop.
 */
export function readKeptBranch(root: string, branch: string | undefined): KeptBranch | null {
  if (!branch) return null;
  const now = Date.now();
  const key = branchCacheKey(root, branch);
  const cached = keptBranchCache.get(key);
  if (cached !== undefined && now - cached.at < KEPT_BRANCH_CACHE_TTL_MS) return cached.value;
  const value = readKeptBranchUncached(root, branch);
  keptBranchCache.delete(key);
  keptBranchCache.set(key, { at: now, value });
  trimBranchCache(keptBranchCache);
  return value;
}

/** Why a kept branch was left as it is, said to the person (the refusal's reason, then what to do). */
export class KeptBranchRefusal extends Error {
  constructor(message: string, readonly next: string) { super(message); this.name = 'KeptBranchRefusal'; }
}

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
  invalidateKeptBranchCache(root, branch);
  const kept = readKeptBranchUncached(root, branch);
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
  invalidateKeptBranchCache(root);
  return { into: kept.into, commit };
}

/**
 * Throws an ended work's kept changes away: its branch, its own folder, and the files it left applied as uncommitted
 * changes in the project that are unchanged since (set back to the project's branch). A file changed since is the
 * owner's and stays; it is named. Decided by the permission manager under the owner's mode: it cannot be undone.
 */
export function discardKeptBranch(root: string, branch: string, inputCommit?: string): { readonly left: readonly string[] } {
  invalidateKeptBranchCache(root, branch);
  if (readKeptBranchUncached(root, branch) === null) throw new KeptBranchRefusal(`its branch ${branch} is not there any more, or its changes are already in the project`, 'Read Work again.');
  const { base } = workBase(root, branch, inputCommit);
  const onDisk = workFilesOnDisk(root, branch, base);
  unapply(root, onDisk.applied);
  removeBranchAndTree(root, branch, true);
  invalidateKeptBranchCache(root, branch);
  return { left: onDisk.changedSince };
}

/** Whether the project still has this branch (briefly cached to avoid blocking `work.list`). */
export function branchPresent(root: string, branch: string): boolean {
  const now = Date.now();
  const key = branchCacheKey(root, branch);
  const cached = branchPresentCache.get(key);
  if (cached !== undefined && now - cached.at < KEPT_BRANCH_CACHE_TTL_MS) return cached.value;
  const value = git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).ok;
  branchPresentCache.delete(key);
  branchPresentCache.set(key, { at: now, value });
  trimBranchCache(branchPresentCache);
  return value;
}

/**
 * Throws away the other side of a conflict a stopped or failed work kept on a branch of its own: its branch and the
 * folder that holds it. Discarded with the work's own branch ("discard it"), so nothing of the work is left on disk.
 * False when that branch is not there any more.
 */
export function discardConflictBranch(root: string, branch: string): boolean {
  invalidateKeptBranchCache(root, branch);
  if (!git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).ok) return false;
  removeBranchAndTree(root, branch, true);
  invalidateKeptBranchCache(root, branch);
  return true;
}

export function createCompletion(context: StepContext, correction: Pick<Correction, 'groupFailed' | 'deliverableFailed' | 'publicationPaused' | 'ownerAcceptance'>): Completion {
  const pendingVerifications = new WeakMap<ContractRun, Map<string, Promise<void>>>();
  // The in-process form of the acceptance record: the exact source observation, and the
  // gates re-run when the acceptance was restored after a restart.
  const acceptedSources = new WeakMap<ContractRun, AcceptedSource>();
  const targetCheckDeps = { context, correction, acceptedSources };
  const publication = createPublicationCoordinator(context, correction, acceptedSources, {
    git,
    ownerMergeInProgress,
    abortFailedMerge,
    branchAlreadyPublished,
    settlePublishedBranch,
  });

  function clearLivePhase(run: ContractRun): void {
    if (context.setLivePhase) context.setLivePhase(run, undefined);
    else run.contract.planningPhase = undefined;
  }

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
            clearLivePhase(run);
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
          clearLivePhase(run);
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
    const reading = await readTarget(targetCheckDeps, run, {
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
    if (reading === null) {
      clearLivePhase(run);
      return;
    }
    if (reading.passed) {
      clearLivePhase(run);
      run.control.passGroup(group.id);
      return;
    }
    clearLivePhase(run);
    await correction.groupFailed(run, group.id, finding(reading));
  }

  async function groupUnitsPassed(run: ContractRun, groupId: string): Promise<void> {
    const group = run.group(groupId);
    if (group === undefined || run.terminal) return;
    // A fix group's own check is its target's re-check; a group with no criteria has nothing to judge.
    if (group.kind === 'fix' || judged(group.criteria).length === 0) {
      clearLivePhase(run);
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
    if (await publication.publishAccepted(run)) return;
    if (contract.status !== 'judging') run.moveContract('judging');
    context.ownerProgress(run);
    const judgedCriteria = judged(contract.criteria);
    const answer = renderContractAnswer(contract);
    if (hasDerivedAcceptanceChecks(contract.originalSource) && judgedCriteria.length === 0) throw new Error('Goal-only repair cannot complete without judged acceptance checks');
    {
      const reading = await readTarget(targetCheckDeps, run, {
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
      if (reading === null || reading.awaitingOwner === true) {
        clearLivePhase(run);
        return;
      }
      if (!reading.passed) {
        clearLivePhase(run);
        await correction.deliverableFailed(run, finding(reading));
        return;
      }
    }
    await publication.commitDeliverable(run, answer);
  }

  async function groupsPassed(run: ContractRun): Promise<void> {
    if (run.terminal) return;
    await judgeDeliverable(run, run.contract.fixRounds > 0 ? 'fix-passed' : 'completion');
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
