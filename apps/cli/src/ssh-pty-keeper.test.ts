import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnContainedProcess } from '@goodvibes/sandbox';
import {
  PTY_KEEPER_REPLAY_MAX_BYTES,
  PYTHON_PTY_KEEPER_DAEMON_SCRIPT,
  PYTHON_SSH_PTY_KEEPER_DISPATCH,
  SshPersistentPtyClient,
  validateKeeperPtyId,
} from './ssh-pty-keeper.ts';
import {
  parseSshTarget,
  PYTHON_SSH_TOOL_SHIM,
  SshToolShimClient,
} from './ssh-remote.ts';

const tmpDirs: string[] = [];
const activeClients: SshToolShimClient[] = [];
const spawnedPtyIds: Array<{ readonly runtimeDir: string; readonly workspaceDir: string; readonly ptyId: string }> = [];

function makeTmpDir(prefix: string): string {
  // macOS tmpdir() (/var/folders/...) is ~50 chars, which can push Unix domain socket paths over macOS's 104-byte sun_path cap.
  const baseTmp = process.platform === 'darwin' ? '/tmp' : tmpdir();
  const dir = realpathSync(mkdtempSync(join(baseTmp, prefix)));
  tmpDirs.push(dir);
  return dir;
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  if (await predicate()) return;
  throw new Error(`Timed out waiting for ${label}`);
}

function createLocalPythonSshClient(workspaceDir: string, xdgRuntimeDir: string): SshToolShimClient {
  const target = parseSshTarget('dev@remote.example:/workspace');
  const client = new SshToolShimClient(
    target,
    async () => ({ allowed: true }),
    {
      cwd: workspaceDir,
      pingTimeoutMs: 10_000,
      defaultCallTimeoutMs: 15_000,
      spawnImpl: () =>
        spawnContainedProcess(['python3', '-u', '-c', PYTHON_SSH_TOOL_SHIM], {
          cwd: workspaceDir,
          env: {
            ...process.env,
            XDG_RUNTIME_DIR: xdgRuntimeDir,
          },
          sandboxPolicy: 'host',
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: 'pipe',
        }),
    },
  );
  activeClients.push(client);
  return client;
}

afterEach(async () => {
  // Ensure every spawned detached keeper is closed cleanly so no background python processes linger
  while (spawnedPtyIds.length > 0) {
    const item = spawnedPtyIds.pop()!;
    try {
      const cleanupClient = createLocalPythonSshClient(item.workspaceDir, item.runtimeDir);
      await cleanupClient.start();
      await cleanupClient.invokeTool('pty_close', { ptyId: item.ptyId }).catch(() => undefined);
      await cleanupClient.close();
    } catch {
      // ignore cleanup failure if keeper already exited
    }
  }
  while (activeClients.length > 0) {
    const c = activeClients.pop()!;
    await c.close().catch(() => undefined);
  }
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    try { chmodSync(d, 0o700); } catch { /* ignore */ }
    rmSync(d, { recursive: true, force: true });
  }
});

