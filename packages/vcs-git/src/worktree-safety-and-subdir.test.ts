import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runContained, setTrustedFolderCheck } from '@goodvibes/sandbox';
import {
  commitStaged,
  createHiddenCheckpoint,
  createWorktree,
  describeUnsavedWork,
  getGitStatus,
  inspectWorktreeSafety,
  mergeWorktreeBranch,
  pruneOrphanManagedWorktrees,
  removeManagedWorktree,
  resolveCheckpointFolders,
  resolveGitRepoRoot,
  resolveSessionGitFolders,
  restoreHiddenCheckpoint,
  revertFileChanges,
  stageFiles,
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

  test('in a folder "two\\ects", a checkpoint and a rewind leave the project "two/ects" beside it alone', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'gv-vcs-backslash-')));
    const repo = join(base, 'two\\ects');
    const other = join(base, 'two', 'ects');
    try {
      mkdirSync(repo);
      mkdirSync(other, { recursive: true });
      await initRepo(repo);
      await initRepo(other);
      writeFileSync(join(repo, 'README.md'), 'my work\n');
      writeFileSync(join(other, 'README.md'), 'work of the other project\n');

      expect(await resolveGitRepoRoot(repo)).toBe(repo);
      const checkpoint = await createHiddenCheckpoint({ cwd: repo, sessionId: 'sess-backslash', turnNumber: 1 });
      writeFileSync(join(repo, 'README.md'), 'changed since\n');
      await restoreHiddenCheckpoint({ cwd: repo, checkpoint });
      expect(readFileSync(join(repo, 'README.md'), 'utf8')).toBe('my work\n');
      expect(readFileSync(join(other, 'README.md'), 'utf8')).toBe('work of the other project\n');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('in a folder of a larger repository, status, revert, commit and rewind leave everything outside it alone', async () => {
    const base = mkdtempSync(join(tmpdir(), 'gv-vcs-folder-'));
    const repo = join(base, 'monorepo');
    const folder = join(repo, 'packages', 'app');
    const outside = join(repo, 'README.md');
    try {
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'README.md'), 'inside\n');
      await initRepo(repo);
      const before = await createHiddenCheckpoint({ cwd: folder, sessionId: 'sess-folder', turnNumber: 1 });

      writeFileSync(outside, 'my work outside\n');
      writeFileSync(join(folder, 'README.md'), 'changed inside\n');
      writeFileSync(join(folder, 'new.txt'), 'new\n');
      await runContained(['git', 'add', 'README.md'], { cwd: repo, workspaceRoot: repo });

      expect((await getGitStatus(folder)).files.map((f) => f.path).sort()).toEqual(['README.md', 'new.txt']);
      await revertFileChanges(folder, 'README.md');
      expect(readFileSync(join(folder, 'README.md'), 'utf8')).toBe('inside\n');
      expect(readFileSync(outside, 'utf8')).toBe('my work outside\n');

      await stageFiles(folder, ['new.txt']);
      await commitStaged(folder, 'only the folder');
      const committed = await runContained(['git', 'show', '--name-only', '--format='], { cwd: repo, workspaceRoot: repo });
      expect(committed.stdout.trim()).toBe('packages/app/new.txt');
      const stillStaged = await runContained(['git', 'diff', '--cached', '--name-only'], { cwd: repo, workspaceRoot: repo });
      expect(stillStaged.stdout.trim()).toBe('README.md');

      // A checkpoint of 4.3.0 names the whole repository; only the session's folder is put back.
      const folders = resolveSessionGitFolders([folder]);
      expect(await resolveCheckpointFolders(repo, folders)).toEqual([realpathSync(folder)]);
      await restoreHiddenCheckpoint({ cwd: folder, checkpoint: before });
      expect(existsSync(join(folder, 'new.txt'))).toBe(false);
      expect(readFileSync(outside, 'utf8')).toBe('my work outside\n');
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

      // 2. Untracked file makes it unsafe, also when Git is set to leave untracked files out of its status
      await runContained(['git', 'config', 'status.showUntrackedFiles', 'no'], { cwd: repo, workspaceRoot: repo });
      writeFileSync(join(wtPath, 'draft.txt'), 'uncommitted work\n', 'utf8');
      await expect(removeManagedWorktree(repo, wtPath)).rejects.toThrow('1 file that is in no commit: draft.txt');
      expect(existsSync(join(wtPath, 'draft.txt'))).toBe(true);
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

  test('a partial clone gets what it lacks from its server, with the settings of the user and only in a folder that they trust', async () => {
    const base = mkdtempSync(join(tmpdir(), 'gv-vcs-partial-'));
    const [origin, work, tree, ssh] = ['origin', 'work', 'tree', 'ssh'].map((name) => join(base, name)) as [string, string, string, string];
    const settings = join(process.env['HOME']!, '.gitconfig');
    const before = existsSync(settings) ? readFileSync(settings, 'utf8') : undefined;
    const run = async (cwd: string, ...args: string[]): Promise<void> => {
      const res = await runContained(['git', '-c', 'protocol.file.allow=always', ...args], { cwd, workspaceRoot: base });
      expect({ args, stderr: res.exitCode === 0 ? '' : res.stderr }).toEqual({ args, stderr: '' });
    };
    try {
      mkdirSync(origin);
      await initRepo(origin);
      await run(origin, 'config', 'uploadpack.allowFilter', 'true');
      await run(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
      await run(origin, 'checkout', '-b', 'side');
      writeFileSync(join(origin, 'side.txt'), 'only on the side\n');
      await run(origin, 'add', '-A');
      await run(origin, 'commit', '-m', 'side');
      await run(origin, 'checkout', 'main');
      await run(base, 'clone', '--filter=blob:none', `file://${origin}`, work);
      await run(work, 'config', 'remote.origin.url', `there:${origin}`);
      writeFileSync(ssh, '#!/bin/sh\nexec /bin/sh -c "$2"\n', { mode: 0o755 });
      writeFileSync(settings, `${before ?? ''}\n[core]\n\tsshCommand = ${ssh}\n[ssh]\n\tvariant = simple\n`);

      const add = (): Promise<unknown> => createWorktree({ repoRoot: work, branchName: 'gv/partial', worktreePath: tree, baseRef: 'origin/side' });
      await expect(add()).rejects.toThrow('"side.txt" of origin/side. GoodVibes gets them from the server only in a folder that you trust.');
      expect(existsSync(tree)).toBe(false);
      setTrustedFolderCheck(() => true);
      await add();
      expect(readFileSync(join(tree, 'side.txt'), 'utf8')).toBe('only on the side\n');
    } finally {
      setTrustedFolderCheck(() => false);
      if (before === undefined) rmSync(settings, { force: true });
      else writeFileSync(settings, before);
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('a worktree stays while something is only in one of its submodules, and goes when nothing is', async () => {
    const base = mkdtempSync(join(tmpdir(), 'gv-vcs-submodule-'));
    const lib = join(base, 'lib');
    const repo = join(base, 'repo');
    const worktree = join(base, 'worktree');
    const inLib = join(worktree, 'lib');
    const git = async (cwd: string, ...args: string[]): Promise<void> => {
      const res = await runContained(['git', '-c', 'protocol.file.allow=always', '-c', 'user.name=T', '-c', 'user.email=t@goodvibes.local', ...args], { cwd, workspaceRoot: cwd });
      if (res.exitCode !== 0) throw new Error(res.stderr);
    };
    const cleanUp = async (): Promise<string | undefined> => {
      await pruneOrphanManagedWorktrees(repo, new Set(), { minAgeMs: 0 });
      return existsSync(worktree) ? describeUnsavedWork(await inspectWorktreeSafety(repo, worktree)) : undefined;
    };
    try {
      for (const dir of [lib, repo]) {
        mkdirSync(dir);
        await initRepo(dir);
      }
      await git(repo, 'submodule', 'add', lib, 'lib');
      await git(repo, 'commit', '-m', 'with lib');
      await createWorktree({ repoRoot: repo, branchName: 'gv/subagent-lib', worktreePath: worktree, ownership: 'subagent' });
      await git(worktree, 'submodule', 'update', '--init');

      writeFileSync(join(inLib, 'new.txt'), 'new\n');
      expect(await cleanUp()).toBe('1 uncommitted file in the submodule "lib"');
      await expect(removeManagedWorktree(repo, worktree)).rejects.toThrow('in the submodule "lib"');

      await git(inLib, 'add', '-A');
      await git(inLib, 'stash');
      expect(await cleanUp()).toBe('stashed changes in the submodule "lib"');

      await git(inLib, 'stash', 'pop');
      await git(inLib, 'checkout', '-b', 'mine');
      await git(inLib, 'commit', '-m', 'mine');
      await git(inLib, 'checkout', '--detach', 'HEAD~1');
      expect(await cleanUp()).toBe('1 commit that was never pushed in the submodule "lib"');

      await git(inLib, 'push', 'origin', 'mine');
      expect(await cleanUp()).toBeUndefined();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
