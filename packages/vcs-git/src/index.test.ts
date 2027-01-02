import { describe, expect, test } from 'bun:test';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CheckpointRecord } from '@goodvibes/contracts';
import { runContained } from '@goodvibes/sandbox';
import {
  createHiddenCheckpoint,
  createVcsGitModule,
  createWorktree,
  deleteNewFile,
  diffWorktree,
  getGitChanges,
  getGitDiff as readGitDiff,
  getGitStatus,
  isMarkedProductWorktree,
  listGitBranches,
  listWorktrees,
  pruneOrphanManagedWorktrees,
  removeManagedWorktree,
  removeWorktree,
  restoreHiddenCheckpoint,
  revertFileChanges,
  revertHunkChanges,
  stageFiles,
  stageHunkChanges,
  unstageHunkChanges,
} from './index.ts';

const getGitDiff = async (...args: Parameters<typeof readGitDiff>): Promise<string> => (await readGitDiff(...args)).diff;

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

      // Mutate file further: a driver that cannot roll back its conversation still gets the files back
      writeFileSync(join(dir, 'file.txt'), 'v3\n', 'utf8');
      const unrewound = await restoreHiddenCheckpoint({
        cwd: dir,
        checkpoint: cp,
        rollbackDriver: async () => false,
      });
      expect(unrewound.driverRolledBack).toBe(false);
      expect(readFileSync(join(dir, 'file.txt'), 'utf8')).toBe('v2\n');
      writeFileSync(join(dir, 'file.txt'), 'v3\n', 'utf8');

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

      // New files come with their contents, and looking at them leaves the staged state as it is
      writeFileSync(join(dir, 'file.txt'), 'v1\nstaged\n', 'utf8');
      await stageFiles(dir, ['file.txt']);
      writeFileSync(join(dir, 'file.txt'), 'v1\nstaged\nonly in the folder\n', 'utf8');
      writeFileSync(join(dir, 'new.txt'), '++i;\n', 'utf8');
      const stagedBefore = await getGitDiff(dir, undefined, 'staged');
      const { diff, counts } = await getGitChanges(dir, 'unstaged');
      expect(diff.split('\n').filter((line) => /^[+-][^+-]/.test(line) || line === '+++i;')).toEqual(['+only in the folder', '+++i;']);
      expect(counts).toBeUndefined();
      expect(await getGitDiff(dir, undefined, 'staged')).toBe(stagedBefore);
      expect((await getGitStatus(dir)).files.find((f) => f.path === 'new.txt')?.indexStatus).toBe('?');
      // And a deleted file stays in there beside them
      rmSync(join(dir, 'file.txt'));
      expect((await getGitChanges(dir, 'unstaged')).diff).toContain('--- a/file.txt\n+++ /dev/null');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('checkpoint restore removes post-checkpoint tracked/staged files, preserves user staged index, and supports reversible safety checkpoint', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-git-cp-'));
    try {
      await runContained(['git', 'init', '-b', 'main'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'config', 'user.email', 'test@goodvibes.local'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'config', 'user.name', 'GoodVibes Test'], { cwd: dir, workspaceRoot: dir });
      writeFileSync(join(dir, 'base.txt'), 'line1\n', 'utf8');
      writeFileSync(join(dir, 'out'), 'a file\n', 'utf8');
      await runContained(['git', 'add', '-A'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'commit', '-m', 'init'], { cwd: dir, workspaceRoot: dir });

      // Stage a user change in index BEFORE checkpoint
      writeFileSync(join(dir, 'base.txt'), 'line1\nstaged-by-user\n', 'utf8');
      await stageFiles(dir, ['base.txt']);

      // Take checkpoint
      const cp = await createHiddenCheckpoint({ cwd: dir, sessionId: 'sess-cp', turnNumber: 1 });

      // After checkpoint: add a tracked/committed file, a newly staged file, an untracked file, and a protected .env
      mkdirSync(join(dir, 'sub'), { recursive: true });
      writeFileSync(join(dir, 'sub', 'tracked-after.txt'), 'added after cp\n', 'utf8');
      await runContained(['git', 'add', 'sub/tracked-after.txt'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'commit', '-m', 'post-cp commit'], { cwd: dir, workspaceRoot: dir });

      // Stage a new user edit on base.txt that we expect the restore NOT to clobber in .git/index
      writeFileSync(join(dir, 'base.txt'), 'line1\nuser-index-preserved\n', 'utf8');
      await stageFiles(dir, ['base.txt']);
      const stagedDiffBefore = await getGitDiff(dir, 'base.txt', 'staged');
      expect(stagedDiffBefore).toContain('+user-index-preserved');

      writeFileSync(join(dir, 'staged-after.txt'), 'newly staged after cp\n', 'utf8');
      await stageFiles(dir, ['staged-after.txt']);
      writeFileSync(join(dir, 'untracked-after.txt'), 'temp\n', 'utf8');
      writeFileSync(join(dir, '.env'), 'LOCAL=1\n', 'utf8');
      // An ignored file that was staged all the same, and changed since
      writeFileSync(join(dir, '.git', 'info', 'exclude'), '*.cfg\n', 'utf8');
      writeFileSync(join(dir, 'local.cfg'), 'staged\n', 'utf8');
      await runContained(['git', 'add', '-f', 'local.cfg'], { cwd: dir, workspaceRoot: dir });
      writeFileSync(join(dir, 'local.cfg'), 'my work\n', 'utf8');
      // An ignored file in a folder that has taken the place of a file
      rmSync(join(dir, 'out'));
      mkdirSync(join(dir, 'out'));
      writeFileSync(join(dir, 'out', 'run.cfg'), 'in the way\n', 'utf8');

      // Restore checkpoint
      const res = await restoreHiddenCheckpoint({ cwd: dir, checkpoint: cp });
      expect(res.safetyCheckpoint).toBeDefined();
      expect(res.removedFiles).toContain('sub/tracked-after.txt');
      expect(res.removedFiles).toContain('staged-after.txt');
      expect(res.removedFiles).toContain('untracked-after.txt');

      // Tracked, staged, and untracked post-checkpoint files are all gone from working tree; .env is preserved
      expect(existsSync(join(dir, 'sub', 'tracked-after.txt'))).toBe(false);
      expect(existsSync(join(dir, 'staged-after.txt'))).toBe(false);
      expect(existsSync(join(dir, 'untracked-after.txt'))).toBe(false);
      expect(existsSync(join(dir, '.env'))).toBe(true);
      expect(readFileSync(join(dir, 'local.cfg'), 'utf8')).toBe('my work\n');
      expect(readFileSync(join(dir, 'out'), 'utf8')).toBe('a file\n');
      writeFileSync(join(dir, 'local.cfg'), 'overwritten\n', 'utf8');
      expect(readFileSync(join(dir, 'base.txt'), 'utf8')).toBe('line1\nstaged-by-user\n');

      // User's staged git index for base.txt was NOT clobbered!
      const stagedDiffAfter = await getGitDiff(dir, 'base.txt', 'staged');
      expect(stagedDiffAfter).toContain('+user-index-preserved');

      // Reversible rewind ("restore-the-restore") using the pre-restore safety checkpoint
      await restoreHiddenCheckpoint({
        cwd: dir,
        checkpoint: res.safetyCheckpoint!,
        skipSafetyCheckpoint: true,
      });
      expect(existsSync(join(dir, 'sub', 'tracked-after.txt'))).toBe(true);
      expect(readFileSync(join(dir, 'local.cfg'), 'utf8')).toBe('my work\n');
      expect(readFileSync(join(dir, 'out', 'run.cfg'), 'utf8')).toBe('in the way\n');
      expect(readFileSync(join(dir, 'base.txt'), 'utf8')).toBe('line1\nuser-index-preserved\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('createHiddenCheckpoint succeeds without git user.name/user.email configured', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-git-noid-'));
    try {
      await runContained(['git', 'init', '-b', 'main'], { cwd: dir, workspaceRoot: dir });
      writeFileSync(join(dir, 'hello.txt'), 'world\n', 'utf8');
      // Explicitly pass empty global config via HOME isolation (already sandboxed) and no local user.name/email
      const cp = await createHiddenCheckpoint({ cwd: dir, sessionId: 'no-id', turnNumber: 1 });
      expect(cp.commitSha).toMatch(/^[0-9a-f]{40}$/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('getGitStatus reports staged numstat, spaces in paths, renames; worktree markers & validation; getGitDiff surfaces errors', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-git-status-'));
    try {
      await runContained(['git', 'init', '-b', 'main'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'config', 'user.email', 'test@goodvibes.local'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'config', 'user.name', 'GoodVibes Test'], { cwd: dir, workspaceRoot: dir });
      writeFileSync(join(dir, 'old name.txt'), 'alpha\nbeta\n', 'utf8');
      writeFileSync(join(dir, 'staged only.txt'), 'one\n', 'utf8');
      await runContained(['git', 'add', '-A'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'commit', '-m', 'init'], { cwd: dir, workspaceRoot: dir });

      // Stage changes in `staged only.txt` (2 additions) and rename `old name.txt` -> `new name.txt`
      writeFileSync(join(dir, 'staged only.txt'), 'one\ntwo\nthree\n', 'utf8');
      await stageFiles(dir, ['staged only.txt']);
      await runContained(['git', 'mv', 'old name.txt', 'new name.txt'], { cwd: dir, workspaceRoot: dir });

      const st = await getGitStatus(dir);
      const stagedFile = st.files.find((f) => f.path === 'staged only.txt');
      expect(stagedFile).toBeDefined();
      expect(stagedFile?.additions).toBe(2);
      expect(stagedFile?.deletions).toBe(0);
      const renamed = st.files.find((f) => f.path === 'new name.txt');
      expect(renamed).toBeDefined();
      expect(renamed?.oldPath).toBe('old name.txt');
      expect(st.totalAdditions).toBe(2);

      // Worktree marker + unsafe baseRef / worktreePath rejection
      const wtPath = join(dir, '.wt-marked');
      const wt = await createWorktree({ repoRoot: dir, branchName: 'feat/marked', worktreePath: wtPath, baseRef: 'main' });
      expect(wt.markedByProduct).toBe(true);
      expect(isMarkedProductWorktree(wtPath)).toBe(true);
      await expect(
        createWorktree({ repoRoot: dir, branchName: 'feat/bad', worktreePath: join(dir, '.wt-bad'), baseRef: 'main..HEAD' }),
      ).rejects.toThrow(/Invalid git baseRef/i);
      await expect(
        createWorktree({ repoRoot: dir, branchName: 'feat/bad2', worktreePath: '/etc/evil-wt' }),
      ).rejects.toThrow(/is a system folder/i);
      await removeWorktree(dir, wtPath, true);

      // getGitDiff throws on invalid ref instead of silently returning ""
      await expect(getGitDiff(dir, undefined, 'head', { baseRef: 'nonexistent-ref-xyz' })).rejects.toThrow(/git diff failed/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('round-3 guards: assertSafeWorkspaceDir on git/checkpoints, case-insensitive .git patch guard, dangling symlink cleanup (#5, #10)', async () => {
    // #5: Refuse system root and GoodVibes product home as git cwd
    await expect(getGitStatus('/etc')).rejects.toThrow(/is a system folder/i);
    const gvHome = join(homedir(), '.goodvibes', 'v4');
    await expect(createHiddenCheckpoint({ cwd: gvHome, sessionId: 's-bad', turnNumber: 1 })).rejects.toThrow(
      /Refused access to GoodVibes product home/i,
    );
    await expect(
      restoreHiddenCheckpoint({
        cwd: '/etc',
        checkpoint: {
          id: 'cp_bad',
          sessionId: 's-bad',
          refName: 'refs/goodvibes/checkpoints/s-bad/cp_bad',
          commitSha: 'a'.repeat(40),
          label: 'bad',
          createdAt: Date.now(),
        },
        skipSafetyCheckpoint: true,
      }),
    ).rejects.toThrow(/is a system folder/i);

    const dir = mkdtempSync(join(tmpdir(), 'gv-git-r3-'));
    try {
      await runContained(['git', 'init', '-b', 'main'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'config', 'user.email', 'test@goodvibes.local'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'config', 'user.name', 'GoodVibes Test'], { cwd: dir, workspaceRoot: dir });
      writeFileSync(join(dir, 'base.txt'), 'v1\n', 'utf8');
      await runContained(['git', 'add', '-A'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'commit', '-m', 'init'], { cwd: dir, workspaceRoot: dir });

      // #5: Case-insensitive `.GIT` / `.Git` hunk patch path must be refused
      const upperGitPatch = [
        '--- a/.GIT/config',
        '+++ b/.GIT/config',
        '@@ -1 +1 @@',
        '-a',
        '+b',
      ].join('\n');
      await expect(stageHunkChanges(dir, upperGitPatch)).rejects.toThrow(/Unsafe hunk patch target path/i);

      // #10d: restoreHiddenCheckpoint removes post-checkpoint dangling symlinks via lstatSync
      const cp = await createHiddenCheckpoint({ cwd: dir, sessionId: 's-dangling', turnNumber: 1 });
      const danglingPath = join(dir, 'dangling-after.link');
      symlinkSync(join(dir, 'does-not-exist-target'), danglingPath);
      expect(lstatSync(danglingPath).isSymbolicLink()).toBe(true);

      const res = await restoreHiddenCheckpoint({
        cwd: dir,
        checkpoint: cp,
        skipSafetyCheckpoint: true,
      });
      expect(res.removedFiles).toContain('dangling-after.link');
      expect(() => lstatSync(danglingPath)).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('restoreHiddenCheckpoint skips intermediate symlink directories and handles directory replacement without EISDIR', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-git-r4-'));
    const outside = mkdtempSync(join(tmpdir(), 'gv-git-r4-out-'));
    try {
      await runContained(['git', 'init', '-b', 'main'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'config', 'user.email', 'test@goodvibes.local'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'config', 'user.name', 'GoodVibes Test'], { cwd: dir, workspaceRoot: dir });
      writeFileSync(join(dir, 'base.txt'), 'v1\n', 'utf8');
      await runContained(['git', 'add', '-A'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'commit', '-m', 'init'], { cwd: dir, workspaceRoot: dir });

      const cp = await createHiddenCheckpoint({ cwd: dir, sessionId: 's-r4', turnNumber: 1 });

      // 1. Tracked post-checkpoint path whose parent directory is later replaced with a symlink escaping the repo
      mkdirSync(join(dir, 'swapdir'), { recursive: true });
      writeFileSync(join(dir, 'swapdir', 'victim.txt'), 'tracked-post-cp\n', 'utf8');
      await stageFiles(dir, ['swapdir/victim.txt']);
      rmSync(join(dir, 'swapdir'), { recursive: true, force: true });

      writeFileSync(join(outside, 'victim.txt'), 'outside-must-survive\n', 'utf8');
      symlinkSync(outside, join(dir, 'swapdir'));

      // 2. Tracked post-checkpoint file replaced on disk by a directory (previously threw EISDIR on rmSync without recursive)
      writeFileSync(join(dir, 'became-dir'), 'was-a-file\n', 'utf8');
      await stageFiles(dir, ['became-dir']);
      rmSync(join(dir, 'became-dir'));
      mkdirSync(join(dir, 'became-dir', 'nested'), { recursive: true });
      writeFileSync(join(dir, 'became-dir', 'nested', 'child.txt'), 'nested\n', 'utf8');

      const res = await restoreHiddenCheckpoint({
        cwd: dir,
        checkpoint: cp,
        skipSafetyCheckpoint: true,
      });

      // Outside target through intermediate symlink dir MUST NOT be deleted
      expect(existsSync(join(outside, 'victim.txt'))).toBe(true);
      expect(readFileSync(join(outside, 'victim.txt'), 'utf8')).toBe('outside-must-survive\n');
      expect(res.removedFiles).not.toContain('swapdir/victim.txt');

      // Directory replacement must be cleaned cleanly without EISDIR
      expect(res.removedFiles).toContain('became-dir/nested/child.txt');
      expect(existsSync(join(dir, 'became-dir'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test('checkpoint create and restore use private temp dirs and leave zero gv-git-idx temp dirs behind', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-git-r6-'));
    try {
      await runContained(['git', 'init', '-b', 'main'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'config', 'user.email', 'test@goodvibes.local'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'config', 'user.name', 'GoodVibes Test'], { cwd: dir, workspaceRoot: dir });
      writeFileSync(join(dir, 'file.txt'), 'state-1\n', 'utf8');
      await runContained(['git', 'add', '-A'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'commit', '-m', 'init'], { cwd: dir, workspaceRoot: dir });

      const beforeEntries = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith('gv-git-idx-') || n.startsWith('gv-index-') || n.startsWith('gv-restore-index-')));

      const cp = await createHiddenCheckpoint({ cwd: dir, sessionId: 's-r6-idx', turnNumber: 1 });
      writeFileSync(join(dir, 'file.txt'), 'state-2\n', 'utf8');
      writeFileSync(join(dir, 'extra.txt'), 'added-later\n', 'utf8');

      const restored = await restoreHiddenCheckpoint({ cwd: dir, checkpoint: cp, skipSafetyCheckpoint: true });
      expect(readFileSync(join(dir, 'file.txt'), 'utf8')).toBe('state-1\n');
      expect(existsSync(join(dir, 'extra.txt'))).toBe(false);
      expect(restored.removedFiles).toContain('extra.txt');

      const afterEntries = readdirSync(tmpdir()).filter(
        (n) => (n.startsWith('gv-git-idx-') || n.startsWith('gv-index-') || n.startsWith('gv-restore-index-')) && !beforeEntries.has(n),
      );
      expect(afterEntries).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a checkpoint after another one holds every change, whatever the settings of the repository, and going back writes only the changed files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-git-kept-index-'));
    const git = (...args: string[]) => runContained(['git', ...args], { cwd: dir, workspaceRoot: dir });
    const [changed, still, ends] = [join(dir, 'changed.txt'), join(dir, 'still.txt'), join(dir, 'ends.txt')];
    try {
      await git('init', '-b', 'main');
      await git('config', 'user.email', 'test@goodvibes.local');
      await git('config', 'user.name', 'GoodVibes Test');
      // Git stores these two with other line ends than they have.
      writeFileSync(join(dir, '.gitattributes'), 'still.txt text\nends.txt text\n');
      writeFileSync(changed, 'one');
      writeFileSync(ends, 'none\n');
      writeFileSync(still, 'a\r\nb\r\n');
      await git('add', '-A');
      await git('commit', '-m', 'init');
      for (const [key, value] of [['core.ignoreStat', 'true'], ['core.checkStat', 'minimal'], ['core.trustctime', 'false'], ['core.splitIndex', 'true'], ['index.skipHash', 'true']] as const) {
        await git('config', key, value);
      }
      const { mtimeMs: writtenAt } = lstatSync(still);
      const { atime, mtime } = lstatSync(changed);
      // Git compares times by the second. All three are to be written within one, which can take a few attempts.
      const checkpoints: CheckpointRecord[] = [];
      const secondsOfWriting = new Set<number>();
      for (let attempt = 0; attempt < 20 && secondsOfWriting.size !== 1; attempt += 1) {
        checkpoints.length = 0;
        secondsOfWriting.clear();
        for (const [i, text] of ['one', 'two', 'six'].entries()) {
          writeFileSync(changed, text);
          utimesSync(changed, atime, mtime);
          writeFileSync(ends, `${text}\r\n`);
          secondsOfWriting.add(Math.floor(lstatSync(changed).ctimeMs / 1000));
          checkpoints.push(await createHiddenCheckpoint({ cwd: dir, sessionId: 's-kept', turnNumber: i }));
        }
      }
      for (const [i, text] of [[1, 'two'], [0, 'one'], [2, 'six']] as const) {
        await restoreHiddenCheckpoint({ cwd: dir, checkpoint: checkpoints[i]! });
        expect(readFileSync(changed, 'utf8')).toBe(text);
        expect(readFileSync(ends, 'utf8')).toBe(`${text}\r\n`);
      }
      expect(readFileSync(still, 'utf8')).toBe('a\r\nb\r\n');
      expect(lstatSync(still).mtimeMs).toBe(writtenAt);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('going back to a checkpoint and undoing that never deletes files that were ignored when it was made', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-git-ignored-'));
    const git = (...args: string[]) => runContained(['git', ...args], { cwd: dir, workspaceRoot: dir });
    const put = (path: string, text: string): void => { mkdirSync(join(dir, path, '..'), { recursive: true }); writeFileSync(join(dir, path), text); };
    const files = ['.gitignore', 'made.txt', 'data.sqlite', 'node_modules/x.js', 'local.key', '.venv/lib.py'];
    const there = (): string[] => files.filter((path) => existsSync(join(dir, path)));
    try {
      await git('init', '-b', 'main');
      await git('config', 'user.email', 'test@goodvibes.local');
      await git('config', 'user.name', 'GoodVibes Test');
      put('a.txt', 'a\n');
      await git('add', '-A');
      await git('commit', '-m', 'init');

      put('.git/info/exclude', '*.key\n');
      for (const path of ['local.key', '.venv/lib.py']) put(path, 'mine\n');
      put('.venv/.gitignore', '*\n');
      const first = await createHiddenCheckpoint({ cwd: dir, sessionId: 's-ignored', turnNumber: 1 });
      put('.gitignore', 'node_modules/\ndata.sqlite\n');
      for (const path of ['node_modules/x.js', 'data.sqlite', 'made.txt', 'local.key', '.venv/lib.py']) put(path, 'changed\n');
      put('.git/info/exclude', '');
      rmSync(join(dir, '.venv/.gitignore'));

      const back = await restoreHiddenCheckpoint({ cwd: dir, checkpoint: first });
      expect(there()).toEqual(['data.sqlite', 'node_modules/x.js', 'local.key', '.venv/lib.py']);
      expect(back.notRemoved).toEqual(['.venv', 'local.key']);
      const undone = await restoreHiddenCheckpoint({ cwd: dir, checkpoint: back.safetyCheckpoint! });
      expect(there()).toEqual(files);
      expect(undone.notRemoved).toEqual(['data.sqlite', 'node_modules']);
      for (const path of files.slice(1)) expect(readFileSync(join(dir, path), 'utf8')).toBe('changed\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('applyValidatedSingleHunk rejects untrimmed patch header paths and HFS/NTFS .git path aliases', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-git-hunk-trim-'));
    try {
      await runContained(['git', 'init', '-b', 'main'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'config', 'user.email', 'test@goodvibes.local'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'config', 'user.name', 'GoodVibes Test'], { cwd: dir, workspaceRoot: dir });
      writeFileSync(join(dir, 'app.txt'), 'line1\nline2\n', 'utf8');
      await runContained(['git', 'add', '-A'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'commit', '-m', 'init'], { cwd: dir, workspaceRoot: dir });
      writeFileSync(join(dir, 'app.txt'), 'line1\nline2-mod\n', 'utf8');

      // Leading or trailing whitespace in hunk header paths MUST be rejected
      const trailingWsPatch = [
        '--- a/app.txt ',
        '+++ b/app.txt',
        '@@ -1,2 +1,2 @@',
        ' line1',
        '-line2',
        '+line2-mod',
      ].join('\n');
      await expect(stageHunkChanges(dir, trailingWsPatch)).rejects.toThrow(/Unsafe hunk patch target path/i);

      const leadingWsPatch = [
        '--- a/ app.txt',
        '+++ b/app.txt',
        '@@ -1,2 +1,2 @@',
        ' line1',
        '-line2',
        '+line2-mod',
      ].join('\n');
      await expect(stageHunkChanges(dir, leadingWsPatch)).rejects.toThrow(/Unsafe hunk patch target path/i);

      // HFS+ / NTFS `.git` aliases MUST be rejected in both hunk patches and pathspec helpers
      for (const alias of ['.gi\u200ct/config', '.git./config', 'GIT~1/config', '.git:stream/config']) {
        const aliasPatch = [
          `--- a/${alias}`,
          `+++ b/${alias}`,
          '@@ -1 +1 @@',
          '-a',
          '+b',
        ].join('\n');
        await expect(stageHunkChanges(dir, aliasPatch)).rejects.toThrow(/Unsafe hunk patch target path/i);
        await expect(revertFileChanges(dir, alias)).rejects.toThrow(/Invalid filePath/i);
      }

      // Clean single-hunk patch stages successfully using reconstructed canonical headers
      const cleanPatch = [
        '--- a/app.txt',
        '+++ b/app.txt',
        '@@ -1,2 +1,2 @@',
        ' line1',
        '-line2',
        '+line2-mod',
      ].join('\n');
      await stageHunkChanges(dir, cleanPatch);
      const cached = await runContained(['git', 'diff', '--cached'], { cwd: dir, workspaceRoot: dir });
      expect(cached.stdout).toContain('+line2-mod');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('staging or reverting one change keeps line ends and encoding, and never deletes the only copy of a new file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-git-bytes-'));
    const run = (...args: string[]): Promise<{ readonly stdout: string }> => runContained(['git', ...args], { cwd: dir, workspaceRoot: dir });
    const file = join(dir, 'café notes.txt');
    try {
      await run('init', '-b', 'main');
      await run('config', 'user.email', 'test@goodvibes.local');
      await run('config', 'user.name', 'GoodVibes Test');
      const before = Buffer.from('caf\xe9\r\nx\r\n', 'latin1');
      const after = Buffer.from('caf\xe9\r\ny\xfc\r\n', 'latin1');
      writeFileSync(file, before);
      const asNew = await getGitDiff(dir);
      expect(asNew).toContain('+x');
      await expect(revertHunkChanges(dir, asNew.slice(asNew.indexOf('--- ')))).rejects.toThrow(/no copy/);
      expect(readFileSync(file).equals(before)).toBe(true);

      await run('add', '-A');
      await run('commit', '-m', 'init');
      writeFileSync(file, after);
      const change = await getGitDiff(dir, undefined, 'unstaged');
      await stageHunkChanges(dir, change);
      expect(await getGitDiff(dir, undefined, 'unstaged')).toBe('');
      await revertHunkChanges(dir, change);
      expect(readFileSync(file).equals(before)).toBe(true);

      // Of a very long change an app has only the beginning.
      writeFileSync(file, after);
      await revertHunkChanges(dir, change.slice(0, change.indexOf('\n-x')));
      expect(readFileSync(file).equals(before)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('one change goes where it was shown, also in a file whose lines repeat', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-git-repeat-'));
    const run = (...args: string[]): Promise<{ readonly stdout: string }> => runContained(['git', ...args], { cwd: dir, workspaceRoot: dir });
    const file = join(dir, 'list.txt');
    const entries = Array.from({ length: 40 }, () => ['{', 'a', 'size 3', 'b', '}']);
    const before = `${entries.flat().join('\n')}\n`;
    const notes = 'note\n'.repeat(30);
    const alone = `${entries.with(10, ['{', 'a', 'size 4', 'b', '}']).flat().join('\n')}\n`;
    const partOf = async (mode: 'unstaged' | 'staged', nr: number): Promise<string> => {
      const [names, ...parts] = (await getGitDiff(dir, undefined, mode)).split(/^(?=@@)/m);
      return names!.slice(names!.indexOf('--- ')) + parts[nr]!;
    };
    try {
      await run('init', '-b', 'main');
      await run('config', 'user.email', 'test@goodvibes.local');
      await run('config', 'user.name', 'GoodVibes Test');
      writeFileSync(file, before);
      await run('add', '-A');
      await run('commit', '-m', 'init');
      writeFileSync(file, notes + alone);
      await stageHunkChanges(dir, await partOf('unstaged', 1));
      expect((await run('show', ':list.txt')).stdout).toBe(alone);
      await run('add', '-A');
      await unstageHunkChanges(dir, await partOf('staged', 1));
      expect((await run('show', ':list.txt')).stdout).toBe(notes + before);
      await run('reset');
      await revertHunkChanges(dir, await partOf('unstaged', 0));
      expect(readFileSync(file, 'utf8')).toBe(alone);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a new file is deleted when it is taken back, and never one that is in the last commit by now or that Git ignores', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-git-new-'));
    const run = (...args: string[]): Promise<{ readonly stdout: string }> => runContained(['git', ...args], { cwd: dir, workspaceRoot: dir });
    const file = join(dir, 'folder', 'new.txt');
    try {
      await run('init', '-b', 'main');
      await run('config', 'user.email', 'test@goodvibes.local');
      await run('config', 'user.name', 'GoodVibes Test');
      writeFileSync(join(dir, 'other.txt'), 'other\n');
      await run('add', '-A');
      await run('commit', '-m', 'init');
      mkdirSync(join(dir, 'folder'));
      writeFileSync(file, 'staged\n');
      await run('add', '-A');
      writeFileSync(file, 'changed since\n');
      await deleteNewFile(dir, 'folder/new.txt');
      expect(existsSync(join(dir, 'folder'))).toBe(false);
      expect((await run('status', '--porcelain')).stdout).toBe('');

      mkdirSync(join(dir, 'folder'));
      writeFileSync(file, 'committed\n');
      await run('add', '-A');
      await run('commit', '-m', 'more');
      writeFileSync(file, 'changed since\n');
      await expect(deleteNewFile(dir, 'folder/new.txt')).rejects.toThrow(/in the last commit by now/);
      expect(readFileSync(file, 'utf8')).toBe('changed since\n');

      writeFileSync(join(dir, '.gitignore'), 'local.txt\n');
      writeFileSync(join(dir, 'local.txt'), 'mine\n');
      await expect(deleteNewFile(dir, 'local.txt')).rejects.toThrow(/not among the changes/);
      expect(readFileSync(join(dir, 'local.txt'), 'utf8')).toBe('mine\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('reverting a renamed file brings the old one back, and loses nothing when that is not possible', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-git-rename-'));
    const run = (...args: string[]): Promise<{ readonly stdout: string }> => runContained(['git', ...args], { cwd: dir, workspaceRoot: dir });
    const oldFile = join(dir, 'old.txt');
    const newFile = join(dir, '-new.txt');
    try {
      await run('init', '-b', 'main');
      await run('config', 'user.email', 'test@goodvibes.local');
      await run('config', 'user.name', 'GoodVibes Test');
      writeFileSync(oldFile, 'committed\n');
      await run('add', '-A');
      await run('commit', '-m', 'init');
      await run('mv', '--', 'old.txt', '-new.txt');
      writeFileSync(newFile, 'edited\n');

      writeFileSync(oldFile, 'something else\n');
      await expect(revertFileChanges(dir, '-new.txt', { oldPath: 'old.txt' })).rejects.toThrow(/something new at "old.txt"/);
      expect(readFileSync(oldFile, 'utf8')).toBe('something else\n');
      expect(readFileSync(newFile, 'utf8')).toBe('edited\n');

      rmSync(oldFile);
      await revertFileChanges(dir, '-new.txt', { oldPath: 'old.txt' });
      expect(readFileSync(oldFile, 'utf8')).toBe('committed\n');
      expect(existsSync(newFile)).toBe(false);
      expect((await run('status', '--porcelain')).stdout).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a rewind never deletes repositories or linked worktrees inside the project, and names them', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-git-cp-nested-'));
    const repo = join(root, 'repo');
    const git = async (cwd: string, ...args: string[]): Promise<void> => {
      const res = await runContained(['git', '-c', 'user.name=T', '-c', 'user.email=t@goodvibes.local', ...args], { cwd, workspaceRoot: root });
      expect(res.exitCode).toBe(0);
    };
    try {
      mkdirSync(repo);
      await git(repo, 'init', '-b', 'main');
      writeFileSync(join(repo, 'app.ts'), 'before\n');
      writeFileSync(join(repo, 'slot'), 'a file of the project\n');
      await git(repo, 'add', '-A');
      await git(repo, 'commit', '-m', 'start');
      const before = await createHiddenCheckpoint({ cwd: repo, sessionId: 'sess-nested', turnNumber: 1 });

      // After the checkpoint: a clone with unsaved work, a linked worktree, a repository without a commit,
      // and a folder with a repository in it where the project had a file.
      writeFileSync(join(repo, 'app.ts'), 'after\n');
      writeFileSync(join(repo, 'made-later.ts'), 'after\n');
      await git(repo, 'clone', repo, 'vendor/clone');
      writeFileSync(join(repo, 'vendor/clone/unsaved.txt'), 'work\n');
      await git(repo, 'worktree', 'add', '-b', 'side', 'trees/side');
      writeFileSync(join(repo, 'trees/side/unsaved.txt'), 'work\n');
      mkdirSync(join(repo, 'fresh'));
      await git(join(repo, 'fresh'), 'init');
      writeFileSync(join(repo, 'fresh/unsaved.txt'), 'work\n');
      rmSync(join(repo, 'slot'));
      await git(repo, 'clone', repo, 'slot/inner');
      writeFileSync(join(repo, 'slot/inner/unsaved.txt'), 'work\n');

      const nested = ['fresh', 'slot/inner', 'trees/side', 'vendor/clone'];
      const res = await restoreHiddenCheckpoint({ cwd: repo, checkpoint: before });
      expect(res.leftAlone).toEqual(nested);
      expect(readFileSync(join(repo, 'app.ts'), 'utf8')).toBe('before\n');
      expect(existsSync(join(repo, 'made-later.ts'))).toBe(false);
      for (const dir of nested) {
        expect(existsSync(join(repo, dir, '.git'))).toBe(true);
        expect(readFileSync(join(repo, dir, 'unsaved.txt'), 'utf8')).toBe('work\n');
      }
      await expect(revertFileChanges(repo, 'slot')).rejects.toThrow('repository in it');
      expect(existsSync(join(repo, 'slot/inner/unsaved.txt'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('restoreHiddenCheckpoint preserves Git submodule working trees, local submodule edits, and submodule .git metadata', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-git-cp-submodule-'));
    const subSrc = join(root, 'sub-origin');
    const repo = join(root, 'super-repo');
    try {
      mkdirSync(subSrc, { recursive: true });
      mkdirSync(repo, { recursive: true });
      for (const dir of [subSrc, repo]) {
        await runContained(['git', 'init', '-b', 'main'], { cwd: dir, workspaceRoot: dir });
        await runContained(['git', 'config', 'user.email', 'test@goodvibes.local'], { cwd: dir, workspaceRoot: dir });
        await runContained(['git', 'config', 'user.name', 'GoodVibes Test'], { cwd: dir, workspaceRoot: dir });
      }
      writeFileSync(join(subSrc, 'lib.ts'), 'export const v = 1;\n', 'utf8');
      await runContained(['git', 'add', '.'], { cwd: subSrc, workspaceRoot: subSrc });
      await runContained(['git', 'commit', '-m', 'init submodule'], { cwd: subSrc, workspaceRoot: subSrc });

      writeFileSync(join(repo, 'app.ts'), 'console.log("v1");\n', 'utf8');
      const addSub = await runContained(
        ['git', '-c', 'protocol.file.allow=always', 'submodule', 'add', subSrc, 'deps/mysub'],
        { cwd: repo, workspaceRoot: root },
      );
      expect(addSub.exitCode).toBe(0);
      await runContained(['git', 'add', '.'], { cwd: repo, workspaceRoot: repo });
      await runContained(['git', 'commit', '-m', 'init superproject with submodule'], { cwd: repo, workspaceRoot: repo });

      // Create checkpoint while submodule exists
      const cp = await createHiddenCheckpoint({ cwd: repo, sessionId: 'sess-sub', turnNumber: 1 });

      // Mutate root file AND add local uncommitted + untracked files inside the submodule
      writeFileSync(join(repo, 'app.ts'), 'console.log("v2");\n', 'utf8');
      writeFileSync(join(repo, 'deps', 'mysub', 'lib.ts'), 'export const v = 2;\n', 'utf8');
      writeFileSync(join(repo, 'deps', 'mysub', 'local-notes.txt'), 'preserve me\n', 'utf8');
      writeFileSync(join(repo, 'deps', 'mysub', '.env.local'), 'LOCAL_ONLY=1\n', 'utf8');

      const restored = await restoreHiddenCheckpoint({
        cwd: repo,
        checkpoint: cp,
      });
      expect(restored.restoredCommitSha).toBe(cp.commitSha);

      // Superproject tracked file was restored, while the submodule working tree is 100% preserved
      expect(readFileSync(join(repo, 'app.ts'), 'utf8')).toBe('console.log("v1");\n');
      expect(readFileSync(join(repo, 'deps', 'mysub', 'lib.ts'), 'utf8')).toBe('export const v = 2;\n');
      expect(readFileSync(join(repo, 'deps', 'mysub', 'local-notes.txt'), 'utf8')).toBe('preserve me\n');
      expect(readFileSync(join(repo, 'deps', 'mysub', '.env.local'), 'utf8')).toBe('LOCAL_ONLY=1\n');
      expect(existsSync(join(repo, 'deps', 'mysub', '.git'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('OS-contained git (requireOsContainment + useBubblewrap) works across subdirectories, external linked worktrees, v4 worktrees, diffWorktree, hunks, and hidden checkpoints', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-git-bwrap-'));
    const repo = join(root, 'repo');
    const subDir = join(repo, 'packages', 'sub');
    const externalWorktreesRoot = join(root, 'data', 'worktrees');
    const externalWt = join(externalWorktreesRoot, 'wt-ext');
    const v4Wt = join(homedir(), '.goodvibes', 'v4', 'worktrees', `bwrap-test-${Date.now()}`);
    const containment = { requireOsContainment: true, useBubblewrap: true } as const;
    try {
      mkdirSync(subDir, { recursive: true });
      await runContained(['git', 'init', '-b', 'main'], { cwd: repo, workspaceRoot: repo });
      await runContained(['git', 'config', 'user.email', 'test@goodvibes.local'], { cwd: repo, workspaceRoot: repo });
      await runContained(['git', 'config', 'user.name', 'GoodVibes Test'], { cwd: repo, workspaceRoot: repo });
      writeFileSync(join(repo, 'root.txt'), 'root-v1\n', 'utf8');
      writeFileSync(join(subDir, 'nested.txt'), 'line1\nline2\n', 'utf8');
      await runContained(['git', 'add', '-A'], { cwd: repo, workspaceRoot: repo });
      await runContained(['git', 'commit', '-m', 'init'], { cwd: repo, workspaceRoot: repo });

      // 1. Subdirectory under OS containment: status, diff, hunk stage, hidden checkpoint + restore
      writeFileSync(join(subDir, 'nested.txt'), 'line1\nline2-edited\n', 'utf8');
      const subStatus = await getGitStatus(subDir, containment);
      expect(subStatus.branch).toBe('main');
      expect(subStatus.dirty).toBe(true);
      expect(subStatus.files.some((f) => f.path === 'nested.txt')).toBe(true);

      const subDiff = await getGitDiff(subDir, 'nested.txt', 'unstaged', containment);
      expect(subDiff).toContain('+line2-edited');

      const subCp = await createHiddenCheckpoint({
        cwd: subDir,
        sessionId: 'sess-bwrap-sub',
        turnNumber: 1,
        ...containment,
      });
      expect(subCp.commitSha).toMatch(/^[0-9a-f]{40}$/);

      writeFileSync(join(subDir, 'nested.txt'), 'line1\nline2-later\n', 'utf8');
      writeFileSync(join(subDir, 'extra-sub.txt'), 'temp\n', 'utf8');
      const subRestored = await restoreHiddenCheckpoint({
        cwd: subDir,
        checkpoint: subCp,
        skipSafetyCheckpoint: true,
        ...containment,
      });
      expect(subRestored.restoredCommitSha).toBe(subCp.commitSha);
      expect(readFileSync(join(subDir, 'nested.txt'), 'utf8')).toBe('line1\nline2-edited\n');
      expect(existsSync(join(subDir, 'extra-sub.txt'))).toBe(false);

      // Revert subDir change before worktree tests
      await revertFileChanges(subDir, 'nested.txt', containment);
      expect(readFileSync(join(subDir, 'nested.txt'), 'utf8')).toBe('line1\nline2\n');

      // 2. External linked worktree outside repoRoot under OS containment
      const wt = await createWorktree({
        repoRoot: repo,
        branchName: 'gv/subagent-bwrap-ext',
        worktreePath: externalWt,
        ...containment,
      });
      expect(wt.branch).toBe('gv/subagent-bwrap-ext');
      expect(wt.headSha).toMatch(/^[0-9a-f]{40}$/);
      expect(wt.markedByProduct).toBe(true);

      writeFileSync(join(externalWt, 'root.txt'), 'root-v2-in-wt\n', 'utf8');
      writeFileSync(join(externalWt, 'packages', 'sub', 'wt-new.txt'), 'hello-wt\n', 'utf8');

      const wtStatus = await getGitStatus(externalWt, containment);
      expect(wtStatus.branch).toBe('gv/subagent-bwrap-ext');
      expect(wtStatus.dirty).toBe(true);

      const wtSubStatus = await getGitStatus(join(externalWt, 'packages', 'sub'), containment);
      expect(wtSubStatus.branch).toBe('gv/subagent-bwrap-ext');

      const diffRes = await diffWorktree(repo, externalWt, containment);
      expect(diffRes.changedFiles).toContain('root.txt');
      expect(diffRes.changedFiles).toContain('packages/sub/wt-new.txt');
      expect(diffRes.unifiedDiff).toContain('+root-v2-in-wt');

      const wtCp = await createHiddenCheckpoint({
        cwd: externalWt,
        sessionId: 'sess-bwrap-wt',
        turnNumber: 1,
        ...containment,
      });
      expect(wtCp.commitSha).toMatch(/^[0-9a-f]{40}$/);
      writeFileSync(join(externalWt, 'root.txt'), 'root-v3-discard\n', 'utf8');
      await restoreHiddenCheckpoint({
        cwd: externalWt,
        checkpoint: wtCp,
        skipSafetyCheckpoint: true,
        ...containment,
      });
      expect(readFileSync(join(externalWt, 'root.txt'), 'utf8')).toBe('root-v2-in-wt\n');

      const removedExt = await removeManagedWorktree(repo, externalWt, {
        force: true,
        deleteBranch: true,
        ...containment,
      });
      expect(removedExt.deletedBranch).toBe('gv/subagent-bwrap-ext');
      expect(existsSync(externalWt)).toBe(false);

      // 3. Managed worktree under `~/.goodvibes/v4/worktrees/<slug>` (daemon production path) under OS containment
      const wtV4 = await createWorktree({
        repoRoot: repo,
        branchName: 'gv/contract-bwrap-v4',
        worktreePath: v4Wt,
        ...containment,
      });
      expect(wtV4.branch).toBe('gv/contract-bwrap-v4');
      expect(wtV4.headSha).toMatch(/^[0-9a-f]{40}$/);
      writeFileSync(join(v4Wt, 'root.txt'), 'root-v4-wt\n', 'utf8');

      const v4Diff = await diffWorktree(repo, v4Wt, containment);
      expect(v4Diff.unifiedDiff).toContain('+root-v4-wt');

      const v4SubStatus = await getGitStatus(join(v4Wt, 'packages', 'sub'), containment);
      expect(v4SubStatus.branch).toBe('gv/contract-bwrap-v4');

      const v4Cp = await createHiddenCheckpoint({
        cwd: v4Wt,
        sessionId: 'sess-bwrap-v4',
        turnNumber: 1,
        ...containment,
      });
      expect(v4Cp.commitSha).toMatch(/^[0-9a-f]{40}$/);

      // Dirty worktree refusal without force, then clean force removal + branch cleanup
      await expect(removeManagedWorktree(repo, v4Wt, { force: false, ...containment })).rejects.toThrow(/1 file that is in no commit: root\.txt/);
      const removedV4 = await removeManagedWorktree(repo, v4Wt, {
        force: true,
        deleteBranch: true,
        ...containment,
      });
      expect(removedV4.deletedBranch).toBe('gv/contract-bwrap-v4');
      expect(existsSync(v4Wt)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(v4Wt, { recursive: true, force: true });
    }
  });

  test('rejects forged in-worktree product markers, throws on failed git status, rejects orphan targetRef, and honors locked worktrees with damaged .git files', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-git-forge-marker-'));
    const repo = join(root, 'repo');
    const otherRepo = join(root, 'other-repo');
    const userWt = join(root, 'user-wt');
    const v4WorktreesRoot = join(homedir(), '.goodvibes', 'v4', 'worktrees');
    const lockedV4Wt = join(v4WorktreesRoot, `gv-test-locked-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    try {
      mkdirSync(repo, { recursive: true });
      mkdirSync(otherRepo, { recursive: true });
      for (const r of [repo, otherRepo]) {
        await runContained(['git', 'init', '-b', 'main'], { cwd: r, workspaceRoot: r });
        await runContained(['git', 'config', 'user.email', 'test@goodvibes.local'], { cwd: r, workspaceRoot: r });
        await runContained(['git', 'config', 'user.name', 'GoodVibes Test'], { cwd: r, workspaceRoot: r });
        writeFileSync(join(r, 'README.md'), 'hello\n', 'utf8');
        await runContained(['git', 'add', '-A'], { cwd: r, workspaceRoot: r });
        await runContained(['git', 'commit', '-m', 'init'], { cwd: r, workspaceRoot: r });
      }

      // 1. M-20: Unmarked user worktree attempts to forge an in-worktree `.fake/worktrees/x/goodvibes-created` marker
      const addUserWt = await runContained(['git', 'worktree', 'add', '-b', 'user-branch', userWt], { cwd: repo, workspaceRoot: root });
      expect(addUserWt.exitCode).toBe(0);
      const fakeAdmin = join(userWt, '.fake', 'worktrees', 'x');
      mkdirSync(fakeAdmin, { recursive: true });
      writeFileSync(join(fakeAdmin, 'commondir'), '../..\n', 'utf8');
      writeFileSync(join(fakeAdmin, 'gitdir'), `${join(userWt, '.git')}\n`, 'utf8');
      writeFileSync(join(fakeAdmin, 'goodvibes-created'), '1\n', 'utf8');
      writeFileSync(join(userWt, '.git'), `gitdir: ${fakeAdmin}\n`, 'utf8');

      // Rejected both directly (1-arg in-worktree check) and repo-scoped (listWorktrees, removeManagedWorktree, pruneOrphanManagedWorktrees)
      expect(isMarkedProductWorktree(userWt)).toBe(false);
      expect(isMarkedProductWorktree(userWt, join(repo, '.git'))).toBe(false);
      const listed = await listWorktrees(repo);
      const userEntry = listed.find((w) => !w.isMain);
      expect(userEntry?.markedByProduct).toBe(false);
      await expect(removeManagedWorktree(repo, userWt, { force: true })).rejects.toThrow(/GoodVibes did not make/);
      const pruned = await pruneOrphanManagedWorktrees(repo, new Set<string>(), { minAgeMs: 0 });
      expect(pruned.removedWorktreePaths).toEqual([]);
      expect(existsSync(userWt)).toBe(true);

      // Even a marker forged under a DIFFERENT repo's `.git/worktrees/y` is rejected for `repo`
      const foreignWt = join(root, 'foreign-wt');
      await createWorktree({ repoRoot: otherRepo, branchName: 'other-b', worktreePath: foreignWt });
      expect(isMarkedProductWorktree(foreignWt, join(otherRepo, '.git'))).toBe(true);
      expect(isMarkedProductWorktree(foreignWt, join(repo, '.git'))).toBe(false);

      // 2. M-21: getGitStatus throws when `git status` fails instead of silently reporting dirty: false
      const nonGitDir = join(root, 'not-a-repo');
      mkdirSync(nonGitDir, { recursive: true });
      await expect(getGitStatus(nonGitDir)).rejects.toThrow(/not a git repository/i);

      // 3. L-20: getGitDiff rejects orphan targetRef without baseRef
      await expect(getGitDiff(repo, undefined, 'head', { targetRef: 'main' })).rejects.toThrow(/requires baseRef/i);

      // 4. L-20: OS-contained removeWorktree fallback refuses locked worktree even when its `.git` file is damaged
      await createWorktree({ repoRoot: repo, branchName: 'gv/locked-wt', worktreePath: lockedV4Wt });
      const lockRes = await runContained(['git', 'worktree', 'lock', lockedV4Wt], { cwd: repo, workspaceRoot: repo });
      expect(lockRes.exitCode).toBe(0);
      // Corrupt `.git` inside the locked worktree so worktreeAdminDir() returns null
      writeFileSync(join(lockedV4Wt, '.git'), 'corrupted-gitfile\n', 'utf8');
      await expect(
        removeWorktree(repo, lockedV4Wt, true, { useBubblewrap: true, requireOsContainment: false }),
      ).rejects.toThrow(/locked/i);
      expect(existsSync(lockedV4Wt)).toBe(true);
      // Unlock and clean up
      await runContained(['git', 'worktree', 'unlock', lockedV4Wt], { cwd: repo, workspaceRoot: repo });
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(lockedV4Wt, { recursive: true, force: true });
    }
  });

  test('restoreHiddenCheckpoint restores files BEFORE invoking rollbackDriver and keeps them if the driver fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-git-restore-order-'));
    try {
      await runContained(['git', 'init', '-b', 'main'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'config', 'user.email', 'test@goodvibes.local'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'config', 'user.name', 'GoodVibes Test'], { cwd: dir, workspaceRoot: dir });
      writeFileSync(join(dir, 'file.txt'), 'v1\n', 'utf8');
      await runContained(['git', 'add', '-A'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'commit', '-m', 'init'], { cwd: dir, workspaceRoot: dir });

      writeFileSync(join(dir, 'file.txt'), 'v2\n', 'utf8');
      const cp = await createHiddenCheckpoint({ cwd: dir, sessionId: 'sess-order', turnNumber: 1 });

      // 1. Observe file content INSIDE rollbackDriver: files MUST ALREADY be restored to v2 before driver rollback runs!
      writeFileSync(join(dir, 'file.txt'), 'v3\n', 'utf8');
      let observedContentInsideRollback = '';
      const okRes = await restoreHiddenCheckpoint({
        cwd: dir,
        checkpoint: cp,
        rollbackDriver: async () => {
          observedContentInsideRollback = readFileSync(join(dir, 'file.txt'), 'utf8');
          return true;
        },
      });
      expect(observedContentInsideRollback).toBe('v2\n');
      expect(okRes.driverRolledBack).toBe(true);
      expect(readFileSync(join(dir, 'file.txt'), 'utf8')).toBe('v2\n');

      // 2. If rollbackDriver throws AFTER files were restored, the restored files stay
      writeFileSync(join(dir, 'file.txt'), 'v3\n', 'utf8');
      const failedRes = await restoreHiddenCheckpoint({
        cwd: dir,
        checkpoint: cp,
        rollbackDriver: async () => {
          throw new Error('driver crashed');
        },
      });
      expect(failedRes.driverRolledBack).toBe(false);
      expect(readFileSync(join(dir, 'file.txt'), 'utf8')).toBe('v2\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('git.worktree.create RPC marks worktrees as user-owned so pruneOrphanManagedWorktrees never prunes them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-git-user-wt-rpc-'));
    const wtRoot = mkdtempSync(join(tmpdir(), 'gv-git-user-wt-out-'));
    try {
      await runContained(['git', 'init', '-b', 'main'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'config', 'user.email', 'test@goodvibes.local'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'config', 'user.name', 'GoodVibes Test'], { cwd: dir, workspaceRoot: dir });
      writeFileSync(join(dir, 'README.md'), 'hi\n', 'utf8');
      await runContained(['git', 'add', '-A'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'commit', '-m', 'init'], { cwd: dir, workspaceRoot: dir });

      const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
      const mod = createVcsGitModule();
      mod.setup({
        registerRpc: (spec) => {
          rpcs.set(spec.method, async (input) => spec.handler(spec.inputSchema.parse(input)));
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      const userWtPath = join(wtRoot, 'wt-user-feat');
      const userSubagentNamedPath = join(wtRoot, 'wt-user-subagent-name');
      const created1 = (await rpcs.get('git.worktree.create')!({
        repoRoot: dir,
        branchName: 'feat/my-work',
        worktreePath: userWtPath,
      })) as { ownership?: string; markedByProduct?: boolean };
      const created2 = (await rpcs.get('git.worktree.create')!({
        repoRoot: dir,
        branchName: 'gv/subagent-custom-user',
        worktreePath: userSubagentNamedPath,
      })) as { ownership?: string; markedByProduct?: boolean };

      expect(created1.markedByProduct).toBe(true);
      expect(created1.ownership).toBe('user');
      expect(created2.ownership).toBe('user');

      // Even with minAgeMs: 0 and empty active set, neither user-created worktree is pruned
      const pruned = await pruneOrphanManagedWorktrees(dir, new Set<string>(), {
        minAgeMs: 0,
        deleteBranches: true,
      });
      expect(pruned.removedWorktreePaths).toEqual([]);
      expect(pruned.skippedUserWorktreePaths.length).toBe(2);
      expect(existsSync(userWtPath)).toBe(true);
      expect(existsSync(userSubagentNamedPath)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(wtRoot, { recursive: true, force: true });
    }
  });
});
