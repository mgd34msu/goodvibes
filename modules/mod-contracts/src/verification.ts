/** What becomes of an attempt when its turn has ended, and when it is taken. */
import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { firstChars } from '@goodvibes/contracts';
import { settleContract } from './budget.ts';
import { ENDED_WITH_ERROR, STOPPED_EARLY } from './refusal.ts';
import { MAX_PROOF_PATHS, verifyWorkspaceArtifacts, type WorkspaceArtifactProof } from './evidence.ts';
import {
  attemptWorkFolder,
  autoCommitContractWorktree,
  canonicalizeExistingDir,
  findLinkLeadingOut,
  findSubmoduleCommitOnlyHere,
  hashableChangedFiles,
  inspectGitWorktreeState,
  isSafeGitBranchName,
  isValidGitCommitSha,
  verifyGitHeadArtifacts,
} from './git-helpers.ts';
import { CHECK_AFTER, useOf, type JudgeWork, type Verdict } from './judge.ts';
import { deliverableOf, type JudgedDeliverable } from './judge-input.ts';
import type { NoAnswer } from './missing-verdict.ts';
import {
  hasFailed,
  isFixRoundBudgetExhausted,
  isPastFixing,
  isSound,
  isTerminalContractStatus,
  MAX_PENDING_LAUNCH_BUFFERS,
  type AttemptPatch,
  type BufferedPostTurn,
  type ContractAttemptRecord,
  type ContractPostTurnInput,
  type ContractVerificationSnapshot,
  type ContractWorktreeDiff,
  type ContractWorktreeProvisioner,
  type ContractWorktreeVerification,
  type PickWinnerResult,
  type WorkContractRecord,
} from './types.ts';
import {
  BRANCH_NOT_KNOWN,
  CANCELLED,
  CHANGED_AFTER_CHECK,
  CHANGED_AND_AT_WORK,
  CHANGED_MEANWHILE,
  COMPLETED,
  gitFailed,
  MERGED_NOT_COMPLETED,
  NO_COMMIT,
  NO_REPOSITORY,
  noRoundLeft,
  noSuchContract,
  NOT_COMMITTED,
  notTaken,
  onOtherBranch,
  PROJECT_GONE,
  SWITCHED_OFF,
  WORKTREES_OFF,
} from './contract-messages.ts';

const ANOTHER_PICKED = 'Stopped, because another attempt was picked.';

const textOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export interface ContractVerificationHost {
  readonly db: Database;
  readonly worktreeProvisioner: ContractWorktreeProvisioner | undefined;
  readonly resolveProjectPath: ((projectId: string) => string | undefined) | undefined;
  /** The contracts of which an attempt is being taken, each with what settles once that has ended. */
  readonly inFlightWinnerPicks: Map<string, Promise<void>>;
  readonly pendingPostTurns: Map<string, BufferedPostTurn>;
  getGeneration(): number;
  getContract(contractId: string): WorkContractRecord | null;
  allAttempts(contractId: string): readonly ContractAttemptRecord[];
  getAttempt(attemptId: string): ContractAttemptRecord | null;
  getAttemptBySession(sessionId: string): ContractAttemptRecord | null;
  updateAttempt(attemptId: string, patch: AttemptPatch): boolean;
  /** Has the decision model judge some work. Not there without the module around it. */
  readonly judge: JudgeWork | undefined;
  /** Writes down what the decision model said about an attempt. */
  keepVerdict(contract: WorkContractRecord, attemptId: string, verdict: Verdict, deliverable: JudgedDeliverable): void;
  /** Says in its chat that the result of an attempt was refused, if it was. */
  tellRefused(attempt: ContractAttemptRecord | null): void;
  /** Says something in a chat that the user has to know. */
  tell(sessionId: string, note: string): void;
  isExpectedLaunchSession(sessionId: string, now?: number): boolean;
  isOsContainmentRequired(): boolean;
  getAttemptEpoch(attemptId: string): number;
  bumpAttemptEpoch(attemptId: string): number;
  captureContractVerificationSnapshot(contractId: string): ContractVerificationSnapshot | null;
  matchesContractVerificationSnapshot(contractId: string, snapshot: ContractVerificationSnapshot): boolean;
  enqueueAttemptWork<T>(attemptId: string, fn: () => Promise<T>): Promise<T>;
  isSessionAtWork(sessionId: string | undefined): boolean;
  /** Begins to check an attempt once more, unless it is at work: then it is checked at its end, and this is false. */
  checkAgain(attempt: ContractAttemptRecord): boolean;
  failAttemptAndConsumeFixRound(
    contractId: string,
    attemptId: string,
    patch?: {
      readonly failureReason?: string | undefined;
      readonly summary?: string | undefined;
      readonly answer?: string | undefined;
      readonly diffStat?: string | undefined;
      readonly unifiedDiff?: string | undefined;
      readonly usesNoRound?: boolean | undefined;
    },
    guards?: {
      readonly expectedContractSnapshot?: ContractVerificationSnapshot | undefined;
      readonly expectedAttemptEpoch?: number | undefined;
    },
  ): ContractAttemptRecord | null;
  /** Ends the attempts of a contract that are still at work, except this one. */
  stopAttempts(contractId: string, why: string, exceptAttemptId?: string): Promise<void>;
  resolveAuthoritativeProjectPath(projectId: string, suppliedProjectPath?: string): string | undefined;
}

