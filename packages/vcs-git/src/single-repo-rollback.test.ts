import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runContained } from '@goodvibes/sandbox';
import {
  createHiddenCheckpoint,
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
          forceFilesystemOnly: true,
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(SingleRepoRestoreRollbackError);
      const rbErr = caught as SingleRepoRestoreRollbackError;
      expect(rbErr.checkpointId).toBe(cp1.id);
      expect(rbErr.rolledBack).toBe(true);
      expect(rbErr.safetyCheckpoint?.id).toBeTruthy();
      expect(rbErr.message).toContain('atomically rolled back');

      // Both modified app.txt AND previously deleted extra.txt are fully restored from safety snapshot!
      expect(readFileSync(join(dir, 'app.txt'), 'utf8')).toBe('version-2-current-work\n');
      expect(existsSync(join(dir, 'extra.txt'))).toBe(true);
      expect(readFileSync(join(dir, 'extra.txt'), 'utf8')).toBe('post-checkpoint-important-file\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
