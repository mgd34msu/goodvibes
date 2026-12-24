import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { redactLocalText } from '@goodvibes/redaction';
import {
  MAX_PROOF_PATHS,
  verifyWorkspaceArtifacts,
  type WorkspaceArtifactProof,
} from './evidence.ts';
import {
  attemptWorkFolder,
  autoCommitContractWorktree,
  canonicalizeExistingDir,
  filterNonDeletedWorktreePaths,
  inspectGitWorktreeState,
  isSafeGitBranchName,
  isValidGitCommitSha,
  pathFromProject,
  verifyGitHeadArtifacts,
} from './git-helpers.ts';
import {
  isFixRoundBudgetExhausted,
  isTerminalContractStatus,
  MAX_PENDING_LAUNCH_BUFFERS,
  safeParseJson,
  StaleVerificationError,
  type BufferedPostTurn,
  type ContractAttemptRecord,
  type ContractDetailRecord,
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
} from './types.ts';

export interface ContractVerificationHost {
  readonly db: Database;
  readonly worktreeProvisioner: ContractWorktreeProvisioner | undefined;
  readonly resolveProjectPath: ((projectId: string) => string | undefined) | undefined;
  readonly inFlightWinnerPicks: Set<string>;
  readonly pendingPostTurns: Map<string, BufferedPostTurn>;
  getGeneration(): number;
  getContractDetail(contractId: string): ContractDetailRecord | null;
  getAttempt(attemptId: string): ContractAttemptRecord | null;
  getAttemptBySession(sessionId: string): ContractAttemptRecord | null;
  updateAttempt(attemptId: string, patch: PendingSessionAttemptPatch): boolean;
  isExpectedLaunchSession(sessionId: string, now?: number): boolean;
  sanitizePostTurnForBuffer(input: ContractPostTurnInput): ContractPostTurnInput;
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
      readonly summary?: string | undefined;
      readonly answer?: string | undefined;
      readonly diffStat?: string | undefined;
      readonly unifiedDiff?: string | undefined;
    },
    guards?: {
      readonly expectedContractSnapshot?: ContractVerificationSnapshot | undefined;
      readonly expectedAttemptEpoch?: number | undefined;
    },
  ): ContractAttemptRecord | null;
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
    | { readonly ok: true; readonly safeWorktreePath: string; readonly headSha?: string | undefined }
    | { readonly ok: false; readonly reason: string }
  > {
    const { attempt } = input;
    if (!attempt.worktreePath || !attempt.branchName || !isSafeGitBranchName(attempt.branchName)) {
      return {
        ok: false,
        reason: `attempt "${attempt.id}" has incomplete or invalid worktree/branch metadata`,
      };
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
      return {
        ok: false,
        reason: 'worktree provisioner unavailable',
      };
    }
    let resolvedHeadSha: string | undefined;
    if (effectiveProvisioner?.verifyWorktree) {
      let projectPath: string | undefined;
      try {
        projectPath = host.resolveAuthoritativeProjectPath(input.projectId, input.projectPath);
      } catch (err) {
        return {
          ok: false,
          reason: err instanceof Error ? err.message : String(err),
        };
      }
      if (!projectPath) {
        return {
          ok: false,
          reason: 'cannot verify managed worktree without a registered project path',
        };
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
            verified.branch && verified.branch !== attempt.branchName
              ? `branch mismatch (expected ${attempt.branchName}, got ${verified.branch})`
              : 'worktree invalid'
          ),
        };
      }
      if (verified.clean === false) {
        return {
          ok: false,
          reason: verified.reason ?? 'Worktree has uncommitted or untracked changes; commit all changes before verification or merge',
        };
      }
      if (verified.headSha !== undefined) {
        if (!isValidGitCommitSha(verified.headSha)) {
          return {
            ok: false,
            reason: 'Worktree verification returned invalid HEAD commit SHA',
          };
        }
        resolvedHeadSha = verified.headSha.trim();
      }
    }

    const gitState = await inspectGitWorktreeState(safeWorktreePath, host.isOsContainmentRequired());
    if (!gitState.isGitRepo) {
      return {
        ok: false,
        reason: gitState.reason ?? 'Worktree is not a valid git repository (.git missing)',
      };
    }
    if (!gitState.clean) {
      return {
        ok: false,
        reason: gitState.reason ?? 'Worktree has uncommitted or untracked changes',
      };
    }
    if (!gitState.headSha) {
      return {
        ok: false,
        reason: gitState.reason ?? 'Missing committed HEAD SHA in worktree',
      };
    }
    if (!gitState.branch) {
      return {
        ok: false,
        reason: `Worktree HEAD is detached (expected branch ${attempt.branchName})`,
      };
    }
    if (gitState.branch !== attempt.branchName) {
      return {
        ok: false,
        reason: `Worktree branch mismatch (expected ${attempt.branchName}, got ${gitState.branch})`,
      };
    }
    if (resolvedHeadSha && resolvedHeadSha !== gitState.headSha) {
      return {
        ok: false,
        reason: `Worktree HEAD SHA mismatch (provisioner reported ${resolvedHeadSha}, git HEAD is ${gitState.headSha})`,
      };
    }
    resolvedHeadSha = gitState.headSha;

    return {
      ok: true,
      safeWorktreePath,
      headSha: resolvedHeadSha,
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
      return { ok: false, reason: 'Missing committed HEAD SHA in worktree' };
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
    const postState = await inspectGitWorktreeState(wtCheck.safeWorktreePath, requireContainment);
    if (
      !postState.isGitRepo
      || !postState.clean
      || postState.headSha !== wtCheck.headSha
      || postState.branch !== input.attempt.branchName
    ) {
      return {
        ok: false,
        reason: postState.reason ?? 'Worktree state changed during artifact verification (TOCTOU)',
      };
    }
    return {
      ok: true,
      safeWorktreePath: wtCheck.safeWorktreePath,
      headSha: wtCheck.headSha,
      proof,
    };
  }

  /**
   * Verify a Best-of-N attempt and transition its `verificationStatus` from `'pending'` to `'passed' | 'failed'`.
   * Runs `verifyWorkspaceArtifacts` when artifact paths are specified (or configured on the contract),
   * or honors explicit status/evidence verification.
   */