/**
 * Whether the worktree of an attempt is the one GoodVibes made for it, on its branch, with everything committed, and the
 * commit it stands at.
 */
async function verifyManagedWorktreeState(
  host: ContractVerificationHost,
  input: {
    readonly projectId: string;
    readonly attempt: ContractAttemptRecord;
    readonly provisioner: ContractWorktreeProvisioner;
    readonly projectPath: string;
  },
): Promise<
  | { readonly ok: true; readonly safeWorktreePath: string; readonly headSha: string }
  | { readonly ok: false; readonly reason: string }
> {
  const { attempt, provisioner } = input;
  if (!attempt.worktreePath || !attempt.branchName || !isSafeGitBranchName(attempt.branchName)) {
    return { ok: false, reason: BRANCH_NOT_KNOWN };
  }
  let safeWorktreePath: string;
  try {
    safeWorktreePath = canonicalizeExistingDir(attempt.worktreePath, 'Contract attempt worktree');
  } catch (err) {
    return { ok: false, reason: textOf(err) };
  }
  let managedHeadSha: string | undefined;
  let projectPath: string | undefined = input.projectPath;
  if (provisioner.verifyWorktree) {
    let verified: ContractWorktreeVerification;
    try {
      projectPath = host.resolveAuthoritativeProjectPath(input.projectId, input.projectPath);
      if (!projectPath) return { ok: false, reason: PROJECT_GONE };
      verified = await provisioner.verifyWorktree({ projectPath, worktreePath: safeWorktreePath, branchName: attempt.branchName });
    } catch (err) {
      return { ok: false, reason: textOf(err) };
    }
    if (!verified.valid || verified.branch !== attempt.branchName) {
      return {
        ok: false,
        reason: verified.reason ?? (
          verified.branch && verified.branch !== attempt.branchName ? onOtherBranch(attempt.branchName, verified.branch) : NO_REPOSITORY
        ),
      };
    }
    if (verified.clean === false) return { ok: false, reason: verified.reason ?? NOT_COMMITTED };
    if (verified.headSha !== undefined) {
      if (!isValidGitCommitSha(verified.headSha)) return { ok: false, reason: NO_COMMIT };
      managedHeadSha = verified.headSha.trim();
    }
  }

  const state = await inspectGitWorktreeState(safeWorktreePath, host.isOsContainmentRequired(), projectPath);
  if (!state.isGitRepo) return { ok: false, reason: state.reason ?? NO_REPOSITORY };
  if (!state.clean) return { ok: false, reason: state.reason ?? NOT_COMMITTED };
  if (!state.headSha) return { ok: false, reason: state.reason ?? NO_COMMIT };
  if (state.branch !== attempt.branchName) return { ok: false, reason: onOtherBranch(attempt.branchName, state.branch) };
  if (managedHeadSha && managedHeadSha !== state.headSha) return { ok: false, reason: CHANGED_MEANWHILE };
  return { ok: true, safeWorktreePath, headSha: state.headSha };
}

