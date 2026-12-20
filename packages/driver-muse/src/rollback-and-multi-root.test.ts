import { describe, expect, test } from 'bun:test';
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

  test('splits readOnlyWorkspaceRoots into extraRoBinds only (never extraRwBinds) on contained spawn', async () => {
    const capturedOpts: Array<{ readonly extraRoBinds?: readonly string[] | undefined; readonly extraRwBinds?: readonly string[] | undefined }> = [];
    const stub = createStubMuseSpawn({ rollbackMode: 'session' });
    const driver = new MuseAgentDriver({
      binaryPath: 'muse',
      spawnContainedImpl: (argv, opts) => {
        capturedOpts.push({ extraRoBinds: opts.extraRoBinds, extraRwBinds: opts.extraRwBinds });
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
    expect(capturedOpts[0]!.extraRwBinds).toContain('/workspace/rw-repo');
    expect(capturedOpts[0]!.extraRwBinds).not.toContain('/workspace/ro-repo');
    expect(capturedOpts[0]!.extraRoBinds).toContain('/workspace/ro-repo');
    await session.stop();
  });
});
