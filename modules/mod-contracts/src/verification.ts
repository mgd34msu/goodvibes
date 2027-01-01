import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { firstChars } from '@goodvibes/contracts';
import { settleContract } from './budget.ts';
import { ENDED_WITH_ERROR, STOPPED_EARLY } from './refusal.ts';
import {
  MAX_PROOF_PATHS,
  verifyWorkspaceArtifacts,
  type WorkspaceArtifactProof,
} from './evidence.ts';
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
  pathFromProject,
  verifyGitHeadArtifacts,
} from './git-helpers.ts';
import {
  isFixRoundBudgetExhausted,
  isPastFixing,
  isTerminalContractStatus,
  MAX_PENDING_LAUNCH_BUFFERS,
  safeParseJson,
  StaleVerificationError,
  type BufferedPostTurn,
  type ContractAttemptRecord,
  type ContractPostTurnInput,
  type ContractProofRecord,
  type ContractVerificationSnapshot,
  type ContractWorktreeDiff,
  type ContractWorktreeProvisioner,
  type ContractWorktreeVerification,
  type PendingSessionAttemptPatch,
  type PickWinnerResult,
  type VerifyAttemptOptions,
  type VerifyAttemptResult,
  type WorkContractRecord,
} from './types.ts';
import {
  assertNotOver,
  BRANCH_NOT_KNOWN,
  CANCELLED,
  CHANGED_AFTER_CHECK,
  CHANGED_AFTER_JUDGING,
  CHANGED_MEANWHILE,
  CHANGED_WHILE_CHECKED,
  COMPLETED,
  gitFailed,
  MERGED_NOT_COMPLETED,
  NO_COMMIT,
  NO_REPOSITORY,
  noRoundLeft,
  noSuchContract,
  noSuchDecision,
  NOT_COMMITTED,
  notChecked,
  notTaken,
  onOtherBranch,
  PROJECT_GONE,
  SWITCHED_OFF,
  tooManyFiles,
  WORKTREES_OFF,
} from './contract-messages.ts';

const ANOTHER_PICKED = 'Stopped, because another attempt was picked.';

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
  updateAttempt(attemptId: string, patch: PendingSessionAttemptPatch): boolean;
  isExpectedLaunchSession(sessionId: string, now?: number): boolean;
  isOsContainmentRequired(): boolean;
  getAttemptEpoch(attemptId: string): number;
  bumpAttemptEpoch(attemptId: string): number;
  captureContractVerificationSnapshot(contractId: string): ContractVerificationSnapshot | null;
  matchesContractVerificationSnapshot(contractId: string, snapshot: ContractVerificationSnapshot): boolean;
  assertContractVerificationSnapshotUnchanged(
    contractId: string,
    snapshot: ContractVerificationSnapshot | undefined,
  ): void;
  enqueueAttemptWork<T>(attemptId: string, fn: () => Promise<T>): Promise<T>;
  failAttemptAndConsumeFixRound(
    contractId: string,
    attemptId: string,
    patch?: {
      readonly failureReason?: string | undefined;
      readonly summary?: string | undefined;
      readonly answer?: string | undefined;
      readonly diffStat?: string | undefined;
      readonly unifiedDiff?: string | undefined;
      /** The user stopped it, which uses up no fix round. */
      readonly isStopped?: boolean | undefined;
    },
    guards?: {
      readonly expectedContractSnapshot?: ContractVerificationSnapshot | undefined;
      readonly expectedAttemptEpoch?: number | undefined;
    },
  ): ContractAttemptRecord | null;
  /** Says in the chat of an attempt why its result was refused, if it was. */
  tellRefused(attempt: ContractAttemptRecord | null): void;
  /** Ends the attempts of a contract that are still at work, except this one. */
  stopAttempts(contractId: string, why: string, exceptAttemptId?: string): Promise<void>;
  resolveAuthoritativeProjectPath(projectId: string, suppliedProjectPath?: string): string | undefined;
  resolveAuthoritativeWorkspaceRoot(
    projectId: string,
    attempt: ContractAttemptRecord | null | undefined,
    suppliedWorkspaceRoot?: string,
  ): string;
}

  /**
   * Unified worktree & committed-branch-tip verifier shared by `contracts.verifyAttempt`,
   * `contracts.verifyExecutionProof`, `onPostTurn`, and `pickWinnerWithMerge`.
   * Enforces metadata completeness, safe branch names, managed worktree ownership, clean
   * working tree (zero uncommitted/untracked changes), and committed HEAD SHA extraction.
   */
