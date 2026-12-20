import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { BootRollbackCoordinator, writePreviousVersionSidecar } from './boot-rollback.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('BootRollbackCoordinator hardening', () => {
  test('clears stale autoRollbackAt on distinct non-rejected version upgrade while preserving it on rejected/same version', () => {
    const dir = makeTempDir('gv-br-ver-');
    try {
      const binPath = join(dir, 'goodvibes');
      writeFileSync(binPath, 'bad-1.1.0', 'utf8');
      writeFileSync(`${binPath}.previous`, 'good-1.0.0', 'utf8');
      writePreviousVersionSidecar(binPath, '1.0.0');

      let now = 1_700_000_000_000;
      const v11 = new BootRollbackCoordinator({
        dataDir: dir,
        currentVersion: '1.1.0',
        targets: [{ label: 'goodvibes', path: binPath }],
        now: () => { now += 5_000; return now; },
      });

      expect(v11.recordBootAttemptAndCheckRollback().rolledBack).toBe(false);
      expect(v11.recordBootAttemptAndCheckRollback().rolledBack).toBe(false);
      expect(v11.recordBootAttemptAndCheckRollback().rolledBack).toBe(false);
      const rolled = v11.recordBootAttemptAndCheckRollback();
      expect(rolled.rolledBack).toBe(true);
      expect(v11.readMarker().autoRollbackAt).toBeDefined();
      expect(v11.readMarker().rejectedVersion).toBe('1.1.0');

      // Re-running the rolled-back 1.0.0 without markBootHealthy preserves anti-oscillation
      const v10 = new BootRollbackCoordinator({
        dataDir: dir,
        currentVersion: '1.0.0',
        targets: [{ label: 'goodvibes', path: binPath }],
        now: () => { now += 5_000; return now; },
      });
      expect(v10.recordBootAttemptAndCheckRollback().rolledBack).toBe(false);
      expect(v10.readMarker().autoRollbackAt).toBeDefined();

      // Re-running the rejected 1.1.0 also preserves autoRollbackAt
      expect(v11.recordBootAttemptAndCheckRollback().rolledBack).toBe(false);
      expect(v11.readMarker().autoRollbackAt).toBeDefined();

      // Operator externally installs distinct newer version 1.2.0 with kept 1.0.0 .previous
      writeFileSync(binPath, 'bad-1.2.0', 'utf8');
      writeFileSync(`${binPath}.previous`, 'good-1.0.0', 'utf8');
      writePreviousVersionSidecar(binPath, '1.0.0');

      const v12 = new BootRollbackCoordinator({
        dataDir: dir,
        currentVersion: '1.2.0',
        targets: [{ label: 'goodvibes', path: binPath }],
        now: () => { now += 5_000; return now; },
      });
      expect(v12.recordBootAttemptAndCheckRollback().rolledBack).toBe(false);
      expect(v12.readMarker().autoRollbackAt).toBeUndefined();
      expect(v12.recordBootAttemptAndCheckRollback().rolledBack).toBe(false);
      expect(v12.recordBootAttemptAndCheckRollback().rolledBack).toBe(false);
      const v12Rolled = v12.recordBootAttemptAndCheckRollback();
      expect(v12Rolled.rolledBack).toBe(true);
      expect(readFileSync(binPath, 'utf8')).toBe('good-1.0.0');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('deduplicates canonical target paths so duplicate entries cannot double-swap and reverse rollback', () => {
    const dir = makeTempDir('gv-br-dedup-');
    try {
      const binDir = join(dir, 'bin');
      mkdirSync(binDir, { mode: 0o700 });
      const binPath = join(binDir, 'goodvibes');
      const aliasBinPath = join(binDir, '.', 'goodvibes');
      writeFileSync(binPath, 'bad-2.0.0', 'utf8');
      writeFileSync(`${binPath}.previous`, 'good-1.9.0', 'utf8');
      writePreviousVersionSidecar(binPath, '1.9.0');

      let now = 1_700_000_000_000;
      const coord = new BootRollbackCoordinator({
        dataDir: dir,
        currentVersion: '2.0.0',
        targets: [
          { label: 'goodvibes-1', path: binPath },
          { label: 'goodvibes-2', path: aliasBinPath },
        ],
        now: () => { now += 5_000; return now; },
      });
      coord.recordBootAttemptAndCheckRollback();
      coord.recordBootAttemptAndCheckRollback();
      coord.recordBootAttemptAndCheckRollback();
      const res = coord.recordBootAttemptAndCheckRollback();
      expect(res.rolledBack).toBe(true);
      if (res.rolledBack) {
        expect(res.restored).toEqual(['goodvibes-1']);
      }
      // Binary must be the restored good build (NOT swapped back to bad-2.0.0!)
      expect(readFileSync(binPath, 'utf8')).toBe('good-1.9.0');
      expect(readFileSync(`${binPath}.previous`, 'utf8')).toBe('bad-2.0.0');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('rejects world-writable non-sticky parent directory before swapping binaries', () => {
    if (process.platform === 'win32') return;
    const dir = makeTempDir('gv-br-ww-');
    try {
      const sharedDir = join(dir, 'world-writable');
      mkdirSync(sharedDir, { mode: 0o777 });
      chmodSync(sharedDir, 0o777);
      const binPath = join(sharedDir, 'goodvibes');
      writeFileSync(binPath, 'bad-2.0.0', 'utf8');
      writeFileSync(`${binPath}.previous`, 'good-1.9.0', 'utf8');
      writePreviousVersionSidecar(binPath, '1.9.0');

      let now = 1_700_000_000_000;
      const coord = new BootRollbackCoordinator({
        dataDir: dir,
        currentVersion: '2.0.0',
        targets: [{ label: 'goodvibes', path: binPath }],
        now: () => { now += 5_000; return now; },
      });
      coord.recordBootAttemptAndCheckRollback();
      coord.recordBootAttemptAndCheckRollback();
      coord.recordBootAttemptAndCheckRollback();
      const res = coord.recordBootAttemptAndCheckRollback();
      expect(res.rolledBack).toBe(false);
      if (!res.rolledBack) {
        expect(res.reason).toBe('rollback-failed');
      }
      // Must NOT have swapped binaries in world-writable non-sticky dir
      expect(readFileSync(binPath, 'utf8')).toBe('bad-2.0.0');
      expect(readFileSync(`${binPath}.previous`, 'utf8')).toBe('good-1.9.0');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('deduplicates symlinked directory aliases cleanly and restores exactly once', () => {
    const dir = makeTempDir('gv-br-sym-');
    try {
      const realBinDir = join(dir, 'real-bin');
      mkdirSync(realBinDir, { mode: 0o700 });
      const symBinDir = join(dir, 'sym-bin');
      symlinkSync(realBinDir, symBinDir);
      const realBin = join(realBinDir, 'goodvibes');
      const symBin = join(symBinDir, 'goodvibes');
      writeFileSync(realBin, 'bad-2.0.0', 'utf8');
      writeFileSync(`${realBin}.previous`, 'good-1.9.0', 'utf8');
      writePreviousVersionSidecar(realBin, '1.9.0');

      let now = 1_700_000_000_000;
      const coord = new BootRollbackCoordinator({
        dataDir: dir,
        currentVersion: '2.0.0',
        targets: [
          { label: 'real', path: realBin },
          { label: 'via-symlink', path: symBin },
        ],
        now: () => { now += 5_000; return now; },
      });
      coord.recordBootAttemptAndCheckRollback();
      coord.recordBootAttemptAndCheckRollback();
      coord.recordBootAttemptAndCheckRollback();
      const res = coord.recordBootAttemptAndCheckRollback();
      expect(res.rolledBack).toBe(true);
      expect(readFileSync(realBin, 'utf8')).toBe('good-1.9.0');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
