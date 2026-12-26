import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runContained } from '@goodvibes/sandbox';
import {
  createHiddenCheckpoint,
  pruneHiddenCheckpoints,
  restoreHiddenCheckpoint,
  SingleRepoRestoreRollbackError,
} from './index.ts';

async function gitExec(cwd: string, args: string[]): Promise<string> {
  const res = await runContained(['git', ...args], { cwd, workspaceRoot: cwd, timeoutMs: 15_000 });
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

test('a checkpoint in a sparse checkout keeps the files in the folders it leaves out', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gv-vcs-sparse-'));
  try {
    await gitExec(dir, ['init']);
    await gitExec(dir, ['config', 'user.email', 'test@goodvibes.local']);
    await gitExec(dir, ['config', 'user.name', 'Test User']);
    const changed = join(dir, 'out', 'changed.txt');
    const left = join(dir, 'out', 'deep', 'left.txt');
    mkdirSync(join(dir, 'in'));
    mkdirSync(join(dir, 'out', 'deep'), { recursive: true });
    for (const file of [join(dir, 'in', 'a.txt'), changed, left]) writeFileSync(file, 'committed\n');
    await gitExec(dir, ['add', '-A']);
    await gitExec(dir, ['commit', '-m', 'v1']);
    await gitExec(dir, ['sparse-checkout', 'set', 'in']);
    mkdirSync(join(dir, 'out'), { recursive: true });
    writeFileSync(changed, 'my work\n');
    const checkpoint = await createHiddenCheckpoint({ cwd: dir, sessionId: 'sparse', turnNumber: 1 });

    rmSync(join(dir, 'out'), { recursive: true });
    await restoreHiddenCheckpoint({ cwd: dir, checkpoint });
    expect(readFileSync(changed, 'utf8')).toBe('my work\n');
    expect(existsSync(left)).toBe(false);

    // Brought back into the checkout since: a restore doesn't take it for a new file and delete it.
    await gitExec(dir, ['sparse-checkout', 'disable']);
    await restoreHiddenCheckpoint({ cwd: dir, checkpoint });
    expect(readFileSync(left, 'utf8')).toBe('committed\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('what a power cut has emptied is stored again, and checkpoints that lack it no longer keep Git from clearing up', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gv-vcs-power-'));
  try {
    await gitExec(dir, ['init']);
    await gitExec(dir, ['config', 'user.email', 'test@goodvibes.local']);
    await gitExec(dir, ['config', 'user.name', 'Test User']);
    const refs: string[] = [];
    for (const text of ['whole\n', 'lost\n', 'still there\n', 'committed\n']) {
      writeFileSync(join(dir, 'a.txt'), text);
      await gitExec(dir, ['add', '-A']);
      if (text === 'committed\n') await gitExec(dir, ['commit', '-m', 'one']);
      else {
        refs.push(`refs/goodvibes/checkpoints/before/${refs.length}`);
        await gitExec(dir, ['update-ref', refs.at(-1)!, await gitExec(dir, ['commit-tree', '-m', text, await gitExec(dir, ['write-tree'])])]);
      }
    }
    writeFileSync(join(dir, 'a.txt'), 'still there\n');
    for (const ref of refs.slice(1)) {
      const sha = await gitExec(dir, ['rev-parse', `${ref}:a.txt`]);
      const stored = join(dir, '.git', 'objects', sha.slice(0, 2), sha.slice(2));
      rmSync(stored);
      writeFileSync(stored, '');
    }

    const checkpoint = await createHiddenCheckpoint({ cwd: dir, sessionId: 'after', turnNumber: 1 });
    expect(await gitExec(dir, ['show', `${checkpoint.commitSha}:a.txt`])).toBe('still there');
    expect((await pruneHiddenCheckpoints(dir)).deletedRefs).toEqual([refs[1]!]);
    await gitExec(dir, ['gc', '-q']);
    expect(await gitExec(dir, ['fsck', '--no-dangling'])).toBe('');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('single-repo restoreHiddenCheckpoint atomic rollback on mid-restore failure', () => {
  test('rolls back working tree to pre-restore safety snapshot if checkout-index fails after deleting post-checkpoint files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-vcs-atomic-rb-'));
    try {
      await gitExec(dir, ['init']);
      await gitExec(dir, ['config', 'user.email', 'test@goodvibes.local']);
      await gitExec(dir, ['config', 'user.name', 'Test User']);

      // Commit v1 and capture checkpoint cp1
      writeFileSync(join(dir, 'app.txt'), 'version-1-unique-blob-content\n', 'utf8');
      await gitExec(dir, ['add', 'app.txt']);
      await gitExec(dir, ['commit', '-m', 'v1']);
      const cp1 = await createHiddenCheckpoint({
        cwd: dir,
        sessionId: 'sess-atomic',
        turnNumber: 1,
        label: 'v1',
      });

      // Resolve the exact loose blob path for app.txt inside cp1 so read-tree succeeds
      // (read-tree only touches commit/tree objects) while checkout-index fails partway through!
      const v1BlobSha = await gitExec(dir, ['rev-parse', `${cp1.commitSha}:app.txt`]);
      const v1BlobPath = join(dir, '.git', 'objects', v1BlobSha.slice(0, 2), v1BlobSha.slice(2));
      expect(existsSync(v1BlobPath)).toBe(true);

      // Mutate working tree to v2: edit app.txt and add post-checkpoint file extra.txt
      writeFileSync(join(dir, 'app.txt'), 'version-2-current-work\n', 'utf8');
      writeFileSync(join(dir, 'extra.txt'), 'post-checkpoint-important-file\n', 'utf8');

      // Remove only v1's blob object so checkout-index fails AFTER extra.txt has been deleted
      rmSync(v1BlobPath, { force: true });

      let caught: unknown;
      try {
        await restoreHiddenCheckpoint({
          cwd: dir,
          checkpoint: cp1,
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(SingleRepoRestoreRollbackError);
      const rbErr = caught as SingleRepoRestoreRollbackError;
      expect(rbErr.checkpointId).toBe(cp1.id);
      expect(rbErr.rolledBack).toBe(true);
      expect(rbErr.safetyCheckpoint?.id).toBeTruthy();
      expect(rbErr.message).toContain('All files are as they were before');

      // Both modified app.txt AND previously deleted extra.txt are fully restored from safety snapshot!
      expect(readFileSync(join(dir, 'app.txt'), 'utf8')).toBe('version-2-current-work\n');
      expect(existsSync(join(dir, 'extra.txt'))).toBe(true);
      expect(readFileSync(join(dir, 'extra.txt'), 'utf8')).toBe('post-checkpoint-important-file\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