export async function verifyManagedWorktreeStateImpl(
  host: ContractVerificationHost,
  input: {
    readonly projectId: string;
    readonly attempt: ContractAttemptRecord;
    readonly projectPath?: string | undefined;
    readonly provisioner?: ContractWorktreeProvisioner | undefined;
    readonly requireProvisioner?: boolean | undefined;
  }): Promise<
    | { readonly ok: true; readonly safeWorktreePath: string; readonly headSha?: string | undefined; readonly projectPath?: string | undefined }
    | { readonly ok: false; readonly reason: string }
  > {
    const { attempt } = input;
    if (!attempt.worktreePath || !attempt.branchName || !isSafeGitBranchName(attempt.branchName)) {
      return { ok: false, reason: BRANCH_NOT_KNOWN };
    }
    let safeWorktreePath: string;
    try {
      safeWorktreePath = canonicalizeExistingDir(attempt.worktreePath, 'Contract attempt worktree');
    } catch (err) {
      return {
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
    const effectiveProvisioner = input.provisioner ?? host.worktreeProvisioner;
    if (input.requireProvisioner && !effectiveProvisioner) {
      return { ok: false, reason: WORKTREES_OFF };
    }
    let resolvedHeadSha: string | undefined;
    let projectPath = input.projectPath;
    if (effectiveProvisioner?.verifyWorktree) {
      try {
        projectPath = host.resolveAuthoritativeProjectPath(input.projectId, input.projectPath);
      } catch (err) {
        return {
          ok: false,
          reason: err instanceof Error ? err.message : String(err),
        };
      }
      if (!projectPath) {
        return { ok: false, reason: PROJECT_GONE };
      }
      let verified: ContractWorktreeVerification;
      try {
        verified = await effectiveProvisioner.verifyWorktree({
          projectPath,
          worktreePath: safeWorktreePath,
          branchName: attempt.branchName,
        });
      } catch (err) {
        return {
          ok: false,
          reason: err instanceof Error ? err.message : String(err),
        };
      }
      if (!verified.valid || verified.branch !== attempt.branchName) {
        return {
          ok: false,
          reason: verified.reason ?? (
            verified.branch && verified.branch !== attempt.branchName ? onOtherBranch(attempt.branchName, verified.branch) : NO_REPOSITORY
          ),
        };
      }
      if (verified.clean === false) {
        return { ok: false, reason: verified.reason ?? NOT_COMMITTED };
      }
      if (verified.headSha !== undefined) {
        if (!isValidGitCommitSha(verified.headSha)) return { ok: false, reason: NO_COMMIT };
        resolvedHeadSha = verified.headSha.trim();
      }
    }

    const gitState = await inspectGitWorktreeState(safeWorktreePath, host.isOsContainmentRequired(), projectPath);
    if (!gitState.isGitRepo) return { ok: false, reason: gitState.reason ?? NO_REPOSITORY };
    if (!gitState.clean) return { ok: false, reason: gitState.reason ?? NOT_COMMITTED };
    if (!gitState.headSha) return { ok: false, reason: gitState.reason ?? NO_COMMIT };
    if (gitState.branch !== attempt.branchName) return { ok: false, reason: onOtherBranch(attempt.branchName, gitState.branch) };
    if (resolvedHeadSha && resolvedHeadSha !== gitState.headSha) return { ok: false, reason: CHANGED_MEANWHILE };
    resolvedHeadSha = gitState.headSha;

    return {
      ok: true,
      safeWorktreePath,
      headSha: resolvedHeadSha,
      projectPath,
    };
  }

  /**
   * Verify a worktree-backed attempt's artifacts directly from committed git blobs at `HEAD`,
   * enforcing clean worktree + branch + skip-worktree/assume-unchanged checks both before and
   * after blob hashing so attested digests strictly match the tree merged by `pickWinnerWithMerge`.
   */
export async function verifyWorktreeAttemptArtifactsImpl(
  host: ContractVerificationHost,
  input: {
    readonly projectId: string;
    readonly attempt: ContractAttemptRecord;
    readonly pathsToVerify: readonly string[];
    readonly expectedDigests?: Readonly<Record<string, string>> | undefined;
    readonly projectPath?: string | undefined;
    readonly provisioner?: ContractWorktreeProvisioner | undefined;
    readonly requireProvisioner?: boolean | undefined;
  }): Promise<
    | {
        readonly ok: true;
        readonly safeWorktreePath: string;
        readonly headSha: string;
        readonly proof: WorkspaceArtifactProof;
      }
    | { readonly ok: false; readonly reason: string }
  > {
    const wtCheck = await verifyManagedWorktreeStateImpl(host, {
      projectId: input.projectId,
      attempt: input.attempt,
      projectPath: input.projectPath,
      provisioner: input.provisioner,
      requireProvisioner: input.requireProvisioner ?? true,
    });
    if (!wtCheck.ok) {
      return wtCheck;
    }
    if (!wtCheck.headSha) {
      return { ok: false, reason: NO_COMMIT };
    }
    const requireContainment = host.isOsContainmentRequired();
    const proof = await verifyGitHeadArtifacts(
      wtCheck.safeWorktreePath,
      wtCheck.headSha,
      input.pathsToVerify,
      input.expectedDigests,
      requireContainment,
      input.attempt.projectFolder,
    );
    const postState = await inspectGitWorktreeState(wtCheck.safeWorktreePath, requireContainment, wtCheck.projectPath);
    if (
      !postState.isGitRepo
      || !postState.clean
      || postState.headSha !== wtCheck.headSha
      || postState.branch !== input.attempt.branchName
    ) {
      return { ok: false, reason: postState.reason ?? CHANGED_MEANWHILE };
    }
    return {
      ok: true,
      safeWorktreePath: wtCheck.safeWorktreePath,
      headSha: wtCheck.headSha,
      proof,
    };
  }

/** Checked again inside the transaction, as the contract may have changed in the meantime. */
function assertAttemptMayBeJudged(host: ContractVerificationHost, attempt: ContractAttemptRecord): void {
  const current = host.db.query<{ status: string; fix_rounds: number | null; max_fix_rounds: number | null }, [string]>(
    'SELECT status, fix_rounds, max_fix_rounds FROM mod_contracts WHERE id = ?',
  ).get(attempt.contractId);
  if (!current) throw noSuchContract();
  assertNotOver(current.status);
  if (attempt.verificationStatus === 'failed' && isFixRoundBudgetExhausted(current.status, current.fix_rounds, current.max_fix_rounds)) {
    throw new Error(noRoundLeft(current.fix_rounds, current.max_fix_rounds));
  }
}

  /**
   * Verify a Best-of-N attempt and transition its `verificationStatus` from `'pending'` to `'passed' | 'failed'`.
   * Runs `verifyWorkspaceArtifacts` when artifact paths are specified (or configured on the contract),
   * or honors explicit status/evidence verification.
   */
export async function verifyAttemptImpl(
  host: ContractVerificationHost,
  attemptId: string, opts?: VerifyAttemptOptions): Promise<VerifyAttemptResult> {
    const attempt = host.getAttempt(attemptId);
    if (!attempt) throw new Error(`Contract attempt not found: ${attemptId}`);
    const contract = host.getContract(attempt.contractId);
    if (!contract) throw noSuchContract();
    // Reading the files takes a while.
    const expectedContractSnapshot = opts?.expectedContractSnapshot ?? host.captureContractVerificationSnapshot(attempt.contractId) ?? undefined;
    const expectedAttemptEpoch = opts?.expectedAttemptEpoch ?? host.getAttemptEpoch(attempt.id);
    assertNotOver(contract.status);
    if (isPastFixing(contract, attempt)) throw new Error(noRoundLeft(contract.fixRounds, contract.maxFixRounds));

    const explicitFailed = opts?.status === 'failed';
    const explicitPaths = opts?.touchedPaths && opts.touchedPaths.length > 0 ? opts.touchedPaths : undefined;
    const contractPaths = contract.expectedArtifacts.length > 0 ? contract.expectedArtifacts : undefined;
    const digestKeys = opts?.expectedDigests ? Object.keys(opts.expectedDigests) : [];
    if ((opts?.touchedPaths?.length ?? 0) > MAX_PROOF_PATHS || digestKeys.length > MAX_PROOF_PATHS) {
      throw new Error(tooManyFiles(MAX_PROOF_PATHS));
    }
    const hasExplicitArtifactInputs = Boolean(explicitPaths || digestKeys.length > 0);
    // Explicit status: 'failed' must NEVER run unverified working-tree artifact checks or
    // persist a `verified = 1` proof record; validate combined path count and skip disk proof.
    if (explicitFailed && hasExplicitArtifactInputs) {
      const combinedCount = new Set([...(contractPaths ?? []), ...(explicitPaths ?? []), ...digestKeys]).size;
      if (combinedCount > MAX_PROOF_PATHS) {
        throw new Error(tooManyFiles(MAX_PROOF_PATHS));
      }
    }
    const committedChanges = opts?.committedChanges === true && opts.precomputedProof !== undefined;
    const pathsToVerify = explicitFailed
      ? undefined
      : (contractPaths || hasExplicitArtifactInputs || committedChanges
          ? [...new Set([...(contractPaths ?? []), ...(explicitPaths ?? []), ...digestKeys])]
          : undefined);
    if (pathsToVerify && pathsToVerify.length > MAX_PROOF_PATHS) {
      throw new Error(tooManyFiles(MAX_PROOF_PATHS));
    }

    const hasWorktreeMeta = attempt.worktreePath !== undefined || attempt.branchName !== undefined;
    if (hasWorktreeMeta && !explicitFailed) {
      if (!attempt.worktreePath || !attempt.branchName || !isSafeGitBranchName(attempt.branchName)) {
        throw new Error(notChecked(BRANCH_NOT_KNOWN));
      }
      if ((!pathsToVerify || pathsToVerify.length === 0) && !committedChanges) {
        throw new Error('Say which files are checked: an attempt with a worktree only passes by its files.');
      }
      if (!isValidGitCommitSha(opts?.verifiedHeadSha) || !opts?.precomputedProof) throw new Error(notChecked(NO_COMMIT));
    }

    const decisionIds = [...new Set((opts?.decisionIds ?? []).filter(Boolean))];
    let unknownDecisionId: string | undefined;
    if (opts?.hasDecisionId) {
      for (const did of decisionIds) {
        if (!opts.hasDecisionId(did)) {
          unknownDecisionId = did;
          break;
        }
      }
    }

    const evidenceSummary = opts?.evidence?.trim() || undefined;

    if (opts?.workspaceRoot !== undefined && (!pathsToVerify || pathsToVerify.length === 0)) {
      host.resolveAuthoritativeWorkspaceRoot(contract.projectId, attempt, opts.workspaceRoot);
    }

    if (pathsToVerify && (pathsToVerify.length > 0 || committedChanges)) {
      const workspaceRoot = host.resolveAuthoritativeWorkspaceRoot(
        contract.projectId,
        attempt,
        opts?.workspaceRoot,
      );
      let proof = opts?.precomputedProof ?? await verifyWorkspaceArtifacts(workspaceRoot, pathsToVerify, opts?.expectedDigests);
      if (proof.verified && unknownDecisionId !== undefined) {
        proof = {
          verified: false,
          artifacts: proof.artifacts,
          failureCode: 'unknown-decision-id',
          reason: noSuchDecision(unknownDecisionId),
        };
      }
      if (explicitFailed && proof.verified) {
        proof = {
          verified: false,
          artifacts: proof.artifacts,
          failureCode: 'explicit-failed',
          reason: 'Attempt verification was explicitly marked failed',
        };
      }
      const nextStatus: 'passed' | 'failed' = explicitFailed ? 'failed' : (proof.verified ? 'passed' : 'failed');
      const normalizedVerifiedHeadSha = nextStatus === 'passed' && isValidGitCommitSha(opts?.verifiedHeadSha)
        ? opts.verifiedHeadSha.trim()
        : undefined;
      const proofId = `prf_${randomUUID().slice(0, 10)}`;
      const now = Date.now();
      host.db.transaction(() => {
        host.assertContractVerificationSnapshotUnchanged(attempt.contractId, expectedContractSnapshot);
        if (host.getAttemptEpoch(attempt.id) !== expectedAttemptEpoch) {
          throw new StaleVerificationError(CHANGED_WHILE_CHECKED);
        }
        assertAttemptMayBeJudged(host, attempt);
        host.db.query(`
          INSERT INTO mod_contract_proofs (
            id, contract_id, attempt_id, workspace_root, verified_head_sha, artifacts_json, decision_ids_json, verified, failure_code, created_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          proofId,
          attempt.contractId,
          attempt.id,
          workspaceRoot,
          normalizedVerifiedHeadSha ?? null,
          JSON.stringify(proof.artifacts),
          JSON.stringify(decisionIds),
          nextStatus === 'passed' && proof.verified ? 1 : 0,
          proof.failureCode ?? null,
          now,
        );
        host.db.query(`
          UPDATE mod_contract_attempts
          SET verification_status = ?,
              verified_head_sha = ?,
              failure_reason = ?,
              summary = COALESCE(?, summary)
          WHERE id = ?
        `).run(
          nextStatus,
          normalizedVerifiedHeadSha ?? null,
          nextStatus === 'failed' ? evidenceSummary ?? proof.reason ?? null : null,
          nextStatus === 'failed' ? null : evidenceSummary ?? null,
          attempt.id,
        );
        settleContract(host.db, attempt.contractId, nextStatus);
        host.bumpAttemptEpoch(attempt.id);
      }).immediate();
      const refreshed = host.getAttempt(attempt.id)!;
      host.tellRefused(refreshed);
      return {
        attempt: refreshed,
        verificationStatus: nextStatus,
        proof: {
          id: proofId,
          contractId: attempt.contractId,
          attemptId: attempt.id,
          workspaceRoot,
          ...(normalizedVerifiedHeadSha ? { verifiedHeadSha: normalizedVerifiedHeadSha } : {}),
          proof,
          decisionIds,
          createdAt: now,
        },
      };
    }

    const nextStatus: 'passed' | 'failed' = explicitFailed || unknownDecisionId !== undefined
      ? 'failed'
      : (opts?.status ?? 'passed');
    const effectiveSummary = unknownDecisionId !== undefined
      ? noSuchDecision(unknownDecisionId)
      : evidenceSummary;
    host.db.transaction(() => {
      host.assertContractVerificationSnapshotUnchanged(attempt.contractId, expectedContractSnapshot);
      if (host.getAttemptEpoch(attempt.id) !== expectedAttemptEpoch) {
        throw new StaleVerificationError(CHANGED_WHILE_CHECKED);
      }
      assertAttemptMayBeJudged(host, attempt);
      host.db.query(`
        UPDATE mod_contract_attempts
        SET verification_status = ?,
            verified_head_sha = CASE WHEN ? = 'failed' THEN NULL ELSE verified_head_sha END,
            failure_reason = ?,
            summary = COALESCE(?, summary)
        WHERE id = ?
      `).run(
        nextStatus,
        nextStatus,
        nextStatus === 'failed' ? effectiveSummary ?? 'It was marked as failed.' : null,
        nextStatus === 'failed' ? null : effectiveSummary ?? null,
        attempt.id,
      );
      settleContract(host.db, attempt.contractId, nextStatus);
      host.bumpAttemptEpoch(attempt.id);
    }).immediate();
    const refreshed = host.getAttempt(attempt.id)!;
    host.tellRefused(refreshed);
    return { attempt: refreshed, verificationStatus: nextStatus };
  }

  /**
   * Handle session turn completion for a contract attempt:
   * - Captures real `diffStat` and `unifiedDiff` via `worktreeProvisioner.diffWorktree` for worktree-backed candidates.
   * - Automatically verifies expected artifacts via `verifyWorkspaceArtifacts`, or marks `'passed'` when no external
   *   artifact verification is required and the turn succeeded cleanly, eliminating the `'pending'` vs `'passed'` deadlock.
   */
export async function onPostTurnImpl(
  host: ContractVerificationHost,
  input: ContractPostTurnInput): Promise<ContractAttemptRecord | null> {
    const gen = host.getGeneration();
    const attempt = host.getAttemptBySession(input.sessionId);
    const summaryText = firstChars(input.content, 600) || `Turn ${input.status}`;
    if (!attempt) {
      // Only buffer early post-turn payloads for explicitly expected or active contract launches
      // so non-contract daemon turns are never stored in memory or replayed onto unrelated attempts.
      const now = Date.now();
      if (!host.isExpectedLaunchSession(input.sessionId, now)) {
        return null;
      }
      host.pendingPostTurns.delete(input.sessionId);
      host.pendingPostTurns.set(input.sessionId, {
        input,
        bufferedAt: now,
      });
      while (host.pendingPostTurns.size > MAX_PENDING_LAUNCH_BUFFERS) {
        const oldest = host.pendingPostTurns.keys().next().value;
        if (oldest === undefined) break;
        host.pendingPostTurns.delete(oldest);
      }
      return null;
    }

    const contract = host.getContract(attempt.contractId);
    if (!contract || isTerminalContractStatus(contract.status)) return null;
    if (isPastFixing(contract, attempt)) return null;

    if (input.status === 'paused') {
      host.bumpAttemptEpoch(attempt.id);
      host.updateAttempt(attempt.id, { verificationStatus: 'pending' });
      return host.getAttempt(attempt.id);
    }

    if (input.status !== 'completed') {
      // Immediately supersede any in-flight async verification for this attempt before failing.
      host.bumpAttemptEpoch(attempt.id);
      return host.failAttemptAndConsumeFixRound(attempt.contractId, attempt.id, {
        failureReason: input.status === 'failed' ? ENDED_WITH_ERROR : STOPPED_EARLY,
        summary: summaryText,
        answer: input.content,
        isStopped: input.status === 'cancelled',
      });
    }

    const contractSnap = host.captureContractVerificationSnapshot(attempt.contractId);
    if (!contractSnap) return null;
    const myEpoch = host.bumpAttemptEpoch(attempt.id);
    const isStillCurrent = (): boolean =>
      host.getGeneration() === gen
      && host.getAttemptEpoch(attempt.id) === myEpoch
      && host.matchesContractVerificationSnapshot(attempt.contractId, contractSnap);
    const fail = (
      failureReason: string,
      diff?: Pick<ContractWorktreeDiff, 'diffStat' | 'unifiedDiff'>,
    ): ContractAttemptRecord | null => host.failAttemptAndConsumeFixRound(
      attempt.contractId,
      attempt.id,
      { failureReason, diffStat: diff?.diffStat, unifiedDiff: diff?.unifiedDiff },
      { expectedContractSnapshot: contractSnap, expectedAttemptEpoch: myEpoch },
    );

    const projectPath = host.resolveProjectPath
      ? host.resolveProjectPath(contract.projectId)
      : input.projectPath;
    // Immediately demote any previously 'passed' attempt to 'pending' and clear stale verified_head_sha
    // synchronously BEFORE async diffWorktree / git / artifact verification begins.
    host.updateAttempt(attempt.id, {
      summary: summaryText,
      answer: input.content,
      verificationStatus: 'pending',
    });

    return host.enqueueAttemptWork(attempt.id, async (): Promise<ContractAttemptRecord | null> => {
      if (!isStillCurrent()) return null;

      const hasWorktreeMeta = attempt.worktreePath !== undefined || attempt.branchName !== undefined;
      let verifiedHeadSha: string | undefined;
      let safeWorktreePath: string | undefined;
      let changedPaths: readonly string[] = [];
      const isContractOver = (): boolean => {
        const now = host.getContract(attempt.contractId);
        return !now || isTerminalContractStatus(now.status);
      };

      if (hasWorktreeMeta) {
        if (!attempt.worktreePath || !attempt.branchName || !isSafeGitBranchName(attempt.branchName)) {
          return fail(BRANCH_NOT_KNOWN);
        }
        if (!projectPath) return fail(PROJECT_GONE);
        if (!host.worktreeProvisioner) return fail(WORKTREES_OFF);
        // Auto-stage and commit clean non-ignored edits left in the attempt's isolated worktree
        // so valid agent work is not rejected merely because the agent did not run `git commit`.
        let canonWtPathForCommit: string;
        try {
          canonWtPathForCommit = canonicalizeExistingDir(attempt.worktreePath, 'Contract attempt worktree');
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err));
        }
        const autoCommitRes = await autoCommitContractWorktree(
          canonWtPathForCommit,
          attempt.branchName,
          `Contract attempt ${attempt.id}: ${attempt.label}`,
          host.isOsContainmentRequired(),
          projectPath,
        );
        if (!isStillCurrent()) return null;
        if (!autoCommitRes.ok) return fail(autoCommitRes.reason);
        const wtCheck = await verifyManagedWorktreeStateImpl(host, {
          projectId: contract.projectId,
          attempt,
          projectPath,
          provisioner: host.worktreeProvisioner,
          requireProvisioner: true,
        });
        if (!isStillCurrent()) return null;
        if (isContractOver()) return null;
        if (!wtCheck.ok) return fail(wtCheck.reason);
        verifiedHeadSha = wtCheck.headSha;
        safeWorktreePath = wtCheck.safeWorktreePath;
        let diff: ContractWorktreeDiff;
        try {
          diff = await host.worktreeProvisioner.diffWorktree({
            projectPath,
            worktreePath: wtCheck.safeWorktreePath,
            branchName: attempt.branchName,
          });
        } catch (err) {
          if (!isStillCurrent() || isContractOver()) return null;
          return fail(gitFailed('compare its worktree', err instanceof Error ? err.message : String(err)));
        }
        if (!isStillCurrent() || isContractOver()) return null;
        if (diff.clean === false) {
          return fail(NOT_COMMITTED, diff);
        }
        if (diff.headSha !== undefined) {
          if (!isValidGitCommitSha(diff.headSha)) return fail(NO_COMMIT, diff);
          if (verifiedHeadSha && verifiedHeadSha !== diff.headSha.trim()) return fail(CHANGED_MEANWHILE, diff);
          verifiedHeadSha = diff.headSha.trim();
        }
        if (!isStillCurrent()) return null;
        host.updateAttempt(attempt.id, {
          diffStat: diff.diffStat,
          unifiedDiff: diff.unifiedDiff,
        });
        changedPaths = diff.touchedPaths ?? [];
        const linkLeadingOut = findLinkLeadingOut(safeWorktreePath, changedPaths);
        if (linkLeadingOut !== undefined) {
          return fail(`It made a link that leads out of the project: ${linkLeadingOut}`);
        }
        const submodule = await findSubmoduleCommitOnlyHere(safeWorktreePath, changedPaths, host.isOsContainmentRequired());
        if (!isStillCurrent() || isContractOver()) return null;
        if (submodule !== undefined) {
          return fail(`The commit in the submodule "${submodule}" is only in this worktree and was not pushed.`);
        }
      }

      if (!isStillCurrent()) return null;
      const contractNow = host.getContract(attempt.contractId);
      if (!contractNow || isTerminalContractStatus(contractNow.status)) return null;

      const digestKeys = input.expectedDigests ? Object.keys(input.expectedDigests) : [];
      const required = new Set([
        ...contractNow.expectedArtifacts,
        ...(input.touchedPaths ?? []),
        ...digestKeys,
      ]);
      const changedFiles = safeWorktreePath
        ? hashableChangedFiles(safeWorktreePath, changedPaths, MAX_PROOF_PATHS - required.size)
        : [];
      const artifactsToVerify = [...new Set([
        ...required,
        ...changedFiles.map((path) => pathFromProject(attempt.projectFolder, path)),
      ])];
      const committedChanges = changedPaths.length > 0;

      if (artifactsToVerify.length > 0 || committedChanges) {
        const workspaceRoot = attempt.worktreePath
          ? attemptWorkFolder(attempt.worktreePath, attempt.projectFolder)
          : projectPath;
        if (!workspaceRoot) return fail(PROJECT_GONE);
        let precomputedProof: WorkspaceArtifactProof | undefined;
        if (hasWorktreeMeta) {
          if (!safeWorktreePath || !verifiedHeadSha) return fail(NO_COMMIT);
          const requireContainment = host.isOsContainmentRequired();
          precomputedProof = artifactsToVerify.length === 0
            ? { verified: true, artifacts: [] }
            : await verifyGitHeadArtifacts(
                safeWorktreePath,
                verifiedHeadSha,
                [...required],
                input.expectedDigests,
                requireContainment,
                attempt.projectFolder,
                changedFiles,
              );
          if (!isStillCurrent()) return null;
          const postHashState = await inspectGitWorktreeState(safeWorktreePath, requireContainment, projectPath);
          if (!isStillCurrent()) return null;
          if (
            !postHashState.isGitRepo
            || !postHashState.clean
            || postHashState.headSha !== verifiedHeadSha
            || postHashState.branch !== attempt.branchName
          ) {
            return fail(postHashState.reason ?? CHANGED_MEANWHILE);
          }
        }
        try {
          const verified = await verifyAttemptImpl(host, attempt.id, {
            workspaceRoot,
            touchedPaths: artifactsToVerify,
            expectedDigests: input.expectedDigests,
            ...(verifiedHeadSha ? { verifiedHeadSha } : {}),
            ...(precomputedProof ? { precomputedProof } : {}),
            committedChanges,
            expectedContractSnapshot: contractSnap,
            expectedAttemptEpoch: myEpoch,
          });
          return verified.attempt;
        } catch (err) {
          if (err instanceof StaleVerificationError) {
            return null;
          }
          return fail(`Artifact verification failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      if (hasWorktreeMeta) return fail('It changed nothing.');

      const committed = host.db.transaction(() => {
        if (!isStillCurrent()) return false;
        if (isContractOver()) return false;
        host.db.query(
          "UPDATE mod_contract_attempts SET verification_status = 'passed', failure_reason = NULL WHERE id = ? AND contract_id = ?",
        ).run(attempt.id, attempt.contractId);
        settleContract(host.db, attempt.contractId, 'passed');
        host.bumpAttemptEpoch(attempt.id);
        return true;
      }).immediate();
      return committed ? host.getAttempt(attempt.id) : null;
    });
  }

export function pickWinnerImpl(
  host: ContractVerificationHost,
  contractId: string, attemptId: string, decisionId?: string): boolean {
    return host.db.transaction(() => {
      const contractRow = host.db.query<{
        status: string;
        fix_rounds: number | null;
        max_fix_rounds: number | null;
        expected_artifacts_json: string | null;
      }, [string]>(
        'SELECT status, fix_rounds, max_fix_rounds, expected_artifacts_json FROM mod_contracts WHERE id = ?',
      ).get(contractId);
      if (!contractRow || isTerminalContractStatus(contractRow.status)) return false;
      const target = host.db.query<{
        id: string;
        verification_status: string | null;
        worktree_path: string | null;
        branch_name: string | null;
      }, [string, string]>(
        'SELECT id, verification_status, worktree_path, branch_name FROM mod_contract_attempts WHERE id = ? AND contract_id = ?',
      ).get(attemptId, contractId);
      if (!target) return false;
      if (target.verification_status === 'failed') return false;
      if (
        target.verification_status !== 'passed'
        && isFixRoundBudgetExhausted(contractRow.status, contractRow.fix_rounds, contractRow.max_fix_rounds)
      ) return false;
      const parsedExpected = safeParseJson<unknown>(contractRow.expected_artifacts_json, []);
      const expectedArtifacts = Array.isArray(parsedExpected)
        ? parsedExpected.filter((x): x is string => typeof x === 'string')
        : [];
      const requiresVerification =
        expectedArtifacts.length > 0 || Boolean(target.worktree_path) || Boolean(target.branch_name);
      if (requiresVerification && target.verification_status !== 'passed') return false;
      host.db.query('UPDATE mod_contract_attempts SET winner = 0 WHERE contract_id = ?').run(contractId);
      host.db.query('UPDATE mod_contract_attempts SET winner = 1, decision_id = COALESCE(?, decision_id) WHERE id = ?')
        .run(decisionId ?? null, attemptId);
      host.db.query("UPDATE mod_contracts SET status = 'completed', updated_at = ? WHERE id = ?").run(Date.now(), contractId);
      return true;
    }).immediate();
  }

  /**
   * Merge a worktree-backed winning candidate FIRST before committing the DB winner flag,
   * returning a structured conflict error WITHOUT flipping DB state if merge fails, and
   * cleaning up losing candidate worktrees cleanly on success.
   */
export async function pickWinnerWithMergeImpl(
  host: ContractVerificationHost,
  
    contractId: string,
    attemptId: string,
    opts?: {
      readonly decisionId?: string | undefined;
      readonly projectPath?: string | undefined;
      readonly expectedHeadSha?: string | undefined;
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
      if (
        target.verificationStatus !== 'passed'
        && isFixRoundBudgetExhausted(contract.status, contract.fixRounds, contract.maxFixRounds)
      ) return refused(noRoundLeft(contract.fixRounds, contract.maxFixRounds));
      if (target.verificationStatus === 'failed') return refused('This attempt failed its check, so it can\'t be taken.');
      const hasWorktreeMeta = Boolean(target.worktreePath) || Boolean(target.branchName);
      if (hasWorktreeMeta && (!target.worktreePath || !target.branchName)) return refused(notTaken(BRANCH_NOT_KNOWN));
      const requiresVerification = contract.expectedArtifacts.length > 0 || hasWorktreeMeta;
      if (requiresVerification && target.verificationStatus !== 'passed') {
        return refused('This attempt hasn\'t passed its check yet, so it can\'t be taken.');
      }

      // Always validate any caller-supplied projectPath against the contract's authoritative registered project root
      const resolvedProjectPath = host.resolveAuthoritativeProjectPath(contract.projectId, opts?.projectPath);

      if (hasWorktreeMeta && !host.worktreeProvisioner) return refused(notTaken(WORKTREES_OFF));

      if (target.worktreePath && target.branchName && host.worktreeProvisioner) {
        if (opts?.expectedHeadSha !== undefined && target.verifiedHeadSha !== opts.expectedHeadSha.trim()) {
          return refused(CHANGED_AFTER_JUDGING);
        }
        const projectPath = resolvedProjectPath;
        if (!projectPath) return refused(PROJECT_GONE);
        if (!isSafeGitBranchName(target.branchName)) throw new Error(notTaken(BRANCH_NOT_KNOWN));
        const wtCheck = await verifyManagedWorktreeStateImpl(host, {
          projectId: contract.projectId,
          attempt: target,
          projectPath,
          provisioner: host.worktreeProvisioner,
          requireProvisioner: true,
        });
        if (!wtCheck.ok) throw new Error(notTaken(wtCheck.reason));
        const safeTargetWorktree = wtCheck.safeWorktreePath;
        if (!wtCheck.headSha) return refused(notTaken(NO_COMMIT));
        if (!target.verifiedHeadSha || target.verifiedHeadSha !== wtCheck.headSha) return refused(CHANGED_AFTER_CHECK);
        if (opts?.expectedHeadSha !== undefined && opts.expectedHeadSha.trim() !== wtCheck.headSha) return refused(CHANGED_AFTER_JUDGING);
        // Re-check contract and attempt state immediately before mutating the main repo via mergeWorktree
        if (host.getGeneration() !== gen) return refused(SWITCHED_OFF);
        const contractNow = host.getContract(contractId);
        if (!contractNow) return refused(noSuchContract().message);
        if (contractNow.status === 'cancelled') return refused(CANCELLED);
        if (contractNow.status === 'completed') return refused(COMPLETED);
        const freshTarget = host.getAttempt(attemptId);
        if (
          !freshTarget
          || freshTarget.verificationStatus !== 'passed'
          || freshTarget.worktreePath !== target.worktreePath
          || freshTarget.branchName !== target.branchName
          || freshTarget.verifiedHeadSha !== target.verifiedHeadSha
          || (opts?.expectedHeadSha !== undefined && freshTarget.verifiedHeadSha !== opts.expectedHeadSha.trim())
        ) return refused('This attempt changed just now. Look at it again, then take it.');
        const merge = await host.worktreeProvisioner.mergeWorktree({
          projectPath,
          worktreePath: safeTargetWorktree,
          branchName: target.branchName,
          contractId,
          attemptId,
          ...(target.verifiedHeadSha ? { expectedHeadSha: target.verifiedHeadSha } : {}),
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
        if (host.getGeneration() !== gen || !pickWinnerImpl(host, contractId, attemptId, opts?.decisionId)) {
          return { ok: false, merged: true, error: MERGED_NOT_COMPLETED };
        }
        // Their folders go away below, so nothing may be at work in them any more.
        await host.stopAttempts(contractId, ANOTHER_PICKED, attemptId);
        const cleanedWorktrees: string[] = [];
        for (const loser of host.allAttempts(contractId)) {
          if (loser.id === attemptId || !loser.worktreePath || !loser.branchName) continue;
          if (!isSafeGitBranchName(loser.branchName)) continue;
          try {
            const safeLoserWorktree = canonicalizeExistingDir(loser.worktreePath, 'Contract losing worktree');
            if (host.worktreeProvisioner.verifyWorktree) {
              const verifiedLoser = await host.worktreeProvisioner.verifyWorktree({
                projectPath,
                worktreePath: safeLoserWorktree,
                branchName: loser.branchName,
              });
              if (!verifiedLoser.valid || verifiedLoser.branch !== loser.branchName) {
                continue;
              }
            }
            await host.worktreeProvisioner.removeWorktree({
              projectPath,
              worktreePath: safeLoserWorktree,
              branchName: loser.branchName,
              force: true,
            });
            cleanedWorktrees.push(loser.worktreePath);
          } catch {
            // Best-effort cleanup of losing worktree after winner commit
          }
        }
        return {
          ok: true,
          merged: true,
          ...(merge.mergeCommitSha ? { mergeCommitSha: merge.mergeCommitSha } : {}),
          cleanedWorktrees,
        };
      }

      const ok = pickWinnerImpl(host, contractId, attemptId, opts?.decisionId);
      if (!ok) return { ok: false, merged: false };
      await host.stopAttempts(contractId, ANOTHER_PICKED, attemptId);
      return { ok: true, merged: false };
    } finally {
      host.inFlightWinnerPicks.delete(contractId);
      end();
    }
  }

  /**
   * Host-side execution proof verification + atomic bounded fix-round loop accounting.
   */
export async function verifyExecutionProofImpl(
  host: ContractVerificationHost,
  input: {
    readonly contractId: string;
    readonly attemptId?: string | undefined;
    readonly workspaceRoot?: string | undefined;
    readonly touchedPaths: readonly string[];
    readonly expectedDigests?: Readonly<Record<string, string>> | undefined;
    readonly verifiedHeadSha?: string | undefined;
    readonly precomputedProof?: WorkspaceArtifactProof | undefined;
    readonly decisionIds?: readonly string[] | undefined;
    readonly hasDecisionId?: ((id: string) => boolean) | undefined;
    readonly expectedContractSnapshot?: ContractVerificationSnapshot | undefined;
    readonly expectedAttemptEpoch?: number | undefined;
  }): Promise<{
    readonly record: ContractProofRecord;
    readonly fixRounds: number;
    readonly maxFixRounds: number;
    readonly exhausted: boolean;
  }> {
    const digestKeyCount = input.expectedDigests ? Object.keys(input.expectedDigests).length : 0;
    if (input.touchedPaths.length > MAX_PROOF_PATHS || digestKeyCount > MAX_PROOF_PATHS) {
      throw new Error(tooManyFiles(MAX_PROOF_PATHS));
    }
    const initial = host.db.query<{
      project_id: string;
      status: string;
      fix_rounds: number | null;
      max_fix_rounds: number | null;
      expected_artifacts_json: string | null;
    }, [string]>(
      'SELECT project_id, status, fix_rounds, max_fix_rounds, expected_artifacts_json FROM mod_contracts WHERE id = ?',
    ).get(input.contractId);
    if (!initial) throw noSuchContract();
    assertNotOver(initial.status);
    const attempt = input.attemptId !== undefined ? host.getAttempt(input.attemptId) : null;
    // Reading the files takes a while.
    const expectedContractSnapshot = input.expectedContractSnapshot ?? host.captureContractVerificationSnapshot(input.contractId) ?? undefined;
    const expectedAttemptEpoch = input.expectedAttemptEpoch ?? (input.attemptId !== undefined ? host.getAttemptEpoch(input.attemptId) : undefined);
    const isOutOfRounds = (contract: { readonly status: string; readonly fix_rounds: number | null; readonly max_fix_rounds: number | null }): boolean =>
      (!attempt || attempt.verificationStatus === 'failed')
      && isFixRoundBudgetExhausted(contract.status, contract.fix_rounds, contract.max_fix_rounds);
    if (isOutOfRounds(initial)) throw new Error(noRoundLeft(initial.fix_rounds, initial.max_fix_rounds));

    if (input.attemptId !== undefined && !attempt) {
      throw new Error(`Attempt not found: ${input.attemptId}`);
    }
    if (attempt && attempt.contractId !== input.contractId) {
      throw new Error('That attempt belongs to another contract.');
    }
    const attemptHasWorktree = Boolean(attempt && (attempt.worktreePath !== undefined || attempt.branchName !== undefined));
    if (attempt && attemptHasWorktree) {
      if (!attempt.worktreePath || !attempt.branchName || !isSafeGitBranchName(attempt.branchName)) {
        throw new Error(notChecked(BRANCH_NOT_KNOWN));
      }
      if (!isValidGitCommitSha(input.verifiedHeadSha) || !input.precomputedProof) throw new Error(notChecked(NO_COMMIT));
    }
    const authoritativeWorkspaceRoot = host.resolveAuthoritativeWorkspaceRoot(
      initial.project_id,
      attempt,
      input.workspaceRoot,
    );

    const parsedExpected = safeParseJson<unknown>(initial.expected_artifacts_json, []);
    const expectedArtifacts = Array.isArray(parsedExpected)
      ? parsedExpected.filter((x): x is string => typeof x === 'string')
      : [];
    const digestKeys = input.expectedDigests ? Object.keys(input.expectedDigests) : [];
    const pathsToVerify = [...new Set([...expectedArtifacts, ...input.touchedPaths, ...digestKeys])];
    if (pathsToVerify.length > MAX_PROOF_PATHS) {
      throw new Error(tooManyFiles(MAX_PROOF_PATHS));
    }
    let proof = input.precomputedProof ?? await verifyWorkspaceArtifacts(authoritativeWorkspaceRoot, pathsToVerify, input.expectedDigests);
    const decisionIds = [...new Set((input.decisionIds ?? []).filter(Boolean))];
    if (proof.verified && input.hasDecisionId) {
      for (const did of decisionIds) {
        if (!input.hasDecisionId(did)) {
          proof = {
            verified: false,
            artifacts: proof.artifacts,
            failureCode: 'unknown-decision-id',
            reason: noSuchDecision(did),
          };
          break;
        }
      }
    }

    const normalizedVerifiedHeadSha = proof.verified && isValidGitCommitSha(input.verifiedHeadSha)
      ? input.verifiedHeadSha.trim()
      : undefined;
    const id = `prf_${randomUUID().slice(0, 10)}`;
    const now = Date.now();
    const committed = host.db.transaction(() => {
      host.assertContractVerificationSnapshotUnchanged(input.contractId, expectedContractSnapshot);
      if (input.attemptId !== undefined && host.getAttemptEpoch(input.attemptId) !== expectedAttemptEpoch) {
        throw new StaleVerificationError(CHANGED_WHILE_CHECKED);
      }
      const current = host.db.query<{ status: string; fix_rounds: number | null; max_fix_rounds: number | null }, [string]>(
        'SELECT status, fix_rounds, max_fix_rounds FROM mod_contracts WHERE id = ?',
      ).get(input.contractId);
      if (!current) throw noSuchContract();
      assertNotOver(current.status);
      if (isOutOfRounds(current)) throw new Error(noRoundLeft(current.fix_rounds, current.max_fix_rounds));

      host.db.query(`
        INSERT INTO mod_contract_proofs (
          id, contract_id, attempt_id, workspace_root, verified_head_sha, artifacts_json, decision_ids_json, verified, failure_code, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        input.contractId,
        input.attemptId ?? null,
        authoritativeWorkspaceRoot,
        normalizedVerifiedHeadSha ?? null,
        JSON.stringify(proof.artifacts),
        JSON.stringify(decisionIds),
        proof.verified ? 1 : 0,
        proof.failureCode ?? null,
        now,
      );
      if (input.attemptId !== undefined) {
        host.db.query(
          'UPDATE mod_contract_attempts SET verification_status = ?, verified_head_sha = ?, failure_reason = ? WHERE id = ? AND contract_id = ?',
        ).run(
          proof.verified ? 'passed' : 'failed',
          normalizedVerifiedHeadSha ?? null,
          proof.verified ? null : proof.reason ?? null,
          input.attemptId,
          input.contractId,
        );
        host.bumpAttemptEpoch(input.attemptId);
      }
      const { fixRounds, maxFixRounds } = settleContract(host.db, input.contractId, proof.verified ? 'passed' : 'failed');

      return { fixRounds, maxFixRounds, exhausted: !proof.verified && fixRounds >= maxFixRounds };
    }).immediate();
    if (input.attemptId !== undefined && !proof.verified) host.tellRefused(host.getAttempt(input.attemptId));

    return {
      record: {
        id,
        contractId: input.contractId,
        ...(input.attemptId ? { attemptId: input.attemptId } : {}),
        workspaceRoot: authoritativeWorkspaceRoot,
        ...(normalizedVerifiedHeadSha ? { verifiedHeadSha: normalizedVerifiedHeadSha } : {}),
        proof,
        decisionIds,
        createdAt: now,
      },
      fixRounds: committed.fixRounds,
      maxFixRounds: committed.maxFixRounds,
      exhausted: committed.exhausted,
    };
  }
