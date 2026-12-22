import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runContained } from '@goodvibes/sandbox';
import {
  createWorktree,
  inspectWorktreeSafety,
  mergeWorktreeBranch,
  pruneOrphanManagedWorktrees,
  resolveGitRepoRoot,
} from './index.ts';

async function initRepo(dir: string): Promise<void> {
  await runContained(['git', 'init', '-b', 'main'], { cwd: dir, workspaceRoot: dir });
  await runContained(['git', 'config', 'user.email', 'test@goodvibes.local'], { cwd: dir, workspaceRoot: dir });
  await runContained(['git', 'config', 'user.name', 'GoodVibes Test'], { cwd: dir, workspaceRoot: dir });
  writeFileSync(join(dir, 'README.md'), 'initial\n', 'utf8');
  await runContained(['git', 'add', '-A'], { cwd: dir, workspaceRoot: dir });
  await runContained(['git', 'commit', '-m', 'init'], { cwd: dir, workspaceRoot: dir });
}

describe('resolveGitRepoRoot & inspectWorktreeSafety', () => {
  test('resolveGitRepoRoot finds enclosing repo root for root and nested subdirectories and returns null outside git', async () => {
    const base = mkdtempSync(join(tmpdir(), 'gv-vcs-subdir-'));
    const repo = join(base, 'monorepo');
    const nested = join(repo, 'packages', 'app', 'src');
    const nonGit = join(base, 'plain-dir');
    try {
      mkdirSync(nested, { recursive: true });
      mkdirSync(nonGit, { recursive: true });
      await initRepo(repo);

      const expectedRoot = realpathSync(repo);
      expect(await resolveGitRepoRoot(repo)).toBe(expectedRoot);
      expect(await resolveGitRepoRoot(nested)).toBe(expectedRoot);
      expect(await resolveGitRepoRoot(nonGit)).toBeNull();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('inspectWorktreeSafety detects dirty files, unmerged commits, merged branches, and detached unmerged commits', async () => {
    const base = mkdtempSync(join(tmpdir(), 'gv-vcs-safety-'));
    const repo = join(base, 'repo');
    const wtRoot = join(base, 'wts');
    try {
      mkdirSync(repo, { recursive: true });
      mkdirSync(wtRoot, { recursive: true });
      await initRepo(repo);

      const wtPath = join(wtRoot, 'wt-1');
      await createWorktree({
        repoRoot: repo,
        branchName: 'gv/subagent-safety-1',
        worktreePath: wtPath,
        ownership: 'subagent',
      });

      // 1. Brand-new clean worktree with 0 commits ahead is safe to delete
      const cleanReport = await inspectWorktreeSafety(repo, wtPath, 'gv/subagent-safety-1');
      expect(cleanReport.safeToDelete).toBe(true);
      expect(cleanReport.dirty).toBe(false);
      expect(cleanReport.dirtyFilesCount).toBe(0);
      expect(cleanReport.unmergedCommitsCount).toBe(0);

      // 2. Untracked file makes it unsafe
      writeFileSync(join(wtPath, 'draft.txt'), 'uncommitted work\n', 'utf8');
      const dirtyReport = await inspectWorktreeSafety(repo, wtPath, 'gv/subagent-safety-1');
      expect(dirtyReport.safeToDelete).toBe(false);
      expect(dirtyReport.dirty).toBe(true);
      expect(dirtyReport.dirtyFilesCount).toBe(1);
      expect(dirtyReport.unmergedCommitsCount).toBe(0);

      // 3. Committing 2 commits on the branch leaves working tree clean, yet STILL unsafe due to unmerged commits
      await runContained(['git', 'add', '-A'], { cwd: wtPath, workspaceRoot: wtPath });
      await runContained(['git', 'commit', '-m', 'unmerged 1'], { cwd: wtPath, workspaceRoot: wtPath });
      writeFileSync(join(wtPath, 'second.txt'), 'more work\n', 'utf8');
      await runContained(['git', 'add', '-A'], { cwd: wtPath, workspaceRoot: wtPath });
      await runContained(['git', 'commit', '-m', 'unmerged 2'], { cwd: wtPath, workspaceRoot: wtPath });

      const unmergedReport = await inspectWorktreeSafety(repo, wtPath, 'gv/subagent-safety-1');
      expect(unmergedReport.safeToDelete).toBe(false);
      expect(unmergedReport.dirty).toBe(false);
      expect(unmergedReport.dirtyFilesCount).toBe(0);
      expect(unmergedReport.unmergedCommitsCount).toBe(2);
      expect(unmergedReport.hasUnmergedWork).toBe(true);

      // 4. Orphan GC MUST preserve clean aged worktree when it has unmerged commits
      const prunedBeforeMerge = await pruneOrphanManagedWorktrees(repo, new Set<string>(), {
        minAgeMs: 0,
        deleteBranches: true,
      });
      expect(prunedBeforeMerge.removedWorktreePaths).toEqual([]);
      expect(prunedBeforeMerge.skippedDirtyPaths.length).toBe(1);
      expect(existsSync(wtPath)).toBe(true);

      // 5. After merging the branch into main, worktree becomes safe to delete
      const merged = await mergeWorktreeBranch(repo, 'gv/subagent-safety-1', { strategy: 'ff-only' });
      expect(merged.ok).toBe(true);
      const mergedReport = await inspectWorktreeSafety(repo, wtPath, 'gv/subagent-safety-1');
      expect(mergedReport.safeToDelete).toBe(true);
      expect(mergedReport.unmergedCommitsCount).toBe(0);

      // 6. Detached HEAD worktree with an unmerged commit is also flagged unsafe
      const detachedWt = join(wtRoot, 'wt-detached');
      await createWorktree({
        repoRoot: repo,
        branchName: 'gv/subagent-det-tmp',
        worktreePath: detachedWt,
        ownership: 'subagent',
      });
      await runContained(['git', 'checkout', '--detach', 'HEAD'], { cwd: detachedWt, workspaceRoot: detachedWt });
      writeFileSync(join(detachedWt, 'detached.txt'), 'detached commit\n', 'utf8');
      await runContained(['git', 'add', '-A'], { cwd: detachedWt, workspaceRoot: detachedWt });
      await runContained(['git', 'commit', '-m', 'detached work'], { cwd: detachedWt, workspaceRoot: detachedWt });

      const detachedReport = await inspectWorktreeSafety(repo, detachedWt);
      expect(detachedReport.safeToDelete).toBe(false);
      expect(detachedReport.unmergedCommitsCount).toBe(1);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
