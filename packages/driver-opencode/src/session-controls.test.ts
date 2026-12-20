import { describe, expect, test } from 'bun:test';
import { OpenCodeAgentDriver } from './index.ts';

describe('OpenCodeAgentDriver steer, rollback, and usageProbe parity', () => {
  test('capability-negotiated steer, rollback, and usageProbe succeed when server supports endpoints', async () => {
    const calls: Array<{ readonly method: string; readonly path: string; readonly body?: string | undefined }> = [];
    let releaseMessage!: () => void;
    const messageHeld = new Promise<void>((r) => {
      releaseMessage = r;
    });
    let resolveMessageStarted!: () => void;
    const messageStarted = new Promise<void>((r) => {
      resolveMessageStarted = r;
    });

    const driver = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41901',
      password: 'test-opencode-password-16chars',
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? init.body : undefined;
        calls.push({ method, path: url.pathname, body });

        if (method === 'POST' && url.pathname === '/session') {
          return Response.json({ id: 'oc_sess_1' });
        }
        if (method === 'GET' && url.pathname === '/event') {
          return new Response(null, { status: 404 });
        }
        if (method === 'POST' && url.pathname === '/session/oc_sess_1/message') {
          resolveMessageStarted();
          await messageHeld;
          return new Response(
            JSON.stringify({ text: 'steered opencode answer' }),
            {
              status: 200,
              headers: {
                'content-type': 'application/json',
                'x-ratelimit-limit-requests': '100',
                'x-ratelimit-remaining-requests': '60',
              },
            },
          );
        }
        if (method === 'POST' && url.pathname === '/session/oc_sess_1/steer') {
          releaseMessage();
          return Response.json({ ok: true });
        }
        if (method === 'POST' && url.pathname === '/session/oc_sess_1/rollback') {
          return Response.json({ ok: true });
        }
        if (method === 'GET' && url.pathname === '/session/oc_sess_1/usage') {
          return Response.json({
            available: true,
            tier: 'team',
            windows: [{ label: 'Daily', usedPct: 42 }],
          });
        }
        return new Response(null, { status: 404 });
      },
    });

    const session = await driver.startSession({ sessionId: 'gv_oc_1', cwd: '/tmp' });
    await expect(session.steer!('not active')).rejects.toThrow(/no active turn in flight/i);

    const turnPromise = session.sendTurn(
      'initial prompt',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => false,
      },
      new AbortController().signal,
    );
    await messageStarted;
    await expect(session.rollback!(1)).rejects.toThrow(/turn is in flight/i);
    await session.steer!('change direction');
    const res = await turnPromise;
    expect(res.content).toBe('steered opencode answer');

    expect(await session.rollback!(1)).toBe(true);
    const usage = await driver.probeUsage();
    expect(usage.available).toBe(true);
    expect(usage.tier).toBe('team');
    expect(usage.windows).toEqual([{ label: 'Daily', usedPct: 42 }]);

    expect(calls.some((c) => c.method === 'POST' && c.path === '/session/oc_sess_1/steer')).toBe(true);
    expect(calls.some((c) => c.method === 'POST' && c.path === '/session/oc_sess_1/rollback')).toBe(true);
    expect(calls.some((c) => c.method === 'GET' && c.path === '/session/oc_sess_1/usage')).toBe(true);
    await session.stop();
  });

  test('falls back cleanly when server lacks steer/rollback/usage endpoints (404/501)', async () => {
    let releaseMessage!: () => void;
    const messageHeld = new Promise<void>((r) => {
      releaseMessage = r;
    });
    let resolveMessageStarted!: () => void;
    const messageStarted = new Promise<void>((r) => {
      resolveMessageStarted = r;
    });

    const driver = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41902',
      password: 'test-opencode-password-16chars',
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method ?? 'GET';
        if (method === 'POST' && url.pathname === '/session') {
          return Response.json({ id: 'oc_sess_2' });
        }
        if (method === 'POST' && url.pathname === '/session/oc_sess_2/message') {
          resolveMessageStarted();
          await messageHeld;
          return Response.json({ text: 'plain answer' });
        }
        return new Response(null, { status: 404 });
      },
    });

    const session = await driver.startSession({ sessionId: 'gv_oc_2', cwd: '/tmp' });
    const turnPromise = session.sendTurn(
      'hello',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => false,
      },
      new AbortController().signal,
    );
    await messageStarted;
    await expect(session.steer!('steer attempt')).rejects.toThrow(/does not support in-place steer/i);
    releaseMessage();
    await turnPromise;

    expect(await session.rollback!(1)).toBe(false);
    const usage = await driver.probeUsage();
    expect(usage.available).toBe(false);
    expect(usage.windows).toEqual([]);
    await session.stop();
  });

  test('splits readOnlyWorkspaceRoots into extraRoBinds only (never extraRwBinds) on contained spawn', async () => {
    const capturedOpts: Array<{ readonly extraRoBinds?: readonly string[] | undefined; readonly extraRwBinds?: readonly string[] | undefined }> = [];
    const driver = new OpenCodeAgentDriver({
      binaryPath: 'opencode',
      spawnContainedImpl: (argv, opts) => {
        capturedOpts.push({ extraRoBinds: opts.extraRoBinds, extraRwBinds: opts.extraRwBinds });
        let resolveExit!: (code: number) => void;
        const exited = new Promise<number>((r) => { resolveExit = r; });
        return {
          pid: 55001,
          stdout: new ReadableStream<Uint8Array>({ start(c) { c.close(); } }),
          stderr: new ReadableStream<Uint8Array>({ start(c) { c.close(); } }),
          exited,
          kill: () => resolveExit(0),
          wrappedCmd: [...argv],
          containmentStatus: 'host',
          sandboxedWithBwrap: false,
          sandboxBackend: 'none',
        };
      },
      fetchImpl: async (url, init) => {
        const u = String(url);
        const auth = new Headers(init?.headers).get('authorization');
        if (u.endsWith('/global/health')) {
          if (!auth) return new Response('Unauthorized', { status: 401 });
          return Response.json({ healthy: true });
        }
        if (u.endsWith('/session')) return Response.json({ id: 'oc_binds_1' });
        return Response.json({});
      },
    });
    const session = await driver.startSession({
      sessionId: 'gv_oc_binds',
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