/** What an attempt made, as far as it was looked at, and what is wrong with it, if anything is. */
interface FoundWork {
  readonly wrong?: string | undefined;
  readonly diff?: Pick<ContractWorktreeDiff, 'diffStat' | 'unifiedDiff'> | undefined;
  readonly headSha?: string | undefined;
  readonly proof?: WorkspaceArtifactProof | undefined;
  /** The folder the files of the proof are in. */
  readonly folder?: string | undefined;
}

const wrongWith = ({ verified, reason, failureCode }: WorkspaceArtifactProof): string | undefined =>
  (verified ? undefined : reason ?? failureCode ?? CHANGED_MEANWHILE);

/** Looks at the files an attempt was to make and, with a worktree, at its commit and all it changed. */
async function lookAtWork(
  host: ContractVerificationHost,
  attempt: ContractAttemptRecord,
  { projectId, expectedArtifacts }: WorkContractRecord,
  projectPath: string | undefined,
): Promise<FoundWork> {
  const { worktreePath, branchName, projectFolder } = attempt;
  if (worktreePath === undefined && branchName === undefined) {
    if (expectedArtifacts.length === 0) return {};
    if (!projectPath) return { wrong: PROJECT_GONE };
    const proof = await verifyWorkspaceArtifacts(projectPath, expectedArtifacts);
    return { wrong: wrongWith(proof), proof, folder: projectPath };
  }
  if (!worktreePath || !branchName || !isSafeGitBranchName(branchName)) return { wrong: BRANCH_NOT_KNOWN };
  if (!projectPath) return { wrong: PROJECT_GONE };
  const provisioner = host.worktreeProvisioner;
  if (!provisioner) return { wrong: WORKTREES_OFF };
  const requireContainment = host.isOsContainmentRequired();
  const worktree = canonicalizeExistingDir(worktreePath, 'Contract attempt worktree');
  // What the agent did not commit itself is part of its work too.
  const committed = await autoCommitContractWorktree(worktree, branchName, `Contract attempt ${attempt.id}: ${attempt.label}`, requireContainment, projectPath);
  if (!committed.ok) return { wrong: committed.reason };
  const state = await verifyManagedWorktreeState(host, { projectId, attempt, provisioner, projectPath });
  if (!state.ok) return { wrong: state.reason };
  const { headSha } = state;
  let diff: ContractWorktreeDiff;
  try {
    diff = await provisioner.diffWorktree({ projectPath, worktreePath: worktree, branchName });
  } catch (err) {
    return { wrong: gitFailed('compare its worktree', textOf(err)) };
  }
  if (diff.clean === false) return { wrong: NOT_COMMITTED, diff };
  if (diff.headSha !== undefined) {
    if (!isValidGitCommitSha(diff.headSha)) return { wrong: NO_COMMIT, diff };
    if (diff.headSha.trim() !== headSha) return { wrong: CHANGED_MEANWHILE, diff };
  }
  const changed = diff.touchedPaths ?? [];
  const linkLeadingOut = findLinkLeadingOut(worktree, changed);
  if (linkLeadingOut !== undefined) return { wrong: `It made a link that leads out of the project: ${linkLeadingOut}`, diff };
  const submodule = await findSubmoduleCommitOnlyHere(worktree, changed, requireContainment);
  if (submodule !== undefined) return { wrong: `The commit in the submodule "${submodule}" is only in this worktree and was not pushed.`, diff };
  if (changed.length === 0 && expectedArtifacts.length === 0) return { wrong: 'It changed nothing.', diff };

  const files = hashableChangedFiles(worktree, changed, MAX_PROOF_PATHS - expectedArtifacts.length);
  // A commit counts without a single file to hash, as when it only deletes files.
  const proof: WorkspaceArtifactProof = expectedArtifacts.length === 0 && files.length === 0
    ? { verified: true, artifacts: [] }
    : await verifyGitHeadArtifacts(worktree, headSha, expectedArtifacts, requireContainment, projectFolder, files);
  const after = await inspectGitWorktreeState(worktree, requireContainment, projectPath);
  if (!after.isGitRepo || !after.clean || after.headSha !== headSha || after.branch !== branchName) {
    return { wrong: after.reason ?? CHANGED_MEANWHILE, diff };
  }
  return { wrong: wrongWith(proof), diff, headSha, proof, folder: attemptWorkFolder(worktree, projectFolder) };
}

