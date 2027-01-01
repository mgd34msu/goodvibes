import { Database } from 'bun:sqlite';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { BootRollbackCoordinator, writePreviousVersionSidecar } from './boot-rollback.ts';
import { KeptDatabases } from './database-downgrade.ts';
import { mainDatabase } from './database-registry.ts';
import { resolveDefaultRollbackTargets } from './rollback-targets.ts';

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

  test('resolveDefaultRollbackTargets registers all 3 sibling runtime binaries and BootRollbackCoordinator rolls all 3 back together', () => {
    const dir = makeTempDir('gv-br-siblings-');
    try {
      const runtimeDir = join(dir, 'runtime');
      const binDir = join(dir, 'bin');
      mkdirSync(runtimeDir, { mode: 0o700 });
      mkdirSync(binDir, { mode: 0o700 });

      const daemonPath = join(runtimeDir, 'goodvibes-daemon');
      const cliPath = join(runtimeDir, 'goodvibes');
      const agentPath = join(runtimeDir, 'goodvibes-agent');

      writeFileSync(daemonPath, 'daemon-bad-4.1.0', 'utf8');
      writeFileSync(cliPath, 'cli-bad-4.1.0', 'utf8');
      writeFileSync(agentPath, 'agent-bad-4.1.0', 'utf8');

      writeFileSync(`${daemonPath}.previous`, 'daemon-good-4.0.0', 'utf8');
      writeFileSync(`${cliPath}.previous`, 'cli-good-4.0.0', 'utf8');
      writeFileSync(`${agentPath}.previous`, 'agent-good-4.0.0', 'utf8');
      const webApp = join(runtimeDir, 'web-dist');
      mkdirSync(webApp);
      mkdirSync(`${webApp}.previous`);
      writeFileSync(join(webApp, 'index.html'), 'web-bad-4.1.0', 'utf8');
      writeFileSync(join(`${webApp}.previous`, 'index.html'), 'web-good-4.0.0', 'utf8');
      writePreviousVersionSidecar(daemonPath, '4.0.0');
      writePreviousVersionSidecar(cliPath, '4.0.0');
      writePreviousVersionSidecar(agentPath, '4.0.0');

      // Direct runtime binaryPath discovers all 3 sibling binaries with daemon first
      const directTargets = resolveDefaultRollbackTargets({
        autoUpdate: { binaryPath: daemonPath },
      });
      expect(directTargets).toEqual([
        { label: 'goodvibes-daemon', path: daemonPath },
        { label: 'goodvibes', path: cliPath },
        { label: 'goodvibes-agent', path: agentPath },
      ]);

      // Launcher symlink (~/.local/bin/goodvibes-daemon -> runtime/goodvibes-daemon) also resolves all 3 canonical runtime siblings
      const launcherLink = join(binDir, 'goodvibes-daemon');
      symlinkSync(daemonPath, launcherLink);
      const viaSymlinkTargets = resolveDefaultRollbackTargets({
        autoUpdate: { binaryPath: launcherLink },
      });
      expect(viaSymlinkTargets?.map((t) => t.label)).toEqual([
        'goodvibes-daemon',
        'goodvibes',
        'goodvibes-agent',
      ]);

      // Crash-loop rollback restores ALL 3 sibling binaries atomically together
      let now = 1_700_000_000_000;
      const coord = new BootRollbackCoordinator({
        dataDir: join(dir, 'data'),
        currentVersion: '4.1.0',
        targets: directTargets,
        now: () => { now += 5_000; return now; },
      });
      coord.recordPreviousVersion('4.0.0', '4.1.0');

      expect(coord.recordBootAttemptAndCheckRollback().rolledBack).toBe(false);
      expect(coord.recordBootAttemptAndCheckRollback().rolledBack).toBe(false);
      expect(coord.recordBootAttemptAndCheckRollback().rolledBack).toBe(false);
      const rolled = coord.recordBootAttemptAndCheckRollback();
      expect(rolled.rolledBack).toBe(true);
      if (rolled.rolledBack) {
        expect(rolled.restored).toEqual(['goodvibes-daemon', 'goodvibes', 'goodvibes-agent']);
        expect(rolled.rejectedVersion).toBe('4.1.0');
      }

      expect(readFileSync(daemonPath, 'utf8')).toBe('daemon-good-4.0.0');
      expect(readFileSync(cliPath, 'utf8')).toBe('cli-good-4.0.0');
      expect(readFileSync(agentPath, 'utf8')).toBe('agent-good-4.0.0');
      expect(readFileSync(join(webApp, 'index.html'), 'utf8')).toBe('web-good-4.0.0');

      expect(readFileSync(`${daemonPath}.previous`, 'utf8')).toBe('daemon-bad-4.1.0');
      expect(readFileSync(`${cliPath}.previous`, 'utf8')).toBe('cli-bad-4.1.0');
      expect(readFileSync(`${agentPath}.previous`, 'utf8')).toBe('agent-bad-4.1.0');

      expect(readFileSync(`${daemonPath}.previous.version`, 'utf8').trim()).toBe('4.1.0');
      expect(readFileSync(`${cliPath}.previous.version`, 'utf8').trim()).toBe('4.1.0');
      expect(readFileSync(`${agentPath}.previous.version`, 'utf8').trim()).toBe('4.1.0');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('BootRollbackCoordinator refuses partial rollback when one sibling binary lacks a matching .previous copy', () => {
    const dir = makeTempDir('gv-br-all-or-nothing-');
    try {
      const runtimeDir = join(dir, 'runtime');
      mkdirSync(runtimeDir, { mode: 0o700 });
      const daemonPath = join(runtimeDir, 'goodvibes-daemon');
      const cliPath = join(runtimeDir, 'goodvibes');
      const agentPath = join(runtimeDir, 'goodvibes-agent');

      writeFileSync(daemonPath, 'daemon-4.1.0', 'utf8');
      writeFileSync(cliPath, 'cli-4.1.0', 'utf8');
      writeFileSync(agentPath, 'agent-4.1.0', 'utf8');

      // Only 2 of 3 have .previous (goodvibes-agent.previous is missing)
      writeFileSync(`${daemonPath}.previous`, 'daemon-4.0.0', 'utf8');
      writeFileSync(`${cliPath}.previous`, 'cli-4.0.0', 'utf8');
      writePreviousVersionSidecar(daemonPath, '4.0.0');
      writePreviousVersionSidecar(cliPath, '4.0.0');

      const targets = resolveDefaultRollbackTargets({ autoUpdate: { binaryPath: daemonPath } });
      expect(targets).toHaveLength(3);

      let now = 1_700_000_000_000;
      const coord = new BootRollbackCoordinator({
        dataDir: join(dir, 'data'),
        currentVersion: '4.1.0',
        targets,
        now: () => { now += 5_000; return now; },
      });
      coord.recordPreviousVersion('4.0.0', '4.1.0');

      coord.recordBootAttemptAndCheckRollback();
      coord.recordBootAttemptAndCheckRollback();
      coord.recordBootAttemptAndCheckRollback();
      const attempt = coord.recordBootAttemptAndCheckRollback();
      expect(attempt.rolledBack).toBe(false);
      if (!attempt.rolledBack) {
        expect(attempt.reason).toBe('no-kept-previous');
      }
      // None of the 3 binaries may be rolled back partially
      expect(readFileSync(daemonPath, 'utf8')).toBe('daemon-4.1.0');
      expect(readFileSync(cliPath, 'utf8')).toBe('cli-4.1.0');
      expect(readFileSync(agentPath, 'utf8')).toBe('agent-4.1.0');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('captures pre-migration SQLite snapshot on upgrade and restores matching DB alongside binaries on crash-loop rollback', async () => {
    const dir = makeTempDir('gv-br-db-rollback-');
    try {
      const binDir = join(dir, 'bin');
      const dataDir = join(dir, 'data');
      mkdirSync(binDir, { mode: 0o700 });
      mkdirSync(dataDir, { mode: 0o700 });

      const binPath = join(binDir, 'goodvibes-daemon');
      const dbPath = join(dataDir, 'goodvibes.db');

      // Seed a v4.2.0 SQLite DB at schema version 1
      const initDb = new Database(dbPath);
      initDb.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE schema_migrations (namespace TEXT, version INTEGER, name TEXT, checksum TEXT, applied_at INTEGER);
        INSERT INTO schema_migrations VALUES ('core', 1, 'v1', 'abc', 1000);
        CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);
        INSERT INTO notes VALUES (1, 'pre-upgrade-data');
      `);
      initDb.close();

      // v4.2.0 booted healthy previously
      let now = 1_700_000_000_000;
      const oldCoord = new BootRollbackCoordinator({
        dataDir,
        currentVersion: '4.2.0',
        targets: [{ label: 'goodvibes-daemon', path: binPath }],
        dbPath,
        now: () => { now += 5_000; return now; },
      });
      oldCoord.markBootHealthy();

      // Upgrade to 4.3.0 with kept 4.2.0 .previous binary
      writeFileSync(binPath, 'daemon-bad-4.3.0', 'utf8');
      writeFileSync(`${binPath}.previous`, 'daemon-good-4.2.0', 'utf8');
      writePreviousVersionSidecar(binPath, '4.2.0');

      const newCoord = new BootRollbackCoordinator({
        dataDir,
        currentVersion: '4.3.0',
        targets: [{ label: 'goodvibes-daemon', path: binPath }],
        dbPath,
        now: () => { now += 5_000; return now; },
      });
      newCoord.recordPreviousVersion('4.2.0', '4.3.0');

      // Attempt 1: checkRollbackOnly does not rollback; ensurePreMigrationDbBackup snapshots pre-upgrade v4.2.0 DB
      expect((await newCoord.checkAndApplyRollbackOnly()).rolledBack).toBe(false);
      expect(await newCoord.ensurePreMigrationDbBackup({ coreLatestVersion: 2, daemonLatestVersion: 1 })).toBe(true);
      expect(existsSync(newCoord.getDbRollbackBackupPath()!)).toBe(true);

      // Simulate v4.3.0 applying a forward schema migration v2 and writing new rows
      const migDb = new Database(dbPath);
      migDb.exec(`
        INSERT INTO schema_migrations VALUES ('core', 2, 'v2_breaking', 'def', 2000);
        ALTER TABLE notes ADD COLUMN color TEXT NOT NULL DEFAULT 'none';
        CREATE TABLE pins (note_id INTEGER PRIMARY KEY REFERENCES notes(id) ON DELETE CASCADE, place TEXT);
        INSERT INTO notes VALUES (2, 'post-upgrade-row', 'none'), (3, 'colored', 'red');
        INSERT INTO pins VALUES (1, 'top'), (2, 'left'), (3, 'right');
      `);
      migDb.close();
      // Record failed start #1
      newCoord.recordBootAttempt();

      // Attempt 2: ensurePreMigrationDbBackup MUST NOT overwrite the pre-upgrade v4.2.0 backup with migrated v2 DB!
      expect((await newCoord.checkAndApplyRollbackOnly()).rolledBack).toBe(false);
      expect(await newCoord.ensurePreMigrationDbBackup({ coreLatestVersion: 2, daemonLatestVersion: 1 })).toBe(false);
      newCoord.recordBootAttempt();

      // Attempt 3: fails again
      expect((await newCoord.checkAndApplyRollbackOnly()).rolledBack).toBe(false);
      newCoord.recordBootAttempt();

      // Attempt 4: checkAndApplyRollbackOnly triggers atomic rollback of BOTH binary AND DB snapshot!
      const rolled = await newCoord.checkAndApplyRollbackOnly();
      expect(rolled.rolledBack).toBe(true);
      if (rolled.rolledBack) {
        expect(rolled.restored).toEqual(['goodvibes-daemon', 'goodvibes.db']);
      }
      expect(readFileSync(binPath, 'utf8')).toBe('daemon-good-4.2.0');

      // Restored DB must be back at schema v1 with everything written since, and no stale v2 migration row
      const keptPath = `${dbPath}.from-4.3.0`;
      expect(rolled.rolledBack && rolled.receipt.message).toContain(keptPath);
      const restoredDb = new Database(dbPath);
      try {
        const maxVer = restoredDb
          .query<{ v: number }, []>("SELECT MAX(version) AS v FROM schema_migrations WHERE namespace = 'core'")
          .get()?.v;
        const rows = restoredDb.query<{ body: string }, []>('SELECT body FROM notes ORDER BY id ASC').all();
        expect(maxVer).toBe(1);
        expect(rows.map((r) => r.body)).toEqual(['pre-upgrade-data', 'post-upgrade-row', 'colored']);

        // What v1 has no place for waits until a version has it, and leaves out what was deleted meanwhile
        const kept = new KeptDatabases(mainDatabase(dbPath));
        kept.follow(restoredDb, undefined);
        expect(existsSync(keptPath)).toBe(true);
        restoredDb.exec(`
          PRAGMA foreign_keys = ON;
          DELETE FROM notes WHERE id = 2;
          ALTER TABLE notes ADD COLUMN color TEXT NOT NULL DEFAULT 'none';
          CREATE TABLE pins (note_id INTEGER PRIMARY KEY REFERENCES notes(id) ON DELETE CASCADE, place TEXT);
        `);
        kept.takeOver(restoredDb);
        expect(restoredDb.query('SELECT id, color FROM notes ORDER BY id').values()).toEqual([[1, 'none'], [3, 'red']]);
        expect(restoredDb.query('SELECT note_id, place FROM pins ORDER BY note_id').values()).toEqual([[1, 'top'], [3, 'right']]);
        expect(existsSync(keptPath)).toBe(false);
      } finally {
        restoredDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
