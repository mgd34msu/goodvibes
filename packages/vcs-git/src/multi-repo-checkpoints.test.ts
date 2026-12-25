import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CheckpointRecord } from '@goodvibes/contracts';
import {
  cleanupSessionManagedWorktrees,
  createMultiRepoCheckpointGroup,
  createWorktree,
  markProductWorktree,
  MultiRepoRestoreRollbackError,
  restoreHiddenCheckpoint,
  restoreMultiRepoCheckpointGroup,
} from './index.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  const run = (args: string[]): void => {
    const res = Bun.spawnSync(['git', ...args], { cwd: dir, env, stdout: 'pipe', stderr: 'pipe' });
    if (res.exitCode !== 0) {
      throw new Error(`git ${args.join(' ')} failed: ${new TextDecoder().decode(res.stderr)}`);
    }
  };
  run(['init', '-b', 'main']);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  run(['add', '-A']);
  run(['commit', '-m', 'initial']);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Multi-repo atomic checkpoints & worktree cleanup', () => {
  test('atomic 2-repo checkpoint group create and restore synchronizes both repos cleanly', async () => {
    const base = makeTempDir('gv-p6-vcs-ok-');
    const repoA = join(base, 'repo-a');
    const repoB = join(base, 'repo-b');
    initGitRepo(repoA, { 'a.txt': 'v1-a\n' });
    initGitRepo(repoB, { 'b.txt': 'v1-b\n' });

    const group = await createMultiRepoCheckpointGroup({
      sessionId: 'sess_atomic',
      turnNumber: 1,
      turnId: 'turn_1',
      repos: [
        { cwd: repoA, projectId: 'proj_a' },
        { cwd: repoB, projectId: 'proj_b' },
      ],
    });
    expect(group.checkpoints).toHaveLength(2);
    expect(group.checkpoints[0]?.groupId).toBe(group.groupId);
    expect(group.checkpoints[1]?.groupId).toBe(group.groupId);
    expect(group.checkpoints[0]?.projectId).toBe('proj_a');
    expect(group.checkpoints[1]?.projectId).toBe('proj_b');

    // Mutate both repos (tracked edits + new untracked files)
    writeFileSync(join(repoA, 'a.txt'), 'v2-a\n');
    writeFileSync(join(repoA, 'extra-a.txt'), 'untracked-a\n');
    writeFileSync(join(repoB, 'b.txt'), 'v2-b\n');
    writeFileSync(join(repoB, 'extra-b.txt'), 'untracked-b\n');

    const restored = await restoreMultiRepoCheckpointGroup({
      groupId: group.groupId,
      entries: [
        { cwd: repoA, checkpoint: group.checkpoints[0]! },
        { cwd: repoB, checkpoint: group.checkpoints[1]! },
      ],
      cleanUntracked: true,
    });
    expect(restored.restored).toHaveLength(2);
    expect(restored.safetyCheckpoints).toHaveLength(2);
    expect(readFileSync(join(repoA, 'a.txt'), 'utf8')).toBe('v1-a\n');
    expect(readFileSync(join(repoB, 'b.txt'), 'utf8')).toBe('v1-b\n');
    expect(existsSync(join(repoA, 'extra-a.txt'))).toBe(false);
    expect(existsSync(join(repoB, 'extra-b.txt'))).toBe(false);
  });

  test('Phase 1 SHA validation aborts BEFORE mutating ANY repo when second repo SHA is invalid', async () => {
    const base = makeTempDir('gv-p6-vcs-val-');
    const repoA = join(base, 'repo-a');
    const repoB = join(base, 'repo-b');
    initGitRepo(repoA, { 'a.txt': 'v1-a\n' });
    initGitRepo(repoB, { 'b.txt': 'v1-b\n' });

    const group = await createMultiRepoCheckpointGroup({
      sessionId: 'sess_val',
      turnNumber: 1,
      repos: [{ cwd: repoA }, { cwd: repoB }],
    });

    writeFileSync(join(repoA, 'a.txt'), 'dirty-a\n');
    writeFileSync(join(repoB, 'b.txt'), 'dirty-b\n');

    await expect(
      restoreMultiRepoCheckpointGroup({
        groupId: group.groupId,
        entries: [
          { cwd: repoA, checkpoint: group.checkpoints[0]! },
          { cwd: repoB, checkpoint: { ...group.checkpoints[1]!, commitSha: 'f'.repeat(40) } },
        ],
      }),
    ).rejects.toThrow(/not found/i);

    // Repo A MUST NOT have been mutated!
    expect(readFileSync(join(repoA, 'a.txt'), 'utf8')).toBe('dirty-a\n');
    expect(readFileSync(join(repoB, 'b.txt'), 'utf8')).toBe('dirty-b\n');
  });

  test('mid-restore failure on second repo atomically rolls back first repo to its Phase 1 safety checkpoint', async () => {
    const base = makeTempDir('gv-p6-vcs-rb-');
    const repoA = join(base, 'repo-a');
    const repoB = join(base, 'repo-b');
    initGitRepo(repoA, { 'a.txt': 'v1-a\n' });
    initGitRepo(repoB, { 'b.txt': 'v1-b\n' });

    const group = await createMultiRepoCheckpointGroup({
      sessionId: 'sess_rb',
      turnNumber: 1,
      repos: [{ cwd: repoA }, { cwd: repoB }],
    });

    // Mutate both repos to "v2" before triggering a restore that fails on repoB
    writeFileSync(join(repoA, 'a.txt'), 'v2-before-failed-restore-a\n');
    writeFileSync(join(repoA, 'new-a.txt'), 'keep-me-on-rollback\n');
    writeFileSync(join(repoB, 'b.txt'), 'v2-before-failed-restore-b\n');

    let callCount = 0;
    let driverRollbackCalls = 0;
    let caughtError: unknown;
    try {
      await restoreMultiRepoCheckpointGroup({
        groupId: group.groupId,
        entries: [
          { cwd: repoA, checkpoint: group.checkpoints[0]! },
          { cwd: repoB, checkpoint: group.checkpoints[1]! },
        ],
        cleanUntracked: true,
        rollbackDriver: async () => {
          driverRollbackCalls += 1;
          return true;
        },
        restoreSingleCheckpoint: async (opts) => {
          callCount += 1;
          if (callCount === 1) {
            // Actually mutate repoA back to v1!
            return restoreHiddenCheckpoint(opts);
          }
          // Simulate failure on repoB mid-restore!
          throw new Error('simulated I/O failure on repo-b');
        },
      });
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError).toBeInstanceOf(MultiRepoRestoreRollbackError);
    const rbErr = caughtError as MultiRepoRestoreRollbackError;
    expect(rbErr.rollbackErrors).toHaveLength(0);
    expect(rbErr.rolledBackRepos.length).toBeGreaterThanOrEqual(2);
    // Driver rollback MUST NOT have been called when Phase 2 filesystem restore failed!
    expect(driverRollbackCalls).toBe(0);
    expect(rbErr.safetyCheckpoints).toHaveLength(2);

    // Repo A MUST be rolled back to its exact pre-restore v2 state (including untracked file)!
    expect(readFileSync(join(repoA, 'a.txt'), 'utf8')).toBe('v2-before-failed-restore-a\n');
    expect(readFileSync(join(repoA, 'new-a.txt'), 'utf8')).toBe('keep-me-on-rollback\n');
    expect(readFileSync(join(repoB, 'b.txt'), 'utf8')).toBe('v2-before-failed-restore-b\n');
  });

  test('files that cannot be put back after a failed restore are in the checkpoint that was kept, and the error names it', async () => {
    const base = makeTempDir('gv-p6-vcs-kept-');
    const repoA = join(base, 'repo-a');
    const repoB = join(base, 'repo-b');
    initGitRepo(repoA, { 'a.txt': 'start\n' });
    initGitRepo(repoB, { 'b.txt': 'start\n' });
    const group = await createMultiRepoCheckpointGroup({ sessionId: 'sess_kept', turnNumber: 1, repos: [{ cwd: repoA }, { cwd: repoB }] });
    writeFileSync(join(repoA, 'a.txt'), 'my work\n');
    writeFileSync(join(repoB, 'b.txt'), 'my work\n');

    const kept: CheckpointRecord[] = [];
    const failed: unknown = await restoreMultiRepoCheckpointGroup({
      groupId: group.groupId,
      entries: group.checkpoints.map((checkpoint) => ({ cwd: checkpoint.repoPath!, checkpoint })),
      keepSafetyCheckpoints: (checkpoints) => kept.push(...checkpoints),
      restoreSingleCheckpoint: async (opts) => {
        if (opts.checkpoint === group.checkpoints[0]) return restoreHiddenCheckpoint(opts);
        // Half done, and Git no longer works there.
        writeFileSync(join(repoB, 'b.txt'), 'half\n');
        renameSync(join(repoB, '.git'), join(repoB, 'away'));
        throw new Error('disk error');
      },
    }).catch((err: unknown) => err);

    expect(readFileSync(join(repoA, 'a.txt'), 'utf8')).toBe('my work\n');
    expect(kept).toHaveLength(2);
    const message = failed instanceof Error ? failed.message : '';
    expect(message).toContain(`"${kept[1]!.repoPath}" (checkpoint ${kept[1]!.id})`);
    expect(message).not.toContain(kept[0]!.id);

    renameSync(join(repoB, 'away'), join(repoB, '.git'));
    await restoreHiddenCheckpoint({ cwd: repoB, checkpoint: kept[1]! });
    expect(readFileSync(join(repoB, 'b.txt'), 'utf8')).toBe('my work\n');
  });

  test('cleanupSessionManagedWorktrees removes all managed multi-repo worktrees and spares unmanaged worktrees', async () => {
    const base = makeTempDir('gv-p6-vcs-wt-');
    const repoA = join(base, 'repo-a');
    const repoB = join(base, 'repo-b');
    initGitRepo(repoA, { 'a.txt': 'a\n' });
    initGitRepo(repoB, { 'b.txt': 'b\n' });

    const wtA = join(base, 'wt-a');
    const wtB = join(base, 'wt-b');
    const unmanagedWt = join(base, 'wt-user');

    await createWorktree({ repoRoot: repoA, branchName: 'gv/session-a', worktreePath: wtA });
    markProductWorktree(wtA);
    await createWorktree({ repoRoot: repoB, branchName: 'gv/session-b', worktreePath: wtB });
    markProductWorktree(wtB);
    // Unmanaged worktree created directly by the user via raw git (NOT marked with goodvibes-created marker)
    const rawWt = Bun.spawnSync(['git', 'worktree', 'add', '-b', 'user-feature', unmanagedWt], {
      cwd: repoA,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(rawWt.exitCode).toBe(0);

    const result = await cleanupSessionManagedWorktrees({
      worktrees: [
        { repoRoot: repoA, worktreePath: wtA, branchName: 'gv/session-a' },
        { repoRoot: repoB, worktreePath: wtB, branchName: 'gv/session-b' },
        { repoRoot: repoA, worktreePath: unmanagedWt, branchName: 'user-feature' },
      ],
      deleteBranches: true,
      force: true,
    });

    expect(result.removed).toHaveLength(2);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]?.reason).toMatch(/GoodVibes did not make/);
    expect(existsSync(wtA)).toBe(false);
    expect(existsSync(wtB)).toBe(false);
    expect(existsSync(unmanagedWt)).toBe(true);
  });

  test('driver rollback failure keeps every restored repo, and cleanupSessionManagedWorktrees spares non-gv/* user branches', async () => {
    const base = makeTempDir('gv-vcs-driver-rb-');
    const repoA = join(base, 'repo-a');
    const repoB = join(base, 'repo-b');
    initGitRepo(repoA, { 'a.txt': 'v1-a\n' });
    initGitRepo(repoB, { 'b.txt': 'v1-b\n' });

    const group = await createMultiRepoCheckpointGroup({
      sessionId: 'sess_drv_rb',
      turnNumber: 1,
      repos: [{ cwd: repoA }, { cwd: repoB }],
    });

    writeFileSync(join(repoA, 'a.txt'), 'v2-a\n');
    writeFileSync(join(repoB, 'b.txt'), 'v2-b\n');

    const restored = await restoreMultiRepoCheckpointGroup({
      groupId: group.groupId,
      entries: [
        { cwd: repoA, checkpoint: group.checkpoints[0]! },
        { cwd: repoB, checkpoint: group.checkpoints[1]! },
      ],
      rollbackDriver: async () => {
        throw new Error('driver rollback failed');
      },
    });

    expect(restored.driverRolledBack).toBe(false);
    expect(restored.safetyCheckpoints).toHaveLength(2);
    expect(readFileSync(join(repoA, 'a.txt'), 'utf8')).toBe('v1-a\n');
    expect(readFileSync(join(repoB, 'b.txt'), 'utf8')).toBe('v1-b\n');

    // Managed worktree checked out onto a user branch `feature/payments` MUST remove the worktree WITHOUT force-deleting the user's branch!
    const userBranchWt = join(base, 'wt-user-branch');
    await createWorktree({ repoRoot: repoA, branchName: 'feature/payments', worktreePath: userBranchWt });
    markProductWorktree(userBranchWt);

    const cleanupRes = await cleanupSessionManagedWorktrees({
      worktrees: [{ repoRoot: repoA, worktreePath: userBranchWt, branchName: 'feature/payments' }],
      deleteBranches: true,
      force: true,
    });
    expect(cleanupRes.removed).toHaveLength(1);
    expect(cleanupRes.removed[0]?.deletedBranch).toBeUndefined();
    expect(existsSync(userBranchWt)).toBe(false);

    // User branch `feature/payments` MUST still exist in git!
    const branchCheck = Bun.spawnSync(['git', 'rev-parse', '--verify', 'refs/heads/feature/payments'], {
      cwd: repoA,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(branchCheck.exitCode).toBe(0);
  });
});