function insertProof(db: Database, { id, contractId }: ContractAttemptRecord, proof: WorkspaceArtifactProof, folder: string, headSha: string | undefined): void {
  db.query(`
    INSERT INTO mod_contract_proofs (
      id, contract_id, attempt_id, workspace_root, verified_head_sha, artifacts_json, decision_ids_json, verified, failure_code, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?, ?)
  `).run(
    `prf_${randomUUID().slice(0, 10)}`,
    contractId,
    id,
    folder,
    proof.verified ? headSha ?? null : null,
    JSON.stringify(proof.artifacts),
    proof.verified ? 1 : 0,
    proof.failureCode ?? null,
    Date.now(),
  );
}

/** What the decision model says about the criteria. Nothing when none is set, and why when the one that is set gives no answer. */
async function judgeAttempt(
  host: ContractVerificationHost,
  attemptId: string,
  { criteria, stakes }: WorkContractRecord,
  diff: FoundWork['diff'],
): Promise<{ readonly deliverable?: JudgedDeliverable; readonly verdict?: Verdict; readonly error?: string }> {
  const attempt = host.getAttempt(attemptId);
  if (!attempt || !host.judge || criteria.length === 0) return {};
  const deliverable = deliverableOf({ ...attempt, diffStat: diff?.diffStat, unifiedDiff: diff?.unifiedDiff });
  const said = await host.judge({ criteria, stakes, deliverable }).catch((err: unknown): NoAnswer => ({ why: textOf(err), modelFailed: true }));
  if ('why' in said) return said.modelFailed ? { error: said.why } : {};
  return { deliverable, verdict: said };
}

/** Checks what an attempt made, and writes down that it passed, or that it failed and why. Null when something else came first. */
async function checkAttempt(
  host: ContractVerificationHost,
  attempt: ContractAttemptRecord,
  contract: WorkContractRecord,
  said: Pick<AttemptPatch, 'summary' | 'answer'>,
  projectPath: string | undefined,
  usesRound: boolean,
): Promise<ContractAttemptRecord | null> {
  const generation = host.getGeneration();
  const snapshot = host.captureContractVerificationSnapshot(attempt.contractId);
  if (!snapshot) return null;
  const epoch = host.bumpAttemptEpoch(attempt.id);
  const isCurrent = (): boolean => {
    if (host.getGeneration() !== generation || host.getAttemptEpoch(attempt.id) !== epoch) return false;
    const now = host.getContract(attempt.contractId);
    return now !== null && !isTerminalContractStatus(now.status) && host.matchesContractVerificationSnapshot(attempt.contractId, snapshot);
  };
  // One that had passed can't be taken while what it made since is checked.
  host.updateAttempt(attempt.id, { ...said, verificationStatus: 'pending' });

  return host.enqueueAttemptWork(attempt.id, async (): Promise<ContractAttemptRecord | null> => {
    if (!isCurrent()) return null;
    const { wrong, diff, headSha, proof, folder } = await lookAtWork(host, attempt, contract, projectPath)
      .catch((err: unknown): FoundWork => ({ wrong: textOf(err) }));
    if (!isCurrent()) return null;
    const { deliverable, verdict, error } = wrong === undefined ? await judgeAttempt(host, attempt.id, contract, diff) : {};
    if (!isCurrent()) {
      verdict?.note('stale-attempt');
      return null;
    }
    const isWritten = host.db.transaction(() => {
      if (!isCurrent()) return false;
      if (proof && folder !== undefined) insertProof(host.db, attempt, proof, folder, headSha);
      if (wrong !== undefined) return true;
      // The commit that was checked is kept for one that doesn't meet the criteria too: the user may take it all the same.
      host.db.query(`
        UPDATE mod_contract_attempts
        SET verification_status = ?, verified_head_sha = ?, failure_reason = ?, criteria_check = ?, criteria_error = ?,
            diff_stat = COALESCE(?, diff_stat), unified_diff = COALESCE(?, unified_diff)
        WHERE id = ?
      `).run(
        verdict?.against === undefined ? 'passed' : 'failed',
        headSha ?? null,
        verdict?.against ?? null,
        contract.criteria.length === 0 ? 'met' : verdict ? CHECK_AFTER[verdict.checkResult] : null,
        error ?? null,
        diff?.diffStat ?? null,
        diff?.unifiedDiff ?? null,
        attempt.id,
      );
      if (verdict && deliverable) host.keepVerdict(contract, attempt.id, verdict, deliverable);
      settleContract(host.db, attempt.contractId, verdict?.against === undefined ? 'passed' : usesRound ? 'failed' : undefined);
      host.bumpAttemptEpoch(attempt.id);
      return true;
    }).immediate();
    if (!isWritten) return null;
    if (wrong === undefined) {
      verdict?.note(useOf(verdict));
      const checked = host.getAttempt(attempt.id);
      host.tellRefused(checked);
      if (error !== undefined && attempt.sessionId !== undefined) host.tell(attempt.sessionId, `The result of this attempt was not judged by the criteria: ${error}`);
      return checked;
    }
    return host.failAttemptAndConsumeFixRound(
      attempt.contractId,
      attempt.id,
      { failureReason: wrong, diffStat: diff?.diffStat, unifiedDiff: diff?.unifiedDiff, usesNoRound: !usesRound },
      { expectedContractSnapshot: snapshot, expectedAttemptEpoch: epoch },
    );
  });
}

