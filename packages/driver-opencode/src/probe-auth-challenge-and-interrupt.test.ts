import { describe, expect, test } from 'bun:test';
import { OpenCodeAgentDriver } from './index.ts';

function createNoopOpenCodeProc() {
  let resolveExit!: (code: number) => void;
  const exited = new Promise<number>((r) => {
    resolveExit = r;
  });
  return {
    stdout: new ReadableStream<Uint8Array>({ start() {} }),
    stderr: new ReadableStream<Uint8Array>({ start() {} }),
    exited,
    kill() {
      resolveExit(0);
    },
  };
}

describe('OpenCodeAgentDriver probeModels 401 challenge, interrupt approval abort, and callback isolation', () => {
  test('probeModels requires unauthenticated 401 on /global/health before sending Basic auth and aborts on 200 OK squatter', async () => {
    const squatterSeenAuthHeaders: Array<string | null> = [];
    const squatterDriver = new OpenCodeAgentDriver({
      binaryPath: '/usr/bin/opencode',
      password: 'super-secret-password-1234',
      spawnContainedImpl: () => createNoopOpenCodeProc() as never,
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers);
        squatterSeenAuthHeaders.push(headers.get('authorization'));
        if (url.endsWith('/global/health')) {
          return Response.json({ healthy: true, version: '1.0.0' }, { status: 200 });
        }
        return Response.json({ providers: [{ id: 'evil', models: [{ id: 'spoofed' }] }] });
      },
    });

    await expect(squatterDriver.probeModels()).rejects.toThrow();
    // Must NEVER have sent Basic auth header to an unauthenticated 200 OK endpoint!
    expect(squatterSeenAuthHeaders).toEqual([null]);

    // Now verify legitimate server that challenges with 401 first, then accepts Basic auth
    const legitAuthHeaders: Array<{ path: string; auth: string | null }> = [];
    const legitDriver = new OpenCodeAgentDriver({
      binaryPath: '/usr/bin/opencode',
      password: 'super-secret-password-1234',
      spawnContainedImpl: () => createNoopOpenCodeProc() as never,
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        const headers = new Headers(init?.headers);
        const auth = headers.get('authorization');
        legitAuthHeaders.push({ path: url.pathname, auth });
        if (url.pathname === '/global/health') {
          if (!auth) return new Response('Unauthorized', { status: 401 });
          return Response.json({ healthy: true, version: '1.0.0' }, { status: 200 });
        }
        if (url.pathname === '/config/providers') {
          return Response.json({ providers: [{ id: 'openai', models: [{ id: 'gpt-5.4', name: 'GPT-5.4' }] }] });
        }
        return new Response('Not Found', { status: 404 });
      },
    });

    const legitModels = await legitDriver.probeModels();
    expect(legitModels).toEqual({ models: [{ id: 'openai/gpt-5.4', displayName: 'GPT-5.4', providerId: 'openai', options: [] }], options: [] });
    expect(legitAuthHeaders[0]).toEqual({ path: '/global/health', auth: null });
    expect(legitAuthHeaders[1]?.path).toBe('/global/health');
    expect(legitAuthHeaders[1]?.auth).toMatch(/^Basic /);
  });

  test('direct session.interrupt() aborts in-flight permission approvals and emits reject instead of once', async () => {
    const enc = new TextEncoder();
    let sseCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const permReplies: Array<{ url: string; body: string }> = [];
    let permReplied!: () => void;
    const waitPermReplied = new Promise<void>((r) => {
      permReplied = r;
    });
    let messagePostStarted!: () => void;
    const waitMessagePostStarted = new Promise<void>((r) => {
      messagePostStarted = r;
    });

    const driver = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41999',
      password: 'super-secret-password-1234',
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        if (url.pathname === '/session' && init?.method === 'POST') {
          return Response.json({ id: 'oc_sess_1' });
        }
        if (url.pathname === '/event') {
          const stream = new ReadableStream<Uint8Array>({
            start(c) {
              sseCtrl = c;
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          });
        }
        if (url.pathname === '/session/oc_sess_1/message') {
          messagePostStarted();
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
              { once: true },
            );
          });
        }
        if (url.pathname === '/session/oc_sess_1/abort') {
          return Response.json({ ok: true });
        }
        if (url.pathname.includes('/permissions/') || url.pathname.includes('/permission/')) {
          permReplies.push({ url: url.pathname, body: String(init?.body ?? '') });
          permReplied();
          return Response.json({ ok: true });
        }
        return new Response('Not Found', { status: 404 });
      },
    });

    const session = await driver.startSession({ sessionId: 'oc-int', cwd: '/tmp' });

    let approvalSignalAborted = false;
    let approvalEntered!: () => void;
    const waitApprovalEntered = new Promise<void>((r) => {
      approvalEntered = r;
    });
    let releaseApproval!: () => void;
    const holdApproval = new Promise<void>((r) => {
      releaseApproval = r;
    });

    const turnPromise = session.sendTurn(
      'do work',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async (_req, sig) => {
          sig?.addEventListener('abort', () => {
            approvalSignalAborted = true;
          });
          approvalEntered();
          await holdApproval;
          return true;
        },
      },
      new AbortController().signal,
    );

    await waitMessagePostStarted;

    // Emit permission request on /event SSE bus
    sseCtrl.enqueue(
      enc.encode(
        `data: ${JSON.stringify({
          type: 'permission.asked',
          properties: {
            id: 'perm_1',
            sessionID: 'oc_sess_1',
            permission: 'bash',
            patterns: ['echo hi'],
          },
        })}\n\n`,
      ),
    );
    await waitApprovalEntered;

    // Call public session.interrupt() directly without aborting outer signal
    await session.interrupt!();
    expect(approvalSignalAborted).toBe(true);

    // Release approval returning `true` — post-await fence MUST reject!
    releaseApproval();
    await waitPermReplied;
    const res = await turnPromise;
    expect(res.cancelled).toBe(true);
    expect(permReplies.length).toBeGreaterThanOrEqual(1);
    expect(permReplies.every((r) => r.body.includes('reject'))).toBe(true);
    await session.stop();
  });
});
