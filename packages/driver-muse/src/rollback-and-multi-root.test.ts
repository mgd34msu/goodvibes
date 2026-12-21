import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildMuseServeArgs,
  MuseAgentDriver,
  type MuseSpawnFn,
  type MuseSubprocessLike,
} from './index.ts';

function createStubMuseSpawn(options: {
  readonly rollbackMode: 'session' | 'turn-fallback' | 'unsupported';
  readonly recordCmd?: (cmd: readonly string[]) => void;
  readonly recordRpc?: (method: string, params: Record<string, unknown>) => void;
}): MuseSpawnFn {
  return (cmd) => {
    options.recordCmd?.(cmd);
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    const enc = new TextEncoder();
    const stdout = new ReadableStream<Uint8Array>({
      start(c) {
        ctrl = c;
      },
    });
    let resolveExit!: (code: number) => void;
    const exited = new Promise<number>((r) => {
      resolveExit = r;
    });
    let closed = false;
    const emit = (obj: Record<string, unknown>): void => {
      if (closed) return;
      try { ctrl.enqueue(enc.encode(`${JSON.stringify(obj)}\n`)); } catch { /* ignore */ }
    };
    const close = (): void => {
      if (closed) return;
      closed = true;
      try { ctrl.close(); } catch { /* ignore */ }
      resolveExit(0);
    };

    const proc: MuseSubprocessLike = {
      pid: 62000,
      stdout,
      exited,
      stdin: {
        write(raw: string | Uint8Array) {
          const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
          for (const line of text.split('\n').filter(Boolean)) {
            const msg = JSON.parse(line) as Record<string, unknown>;
            const id = typeof msg['id'] === 'number' ? msg['id'] : undefined;
            const method = typeof msg['method'] === 'string' ? msg['method'] : '';
            const params = (msg['params'] && typeof msg['params'] === 'object' && !Array.isArray(msg['params']))
              ? (msg['params'] as Record<string, unknown>)
              : {};
            options.recordRpc?.(method, params);
            if (id === undefined) continue;
            if (method === 'initialize') {
              emit({ jsonrpc: '2.0', id, result: { grantedCapabilities: [] } });
            } else if (method === 'session/start') {
              emit({ jsonrpc: '2.0', id, result: { sessionId: 'muse_stub_sess' } });
            } else if (method === 'session/rollback') {
              if (options.rollbackMode === 'session') {
                emit({ jsonrpc: '2.0', id, result: { ok: true } });
              } else {
                emit({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
              }
            } else if (method === 'turn/rollback') {
              if (options.rollbackMode === 'turn-fallback') {
                emit({ jsonrpc: '2.0', id, result: { ok: true } });
              } else {
                emit({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
              }
            } else if (method === 'turn/interrupt') {
              emit({ jsonrpc: '2.0', id, result: { ok: true } });
            }
          }
        },
      },
      kill() {
        close();
      },
    };
    return proc;
  };
}

describe('MuseAgentDriver rollback & multi-repo --add-dir parity', () => {
  test('buildMuseServeArgs emits --add-dir and rejects leading-dash injection', () => {
    expect(buildMuseServeArgs('muse', false, ['/repo-b', '/repo-c'])).toEqual([
      'muse',
      'serve',
      '--trust-workspace',
      '--add-dir',
      '/repo-b',
      '--add-dir',
      '/repo-c',
    ]);
    expect(() => buildMuseServeArgs('muse', false, ['--evil-flag'])).toThrow(/must not start with "-"/i);
  });

  test('passes --add-dir and workspaceRoots and supports session/rollback, turn/rollback fallback, and unsupported false', async () => {
    const cmds: Array<readonly string[]> = [];
    const rpcs: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = [];

    const driver = new MuseAgentDriver({
      binaryPath: 'muse',
      spawnImpl: createStubMuseSpawn({
        rollbackMode: 'session',
        recordCmd: (cmd) => cmds.push(cmd),
        recordRpc: (method, params) => rpcs.push({ method, params }),
      }),
    });
    expect(driver.capabilities.rollback).toBe(true);

    const session = await driver.startSession({
      sessionId: 'muse_rb_1',
      cwd: '/workspace/repo-a',
      additionalWorkspaceRoots: ['/workspace/repo-b'],
    });
    expect(cmds[0]).toEqual(['muse', 'serve', '--trust-workspace', '--add-dir', '/workspace/repo-b']);
    const startRpc = rpcs.find((r) => r.method === 'session/start');
    expect(startRpc?.params['workspaceRoots']).toEqual(['/workspace/repo-a', '/workspace/repo-b']);
    expect(await session.rollback!(1)).toBe(true);
    expect(rpcs.some((r) => r.method === 'session/rollback')).toBe(true);
    await session.stop();

    // Fallback to turn/rollback when session/rollback returns -32601
    const fallbackDriver = new MuseAgentDriver({
      spawnImpl: createStubMuseSpawn({ rollbackMode: 'turn-fallback' }),
    });
    const fallbackSession = await fallbackDriver.startSession({ sessionId: 'muse_rb_2', cwd: '/tmp' });
    expect(await fallbackSession.rollback!(2)).toBe(true);
    await fallbackSession.stop();

    // Clean false when server supports neither rollback method
    const unsupportedDriver = new MuseAgentDriver({
      spawnImpl: createStubMuseSpawn({ rollbackMode: 'unsupported' }),
    });
    const unsupportedSession = await unsupportedDriver.startSession({ sessionId: 'muse_rb_3', cwd: '/tmp' });
    expect(await unsupportedSession.rollback!(1)).toBe(false);
    await unsupportedSession.stop();
  });

  test('splits readOnlyWorkspaceRoots into extraRoBinds and sets readOnlyCwd for plan, non-owner, and read-only cwd', async () => {
    const capturedOpts: Array<{
      readonly extraRoBinds?: readonly string[] | undefined;
      readonly extraRwBinds?: readonly string[] | undefined;
      readonly readOnlyCwd?: boolean | undefined;
    }> = [];
    const stub = createStubMuseSpawn({ rollbackMode: 'session' });
    const driver = new MuseAgentDriver({
      binaryPath: 'muse',
      spawnContainedImpl: (argv, opts) => {
        capturedOpts.push({
          extraRoBinds: opts.extraRoBinds,
          extraRwBinds: opts.extraRwBinds,
          readOnlyCwd: opts.readOnlyCwd,
        });
        const proc = stub(argv, { cwd: opts.cwd, env: {} });
        return {
          pid: proc.pid ?? 53001,
          stdin: proc.stdin,
          stdout: proc.stdout,
          stderr: proc.stderr,
          exited: proc.exited,
          kill: (sig) => proc.kill(sig),
          wrappedCmd: [...argv],
          containmentStatus: 'host',
          sandboxedWithBwrap: false,
          sandboxBackend: 'none',
        };
      },
    });
    const session = await driver.startSession({
      sessionId: 'muse_ro_binds',
      cwd: '/workspace/primary',
      additionalWorkspaceRoots: ['/workspace/rw-repo', '/workspace/ro-repo'],
      readOnlyWorkspaceRoots: ['/workspace/ro-repo'],
    });
    expect(capturedOpts).toHaveLength(1);
    expect(capturedOpts[0]!.readOnlyCwd).toBeUndefined();
    expect(capturedOpts[0]!.extraRwBinds).toContain('/workspace/rw-repo');
    expect(capturedOpts[0]!.extraRwBinds).not.toContain('/workspace/ro-repo');
    expect(capturedOpts[0]!.extraRoBinds).toContain('/workspace/ro-repo');
    await session.stop();

    for (const opts of [
      { sessionId: 'muse_ro_plan', cwd: '/workspace/primary', permissionMode: 'plan' as const },
      { sessionId: 'muse_ro_nonowner', cwd: '/workspace/primary', turnInputParty: { party: 'other' as const, who: 'peer' } },
      { sessionId: 'muse_ro_cwd', cwd: '/workspace/ro-repo', readOnlyWorkspaceRoots: ['/workspace/ro-repo'] },
    ]) {
      const prevLen = capturedOpts.length;
      const s = await driver.startSession(opts);
      expect(capturedOpts.length).toBe(prevLen + 1);
      expect(capturedOpts[prevLen]!.readOnlyCwd).toBe(true);
      await s.stop();
    }
  });

  test('hard-denies Muse approval/requested writes targeting readOnlyWorkspaceRoots (including symlinked nonexistent paths) before onApproval', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'gv-muse-ro-perm-')));
    const rwDir = join(base, 'rw');
    const roDir = join(base, 'ro');
    mkdirSync(rwDir, { recursive: true });
    mkdirSync(roDir, { recursive: true });
    const symToRo = join(rwDir, 'sym-ro');
    symlinkSync(roDir, symToRo, 'dir');

    try {
      const decisions = new Map<number, string>();
      const approvedIds: string[] = [];
      const driver = new MuseAgentDriver({
        binaryPath: 'muse',
        spawnImpl: () => {
          const enc = new TextEncoder();
          let ctrl!: ReadableStreamDefaultController<Uint8Array>;
          const stdout = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
          let resolveExit!: (code: number) => void;
          const exited = new Promise<number>((r) => { resolveExit = r; });
          const emit = (payload: Record<string, unknown>): void => {
            ctrl.enqueue(enc.encode(`${JSON.stringify(payload)}\n`));
          };
          return {
            pid: 53002,
            stdout,
            stderr: new ReadableStream<Uint8Array>({ start(c) { c.close(); } }),
            exited,
            stdin: {
              write: (chunk) => {
                const raw = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
                for (const line of raw.split('\n').filter(Boolean)) {
                  const msg = JSON.parse(line) as Record<string, unknown>;
                  const id = msg['id'];
                  const method = typeof msg['method'] === 'string' ? msg['method'] : '';
                  if (method === 'initialize') {
                    emit({ jsonrpc: '2.0', id, result: {} });
                  } else if (method === 'session/start') {
                    emit({ jsonrpc: '2.0', id, result: { sessionId: 'muse_ro_sess' } });
                  } else if (method === 'turn/start') {
                    emit({ jsonrpc: '2.0', id, result: { turnId: 't_ro' } });
                    emit({
                      jsonrpc: '2.0',
                      id: 801,
                      method: 'approval/requested',
                      params: {
                        sessionId: 'muse_ro_sess',
                        turnId: 't_ro',
                        approvalId: 'ap_ro_direct',
                        toolName: 'edit',
                        subject: { path: join(roDir, 'blocked.ts') },
                      },
                    });
                    emit({
                      jsonrpc: '2.0',
                      id: 802,
                      method: 'approval/requested',
                      params: {
                        sessionId: 'muse_ro_sess',
                        turnId: 't_ro',
                        approvalId: 'ap_ro_sym',
                        toolName: 'write',
                        subject: { path: join(symToRo, 'future', 'blocked.ts') },
                      },
                    });
                    emit({
                      jsonrpc: '2.0',
                      id: 803,
                      method: 'approval/requested',
                      params: {
                        sessionId: 'muse_ro_sess',
                        turnId: 't_ro',
                        approvalId: 'ap_rw_ok',
                        toolName: 'edit',
                        subject: { path: join(rwDir, 'ok.ts') },
                      },
                    });
                  } else if (!method && typeof id === 'number' && id >= 801) {
                    const res = (msg['result'] as Record<string, unknown>) ?? {};
                    decisions.set(id, String(res['decision'] ?? ''));
                    if (decisions.size === 3) {
                      emit({ jsonrpc: '2.0', method: 'turn/completed', params: { sessionId: 'muse_ro_sess', turnId: 't_ro', status: 'completed' } });
                    }
                  }
                }
              },
            },
            kill: () => {
              try { ctrl.close(); } catch { /* ignore */ }
              resolveExit(0);
            },
          };
        },
      });
      const session = await driver.startSession({
        sessionId: 'muse_ro_perm_sess',
        cwd: rwDir,
        additionalWorkspaceRoots: [roDir],
        readOnlyWorkspaceRoots: [roDir],
      });
      await session.sendTurn(
        'test muse ro perm',
        {
          onDelta: () => {},
          onToolCall: () => {},
          onToolResult: () => {},
          onApproval: async (req) => {
            approvedIds.push(req.callId);
            return true;
          },
        },
        new AbortController().signal,
      );
      expect(approvedIds).toEqual(['ap_rw_ok']);
      expect(decisions.get(801)).toBe('deny');
      expect(decisions.get(802)).toBe('deny');
      expect(decisions.get(803)).toBe('allow');
      await session.stop();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