/** The turn of an attempt ended: what it made is checked, or it failed because it did not come to its end. */
export async function onPostTurnImpl(host: ContractVerificationHost, input: ContractPostTurnInput): Promise<ContractAttemptRecord | null> {
  const attempt = host.getAttemptBySession(input.sessionId);
  if (!attempt) {
    // Only buffer early post-turn payloads for explicitly expected or active contract launches
    // so non-contract daemon turns are never stored in memory or replayed onto unrelated attempts.
    const now = Date.now();
    if (!host.isExpectedLaunchSession(input.sessionId, now)) return null;
    host.pendingPostTurns.delete(input.sessionId);
    host.pendingPostTurns.set(input.sessionId, { input, bufferedAt: now });
    while (host.pendingPostTurns.size > MAX_PENDING_LAUNCH_BUFFERS) {
      const oldest = host.pendingPostTurns.keys().next().value;
      if (oldest === undefined) break;
      host.pendingPostTurns.delete(oldest);
    }
    return null;
  }

  const contract = host.getContract(attempt.contractId);
  if (!contract || isTerminalContractStatus(contract.status) || isPastFixing(contract, attempt)) return null;

  if (input.status === 'paused') {
    host.bumpAttemptEpoch(attempt.id);
    host.updateAttempt(attempt.id, { verificationStatus: 'pending' });
    return host.getAttempt(attempt.id);
  }
  const summary = firstChars(input.content, 600) || `Turn ${input.status}`;
  if (input.status !== 'completed') {
    // What is being checked of this attempt is no longer all it did.
    host.bumpAttemptEpoch(attempt.id);
    return host.failAttemptAndConsumeFixRound(attempt.contractId, attempt.id, {
      failureReason: input.status === 'failed' ? ENDED_WITH_ERROR : STOPPED_EARLY,
      summary,
      answer: input.content,
      // The user stopped it.
      usesNoRound: input.status === 'cancelled',
    });
  }
  const projectPath = host.resolveProjectPath ? host.resolveProjectPath(contract.projectId) : input.projectPath;
  return checkAttempt(host, attempt, contract, { summary, answer: input.content }, projectPath, true);
}

/** Checks once more what an attempt made, when it is measured by other criteria now or went on since. That uses up no round. */
export async function checkAgainImpl(host: ContractVerificationHost, attemptId: string): Promise<ContractAttemptRecord | null> {
  const attempt = host.getAttempt(attemptId);
  const contract = attempt && host.getContract(attempt.contractId);
  if (!contract || isTerminalContractStatus(contract.status)) return null;
  return checkAttempt(host, attempt, contract, {}, host.resolveProjectPath?.(contract.projectId), false);
}

