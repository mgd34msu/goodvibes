import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { CheckpointRecord } from '@goodvibes/contracts';
import { assertSafeWorkspaceDir } from '@goodvibes/sandbox';
import {
  createHiddenCheckpoint,
  createSafetyCheckpoint,
  describeFailedRestore,
  execHardenedGit,
  isAtOrIn,
  listWorktrees,
  removeManagedWorktree,
  restoreHiddenCheckpoint,
  SingleRepoRestoreRollbackError,
  type KeepSafetyCheckpoints,
  type RemoveManagedWorktreeResult,
  type RollbackSyncResult,
  type StoredFiles,
  type VcsContainmentOptions,
} from './index.ts';

const COMMIT_SHA_RE = /^[0-9a-f]{7,64}$/i;
const MANAGED_SESSION_BRANCH_RE = /^gv\/[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/;

export interface MultiRepoCheckpointTarget {
  readonly cwd: string;
  readonly projectId?: string | undefined;
}

export interface CreateMultiRepoCheckpointGroupInput extends VcsContainmentOptions {
  readonly sessionId: string;
  readonly turnNumber: number;
  readonly turnId?: string | undefined;
  /** Set when the reply of that turn goes on in this message, and doesn't begin. */
  readonly messageId?: string | undefined;
  readonly label?: string | undefined;
  /** The user has asked for it, so it stays as long as the chat. */
  readonly keptByHand?: boolean | undefined;
  readonly groupId?: string | undefined;
  readonly repos: readonly MultiRepoCheckpointTarget[];
  /** Hears of a folder that no checkpoint can be made of. The others get theirs. Without it, that is an error. */
  readonly onFailed?: ((cwd: string, error: unknown) => void) | undefined;
}

export interface MultiRepoCheckpointGroupResult {
  readonly groupId: string;
  readonly checkpoints: readonly CheckpointRecord[];
}

export interface MultiRepoRestoreEntry {
  readonly cwd: string;
  readonly checkpoint: CheckpointRecord;
}

export interface RestoreMultiRepoCheckpointGroupInput extends VcsContainmentOptions {
  readonly groupId: string;
  readonly entries: readonly MultiRepoRestoreEntry[];
  readonly cleanUntracked?: boolean | undefined;
  readonly rollbackDriver?: (() => Promise<boolean>) | undefined;
  readonly keepSafetyCheckpoints?: KeepSafetyCheckpoints | undefined;
  /** Optional restore implementation override for deterministic rollback fault-injection tests. */
  readonly restoreSingleCheckpoint?: ((input: {
    readonly cwd: string;
    readonly checkpoint: CheckpointRecord;
    readonly cleanUntracked?: boolean | undefined;
    readonly skipSafetyCheckpoint?: boolean | undefined;
    readonly now?: StoredFiles | undefined;
  } & VcsContainmentOptions) => Promise<RollbackSyncResult>) | undefined;
}

export interface MultiRepoRestoreResult {
  readonly groupId: string;
  readonly driverRolledBack: boolean;
  readonly restored: readonly {
    readonly cwd: string;
    readonly checkpoint: CheckpointRecord;
    readonly result: RollbackSyncResult;
  }[];
  readonly safetyCheckpoints: readonly CheckpointRecord[];
  /** What the restore left alone because it is, or belongs to, another repository inside the folders (full paths). */
  readonly leftAlone?: readonly string[] | undefined;
  /** What stays in the folders since it can have been there at the checkpoint, which does not hold it (full paths). */
  readonly notRemoved?: readonly string[] | undefined;
  /** What was left as it is since it can't be read (full paths). */
  readonly unreadable?: readonly string[] | undefined;
}

export class MultiRepoRestoreRollbackError extends Error {
  readonly groupId: string;
  readonly failedRepoPath: string;
  readonly rolledBackRepos: readonly string[];
  readonly rollbackErrors: readonly { readonly repoPath: string; readonly error: string }[];
  readonly safetyCheckpoints: readonly CheckpointRecord[];

  constructor(input: {
    readonly groupId: string;
    readonly failedRepoPath: string;
    readonly causeMessage: string;
    readonly rolledBackRepos: readonly string[];
    readonly rollbackErrors: readonly { readonly repoPath: string; readonly error: string }[];
    readonly safetyCheckpoints: readonly CheckpointRecord[];
  }) {
    super(describeFailedRestore(input.failedRepoPath, input.causeMessage, input.rollbackErrors.map(({ repoPath, error }) => ({
      folder: repoPath,
      error,
      checkpointId: input.safetyCheckpoints.find((checkpoint) => checkpoint.repoPath === repoPath)?.id,
    }))));
    this.name = 'MultiRepoRestoreRollbackError';
    this.groupId = input.groupId;
    this.failedRepoPath = input.failedRepoPath;
    this.rolledBackRepos = input.rolledBackRepos;
    this.rollbackErrors = input.rollbackErrors;
    this.safetyCheckpoints = input.safetyCheckpoints;
  }
}

export interface SessionManagedWorktreeTarget {
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly branchName?: string | undefined;
}

export interface CleanupSessionManagedWorktreesInput extends VcsContainmentOptions {
  readonly worktrees: readonly SessionManagedWorktreeTarget[];
  readonly deleteBranches?: boolean | undefined;
  readonly force?: boolean | undefined;
}

export interface CleanupSessionManagedWorktreesResult {
  readonly removed: readonly RemoveManagedWorktreeResult[];
  readonly skipped: readonly { readonly worktreePath: string; readonly reason: string }[];
}

function pickContainment(opts?: VcsContainmentOptions): VcsContainmentOptions {
  return {
    ...(opts?.useBubblewrap !== undefined ? { useBubblewrap: opts.useBubblewrap } : {}),
    ...(opts?.requireOsContainment !== undefined ? { requireOsContainment: opts.requireOsContainment } : {}),
    ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
  };
}

async function verifyCommitExistsInRepo(
  safeCwd: string,
  commitSha: string,
  containment: VcsContainmentOptions,
): Promise<void> {
  if (!COMMIT_SHA_RE.test(commitSha)) {
    throw new Error(`Invalid checkpoint commitSha "${commitSha}" for repo "${safeCwd}"`);
  }
  const res = await execHardenedGit(safeCwd, ['rev-parse', '--verify', `${commitSha}^{commit}`], {
    ...containment,
    maxOutputBytes: 64 * 1024,
  });
  if (!res.ok) {
    throw new Error(
      `Checkpoint commit "${commitSha}" not found in "${safeCwd}": ${(res.stderr || res.stdout).trim()}`,
    );
  }
}

/**
 * Create a synchronized checkpoint group across all git repositories attached to a multi-repo session.
 * Every created `CheckpointRecord` carries the shared `groupId`, canonical `repoPath`, and optional `projectId`.
 */
export async function createMultiRepoCheckpointGroup(
  input: CreateMultiRepoCheckpointGroupInput,
): Promise<MultiRepoCheckpointGroupResult> {
  if (input.repos.length === 0) {
    throw new Error('createMultiRepoCheckpointGroup requires at least one repository');
  }
  const containment = pickContainment(input);
  const groupId = input.groupId?.trim() || `cpgrp_${randomUUID().slice(0, 12)}`;

  // Validate and deduplicate canonical repository paths before mutating any refs.
  const uniqueRepos: Array<{ readonly cwd: string; readonly projectId?: string | undefined }> = [];
  const seenCwds = new Set<string>();
  for (const repo of input.repos) {
    const safeCwd = assertSafeWorkspaceDir(repo.cwd, 'multi-repo checkpoint directory');
    if (seenCwds.has(safeCwd)) continue;
    seenCwds.add(safeCwd);
    uniqueRepos.push({ cwd: safeCwd, ...(repo.projectId ? { projectId: repo.projectId } : {}) });
  }

  const checkpoints: CheckpointRecord[] = [];
  for (const repo of uniqueRepos) {
    try {
      const base = await createHiddenCheckpoint({
        cwd: repo.cwd,
        sessionId: input.sessionId,
        turnNumber: input.turnNumber,
        ...(input.turnId ? { turnId: input.turnId } : {}),
        ...(input.messageId ? { messageId: input.messageId } : {}),
        ...(input.label ? { label: input.label } : {}),
        ...(input.keptByHand ? { keptByHand: true } : {}),
        ...containment,
      });
      checkpoints.push({
        ...base,
        groupId,
        repoPath: repo.cwd,
        ...(repo.projectId ? { projectId: repo.projectId } : {}),
      });
    } catch (err) {
      if (!input.onFailed || input.signal?.aborted) throw err;
      input.onFailed(repo.cwd, err);
    }
  }

  return { groupId, checkpoints };
}

/** A folder of a chat that a checkpoint doesn't hold, with why. */
export interface FolderNotHeld {
  readonly folder: string;
  readonly why: string;
}

/** The folders a chat works in and may change. */
export interface FoldersOfChat {
  readonly inGit: readonly MultiRepoCheckpointTarget[];
  readonly others: readonly FolderNotHeld[];
}

/**
 * Makes the checkpoint that the user has asked for, of all folders of the chat together. Where the chat has none in Git,
 * it is of `cwd` alone. `asked` is the one of the folder that `cwd` lies in.
 */
export async function keepCheckpoint(
  { cwd, folders, ...input }: Omit<CreateMultiRepoCheckpointGroupInput, 'repos' | 'onFailed' | 'keptByHand'> & { readonly cwd: string; readonly folders?: FoldersOfChat | undefined },
): Promise<{ readonly asked: CheckpointRecord; readonly checkpoints: readonly CheckpointRecord[]; readonly notHeld: readonly FolderNotHeld[] }> {
  const notHeld = [...folders?.others ?? []];
  const failures: unknown[] = [];
  const { checkpoints: made } = await createMultiRepoCheckpointGroup({
    ...input,
    keptByHand: true,
    repos: folders?.inGit.length ? folders.inGit : [{ cwd }],
    onFailed: (folder, error) => {
      failures.push(error);
      notHeld.push({ folder, why: (error instanceof Error ? error.message : String(error)).trim() });
    },
  });
  // One alone is no group.
  const checkpoints = made.length === 1 ? made.map(({ groupId: _group, ...checkpoint }) => checkpoint) : made;
  const [first] = checkpoints;
  if (!first) throw failures[0];
  const here = assertSafeWorkspaceDir(cwd, 'git working directory');
  const asked = checkpoints.find(({ repoPath = '' }) => isAtOrIn(here, [repoPath]) || isAtOrIn(repoPath, [here])) ?? first;
  return { asked, checkpoints, notHeld };
}

/**
 * Atomic two-phase restore for a multi-repo checkpoint group:
 * 1. Phase 1 (Validate + Safety Capture): validates every target SHA across ALL repos and captures
 *    a pre-restore safety checkpoint in ALL repos BEFORE mutating any working tree.
 * 2. Phase 2 (Apply + Rollback on Failure): restores each repo in order; if ANY repo restore fails,
 *    rolls back every previously mutated repo to its Phase 1 safety checkpoint before throwing.
 */
export async function restoreMultiRepoCheckpointGroup(
  input: RestoreMultiRepoCheckpointGroupInput,
): Promise<MultiRepoRestoreResult> {
  if (input.entries.length === 0) {
    throw new Error('restoreMultiRepoCheckpointGroup requires at least one checkpoint entry');
  }
  const containment = pickContainment(input);

  // Phase 1a: Validate every repository path and verify every target commit SHA exists BEFORE any mutation.
  const validated: Array<{ readonly cwd: string; readonly checkpoint: CheckpointRecord }> = [];
  const seenCwds = new Set<string>();
  for (const entry of input.entries) {
    const safeCwd = assertSafeWorkspaceDir(entry.cwd, 'multi-repo restore directory');
    if (seenCwds.has(safeCwd)) {
      throw new Error(`Duplicate repository "${safeCwd}" in multi-repo restore group "${input.groupId}"`);
    }
    seenCwds.add(safeCwd);
    await verifyCommitExistsInRepo(safeCwd, entry.checkpoint.commitSha, containment);
    validated.push({ cwd: safeCwd, checkpoint: entry.checkpoint });
  }

  // Phase 1b: Capture a pre-restore safety checkpoint across ALL repos BEFORE mutating any working tree.
  // The same group can be restored more than once: what is saved each time is a group of its own.
  const safetyGroupId = `safety_${randomUUID().slice(0, 12)}`;
  const safetyByRepo: Array<{ readonly cwd: string; readonly safetyCheckpoint: CheckpointRecord; readonly files: StoredFiles }> = [];
  for (const item of validated) {
    const { checkpoint: safetyCheckpoint, files } = await createSafetyCheckpoint({
      cwd: item.cwd,
      sessionId: item.checkpoint.sessionId,
      turnNumber: 0,
      label: `Pre-restore safety checkpoint (${input.groupId})`,
      beforeRestoring: item.checkpoint.commitSha,
      ...containment,
    });
    safetyByRepo.push({
      cwd: item.cwd,
      safetyCheckpoint: {
        ...safetyCheckpoint,
        groupId: safetyGroupId,
        repoPath: item.cwd,
        ...(item.checkpoint.projectId ? { projectId: item.checkpoint.projectId } : {}),
      },
      files,
    });
  }

  const allSafetyCheckpoints = safetyByRepo.map((s) => s.safetyCheckpoint);
  input.keepSafetyCheckpoints?.(allSafetyCheckpoints);
  const rollbackRepos = async (
    targets: readonly { readonly cwd: string; readonly safetyCheckpoint: CheckpointRecord }[],
  ): Promise<{
    readonly rolledBackRepos: string[];
    readonly rollbackErrors: Array<{ readonly repoPath: string; readonly error: string }>;
  }> => {
    const rolledBackRepos: string[] = [];
    const rollbackErrors: Array<{ readonly repoPath: string; readonly error: string }> = [];
    for (const target of targets) {
      try {
        await restoreHiddenCheckpoint({
          cwd: target.cwd,
          checkpoint: target.safetyCheckpoint,
          cleanUntracked: true,
          skipSafetyCheckpoint: true,
          ...containment,
        });
        rolledBackRepos.push(target.cwd);
      } catch (rbErr) {
        rollbackErrors.push({
          repoPath: target.cwd,
          error: rbErr instanceof Error ? rbErr.message : String(rbErr),
        });
      }
    }
    return { rolledBackRepos, rollbackErrors };
  };

  // Phase 2: Mutate each repository FIRST; roll back every previously mutated repository on any mid-restore failure.
  // Only invoke irreversible `rollbackDriver()` AFTER all filesystem restores succeed.
  const restoreOne = input.restoreSingleCheckpoint ?? restoreHiddenCheckpoint;
  const restored: Array<{
    readonly cwd: string;
    readonly checkpoint: CheckpointRecord;
    readonly result: RollbackSyncResult;
  }> = [];
  const mutated: Array<{ readonly cwd: string; readonly safetyCheckpoint: CheckpointRecord }> = [];

  for (let i = 0; i < validated.length; i += 1) {
    const item = validated[i]!;
    const safety = safetyByRepo[i]!;
    try {
      const result = await restoreOne({
        cwd: item.cwd,
        checkpoint: item.checkpoint,
        cleanUntracked: input.cleanUntracked,
        skipSafetyCheckpoint: true,
        now: safety.files,
        ...containment,
      });
      mutated.push(safety);
      restored.push({
        cwd: item.cwd,
        checkpoint: item.checkpoint,
        result,
      });
    } catch (err) {
      // It has put its files back already, if it could.
      const own = err instanceof SingleRepoRestoreRollbackError ? err : undefined;
      const { rolledBackRepos, rollbackErrors } = await rollbackRepos([...(own?.rolledBack ? [] : [safety]), ...[...mutated].reverse()]);
      throw new MultiRepoRestoreRollbackError({
        groupId: input.groupId,
        failedRepoPath: item.cwd,
        causeMessage: own?.causeMessage ?? (err instanceof Error ? err.message : String(err)),
        rolledBackRepos: own?.rolledBack ? [item.cwd, ...rolledBackRepos] : rolledBackRepos,
        rollbackErrors,
        safetyCheckpoints: allSafetyCheckpoints,
      });
    }
  }

  // A driver that cannot rewind its own conversation keeps the restored files.
  const driverRolledBack = input.rollbackDriver ? await input.rollbackDriver().catch(() => false) : false;

  const inAll = (which: 'leftAlone' | 'notRemoved' | 'unreadable'): readonly string[] =>
    restored.flatMap((r) => (r.result[which] ?? []).map((path) => join(r.cwd, path)));
  const [leftAlone, notRemoved, unreadable] = [inAll('leftAlone'), inAll('notRemoved'), inAll('unreadable')];
  return {
    groupId: input.groupId,
    driverRolledBack,
    restored,
    safetyCheckpoints: allSafetyCheckpoints,
    ...(leftAlone.length > 0 ? { leftAlone } : {}),
    ...(notRemoved.length > 0 ? { notRemoved } : {}),
    ...(unreadable.length > 0 ? { unreadable } : {}),
  };
}

/**
 * Clean up all GoodVibes-managed worktrees associated with a deleted multi-repo session.
 * Delegates strictly to `removeManagedWorktree` so unmanaged user worktrees are NEVER touched,
 * and deletes branches ONLY when the checked-out branch matches a GoodVibes-managed `gv/*` prefix.
 */
export async function cleanupSessionManagedWorktrees(
  input: CleanupSessionManagedWorktreesInput,
): Promise<CleanupSessionManagedWorktreesResult> {
  const containment = pickContainment(input);
  const removed: RemoveManagedWorktreeResult[] = [];
  const skipped: Array<{ readonly worktreePath: string; readonly reason: string }> = [];
  const seen = new Set<string>();
  const wantDeleteBranches = input.deleteBranches ?? true;

  for (const target of input.worktrees) {
    const key = `${target.repoRoot}\0${target.worktreePath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      let candidateBranch = target.branchName;
      if (wantDeleteBranches && !candidateBranch) {
        try {
          const safeWt = assertSafeWorkspaceDir(target.worktreePath, 'worktreePath');
          const wts = await listWorktrees(target.repoRoot, containment);
          const matched = wts.find((wt) => {
            try {
              return !wt.isMain && assertSafeWorkspaceDir(wt.path, 'worktreePath') === safeWt;
            } catch {
              return false;
            }
          });
          if (matched?.branch && matched.branch !== 'detached') {
            candidateBranch = matched.branch;
          }
        } catch {
          // If worktree listing fails, fall through without deleting any branch
        }
      }
      const canDeleteBranch = Boolean(
        wantDeleteBranches
        && candidateBranch
        && MANAGED_SESSION_BRANCH_RE.test(candidateBranch),
      );
      const res = await removeManagedWorktree(target.repoRoot, target.worktreePath, {
        deleteBranch: canDeleteBranch,
        ...(canDeleteBranch && candidateBranch ? { branchName: candidateBranch } : {}),
        force: input.force ?? true,
        ...containment,
      });
      removed.push(res);
    } catch (err) {
      skipped.push({
        worktreePath: target.worktreePath,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { removed, skipped };
}
