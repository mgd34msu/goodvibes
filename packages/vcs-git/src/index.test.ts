import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runContained } from '@goodvibes/sandbox';
import {
  createHiddenCheckpoint,
  createWorktree,
  getGitDiff,
  getGitStatus,
  listGitBranches,
  listWorktrees,
  removeWorktree,
  restoreHiddenCheckpoint,
  revertHunkChanges,
  stageHunkChanges,
  unstageHunkChanges,
} from './index.ts';

describe('vcs-git', () => {
  test('supports status, diff, per-thread worktrees, and hidden-ref checkpoints with synchronized rollback', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-git-'));
    try {
      await runContained(['git', 'init', '-b', 'main'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'config', 'user.email', 'test@goodvibes.local'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'config', 'user.name', 'GoodVibes Test'], { cwd: dir, workspaceRoot: dir });
      writeFileSync(join(dir, 'file.txt'), 'v1\n', 'utf8');
      await runContained(['git', 'add', '-A'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'commit', '-m', 'init'], { cwd: dir, workspaceRoot: dir });

      // Hidden checkpoint at v1 + dirty change
      writeFileSync(join(dir, 'file.txt'), 'v2\n', 'utf8');
      const status = await getGitStatus(dir);
      expect(status.branch).toBe('main');
      expect(status.dirty).toBe(true);
      expect(await getGitDiff(dir)).toContain('+v2');

      const cp = await createHiddenCheckpoint({ cwd: dir, sessionId: 'sess-1', turnNumber: 1 });
      expect(cp.refName).toStartWith('refs/goodvibes/checkpoints/sess-1/');

      // Mutate file further, then test refusal when driver cannot roll back
      writeFileSync(join(dir, 'file.txt'), 'v3\n', 'utf8');
      await expect(
        restoreHiddenCheckpoint({
          cwd: dir,
          checkpoint: cp,
          rollbackDriver: async () => false,
        }),
      ).rejects.toThrow(/Driver refused/);
      expect(readFileSync(join(dir, 'file.txt'), 'utf8')).toBe('v3\n');

      // Synchronized rollback succeeds when driver agrees
      const res = await restoreHiddenCheckpoint({
        cwd: dir,
        checkpoint: cp,
        rollbackDriver: async () => true,
      });
      expect(res.driverRolledBack).toBe(true);
      expect(readFileSync(join(dir, 'file.txt'), 'utf8')).toBe('v2\n');

      // Per-thread worktree create/list/remove
      const wtPath = join(dir, '.wt-feature');
      const wt = await createWorktree({ repoRoot: dir, branchName: 'feat/test', worktreePath: wtPath });
      expect(wt.branch).toBe('feat/test');
      const all = await listWorktrees(dir);
      expect(all.length).toBe(2);
      await removeWorktree(dir, wtPath, true);
      expect((await listWorktrees(dir)).length).toBe(1);

      // Per-hunk revert reverses a single working-tree hunk (including `-- ` lines) and rejects malicious patches
      writeFileSync(join(dir, 'file.txt'), 'v1\n-- sql-comment\nextra-line\n', 'utf8');
      const diffText = await getGitDiff(dir);
      expect(diffText).toContain('+-- sql-comment');
      await revertHunkChanges(dir, diffText);
      expect(readFileSync(join(dir, 'file.txt'), 'utf8')).toBe('v1\n');
      await expect(revertHunkChanges(dir, '--- a/../etc/passwd\n+++ b/../etc/passwd\n@@ -1 +1 @@\n-a\n+b\n')).rejects.toThrow(/Unsafe hunk patch/i);
      await expect(revertHunkChanges(dir, '--- "a/\\056\\056/outside"\n+++ "b/\\056\\056/outside"\n@@ -1 +1 @@\n-a\n+b\n')).rejects.toThrow(/Hunk patch/i);
      await expect(revertHunkChanges(dir, '--- a/.git/config\n+++ b/.git/config\n@@ -1 +1 @@\n-a\n+b\n')).rejects.toThrow(/Unsafe hunk patch/i);
      await expect(revertHunkChanges(dir, 'diff --git a/file.txt b/file.txt\nold mode 120000\nnew mode 100644\n--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-a\n+b\n')).rejects.toThrow(/Hunk patch/i);

      // Per-hunk stage & unstage + staged diff mode
      writeFileSync(join(dir, 'file.txt'), 'v1\nstaged-hunk-line\n', 'utf8');
      const unstagedDiff = await getGitDiff(dir, undefined, 'unstaged');
      expect(unstagedDiff).toContain('+staged-hunk-line');
      await stageHunkChanges(dir, unstagedDiff);
      const stagedDiff = await getGitDiff(dir, undefined, 'staged');
      expect(stagedDiff).toContain('+staged-hunk-line');
      await unstageHunkChanges(dir, stagedDiff);
      expect(await getGitDiff(dir, undefined, 'staged')).toBe('');

      // Branch listing + baseRef..targetRef diff + unsafe ref rejection
      await runContained(['git', 'checkout', '--', 'file.txt'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'checkout', '-b', 'feat/compare'], { cwd: dir, workspaceRoot: dir });
      writeFileSync(join(dir, 'file.txt'), 'v1\nbranch-only-change\n', 'utf8');
      await runContained(['git', 'add', 'file.txt'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'commit', '-m', 'branch change'], { cwd: dir, workspaceRoot: dir });
      const branchInfo = await listGitBranches(dir);
      expect(branchInfo.branches).toContain('main');
      expect(branchInfo.branches).toContain('feat/compare');
      expect(branchInfo.current).toBe('feat/compare');

      const branchDiff = await getGitDiff(dir, undefined, 'head', {
        baseRef: 'main',
        targetRef: 'feat/compare',
      });
      expect(branchDiff).toContain('+branch-only-change');
      await expect(
        getGitDiff(dir, undefined, 'head', { baseRef: '--output=/tmp/pwn', targetRef: 'main' }),
      ).rejects.toThrow(/Invalid git baseRef/i);
      await expect(
        getGitDiff(dir, undefined, 'head', { baseRef: 'main..HEAD', targetRef: 'feat/compare' }),
      ).rejects.toThrow(/Invalid git baseRef/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
