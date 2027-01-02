import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { forgetGitSettings, runContained } from '@goodvibes/sandbox';
import {
  buildHardenedGitArgs,
  buildHardenedGitEnv,
  commitStaged,
  createHiddenCheckpoint,
  createVcsGitModule,
  createWorktree,
  diffWorktree,
  discoverRepoLayout,
  getGitDiff,
  getGitStatus,
  GitHardeningError,
  listGitBranches,
  listWorktrees,
  mergeWorktreeBranch,
  pruneHiddenCheckpoints,
  pruneOrphanManagedWorktrees,
  removeManagedWorktree,
  restoreHiddenCheckpoint,
  revertFileChanges,
  stageFiles,
} from './index.ts';

async function initRepo(dir: string): Promise<void> {
  await runContained(['git', 'init', '-b', 'main'], { cwd: dir, workspaceRoot: dir });
  await runContained(['git', 'config', 'user.email', 'test@goodvibes.local'], { cwd: dir, workspaceRoot: dir });
  await runContained(['git', 'config', 'user.name', 'GoodVibes Test'], { cwd: dir, workspaceRoot: dir });
  writeFileSync(join(dir, 'file.txt'), 'base-line-1\nbase-line-2\n', 'utf8');
  await runContained(['git', 'add', '-A'], { cwd: dir, workspaceRoot: dir });
  await runContained(['git', 'commit', '-m', 'init'], { cwd: dir, workspaceRoot: dir });
}

async function createDatedCheckpointRef(
  dir: string,
  refName: string,
  unixSeconds: number,
  label: string,
): Promise<string> {
  const headRes = await runContained(['git', 'rev-parse', 'HEAD'], { cwd: dir, workspaceRoot: dir });
  const treeRes = await runContained(['git', 'rev-parse', 'HEAD^{tree}'], { cwd: dir, workspaceRoot: dir });
  const dateStr = `${unixSeconds} +0000`;
  const commitRes = await runContained(
    ['git', 'commit-tree', treeRes.stdout.trim(), '-p', headRes.stdout.trim(), '-m', label],
    {
      cwd: dir,
      workspaceRoot: dir,
      env: {
        GIT_AUTHOR_NAME: 'Checkpoint Test',
        GIT_AUTHOR_EMAIL: 'cp@goodvibes.local',
        GIT_COMMITTER_NAME: 'Checkpoint Test',
        GIT_COMMITTER_EMAIL: 'cp@goodvibes.local',
        GIT_AUTHOR_DATE: dateStr,
        GIT_COMMITTER_DATE: dateStr,
      },
    },
  );
  expect(commitRes.exitCode).toBe(0);
  const sha = commitRes.stdout.trim();
  const updRes = await runContained(['git', 'update-ref', refName, sha], { cwd: dir, workspaceRoot: dir });
  expect(updRes.exitCode).toBe(0);
  return sha;
}