/** Why an attempt can't be taken, as far as its last check says. */
function whyNotTaken({ status, fixRounds, maxFixRounds, expectedArtifacts }: WorkContractRecord, attempt: ContractAttemptRecord): string | undefined {
  if (isSound(attempt)) return undefined;
  if (isFixRoundBudgetExhausted(status, fixRounds, maxFixRounds)) return noRoundLeft(fixRounds, maxFixRounds);
  if (hasFailed(attempt)) return 'This attempt failed its check, so it can\'t be taken.';
  const isChecked = expectedArtifacts.length > 0 || attempt.worktreePath !== undefined || attempt.branchName !== undefined;
  return isChecked ? 'This attempt hasn\'t passed its check yet, so it can\'t be taken.' : undefined;
}

/** Marks an attempt as the one that was taken and its contract as completed. False when it can't be taken any more. */
function completeWith(host: ContractVerificationHost, contractId: string, attemptId: string, decisionId?: string): boolean {
  return host.db.transaction(() => {
    const contract = host.getContract(contractId);
    const target = host.getAttempt(attemptId);
    if (!contract || isTerminalContractStatus(contract.status) || target?.contractId !== contractId || whyNotTaken(contract, target) !== undefined) return false;
    host.db.query('UPDATE mod_contract_attempts SET winner = 0 WHERE contract_id = ?').run(contractId);
    host.db.query('UPDATE mod_contract_attempts SET winner = 1, decision_id = COALESCE(?, decision_id) WHERE id = ?')
      .run(decisionId ?? null, attemptId);
    host.db.query("UPDATE mod_contracts SET status = 'completed', updated_at = ? WHERE id = ?").run(Date.now(), contractId);
    return true;
  }).immediate();
}

/** Removes the worktrees of a contract that is over, with their branches, except what would take files along that are in no commit, or the folder from a chat at work. */
async function removeWorktreesOf(
  host: ContractVerificationHost,
  contractId: string,
  takenId: string,
  provisioner: ContractWorktreeProvisioner,
  projectPath: string,
): Promise<Pick<PickWinnerResult, 'cleanedWorktrees' | 'keptWorktrees'>> {
  const cleanedWorktrees: string[] = [];
  const keptWorktrees: string[] = [];
  for (const { id, label, sessionId, worktreePath, branchName } of host.allAttempts(contractId)) {
    if (!worktreePath || !branchName || !existsSync(worktreePath)) continue;
    const isLeft = (why: string): void => { keptWorktrees.push(`"${label}": ${why.replace(/[^.!?]$/, '$&.')}`); };
    if (host.isSessionAtWork(sessionId)) {
      isLeft(`It is still at work, so its worktree stays: ${worktreePath}`);
      continue;
    }
    try {
      const folder = canonicalizeExistingDir(worktreePath, 'Contract attempt worktree');
      const found = await provisioner.verifyWorktree?.({ projectPath, worktreePath: folder, branchName });
      if (found && (!found.valid || found.branch !== branchName)) {
        isLeft(`Its worktree ${worktreePath} stays. ${found.reason ?? onOtherBranch(branchName, found.branch)}`);
        continue;
      }
      await provisioner.removeWorktree({
        projectPath, worktreePath: folder, branchName, force: false,
        because: id === takenId ? 'its work is in the project now' : 'another attempt was taken',
      });
      cleanedWorktrees.push(worktreePath);
    } catch (err) {
      isLeft(textOf(err));
    }
  }
  return { cleanedWorktrees, ...(keptWorktrees.length > 0 ? { keptWorktrees } : {}) };
}

/**
 * Takes an attempt: first its work is merged into the project, then the contract is completed, and then the worktrees go
 * away. When the merge fails, everything stays as it was.
 */
