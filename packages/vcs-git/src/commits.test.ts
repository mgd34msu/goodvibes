import { expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { runContained, sessionFolder } from '@goodvibes/sandbox';
import { UserCommits } from './commits.ts';
import { createHiddenCheckpoint, stageFiles } from './index.ts';

test('the programs a repository brings along run on commits of the user in a trusted folder, and nowhere else', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gv-hooks-'));
  const git = async (...args: string[]): Promise<string> => (await runContained(['git', ...args], { cwd: dir, workspaceRoot: dir })).stdout.trim();
  const change = async (text: string): Promise<void> => {
    writeFileSync(join(dir, 'file.txt'), text);
    await stageFiles(dir, ['file.txt']);
  };
  try {
    await git('init', '-b', 'main');
    await git('config', 'user.email', 'test@goodvibes.local');
    await git('config', 'user.name', 'GoodVibes Test');
    for (const name of ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'post-index-change', 'reference-transaction', 'post-checkout']) {
      writeFileSync(join(dir, '.git', 'hooks', name), '#!/bin/sh\ntouch .git/ran\necho kept > ~/of-hook\necho "not today"\nexit 1\n');
      chmodSync(join(dir, '.git', 'hooks', name), 0o755);
    }
    let isTrusted = false;
    const commits = new UserCommits({}, {
      trustOf: (folder) => ({ folder, isTrusted }),
      hookFolder: () => sessionFolder('no-session', join(homedir(), '.goodvibes', 'v4')),
    });

    await change('one\n');
    const made = await commits.commit(dir, 'first');
    expect(made.hooksLeftOut).toEqual(['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit']);
    expect(existsSync(join(dir, '.git', 'ran'))).toBe(false);

    isTrusted = true;
    await change('two\n');
    await createHiddenCheckpoint({ cwd: dir, sessionId: 'sess-1', turnNumber: 1 });
    expect(existsSync(join(dir, '.git', 'ran'))).toBe(false);

    const refusal = await commits.commit(dir, 'second').then(() => '', (err: Error) => err.message);
    expect(refusal).toBe('The hook pre-commit refused the commit. Nothing was committed.\n\nnot today');
    expect(existsSync(join(dir, '.git', 'ran'))).toBe(true);
    expect(readFileSync(join(homedir(), 'of-hook'), 'utf8')).toBe('kept\n');
    expect(await git('log', '--format=%s')).toBe('first');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