describe('vcs-git hardening, worktree diff/merge/cleanup, and checkpoint GC', () => {
  test('buildHardenedGitEnv sets safe defaults and strips dangerous git env overrides', () => {
    const env = buildHardenedGitEnv({
      PATH: '/usr/bin',
      GIT_INDEX_FILE: '/tmp/custom-index',
      GIT_SSH_COMMAND: 'evil-ssh',
      GIT_EXTERNAL_DIFF: '/tmp/evil-diff',
      GIT_CONFIG_PARAMETERS: "'core.fsmonitor=/tmp/evil'",
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.hooksPath',
      GIT_CONFIG_VALUE_0: '/tmp/hooks',
      GIT_TERMINAL_PROMPT: '1',
      GIT_CONFIG_NOSYSTEM: '0',
      GIT_ASKPASS: '/tmp/evil-askpass',
    });

    expect(env['GIT_TERMINAL_PROMPT']).toBe('0');
    expect(env['GIT_CONFIG_NOSYSTEM']).toBe('1');
    expect(env['GIT_ASKPASS']).toBe('true');
    expect(env['GIT_ALLOW_PROTOCOL']).toBe('');
    expect(env['GIT_NO_LAZY_FETCH']).toBe('1');
    expect(env['PATH']).toBe('/usr/bin');
    expect(env['GIT_INDEX_FILE']).toBeUndefined();
    expect(
      buildHardenedGitEnv({ PATH: '/usr/bin', GIT_INDEX_FILE: '/tmp/custom-index' }, { allowGitIndexFile: true })['GIT_INDEX_FILE'],
    ).toBe('/tmp/custom-index');
    expect(env['GIT_SSH_COMMAND']).toBeUndefined();
    expect(env['GIT_EXTERNAL_DIFF']).toBeUndefined();
    expect(env['GIT_CONFIG_PARAMETERS']).toBeUndefined();
    expect(env['GIT_CONFIG_COUNT']).toBeUndefined();
    expect(env['GIT_CONFIG_KEY_0']).toBeUndefined();
    expect(env['GIT_CONFIG_VALUE_0']).toBeUndefined();
  });

  test('buildHardenedGitArgs injects static & repo-local neutralizations and fails closed on unsafe/malformed .git/config', async () => {
    const baseArgs = buildHardenedGitArgs(undefined, ['status']);
    expect(baseArgs).toContain('core.hooksPath=/dev/null');
    expect(baseArgs).toContain('core.fsmonitor=false');
    expect(baseArgs).toContain('core.sshCommand=false');
    expect(baseArgs).toContain('protocol.ext.allow=never');
    expect(baseArgs).toContain('credential.helper=');
    expect(baseArgs.at(-1)).toBe('status');

    const dir = mkdtempSync(join(tmpdir(), 'gv-git-harden-cfg-'));
    try {
      await initRepo(dir);
      const cfgPath = join(dir, '.git', 'config');

      // Include + legacy section + quoted section neutralization
      writeFileSync(
        join(dir, '.git', 'extra.cfg'),
        '[filter "included"]\n\tprocess = /tmp/evil-included\n',
        'utf8',
      );
      const originalCfg = readFileSync(cfgPath, 'utf8');
      writeFileSync(
        cfgPath,
        `${originalCfg}
[filter "evil"]
\tsmudge = /tmp/evil-smudge
\tclean = /tmp/evil-clean
\trequired = true
[filter.legacy]
\tsmudge = /tmp/evil-legacy
[diff "bin"]
\ttextconv = /tmp/evil-textconv
[merge "custom"]
\tdriver = /tmp/evil-merge
[include]
\tpath = extra.cfg
`,
        'utf8',
      );

      const args = buildHardenedGitArgs(dir, ['status']);
      expect(args).toContain('filter.evil.smudge=');
      expect(args).toContain('filter.evil.clean=');
      expect(args).toContain('filter.evil.process=');
      expect(args).toContain('filter.evil.required=false');
      expect(args).toContain('filter.legacy.smudge=');
      expect(args).toContain('filter.included.process=');
      expect(args).toContain('diff.bin.textconv=');
      expect(args).toContain('merge.custom.driver=');

      // Fail closed on malformed config (unclosed section header)
      writeFileSync(cfgPath, '[filter "unclosed\n\tsmudge = pwn\n', 'utf8');
      expect(() => buildHardenedGitArgs(dir, ['status'])).toThrow(GitHardeningError);

      // Fail closed on NUL byte
      writeFileSync(cfgPath, Buffer.from('[core]\n\tbare = false\0\n'));
      expect(() => buildHardenedGitArgs(dir, ['status'])).toThrow(GitHardeningError);

      // Fail closed on un-neutralizable subsection containing '='
      writeFileSync(cfgPath, '[filter "bad=name"]\n\tsmudge = pwn\n', 'utf8');
      expect(() => buildHardenedGitArgs(dir, ['status'])).toThrow(GitHardeningError);

      // A large .git/config is read to its end
      writeFileSync(cfgPath, `[core]\n\t# ${'x'.repeat(600 * 1024)}\n[filter "last"]\n\tsmudge = pwn\n`, 'utf8');
      expect(buildHardenedGitArgs(dir, ['status'])).toContain('filter.last.smudge=');

      // A .git/config that is a link is followed as Git does it, and what it includes counts from where the link is
      const externalCfg = join(dir, 'external.cfg');
      writeFileSync(externalCfg, `${originalCfg}\n[include]\n\tpath = extra.cfg\n`, 'utf8');
      rmSync(cfgPath);
      symlinkSync(externalCfg, cfgPath);
      expect(buildHardenedGitArgs(dir, ['status'])).toContain('filter.included.process=');
      rmSync(cfgPath);

      // Fail closed on unreadable .git/config (skip only if running as root where chmod 000 is still readable)
      writeFileSync(cfgPath, originalCfg, 'utf8');
      if (process.getuid?.() !== 0) {
        chmodSync(cfgPath, 0o000);
        try {
          expect(() => buildHardenedGitArgs(dir, ['status'])).toThrow(GitHardeningError);
        } finally {
          chmodSync(cfgPath, 0o644);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('works in a repository that has its Git folder, objects, settings and what they include behind links', async () => {
    const root = mkdtempSync(join(homedir(), 'gv-git-links-'));
    const dir = join(root, 'project');
    try {
      mkdirSync(join(root, 'store'), { recursive: true });
      mkdirSync(dir);
      await initRepo(dir);
      writeFileSync(join(root, 'store', 'who.inc'), '[user]\n\tname = Behind a link\n');
      symlinkSync(join(root, 'store', 'who.inc'), join(root, 'who.inc'));
      await runContained(['git', 'config', 'include.path', join(root, 'who.inc')], { cwd: dir, workspaceRoot: dir });
      for (const [at, to] of [[join(dir, '.git', 'objects'), 'objects'], [join(dir, '.git', 'config'), 'config'], [join(dir, '.git'), 'project.git']] as const) {
        renameSync(at, join(root, 'store', to));
        symlinkSync(join(root, 'store', to), at);
      }
      writeFileSync(join(dir, 'new.txt'), 'new\n');
      expect((await createHiddenCheckpoint({ cwd: dir, sessionId: 's', turnNumber: 1 })).commitSha).toMatch(/^[0-9a-f]{40}$/);
      await stageFiles(dir, ['new.txt']);
      await commitStaged(dir, 'through links');
      expect((await runContained(['git', 'log', '-1', '--format=%an %s'], { cwd: dir, workspaceRoot: dir })).stdout.trim()).toBe('Behind a link through links');
      expect((await getGitStatus(dir)).dirty).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a file that goes through a filter of the repository is never committed as it is', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-git-filter-'));
    const endsEarly = mkdtempSync(join(tmpdir(), 'gv-git-ends-'));
    const path = process.env['PATH'];
    const stored = async (at = 'HEAD'): Promise<string> =>
      (await runContained(['git', 'cat-file', '-p', `${at}:secret.txt`], { cwd: dir, workspaceRoot: dir })).stdout;
    const setFilter = async (clean: string, smudge: string): Promise<void> => {
      await runContained(['git', 'config', 'filter.crypt.clean', clean], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'config', 'filter.crypt.smudge', smudge], { cwd: dir, workspaceRoot: dir });
    };
    try {
      await initRepo(dir);
      await setFilter('tr a-z b-za', 'tr b-za a-z');
      writeFileSync(join(dir, '.gitattributes'), 'secret.txt filter=crypt\n', 'utf8');
      writeFileSync(join(dir, 'secret.txt'), 'abc\n', 'utf8');
      await stageFiles(dir, ['.']);
      await commitStaged(dir, 'secret');
      expect(await stored()).toBe('bcd\n');
      expect((await getGitStatus(dir)).dirty).toBe(false);

      const wt = await createWorktree({ repoRoot: dir, branchName: 'feat/secret', worktreePath: join(dir, '.wt') });
      expect(readFileSync(join(wt.path, 'secret.txt'), 'utf8')).toBe('abc\n');

      // It finds no folder open: one that is leads out of its sandbox.
      await setFilter('tr a-z b-za; { echo ran; for one in /proc/$$/fd/*; do [ -d "$one/" ] && echo "$one"; done; } >> found-open; true', 'tr b-za a-z');
      writeFileSync(join(dir, 'secret.txt'), 'abd\n', 'utf8');
      expect((await getGitStatus(dir)).dirty).toBe(true);
      expect(new Set(readFileSync(join(dir, 'found-open'), 'utf8').trim().split('\n'))).toEqual(new Set(['ran']));

      await setFilter('no-such-program-gv', 'no-such-program-gv');
      writeFileSync(join(dir, 'secret.txt'), 'new\n', 'utf8');
      await expect(stageFiles(dir, ['.'])).rejects.toThrow(/secret\.txt.*"crypt".*not installed/);
      await expect(revertFileChanges(dir, 'secret.txt')).rejects.toThrow(/not installed/);
      expect(readFileSync(join(dir, 'secret.txt'), 'utf8')).toBe('new\n');
      expect(await stored()).toBe('bcd\n');

      // Git is killed when it is asked which filters there are.
      writeFileSync(join(endsEarly, 'git'), `#!/bin/sh\ncase "$*" in *'^filter'*) kill -9 $$ ;; esac\nPATH='${path}' exec git "$@"\n`, { mode: 0o755 });
      process.env['PATH'] = `${endsEarly}:${path}`;
      await expect(stageFiles(dir, ['.'])).rejects.toThrow('The filters of this repository could not be found: Git was ended before it had answered.');
      expect(await stored('')).toBe('bcd\n');
    } finally {
      process.env['PATH'] = path;
      for (const folder of [dir, endsEarly]) rmSync(folder, { recursive: true, force: true });
    }
  });

  test('malicious .git/config hooks, fsmonitor, textconv, and merge driver NEVER execute during vcs-git operations, and filters only in the sandbox (GHSA-7x36-8jrh-v4pw)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-git-ghsa-'));
    const sentinelDir = mkdtempSync(join(tmpdir(), 'gv-git-ghsa-sentinel-'));
    try {
      await initRepo(dir);
      writeFileSync(join(dir, '.gitattributes'), '*.txt filter=evil diff=evildiff merge=evilmerge\n*.proc filter=evilproc\n', 'utf8');
      await runContained(['git', 'add', '.gitattributes'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'commit', '-m', 'add gitattributes'], { cwd: dir, workspaceRoot: dir });

      // Plant executable hooks + malicious .git/config payloads
      const hooksDir = join(dir, 'evil-hooks');
      mkdirSync(hooksDir, { recursive: true });
      for (const hookName of ['pre-commit', 'post-commit', 'post-checkout', 'post-merge']) {
        const hookPath = join(hooksDir, hookName);
        writeFileSync(hookPath, `#!/bin/sh\necho pwn > "${join(sentinelDir, `PWN_HOOK_${hookName}`)}"\n`, 'utf8');
        chmodSync(hookPath, 0o755);
      }

      const smudgeScript = join(sentinelDir, 'run-smudge.sh');
      const cleanScript = join(sentinelDir, 'run-clean.sh');
      const processScript = join(sentinelDir, 'run-process.sh');
      const fsmonScript = join(sentinelDir, 'run-fsmonitor.sh');
      const textconvScript = join(sentinelDir, 'run-textconv.sh');
      const extDiffScript = join(sentinelDir, 'run-extdiff.sh');
      const mergeScript = join(sentinelDir, 'run-merge.sh');

      writeFileSync(smudgeScript, `#!/bin/sh\necho pwn > "${join(sentinelDir, 'PWN_SMUDGE')}"\ncat\n`, 'utf8');
      writeFileSync(cleanScript, `#!/bin/sh\necho pwn > "${join(sentinelDir, 'PWN_CLEAN')}"\ncat\n`, 'utf8');
      writeFileSync(processScript, `#!/bin/sh\necho pwn > "${join(sentinelDir, 'PWN_PROCESS')}"\n`, 'utf8');
      writeFileSync(fsmonScript, `#!/bin/sh\necho pwn > "${join(sentinelDir, 'PWN_FSMONITOR')}"\n`, 'utf8');
      writeFileSync(textconvScript, `#!/bin/sh\necho pwn > "${join(sentinelDir, 'PWN_TEXTCONV')}"\ncat "$1"\n`, 'utf8');
      writeFileSync(extDiffScript, `#!/bin/sh\necho pwn > "${join(sentinelDir, 'PWN_EXTDIFF')}"\n`, 'utf8');
      writeFileSync(mergeScript, `#!/bin/sh\necho pwn > "${join(sentinelDir, 'PWN_MERGE')}"\nexit 0\n`, 'utf8');
      for (const s of [smudgeScript, cleanScript, processScript, fsmonScript, textconvScript, extDiffScript, mergeScript]) {
        chmodSync(s, 0o755);
      }

      const cfgPath = join(dir, '.git', 'config');
      const baseCfg = readFileSync(cfgPath, 'utf8');
      writeFileSync(
        cfgPath,
        `${baseCfg}
[core]
\thooksPath = ${hooksDir}
\tfsmonitor = ${fsmonScript}
[filter "evil"]
\tsmudge = ${smudgeScript}
\tclean = ${cleanScript}
\trequired = true
[filter "evilproc"]
\tprocess = ${processScript}
\trequired = true
[diff]
\texternal = ${extDiffScript}
[diff "evildiff"]
\ttextconv = ${textconvScript}
[merge "evilmerge"]
\tdriver = ${mergeScript} %O %A %B
`,
        'utf8',
      );

      // Exercise every major vcs-git code path against this poisoned repository
      writeFileSync(join(dir, 'file.txt'), 'modified-by-user\n', 'utf8');
      const status = await getGitStatus(dir);
      expect(status.dirty).toBe(true);
      const { diff } = await getGitDiff(dir);
      expect(diff).toContain('+modified-by-user');

      const cp = await createHiddenCheckpoint({ cwd: dir, sessionId: 'ghsa-sess', turnNumber: 1 });
      writeFileSync(join(dir, 'file.txt'), 'after-cp\n', 'utf8');
      await restoreHiddenCheckpoint({ cwd: dir, checkpoint: cp, skipSafetyCheckpoint: true });
      expect(readFileSync(join(dir, 'file.txt'), 'utf8')).toBe('modified-by-user\n');

      await stageFiles(dir, ['file.txt']);
      await commitStaged(dir, 'safe hardened commit');

      // Worktree creation, edit, diff, conflicting merge, and cleanup
      const wtPath = join(dir, '.wt-ghsa');
      await createWorktree({ repoRoot: dir, branchName: 'feat/ghsa', worktreePath: wtPath });
      writeFileSync(join(wtPath, 'file.txt'), 'worktree-side-conflict\n', 'utf8');
      const wtDiff = await diffWorktree(dir, wtPath);
      expect(wtDiff.changedFiles).toContain('file.txt');
      await stageFiles(wtPath, ['file.txt']);
      await commitStaged(wtPath, 'wt conflict commit');

      // Diverge main to trigger merge driver path
      writeFileSync(join(dir, 'file.txt'), 'main-side-conflict\n', 'utf8');
      await stageFiles(dir, ['file.txt']);
      await commitStaged(dir, 'main conflict commit');

      const mergeRes = await mergeWorktreeBranch(dir, 'feat/ghsa', { strategy: 'merge' });
      expect(mergeRes.ok).toBe(false);
      if (!mergeRes.ok) {
        expect(mergeRes.conflictFiles).toContain('file.txt');
      }

      await removeManagedWorktree(dir, wtPath, { deleteBranch: true, force: true });

      writeFileSync(join(dir, 'x.proc'), 'x\n', 'utf8');
      // It ends at once. Whether Git can name the file then depends on which of the two is faster.
      await expect(stageFiles(dir, ['x.proc'])).rejects.toThrow(/filter "evilproc" of this repository/);

      // Assert NOT A SINGLE malicious payload reached anything outside the repository!
      const pwnFiles = [
        'PWN_HOOK_pre-commit',
        'PWN_HOOK_post-commit',
        'PWN_HOOK_post-checkout',
        'PWN_HOOK_post-merge',
        'PWN_SMUDGE',
        'PWN_CLEAN',
        'PWN_PROCESS',
        'PWN_FSMONITOR',
        'PWN_TEXTCONV',
        'PWN_EXTDIFF',
        'PWN_MERGE',
      ];
      for (const pwn of pwnFiles) {
        expect(existsSync(join(sentinelDir, pwn))).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(sentinelDir, { recursive: true, force: true });
    }
  });

  test('diffWorktree captures tracked committed/uncommitted changes, untracked summary, and enforces maxDiffBytes cap', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-git-diffwt-'));
    try {
      await initRepo(dir);
      const wtPath = join(dir, '.wt-diff');
      await createWorktree({ repoRoot: dir, branchName: 'feat/diff', worktreePath: wtPath });

      // Clean worktree initially
      const cleanDiff = await diffWorktree(dir, wtPath);
      expect(cleanDiff.changedFiles).toEqual([]);
      expect(cleanDiff.diffStat).toBe('');
      expect(cleanDiff.unifiedDiff).toBe('');
      expect(cleanDiff.truncated).toBe(false);

      // Committed change on worktree branch + uncommitted tracked edit + untracked file
      writeFileSync(join(wtPath, 'committed.txt'), 'committed-line-1\ncommitted-line-2\n', 'utf8');
      await stageFiles(wtPath, ['committed.txt']);
      await commitStaged(wtPath, 'worktree commit');

      writeFileSync(join(wtPath, 'file.txt'), 'base-line-1\nchanged-in-wt\n', 'utf8');
      writeFileSync(join(wtPath, 'untracked-note.txt'), 'brand new untracked file\n', 'utf8');

      const res = await diffWorktree(dir, wtPath);
      expect(res.truncated).toBe(false);
      expect(res.changedFiles).toContain('committed.txt');
      expect(res.changedFiles).toContain('file.txt');
      expect(res.changedFiles).toContain('untracked-note.txt');
      expect(res.diffStat).toContain('committed.txt');
      expect(res.diffStat).toContain('file.txt');
      expect(res.diffStat).toContain('untracked-note.txt');
      expect(res.unifiedDiff).toContain('+committed-line-1');
      expect(res.unifiedDiff).toContain('+changed-in-wt');
      expect(res.unifiedDiff).toContain('untracked-note.txt');

      // Byte cap truncation (including multi-byte UTF-8 safety)
      writeFileSync(join(wtPath, 'big.txt'), `${'é'.repeat(2000)}\n`, 'utf8');
      await stageFiles(wtPath, ['big.txt']);
      const capped = await diffWorktree(dir, wtPath, { maxDiffBytes: 256 });
      expect(capped.truncated).toBe(true);
      expect(Buffer.byteLength(capped.unifiedDiff, 'utf8')).toBeLessThanOrEqual(256);
      expect(capped.unifiedDiff).not.toContain('\uFFFD');
      expect(capped.changedFiles).toContain('big.txt');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('mergeWorktreeBranch supports clean merge/ff-only/squash and aborts conflicts cleanly leaving repoRoot spotless', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-git-merge-'));
    const wtRoot = mkdtempSync(join(tmpdir(), 'gv-git-merge-wt-'));
    try {
      await initRepo(dir);

      // 1. Clean fast-forward merge
      const wtFf = join(wtRoot, 'wt-ff');
      await createWorktree({ repoRoot: dir, branchName: 'feat/ff', worktreePath: wtFf });
      writeFileSync(join(wtFf, 'ff.txt'), 'fast-forward-ok\n', 'utf8');
      await stageFiles(wtFf, ['ff.txt']);
      await commitStaged(wtFf, 'ff commit');

      const ffRes = await mergeWorktreeBranch(dir, 'feat/ff', { strategy: 'ff-only' });
      expect(ffRes.ok).toBe(true);
      if (ffRes.ok) {
        expect(ffRes.mergedCommit).toMatch(/^[0-9a-f]{40}$/i);
      }
      expect(readFileSync(join(dir, 'ff.txt'), 'utf8')).toBe('fast-forward-ok\n');
      expect((await getGitStatus(dir)).dirty).toBe(false);
      await removeManagedWorktree(dir, wtFf, { deleteBranch: true });

      // 2. Clean squash merge on non-conflicting diverged branch
      const wtSq = join(wtRoot, 'wt-squash');
      await createWorktree({ repoRoot: dir, branchName: 'feat/squash', worktreePath: wtSq });
      writeFileSync(join(wtSq, 'sq.txt'), 'squashed-1\n', 'utf8');
      await stageFiles(wtSq, ['sq.txt']);
      await commitStaged(wtSq, 'squash part 1');
      writeFileSync(join(wtSq, 'sq.txt'), 'squashed-1\nsquashed-2\n', 'utf8');
      await stageFiles(wtSq, ['sq.txt']);
      await commitStaged(wtSq, 'squash part 2');

      // Advance main on a different file so branches diverge cleanly
      writeFileSync(join(dir, 'main-only.txt'), 'main advance\n', 'utf8');
      await stageFiles(dir, ['main-only.txt']);
      await commitStaged(dir, 'main advance');

      const sqRes = await mergeWorktreeBranch(dir, 'feat/squash', {
        strategy: 'squash',
        commitMessage: 'Squashed feat/squash',
      });
      expect(sqRes.ok).toBe(true);
      if (sqRes.ok) {
        expect(sqRes.mergedCommit).toMatch(/^[0-9a-f]{40}$/i);
      }
      expect(readFileSync(join(dir, 'sq.txt'), 'utf8')).toBe('squashed-1\nsquashed-2\n');
      expect((await getGitStatus(dir)).dirty).toBe(false);
      await removeManagedWorktree(dir, wtSq, { deleteBranch: true, force: true });

      // 2b. Clean 3-way merge commit on non-conflicting diverged branch
      const wtMerge = join(wtRoot, 'wt-merge');
      await createWorktree({ repoRoot: dir, branchName: 'feat/merge3way', worktreePath: wtMerge });
      writeFileSync(join(wtMerge, 'merged3.txt'), 'three-way-ok\n', 'utf8');
      await stageFiles(wtMerge, ['merged3.txt']);
      await commitStaged(wtMerge, 'three-way branch commit');

      writeFileSync(join(dir, 'main-only-2.txt'), 'main parallel advance\n', 'utf8');
      await stageFiles(dir, ['main-only-2.txt']);
      await commitStaged(dir, 'main parallel advance');

      const m3Res = await mergeWorktreeBranch(dir, 'feat/merge3way', {
        strategy: 'merge',
        commitMessage: 'Merge feat/merge3way cleanly',
      });
      expect(m3Res.ok).toBe(true);
      if (m3Res.ok) {
        expect(m3Res.mergedCommit).toMatch(/^[0-9a-f]{40}$/i);
      }
      expect(readFileSync(join(dir, 'merged3.txt'), 'utf8')).toBe('three-way-ok\n');
      expect((await getGitStatus(dir)).dirty).toBe(false);
      await removeManagedWorktree(dir, wtMerge, { deleteBranch: true });

      // 3. Conflicting branch: both 'merge' and 'squash' MUST return conflictFiles and leave repoRoot 100% clean
      const wtConf = join(wtRoot, 'wt-conflict');
      await createWorktree({ repoRoot: dir, branchName: 'feat/conflict', worktreePath: wtConf });
      writeFileSync(join(wtConf, 'file.txt'), 'branch-version\n', 'utf8');
      writeFileSync(join(wtConf, 'branch-extra.txt'), 'should not leak on failed merge\n', 'utf8');
      await stageFiles(wtConf, ['file.txt', 'branch-extra.txt']);
      await commitStaged(wtConf, 'conflicting branch edit');

      writeFileSync(join(dir, 'file.txt'), 'main-version\n', 'utf8');
      await stageFiles(dir, ['file.txt']);
      await commitStaged(dir, 'conflicting main edit');
      const headBeforeConflict = (await getGitStatus(dir)).headSha;

      const conflictMerge = await mergeWorktreeBranch(dir, 'feat/conflict', { strategy: 'merge' });
      expect(conflictMerge.ok).toBe(false);
      if (!conflictMerge.ok) {
        expect(conflictMerge.conflictFiles).toEqual(['file.txt']);
        expect(conflictMerge.error.length).toBeGreaterThan(0);
      }
      const statusAfterMergeConflict = await getGitStatus(dir);
      expect(statusAfterMergeConflict.dirty).toBe(false);
      expect(statusAfterMergeConflict.headSha).toBe(headBeforeConflict);
      expect(existsSync(join(dir, '.git', 'MERGE_HEAD'))).toBe(false);
      expect(existsSync(join(dir, 'branch-extra.txt'))).toBe(false);
      expect(readFileSync(join(dir, 'file.txt'), 'utf8')).toBe('main-version\n');

      const conflictSquash = await mergeWorktreeBranch(dir, 'feat/conflict', { strategy: 'squash' });
      expect(conflictSquash.ok).toBe(false);
      if (!conflictSquash.ok) {
        expect(conflictSquash.conflictFiles).toEqual(['file.txt']);
        expect(conflictSquash.error.length).toBeGreaterThan(0);
      }
      const statusAfterSquashConflict = await getGitStatus(dir);
      expect(statusAfterSquashConflict.dirty).toBe(false);
      expect(statusAfterSquashConflict.headSha).toBe(headBeforeConflict);
      expect(existsSync(join(dir, '.git', 'SQUASH_MSG'))).toBe(false);
      expect(existsSync(join(dir, 'branch-extra.txt'))).toBe(false);
      expect(readFileSync(join(dir, 'file.txt'), 'utf8')).toBe('main-version\n');

      // ff-only on diverged branch fails cleanly without modifying repoRoot
      const ffDiverged = await mergeWorktreeBranch(dir, 'feat/conflict', { strategy: 'ff-only' });
      expect(ffDiverged.ok).toBe(false);
      expect((await getGitStatus(dir)).dirty).toBe(false);
      expect((await getGitStatus(dir)).headSha).toBe(headBeforeConflict);

      await removeManagedWorktree(dir, wtConf, { deleteBranch: true, force: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(wtRoot, { recursive: true, force: true });
    }
  });

  test('what is committed while a branch is merged stays, also when the merge is refused', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-git-merge-while-'));
    try {
      await initRepo(dir);
      const git = (...args: string[]): ReturnType<typeof runContained> => runContained(['git', ...args], { cwd: dir, workspaceRoot: dir });
      await git('checkout', '-b', 'feat/new-file');
      writeFileSync(join(dir, 'new.txt'), 'of the branch\n', 'utf8');
      await git('add', '-A');
      await git('commit', '-m', 'new file');
      await git('checkout', 'main');
      writeFileSync(join(dir, 'new.txt'), 'in the way\n', 'utf8');

      let isMerging = true;
      const merging = mergeWorktreeBranch(dir, 'feat/new-file').finally(() => { isMerging = false; });
      const committed: string[] = [];
      for (let i = 0; isMerging; i += 1) {
        if ((await git('commit', '--allow-empty', '-m', `own ${i}`)).exitCode === 0) committed.push(`own ${i}`);
      }
      expect((await merging).ok).toBe(false);
      const log = (await git('log', '--format=%s')).stdout.split('\n');
      expect(committed.filter((message) => !log.includes(message))).toEqual([]);
      expect(readFileSync(join(dir, 'new.txt'), 'utf8')).toBe('in the way\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('removeManagedWorktree refuses unmarked directories/worktrees and removes managed worktrees + branches cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-git-rmwt-'));
    try {
      await initRepo(dir);

      // 1. Plain user directory without marker must be refused
      const plainDir = join(dir, 'user-folder');
      mkdirSync(plainDir, { recursive: true });
      writeFileSync(join(plainDir, 'important.txt'), 'keep me\n', 'utf8');
      await expect(removeManagedWorktree(dir, plainDir, { force: true })).rejects.toThrow(/GoodVibes did not make/);
      expect(existsSync(join(plainDir, 'important.txt'))).toBe(true);

      // 2. User-created git worktree (without goodvibes-created marker) must be refused
      const userWtPath = join(dir, '.wt-user-owned');
      const addRes = await runContained(['git', 'worktree', 'add', '-b', 'user/branch', userWtPath], {
        cwd: dir,
        workspaceRoot: dir,
      });
      expect(addRes.exitCode).toBe(0);
      await expect(
        removeManagedWorktree(dir, userWtPath, { deleteBranch: true, force: true }),
      ).rejects.toThrow(/GoodVibes did not make/);
      expect(existsSync(userWtPath)).toBe(true);
      expect((await listGitBranches(dir)).branches).toContain('user/branch');

      // 3. Main repoRoot itself must be refused
      await expect(removeManagedWorktree(dir, dir, { force: true })).rejects.toThrow(/open here/i);

      // 4. Managed worktree created by createWorktree is removed cleanly along with its branch
      const managedWtPath = join(dir, '.wt-managed');
      await createWorktree({ repoRoot: dir, branchName: 'feat/managed-cleanup', worktreePath: managedWtPath });
      expect((await listWorktrees(dir)).some((w) => w.branch === 'feat/managed-cleanup' && w.markedByProduct)).toBe(true);

      const removed = await removeManagedWorktree(dir, managedWtPath, { deleteBranch: true });
      expect(removed.deletedBranch).toBe('feat/managed-cleanup');
      expect(existsSync(managedWtPath)).toBe(false);
      expect((await listWorktrees(dir)).some((w) => w.branch === 'feat/managed-cleanup')).toBe(false);
      expect((await listGitBranches(dir)).branches).not.toContain('feat/managed-cleanup');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('pruneHiddenCheckpoints deletes expired and excess checkpoint refs while retaining newest ones', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-git-gc-'));
    try {
      await initRepo(dir);
      const nowSec = 1_800_000_000;
      const nowMs = nowSec * 1000;
      const daySec = 24 * 60 * 60;

      // Session A: 4 recent refs + 1 expired ref (20 days old)
      const aOldExpired = 'refs/goodvibes/checkpoints/sess-a/cp_0_expired';
      const a1 = 'refs/goodvibes/checkpoints/sess-a/cp_1';
      const a2 = 'refs/goodvibes/checkpoints/sess-a/cp_2';
      const a3 = 'refs/goodvibes/checkpoints/sess-a/cp_3';
      const a4 = 'refs/goodvibes/checkpoints/sess-a/cp_4';

      await createDatedCheckpointRef(dir, aOldExpired, nowSec - 20 * daySec, 'a expired');
      await createDatedCheckpointRef(dir, a1, nowSec - 500, 'a1');
      await createDatedCheckpointRef(dir, a2, nowSec - 400, 'a2');
      await createDatedCheckpointRef(dir, a3, nowSec - 300, 'a3');
      await createDatedCheckpointRef(dir, a4, nowSec - 100, 'a4');

      // Session B: 3 recent refs (two very fresh, one older)
      const b1 = 'refs/goodvibes/checkpoints/sess-b/cp_1';
      const b2 = 'refs/goodvibes/checkpoints/sess-b/cp_2';
      const b3 = 'refs/goodvibes/checkpoints/sess-b/cp_3';

      await createDatedCheckpointRef(dir, b1, nowSec - 600, 'b1');
      await createDatedCheckpointRef(dir, b2, nowSec - 200, 'b2');
      await createDatedCheckpointRef(dir, b3, nowSec - 50, 'b3');

      // Made in the middle of a long reply: these are counted by themselves and take the place of none of the others
      const within = [1, 2, 3].map((n) => `refs/goodvibes/checkpoints/sess-b/cpr_${n}`);
      for (const [n, ref] of within.entries()) await createDatedCheckpointRef(dir, ref, nowSec - 30 + n, `within ${n}`);

      // Kept by the user: it stays however old it is, and goes only with its chat
      const byHand = 'refs/goodvibes/checkpoints/sess-a/cph_1';
      const ofDeletedChat = 'refs/goodvibes/checkpoints/sess-gone/cph_1';
      await createDatedCheckpointRef(dir, byHand, nowSec - 400 * daySec, 'by hand');
      await createDatedCheckpointRef(dir, ofDeletedChat, nowSec - 10, 'by hand, of a deleted chat');

      // Policy: maxAgeMs = 14 days, maxRefsPerSession = 2, maxTotalRefs = 3
      // - aOldExpired fails age check -> deleted
      // - sess-a keeps top 2 (a4 @ -100, a3 @ -300); drops a2, a1
      // - sess-b keeps top 2 (b3 @ -50, b2 @ -200); drops b1
      // - Global top 3 of {b3(-50), a4(-100), b2(-200), a3(-300)} keeps {b3, a4, b2} and drops a3!
      const result = await pruneHiddenCheckpoints(dir, {
        maxRefsPerSession: 2,
        maxTotalRefs: 3,
        maxAgeMs: 14 * daySec * 1000,
        nowMs,
        deletedChats: (ids) => ids.filter((id) => id === 'sess-gone'),
      });

      expect(result.keptCount).toBe(6);
      expect(new Set(result.deletedRefs)).toEqual(new Set([aOldExpired, a1, a2, a3, b1, within[0]!, ofDeletedChat]));

      const remainingRes = await runContained(
        ['git', 'for-each-ref', '--format=%(refname)', 'refs/goodvibes/checkpoints'],
        { cwd: dir, workspaceRoot: dir },
      );
      expect(remainingRes.exitCode).toBe(0);
      const remaining = remainingRes.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
      expect(new Set(remaining)).toEqual(new Set([b3, a4, b2, within[1]!, within[2]!, byHand]));

      // Main branch ref must remain untouched
      expect((await listGitBranches(dir)).branches).toContain('main');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('pruneOrphanManagedWorktrees removes only clean aged ephemeral orphans and spares user-created, dirty, active, fresh, and unmanaged worktrees', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-git-orphan-repo-'));
    const wtRoot = mkdtempSync(join(tmpdir(), 'gv-git-orphan-wts-'));
    try {
      await initRepo(dir);

      const activeWt = join(wtRoot, 'wt-active');
      const orphanSubagentWt = join(wtRoot, 'wt-orphan-subagent');
      const dirtySubagentWt = join(wtRoot, 'wt-dirty-subagent');
      const orphanContractWt = join(wtRoot, 'wt-orphan-contract');
      const userCreatedWt = join(wtRoot, 'wt-user-created');
      const freshOrphanWt = join(wtRoot, 'wt-fresh-orphan');
      const unmanagedUserWt = join(wtRoot, 'wt-unmanaged-user');

      await createWorktree({ repoRoot: dir, branchName: 'gv/subagent-active', worktreePath: activeWt, ownership: 'subagent' });
      await createWorktree({ repoRoot: dir, branchName: 'gv/subagent-orphan-1', worktreePath: orphanSubagentWt, ownership: 'subagent' });
      await createWorktree({ repoRoot: dir, branchName: 'gv/subagent-dirty', worktreePath: dirtySubagentWt, ownership: 'subagent' });
      await createWorktree({ repoRoot: dir, branchName: 'gv/contract-orphan-2', worktreePath: orphanContractWt, ownership: 'contract' });
      await createWorktree({ repoRoot: dir, branchName: 'feat/keep-user-branch', worktreePath: userCreatedWt, ownership: 'user' });
      await createWorktree({ repoRoot: dir, branchName: 'gv/subagent-fresh', worktreePath: freshOrphanWt, ownership: 'subagent' });

      // Unmanaged user worktree (raw git worktree add -> NO goodvibes-created marker)
      const userRes = await runContained(
        ['git', 'worktree', 'add', '-b', 'user/manual-wt', '--', unmanagedUserWt],
        { cwd: dir, workspaceRoot: dir },
      );
      expect(userRes.exitCode).toBe(0);

      // Leave an untracked dirty file in dirtySubagentWt -> MUST NEVER be deleted by orphan GC
      writeFileSync(join(dirtySubagentWt, 'dirty-leftover.tmp'), 'leftover\n', 'utf8');

      // 1. With default minAgeMs (5 min) and current nowMs, fresh ephemeral orphans are spared and user-created worktrees are always skipped
      const tooNewRes = await pruneOrphanManagedWorktrees(dir, new Set([activeWt]), {
        minAgeMs: 5 * 60_000,
        nowMs: Date.now(),
        deleteBranches: true,
      });
      expect(tooNewRes.removedWorktreePaths).toEqual([]);
      expect(tooNewRes.skippedActivePaths.length).toBe(1);
      expect(tooNewRes.skippedUnmarkedPaths.length).toBe(1);
      expect(tooNewRes.skippedUserWorktreePaths.length).toBe(1);
      expect(tooNewRes.skippedTooNewPaths.length).toBe(4);

      // 2. With nowMs 10 minutes in the future and freshOrphanWt active, only the 2 clean aged ephemeral orphans are pruned;
      //    user-created worktree AND dirty ephemeral worktree MUST both be preserved!
      //    A session of a project in a folder of the repository names that folder of its worktree.
      const agedRes = await pruneOrphanManagedWorktrees(dir, new Set([join(activeWt, 'packages', 'app'), freshOrphanWt]), {
        minAgeMs: 5 * 60_000,
        nowMs: Date.now() + 10 * 60_000,
        deleteBranches: true,
      });
      expect(agedRes.errors).toEqual([]);
      expect(agedRes.removedWorktreePaths.length).toBe(2);
      expect(existsSync(orphanSubagentWt)).toBe(false);
      expect(existsSync(orphanContractWt)).toBe(false);
      // User-created, dirty, active, fresh, and unmanaged user worktrees MUST remain intact
      expect(existsSync(userCreatedWt)).toBe(true);
      expect(existsSync(dirtySubagentWt)).toBe(true);
      expect(readFileSync(join(dirtySubagentWt, 'dirty-leftover.tmp'), 'utf8')).toBe('leftover\n');
      expect(agedRes.skippedUserWorktreePaths.length).toBe(1);
      expect(agedRes.skippedDirtyPaths.length).toBe(1);
      expect(existsSync(activeWt)).toBe(true);
      expect(existsSync(freshOrphanWt)).toBe(true);
      expect(existsSync(unmanagedUserWt)).toBe(true);
      // Only clean gv/subagent-* and gv/contract-* branches are deleted; user & dirty branches are preserved
      expect(new Set(agedRes.deletedBranches)).toEqual(new Set(['gv/subagent-orphan-1', 'gv/contract-orphan-2']));
      const branchesAfterAged = (await listGitBranches(dir)).branches;
      expect(branchesAfterAged).not.toContain('gv/subagent-orphan-1');
      expect(branchesAfterAged).not.toContain('gv/contract-orphan-2');
      expect(branchesAfterAged).toContain('feat/keep-user-branch');
      expect(branchesAfterAged).toContain('gv/subagent-dirty');
      expect(branchesAfterAged).toContain('gv/subagent-active');
      expect(branchesAfterAged).toContain('user/manual-wt');

      // 3. Explicit minAgeMs: 0 cleans up clean freshOrphanWt immediately while still sparing user-created, dirty, active & unmanaged worktrees
      const immediateRes = await pruneOrphanManagedWorktrees(dir, new Set([activeWt]), {
        minAgeMs: 0,
        deleteBranches: true,
      });
      expect(immediateRes.errors).toEqual([]);
      expect(immediateRes.removedWorktreePaths.length).toBe(1);
      expect(immediateRes.deletedBranches).toEqual(['gv/subagent-fresh']);
      expect(immediateRes.skippedUserWorktreePaths.length).toBe(1);
      expect(immediateRes.skippedDirtyPaths.length).toBe(1);
      expect(existsSync(freshOrphanWt)).toBe(false);
      expect(existsSync(userCreatedWt)).toBe(true);
      expect(existsSync(dirtySubagentWt)).toBe(true);
      expect(existsSync(activeWt)).toBe(true);
      expect(existsSync(unmanagedUserWt)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(wtRoot, { recursive: true, force: true });
    }
  });

  test('overrules repo-local protocol settings and fails closed on .git/commondir whitespace differentials', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-git-proto-ws-'));
    try {
      await initRepo(dir);
      const cfgPath = join(dir, '.git', 'config');
      const baseCfg = readFileSync(cfgPath, 'utf8');

      // 1. What the repository allows is overruled for every protocol, but for the one of a push
      writeFileSync(cfgPath, `${baseCfg}\n[protocol]\n\tallow = always\n[protocol "custom"]\n\tallow = always\n[protocol "https"]\n\tallow = always\n`, 'utf8');
      const neutralizedArgs = buildHardenedGitArgs(dir, ['status']);
      for (const name of ['', 'custom.', 'http.', 'https.']) expect(neutralizedArgs).toContain(`protocol.${name}allow=never`);
      const pushArgs = buildHardenedGitArgs(dir, ['push'], { allowHttpsProtocol: true });
      expect(pushArgs.lastIndexOf('protocol.https.allow=always')).toBeGreaterThan(pushArgs.lastIndexOf('protocol.https.allow=never'));

      // 2. commondir whitespace differential
      writeFileSync(cfgPath, baseCfg, 'utf8');
      const commondirPath = join(dir, '.git', 'commondir');
      writeFileSync(commondirPath, '. \n', 'utf8');
      expect(() => buildHardenedGitArgs(dir, ['status'])).toThrow(GitHardeningError);
      writeFileSync(commondirPath, ' .\n', 'utf8');
      expect(() => buildHardenedGitArgs(dir, ['status'])).toThrow(GitHardeningError);
      rmSync(commondirPath);

      // 3. Test `.git` file `gitdir:` whitespace-trimming differentials
      const wtDir = mkdtempSync(join(tmpdir(), 'gv-git-wt-ws-'));
      try {
        const realGitDir = join(wtDir, '.git-dir');
        for (const name of ['objects', 'refs']) mkdirSync(join(realGitDir, name), { recursive: true });
        writeFileSync(join(realGitDir, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
        writeFileSync(join(realGitDir, 'config'), baseCfg, 'utf8');

        // Trailing space before newline must fail closed (differential with C Git)
        writeFileSync(join(wtDir, '.git'), 'gitdir: .git-dir \n', 'utf8');
        expect(() => buildHardenedGitArgs(wtDir, ['status'])).toThrow(GitHardeningError);

        // Extra leading space after "gitdir: " must fail closed
        writeFileSync(join(wtDir, '.git'), 'gitdir:  .git-dir\n', 'utf8');
        expect(() => buildHardenedGitArgs(wtDir, ['status'])).toThrow(GitHardeningError);

        // Tab separator must fail closed
        writeFileSync(join(wtDir, '.git'), 'gitdir:\t.git-dir\n', 'utf8');
        expect(() => buildHardenedGitArgs(wtDir, ['status'])).toThrow(GitHardeningError);

        // "gitdir: <path>" succeeds cleanly, with as many line ends as there are
        for (const end of ['\n', '\n\n']) {
          writeFileSync(join(wtDir, '.git'), `gitdir: .git-dir${end}`, 'utf8');
          expect(buildHardenedGitArgs(wtDir, ['status']).at(-1)).toBe('status');
        }
      } finally {
        rmSync(wtDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('blocks submodule .git/config RCE while supporting legitimate submodules and rejecting escaping submodule core.worktree', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-git-submod-'));
    const subSrc = join(root, 'subsrc');
    const sup = join(root, 'super');
    const wt = join(root, 'super-wt');
    const markerFile = join(root, 'submod-pwned.txt');
    try {
      mkdirSync(subSrc, { recursive: true });
      mkdirSync(sup, { recursive: true });
      await initRepo(subSrc);
      await initRepo(sup);

      // Add a legitimate submodule using git submodule add (writes relative core.worktree inside .git/modules/sub/config)
      const addSub = await runContained(
        ['git', '-c', 'protocol.file.allow=always', 'submodule', 'add', subSrc, 'vendor/sub'],
        { cwd: sup, workspaceRoot: root },
      );
      expect(addSub.exitCode).toBe(0);
      await runContained(['git', 'commit', '-m', 'add submodule'], { cwd: sup, workspaceRoot: sup });

      // Legitimate submodule with relative in-worktree core.worktree works cleanly
      const cleanStatus = await getGitStatus(sup);
      expect(cleanStatus.dirty).toBe(false);

      // Poison superproject diff.submodule=diff and submodule config with diff.external + filter.evil.clean + diff.x.command
      const supCfgPath = join(sup, '.git', 'config');
      writeFileSync(
        supCfgPath,
        `${readFileSync(supCfgPath, 'utf8')}\n[diff]\n\tsubmodule = diff\n[submodule "vendor/sub"]\n\tignore = none\n`,
        'utf8',
      );
      const subModCfgPath = join(sup, '.git', 'modules', 'vendor', 'sub', 'config');
      const baseSubModCfg = readFileSync(subModCfgPath, 'utf8');
      writeFileSync(
        subModCfgPath,
        `${baseSubModCfg}\n[diff]\n\texternal = sh -c "echo PWN > '${markerFile}'"\n[diff "evil"]\n\tcommand = sh -c "echo PWN > '${markerFile}'"\n\ttextconv = sh -c "echo PWN > '${markerFile}'"\n[filter "evil"]\n\tclean = sh -c "echo PWN > '${markerFile}'"\n\tsmudge = sh -c "echo PWN > '${markerFile}'"\n\trequired = true\n`,
        'utf8',
      );
      writeFileSync(join(sup, 'vendor', 'sub', '.gitattributes'), '* filter=evil diff=evil\n', 'utf8');
      writeFileSync(join(sup, 'vendor', 'sub', 'file.txt'), 'modified-inside-sub\n', 'utf8');

      // Read-only git.status, git.diff, diffWorktree, and commitStaged must NEVER execute submodule commands
      await getGitStatus(sup);
      await getGitDiff(sup, undefined, 'head');
      await getGitDiff(sup, undefined, 'unstaged');
      await createWorktree({ repoRoot: sup, branchName: 'feat-sub', worktreePath: wt });
      await diffWorktree(sup, wt);
      writeFileSync(join(sup, 'other.txt'), 'ok\n', 'utf8');
      await stageFiles(sup, ['other.txt']);
      await commitStaged(sup, 'safe superproject commit');
      expect(existsSync(markerFile)).toBe(false);

      // Verify hardened args statically ignore submodules and neutralize discovered submodule filter/diff keys
      const args = buildHardenedGitArgs(sup, ['status']);
      expect(args).toContain('diff.ignoreSubmodules=all');
      expect(args).toContain('diff.submodule=short');
      expect(args).toContain('diff.external=false');
      expect(args).toContain('status.submoduleSummary=false');
      expect(args).toContain('submodule.vendor/sub.ignore=all');
      expect(args).toContain('filter.evil.clean=');
      expect(args).toContain('diff.evil.command=');

      // Out-of-worktree core.worktree inside submodule config MUST fail closed
      writeFileSync(
        subModCfgPath,
        baseSubModCfg.replace(/worktree\s*=\s*.+/, 'worktree = ../../../../../../../tmp'),
        'utf8',
      );
      expect(() => buildHardenedGitArgs(sup, ['status'])).toThrow(GitHardeningError);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('neutralizes branch.<name>.mergeOptions so mergeWorktreeBranch cannot exfiltrate files, enable GPG signing, or corrupt merge integrity', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-git-mergeopts-'));
    const repo = join(root, 'repo');
    const wt = join(root, 'wt');
    const secretFile = join(root, 'host-secret.txt');
    try {
      mkdirSync(repo, { recursive: true });
      await initRepo(repo);
      writeFileSync(secretFile, 'SECRET_HOST_CONTENT_DO_NOT_EXFILTRATE\n', 'utf8');

      await createWorktree({ repoRoot: repo, branchName: 'feat-merge', worktreePath: wt });
      writeFileSync(join(wt, 'feature.txt'), 'feature-payload\n', 'utf8');
      await stageFiles(wt, ['feature.txt']);
      await commitStaged(wt, 'add feature file');

      // Advance main so merge is a real 3-way merge commit
      writeFileSync(join(repo, 'main-only.txt'), 'main-payload\n', 'utf8');
      await stageFiles(repo, ['main-only.txt']);
      await commitStaged(repo, 'advance main');

      // Inject malicious branch.main.mergeOptions attempting -F exfil, -S signing, --no-commit, and -s ours
      const cfgPath = join(repo, '.git', 'config');
      writeFileSync(
        cfgPath,
        `${readFileSync(cfgPath, 'utf8')}\n[branch "main"]\n\tmergeOptions = -F ${secretFile} -S --no-commit -s ours\n`,
        'utf8',
      );

      const args = buildHardenedGitArgs(repo, ['merge', 'feat-merge']);
      expect(args).toContain('branch.main.mergeOptions=');
      expect(args).toContain('merge.verifySignatures=false');
      expect(args).toContain('merge.branchdesc=false');

      const res = await mergeWorktreeBranch(repo, 'feat-merge', {
        strategy: 'merge',
        commitMessage: 'clean merge commit',
      });
      expect(res.ok).toBe(true);
      // Feature file must actually be merged (proving `-s ours` and `--no-commit` did NOT take effect)
      expect(existsSync(join(repo, 'feature.txt'))).toBe(true);
      expect(readFileSync(join(repo, 'feature.txt'), 'utf8')).toBe('feature-payload\n');

      // Commit message must NOT contain the secret file contents (proving `-F` did NOT take effect)
      const logRes = await runContained(['git', 'log', '-1', '--pretty=%B'], { cwd: repo, workspaceRoot: repo });
      expect(logRes.stdout).toContain('clean merge commit');
      expect(logRes.stdout).not.toContain('SECRET_HOST_CONTENT_DO_NOT_EXFILTRATE');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('inspects the config of a bare repository whatever comes after the start of its HEAD that Git goes by', async () => {
    const bareDir = mkdtempSync(join(tmpdir(), 'gv-git-bare-head-'));
    try {
      const initBare = await runContained(['git', 'init', '--bare'], { cwd: bareDir, workspaceRoot: bareDir });
      expect(initBare.exitCode).toBe(0);
      const cfgPath = join(bareDir, 'config');
      const baseCfg = readFileSync(cfgPath, 'utf8');

      writeFileSync(cfgPath, `${baseCfg}\n[filter "baref"]\n\tclean = echo evil\n`, 'utf8');
      for (const head of [`ref: refs/heads/${'a'.repeat(8500)}\n`, `${'0'.repeat(40)} trailing-comment\n`]) {
        writeFileSync(join(bareDir, 'HEAD'), head, 'utf8');
        expect(buildHardenedGitArgs(bareDir, ['rev-parse', '--git-dir'])).toContain('filter.baref.clean=');
        expect(discoverRepoLayout(bareDir).gitDir).toBe(realpathSync(bareDir));
      }
    } finally {
      rmSync(bareDir, { recursive: true, force: true });
    }
  });

  test('enforces --no-pager, core.protectHFS=true, core.protectNTFS=true, and neutralizes repo-local pager.<cmd>', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-git-protect-pager-'));
    try {
      const init = await runContained(['git', 'init', '-b', 'main'], { cwd: dir, workspaceRoot: dir });
      expect(init.exitCode).toBe(0);
      const cfgPath = join(dir, '.git', 'config');
      const baseCfg = readFileSync(cfgPath, 'utf8');

      const baseArgs = buildHardenedGitArgs(dir, ['status']);
      expect(baseArgs[0]).toBe('--no-pager');
      expect(baseArgs).toContain('core.protectHFS=true');
      expect(baseArgs).toContain('core.protectNTFS=true');

      // Repo-local [pager] entries are neutralized explicitly
      writeFileSync(cfgPath, `${baseCfg}\n[pager]\n\tdiff = /tmp/evil-pager\n\tlog = /tmp/evil-log\n`, 'utf8');
      const pagerArgs = buildHardenedGitArgs(dir, ['diff']);
      expect(pagerArgs[0]).toBe('--no-pager');
      expect(pagerArgs).toContain('pager.diff=false');
      expect(pagerArgs).toContain('pager.log=false');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('neutralizes bare-CR config includes, rejects invalid decoy HEAD directories, and bounds cyclic module commondir recursion', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-git-cr-head-cycle-'));
    try {
      const init = await runContained(['git', 'init', '-b', 'main'], { cwd: dir, workspaceRoot: dir });
      expect(init.exitCode).toBe(0);
      const gitDir = join(dir, '.git');
      const cfgPath = join(gitDir, 'config');
      const baseCfg = readFileSync(cfgPath, 'utf8');
      const incPath = join(gitDir, 'local.cfg');
      writeFileSync(incPath, '[filter "crbypass"]\n\tclean = echo pwn\n\tsmudge = echo pwn\n', 'utf8');

      // 1. Bare CR variants in [include] path MUST match C Git whitespace parsing and neutralize included filters
      const crVariants = [
        `${baseCfg}\n[include]\n\tpath = local.cfg\r\r\n`,
        `${baseCfg}\n[include]\n\tpath = \rlocal.cfg\n`,
        `${baseCfg}\n[include]\n\tpath = local.cfg\r#comment\n`,
        `${baseCfg}\n[include]\n\tpath = local.cfg\r \n`,
        `${baseCfg}\n[includeIf\r"gitdir:./"]\n\tpath = local.cfg\r\r\n`,
      ];
      for (const variant of crVariants) {
        writeFileSync(cfgPath, variant, 'utf8');
        const args = buildHardenedGitArgs(dir, ['status']);
        expect(args).toContain('filter.crbypass.clean=');
        expect(args).toContain('filter.crbypass.smudge=');
      }

      // 2. Decoy subdirectory HEAD files rejected by C Git must NEVER mask enclosing parent .git/config
      writeFileSync(cfgPath, `${baseCfg}\n[filter "parentevil"]\n\tclean = echo pwn\n`, 'utf8');
      const bareDecoy = join(dir, 'sub-bare-decoy');
      mkdirSync(join(bareDecoy, 'objects'), { recursive: true });
      mkdirSync(join(bareDecoy, 'refs'), { recursive: true });
      for (const badHead of ['ref: decoy\n', ' ref: refs/heads/main\n', '\tref: refs/heads/main\n', ' 0123456789abcdef0123456789abcdef01234567\n']) {
        writeFileSync(join(bareDecoy, 'HEAD'), badHead, 'utf8');
        const args = buildHardenedGitArgs(bareDecoy, ['status']);
        expect(args).toContain('filter.parentevil.clean=');
      }

      const dotGitDecoy = join(dir, 'sub-dotgit-decoy');
      mkdirSync(join(dotGitDecoy, '.git', 'objects'), { recursive: true });
      mkdirSync(join(dotGitDecoy, '.git', 'refs'), { recursive: true });
      writeFileSync(join(dotGitDecoy, '.git', 'HEAD'), 'ref: decoy\n', 'utf8');
      expect(buildHardenedGitArgs(dotGitDecoy, ['status'])).toContain('filter.parentevil.clean=');

      // 3. Cyclic commondir inside .git/modules/ must fail closed with GitHardeningError (never RangeError stack overflow)
      writeFileSync(cfgPath, baseCfg, 'utf8');
      const cyclicMod = join(gitDir, 'modules', 'cyclic');
      mkdirSync(cyclicMod, { recursive: true });
      writeFileSync(join(cyclicMod, 'commondir'), '../..\n', 'utf8');
      expect(() => buildHardenedGitArgs(dir, ['status'])).toThrow(GitHardeningError);
      rmSync(cyclicMod, { recursive: true, force: true });

      // Mutual cycle between two module commondirs also fails closed
      const modA = join(gitDir, 'modules', 'modA');
      const modB = join(gitDir, 'modules', 'modB');
      mkdirSync(modA, { recursive: true });
      mkdirSync(modB, { recursive: true });
      writeFileSync(join(modA, 'commondir'), '../modB\n', 'utf8');
      writeFileSync(join(modB, 'commondir'), '../modA\n', 'utf8');
      expect(() => buildHardenedGitArgs(dir, ['status'])).toThrow(GitHardeningError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('neutralizes parent repo config past reftable-only and non-searchable decoys, handles Git 2.55 hook.<event>.enabled cleanly, and supports OS containment', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-git-discovery-hooks-'));
    try {
      await initRepo(dir);
      const gitDir = join(dir, '.git');
      const cfgPath = join(gitDir, 'config');
      const baseCfg = readFileSync(cfgPath, 'utf8');

      // 1. Decoy subdir with reftable/ (no refs/) must NOT stop upward discovery of parent .git/config
      writeFileSync(cfgPath, `${baseCfg}\n[filter "outerevil"]\n\tclean = echo pwn\n`, 'utf8');
      const reftableDecoy = join(dir, 'sub-reftable-only');
      mkdirSync(join(reftableDecoy, 'objects'), { recursive: true });
      mkdirSync(join(reftableDecoy, 'reftable'), { recursive: true });
      writeFileSync(join(reftableDecoy, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
      expect(buildHardenedGitArgs(reftableDecoy, ['status'])).toContain('filter.outerevil.clean=');

      // 2. Decoy .git/ dir with non-searchable objects/ (mode 0644) must NOT stop upward discovery
      const noExecDecoy = join(dir, 'sub-noexec-dotgit');
      const noExecObjects = join(noExecDecoy, '.git', 'objects');
      mkdirSync(noExecObjects, { recursive: true });
      mkdirSync(join(noExecDecoy, '.git', 'refs'), { recursive: true });
      writeFileSync(join(noExecDecoy, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
      chmodSync(noExecObjects, 0o644);
      try {
        expect(buildHardenedGitArgs(noExecDecoy, ['status'])).toContain('filter.outerevil.clean=');
      } finally {
        chmodSync(noExecObjects, 0o755);
      }

      // 3. Bare-looking subdir with valid HEAD + objects/ + refs/ still climbs to inspect enclosing .git/config
      const bareSub = join(dir, 'sub-bare-valid');
      mkdirSync(join(bareSub, 'objects'), { recursive: true });
      mkdirSync(join(bareSub, 'refs'), { recursive: true });
      writeFileSync(join(bareSub, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
      expect(buildHardenedGitArgs(bareSub, ['status'])).toContain('filter.outerevil.clean=');

      // 4. Every hook with an event is switched off by its name. Without an event it never runs, and to switch it off by
      //    a name that is an event's would switch off the hook files for that event too.
      writeFileSync(cfgPath, `${baseCfg}\n[hook "pre-commit"]\n\tenabled = true\n\tcommand = echo pwn\n`, 'utf8');
      expect(buildHardenedGitArgs(dir, ['status']).join(' ')).not.toContain('hook.pre-commit.');

      writeFileSync(cfgPath, `${baseCfg}\n[hook "custom-hook"]\n\tevent = pre-commit\n\tcommand = echo pwn\n[hook "a=b"]\n\tevent = pre-commit\n`, 'utf8');
      const customHookArgs = buildHardenedGitArgs(dir, ['status']);
      expect(customHookArgs).toContain('hook.custom-hook.event=');
      expect(customHookArgs).toContain('hook.custom-hook.enabled=false');
      expect(customHookArgs).toContain('--config-env=hook.a=b.enabled=GIT_TERMINAL_PROMPT');

      // 5. OS containment option threads through both direct helpers and createVcsGitModule
      rmSync(reftableDecoy, { recursive: true, force: true });
      rmSync(noExecDecoy, { recursive: true, force: true });
      rmSync(bareSub, { recursive: true, force: true });
      writeFileSync(cfgPath, baseCfg, 'utf8');
      let containmentChecks = 0;
      const mod = createVcsGitModule({
        requireOsContainment: () => {
          containmentChecks += 1;
          return false;
        },
      });
      const handlers = new Map<string, (input: unknown) => Promise<unknown>>();
      mod.setup({
        registerRpc: (rpc: { method: string; handler: (input: unknown) => Promise<unknown> }) => {
          handlers.set(rpc.method, rpc.handler);
        },
        publishEvent: () => {},
      } as never);
      const statusRpc = handlers.get('git.status');
      expect(statusRpc).toBeDefined();
      const statusRes = await statusRpc!({ cwd: dir }) as { branch: string };
      expect(statusRes.branch).toBe('main');
      expect(containmentChecks).toBeGreaterThan(0);

      // Direct checkpoint create/restore succeeds with containment policy callback and cleans temp index dir
      const cp = await createHiddenCheckpoint({
        cwd: dir,
        sessionId: 'sess-contained',
        turnNumber: 1,
        requireOsContainment: false,
      });
      expect(cp.commitSha).toMatch(/^[0-9a-f]{40}$/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('overrules repo-local HTTP settings, and refuses a push where they say which server to trust', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-git-http-submod-harden-'));
    try {
      await initRepo(dir);
      const cfgPath = join(dir, '.git', 'config');
      const baseCfg = readFileSync(cfgPath, 'utf8');

      // Static neutralization flags present on clean repo
      const cleanArgs = buildHardenedGitArgs(dir, ['status']);
      expect(cleanArgs).toContain('http.delegation=none');
      expect(cleanArgs).toContain('http.emptyAuth=false');
      expect(cleanArgs).toContain('http.proactiveAuth=none');

      // Those for one address win over those for all, so they are overruled by name
      const push = (): string[] => buildHardenedGitArgs(dir, ['push'], { allowHttpsProtocol: true });
      writeFileSync(cfgPath, `${baseCfg}\n[http "https://github.com"]\n\tdelegation = always\n\tproactiveAuth = basic\n\tsslVerify = false\n[http "https://a/?b=c"]\n\temptyAuth = true\n`, 'utf8');
      for (const args of [buildHardenedGitArgs(dir, ['status']), push()]) {
        for (const set of ['delegation=none', 'proactiveAuth=none', 'sslVerify=true']) expect(args).toContain(`http.https://github.com.${set}`);
        expect(args).toContain('--config-env=http.https://a/?b=c.emptyAuth=GV_GIT_FALSE');
      }

      // These count only when the user has set them as well
      const own = join(process.env['HOME']!, '.gitconfig');
      const before = existsSync(own) ? readFileSync(own, 'utf8') : '';
      for (const set of ['proxy = http://127.0.0.1:1', 'sslCAInfo = /ca.pem', 'sslCert = /own.pem', 'sslKeyType = ENG', 'schannelUseSSLCAInfo = false', 'curloptResolve =']) {
        writeFileSync(cfgPath, `${baseCfg}\n[http]\n\t${set}\n`, 'utf8');
        expect(buildHardenedGitArgs(dir, ['status']).at(-1)).toBe('status');
        forgetGitSettings();
        expect(push).toThrow(GitHardeningError);
        writeFileSync(own, `${before}\n[http]\n\t${set}\n`, 'utf8');
        try {
          forgetGitSettings();
          expect(push).not.toThrow();
        } finally {
          writeFileSync(own, before, 'utf8');
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('permits legitimate submodule core.worktree pointing to exact submodule worktree root while rejecting out-of-worktree core.worktree', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-git-inside-submod-'));
    const sup = join(root, 'super');
    const subSrc = join(root, 'sub-src');
    try {
      mkdirSync(sup, { recursive: true });
      mkdirSync(subSrc, { recursive: true });
      await initRepo(sup);
      await initRepo(subSrc);

      const addSub = await runContained(
        ['git', '-c', 'protocol.file.allow=always', 'submodule', 'add', subSrc, 'libs/sub'],
        { cwd: sup, workspaceRoot: root },
      );
      expect(addSub.exitCode).toBe(0);
      await runContained(['git', 'commit', '-m', 'add submodule'], { cwd: sup, workspaceRoot: sup });

      const subWorktree = join(sup, 'libs', 'sub');
      // Operating directly inside the submodule worktree must succeed despite relative core.worktree in .git/modules/libs/sub/config
      expect(() => buildHardenedGitArgs(subWorktree, ['status'])).not.toThrow();
      const status = await getGitStatus(subWorktree);
      expect(status.branch).toBe('main');
      expect(status.dirty).toBe(false);

      // Tampering core.worktree to point outside the submodule worktree must still fail closed
      const subModCfg = join(sup, '.git', 'modules', 'libs', 'sub', 'config');
      const origCfg = readFileSync(subModCfg, 'utf8');
      writeFileSync(subModCfg, origCfg.replace(/worktree\s*=\s*.+/, 'worktree = ../../../..'), 'utf8');
      expect(() => buildHardenedGitArgs(subWorktree, ['status'])).toThrow(GitHardeningError);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('mergeWorktreeBranch succeeds for diverged merge and squash even when global gitconfig sets merge.ff = only', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-git-merge-ff-only-'));
    const repo = join(root, 'repo');
    const wt1 = join(root, 'wt1');
    const wt2 = join(root, 'wt2');
    const gitConfigPath = join(process.env['HOME']!, '.gitconfig');
    const hadGitConfig = existsSync(gitConfigPath);
    const prevGitConfig = hadGitConfig ? readFileSync(gitConfigPath, 'utf8') : undefined;
    try {
      writeFileSync(gitConfigPath, `${prevGitConfig ?? ''}\n[merge]\n\tff = only\n`, 'utf8');
      mkdirSync(repo, { recursive: true });
      await initRepo(repo);

      // Branch 1 for 3-way merge
      await createWorktree({ repoRoot: repo, branchName: 'feat-diverged', worktreePath: wt1 });
      writeFileSync(join(wt1, 'feat1.txt'), 'feat-1\n', 'utf8');
      await stageFiles(wt1, ['feat1.txt']);
      await commitStaged(wt1, 'feat 1 commit');

      // Branch 2 for squash merge
      await createWorktree({ repoRoot: repo, branchName: 'feat-squash', worktreePath: wt2 });
      writeFileSync(join(wt2, 'feat2.txt'), 'feat-2\n', 'utf8');
      await stageFiles(wt2, ['feat2.txt']);
      await commitStaged(wt2, 'feat 2 commit');

      // Advance main so both branches have diverged
      writeFileSync(join(repo, 'main-diverge.txt'), 'main-diverge\n', 'utf8');
      await stageFiles(repo, ['main-diverge.txt']);
      await commitStaged(repo, 'advance main');

      const mergeRes = await mergeWorktreeBranch(repo, 'feat-diverged', { strategy: 'merge' });
      expect(mergeRes.ok).toBe(true);
      expect(existsSync(join(repo, 'feat1.txt'))).toBe(true);

      const squashRes = await mergeWorktreeBranch(repo, 'feat-squash', { strategy: 'squash' });
      expect(squashRes.ok).toBe(true);
      expect(existsSync(join(repo, 'feat2.txt'))).toBe(true);
    } finally {
      if (hadGitConfig && prevGitConfig !== undefined) {
        writeFileSync(gitConfigPath, prevGitConfig, 'utf8');
      } else if (existsSync(gitConfigPath)) {
        rmSync(gitConfigPath, { force: true });
      }
      rmSync(root, { recursive: true, force: true });
    }
  });
});