export function verifyAttemptImpl(
  host: ContractVerificationHost,
  attemptId: string, opts?: VerifyAttemptOptions): VerifyAttemptResult {
    const attempt = host.getAttempt(attemptId);
    if (!attempt) throw new Error(`Contract attempt not found: ${attemptId}`);
    const detail = host.getContractDetail(attempt.contractId);
    if (!detail) throw new Error(`Contract not found: ${attempt.contractId}`);
    if (detail.contract.status === 'cancelled') {
      throw new Error(`Contract "${attempt.contractId}" is cancelled and cannot verify attempts`);
    }
    if (detail.contract.status === 'completed') {
      throw new Error(`Contract "${attempt.contractId}" is already completed and cannot verify attempts`);
    }
    if (isFixRoundBudgetExhausted(detail.contract.status, detail.contract.fixRounds, detail.contract.maxFixRounds)) {
      throw new Error(
        `Contract "${attempt.contractId}" has exhausted its fix-round budget (${detail.contract.fixRounds}/${detail.contract.maxFixRounds})`,
      );
    }

    const explicitFailed = opts?.status === 'failed';
    const explicitPaths = opts?.touchedPaths && opts.touchedPaths.length > 0 ? opts.touchedPaths : undefined;
    const contractPaths = detail.contract.expectedArtifacts.length > 0 ? detail.contract.expectedArtifacts : undefined;
    const digestKeys = opts?.expectedDigests ? Object.keys(opts.expectedDigests) : [];
    if ((opts?.touchedPaths?.length ?? 0) > MAX_PROOF_PATHS || digestKeys.length > MAX_PROOF_PATHS) {
      throw new Error(`Artifact verification input exceeds maximum allowed count (${MAX_PROOF_PATHS})`);
    }
    const hasExplicitArtifactInputs = Boolean(explicitPaths || digestKeys.length > 0);
    // Explicit status: 'failed' must NEVER run unverified working-tree artifact checks or
    // persist a `verified = 1` proof record; validate combined path count and skip disk proof.
    if (explicitFailed && hasExplicitArtifactInputs) {
      const combinedCount = new Set([...(contractPaths ?? []), ...(explicitPaths ?? []), ...digestKeys]).size;
      if (combinedCount > MAX_PROOF_PATHS) {
        throw new Error(`Combined artifact verification paths exceed maximum allowed count (${MAX_PROOF_PATHS})`);
      }
    }
    const pathsToVerify = explicitFailed
      ? undefined
      : (contractPaths || hasExplicitArtifactInputs
          ? [...new Set([...(contractPaths ?? []), ...(explicitPaths ?? []), ...digestKeys])]
          : undefined);
    if (pathsToVerify && pathsToVerify.length > MAX_PROOF_PATHS) {
      throw new Error(`Combined artifact verification paths exceed maximum allowed count (${MAX_PROOF_PATHS})`);
    }

    const hasWorktreeMeta = attempt.worktreePath !== undefined || attempt.branchName !== undefined;
    if (hasWorktreeMeta && !explicitFailed) {
      if (!attempt.worktreePath || !attempt.branchName || !isSafeGitBranchName(attempt.branchName)) {
        throw new Error(
          `Forbidden: attempt "${attempt.id}" has incomplete or invalid worktree/branch metadata and cannot be certified as "passed"`,
        );
      }
      if (!pathsToVerify || pathsToVerify.length === 0) {
        throw new Error(
          `Forbidden: cannot certify worktree-backed attempt "${attempt.id}" as "passed" without verified artifact paths (expectedArtifacts, touchedPaths, or expectedDigests)`,
        );
      }
      if (!isValidGitCommitSha(opts?.verifiedHeadSha) || !opts?.precomputedProof) {
        throw new Error(
          `Forbidden: worktree-backed attempt "${attempt.id}" must be verified against committed HEAD blobs via contracts.verifyAttempt / verifyWorktreeAttemptArtifacts`,
        );
      }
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

    const evidenceSummary = opts?.evidence !== undefined && opts.evidence.trim().length > 0
      ? redactLocalText(opts.evidence.trim())
      : undefined;

    if (opts?.workspaceRoot !== undefined && (!pathsToVerify || pathsToVerify.length === 0)) {
      host.resolveAuthoritativeWorkspaceRoot(detail.contract.projectId, attempt, opts.workspaceRoot);
    }

    if (pathsToVerify && pathsToVerify.length > 0) {
      const workspaceRoot = host.resolveAuthoritativeWorkspaceRoot(
        detail.contract.projectId,
        attempt,
        opts?.workspaceRoot,
      );
      let proof = opts?.precomputedProof ?? verifyWorkspaceArtifacts(workspaceRoot, pathsToVerify, opts?.expectedDigests);
      if (proof.verified && unknownDecisionId !== undefined) {
        proof = {
          verified: false,
          artifacts: proof.artifacts,
          failureCode: 'unknown-decision-id',
          reason: `Referenced judgment decisionId not found in local decision log: ${redactLocalText(unknownDecisionId)}`,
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
      const safeWorkspaceRoot = redactLocalText(workspaceRoot);
      const safeDecisionIds = decisionIds.map((d) => redactLocalText(d));
      host.db.transaction(() => {
        host.assertContractVerificationSnapshotUnchanged(attempt.contractId, opts?.expectedContractSnapshot);
        if (opts?.expectedAttemptEpoch !== undefined && host.getAttemptEpoch(attempt.id) !== opts.expectedAttemptEpoch) {
          throw new StaleVerificationError(
            `Attempt "${attempt.id}" state changed concurrently while verification was in flight; re-run verification`,
          );
        }
        const current = host.db.query<{ status: string; fix_rounds: number | null; max_fix_rounds: number | null }, [string]>(
          'SELECT status, fix_rounds, max_fix_rounds FROM mod_contracts WHERE id = ?',
        ).get(attempt.contractId);
        if (!current) throw new Error(`Contract not found: ${attempt.contractId}`);
        if (current.status === 'cancelled') {
          throw new Error(`Contract "${attempt.contractId}" is cancelled and cannot verify attempts`);
        }
        if (current.status === 'completed') {
          throw new Error(`Contract "${attempt.contractId}" is already completed and cannot verify attempts`);
        }
        const maxFixRounds = current.max_fix_rounds ?? 3;
        let fixRounds = current.fix_rounds ?? 0;
        if (isFixRoundBudgetExhausted(current.status, fixRounds, maxFixRounds)) {
          throw new Error(`Contract "${attempt.contractId}" has exhausted its fix-round budget (${fixRounds}/${maxFixRounds})`);
        }
        if (nextStatus === 'failed') {
          fixRounds += 1;
          if (fixRounds >= maxFixRounds) {
            host.db.query("UPDATE mod_contracts SET fix_rounds = ?, status = 'failed', updated_at = ? WHERE id = ?")
              .run(fixRounds, now, attempt.contractId);
          } else {
            host.db.query('UPDATE mod_contracts SET fix_rounds = ?, updated_at = ? WHERE id = ?')
              .run(fixRounds, now, attempt.contractId);
          }
        }
        host.db.query(`
          INSERT INTO mod_contract_proofs (
            id, contract_id, attempt_id, workspace_root, verified_head_sha, artifacts_json, decision_ids_json, verified, failure_code, created_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          proofId,
          attempt.contractId,
          attempt.id,
          safeWorkspaceRoot,
          normalizedVerifiedHeadSha ?? null,
          JSON.stringify(proof.artifacts),
          JSON.stringify(safeDecisionIds),
          nextStatus === 'passed' && proof.verified ? 1 : 0,
          proof.failureCode ?? null,
          now,
        );
        host.db.query(`
          UPDATE mod_contract_attempts
          SET verification_status = ?,
              verified_head_sha = ?,
              summary = COALESCE(?, summary)
          WHERE id = ?
        `).run(nextStatus, normalizedVerifiedHeadSha ?? null, evidenceSummary ?? null, attempt.id);
        host.bumpAttemptEpoch(attempt.id);
      }).immediate();
      const refreshed = host.getAttempt(attempt.id)!;
      return {
        attempt: refreshed,
        verificationStatus: nextStatus,
        proof: {
          id: proofId,
          contractId: attempt.contractId,
          attemptId: attempt.id,
          workspaceRoot: safeWorkspaceRoot,
          ...(normalizedVerifiedHeadSha ? { verifiedHeadSha: normalizedVerifiedHeadSha } : {}),
          proof,
          decisionIds: safeDecisionIds,
          createdAt: now,
        },
      };
    }

    const nextStatus: 'passed' | 'failed' = explicitFailed || unknownDecisionId !== undefined
      ? 'failed'
      : (opts?.status ?? 'passed');
    const effectiveSummary = unknownDecisionId !== undefined
      ? `Referenced judgment decisionId not found in local decision log: ${redactLocalText(unknownDecisionId)}`
      : evidenceSummary;
    const now = Date.now();
    host.db.transaction(() => {
      host.assertContractVerificationSnapshotUnchanged(attempt.contractId, opts?.expectedContractSnapshot);
      if (opts?.expectedAttemptEpoch !== undefined && host.getAttemptEpoch(attempt.id) !== opts.expectedAttemptEpoch) {
        throw new StaleVerificationError(
          `Attempt "${attempt.id}" state changed concurrently while verification was in flight; re-run verification`,
        );
      }
      const current = host.db.query<{ status: string; fix_rounds: number | null; max_fix_rounds: number | null }, [string]>(
        'SELECT status, fix_rounds, max_fix_rounds FROM mod_contracts WHERE id = ?',
      ).get(attempt.contractId);
      if (!current) throw new Error(`Contract not found: ${attempt.contractId}`);
      if (current.status === 'cancelled') {
        throw new Error(`Contract "${attempt.contractId}" is cancelled and cannot verify attempts`);
      }
      if (current.status === 'completed') {
        throw new Error(`Contract "${attempt.contractId}" is already completed and cannot verify attempts`);
      }
      const maxFixRounds = current.max_fix_rounds ?? 3;
      let fixRounds = current.fix_rounds ?? 0;
      if (isFixRoundBudgetExhausted(current.status, fixRounds, maxFixRounds)) {
        throw new Error(`Contract "${attempt.contractId}" has exhausted its fix-round budget (${fixRounds}/${maxFixRounds})`);
      }
      if (nextStatus === 'failed') {
        fixRounds += 1;
        if (fixRounds >= maxFixRounds) {
          host.db.query("UPDATE mod_contracts SET fix_rounds = ?, status = 'failed', updated_at = ? WHERE id = ?")
            .run(fixRounds, now, attempt.contractId);
        } else {
          host.db.query('UPDATE mod_contracts SET fix_rounds = ?, updated_at = ? WHERE id = ?')
            .run(fixRounds, now, attempt.contractId);
        }
      }
      host.db.query(`
        UPDATE mod_contract_attempts
        SET verification_status = ?,
            verified_head_sha = CASE WHEN ? = 'failed' THEN NULL ELSE verified_head_sha END,
            summary = COALESCE(?, summary)
        WHERE id = ?
      `).run(nextStatus, nextStatus, effectiveSummary ?? null, attempt.id);
      host.bumpAttemptEpoch(attempt.id);
    }).immediate();
    const refreshed = host.getAttempt(attempt.id)!;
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
    const summaryText = input.content.slice(0, 600) || `Turn ${input.status}`;
    if (!attempt) {
      // Only buffer early post-turn payloads for explicitly expected or active contract launches
      // so non-contract daemon turns are never stored in memory or replayed onto unrelated attempts.
      const now = Date.now();
      if (!host.isExpectedLaunchSession(input.sessionId, now)) {
        return null;
      }
      host.pendingPostTurns.delete(input.sessionId);
      host.pendingPostTurns.set(input.sessionId, {
        input: host.sanitizePostTurnForBuffer(input),
        bufferedAt: now,
      });
      while (host.pendingPostTurns.size > MAX_PENDING_LAUNCH_BUFFERS) {
        const oldest = host.pendingPostTurns.keys().next().value;
        if (oldest === undefined) break;
        host.pendingPostTurns.delete(oldest);
      }
      return null;
    }

    const detail = host.getContractDetail(attempt.contractId);
    if (!detail || isTerminalContractStatus(detail.contract.status)) return null;
    if (isFixRoundBudgetExhausted(detail.contract.status, detail.contract.fixRounds, detail.contract.maxFixRounds)) {
      return null;
    }

    if (input.status !== 'completed') {
      // Immediately supersede any in-flight async verification for this attempt before failing.
      host.bumpAttemptEpoch(attempt.id);
      return host.failAttemptAndConsumeFixRound(attempt.contractId, attempt.id, {
        summary: summaryText,
        answer: input.content,
      });
    }

    const contractSnap = host.captureContractVerificationSnapshot(attempt.contractId);
    if (!contractSnap) return null;
    const myEpoch = host.bumpAttemptEpoch(attempt.id);
    const isStillCurrent = (): boolean =>
      host.getGeneration() === gen
      && host.getAttemptEpoch(attempt.id) === myEpoch
      && host.matchesContractVerificationSnapshot(attempt.contractId, contractSnap);
    const guardOpts = {
      expectedContractSnapshot: contractSnap,
      expectedAttemptEpoch: myEpoch,
    } as const;

    const projectPath = host.resolveProjectPath
      ? host.resolveProjectPath(detail.contract.projectId)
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
      let diffTouchedPaths: readonly string[] = [];

      if (hasWorktreeMeta) {
        if (!attempt.worktreePath || !attempt.branchName || !isSafeGitBranchName(attempt.branchName)) {
          return host.failAttemptAndConsumeFixRound(
            attempt.contractId,
            attempt.id,
            { summary: `${summaryText}\n[worktree verification failed: invalid worktree or branch metadata]`.slice(0, 600) },
            guardOpts,
          );
        }
        if (!projectPath) {
          return host.failAttemptAndConsumeFixRound(
            attempt.contractId,
            attempt.id,
            { summary: `${summaryText}\n[worktree verification failed: unresolved project path]`.slice(0, 600) },
            guardOpts,
          );
        }
        if (!host.worktreeProvisioner) {
          return host.failAttemptAndConsumeFixRound(
            attempt.contractId,
            attempt.id,
            { summary: `${summaryText}\n[worktree verification failed: worktree provisioner unavailable]`.slice(0, 600) },
            guardOpts,
          );
        }
        // Auto-stage and commit clean non-ignored edits left in the attempt's isolated worktree
        // so valid agent work is not rejected merely because the agent did not run `git commit`.
        let canonWtPathForCommit: string;
        try {
          canonWtPathForCommit = canonicalizeExistingDir(attempt.worktreePath, 'Contract attempt worktree');
        } catch (err) {
          const safeReason = redactLocalText(err instanceof Error ? err.message : String(err));
          return host.failAttemptAndConsumeFixRound(
            attempt.contractId,
            attempt.id,
            { summary: `${summaryText}\n[worktree verification failed: ${safeReason}]`.slice(0, 600) },
            guardOpts,
          );
        }
        const autoCommitRes = await autoCommitContractWorktree(
          canonWtPathForCommit,
          attempt.branchName,
          `Contract attempt ${attempt.id}: ${attempt.label}`,
          host.isOsContainmentRequired(),
        );
        if (!isStillCurrent()) return null;
        if (!autoCommitRes.ok) {
          const safeReason = redactLocalText(autoCommitRes.reason);
          return host.failAttemptAndConsumeFixRound(
            attempt.contractId,
            attempt.id,
            { summary: `${summaryText}\n[worktree auto-commit failed: ${safeReason}]`.slice(0, 600) },
            guardOpts,
          );
        }
        const wtCheck = await verifyManagedWorktreeStateImpl(host, {
          projectId: detail.contract.projectId,
          attempt,
          projectPath,
          provisioner: host.worktreeProvisioner,
          requireProvisioner: true,
        });
        if (!isStillCurrent()) return null;
        const postVerifyDetail = host.getContractDetail(attempt.contractId);
        if (
          !postVerifyDetail
          || isTerminalContractStatus(postVerifyDetail.contract.status)
          || isFixRoundBudgetExhausted(postVerifyDetail.contract.status, postVerifyDetail.contract.fixRounds, postVerifyDetail.contract.maxFixRounds)
        ) {
          return null;
        }
        if (!wtCheck.ok) {
          const safeReason = redactLocalText(wtCheck.reason);
          return host.failAttemptAndConsumeFixRound(
            attempt.contractId,
            attempt.id,
            { summary: `${summaryText}\n[worktree verification failed: ${safeReason}]`.slice(0, 600) },
            guardOpts,
          );
        }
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
          if (!isStillCurrent()) return null;
          const postDiffDetail = host.getContractDetail(attempt.contractId);
          if (
            !postDiffDetail
            || isTerminalContractStatus(postDiffDetail.contract.status)
            || isFixRoundBudgetExhausted(postDiffDetail.contract.status, postDiffDetail.contract.fixRounds, postDiffDetail.contract.maxFixRounds)
          ) {
            return null;
          }
          const safeReason = redactLocalText(err instanceof Error ? err.message : String(err));
          return host.failAttemptAndConsumeFixRound(
            attempt.contractId,
            attempt.id,
            { summary: `${summaryText}\n[worktree diff failed: ${safeReason}]`.slice(0, 600) },
            guardOpts,
          );
        }
        if (!isStillCurrent()) return null;
        const freshDetail = host.getContractDetail(attempt.contractId);
        if (
          !freshDetail
          || isTerminalContractStatus(freshDetail.contract.status)
          || isFixRoundBudgetExhausted(freshDetail.contract.status, freshDetail.contract.fixRounds, freshDetail.contract.maxFixRounds)
        ) {
          return null;
        }
        if (diff.clean === false) {
          return host.failAttemptAndConsumeFixRound(
            attempt.contractId,
            attempt.id,
            {
              diffStat: diff.diffStat,
              unifiedDiff: diff.unifiedDiff,
              summary: `${summaryText}\n[worktree verification failed: worktree has uncommitted or untracked changes]`.slice(0, 600),
            },
            guardOpts,
          );
        }
        if (diff.headSha !== undefined) {
          if (!isValidGitCommitSha(diff.headSha)) {
            return host.failAttemptAndConsumeFixRound(
              attempt.contractId,
              attempt.id,
              {
                diffStat: diff.diffStat,
                unifiedDiff: diff.unifiedDiff,
                summary: `${summaryText}\n[worktree verification failed: invalid HEAD commit SHA from diffWorktree]`.slice(0, 600),
              },
              guardOpts,
            );
          }
          if (verifiedHeadSha && verifiedHeadSha !== diff.headSha.trim()) {
            return host.failAttemptAndConsumeFixRound(
              attempt.contractId,
              attempt.id,
              {
                diffStat: diff.diffStat,
                unifiedDiff: diff.unifiedDiff,
                summary: `${summaryText}\n[worktree verification failed: worktree HEAD changed during diff]`.slice(0, 600),
              },
              guardOpts,
            );
          }
          verifiedHeadSha = diff.headSha.trim();
        }
        if (!isStillCurrent()) return null;
        host.updateAttempt(attempt.id, {
          diffStat: diff.diffStat,
          unifiedDiff: diff.unifiedDiff,
        });
        if (diff.touchedPaths && diff.touchedPaths.length > 0) {
          diffTouchedPaths = filterNonDeletedWorktreePaths(wtCheck.safeWorktreePath, diff.touchedPaths);
        }
      }

      if (!isStillCurrent()) return null;
      const activeDetail = host.getContractDetail(attempt.contractId);
      if (
        !activeDetail
        || isTerminalContractStatus(activeDetail.contract.status)
        || isFixRoundBudgetExhausted(activeDetail.contract.status, activeDetail.contract.fixRounds, activeDetail.contract.maxFixRounds)
      ) {
        return null;
      }

      const digestKeys = input.expectedDigests ? Object.keys(input.expectedDigests) : [];
      const namedPaths = [
        ...activeDetail.contract.expectedArtifacts,
        ...(input.touchedPaths ?? []),
        ...digestKeys,
      ];
      const artifactsToVerify = [...new Set([
        ...namedPaths,
        ...diffTouchedPaths.map((path) => pathFromProject(attempt.projectFolder, path)),
      ])];

      if (artifactsToVerify.length > 0) {
        const workspaceRoot = attempt.worktreePath
          ? attemptWorkFolder(attempt.worktreePath, attempt.projectFolder)
          : projectPath;
        if (!workspaceRoot) {
          return host.failAttemptAndConsumeFixRound(
            attempt.contractId,
            attempt.id,
            { summary: `${summaryText}\n[artifact verification failed: unresolved workspace root]`.slice(0, 600) },
            guardOpts,
          );
        }
        let precomputedProof: WorkspaceArtifactProof | undefined;
        if (hasWorktreeMeta) {
          if (!safeWorktreePath || !verifiedHeadSha) {
            return host.failAttemptAndConsumeFixRound(
              attempt.contractId,
              attempt.id,
              { summary: `${summaryText}\n[worktree verification failed: missing committed HEAD SHA]`.slice(0, 600) },
              guardOpts,
            );
          }
          const requireContainment = host.isOsContainmentRequired();
          precomputedProof = await verifyGitHeadArtifacts(
            safeWorktreePath,
            verifiedHeadSha,
            namedPaths,
            input.expectedDigests,
            requireContainment,
            attempt.projectFolder,
            diffTouchedPaths,
          );
          if (!isStillCurrent()) return null;
          const postHashState = await inspectGitWorktreeState(safeWorktreePath, requireContainment);
          if (!isStillCurrent()) return null;
          if (
            !postHashState.isGitRepo
            || !postHashState.clean
            || postHashState.headSha !== verifiedHeadSha
            || postHashState.branch !== attempt.branchName
          ) {
            const safeReason = redactLocalText(postHashState.reason ?? 'Worktree state changed during verification (TOCTOU)');
            return host.failAttemptAndConsumeFixRound(
              attempt.contractId,
              attempt.id,
              { summary: `${summaryText}\n[worktree verification failed: ${safeReason}]`.slice(0, 600) },
              guardOpts,
            );
          }
        }
        try {
          const verified = verifyAttemptImpl(host, attempt.id, {
            workspaceRoot,
            touchedPaths: artifactsToVerify,
            expectedDigests: input.expectedDigests,
            ...(verifiedHeadSha ? { verifiedHeadSha } : {}),
            ...(precomputedProof ? { precomputedProof } : {}),
            expectedContractSnapshot: contractSnap,
            expectedAttemptEpoch: myEpoch,
          });
          return verified.attempt;
        } catch (err) {
          if (err instanceof StaleVerificationError) {
            return null;
          }
          const safeReason = redactLocalText(err instanceof Error ? err.message : String(err));
          return host.failAttemptAndConsumeFixRound(
            attempt.contractId,
            attempt.id,
            { summary: `${summaryText}\n[artifact verification failed: ${safeReason}]`.slice(0, 600) },
            guardOpts,
          );
        }
      }

      if (hasWorktreeMeta) {
        return host.failAttemptAndConsumeFixRound(
          attempt.contractId,
          attempt.id,
          { summary: `${summaryText}\n[artifact verification failed: worktree attempt produced no verifiable artifact paths]`.slice(0, 600) },
          guardOpts,
        );
      }

      const committed = host.db.transaction(() => {
        if (!isStillCurrent()) return false;
        const current = host.db.query<{
          status: string;
          fix_rounds: number | null;
          max_fix_rounds: number | null;
        }, [string]>(
          'SELECT status, fix_rounds, max_fix_rounds FROM mod_contracts WHERE id = ?',
        ).get(attempt.contractId);
        if (!current || isTerminalContractStatus(current.status)) return false;
        if (isFixRoundBudgetExhausted(current.status, current.fix_rounds, current.max_fix_rounds)) return false;
        host.db.query(
          "UPDATE mod_contract_attempts SET verification_status = 'passed' WHERE id = ? AND contract_id = ?",
        ).run(attempt.id, attempt.contractId);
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
      if (isFixRoundBudgetExhausted(contractRow.status, contractRow.fix_rounds, contractRow.max_fix_rounds)) return false;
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
    if (host.inFlightWinnerPicks.has(contractId)) {
      return {
        ok: false,
        merged: false,
        error: `Winner selection is already in progress for contract "${contractId}"`,
      };
    }
    host.inFlightWinnerPicks.add(contractId);
    const gen = host.getGeneration();
    try {
      const detail = host.getContractDetail(contractId);
      if (!detail) return { ok: false, merged: false, error: `Contract not found: ${contractId}` };
      if (detail.contract.status === 'cancelled') {
        return { ok: false, merged: false, error: `Contract "${contractId}" is cancelled` };
      }
      if (detail.contract.status === 'completed') {
        return { ok: false, merged: false, error: `Contract "${contractId}" is already completed` };
      }
      if (isFixRoundBudgetExhausted(detail.contract.status, detail.contract.fixRounds, detail.contract.maxFixRounds)) {
        return {
          ok: false,
          merged: false,
          error: `Contract "${contractId}" has exhausted its fix-round budget (${detail.contract.fixRounds}/${detail.contract.maxFixRounds}); amend the contract before picking a winner`,
        };
      }
      const target = detail.attempts.find((a) => a.id === attemptId);
      if (!target) return { ok: false, merged: false, error: `Attempt "${attemptId}" not found on contract "${contractId}"` };
      if (target.verificationStatus === 'failed') {
        return { ok: false, merged: false, error: `Attempt "${attemptId}" failed verification and cannot be picked as winner` };
      }
      const hasWorktreeMeta = Boolean(target.worktreePath) || Boolean(target.branchName);
      if (hasWorktreeMeta && (!target.worktreePath || !target.branchName)) {
        return {
          ok: false,
          merged: false,
          error: `Attempt "${attemptId}" has incomplete worktree/branch metadata`,
        };
      }
      const requiresVerification = detail.contract.expectedArtifacts.length > 0 || hasWorktreeMeta;
      if (requiresVerification && target.verificationStatus !== 'passed') {
        return {
          ok: false,
          merged: false,
          error: `Attempt "${attemptId}" has not passed verification (status: ${target.verificationStatus}) and cannot be picked as winner`,
        };
      }

      // Always validate any caller-supplied projectPath against the contract's authoritative registered project root
      const resolvedProjectPath = host.resolveAuthoritativeProjectPath(detail.contract.projectId, opts?.projectPath);

      if (hasWorktreeMeta && !host.worktreeProvisioner) {
        return {
          ok: false,
          merged: false,
          error: `Worktree provisioner is required to merge worktree-backed attempt "${attemptId}"`,
        };
      }

      if (target.worktreePath && target.branchName && host.worktreeProvisioner) {
        if (opts?.expectedHeadSha !== undefined && target.verifiedHeadSha !== opts.expectedHeadSha.trim()) {
          return {
            ok: false,
            merged: false,
            error: `Attempt "${attemptId}" verifiedHeadSha changed after judgment (judged ${opts.expectedHeadSha.trim()}, current ${target.verifiedHeadSha ?? 'none'}); re-judge before merging`,
          };
        }
        const projectPath = resolvedProjectPath;
        if (!projectPath) {
          return {
            ok: false,
            merged: false,
            error: `Project path is required to merge worktree-backed attempt "${attemptId}"`,
          };
        }
        if (!isSafeGitBranchName(target.branchName)) {
          throw new Error(`Forbidden: invalid git branchName on attempt "${attemptId}"`);
        }
        const wtCheck = await verifyManagedWorktreeStateImpl(host, {
          projectId: detail.contract.projectId,
          attempt: target,
          projectPath,
          provisioner: host.worktreeProvisioner,
          requireProvisioner: true,
        });
        if (!wtCheck.ok) {
          throw new Error(`Forbidden: winning attempt worktree/branch failed verification (${wtCheck.reason})`);
        }
        const safeTargetWorktree = wtCheck.safeWorktreePath;
        if (!wtCheck.headSha) {
          return {
            ok: false,
            merged: false,
            error: `Worktree verification did not resolve a committed HEAD SHA for attempt "${attemptId}"`,
          };
        }
        if (!target.verifiedHeadSha) {
          return {
            ok: false,
            merged: false,
            error: `Attempt "${attemptId}" is missing verifiedHeadSha attestation for committed branch tip; re-verify before merging`,
          };
        }
        if (target.verifiedHeadSha !== wtCheck.headSha) {
          return {
            ok: false,
            merged: false,
            error: `Worktree branch HEAD changed after verification (verified ${target.verifiedHeadSha}, current ${wtCheck.headSha}); re-verify before merging`,
          };
        }
        if (opts?.expectedHeadSha !== undefined && opts.expectedHeadSha.trim() !== wtCheck.headSha) {
          return {
            ok: false,
            merged: false,
            error: `Worktree branch HEAD changed after judgment (judged ${opts.expectedHeadSha.trim()}, current ${wtCheck.headSha}); re-judge before merging`,
          };
        }
        // Re-check contract and attempt state immediately before mutating the main repo via mergeWorktree
        if (host.getGeneration() !== gen) {
          return {
            ok: false,
            merged: false,
            error: `Contract "${contractId}" winner merge aborted: engine disposed`,
          };
        }
        const freshDetail = host.getContractDetail(contractId);
        if (!freshDetail) {
          return { ok: false, merged: false, error: `Contract not found: ${contractId}` };
        }
        if (freshDetail.contract.status === 'cancelled') {
          return { ok: false, merged: false, error: `Contract "${contractId}" is cancelled` };
        }
        if (freshDetail.contract.status === 'completed') {
          return { ok: false, merged: false, error: `Contract "${contractId}" is already completed` };
        }
        if (isFixRoundBudgetExhausted(freshDetail.contract.status, freshDetail.contract.fixRounds, freshDetail.contract.maxFixRounds)) {
          return {
            ok: false,
            merged: false,
            error: `Contract "${contractId}" has exhausted its fix-round budget (${freshDetail.contract.fixRounds}/${freshDetail.contract.maxFixRounds}); amend the contract before picking a winner`,
          };
        }
        const freshTarget = freshDetail.attempts.find((a) => a.id === attemptId);
        if (
          !freshTarget
          || freshTarget.verificationStatus !== 'passed'
          || freshTarget.worktreePath !== target.worktreePath
          || freshTarget.branchName !== target.branchName
          || freshTarget.verifiedHeadSha !== target.verifiedHeadSha
          || (opts?.expectedHeadSha !== undefined && freshTarget.verifiedHeadSha !== opts.expectedHeadSha.trim())
        ) {
          return {
            ok: false,
            merged: false,
            error: `Attempt "${attemptId}" is no longer eligible to merge`,
          };
        }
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
            error: redactLocalText(merge.error ?? (merge.conflicted ? 'Worktree merge failed due to conflicts' : 'Worktree merge failed')),
          };
        }
        if (host.getGeneration() !== gen) {
          return {
            ok: false,
            merged: true,
            error: `Contract "${contractId}" could not commit winner after merge: engine disposed`,
          };
        }
        const committed = pickWinnerImpl(host, contractId, attemptId, opts?.decisionId);
        if (!committed) {
          return {
            ok: false,
            merged: true,
            error: `Contract "${contractId}" could not commit winner after merge`,
          };
        }
        const cleanedWorktrees: string[] = [];
        for (const loser of freshDetail.attempts) {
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
      return ok ? { ok: true, merged: false } : { ok: false, merged: false };
    } finally {
      host.inFlightWinnerPicks.delete(contractId);
    }
  }

  /**
   * Host-side execution proof verification + atomic bounded fix-round loop accounting.
   */
export function verifyExecutionProofImpl(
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
  }): {
    readonly record: ContractProofRecord;
    readonly fixRounds: number;
    readonly maxFixRounds: number;
    readonly exhausted: boolean;
  } {
    const digestKeyCount = input.expectedDigests ? Object.keys(input.expectedDigests).length : 0;
    if (input.touchedPaths.length > MAX_PROOF_PATHS || digestKeyCount > MAX_PROOF_PATHS) {
      throw new Error(`Execution proof input exceeds maximum allowed count (${MAX_PROOF_PATHS})`);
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
    if (!initial) throw new Error(`Contract not found: ${input.contractId}`);
    if (initial.status === 'cancelled') {
      throw new Error(`Contract "${input.contractId}" is cancelled and cannot verify execution proof`);
    }
    if (initial.status === 'completed') {
      throw new Error(`Contract "${input.contractId}" is already completed and cannot verify execution proof`);
    }
    const initMax = initial.max_fix_rounds ?? 3;
    const initRounds = initial.fix_rounds ?? 0;
    if (isFixRoundBudgetExhausted(initial.status, initRounds, initMax)) {
      throw new Error(`Contract "${input.contractId}" has exhausted its fix-round budget (${initRounds}/${initMax})`);
    }

    const attempt = input.attemptId !== undefined ? host.getAttempt(input.attemptId) : null;
    if (input.attemptId !== undefined && !attempt) {
      throw new Error(`Attempt not found: ${redactLocalText(input.attemptId)}`);
    }
    if (attempt && attempt.contractId !== input.contractId) {
      throw new Error(`Forbidden: attempt "${redactLocalText(input.attemptId ?? attempt.id)}" does not belong to contract "${input.contractId}"`);
    }
    const attemptHasWorktree = Boolean(attempt && (attempt.worktreePath !== undefined || attempt.branchName !== undefined));
    if (attempt && attemptHasWorktree) {
      if (!attempt.worktreePath || !attempt.branchName || !isSafeGitBranchName(attempt.branchName)) {
        throw new Error(
          `Forbidden: attempt "${attempt.id}" has incomplete or invalid worktree/branch metadata and cannot be certified as "passed"`,
        );
      }
      if (!isValidGitCommitSha(input.verifiedHeadSha) || !input.precomputedProof) {
        throw new Error(
          `Forbidden: worktree-backed attempt "${attempt.id}" must be verified against committed HEAD blobs via contracts.verifyExecutionProof / verifyWorktreeAttemptArtifacts`,
        );
      }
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
      throw new Error(`Combined execution proof paths exceed maximum allowed count (${MAX_PROOF_PATHS})`);
    }
    let proof = input.precomputedProof ?? verifyWorkspaceArtifacts(authoritativeWorkspaceRoot, pathsToVerify, input.expectedDigests);
    const decisionIds = [...new Set((input.decisionIds ?? []).filter(Boolean))];
    if (proof.verified && input.hasDecisionId) {
      for (const did of decisionIds) {
        if (!input.hasDecisionId(did)) {
          proof = {
            verified: false,
            artifacts: proof.artifacts,
            failureCode: 'unknown-decision-id',
            reason: `Referenced judgment decisionId not found in local decision log: ${redactLocalText(did)}`,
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
    const safeWorkspaceRoot = redactLocalText(authoritativeWorkspaceRoot);
    const safeAttemptId = input.attemptId !== undefined ? redactLocalText(input.attemptId) : undefined;
    const safeDecisionIds = decisionIds.map((d) => redactLocalText(d));
    const committed = host.db.transaction(() => {
      host.assertContractVerificationSnapshotUnchanged(input.contractId, input.expectedContractSnapshot);
      if (
        input.attemptId !== undefined
        && input.expectedAttemptEpoch !== undefined
        && host.getAttemptEpoch(input.attemptId) !== input.expectedAttemptEpoch
      ) {
        throw new StaleVerificationError(
          `Attempt "${input.attemptId}" state changed concurrently while verification was in flight; re-run verification`,
        );
      }
      const current = host.db.query<{ status: string; fix_rounds: number | null; max_fix_rounds: number | null }, [string]>(
        'SELECT status, fix_rounds, max_fix_rounds FROM mod_contracts WHERE id = ?',
      ).get(input.contractId);
      if (!current) throw new Error(`Contract not found: ${input.contractId}`);
      if (current.status === 'cancelled') {
        throw new Error(`Contract "${input.contractId}" is cancelled and cannot verify execution proof`);
      }
      if (current.status === 'completed') {
        throw new Error(`Contract "${input.contractId}" is already completed and cannot verify execution proof`);
      }
      const maxFixRounds = current.max_fix_rounds ?? 3;
      let fixRounds = current.fix_rounds ?? 0;
      if (isFixRoundBudgetExhausted(current.status, fixRounds, maxFixRounds)) {
        throw new Error(`Contract "${input.contractId}" has exhausted its fix-round budget (${fixRounds}/${maxFixRounds})`);
      }

      let exhausted = false;
      if (!proof.verified) {
        fixRounds += 1;
        exhausted = fixRounds >= maxFixRounds;
        if (exhausted) {
          host.db.query("UPDATE mod_contracts SET fix_rounds = ?, status = 'failed', updated_at = ? WHERE id = ?")
            .run(fixRounds, now, input.contractId);
        } else {
          host.db.query('UPDATE mod_contracts SET fix_rounds = ?, updated_at = ? WHERE id = ?')
            .run(fixRounds, now, input.contractId);
        }
      }

      host.db.query(`
        INSERT INTO mod_contract_proofs (
          id, contract_id, attempt_id, workspace_root, verified_head_sha, artifacts_json, decision_ids_json, verified, failure_code, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        input.contractId,
        safeAttemptId ?? null,
        safeWorkspaceRoot,
        normalizedVerifiedHeadSha ?? null,
        JSON.stringify(proof.artifacts),
        JSON.stringify(safeDecisionIds),
        proof.verified ? 1 : 0,
        proof.failureCode ?? null,
        now,
      );
      if (input.attemptId !== undefined) {
        host.db.query(
          'UPDATE mod_contract_attempts SET verification_status = ?, verified_head_sha = ? WHERE id = ? AND contract_id = ?',
        ).run(proof.verified ? 'passed' : 'failed', normalizedVerifiedHeadSha ?? null, input.attemptId, input.contractId);
        host.bumpAttemptEpoch(input.attemptId);
      }

      return { fixRounds, maxFixRounds, exhausted };
    }).immediate();

    return {
      record: {
        id,
        contractId: input.contractId,
        ...(safeAttemptId ? { attemptId: safeAttemptId } : {}),
        workspaceRoot: safeWorkspaceRoot,
        ...(normalizedVerifiedHeadSha ? { verifiedHeadSha: normalizedVerifiedHeadSha } : {}),
        proof,
        decisionIds: safeDecisionIds,
        createdAt: now,
      },
      fixRounds: committed.fixRounds,
      maxFixRounds: committed.maxFixRounds,
      exhausted: committed.exhausted,
    };
  }
