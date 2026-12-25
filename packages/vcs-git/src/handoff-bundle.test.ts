import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runContained } from '@goodvibes/sandbox';
import {
  importGitBundle,
  isMarkedProductWorktree,
  listGitBranches,
  materializeHandoffWorktree,
  MissingCommitsError,
  packHandoffRepository,
  pruneOrphanManagedWorktrees,
  verifyGitBundle,
} from './index.ts';

const MiB = 1024 * 1024;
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

/** A repository, a clone of its first commit on "the other computer", and that computer's data folder. */
async function twoComputers(name: string): Promise<{ root: string; here: string; there: string; dataDir: string; bundle: string }> {
  const root = makeTempDir(name);
  // As it is by default: the data folder lies in GoodVibes' own folder.
  const paths = { root, here: join(root, 'here'), there: join(root, 'there'), dataDir: join(root, 'home', '.goodvibes', 'v4'), bundle: join(root, 'thread.bundle') };
  mkdirSync(paths.here, { recursive: true });
  mkdirSync(paths.dataDir, { recursive: true });
  await initRepo(paths.here);
  await runGit(root, ['clone', paths.here, paths.there]);
  await runGit(paths.there, ['config', 'user.email', 'test@goodvibes.local']);
  await runGit(paths.there, ['config', 'user.name', 'GoodVibes Test']);
  return paths;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('vcs-git handoff-bundle', () => {
  test('a worktree arrives with its commits, its files and what was staged, and goes only once its work is taken over', async () => {
    const { root, here, there, dataDir, bundle } = await twoComputers('gv-handoff-rt-');
    const baseSha = await runGit(there, ['rev-parse', 'HEAD']);

    const hookSentinel = join(root, 'hook-ran.txt');
    const hookPath = join(there, '.git', 'hooks', 'post-checkout');
    mkdirSync(join(there, '.git', 'hooks'), { recursive: true });
    writeFileSync(hookPath, `#!/bin/sh\necho ran > "${hookSentinel}"\n`, 'utf8');
    chmodSync(hookPath, 0o755);

    const picture = (n: number): Buffer => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 255, 254, n]);
    mkdirSync(join(here, 'tracked', '.goodvibes'), { recursive: true });
    writeFileSync(join(here, 'tracked', '.goodvibes', 'rules.md'), 'ours\n', 'utf8');
    writeFileSync(join(here, 'logo.png'), picture(1));
    writeFileSync(join(here, 'old.txt'), 'goes\n', 'utf8');
    await runGit(here, ['add', '-A']);
    await runGit(here, ['commit', '-m', 'add feature']);
    const headSha = await runGit(here, ['rev-parse', 'HEAD']);

    writeFileSync(join(here, 'feature.ts'), 'export const feature = 2;\n', 'utf8');
    // An ignored file that was staged all the same, and changed since
    writeFileSync(join(here, '.git', 'info', 'exclude'), '*.cfg\n', 'utf8');
    writeFileSync(join(here, 'local.cfg'), 'staged\n', 'utf8');
    await runGit(here, ['add', '-f', 'feature.ts', 'local.cfg']);
    writeFileSync(join(here, 'local.cfg'), 'changed since\n', 'utf8');
    writeFileSync(join(here, 'README.md'), 'hello\nnot staged\n', 'utf8');
    writeFileSync(join(here, 'logo.png'), picture(2));
    writeFileSync(join(here, 'tracked', '.goodvibes', 'rules.md'), 'ours, changed\n', 'utf8');
    writeFileSync(join(here, 'notes of today.txt'), 'new\n', 'utf8');
    symlinkSync('README.md', join(here, 'link.txt'));
    rmSync(join(here, 'old.txt'));
    mkdirSync(join(here, '.goodvibes'), { recursive: true });
    writeFileSync(join(here, '.goodvibes', 'local.json'), '{"local":true}\n', 'utf8');
    const statusBefore = await runGit(here, ['status', '--porcelain']);

    const packed = await packHandoffRepository([{ id: 'w0', worktree: here, checkpoints: [] }], { outFile: bundle, maxBytes: 64 * MiB });
    const [worktree] = packed.worktrees;
    expect(worktree!.headSha).toBe(headSha);
    expect(packed.warnings).toEqual(['".goodvibes" is not part of the repository and stays behind.']);
    // Nothing here is changed by it.
    expect(await runGit(here, ['status', '--porcelain'])).toBe(statusBefore);
    expect(await runGit(here, ['for-each-ref', 'refs/goodvibes/'])).toBe('');

    const imported = await importGitBundle(there, bundle, 'Handoff_42', { expectedSha256: packed.bundleSha256 });
    expect(imported.refPrefix).toBe('refs/goodvibes/handoff/handoff_42');
    expect(await runGit(there, ['rev-parse', 'HEAD'])).toBe(baseSha);

    const arrived = await materializeHandoffWorktree({ repoRoot: there, dataDir, handoffId: 'Handoff_42', ...worktree! });
    expect(arrived.branchName).toBe('gv/handoff-handoff_42');
    expect(realpathSync(arrived.worktreePath)).toBe(realpathSync(join(dataDir, 'worktrees', 'handoff-handoff_42')));
    expect(isMarkedProductWorktree(arrived.worktreePath)).toBe(true);
    const read = (name: string): string => readFileSync(join(arrived.worktreePath, name), 'utf8');
    expect(read('feature.ts')).toBe('export const feature = 2;\n');
    expect(read('README.md')).toBe('hello\nnot staged\n');
    expect(read('notes of today.txt')).toBe('new\n');
    expect(read('tracked/.goodvibes/rules.md')).toBe('ours, changed\n');
    expect(readFileSync(join(arrived.worktreePath, 'logo.png')).equals(picture(2))).toBe(true);
    expect(readlinkSync(join(arrived.worktreePath, 'link.txt'))).toBe('README.md');
    expect(existsSync(join(arrived.worktreePath, 'old.txt'))).toBe(false);
    expect(await runGit(arrived.worktreePath, ['rev-parse', 'HEAD'])).toBe(headSha);
    expect(await runGit(arrived.worktreePath, ['diff', '--cached', '--name-only'])).toBe('feature.ts\nlocal.cfg');
    expect(await runGit(arrived.worktreePath, ['show', ':local.cfg'])).toBe('staged');
    expect(read('local.cfg')).toBe('changed since\n');
    expect(existsSync(hookSentinel)).toBe(false);

    const prune = () => pruneOrphanManagedWorktrees(there, new Set(), { minAgeMs: 0, deleteBranches: true });
    // Changes that are not committed, then commits that are nowhere else, keep it.
    expect((await prune()).skippedDirtyPaths).toContain(realpathSync(arrived.worktreePath));
    await runGit(arrived.worktreePath, ['add', '-A']);
    await runGit(arrived.worktreePath, ['commit', '-m', 'work that arrived']);
    expect((await prune()).skippedDirtyPaths).toContain(realpathSync(arrived.worktreePath));
    expect(existsSync(arrived.worktreePath)).toBe(true);

    await runGit(there, ['merge', '--no-edit', arrived.branchName]);
    await runGit(there, ['worktree', 'lock', arrived.worktreePath]);
    const locked = await prune();
    expect(locked.errors).toEqual([]);
    expect(locked.skippedActivePaths).toContain(arrived.worktreePath);
    await runGit(there, ['worktree', 'unlock', arrived.worktreePath]);
    const gone = await prune();
    expect(gone.removedWorktreePaths).toContain(arrived.worktreePath);
    expect((await listGitBranches(there)).branches).not.toContain(arrived.branchName);
  });

  test('a password in a commit, a change and a new file arrives as it is', async () => {
    const { here, there, dataDir, bundle } = await twoComputers('gv-handoff-sec-');
    const password = ['Zq', 'pass', '1', 'wort'].join('');
    writeFileSync(join(here, 'config.ts'), `export const password = "${password}";\n`, 'utf8');
    await runGit(here, ['add', 'config.ts']);
    await runGit(here, ['commit', '-m', 'add config']);
    writeFileSync(join(here, 'README.md'), `password: ${password}\n`, 'utf8');
    writeFileSync(join(here, '.env'), `DB_PASSWORD=${password}\n`, 'utf8');

    const packed = await packHandoffRepository([{ id: 'w0', worktree: here, checkpoints: [] }], { outFile: bundle, maxBytes: 64 * MiB });
    await importGitBundle(there, bundle, 'pw');
    const { worktreePath } = await materializeHandoffWorktree({ repoRoot: there, dataDir, handoffId: 'pw', ...packed.worktrees[0]! });
    expect(readFileSync(join(worktreePath, 'config.ts'), 'utf8')).toBe(`export const password = "${password}";\n`);
    expect(readFileSync(join(worktreePath, 'README.md'), 'utf8')).toBe(`password: ${password}\n`);
    expect(readFileSync(join(worktreePath, '.env'), 'utf8')).toBe(`DB_PASSWORD=${password}\n`);
  });

  test('a bundle that is not the one that was announced is refused', async () => {
    const { here, there, bundle } = await twoComputers('gv-handoff-sha-');
    await packHandoffRepository([{ id: 'w0', worktree: here, checkpoints: [] }], { outFile: bundle, maxBytes: 64 * MiB });
    for (const expectedSha256 of ['', '0'.repeat(64)]) {
      const verified = await verifyGitBundle(there, bundle, { expectedSha256 });
      expect(verified.valid).toBe(false);
      expect(verified.error).toContain('SHA-256 mismatch');
    }
  });

  test('checkpoints travel, and what is too much is left out by its size and named', async () => {
    const { root, here, there, dataDir, bundle } = await twoComputers('gv-handoff-size-');
    // Bytes that can not be made smaller, different for each file.
    const noise = (seed: number, bytes: number): Buffer => {
      const out = Buffer.alloc(bytes);
      let x = seed * 2_654_435_761 >>> 0;
      for (let i = 0; i < bytes; i += 1) {
        x = Math.imul(x ^ (x >>> 15), 2_246_822_519) + 0x6d2b79f5 >>> 0;
        out[i] = x >>> 11;
      }
      return out;
    };
    writeFileSync(join(here, 'history.bin'), noise(1, MiB));
    await runGit(here, ['add', '-A']);
    await runGit(here, ['commit', '-m', 'a large file']);
    await runGit(here, ['remote', 'add', 'origin', there]);
    await runGit(there, ['checkout', '--detach']);
    await runGit(here, ['push', '-u', 'origin', 'main']);
    writeFileSync(join(here, 'README.md'), 'changed\n', 'utf8');

    const tree = await runGit(here, ['rev-parse', 'HEAD^{tree}']);
    const checkpoint = await runGit(here, ['commit-tree', tree, '-p', 'HEAD', '-m', 'saved state']);
    const pack = (maxBytes: number) => packHandoffRepository(
      [{ id: 'w0', worktree: here, checkpoints: [{ id: 'cp', commitSha: checkpoint }] }],
      { outFile: bundle, maxBytes },
    );

    // The commits that were pushed are the ones the other computer can have.
    const cut = await pack(MiB / 2);
    expect(cut.warnings).toEqual([]);
    expect(cut.worktrees[0]!.checkpointIds).toEqual(['cp']);
    await importGitBundle(there, bundle, 'cut');
    expect(await runGit(there, ['cat-file', '-t', checkpoint])).toBe('commit');
    const stranger = join(root, 'stranger');
    mkdirSync(stranger);
    await initRepo(stranger);
    await expect(importGitBundle(stranger, bundle, 'cut')).rejects.toBeInstanceOf(MissingCommitsError);

    writeFileSync(join(here, 'video.bin'), noise(2, 2 * MiB));
    const without = await pack(MiB / 2);
    expect(without.warnings).toHaveLength(2);
    expect(without.warnings.at(-1)).toContain('"video.bin"');
    await importGitBundle(there, bundle, 'without');
    const { worktreePath } = await materializeHandoffWorktree({ repoRoot: there, dataDir, handoffId: 'without', ...without.worktrees[0]! });
    expect(readFileSync(join(worktreePath, 'README.md'), 'utf8')).toBe('changed\n');
    expect(existsSync(join(worktreePath, 'video.bin'))).toBe(false);
  });
});
