import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { EventSink, acquireHomeSingleWriterLock } from '@goodvibes/kernel';
import { runCli } from './cli.ts';
import { parseCliArgs } from './cli-args.ts';
import { bootstrapDaemonConnection } from './cli-daemon-bootstrap.ts';
import { handleDoctorCommand } from './cli-management-commands.ts';
import { handleMcpServeCommand } from './cli-mcp-commands.ts';

const dirs: string[] = [];
function makeTmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe('Offline SQLite safety, --ssh fallback pre-seeding, import-v3 lock release, and MCP stdio containment', () => {
  test('goodvibes doctor hooks opens goodvibes.db strictly read-only without bumping runtime_epoch', async () => {
    const dataDir = makeTmp('gv-doctor-hooks-ro-');
    const dbPath = join(dataDir, 'goodvibes.db');

    const sink = new EventSink(dbPath);
    sink.db.exec('CREATE TABLE IF NOT EXISTS mod_hooks (id TEXT PRIMARY KEY, stage TEXT NOT NULL);');
    sink.db.query('INSERT INTO mod_hooks (id, stage) VALUES (?, ?)').run('h1', 'pre-tool');
    sink.db.query('INSERT INTO mod_hooks (id, stage) VALUES (?, ?)').run('h2', 'post-tool');
    const epochBefore = sink.db.query<{ value_int: number }, [string]>(
      'SELECT value_int FROM runtime_meta WHERE key = ?',
    ).get('runtime_epoch')?.value_int;
    expect(epochBefore).toBeDefined();

    // Keep live EventSink open (simulating a running daemon) while doctor hooks runs
    let out = '';
    let err = '';
    try {
      const code = await handleDoctorCommand({
        parsed: parseCliArgs(['doctor', 'hooks'], false, dataDir),
        cwd: dataDir,
        dataDir,
        out: (s) => { out += s; },
        errOut: (s) => { err += s; },
      });
      expect(code).toBe(0);
      expect(err).toBe('');
      expect(out).toContain('Lifecycle Hooks: 2 registered hook rule(s)');

      const epochAfter = sink.db.query<{ value_int: number }, [string]>(
        'SELECT value_int FROM runtime_meta WHERE key = ?',
      ).get('runtime_epoch')?.value_int;
      expect(epochAfter).toBe(epochBefore);
    } finally {
      sink.close();
    }

    // Verify with a fresh readonly DB check as well
    const verifyDb = new Database(dbPath, { readonly: true });
    try {
      const persistedEpoch = verifyDb.query<{ value_int: number }, [string]>(
        'SELECT value_int FROM runtime_meta WHERE key = ?',
      ).get('runtime_epoch')?.value_int;
      expect(persistedEpoch).toBe(epochBefore);
    } finally {
      verifyDb.close();
    }
  });

  test('--ssh HomeLockBusyError fallback seeds persisted settings into ephemeral DB before startDaemon so PolicyGate enforces permissions.neverRun', async () => {
    const dataDir = makeTmp('gv-ssh-fallback-seed-');
    const dbPath = join(dataDir, 'goodvibes.db');

    const seedSink = new EventSink(dbPath);
    seedSink.setSetting('permissions.mode', 'yolo');
    seedSink.setSetting('permissions.neverRun', [
      { id: 'nr-ssh-1', pattern: 'forbidden-ssh-sentinel', label: 'block sentinel' },
    ]);
    seedSink.close();

    // Simulate an external live daemon holding the kernel SQLite BEGIN IMMEDIATE home lock on dataDir
    const externalLockDb = new Database(join(dataDir, 'owner.writer.sqlite'));
    let boot: Awaited<ReturnType<typeof bootstrapDaemonConnection>> | null = null;
    try {
      externalLockDb.exec('PRAGMA journal_mode = MEMORY;');
      externalLockDb.exec('BEGIN IMMEDIATE;');
      writeFileSync(join(dataDir, 'owner.json'), JSON.stringify({ pid: 424242, claimedAt: Date.now() }), 'utf8');

      boot = await bootstrapDaemonConnection({
        standalone: false,
        sshTarget: 'dev@example.test',
        dataDir,
      });
      expect(boot.embeddedDaemon).not.toBeNull();
      expect(boot.ephemeralStandaloneDir).not.toBeNull();

      // PolicyGate inside the isolated --ssh daemon must already have the seeded neverRun pattern from boot
      const proj = boot.embeddedDaemon!.engine.upsertProject({
        name: 'ssh-seed-test',
        path: dataDir,
      });
      const sess = boot.embeddedDaemon!.engine.createSession({
        projectId: proj.id,
        title: 'SSH Fallback Seed Test',
      });
      const dec = await boot.embeddedDaemon!.engine.gateToolAction({
        sessionId: sess.id,
        turnId: 'turn_1',
        callId: 'call_1',
        workspaceRoot: dataDir,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'Run forbidden sentinel',
        command: 'echo forbidden-ssh-sentinel',
      });
      expect(dec.allowed).toBe(false);
      expect(dec.reason).toContain('block sentinel');
    } finally {
      if (boot?.embeddedDaemon) await boot.embeddedDaemon.stop();
      if (boot?.ephemeralStandaloneDir) rmSync(boot.ephemeralStandaloneDir, { recursive: true, force: true });
      try { externalLockDb.exec('ROLLBACK;'); } catch { /* ignore */ }
      externalLockDb.close();
    }
  });

  test('import-v3 releases homeLock in finally even when EventSink construction throws', async () => {
    const dataDir = makeTmp('gv-import-lock-release-');
    // Create a directory at goodvibes.db so `new EventSink(join(dataDir, 'goodvibes.db'))` throws immediately
    mkdirSync(join(dataDir, 'goodvibes.db'));

    let threw = false;
    let code = 0;
    try {
      code = await runCli({
        argv: ['import-v3'],
        cwd: dataDir,
        stdout: () => {},
        stderr: () => {},
        standaloneDaemonOptions: { dataDir, writeDiscoveryFile: false },
      });
    } catch {
      threw = true;
    }
    expect(threw || code === 1).toBe(true);

    // Home lock MUST have been released despite EventSink throwing
    const reacquired = acquireHomeSingleWriterLock(dataDir);
    reacquired.release();
  });

  test('goodvibes mcp serve enforces managedPolicy limits (maxPermissionMode plan) and forwards containment options', async () => {
    const dataDir = makeTmp('gv-mcp-managed-policy-');
    const lines: string[] = [];
    const reqInit = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
    });
    const reqWrite = JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'write', arguments: { path: 'blocked.txt', content: 'nope' } },
    });

    const code = await handleMcpServeCommand({
      parsed: parseCliArgs(['mcp', 'serve', '--mode', 'yolo'], false, dataDir),
      cwd: dataDir,
      dataDir,
      stdinText: `${reqInit}\n${reqWrite}\n`,
      managedPolicy: {
        schemaVersion: 1,
        organization: 'TestOrg',
        limits: {
          maxPermissionMode: 'plan',
          requireOsContainment: true,
        },
      },
      out: (s) => {
        for (const l of s.split('\n')) {
          if (l.trim()) lines.push(l.trim());
        }
      },
    });
    expect(code).toBe(0);
    expect(lines.length).toBeGreaterThanOrEqual(2);
    const writeResp = JSON.parse(lines[1]!) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
      error?: { message?: string };
    };
    const isBlocked = Boolean(writeResp.error) || writeResp.result?.isError === true;
    expect(isBlocked).toBe(true);
  });
});