export async function pickWinnerWithMergeImpl(
  host: ContractVerificationHost,
  contractId: string,
  attemptId: string,
  opts?: {
    readonly decisionId?: string | undefined;
    readonly projectPath?: string | undefined;
  },
): Promise<PickWinnerResult> {
  const refused = (error: string): PickWinnerResult => ({ ok: false, merged: false, error });
  if (host.inFlightWinnerPicks.has(contractId)) return refused('An attempt of this contract is being taken already.');
  let end = (): void => {};
  host.inFlightWinnerPicks.set(contractId, new Promise((resolve) => { end = resolve; }));
  const gen = host.getGeneration();
  try {
    const contract = host.getContract(contractId);
    if (!contract) return refused(noSuchContract().message);
    if (contract.status === 'cancelled') return refused(CANCELLED);
    if (contract.status === 'completed') return refused(COMPLETED);
    const target = host.getAttempt(attemptId);
    if (target?.contractId !== contractId) return refused('This attempt is not there any more.');
    const whyNot = whyNotTaken(contract, target);
    if (whyNot !== undefined) return refused(whyNot);
    const hasWorktreeMeta = Boolean(target.worktreePath) || Boolean(target.branchName);
    if (hasWorktreeMeta && (!target.worktreePath || !target.branchName)) return refused(notTaken(BRANCH_NOT_KNOWN));

    // Always validate any caller-supplied projectPath against the contract's authoritative registered project root
    const projectPath = host.resolveAuthoritativeProjectPath(contract.projectId, opts?.projectPath);
    const provisioner = host.worktreeProvisioner;
    if (hasWorktreeMeta && !provisioner) return refused(notTaken(WORKTREES_OFF));

    if (target.worktreePath && target.branchName && provisioner) {
      if (!projectPath) return refused(PROJECT_GONE);
      const wtCheck = await verifyManagedWorktreeState(host, { projectId: contract.projectId, attempt: target, provisioner, projectPath });
      if (!wtCheck.ok) throw new Error(notTaken(wtCheck.reason));
      if (!target.verifiedHeadSha || target.verifiedHeadSha !== wtCheck.headSha) return refused(host.checkAgain(target) ? CHANGED_AFTER_CHECK : CHANGED_AND_AT_WORK);
      // Re-check contract and attempt state immediately before mutating the main repo via mergeWorktree
      if (host.getGeneration() !== gen) return refused(SWITCHED_OFF);
      const contractNow = host.getContract(contractId);
      if (!contractNow) return refused(noSuchContract().message);
      if (contractNow.status === 'cancelled') return refused(CANCELLED);
      if (contractNow.status === 'completed') return refused(COMPLETED);
      const freshTarget = host.getAttempt(attemptId);
      if (
        !freshTarget
        || !isSound(freshTarget)
        || freshTarget.worktreePath !== target.worktreePath
        || freshTarget.branchName !== target.branchName
        || freshTarget.verifiedHeadSha !== target.verifiedHeadSha
      ) return refused('This attempt changed just now. Look at it again, then take it.');
      const merge = await provisioner.mergeWorktree({
        projectPath,
        worktreePath: wtCheck.safeWorktreePath,
        branchName: target.branchName,
        contractId,
        attemptId,
        expectedHeadSha: target.verifiedHeadSha,
      });
      if (!merge.ok) {
        return {
          ok: false,
          merged: false,
          conflicted: Boolean(merge.conflicted),
          ...(merge.conflictFiles ? { conflictFiles: merge.conflictFiles } : {}),
          error: merge.error ?? (merge.conflicted
            ? 'The work of this attempt and the project changed the same lines.'
            : 'Git could not bring the work of this attempt into the project.'),
        };
      }
      if (host.getGeneration() !== gen || !completeWith(host, contractId, attemptId, opts?.decisionId)) {
        return { ok: false, merged: true, error: MERGED_NOT_COMPLETED };
      }
      // Their worktrees go away below, so nothing may be at work in them any more.
      await host.stopAttempts(contractId, ANOTHER_PICKED, attemptId);
      return {
        ok: true,
        merged: true,
        ...(merge.mergeCommitSha ? { mergeCommitSha: merge.mergeCommitSha } : {}),
        ...await removeWorktreesOf(host, contractId, attemptId, provisioner, projectPath),
      };
    }

    const ok = completeWith(host, contractId, attemptId, opts?.decisionId);
    if (!ok) return { ok: false, merged: false };
    await host.stopAttempts(contractId, ANOTHER_PICKED, attemptId);
    return { ok: true, merged: false };
  } finally {
    host.inFlightWinnerPicks.delete(contractId);
    end();
  }
}
