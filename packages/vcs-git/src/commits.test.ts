import { expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { runContained } from '@goodvibes/sandbox';
import { UserCommits } from './commits.ts';
import { createHiddenCheckpoint, stageFiles } from './index.ts';

test('a commit that is asked for again after a restart is not made twice, whatever was staged meanwhile', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gv-again-'));
  const git = async (...args: string[]): Promise<string> => (await runContained(['git', ...args], { cwd: dir, workspaceRoot: dir })).stdout.trim();
  const change = async (text: string): Promise<void> => {
    writeFileSync(join(dir, 'file.txt'), text);
    await stageFiles(dir, ['file.txt']);
  };
  try {
    await git('init', '-b', 'main');
    await git('config', 'user.email', 'test@goodvibes.local');
    await git('config', 'user.name', 'GoodVibes Test');
    await change('one\n');
    await new UserCommits({}, {}).commit(dir, 'first', 'id-1');
    await change('two\n');
    const made = await new UserCommits({}, {}).commit(dir, 'second', 'id-2');

    await change('three\n');
    // The service was killed before it could write down how the commit has ended.
    const notes = join(homedir(), '.goodvibes', 'v4', 'commits');
    for (const isEndKnown of [true, false]) {
      if (!isEndKnown) {
        for (const name of readdirSync(notes)) {
          const { outcome: _, ...note } = JSON.parse(readFileSync(join(notes, name), 'utf8')) as Record<string, unknown>;
          writeFileSync(join(notes, name), JSON.stringify(note));
        }
      }
      const again = new UserCommits({}, {});
      expect((await again.commit(dir, 'second', 'id-2')).sha).toBe(made.sha);
      expect((await again.state(dir, 'id-2')).outcome).toMatchObject({ result: { sha: made.sha } });
    }
    expect(await git('log', '--format=%s')).toBe('second\nfirst');
    await new UserCommits({}, {}).commit(dir, 'third', 'id-3');
    expect(await git('log', '--format=%s')).toBe('third\nsecond\nfirst');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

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
    const commits = new UserCommits({}, { trustOf: (folder) => ({ folder, isTrusted }) });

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