describe('Persistent Detached Remote SSH PTY Keeper', () => {
  test('verifies SO_PEERCRED / getpeereid peer UID check and safe ptyId validation', () => {
    expect(PYTHON_PTY_KEEPER_DAEMON_SCRIPT).toContain('SO_PEERCRED');
    expect(PYTHON_PTY_KEEPER_DAEMON_SCRIPT).toContain('getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED');
    expect(PYTHON_PTY_KEEPER_DAEMON_SCRIPT).toContain('getpeereid');
    expect(PTY_KEEPER_REPLAY_MAX_BYTES).toBe(4 * 1024 * 1024);

    expect(validateKeeperPtyId('kpty-alpha_01.dev')).toBe('kpty-alpha_01.dev');
    expect(() => validateKeeperPtyId('../escape')).toThrow(/Invalid persistent PTY id/);
    expect(() => validateKeeperPtyId('bad/id')).toThrow(/Invalid persistent PTY id/);
    expect(() => validateKeeperPtyId('')).toThrow(/Invalid persistent PTY id/);
    expect(() => validateKeeperPtyId('a'.repeat(65))).toThrow(/Invalid persistent PTY id/);
  });

  test('persists detached PTY across SSH disconnect -> reconnect with 0700 dir, 0600 socket, SO_PEERCRED, and secret redaction', async () => {
    const workspaceDir = makeTmpDir('gv-pty-ws-');
    const runtimeRoot = makeTmpDir('gv-pty-xdg-');

    // Construct synthetic secret values dynamically (never commit real credential literals)
    const fakeBearer = ['tok', 'LiveSecret9876543210abcdef'].join('_');
    const fakeVaultSecret = ['gv_vault', 'ultraSecretValue42'].join('_');

    // 1. First SSH connection opens a persistent detached PTY
    const client1 = createLocalPythonSshClient(workspaceDir, runtimeRoot);
    await client1.start();
    const keeper1 = new SshPersistentPtyClient(client1, {
      secretValuesProvider: () => [fakeVaultSecret],
    });

    const opened = await keeper1.open({
      ptyId: 'persist-test-1',
      argv: ['/bin/sh'],
      cols: 100,
      rows: 30,
      idleTtlSec: 60,
    });
    spawnedPtyIds.push({ runtimeDir: runtimeRoot, workspaceDir, ptyId: opened.ptyId });

    expect(opened.keepAlive).toBe(true);
    expect(opened.ptyId).toBe('persist-test-1');
    expect(opened.pid).toBeGreaterThan(0);

    // Verify mode-0700 runtime directory and mode-0600 Unix domain socket
    const ptyDir = join(runtimeRoot, 'goodvibes-pty');
    expect(existsSync(ptyDir)).toBe(true);
    expect(statSync(ptyDir).mode & 0o777).toBe(0o700);
    expect(existsSync(opened.socketPath)).toBe(true);
    expect(statSync(opened.socketPath).mode & 0o777).toBe(0o600);

    // Emit both benign output and sensitive secrets into the persistent PTY
    await keeper1.write(
      opened.ptyId,
      `printf 'BEFORE_DISCONNECT_MARKER\\nAuthorization: Bearer ${fakeBearer}\\nVAULT=${fakeVaultSecret}\\n'\n`,
    );

    // Wait until keeper captures the output in its replay buffer
    await waitUntil(async () => {
      const listed = await keeper1.list();
      const entry = listed.ptys.find((p) => p.ptyId === opened.ptyId);
      return Boolean(entry && entry.replayBytes > 40);
    }, 'initial PTY output in keeper replay ring');

    // 2. Simulate abrupt SSH transport disconnect by closing client1 completely
    keeper1.dispose();
    await client1.close();

    // Verify socket still exists (detached keeper survived SSH disconnect!)
    expect(existsSync(opened.socketPath)).toBe(true);

    // 3. Reconnect with a brand-new SSH shim process (`client2`), run `pty_list` + `pty_attach`
    const client2 = createLocalPythonSshClient(workspaceDir, runtimeRoot);
    await client2.start();
    const keeper2 = new SshPersistentPtyClient(client2, {
      secretValuesProvider: () => [fakeVaultSecret],
    });

    const listed = await keeper2.list();
    expect(listed.runtimeDir).toBe(ptyDir);
    const found = listed.ptys.find((p) => p.ptyId === opened.ptyId);
    expect(found).toBeDefined();
    expect(found!.pid).toBe(opened.pid);
    expect(found!.exited).toBe(false);
    expect(found!.seq).toBeGreaterThan(0);

    const liveChunks: string[] = [];
    const attached = await keeper2.attach(opened.ptyId, {
      fromSeq: 0,
      stream: true,
      onData: (chunk) => {
        liveChunks.push(chunk);
      },
    });

    // Replay must contain benign marker AND MUST scrub both bearer token and vault secret!
    expect(attached.ptyId).toBe(opened.ptyId);
    expect(attached.replay).toContain('BEFORE_DISCONNECT_MARKER');
    expect(attached.replay).not.toContain(fakeBearer);
    expect(attached.replay).not.toContain(fakeVaultSecret);
    expect(attached.replay).toContain('[REDACTED');

    // 4. Write new live output (with another secret) after re-attaching and confirm live stream scrubs it
    const liveSecret = ['live_tok', 'SecondSecret1234567890'].join('_');
    await keeper2.write(
      opened.ptyId,
      `printf 'AFTER_RECONNECT_MARKER Authorization: Bearer ${liveSecret}\\n'\n`,
    );

    await waitUntil(
      () => {
        const joined = liveChunks.join('');
        return joined.includes('AFTER_RECONNECT_MARKER') && joined.includes('[REDACTED');
      },
      'live streamed PTY output after reconnect',
    );
    const streamedText = liveChunks.join('');
    expect(streamedText).toContain('AFTER_RECONNECT_MARKER');
    expect(streamedText).not.toContain(liveSecret);
    expect(streamedText).toContain('[REDACTED');

    // 5. Detach leaves keeper alive; close terminates it and unlinks socket
    const detached = await keeper2.detach(opened.ptyId);
    expect(detached.detached).toBe(true);
    expect(existsSync(opened.socketPath)).toBe(true);

    const closed = await keeper2.close(opened.ptyId);
    expect(closed.closed).toBe(true);
    await waitUntil(() => !existsSync(opened.socketPath), 'keeper socket unlink on close');
    keeper2.dispose();
  });

  test('enforces strict 4 MiB circular replay buffer cap, scrubbed remote env, and .goodvibes/ containment', async () => {
    const workspaceDir = makeTmpDir('gv-pty-cap-ws-');
    const runtimeRoot = makeTmpDir('gv-pty-cap-xdg-');

    const client = createLocalPythonSshClient(workspaceDir, runtimeRoot);
    await client.start();
    const keeper = new SshPersistentPtyClient(client);

    // 1. Containment: .goodvibes/ cwd must be refused
    await expect(
      keeper.open({
        ptyId: 'bad-cwd-pty',
        argv: ['/bin/sh', '-c', 'pwd'],
        cwd: '.goodvibes',
      }),
    ).rejects.toThrow(/\.goodvibes/);

    // 2. Env scrubbing: dangerous injection vars (LD_PRELOAD, NODE_OPTIONS, PYTHONSTARTUP) must be stripped
    const envPty = await keeper.open({
      ptyId: 'env-scrub-pty',
      argv: ['/bin/sh', '-c', 'printf "LD=%s|NODE=%s|SAFE=%s\\n" "$LD_PRELOAD" "$NODE_OPTIONS" "$SAFE_DEMO_VAR"'],
      env: {
        LD_PRELOAD: '/tmp/evil.so',
        NODE_OPTIONS: '--require=/tmp/evil.js',
        SAFE_DEMO_VAR: 'allowed-value',
      },
      idleTtlSec: 30,
    });
    spawnedPtyIds.push({ runtimeDir: runtimeRoot, workspaceDir, ptyId: envPty.ptyId });

    await waitUntil(async () => {
      const l = await keeper.list();
      const item = l.ptys.find((p) => p.ptyId === envPty.ptyId);
      return Boolean(item && item.exited);
    }, 'env-scrub-pty exit');

    const envAttached = await keeper.attach(envPty.ptyId, { fromSeq: 0, stream: false });
    expect(envAttached.replay).toContain('LD=|NODE=|SAFE=allowed-value');
    expect(envAttached.replay).not.toContain('evil.so');
    expect(envAttached.replay).not.toContain('evil.js');
    await keeper.close(envPty.ptyId);

    // 3. 4 MiB bounded circular replay buffer proof (> 4.5 MiB produced -> capped at 4 MiB with replayTruncated=true)
    const bigPty = await keeper.open({
      ptyId: 'ring-cap-4mib',
      argv: [
        'python3',
        '-c',
        'import sys; sys.stdout.write("START_DROPPED\\n"); chunk = ("A" * 65535 + "\\n"); [sys.stdout.write(chunk) for _ in range(74)]; sys.stdout.write("TAIL_SURVIVED_4MIB\\n"); sys.stdout.flush()',
      ],
      idleTtlSec: 30,
    });
    spawnedPtyIds.push({ runtimeDir: runtimeRoot, workspaceDir, ptyId: bigPty.ptyId });

    await waitUntil(async () => {
      const l = await keeper.list();
      const item = l.ptys.find((p) => p.ptyId === bigPty.ptyId);
      return Boolean(item && item.exited);
    }, '4 MiB burst PTY exit', 15_000);

    const listed = await keeper.list();
    const bigInfo = listed.ptys.find((p) => p.ptyId === bigPty.ptyId)!;
    expect(bigInfo.seq).toBeGreaterThan(PTY_KEEPER_REPLAY_MAX_BYTES);
    expect(bigInfo.replayBytes).toBeLessThanOrEqual(PTY_KEEPER_REPLAY_MAX_BYTES);
    expect(bigInfo.baseSeq).toBe(bigInfo.seq - bigInfo.replayBytes);
    expect(bigInfo.baseSeq).toBeGreaterThan(0);

    const attachedBig = await keeper.attach(bigPty.ptyId, { fromSeq: 0, stream: false });
    expect(attachedBig.replayTruncated).toBe(true);
    expect(Buffer.byteLength(attachedBig.replay, 'utf8')).toBeLessThanOrEqual(PTY_KEEPER_REPLAY_MAX_BYTES);
    expect(attachedBig.replay).not.toContain('START_DROPPED');
    expect(attachedBig.replay).toContain('TAIL_SURVIVED_4MIB');

    await keeper.close(bigPty.ptyId);
    keeper.dispose();
  });

  test('rejects duplicate live ptyId without orphaning keeper and bounds write timeout against SIGSTOP child', async () => {
    const workspaceDir = makeTmpDir('gv-pty-dup-ws-');
    const runtimeRoot = makeTmpDir('gv-pty-dup-xdg-');

    const client = createLocalPythonSshClient(workspaceDir, runtimeRoot);
    await client.start();
    const keeper = new SshPersistentPtyClient(client);

    // 1. Open a live keeper with explicit ptyId and verify a duplicate open refuses without orphaning it
    const original = await keeper.open({
      ptyId: 'dup-guard-1',
      argv: ['python3', '-c', 'import sys, time; sys.stdout.write("ALIVE_ORIG\\n"); sys.stdout.flush(); time.sleep(60)'],
      idleTtlSec: 30,
    });
    spawnedPtyIds.push({ runtimeDir: runtimeRoot, workspaceDir, ptyId: original.ptyId });

    await waitUntil(async () => {
      const att = await keeper.attach('dup-guard-1', { fromSeq: 0, stream: false });
      return att.replay.includes('ALIVE_ORIG');
    }, 'original keeper ready');

    await expect(
      keeper.open({
        ptyId: 'dup-guard-1',
        argv: ['/bin/sh', '-c', 'echo hijacked'],
        idleTtlSec: 30,
      }),
    ).rejects.toThrow(/already running/i);

    // Original keeper must still be intact and respond with its original PID
    const listedAfterDup = await keeper.list();
    const stillOriginal = listedAfterDup.ptys.find((p) => p.ptyId === 'dup-guard-1');
    expect(stillOriginal?.pid).toBe(original.pid);
    expect(stillOriginal?.exited).toBe(false);

    // 2. SIGSTOP the child, flood stdin past kernel PTY buffer, and prove keeper stays responsive (no deadlock!)
    process.kill(original.pid, 'SIGSTOP');
    try {
      const lineChunk = `${'Z'.repeat(63)}\n`.repeat(256); // 16 KiB newline-delimited payload
      let sawTimeoutError = false;
      for (let i = 0; i < 16; i += 1) {
        try {
          await client.invokeTool('pty_write', { ptyId: 'dup-guard-1', data: lineChunk, timeoutMs: 250 });
        } catch (err) {
          if (/timed out/i.test(err instanceof Error ? err.message : String(err))) {
            sawTimeoutError = true;
            break;
          }
        }
      }
      expect(sawTimeoutError).toBe(true);
      // Keeper must immediately answer info/list RPCs (NOT deadlocked)
      const afterTimeoutList = await keeper.list();
      expect(afterTimeoutList.ptys.some((p) => p.ptyId === 'dup-guard-1')).toBe(true);
    } finally {
      try { process.kill(original.pid, 'SIGCONT'); } catch { /* ignore */ }
    }

    await keeper.close('dup-guard-1');
    keeper.dispose();
  });

  test('pty_write computes dynamic socket timeout from timeoutMs and SshPersistentPtyClient.write forwards timeoutMs', async () => {
    expect(PYTHON_SSH_PTY_KEEPER_DISPATCH).toContain('rpc_timeout_s = max(5.0, (write_timeout_ms + 1000.0) / 1000.0)');
    expect(PYTHON_SSH_PTY_KEEPER_DISPATCH).toContain('keeper_rpc(pty_id, req_obj, timeout_s=rpc_timeout_s)');

    const workspaceDir = makeTmpDir('gv-pty-write-to-ws-');
    const runtimeRoot = makeTmpDir('gv-pty-write-to-xdg-');
    const client = createLocalPythonSshClient(workspaceDir, runtimeRoot);
    await client.start();
    const keeper = new SshPersistentPtyClient(client);

    const opened = await keeper.open({
      ptyId: 'write-timeout-1',
      argv: ['python3', '-c', 'import sys; line = sys.stdin.readline(); sys.stdout.write("GOT:" + line); sys.stdout.flush()'],
      idleTtlSec: 30,
    });
    spawnedPtyIds.push({ runtimeDir: runtimeRoot, workspaceDir, ptyId: opened.ptyId });

    await keeper.write(opened.ptyId, 'hello-dynamic-timeout\n', { timeoutMs: 8000 });
    await waitUntil(async () => {
      const att = await keeper.attach(opened.ptyId, { fromSeq: 0, stream: false });
      return att.replay.includes('GOT:hello-dynamic-timeout');
    }, 'dynamic timeout write echo');

    await keeper.close(opened.ptyId);
    keeper.dispose();
  });

  test('refuses symlinked goodvibes-pty runtime dir before calling chmod on symlink target', async () => {
    const workspaceDir = makeTmpDir('gv-pty-sym-ws-');
    const runtimeRoot = makeTmpDir('gv-pty-sym-xdg-');
    const decoyTargetDir = join(runtimeRoot, 'decoy-target');
    mkdirSync(decoyTargetDir, { mode: 0o755 });
    chmodSync(decoyTargetDir, 0o755);
    symlinkSync(decoyTargetDir, join(runtimeRoot, 'goodvibes-pty'));

    const client = createLocalPythonSshClient(workspaceDir, runtimeRoot);
    await client.start();
    const keeper = new SshPersistentPtyClient(client);

    await expect(keeper.list()).rejects.toThrow(/symlink|non-directory/i);
    expect(statSync(decoyTargetDir).mode & 0o777).toBe(0o755);
    keeper.dispose();
  });

  test('keeper_open rejects symlinked or directory socket path via JSON-RPC error without corrupting subsequent RPC framing', async () => {
    const workspaceDir = makeTmpDir('gv-pty-sock-sym-ws-');
    const runtimeRoot = makeTmpDir('gv-pty-sock-sym-xdg-');
    const ptyRuntimeDir = join(runtimeRoot, 'goodvibes-pty');
    mkdirSync(ptyRuntimeDir, { mode: 0o700 });
    chmodSync(ptyRuntimeDir, 0o700);

    // Plant a symlink at <runtime_dir>/sym-sock.sock and a directory at <runtime_dir>/dir-sock.sock
    symlinkSync(join(runtimeRoot, 'nonexistent-target.sock'), join(ptyRuntimeDir, 'sym-sock.sock'));
    mkdirSync(join(ptyRuntimeDir, 'dir-sock.sock'), { mode: 0o700 });

    const client = createLocalPythonSshClient(workspaceDir, runtimeRoot);
    await client.start();
    const keeper = new SshPersistentPtyClient(client);

    await expect(
      keeper.open({
        ptyId: 'sym-sock',
        argv: ['/bin/sh', '-c', 'echo should-not-run'],
        idleTtlSec: 30,
      }),
    ).rejects.toThrow(/Refusing symlinked PTY keeper socket path/);

    await expect(
      keeper.open({
        ptyId: 'dir-sock',
        argv: ['/bin/sh', '-c', 'echo should-not-run'],
        idleTtlSec: 30,
      }),
    ).rejects.toThrow(/Refusing directory at PTY keeper socket path/);

    // Subsequent RPCs on the exact same SSH shim MUST remain cleanly framed and functional
    const listed = await keeper.list();
    expect(Array.isArray(listed.ptys)).toBe(true);

    const healthy = await keeper.open({
      ptyId: 'after-sym-ok',
      argv: ['python3', '-c', 'import sys; sys.stdout.write("RPC_INTACT\\n"); sys.stdout.flush()'],
      idleTtlSec: 30,
    });
    spawnedPtyIds.push({ runtimeDir: runtimeRoot, workspaceDir, ptyId: healthy.ptyId });
    expect(healthy.ptyId).toBe('after-sym-ok');
    expect(healthy.pid).toBeGreaterThan(0);

    await waitUntil(async () => {
      const att = await keeper.attach(healthy.ptyId, { fromSeq: 0, stream: false });
      return att.replay.includes('RPC_INTACT');
    }, 'post-symlink healthy PTY output');

    await keeper.close(healthy.ptyId);
    keeper.dispose();
  });
});
