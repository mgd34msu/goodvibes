import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runContained } from '@goodvibes/sandbox';
import {
  captureWorkingTreeSnapshot,
  createGitBundle,
  HandoffPatchRejectedError,
  importGitBundle,
  isMarkedProductWorktree,
  listGitBranches,
  materializeHandoffWorktree,
  pruneOrphanManagedWorktrees,
  validateHandoffPatch,
  verifyGitBundle,
} from './index.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const res = await runContained(['git', ...args], {
    cwd,
    workspaceRoot: cwd,
    timeoutMs: 15_000,
    boundary: 'host-allowed',
    useBubblewrap: false,
  });
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

async function initRepo(dir: string): Promise<string> {
  await runGit(dir, ['init', '-b', 'main']);
  await runGit(dir, ['config', 'user.email', 'test@goodvibes.local']);
  await runGit(dir, ['config', 'user.name', 'GoodVibes Test']);
  writeFileSync(join(dir, 'README.md'), 'hello\n', 'utf8');
  await runGit(dir, ['add', 'README.md']);
  await runGit(dir, ['commit', '-m', 'initial commit']);
  return runGit(dir, ['rev-parse', 'HEAD']);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('vcs-git handoff-bundle', () => {
  test('round-trips bundle create -> verify -> unbundle -> isolated gv/handoff-* worktree + patch apply + orphan GC', async () => {
    const root = makeTempDir('gv-handoff-rt-');
    const srcRepo = join(root, 'src-repo');
    const dstRepo = join(root, 'dst-repo');
    const dataDir = join(root, 'data-dir');
    mkdirSync(srcRepo, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const baseSha = await initRepo(srcRepo);

    // Clone base commit to destination repo so destination does NOT yet have the handoff commits.
    await runGit(root, ['clone', srcRepo, dstRepo]);
    await runGit(dstRepo, ['config', 'user.email', 'test@goodvibes.local']);
    await runGit(dstRepo, ['config', 'user.name', 'GoodVibes Test']);

    // Install a hostile post-checkout hook in destination repo to prove core.hooksPath=/dev/null blocks it.
    const hookSentinel = join(root, 'hook-pwned.txt');
    const hooksDir = join(dstRepo, '.git', 'hooks');
    mkdirSync(hooksDir, { recursive: true });
    const hookPath = join(hooksDir, 'post-checkout');
    writeFileSync(hookPath, `#!/bin/sh\necho pwned > "${hookSentinel}"\n`, 'utf8');
    chmodSync(hookPath, 0o755);

    // Add a feature commit in source repo
    writeFileSync(join(srcRepo, 'feature.ts'), 'export const feature = 1;\n', 'utf8');
    await runGit(srcRepo, ['add', 'feature.ts']);
    await runGit(srcRepo, ['commit', '-m', 'add feature']);
    const headSha = await runGit(srcRepo, ['rev-parse', 'HEAD']);

    // Add staged change, unstaged change, regular untracked file, symlink untracked file, and .goodvibes/ file
    writeFileSync(join(srcRepo, 'feature.ts'), 'export const feature = 2;\n', 'utf8');
    await runGit(srcRepo, ['add', 'feature.ts']);
    writeFileSync(join(srcRepo, 'README.md'), 'hello\nupdated unstaged\n', 'utf8');
    writeFileSync(join(srcRepo, 'notes.txt'), 'untracked note\n', 'utf8');
    symlinkSync('/etc/hosts', join(srcRepo, 'evil-link.txt'));
    mkdirSync(join(srcRepo, '.goodvibes'), { recursive: true });
    writeFileSync(join(srcRepo, '.goodvibes', 'local.json'), '{"local":true}\n', 'utf8');

    // 1. Create bundle for baseSha..HEAD
    const bundlePath = join(root, 'bundles', 'thread.bundle');
    const created = await createGitBundle(srcRepo, {
      outFile: bundlePath,
      revRange: `${baseSha}..HEAD`,
    });
    expect(created.bundlePath).toBe(bundlePath);
    expect(created.bundleByteLength).toBeGreaterThan(0);
    expect(created.headSha).toBe(headSha);
    expect(created.baseSha).toBe(baseSha);

    // 2. Capture working-tree snapshot (excludes symlink & .goodvibes/)
    const snapshot = await captureWorkingTreeSnapshot(srcRepo);
    expect(snapshot.stagedPatch).toContain('export const feature = 2;');
    expect(snapshot.unstagedPatch).toContain('updated unstaged');
    expect(snapshot.untrackedFiles.map((f) => f.path)).toEqual(['notes.txt']);
    expect(snapshot.skippedPaths.some((s) => s.path === 'evil-link.txt' && s.reason === 'symlink')).toBe(true);
    expect(snapshot.skippedPaths.some((s) => s.path.startsWith('.goodvibes/') && s.reason === 'forbidden-path')).toBe(true);

    // 3. Verify bundle in destination repo (and reject mismatched SHA-256)
    const badVerify = await verifyGitBundle(dstRepo, bundlePath, { expectedSha256: '0'.repeat(64) });
    expect(badVerify.valid).toBe(false);
    expect(badVerify.error).toContain('SHA-256 mismatch');

    const verified = await verifyGitBundle(dstRepo, bundlePath, { expectedSha256: created.bundleSha256 });
    expect(verified.valid).toBe(true);
    expect(verified.heads.some((h) => h.sha === headSha)).toBe(true);

    // 4. Import bundle into isolated refs/goodvibes/handoff/<id>/* without touching destination HEAD/branches
    const imported = await importGitBundle(dstRepo, bundlePath, 'Handoff_42', {
      expectedSha256: created.bundleSha256,
    });
    expect(imported.handoffId).toBe('handoff_42');
    expect(imported.refPrefix).toBe('refs/goodvibes/handoff/handoff_42');
    expect(imported.headSha).toBe(headSha);
    expect(await runGit(dstRepo, ['rev-parse', 'HEAD'])).toBe(baseSha);
    expect(await runGit(dstRepo, ['rev-parse', 'refs/goodvibes/handoff/handoff_42/HEAD'])).toBe(headSha);

    // 5. Materialize managed handoff worktree on branch gv/handoff-handoff_42
    const mat = await materializeHandoffWorktree(dstRepo, dataDir, 'Handoff_42', {
      baseRef: 'refs/goodvibes/handoff/handoff_42/HEAD',
      stagedPatch: snapshot.stagedPatch,
      unstagedPatch: snapshot.unstagedPatch,
      untrackedFiles: snapshot.untrackedFiles,
    });
    expect(mat.branchName).toBe('gv/handoff-handoff_42');
    expect(realpathSync(mat.worktreePath)).toBe(realpathSync(join(dataDir, 'worktrees', 'handoff-handoff_42')));
    expect(mat.appliedPatches).toBe(2);
    expect(mat.writtenUntrackedFiles).toEqual(['notes.txt']);
    expect(isMarkedProductWorktree(mat.worktreePath)).toBe(true);
    expect(readFileSync(join(mat.worktreePath, 'feature.ts'), 'utf8')).toBe('export const feature = 2;\n');
    expect(readFileSync(join(mat.worktreePath, 'README.md'), 'utf8')).toBe('hello\nupdated unstaged\n');
    expect(readFileSync(join(mat.worktreePath, 'notes.txt'), 'utf8')).toBe('untracked note\n');
    // Hostile hook must NEVER have executed
    expect(existsSync(hookSentinel)).toBe(false);

    // 6. Orphan handoff worktree GC MUST spare dirty worktree with uncommitted/untracked changes first,
    //    and only remove it (plus gv/handoff-* branch) once clean
    const gcDirty = await pruneOrphanManagedWorktrees(dstRepo, new Set(), {
      minAgeMs: 0,
      deleteBranches: true,
    });
    expect(gcDirty.removedWorktreePaths).not.toContain(mat.worktreePath);
    expect(gcDirty.skippedDirtyPaths).toContain(realpathSync(mat.worktreePath));
    expect(existsSync(mat.worktreePath)).toBe(true);

    // Clean the working tree by committing changes: orphan GC MUST STILL spare it while commits are unmerged
    await runGit(mat.worktreePath, ['add', '-A']);
    await runGit(mat.worktreePath, ['commit', '-m', 'clean handoff state']);
    const gcUnmerged = await pruneOrphanManagedWorktrees(dstRepo, new Set(), {
      minAgeMs: 0,
      deleteBranches: true,
    });
    expect(gcUnmerged.removedWorktreePaths).not.toContain(mat.worktreePath);
    expect(gcUnmerged.skippedDirtyPaths).toContain(realpathSync(mat.worktreePath));
    expect(existsSync(mat.worktreePath)).toBe(true);

    // Once merged into dstRepo, orphan GC removes both the clean merged worktree and its gv/handoff-* branch
    await runGit(dstRepo, ['merge', '--no-edit', 'gv/handoff-handoff_42']);
    const gc = await pruneOrphanManagedWorktrees(dstRepo, new Set(), {
      minAgeMs: 0,
      deleteBranches: true,
    });
    expect(gc.removedWorktreePaths).toContain(mat.worktreePath);
    expect(gc.deletedBranches).toContain('gv/handoff-handoff_42');
    const remainingBranches = await listGitBranches(dstRepo);
    expect(remainingBranches.branches).not.toContain('gv/handoff-handoff_42');
  });

  test('a password in a commit, a change and a new file arrives as it is', async () => {
    const root = makeTempDir('gv-handoff-sec-');
    const repo = join(root, 'repo');
    const dstRepo = join(root, 'dst');
    const dataDir = join(root, 'data');
    mkdirSync(repo, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    await initRepo(repo);
    await runGit(root, ['clone', repo, dstRepo]);

    const password = ['Zq', 'pass', '1', 'wort'].join('');
    writeFileSync(join(repo, 'config.ts'), `export const password = "${password}";\n`, 'utf8');
    await runGit(repo, ['add', 'config.ts']);
    await runGit(repo, ['commit', '-m', 'add config']);
    writeFileSync(join(repo, 'README.md'), `password: ${password}\n`, 'utf8');
    writeFileSync(join(repo, '.env'), `DB_PASSWORD=${password}\n`, 'utf8');

    const bundlePath = join(root, 'thread.bundle');
    await createGitBundle(repo, { outFile: bundlePath, revRange: 'HEAD' });
    await importGitBundle(dstRepo, bundlePath, 'pw');
    const snapshot = await captureWorkingTreeSnapshot(repo);
    const mat = await materializeHandoffWorktree(dstRepo, dataDir, 'pw', {
      baseRef: 'refs/goodvibes/handoff/pw/HEAD',
      unstagedPatch: snapshot.unstagedPatch,
      untrackedFiles: snapshot.untrackedFiles,
    });
    expect(readFileSync(join(mat.worktreePath, 'config.ts'), 'utf8')).toBe(`export const password = "${password}";\n`);
    expect(readFileSync(join(mat.worktreePath, 'README.md'), 'utf8')).toBe(`password: ${password}\n`);
    expect(readFileSync(join(mat.worktreePath, '.env'), 'utf8')).toBe(`DB_PASSWORD=${password}\n`);
  });

  test('rejects symlink, .git/, .goodvibes/, and submodule patches before applying to handoff worktree', async () => {
    const root = makeTempDir('gv-handoff-mal-');
    const repo = join(root, 'repo');
    const dataDir = join(root, 'data');
    mkdirSync(repo, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    await initRepo(repo);

    const symlinkPatch = [
      'diff --git a/link.txt b/link.txt',
      'new file mode 120000',
      'index 0000000..1111111',
      '--- /dev/null',
      '+++ b/link.txt',
      '@@ -0,0 +1 @@',
      '+/etc/passwd',
      '\\ No newline at end of file',
    ].join('\n');

    const dotGitPatch = [
      'diff --git a/.git/hooks/post-checkout b/.git/hooks/post-checkout',
      'new file mode 100755',
      '--- /dev/null',
      '+++ b/.git/hooks/post-checkout',
      '@@ -0,0 +1 @@',
      '+#!/bin/sh',
    ].join('\n');

    const goodvibesPatch = [
      'diff --git a/.goodvibes/state.json b/.goodvibes/state.json',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/.goodvibes/state.json',
      '@@ -0,0 +1 @@',
      '+{"evil":true}',
    ].join('\n');

    const submodulePatch = [
      'diff --git a/submod b/submod',
      'new file mode 160000',
      'index 0000000..1234567',
      '--- /dev/null',
      '+++ b/submod',
      '@@ -0,0 +1 @@',
      '+Subproject commit 1234567890abcdef1234567890abcdef12345678',
    ].join('\n');

    const gitmodulesPatch = [
      'diff --git a/.gitmodules b/.gitmodules',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/.gitmodules',
      '@@ -0,0 +1 @@',
      '+[submodule "evil"]',
    ].join('\n');

    for (const [idx, patch] of [symlinkPatch, dotGitPatch, goodvibesPatch, submodulePatch, gitmodulesPatch].entries()) {
      expect(() => validateHandoffPatch(patch)).toThrow(HandoffPatchRejectedError);
      await expect(
        materializeHandoffWorktree(repo, dataDir, `bad-patch-${idx}`, {
          workingTreePatch: patch,
        }),
      ).rejects.toBeInstanceOf(HandoffPatchRejectedError);
      // Rollback cleanup leaves no leaked worktree behind
      expect(existsSync(join(dataDir, 'worktrees', `handoff-bad-patch-${idx}`))).toBe(false);
    }
  });

  test('stateful validateHandoffPatch blocks octal/mode-bit symlink/gitlink bypasses, non-a/b -p1 prefixes, binary diffs, and allows ---/+++ inside hunks', async () => {
    const bypassPatches = [
      // Leading-zero octal symlink mode
      [
        'diff --git a/link.txt b/link.txt',
        'new file mode 0120000',
        'index 0000000..1111111',
        '--- /dev/null',
        '+++ b/link.txt',
        '@@ -0,0 +1 @@',
        '+/etc/passwd',
      ].join('\n'),
      // Symlink with permission bits
      [
        'diff --git a/link.txt b/link.txt',
        'new file mode 120777',
        '--- /dev/null',
        '+++ b/link.txt',
        '@@ -0,0 +1 @@',
        '+/etc/passwd',
      ].join('\n'),
      // Leading-zero gitlink mode
      [
        'diff --git a/sub b/sub',
        'new file mode 0160000',
        '--- /dev/null',
        '+++ b/sub',
        '@@ -0,0 +1 @@',
        '+Subproject commit 1234567890abcdef1234567890abcdef12345678',
      ].join('\n'),
      // Forbidden mode in index line
      [
        'diff --git a/f.txt b/f.txt',
        'index 0000000..1111111 0120000',
        '--- a/f.txt',
        '+++ b/f.txt',
        '@@ -1 +1 @@',
        '-a',
        '+b',
      ].join('\n'),
      // Non-b/ prefix trying to exploit git apply -p1 strip mismatch
      [
        '--- /dev/null',
        '+++ x/symlink_dir/evil.txt',
        '@@ -0,0 +1 @@',
        '+pwn',
      ].join('\n'),
      // Binary files differ header
      [
        'diff --git a/bin.dat b/bin.dat',
        'index 1111111..2222222 100644',
        'Binary files a/bin.dat and b/bin.dat differ',
      ].join('\n'),
    ];
    for (const p of bypassPatches) {
      expect(() => validateHandoffPatch(p)).toThrow(HandoffPatchRejectedError);
    }

    // Legitimate diff removing `-- comment` (`--- comment`) and adding `++x` (`+++x`) or mentioning mode strings INSIDE hunk body MUST succeed!
    const legitPatch = [
      'diff --git a/code.ts b/code.ts',
      'index 1111111..2222222 100644',
      '--- a/code.ts',
      '+++ b/code.ts',
      '@@ -1,2 +1,3 @@',
      '--- old sql comment',
      '-new file mode 120000',
      '+++x;',
      '+GIT binary patch',
      '+const ok = true;',
    ].join('\n');
    expect(validateHandoffPatch(legitPatch)).toEqual(['code.ts']);
  });

  test('verifyGitBundle fails closed on empty expectedSha256', async () => {
    const root = makeTempDir('gv-handoff-empty-sha-');
    const cleanRepo = join(root, 'clean-repo');
    mkdirSync(cleanRepo, { recursive: true });
    await initRepo(cleanRepo);
    const cleanBundle = join(root, 'clean.bundle');
    await createGitBundle(cleanRepo, { outFile: cleanBundle, revRange: 'HEAD' });
    const emptyShaRes = await verifyGitBundle(cleanRepo, cleanBundle, { expectedSha256: '' });
    expect(emptyShaRes.valid).toBe(false);
    expect(emptyShaRes.error).toContain('SHA-256 mismatch');
  });

  test('materializeHandoffWorktree enforces untracked caps, refuses overwriting tracked files, and pruneOrphanManagedWorktrees spares locked worktrees', async () => {
    const root = makeTempDir('gv-handoff-caps-');
    const repo = join(root, 'repo');
    const dataDir = join(root, 'data');
    mkdirSync(repo, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    await initRepo(repo);

    // 1. Attempting to overwrite existing tracked README.md via untrackedFiles MUST fail closed
    const evilBytes = Buffer.from('overwritten tracked file!\n', 'utf8');
    const { createHash } = await import('node:crypto');
    const evilSha = createHash('sha256').update(evilBytes).digest('hex');
    await expect(
      materializeHandoffWorktree(repo, dataDir, 'overwrite-test', {
        untrackedFiles: [
          {
            path: 'README.md',
            sha256: evilSha,
            sizeBytes: evilBytes.byteLength,
            contentBase64: evilBytes.toString('base64'),
            mode: 0o644,
          },
        ],
      }),
    ).rejects.toBeInstanceOf(HandoffPatchRejectedError);

    // 2. Exceeding max untracked file count (65 > 64) MUST fail closed
    const tiny = Buffer.from('a', 'utf8');
    const tinySha = createHash('sha256').update(tiny).digest('hex');
    await expect(
      materializeHandoffWorktree(repo, dataDir, 'too-many-files', {
        untrackedFiles: Array.from({ length: 65 }, (_, i) => ({
          path: `u_${i}.txt`,
          sha256: tinySha,
          sizeBytes: tiny.byteLength,
          contentBase64: tiny.toString('base64'),
          mode: 0o644,
        })),
      }),
    ).rejects.toBeInstanceOf(HandoffPatchRejectedError);

    // 3. Locked managed worktree MUST be cleanly spared by pruneOrphanManagedWorktrees with zero errors
    const mat = await materializeHandoffWorktree(repo, dataDir, 'locked-wt');
    await runGit(repo, ['worktree', 'lock', mat.worktreePath]);
    const gcLocked = await pruneOrphanManagedWorktrees(repo, new Set(), { minAgeMs: 0, deleteBranches: true });
    expect(gcLocked.errors).toEqual([]);
    expect(gcLocked.removedWorktreePaths).not.toContain(mat.worktreePath);
    expect(gcLocked.skippedActivePaths).toContain(mat.worktreePath);
    expect(existsSync(mat.worktreePath)).toBe(true);
    await runGit(repo, ['worktree', 'unlock', mat.worktreePath]);
  });

  test('createGitBundle and materializeHandoffWorktree reject dangling symlinks', async () => {
    const root = makeTempDir('gv-handoff-dangling-');
    const cleanRepo = join(root, 'clean-repo');
    mkdirSync(cleanRepo, { recursive: true });
    await initRepo(cleanRepo);

    // 1. Dangling symlink at bundle outFile MUST be rejected without creating target
    const danglingTarget = join(root, 'outside-dangling.bundle');
    const danglingLink = join(root, 'dangling-out.bundle');
    symlinkSync(danglingTarget, danglingLink);
    await expect(
      createGitBundle(cleanRepo, { outFile: danglingLink, revRange: 'HEAD' }),
    ).rejects.toThrow(/non-regular bundle output path/i);
    expect(existsSync(danglingTarget)).toBe(false);

    // 2. Dangling symlink committed in repo worktree MUST be rejected by materializeHandoffWorktree
    //    for both patches traversing a dangling symlink directory AND untrackedFiles targeting a dangling symlink!
    const dangRepo = join(root, 'dangling-wt-repo');
    const dataDir = join(root, 'dangling-data');
    mkdirSync(dangRepo, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    await initRepo(dangRepo);
    symlinkSync(join(root, 'nonexistent-outside-dir'), join(dangRepo, 'dangling-dir'));
    symlinkSync(join(root, 'nonexistent-outside-file.txt'), join(dangRepo, 'dangling-file.txt'));
    await runGit(dangRepo, ['add', 'dangling-dir', 'dangling-file.txt']);
    await runGit(dangRepo, ['commit', '-m', 'add dangling symlinks']);

    const { createHash } = await import('node:crypto');
    const payload = Buffer.from('escape attempt\n', 'utf8');
    const payloadSha = createHash('sha256').update(payload).digest('hex');

    await expect(
      materializeHandoffWorktree(dangRepo, dataDir, 'dangling-dir-untracked', {
        untrackedFiles: [{
          path: 'dangling-dir/pwn.txt',
          sha256: payloadSha,
          sizeBytes: payload.byteLength,
          contentBase64: payload.toString('base64'),
          mode: 0o644,
        }],
      }),
    ).rejects.toBeInstanceOf(HandoffPatchRejectedError);

    await expect(
      materializeHandoffWorktree(dangRepo, dataDir, 'dangling-leaf-untracked', {
        untrackedFiles: [{
          path: 'dangling-file.txt',
          sha256: payloadSha,
          sizeBytes: payload.byteLength,
          contentBase64: payload.toString('base64'),
          mode: 0o644,
        }],
      }),
    ).rejects.toBeInstanceOf(HandoffPatchRejectedError);

    const danglingDirPatch = [
      'diff --git a/dangling-dir/pwn.txt b/dangling-dir/pwn.txt',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/dangling-dir/pwn.txt',
      '@@ -0,0 +1 @@',
      '+pwned',
    ].join('\n');
    await expect(
      materializeHandoffWorktree(dangRepo, dataDir, 'dangling-dir-patch', {
        workingTreePatch: danglingDirPatch,
      }),
    ).rejects.toBeInstanceOf(HandoffPatchRejectedError);
  });

  test('createGitBundle supports upstream branch-delta scoping, cuts a history over the size limit down, and takes hidden checkpoint refs not reachable from HEAD', async () => {
    const root = makeTempDir('gv-handoff-scope-cp-');
    const bareRemote = join(root, 'remote.git');
    const srcRepo = join(root, 'src-repo');
    const dstRepo = join(root, 'dst-repo');
    mkdirSync(bareRemote, { recursive: true });
    await runGit(bareRemote, ['init', '--bare', '-b', 'main']);

    // Seed 6 base commits on origin/main (well over 18 git objects total)
    mkdirSync(srcRepo, { recursive: true });
    await initRepo(srcRepo);
    await runGit(srcRepo, ['remote', 'add', 'origin', bareRemote]);
    for (let i = 1; i <= 5; i += 1) {
      writeFileSync(join(srcRepo, `base-${i}.txt`), `base file ${i}\n`, 'utf8');
      await runGit(srcRepo, ['add', `base-${i}.txt`]);
      await runGit(srcRepo, ['commit', '-m', `base commit ${i}`]);
    }
    await runGit(srcRepo, ['push', '-u', 'origin', 'main']);
    const upstreamSha = await runGit(srcRepo, ['rev-parse', 'HEAD']);

    // Clone origin into destination repo so dstRepo shares the upstream base
    await runGit(root, ['clone', bareRemote, dstRepo]);

    // Create 1 local feature commit ahead of origin/main
    writeFileSync(join(srcRepo, 'delta.txt'), 'delta feature\n', 'utf8');
    await runGit(srcRepo, ['add', 'delta.txt']);
    await runGit(srcRepo, ['commit', '-m', 'feature ahead of upstream']);
    const featureHead = await runGit(srcRepo, ['rev-parse', 'HEAD']);

    // Without scoping the whole history is taken; one over the limit is cut down to what is not upstream yet
    const whole = await createGitBundle(srcRepo, { outFile: join(root, 'whole.bundle'), revRange: 'HEAD' });
    expect(whole.scopedRevRange).toBeUndefined();
    const cut = await createGitBundle(srcRepo, {
      outFile: join(root, 'cut.bundle'),
      revRange: 'HEAD',
      maxBundleBytes: whole.bundleByteLength - 1,
    });
    expect(cut.scopedRevRange).toEqual([`${upstreamSha}..HEAD`]);
    expect(cut.warnings).toHaveLength(1);

    // With scopeToUpstream: true, only the 1-commit delta is bundled!
    const scopedPath = join(root, 'scoped.bundle');
    const scopedRes = await createGitBundle(srcRepo, {
      outFile: scopedPath,
      revRange: 'HEAD',
      scopeToUpstream: true,
    });
    expect(scopedRes.baseSha).toBe(upstreamSha);
    expect(scopedRes.headSha).toBe(featureHead);
    expect(scopedRes.scopedRevRange).toEqual([`${upstreamSha}..HEAD`]);
    const importedDelta = await importGitBundle(dstRepo, scopedPath, 'scoped-delta', {
      expectedSha256: scopedRes.bundleSha256,
    });
    expect(importedDelta.headSha).toBe(featureHead);

    // Create a hidden checkpoint ref whose commit is NOT an ancestor of HEAD (snapshot commit off HEAD)
    const cpTree = await runGit(srcRepo, ['rev-parse', 'HEAD^{tree}']);
    const cpSha = await runGit(srcRepo, ['commit-tree', cpTree, '-p', featureHead, '-m', 'hidden checkpoint snapshot']);
    const cpRef = 'refs/goodvibes/checkpoints/sess_test/cp_hidden_1';
    await runGit(srcRepo, ['update-ref', cpRef, cpSha]);

    const cpBundlePath = join(root, 'with-checkpoint.bundle');
    const cpBundle = await createGitBundle(srcRepo, {
      outFile: cpBundlePath,
      revRange: ['HEAD', cpRef],
    });
    const importedWithCp = await importGitBundle(dstRepo, cpBundlePath, 'with-cp', {
      expectedSha256: cpBundle.bundleSha256,
    });
    expect(importedWithCp.refs.some((r) => r.sha === cpSha)).toBe(true);
    // Destination repo can now resolve the hidden checkpoint commit!
    expect(await runGit(dstRepo, ['rev-parse', '--verify', `${cpSha}^{commit}`])).toBe(cpSha);
  });
});
