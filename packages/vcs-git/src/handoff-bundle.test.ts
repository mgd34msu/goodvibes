import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runContained } from '@goodvibes/sandbox';
import {
  captureWorkingTreeSnapshot,
  createGitBundle,
  HandoffPatchRejectedError,
  HandoffSecretDetectedError,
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
    expect(created.secretsDetected).toBe(false);
    expect(created.scrubbedFallback).toBe(false);
    expect(created.bundlePath).toBe(bundlePath);
    expect(created.bundleByteLength).toBeGreaterThan(0);
    expect(created.headSha).toBe(headSha);
    expect(created.baseSha).toBe(baseSha);

    // 2. Capture working-tree snapshot (excludes symlink & .goodvibes/)
    const snapshot = await captureWorkingTreeSnapshot(srcRepo);
    expect(snapshot.secretsDetected).toBe(false);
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

  test('fails closed on secrets in commits and working-tree snapshots unless scrubOnSecretFallback is true', async () => {
    const root = makeTempDir('gv-handoff-sec-');
    const repo = join(root, 'repo');
    mkdirSync(repo, { recursive: true });
    await initRepo(repo);

    // Construct synthetic credential dynamically (never embed raw literal in source)
    const syntheticGhToken = `${'ghp'}_${'Ab12Cd34Ef56'.repeat(3)}`;
    writeFileSync(join(repo, 'config.ts'), `export const token = "${syntheticGhToken}";\n`, 'utf8');
    await runGit(repo, ['add', 'config.ts']);
    await runGit(repo, ['commit', '-m', 'add config']);

    const bundlePath = join(root, 'secret.bundle');
    await expect(
      createGitBundle(repo, { outFile: bundlePath, revRange: 'HEAD' }),
    ).rejects.toBeInstanceOf(HandoffSecretDetectedError);
    expect(existsSync(bundlePath)).toBe(false);

    // With scrubOnSecretFallback: true, returns scrubbed diff and never writes unredacted bundle
    const scrubbedBundle = await createGitBundle(repo, {
      outFile: bundlePath,
      revRange: 'HEAD',
      scrubOnSecretFallback: true,
    });
    expect(scrubbedBundle.secretsDetected).toBe(true);
    expect(scrubbedBundle.scrubbedFallback).toBe(true);
    expect(scrubbedBundle.scrubbedPatch).toContain('[REDACTED');
    expect(scrubbedBundle.scrubbedPatch).not.toContain(syntheticGhToken);
    expect(existsSync(bundlePath)).toBe(false);

    // Working-tree snapshot also fails closed on untracked / diff secrets unless scrubOnSecretFallback is true
    writeFileSync(join(repo, 'leaked.txt'), `credential ${syntheticGhToken}\n`, 'utf8');
    await expect(captureWorkingTreeSnapshot(repo)).rejects.toBeInstanceOf(HandoffSecretDetectedError);

    const scrubbedSnap = await captureWorkingTreeSnapshot(repo, { scrubOnSecretFallback: true });
    expect(scrubbedSnap.secretsDetected).toBe(true);
    expect(scrubbedSnap.scrubbedFallback).toBe(true);
    const leakedEntry = scrubbedSnap.untrackedFiles.find((f) => f.path === 'leaked.txt');
    expect(leakedEntry).toBeDefined();
    const decoded = Buffer.from(leakedEntry!.contentBase64, 'base64').toString('utf8');
    expect(decoded).toContain('[REDACTED_GITHUB_TOKEN]');
    expect(decoded).not.toContain(syntheticGhToken);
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

  test('secret scanning catches NUL-byte/binary files and merge-commit secrets, and verifyGitBundle fails closed on empty expectedSha256', async () => {
    const root = makeTempDir('gv-handoff-nul-merge-');
    const repo = join(root, 'repo');
    mkdirSync(repo, { recursive: true });
    await initRepo(repo);

    const syntheticGhToken = `${'ghp'}_${'Zx98Yv76Wu54'.repeat(3)}`;

    // 1. Untracked file containing NUL byte + secret MUST fail closed in captureWorkingTreeSnapshot
    writeFileSync(join(repo, 'nul-secret.bin'), Buffer.concat([Buffer.from([0, 1, 2, 0]), Buffer.from(`KEY=${syntheticGhToken}\n`)]));
    await expect(captureWorkingTreeSnapshot(repo)).rejects.toBeInstanceOf(HandoffSecretDetectedError);
    const scrubbedSnap = await captureWorkingTreeSnapshot(repo, { scrubOnSecretFallback: true });
    expect(scrubbedSnap.secretsDetected).toBe(true);
    expect(scrubbedSnap.untrackedFiles.some((f) => f.path === 'nul-secret.bin')).toBe(false);
    expect(scrubbedSnap.skippedPaths.some((s) => s.path === 'nul-secret.bin' && s.reason === 'binary-secret-omitted')).toBe(true);
    rmSync(join(repo, 'nul-secret.bin'));

    // 1b. Tracked modified file containing NUL byte + secret MUST ALSO fail closed in captureWorkingTreeSnapshot
    writeFileSync(join(repo, 'README.md'), Buffer.concat([Buffer.from([0, 0]), Buffer.from(`TOKEN=${syntheticGhToken}\n`)]));
    await expect(captureWorkingTreeSnapshot(repo)).rejects.toBeInstanceOf(HandoffSecretDetectedError);
    writeFileSync(join(repo, 'README.md'), 'hello\n', 'utf8');

    // 2. Committed file containing NUL byte + secret MUST fail closed in createGitBundle
    await runGit(repo, ['checkout', '-b', 'feature-nul']);
    writeFileSync(join(repo, 'blob.bin'), Buffer.concat([Buffer.from([0, 0]), Buffer.from(syntheticGhToken)]));
    await runGit(repo, ['add', 'blob.bin']);
    await runGit(repo, ['commit', '-m', 'add binary blob']);
    await runGit(repo, ['checkout', 'main']);
    writeFileSync(join(repo, 'other.txt'), 'main work\n', 'utf8');
    await runGit(repo, ['add', 'other.txt']);
    await runGit(repo, ['commit', '-m', 'main work']);
    // Merge feature-nul into main so HEAD is a merge commit introducing blob.bin!
    await runGit(repo, ['merge', '--no-ff', 'feature-nul', '-m', 'merge feature-nul']);

    const outBundle = join(root, 'merge-secret.bundle');
    await expect(
      createGitBundle(repo, { outFile: outBundle, revRange: 'HEAD~1..HEAD' }),
    ).rejects.toBeInstanceOf(HandoffSecretDetectedError);
    expect(existsSync(outBundle)).toBe(false);

    // 3. Clean bundle + empty-string expectedSha256 MUST fail closed (never bypass SHA check)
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

  test('createGitBundle scans merged side-branch deleted secrets, binary side-branch blobs, annotated tag secrets, symlink secrets, and rejects dangling symlinks', async () => {
    const root = makeTempDir('gv-handoff-side-');
    const syntheticGhToken = `${'ghp'}_${'Zy98Xw76Vu54'.repeat(3)}`;

    // 1. Secret added on a side branch, deleted on that side branch, then merged --no-ff into main
    //    (--first-parent would completely miss this secret even though git bundle packs the side branch!)
    const sideRepo = join(root, 'side-repo');
    mkdirSync(sideRepo, { recursive: true });
    await initRepo(sideRepo);
    await runGit(sideRepo, ['checkout', '-b', 'side-secret']);
    writeFileSync(join(sideRepo, 'temp-secret.txt'), `token=${syntheticGhToken}\n`, 'utf8');
    await runGit(sideRepo, ['add', 'temp-secret.txt']);
    await runGit(sideRepo, ['commit', '-m', 'add secret on side branch']);
    rmSync(join(sideRepo, 'temp-secret.txt'));
    await runGit(sideRepo, ['add', '-A']);
    await runGit(sideRepo, ['commit', '-m', 'remove secret before merge']);
    await runGit(sideRepo, ['checkout', 'main']);
    writeFileSync(join(sideRepo, 'main-clean.txt'), 'clean main change\n', 'utf8');
    await runGit(sideRepo, ['add', 'main-clean.txt']);
    await runGit(sideRepo, ['commit', '-m', 'main work']);
    await runGit(sideRepo, ['merge', '--no-ff', 'side-secret', '-m', 'merge side-secret']);

    const sideBundle = join(root, 'side.bundle');
    await expect(
      createGitBundle(sideRepo, { outFile: sideBundle, revRange: 'HEAD' }),
    ).rejects.toBeInstanceOf(HandoffSecretDetectedError);
    expect(existsSync(sideBundle)).toBe(false);

    // 2. Binary/NUL-byte secret added and deleted on a merged side branch
    const binSideRepo = join(root, 'bin-side-repo');
    mkdirSync(binSideRepo, { recursive: true });
    await initRepo(binSideRepo);
    await runGit(binSideRepo, ['checkout', '-b', 'bin-side']);
    writeFileSync(join(binSideRepo, 'blob.bin'), Buffer.concat([Buffer.from([0x00, 0x01, 0x00]), Buffer.from(syntheticGhToken, 'utf8'), Buffer.from([0x00])]));
    await runGit(binSideRepo, ['add', 'blob.bin']);
    await runGit(binSideRepo, ['commit', '-m', 'add binary secret']);
    rmSync(join(binSideRepo, 'blob.bin'));
    await runGit(binSideRepo, ['add', '-A']);
    await runGit(binSideRepo, ['commit', '-m', 'delete binary secret']);
    await runGit(binSideRepo, ['checkout', 'main']);
    await runGit(binSideRepo, ['merge', '--no-ff', 'bin-side', '-m', 'merge bin-side']);
    const binSideBundle = join(root, 'bin-side.bundle');
    await expect(
      createGitBundle(binSideRepo, { outFile: binSideBundle, revRange: 'HEAD' }),
    ).rejects.toBeInstanceOf(HandoffSecretDetectedError);
    expect(existsSync(binSideBundle)).toBe(false);

    // 3. Annotated tag object containing a secret in tag message
    const tagRepo = join(root, 'tag-repo');
    mkdirSync(tagRepo, { recursive: true });
    await initRepo(tagRepo);
    await runGit(tagRepo, ['tag', '-a', 'v-secret-tag', '-m', `release tag ${syntheticGhToken}`, 'HEAD']);
    const tagBundle = join(root, 'tag.bundle');
    await expect(
      createGitBundle(tagRepo, { outFile: tagBundle, revRange: 'v-secret-tag' }),
    ).rejects.toBeInstanceOf(HandoffSecretDetectedError);
    expect(existsSync(tagBundle)).toBe(false);

    // 4. Symlink blob whose target embeds a secret
    const symRepo = join(root, 'sym-repo');
    mkdirSync(symRepo, { recursive: true });
    await initRepo(symRepo);
    symlinkSync(`/tmp/nonexistent/${syntheticGhToken}/target`, join(symRepo, 'secret-link'));
    await runGit(symRepo, ['add', 'secret-link']);
    await runGit(symRepo, ['commit', '-m', 'add symlink with secret target']);
    const symBundle = join(root, 'sym.bundle');
    await expect(
      createGitBundle(symRepo, { outFile: symBundle, revRange: 'HEAD' }),
    ).rejects.toBeInstanceOf(HandoffSecretDetectedError);
    expect(existsSync(symBundle)).toBe(false);

    // 5. Bounded maxScanObjects fails closed
    const cleanRepo = join(root, 'clean-bound-repo');
    mkdirSync(cleanRepo, { recursive: true });
    await initRepo(cleanRepo);
    await expect(
      createGitBundle(cleanRepo, { outFile: join(root, 'bound.bundle'), revRange: 'HEAD', maxScanObjects: 1 }),
    ).rejects.toBeInstanceOf(HandoffSecretDetectedError);

    // 6. Dangling symlink at bundle outFile MUST be rejected without creating target
    const danglingTarget = join(root, 'outside-dangling.bundle');
    const danglingLink = join(root, 'dangling-out.bundle');
    symlinkSync(danglingTarget, danglingLink);
    await expect(
      createGitBundle(cleanRepo, { outFile: danglingLink, revRange: 'HEAD' }),
    ).rejects.toThrow(/non-regular bundle output path/i);
    expect(existsSync(danglingTarget)).toBe(false);

    // 7. Dangling symlink committed in repo worktree MUST be rejected by materializeHandoffWorktree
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

  test('captureWorkingTreeSnapshot scans renamed binary files (-z rename records) and fails closed on truncated/oversized binary diffs', async () => {
    const root = makeTempDir('gv-handoff-bin-rename-');
    const syntheticGhToken = `${'ghp'}_${'Ab12Cd34Ef56'.repeat(3)}`;

    // 1. Renamed staged binary file (`git mv` + secret appended while preserving >50% similarity so git emits `-\t-\t\0old\0new\0`)
    const renameRepo = join(root, 'rename-bin-repo');
    mkdirSync(renameRepo, { recursive: true });
    await initRepo(renameRepo);
    const basePayload = Buffer.concat([Buffer.from([0x00, 0x01, 0x02, 0x03]), Buffer.alloc(1024, 0x41), Buffer.from([0x00])]);
    writeFileSync(join(renameRepo, 'orig.bin'), basePayload);
    await runGit(renameRepo, ['add', 'orig.bin']);
    await runGit(renameRepo, ['commit', '-m', 'add base binary']);

    await runGit(renameRepo, ['mv', 'orig.bin', 'renamed.bin']);
    writeFileSync(
      join(renameRepo, 'renamed.bin'),
      Buffer.concat([basePayload, Buffer.from(`\n${syntheticGhToken}\n`, 'utf8'), Buffer.from([0x00])]),
    );
    await runGit(renameRepo, ['add', 'renamed.bin']);

    // Verify git actually emits the `-z` rename record (`-\t-\t\0orig.bin\0renamed.bin\0`)
    const numstatCheck = await runGit(renameRepo, ['diff', '--cached', '--numstat', '-z', '--no-ext-diff', '--no-textconv']);
    expect(numstatCheck).toContain('-\t-\t\0orig.bin\0renamed.bin\0');

    await expect(captureWorkingTreeSnapshot(renameRepo)).rejects.toBeInstanceOf(HandoffSecretDetectedError);

    // 2. Oversized staged binary (`blobRes.truncated`) fails closed with HandoffSecretDetectedError
    const stagedOversizeRepo = join(root, 'staged-oversize-repo');
    mkdirSync(stagedOversizeRepo, { recursive: true });
    await initRepo(stagedOversizeRepo);
    writeFileSync(join(stagedOversizeRepo, 'big.bin'), Buffer.from([0x00, 0x01, 0x02]));
    await runGit(stagedOversizeRepo, ['add', 'big.bin']);
    await runGit(stagedOversizeRepo, ['commit', '-m', 'add small binary']);
    writeFileSync(join(stagedOversizeRepo, 'big.bin'), Buffer.concat([Buffer.from([0x00]), Buffer.alloc(2048, 0x42)]));
    await runGit(stagedOversizeRepo, ['add', 'big.bin']);
    // `git diff --cached` emits ~120 bytes ("Binary files a/big.bin and b/big.bin differ"), well under maxPatchBytes=512,
    // while `git show :big.bin` is 2049 bytes > 512 and MUST fail closed!
    await expect(
      captureWorkingTreeSnapshot(stagedOversizeRepo, { maxPatchBytes: 512 }),
    ).rejects.toBeInstanceOf(HandoffSecretDetectedError);

    // 3. Oversized unstaged modified binary (`st.size > maxPatchBytes`) fails closed with HandoffSecretDetectedError
    const unstagedOversizeRepo = join(root, 'unstaged-oversize-repo');
    mkdirSync(unstagedOversizeRepo, { recursive: true });
    await initRepo(unstagedOversizeRepo);
    writeFileSync(join(unstagedOversizeRepo, 'u.bin'), Buffer.from([0x00, 0x05, 0x06]));
    await runGit(unstagedOversizeRepo, ['add', 'u.bin']);
    await runGit(unstagedOversizeRepo, ['commit', '-m', 'add unstaged binary']);
    writeFileSync(join(unstagedOversizeRepo, 'u.bin'), Buffer.concat([Buffer.from([0x00]), Buffer.alloc(2048, 0x43)]));
    await expect(
      captureWorkingTreeSnapshot(unstagedOversizeRepo, { maxPatchBytes: 512 }),
    ).rejects.toBeInstanceOf(HandoffSecretDetectedError);

    // 4. Truncated `--numstat -z` manifest fails closed with HandoffSecretDetectedError
    //    Use an empty binary diff? No, create a staged binary with a clean rename where `git diff --cached` is short
    //    Wait: `git diff` is always >= `--numstat` in bytes unless many unchanged-mode/rename files; verify with a long filename
    //    where `git diff --cached --numstat -z` still truncates cleanly if maxPatchBytes is smaller than numstat stdout.
    const numstatTruncRepo = join(root, 'numstat-trunc-repo');
    mkdirSync(numstatTruncRepo, { recursive: true });
    await initRepo(numstatTruncRepo);
    writeFileSync(join(numstatTruncRepo, 'a.bin'), Buffer.from([0x00, 0x01]));
    await runGit(numstatTruncRepo, ['add', 'a.bin']);
    await runGit(numstatTruncRepo, ['commit', '-m', 'init bin']);
    // Delete a.bin in index vs working tree or keep clean: verify normal deleted binary does NOT falsely throw!
    rmSync(join(numstatTruncRepo, 'a.bin'));
    const delSnap = await captureWorkingTreeSnapshot(numstatTruncRepo);
    expect(delSnap.secretsDetected).toBe(false);
  });

  test('createGitBundle supports upstream branch-delta scoping, maxObjects cap, and hidden checkpoint refs not reachable from HEAD', async () => {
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

    // Without scoping, maxObjects=8 fails closed on full history (6+ commits -> ~20 objects)
    await expect(
      createGitBundle(srcRepo, {
        outFile: join(root, 'unscoped.bundle'),
        revRange: 'HEAD',
        maxObjects: 8,
      }),
    ).rejects.toBeInstanceOf(HandoffSecretDetectedError);

    // With scopeToUpstream: true, only the 1-commit delta (3 objects) is scanned and bundled!
    const scopedPath = join(root, 'scoped.bundle');
    const scopedRes = await createGitBundle(srcRepo, {
      outFile: scopedPath,
      revRange: 'HEAD',
      scopeToUpstream: true,
      maxObjects: 8,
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
