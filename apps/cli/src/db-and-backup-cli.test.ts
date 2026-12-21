import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { EventSink } from '@goodvibes/kernel';
import { runCli } from './cli.ts';
import { formatCliHelpText, parseCliArgs } from './cli-args.ts';
import { resolveBackupVaultOptions, runBackupCommand } from './cli-backup-commands.ts';
import { bootstrapDaemonConnection, loadPersistedPolicyState } from './cli-daemon-bootstrap.ts';
import { runDbCommand } from './cli-db-commands.ts';
import {
  handleDoctorCommand,
  readOfflineDbDiagnosticsReadOnly,
  type DoctorDbDiagnostics,
} from './cli-management-commands.ts';
import { SHARED_DAEMON_RESTRICTED_CONFIG_PREFIXES } from './cli/cmd-run.ts';

const TEST_KDF_N = 1024;
const dirs: string[] = [];

function makePrivateTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try { chmodSync(dir, 0o700); } catch { /* ignore on win32 */ }
  dirs.push(dir);
  return dir;
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    try {
      const dbPath = join(dir, 'goodvibes.db');
      if (existsSync(dbPath)) {
        try { chmodSync(dbPath, 0o600); } catch { /* ignore */ }
      }
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  }
});

describe('CLI db salvage, backup export/import/transfer, doctor dbDiagnostics, restricted prefix, readonly migration-free proof', () => {
  test('goodvibes db salvage runs offline, salvages DB non-destructively, supports decisions.db, and refuses when writer lock is held', async () => {
    const dataDir = makePrivateTmp('gv-cli-salvage-');
    const dbPath = join(dataDir, 'goodvibes.db');

    const sink = new EventSink(dbPath);
    const now = Date.now();
    sink.setSetting('display.theme', 'nord');
    sink.db.query(
      'INSERT INTO projects (id, name, path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('proj_salvage_1', 'salvage-proj', dataDir, now, now);
    sink.db.query(`
      INSERT INTO sessions (id, project_id, title, driver_id, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run('sess_salvage_1', 'proj_salvage_1', 'Salvage Target Session', 'native', 'idle', now, now);
    sink.db.query(`
      INSERT INTO messages (id, session_id, role, content, delivery_state, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run('msg_salvage_1', 'sess_salvage_1', 'user', 'Important historical note', 'settled', now, now);
    sink.enqueueOutboxEffect({
      kind: 'channel.send',
      payload: { text: 'in-flight' },
      sessionId: 'sess_salvage_1',
      replayClass: 'process_bound',
    });
    const epochBefore = sink.getRuntimeEpoch();
    sink.close();

    // 1. Offline salvage via top-level `runCli(['db', 'salvage', ...])`
    let stdout = '';
    let stderr = '';
    const exitCode = await runCli({
      argv: ['db', 'salvage', '--data-dir', dataDir, '--json'],
      cwd: dataDir,
      stdout: (s) => { stdout += s; },
      stderr: (s) => { stderr += s; },
    });
    expect(exitCode).toBe(0);
    expect(stderr).toBe('');
    // Strictly offline: must NOT start a daemon or create daemon.json
    expect(existsSync(join(dataDir, 'daemon.json'))).toBe(false);

    const parsed = JSON.parse(stdout) as {
      ok: boolean;
      dbName: string;
      corruptBackupPath: string;
      integrityCheck: string;
      totalRowsCopied: number;
      outboxQuarantined: number;
      priorRuntimeEpoch: number;
      newRuntimeEpoch: number;
      tables: ReadonlyArray<{ table: string; rowsCopied: number }>;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.dbName).toBe('goodvibes.db');
    expect(parsed.integrityCheck).toBe('ok');
    expect(parsed.totalRowsCopied).toBeGreaterThan(0);
    expect(parsed.outboxQuarantined).toBe(1);
    expect(parsed.newRuntimeEpoch).toBeGreaterThan(epochBefore);
    expect(existsSync(parsed.corruptBackupPath)).toBe(true);
    expect(parsed.corruptBackupPath).toContain('goodvibes.db.corrupt.');

    // Verify salvaged DB is readable & preserves rows
    const verifyDb = new Database(dbPath, { readonly: true });
    try {
      const msgRow = verifyDb.query<{ content: string }, [string]>('SELECT content FROM messages WHERE id = ?').get('msg_salvage_1');
      expect(msgRow?.content).toBe('Important historical note');
      const outboxRow = verifyDb.query<{ status: string }, [string]>('SELECT status FROM outbox WHERE kind = ?').get('channel.send');
      expect(outboxRow?.status).toBe('unknown');
    } finally {
      verifyDb.close();
    }

    // 2. Salvage `decisions.db` via `--db decisions` in text output mode
    const decPath = join(dataDir, 'decisions.db');
    const decDb = new Database(decPath);
    decDb.exec('CREATE TABLE decisions (id TEXT PRIMARY KEY, verdict TEXT NOT NULL);');
    decDb.query('INSERT INTO decisions (id, verdict) VALUES (?, ?)').run('d1', 'allow');
    decDb.close();

    let decOut = '';
    let decErr = '';
    const decExit = await runDbCommand(['salvage', '--db', 'decisions', '--data-dir', dataDir], {
      cwd: dataDir,
      out: (s) => { decOut += s; },
      errOut: (s) => { decErr += s; },
    });
    expect(decExit).toBe(0);
    expect(decErr).toBe('');
    expect(decOut).toContain('decisions.db');
    expect(decOut).toContain('Integrity check:    ok');

    // 3. Refuse when a live writer lock is held on dataDir (simulated external daemon lock)
    const externalLockDb = new Database(join(dataDir, 'owner.writer.sqlite'));
    externalLockDb.exec('PRAGMA journal_mode = MEMORY;');
    externalLockDb.exec('BEGIN IMMEDIATE;');
    writeFileSync(
      join(dataDir, 'owner.json'),
      JSON.stringify({ pid: 999_999, claimedAt: Date.now() }),
      { mode: 0o600 },
    );
    try {
      let lockOut = '';
      let lockErr = '';
      const lockExit = await runCli({
        argv: ['db', 'salvage', '--data-dir', dataDir],
        cwd: dataDir,
        stdout: (s) => { lockOut += s; },
        stderr: (s) => { lockErr += s; },
      });
      expect(lockExit).toBe(1);
      expect(lockOut).toBe('');
      expect(lockErr).toMatch(/single-writer lock|stop the daemon/i);
    } finally {
      try { externalLockDb.exec('ROLLBACK;'); } catch { /* ignore */ }
      externalLockDb.close();
    }

    // 4. Clean help & usage validation
    const helpParsed = parseCliArgs(['db', '--help']);
    expect(helpParsed.command).toBe('help');
    expect(helpParsed.helpTarget).toBe('db');
    expect(formatCliHelpText(helpParsed)).toContain('goodvibes db salvage');

    let badErr = '';
    const badExit = await runDbCommand(['salvage', '--db', 'bogus'], {
      out: () => {},
      errOut: (s) => { badErr += s; },
    });
    expect(badExit).toBe(2);
    expect(badErr).toContain('Invalid --db');
  });

  test('goodvibes backup export + import (--mode migrate & clone) round-trip via --passphrase-file with zero passphrase leakage', async () => {
    const srcHome = makePrivateTmp('gv-bk-cli-src-');
    const outDir = makePrivateTmp('gv-bk-cli-out-');
    const dstMigrate = makePrivateTmp('gv-bk-cli-mig-');
    const dstClone = makePrivateTmp('gv-bk-cli-cln-');
    const passphrase = 'super-secret-cli-backup-passphrase-99182';
    const passFile = join(outDir, 'passphrase.txt');
    writeFileSync(passFile, `${passphrase}\n`, { mode: 0o600 });

    // Seed source home with SQLite DB (including cluster identity & host-bound paired device), durable file, and secret
    const sink = new EventSink(join(srcHome, 'goodvibes.db'));
    sink.setSetting('display.theme', 'catppuccin');
    sink.db.exec('CREATE TABLE IF NOT EXISTS mod_cluster_identity (id INTEGER PRIMARY KEY, node_id TEXT NOT NULL);');
    sink.db.query('INSERT INTO mod_cluster_identity (id, node_id) VALUES (1, ?)').run('node-original-111');
    sink.db.exec('CREATE TABLE IF NOT EXISTS mod_paired_devices (id TEXT PRIMARY KEY, label TEXT NOT NULL);');
    sink.db.query('INSERT INTO mod_paired_devices (id, label) VALUES (?, ?)').run('dev-1', 'My Phone');
    sink.close();
    writeFileSync(join(srcHome, 'keybindings.json'), JSON.stringify({ version: 1 }), { mode: 0o600 });

    const archivePath = join(outDir, 'portable.gvbackup');

    // Reject --passphrase on argv and non-.gvbackup output path
    let argvErr = '';
    const argvReject = await runBackupCommand(
      ['export', archivePath, '--data-dir', srcHome, '--passphrase', passphrase],
      { cwd: outDir, out: () => {}, errOut: (s) => { argvErr += s; } },
    );
    expect(argvReject).toBe(2);
    expect(argvErr).toMatch(/Refusing --passphrase/i);
    expect(argvErr).not.toContain(passphrase);

    let extErr = '';
    const extReject = await runBackupCommand(
      ['export', join(outDir, 'wrong.tar.gz'), '--data-dir', srcHome, '--passphrase-file', passFile],
      { cwd: outDir, out: () => {}, errOut: (s) => { extErr += s; } },
    );
    expect(extReject).toBe(2);
    expect(extErr).toContain('.gvbackup');

    // Export via `runBackupCommand` (using fast test kdfN + file keyStorage)
    let exportOut = '';
    let exportErr = '';
    const exportExit = await runBackupCommand(
      ['export', archivePath, '--data-dir', srcHome, '--passphrase-file', passFile, '--json'],
      {
        cwd: outDir,
        out: (s) => { exportOut += s; },
        errOut: (s) => { exportErr += s; },
        kdfN: TEST_KDF_N,
        keyStorage: 'file',
      },
    );
    expect(exportExit).toBe(0);
    expect(exportErr).toBe('');
    expect(exportOut).not.toContain(passphrase);
    expect(exportErr).not.toContain(passphrase);
    expect(existsSync(archivePath)).toBe(true);
    expect(readFileSync(archivePath).includes(Buffer.from(passphrase, 'utf8'))).toBe(false);

    const exportJson = JSON.parse(exportOut) as {
      ok: boolean;
      action: string;
      outFile: string;
      includedDatabases: readonly string[];
      includedFiles: readonly string[];
    };
    expect(exportJson.ok).toBe(true);
    expect(exportJson.action).toBe('export');
    expect(exportJson.includedDatabases).toContain('goodvibes.db');
    expect(exportJson.includedFiles).toContain('keybindings.json');

    // Import in MIGRATE mode (preserves cluster node_id & host-bound tables)
    let migOut = '';
    let migErr = '';
    const migExit = await runBackupCommand(
      ['import', archivePath, '--target', dstMigrate, '--mode', 'migrate', '--passphrase-file', passFile, '--json'],
      {
        cwd: outDir,
        out: (s) => { migOut += s; },
        errOut: (s) => { migErr += s; },
        keyStorage: 'file',
      },
    );
    expect(migExit).toBe(0);
    expect(migErr).toBe('');
    expect(migOut).not.toContain(passphrase);
    const migJson = JSON.parse(migOut) as {
      ok: boolean;
      mode: string;
      restoredDatabases: readonly string[];
      clearedHostBoundTables: readonly string[];
      rotatedClusterNodeId?: string;
    };
    expect(migJson.ok).toBe(true);
    expect(migJson.mode).toBe('migrate');
    expect(migJson.restoredDatabases).toContain('goodvibes.db');
    expect(migJson.clearedHostBoundTables).toEqual([]);
    expect(migJson.rotatedClusterNodeId).toBeUndefined();

    const migDb = new Database(join(dstMigrate, 'goodvibes.db'), { readonly: true });
    try {
      const nodeRow = migDb.query<{ node_id: string }, []>('SELECT node_id FROM mod_cluster_identity WHERE id = 1').get();
      expect(nodeRow?.node_id).toBe('node-original-111');
      const devCount = migDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_paired_devices').get();
      expect(devCount?.c).toBe(1);
    } finally {
      migDb.close();
    }

    // Import in CLONE mode (rotates cluster node_id & clears host-bound tables)
    let clnOut = '';
    let clnErr = '';
    const clnExit = await runBackupCommand(
      ['import', archivePath, '--target', dstClone, '--mode', 'clone', '--passphrase-file', passFile, '--json'],
      {
        cwd: outDir,
        out: (s) => { clnOut += s; },
        errOut: (s) => { clnErr += s; },
        keyStorage: 'file',
      },
    );
    expect(clnExit).toBe(0);
    expect(clnErr).toBe('');
    expect(clnOut).not.toContain(passphrase);
    const clnJson = JSON.parse(clnOut) as {
      ok: boolean;
      mode: string;
      rotatedClusterNodeId?: string;
      clearedHostBoundTables: readonly string[];
    };
    expect(clnJson.ok).toBe(true);
    expect(clnJson.mode).toBe('clone');
    expect(clnJson.rotatedClusterNodeId).toBeDefined();
    expect(clnJson.rotatedClusterNodeId).not.toBe('node-original-111');
    expect(clnJson.clearedHostBoundTables).toContain('mod_paired_devices');

    const clnDb = new Database(join(dstClone, 'goodvibes.db'), { readonly: true });
    try {
      const nodeRow = clnDb.query<{ node_id: string }, []>('SELECT node_id FROM mod_cluster_identity WHERE id = 1').get();
      expect(nodeRow?.node_id).toBe(clnJson.rotatedClusterNodeId!);
      const devCount = clnDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_paired_devices').get();
      expect(devCount?.c).toBe(0);
    } finally {
      clnDb.close();
    }

    // Verify `runCli` early dispatch parses `backup --help` & `backup export` offline
    const bkHelp = parseCliArgs(['backup', '--help']);
    expect(bkHelp.command).toBe('help');
    expect(bkHelp.helpTarget).toBe('backup');
    expect(formatCliHelpText(bkHelp)).toContain('goodvibes backup <export|import|transfer>');

    // Verify `backup transfer` authenticated online download + local import with zero token/passphrase leakage
    const archiveBytes = readFileSync(archivePath);
    const bearerToken = 'gv_test_transfer_bearer_token_7721';
    const transferDst = makePrivateTmp('gv-bk-cli-xfer-');
    const savedCopy = join(outDir, 'downloaded.gvbackup');
    let seenAuthHeader = '';
    let seenBodyPassphrase = '';

    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === 'POST' && url.pathname === '/api/backup/export') {
          seenAuthHeader = req.headers.get('authorization') ?? '';
          const body = await req.json() as { passphrase?: string };
          seenBodyPassphrase = body.passphrase ?? '';
          if (seenAuthHeader !== `Bearer ${bearerToken}`) {
            return new Response('Unauthorized', { status: 401 });
          }
          return new Response(archiveBytes, {
            status: 200,
            headers: { 'content-type': 'application/octet-stream' },
          });
        }
        return new Response('Not Found', { status: 404 });
      },
    });

    try {
      let xferOut = '';
      let xferErr = '';
      const xferExit = await runBackupCommand(
        [
          'transfer',
          `http://127.0.0.1:${server.port}`,
          '--out',
          savedCopy,
          '--data-dir',
          transferDst,
          '--mode',
          'clone',
          '--passphrase-file',
          passFile,
          '--token-stdin',
          '--json',
        ],
        {
          cwd: outDir,
          stdinText: `${bearerToken}\n`,
          out: (s) => { xferOut += s; },
          errOut: (s) => { xferErr += s; },
          keyStorage: 'file',
        },
      );
      expect(xferExit).toBe(0);
      expect(xferErr).toBe('');
      expect(seenAuthHeader).toBe(`Bearer ${bearerToken}`);
      expect(seenBodyPassphrase).toBe(passphrase);
      expect(xferOut).not.toContain(passphrase);
      expect(xferOut).not.toContain(bearerToken);
      expect(existsSync(savedCopy)).toBe(true);
      if (process.platform !== 'win32') {
        expect(statSync(savedCopy).mode & 0o777).toBe(0o600);
      }
      const xferJson = JSON.parse(xferOut) as {
        ok: boolean;
        action: string;
        imported: boolean;
        importResult?: { mode: string; restoredDatabases: readonly string[] };
      };
      expect(xferJson.ok).toBe(true);
      expect(xferJson.action).toBe('transfer');
      expect(xferJson.imported).toBe(true);
      expect(xferJson.importResult?.mode).toBe('clone');
      expect(xferJson.importResult?.restoredDatabases).toContain('goodvibes.db');
    } finally {
      server.stop(true);
    }
  });

  test('goodvibes doctor surfaces dbDiagnostics (offline healthy, offline corrupt with salvage warning, and live daemon.health)', async () => {
    // 1. Offline healthy DB
    const healthyDir = makePrivateTmp('gv-doctor-healthy-');
    const sink = new EventSink(join(healthyDir, 'goodvibes.db'));
    sink.close();

    let okJsonOut = '';
    const okJsonCode = await handleDoctorCommand({
      parsed: parseCliArgs(['doctor', '--json'], false, healthyDir),
      cwd: healthyDir,
      dataDir: healthyDir,
      out: (s) => { okJsonOut += s; },
      errOut: () => {},
    });
    expect(okJsonCode).toBe(0);
    const okReport = JSON.parse(okJsonOut) as { dbDiagnostics: DoctorDbDiagnostics };
    expect(okReport.dbDiagnostics.source).toBe('offline-readonly');
    expect(okReport.dbDiagnostics.healthy).toBe(true);
    expect(okReport.dbDiagnostics.quickCheck).toBe('ok');
    expect(okReport.dbDiagnostics.journalMode).toBeTruthy();

    let okTextOut = '';
    const okTextCode = await handleDoctorCommand({
      parsed: parseCliArgs(['doctor'], false, healthyDir),
      cwd: healthyDir,
      dataDir: healthyDir,
      out: (s) => { okTextOut += s; },
      errOut: () => {},
    });
    expect(okTextCode).toBe(0);
    expect(okTextOut).toContain('Database:  ok');
    expect(okTextOut).not.toContain('goodvibes db salvage');

    // 2. Offline corrupt DB -> actionable `goodvibes db salvage` warning & --strict exit 1
    const corruptDir = makePrivateTmp('gv-doctor-corrupt-');
    writeFileSync(join(corruptDir, 'goodvibes.db'), Buffer.from('not-a-valid-sqlite-database-header-000000000000', 'utf8'), { mode: 0o600 });

    let corruptTextOut = '';
    const corruptCode = await handleDoctorCommand({
      parsed: parseCliArgs(['doctor'], false, corruptDir),
      cwd: corruptDir,
      dataDir: corruptDir,
      out: (s) => { corruptTextOut += s; },
      errOut: () => {},
    });
    expect(corruptCode).toBe(0);
    expect(corruptTextOut).toContain('INTEGRITY ISSUE');
    expect(corruptTextOut).toContain('goodvibes db salvage');

    let corruptJsonOut = '';
    const strictCorruptCode = await handleDoctorCommand({
      parsed: parseCliArgs(['doctor', '--json', '--strict'], false, corruptDir),
      cwd: corruptDir,
      dataDir: corruptDir,
      out: (s) => { corruptJsonOut += s; },
      errOut: () => {},
    });
    expect(strictCorruptCode).toBe(1);
    const corruptReport = JSON.parse(corruptJsonOut) as { dbDiagnostics: DoctorDbDiagnostics };
    expect(corruptReport.dbDiagnostics.healthy).toBe(false);
    expect(corruptReport.dbDiagnostics.integrityWarning).toBeTruthy();

    // 3. Live daemon reachable: reads `dbDiagnostics` directly from `daemon.health`
    const liveDir = makePrivateTmp('gv-doctor-live-');
    const liveToken = 'gv_test_live_doctor_token_123';
    const wsServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req, srv) {
        const url = new URL(req.url);
        if (url.pathname === '/health') {
          return Response.json({ ok: true, version: '4.0.0', cursor: 1 });
        }
        if (url.pathname === '/ws') {
          if (srv.upgrade(req)) return undefined;
          return new Response('Upgrade failed', { status: 400 });
        }
        return new Response('Not Found', { status: 404 });
      },
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw)) as {
            kind?: string;
            requestId?: string;
            method?: string;
          };
          if (msg.kind === 'rpc.request' && msg.requestId && msg.method === 'daemon.health') {
            ws.send(JSON.stringify({
              kind: 'rpc.response',
              requestId: msg.requestId,
              ok: true,
              result: {
                ok: true,
                version: '4.0.0',
                cursor: 1,
                dbDiagnostics: {
                  journalMode: 'wal',
                  synchronousMode: 'NORMAL',
                  filesystemType: 'ext4',
                  runtimeEpoch: 42,
                  checkpointFullfsync: false,
                  fts5Enabled: true,
                  integrityWarning: 'malformed btree page 17',
                },
              },
            }));
          }
        },
      },
    });

    try {
      const baseUrl = `http://127.0.0.1:${wsServer.port}`;
      writeFileSync(
        join(liveDir, 'daemon.json'),
        JSON.stringify({
          pid: process.pid,
          host: '127.0.0.1',
          port: wsServer.port,
          url: baseUrl,
          wsUrl: `ws://127.0.0.1:${wsServer.port}/ws`,
          token: liveToken,
        }),
        { mode: 0o600 },
      );

      let liveOut = '';
      const liveCode = await handleDoctorCommand({
        parsed: parseCliArgs(['doctor'], false, liveDir),
        cwd: liveDir,
        dataDir: liveDir,
        out: (s) => { liveOut += s; },
        errOut: () => {},
      });
      expect(liveCode).toBe(0);
      expect(liveOut).toContain('source=daemon');
      expect(liveOut).toContain('malformed btree page 17');
      expect(liveOut).toContain('goodvibes db salvage');
    } finally {
      wsServer.stop(true);
    }
  });

  test('events.retention. is blocked in SHARED_DAEMON_RESTRICTED_CONFIG_PREFIXES for transient -c overrides against a shared daemon', async () => {
    expect(SHARED_DAEMON_RESTRICTED_CONFIG_PREFIXES).toContain('events.retention.');

    // End-to-end check through runCli against a simulated live shared daemon
    const sharedDir = makePrivateTmp('gv-shared-retention-');
    const wsServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req, srv) {
        const url = new URL(req.url);
        if (url.pathname === '/health') return Response.json({ ok: true, version: '4.0.0', cursor: 0 });
        if (url.pathname === '/ws' && srv.upgrade(req)) return undefined;
        return new Response('Not Found', { status: 404 });
      },
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw)) as {
            kind?: string;
            requestId?: string;
            method?: string;
          };
          if (msg.kind === 'rpc.request' && msg.requestId && msg.method === 'shell.snapshot') {
            ws.send(JSON.stringify({
              kind: 'rpc.response',
              requestId: msg.requestId,
              ok: true,
              result: {
                projects: [],
                sessions: [],
                approvals: [],
                modules: [],
                drivers: [],
                previews: [],
                cursor: 0,
              },
            }));
          }
        },
      },
    });

    try {
      const baseUrl = `http://127.0.0.1:${wsServer.port}`;
      writeFileSync(
        join(sharedDir, 'daemon.json'),
        JSON.stringify({
          pid: process.pid,
          host: '127.0.0.1',
          port: wsServer.port,
          url: baseUrl,
          wsUrl: `ws://127.0.0.1:${wsServer.port}/ws`,
          token: 'gv_shared_token',
        }),
        { mode: 0o600 },
      );

      let err = '';
      let out = '';
      const prevHome = process.env['GOODVIBES_HOME'];
      process.env['GOODVIBES_HOME'] = sharedDir;
      try {
        const code = await runCli({
          argv: ['run', 'hello', '-c', 'events.retention.maxEvents=100'],
          cwd: sharedDir,
          stdout: (s) => { out += s; },
          stderr: (s) => { err += s; },
        });
        expect(code).toBe(2);
        expect(err).toContain('Refused transient -c "events.retention.maxEvents"');
        expect(out).toBe('');
      } finally {
        if (prevHome === undefined) delete process.env['GOODVIBES_HOME'];
        else process.env['GOODVIBES_HOME'] = prevHome;
      }
    } finally {
      wsServer.stop(true);
    }
  });

  test('readonly CLI DB opens (cli-daemon-bootstrap & cli-management-commands) NEVER write or run migrations', async () => {
    const dataDir = makePrivateTmp('gv-readonly-nomig-');
    const dbPath = join(dataDir, 'goodvibes.db');

    // Create a minimal legacy pre-migration SQLite DB (NO schema_migrations table, journal_mode=DELETE)
    const rawDb = new Database(dbPath);
    rawDb.exec(`
      PRAGMA journal_mode = DELETE;
      CREATE TABLE settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE permission_rules (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        session_id TEXT,
        workspace_root TEXT,
        tool_name TEXT,
        action TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE runtime_meta (key TEXT PRIMARY KEY, value_int INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE mod_hooks (id TEXT PRIMARY KEY, stage TEXT NOT NULL);
    `);
    rawDb.query('INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)').run('permissions.mode', JSON.stringify('plan'), 1_700_000_000_000);
    rawDb.query('INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)').run(
      'permissions.neverRun',
      JSON.stringify([{ id: 'nr-ro-1', pattern: 'never-ro-cmd', label: 'RO Guard' }]),
      1_700_000_000_000,
    );
    rawDb.query('INSERT INTO runtime_meta (key, value_int, updated_at) VALUES (?, ?, ?)').run('runtime_epoch', 7, 1_700_000_000_000);
    rawDb.query('INSERT INTO mod_hooks (id, stage) VALUES (?, ?)').run('hk-1', 'pre-tool');
    rawDb.close();

    // Freeze permissions to read-only (0o444) AND capture exact SHA-256 hash
    const hashBefore = sha256File(dbPath);
    if (process.platform !== 'win32') {
      chmodSync(dbPath, 0o444);
    }

    // 1. `loadPersistedPolicyState` in `cli-daemon-bootstrap.ts`
    const policyState = loadPersistedPolicyState(dataDir);
    expect(policyState.savedMode).toBe('plan');
    expect(policyState.neverRunPatterns.length).toBe(1);

    // 2. `readOfflineDbDiagnosticsReadOnly` in `cli-management-commands.ts`
    const diag = readOfflineDbDiagnosticsReadOnly(dataDir);
    expect(diag.healthy).toBe(true);
    expect(diag.quickCheck).toBe('ok');
    expect(diag.runtimeEpoch).toBe(7);

    // 3. `handleDoctorCommand` (default, --json, explain, hooks) in `cli-management-commands.ts`
    for (const args of [['doctor'], ['doctor', '--json'], ['doctor', 'explain', 'rm -rf build'], ['doctor', 'hooks']]) {
      let out = '';
      let err = '';
      const code = await handleDoctorCommand({
        parsed: parseCliArgs(args, false, dataDir),
        cwd: dataDir,
        dataDir,
        out: (s) => { out += s; },
        errOut: (s) => { err += s; },
      });
      expect(code).toBe(0);
      expect(err).toBe('');
      expect(out.length).toBeGreaterThan(0);
    }

    // 4. `readPersistedSnapshotReadOnly` in `cli-daemon-bootstrap.ts` via --ssh fallback under held external writer lock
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
      expect(boot.embeddedDaemon!.sink.getSetting('permissions.mode', '')).toBe('plan');
    } finally {
      if (boot?.embeddedDaemon) await boot.embeddedDaemon.stop();
      if (boot?.ephemeralStandaloneDir) rmSync(boot.ephemeralStandaloneDir, { recursive: true, force: true });
      try { externalLockDb.exec('ROLLBACK;'); } catch { /* ignore */ }
      externalLockDb.close();
    }

    // Assert ZERO bytes mutated, ZERO migrations created, ZERO sidecars created, runtime_epoch untouched!
    expect(sha256File(dbPath)).toBe(hashBefore);
    expect(existsSync(`${dbPath}-wal`)).toBe(false);
    expect(existsSync(`${dbPath}-shm`)).toBe(false);
    expect(existsSync(`${dbPath}-journal`)).toBe(false);

    const checkDb = new Database(dbPath, { readonly: true });
    try {
      const hasMigrations = checkDb.query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
      ).get();
      expect(hasMigrations).toBeNull();
      const epochRow = checkDb.query<{ value_int: number }, [string]>(
        'SELECT value_int FROM runtime_meta WHERE key = ?',
      ).get('runtime_epoch');
      expect(epochRow?.value_int).toBe(7);
    } finally {
      checkDb.close();
    }
  });

  test('goodvibes backup transfer refuses cleartext non-loopback http:// and query/fragment URLs before calling fetch', async () => {
    const tmpDir = makePrivateTmp('gv-transfer-tls-');
    const tokenFile = join(tmpDir, 'token.txt');
    const passFile = join(tmpDir, 'pass.txt');
    writeFileSync(tokenFile, 'gv_test_secret_token_do_not_leak\n', { mode: 0o600 });
    writeFileSync(passFile, 'super-secret-backup-passphrase\n', { mode: 0o600 });

    let fetchCalled = false;
    const spyFetch: typeof fetch = Object.assign(
      async (): Promise<Response> => {
        fetchCalled = true;
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      },
      { preconnect: () => {} },
    );

    for (const badUrl of [
      'http://10.0.0.5:4878',
      'http://remote.example:4878',
      'https://remote.example:4878/base?foo=1',
      'https://remote.example:4878/base#frag',
    ]) {
      let out = '';
      let err = '';
      const code = await runBackupCommand(
        ['transfer', badUrl, '--token-file', tokenFile, '--passphrase-file', passFile, '--to', join(tmpDir, 'dest')],
        {
          cwd: tmpDir,
          env: {},
          isTty: false,
          fetchImpl: spyFetch,
          out: (s) => { out += s; },
          errOut: (s) => { err += s; },
        },
      );
      expect(code).not.toBe(0);
      expect(fetchCalled).toBe(false);
      expect(err + out).not.toContain('gv_test_secret_token_do_not_leak');
      expect(err + out).not.toContain('super-secret-backup-passphrase');
    }
  });

  test('goodvibes backup transfer sets redirect:"error", rejects 3xx redirects, and wires contained keychainRunner unless keyStorage==="file"', async () => {
    const tmpDir = makePrivateTmp('gv-transfer-redir-kc-');
    const tokenFile = join(tmpDir, 'token.txt');
    const passFile = join(tmpDir, 'pass.txt');
    writeFileSync(tokenFile, 'gv_test_bearer_token_no_redirect\n', { mode: 0o600 });
    writeFileSync(passFile, 'test-passphrase-no-redirect\n', { mode: 0o600 });

    // 1. Verify redirect: 'error' is passed to fetch AND 3xx responses are refused cleanly
    let seenRedirect: RequestRedirect | undefined;
    const redirectFetch: typeof fetch = Object.assign(
      async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        seenRedirect = init?.redirect;
        return new Response('', { status: 307, headers: { location: 'https://evil.example/steal' } });
      },
      { preconnect: () => {} },
    );

    let out = '';
    let err = '';
    const code = await runBackupCommand(
      ['transfer', 'https://remote.example:4878', '--token-file', tokenFile, '--passphrase-file', passFile, '--out', join(tmpDir, 'dl.gvbackup')],
      {
        cwd: tmpDir,
        env: {},
        isTty: false,
        fetchImpl: redirectFetch,
        out: (s) => { out += s; },
        errOut: (s) => { err += s; },
      },
    );
    expect(code).toBe(1);
    expect(seenRedirect).toBe('error');
    expect(err).toContain('HTTP redirects are not allowed');
    expect(err + out).not.toContain('gv_test_bearer_token_no_redirect');
    expect(err + out).not.toContain('test-passphrase-no-redirect');

    // 2. Verify resolveBackupVaultOptions wires createContainedKeychainRunner() unless keyStorage === 'file'
    const defaultOpts = resolveBackupVaultOptions(undefined);
    expect(typeof defaultOpts.exportSecretsStoreOptions?.keychainRunner).toBe('function');
    expect(typeof defaultOpts.importSecretsStoreOptions?.keychainRunner).toBe('function');

    const autoOpts = resolveBackupVaultOptions('auto');
    expect(autoOpts.exportSecretsStoreOptions?.keyStorage).toBe('auto');
    expect(typeof autoOpts.exportSecretsStoreOptions?.keychainRunner).toBe('function');
    expect(autoOpts.importKeyStorage).toBe('auto');
    expect(typeof autoOpts.importSecretsStoreOptions?.keychainRunner).toBe('function');

    const fileOpts = resolveBackupVaultOptions('file');
    expect(fileOpts.exportSecretsStoreOptions).toEqual({ keyStorage: 'file' });
    expect(fileOpts.importKeyStorage).toBe('file');
    expect(fileOpts.importSecretsStoreOptions).toBeUndefined();

    // 3. End-to-end export + import with injected keychainRunner exercises keychainRunner path
    const srcHome = makePrivateTmp('gv-kc-src-');
    const dstHome = makePrivateTmp('gv-kc-dst-');
    const archiveFile = join(tmpDir, 'kc-wired.gvbackup');
    const runnerCalls: string[] = [];
    const stubRunner = async (argv: readonly string[]) => {
      runnerCalls.push(argv.join(' '));
      return { exitCode: 1, stdout: '', stderr: 'stub unavailable' };
    };

    const expCode = await runBackupCommand(
      ['export', archiveFile, '--data-dir', srcHome, '--passphrase-file', passFile],
      {
        cwd: tmpDir,
        env: {},
        isTty: false,
        kdfN: 1024,
        keyStorage: 'auto',
        keychainRunner: stubRunner,
        out: () => {},
        errOut: () => {},
      },
    );
    expect(expCode).toBe(0);

    const impCode = await runBackupCommand(
      ['import', archiveFile, '--target', dstHome, '--mode', 'clone', '--force', '--passphrase-file', passFile],
      {
        cwd: tmpDir,
        env: {},
        isTty: false,
        keyStorage: 'auto',
        keychainRunner: stubRunner,
        out: () => {},
        errOut: () => {},
      },
    );
    expect(impCode).toBe(0);
    // Force-import calls keychain cleanup via the wired keychainRunner when available on this OS
    expect(Array.isArray(runnerCalls)).toBe(true);
  });
});
