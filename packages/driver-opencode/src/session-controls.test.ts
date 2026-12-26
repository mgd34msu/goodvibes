import { describe, expect, test } from 'bun:test';
import { OpenCodeAgentDriver } from './index.ts';
import type { OpenCodeServer } from './session-controls.ts';
import { takeBack } from './take-back.ts';

describe('OpenCodeAgentDriver steer and rewind', () => {
  test('takes back a message and what came after it, the newest first, and nothing when the message is unknown', async () => {
    const stored = Array.from({ length: 25 }, (_, at) => `msg_${at}`);
    const server: OpenCodeServer = {
      baseClean: 'http://127.0.0.1:41904',
      headers: {},
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        if (init?.method === 'DELETE') {
          const id = url.pathname.split('/').at(-1);
          expect(id).toBe(stored.at(-1));
          stored.pop();
          return Response.json(true);
        }
        const end = Number(url.searchParams.get('before') ?? stored.length);
        const begin = Math.max(0, end - Number(url.searchParams.get('limit')));
        const messages = stored.slice(begin, end).map((id) => ({ info: { id }, parts: [] }));
        return Response.json(messages, begin > 0 ? { headers: { 'x-next-cursor': String(begin) } } : {});
      },
    };
    const from = (messageId: string) => takeBack(server, { remoteSessionId: 'oc_1', messageId, permission: [] });

    expect(await from('msg_other')).toBeUndefined();
    expect(stored).toHaveLength(25);
    expect((await from('msg_3'))?.sessionId).toBe('oc_1');
    expect(stored).toEqual(['msg_0', 'msg_1', 'msg_2']);
  });

  test('steers through prompt_async, and rewinds by forking at the message where OpenCode cannot delete one', async () => {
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
            JSON.stringify({ text: 'steered opencode answer', info: { parentID: 'msg_2' } }),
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
        if (method === 'POST' && url.pathname === '/session/oc_sess_1/prompt_async') {
          releaseMessage();
          return new Response(null, { status: 204 });
        }
        if (method === 'GET' && url.pathname === '/session/oc_sess_1/message') {
          return Response.json([{ info: { id: 'msg_1' } }, { info: { id: 'msg_2' } }]);
        }
        if (method === 'POST' && url.pathname === '/session/oc_sess_1/fork') {
          return Response.json({ id: 'oc_copy' });
        }
        if (method === 'GET' && url.pathname === '/session/oc_copy/message') {
          return Response.json([{ info: { id: 'msg_1_copy' } }]);
        }
        if (method === 'PATCH' && url.pathname === '/session/oc_copy') {
          return Response.json({ id: 'oc_copy' });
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
    await session.steer!('change direction');
    const res = await turnPromise;
    expect(res.content).toBe('steered opencode answer');

    const usage = await driver.probeUsage();
    expect(usage.windows).toEqual([{ label: 'Requests', usedPct: 40 }]);
    expect(calls.some((c) => c.method === 'POST' && c.path === '/session/oc_sess_1/prompt_async')).toBe(true);

    const callbacks = { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => false };
    await session.sendTurn('second prompt', { ...callbacks, userMessageId: 'u2' }, new AbortController().signal);
    await session.sendTurn('third prompt', { ...callbacks, userMessageId: 'u3' }, new AbortController().signal);
    expect(await session.rollback!(1, 'unknown')).toBe(false);
    expect(await session.rollback!(1, 'u3')).toBe(true);
    expect(calls.find((c) => c.path === '/session/oc_sess_1/fork')?.body).toBe(JSON.stringify({ messageID: 'msg_2' }));
    expect(calls.some((c) => c.method === 'PATCH' && c.path === '/session/oc_copy')).toBe(true);
    await session.stop();
  });

  test('answers with the agent the user picked, but at Off always with the plan agent', async () => {
    const agents: unknown[] = [];
    const driver = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41903',
      password: 'test-opencode-password-16chars',
      fetchImpl: async (input, init) => {
        const { pathname } = new URL(String(input));
        if (pathname === '/session') return Response.json({ id: 'oc_1' });
        if (pathname === '/agent') return Response.json(['build', 'plan', 'reviewer'].map((name) => ({ name, mode: 'primary' })));
        if (pathname !== '/session/oc_1/message') return new Response(null, { status: 404 });
        agents.push((JSON.parse(String(init?.body)) as { readonly agent?: unknown }).agent);
        return Response.json({ text: 'ok' });
      },
    });
    for (const autonomyLevel of ['low', 'off'] as const) {
      const session = await driver.startSession({
        sessionId: `gv_oc_${autonomyLevel}`, cwd: '/tmp', autonomyLevel, options: [{ id: 'agent', value: 'reviewer' }],
      });
      await session.sendTurn(
        'go',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      await session.stop();
    }
    expect(agents).toEqual(['reviewer', 'plan']);
  });

  test('reports a server that cannot take a steer', async () => {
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
    await expect(session.steer!('steer attempt')).rejects.toThrow(/takes no message while it replies/i);
    releaseMessage();
    await turnPromise;

    const usage = await driver.probeUsage();
    expect(usage.available).toBe(false);
    expect(usage.windows).toEqual([]);
    await session.stop();
  });

  test('splits readOnlyWorkspaceRoots into extraRoBinds and sets readOnlyCwd for plan, non-owner, and read-only cwd on HTTP transport', async () => {
    const capturedOpts: Array<{
      readonly extraRoBinds?: readonly string[] | undefined;
      readonly extraRwBinds?: readonly string[] | undefined;
      readonly readOnlyCwd?: boolean | undefined;
    }> = [];
    const driver = new OpenCodeAgentDriver({
      binaryPath: 'opencode',
      requireOsContainment: true,
      spawnContainedImpl: (argv, opts) => {
        capturedOpts.push({
          extraRoBinds: opts.extraRoBinds,
          extraRwBinds: opts.extraRwBinds,
          readOnlyCwd: opts.readOnlyCwd,
        });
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
    expect(capturedOpts[0]!.readOnlyCwd).toBeUndefined();
    expect(capturedOpts[0]!.extraRwBinds).toContain('/workspace/rw-repo');
    expect(capturedOpts[0]!.extraRwBinds).not.toContain('/workspace/ro-repo');
    expect(capturedOpts[0]!.extraRoBinds).toContain('/workspace/ro-repo');
    await session.stop();

    for (const opts of [
      { sessionId: 'gv_oc_ro_plan', cwd: '/workspace/primary', permissionMode: 'plan' as const },
      { sessionId: 'gv_oc_ro_nonowner', cwd: '/workspace/primary', turnInputParty: { party: 'other' as const, who: 'peer' } },
      { sessionId: 'gv_oc_ro_cwd', cwd: '/workspace/ro-repo', readOnlyWorkspaceRoots: ['/workspace/ro-repo'] },
    ]) {
      const prevLen = capturedOpts.length;
      const s = await driver.startSession(opts);
      expect(capturedOpts.length).toBe(prevLen + 1);
      expect(capturedOpts[prevLen]!.readOnlyCwd).toBe(true);
      await s.stop();
    }
  });
});
