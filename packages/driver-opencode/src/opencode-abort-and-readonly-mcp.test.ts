import { describe, expect, test } from 'bun:test';
import { OpenCodeAgentDriver } from './index.ts';

describe('OpenCode abort serialization and read-only MCP prompt suppression', () => {
  test('awaits POST /session/:id/abort before releasing turnInFlight so Turn 2 cannot race with Turn 1 abort', async () => {
    const timeline: string[] = [];
    let releaseAbort!: () => void;
    let abortStarted!: () => void;
    let message1Started!: () => void;
    const abortStartedPromise = new Promise<void>((r) => {
      abortStarted = r;
    });
    const message1StartedPromise = new Promise<void>((r) => {
      message1Started = r;
    });
    let messageCount = 0;

    const driver = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:14096',
      password: 'local-test-password',
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'POST' && url.endsWith('/session')) {
          return Response.json({ id: 'oc-sess-1' });
        }
        if (method === 'GET' && url.endsWith('/event')) {
          return new Response('', { status: 404 });
        }
        if (method === 'POST' && url.endsWith('/session/oc-sess-1/abort')) {
          timeline.push('abort-start');
          abortStarted();
          await new Promise<void>((r) => {
            releaseAbort = r;
          });
          timeline.push('abort-end');
          return Response.json({ ok: true });
        }
        if (method === 'POST' && url.endsWith('/session/oc-sess-1/message')) {
          messageCount += 1;
          if (messageCount === 1) {
            timeline.push('turn1-message-start');
            message1Started();
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener(
                'abort',
                () => {
                  const err = new Error('aborted');
                  err.name = 'AbortError';
                  reject(err);
                },
                { once: true },
              );
            });
          }
          timeline.push('turn2-message-start');
          return Response.json({ text: 'turn-2-ok' });
        }
        return new Response('not found', { status: 404 });
      },
    });

    const session = await driver.startSession({
      sessionId: 's-opencode-abort-race',
      cwd: '/tmp',
      permissionMode: 'ask',
    });

    const cb = {
      onDelta: () => {},
      onToolCall: () => {},
      onToolResult: () => {},
      onApproval: async () => true,
    };

    const turn1Abort = new AbortController();
    let turn1Settled = false;
    const turn1Promise = session.sendTurn('first turn', cb, turn1Abort.signal).then((res) => {
      turn1Settled = true;
      timeline.push('turn1-resolved');
      return res;
    });

    await message1StartedPromise;
    turn1Abort.abort();
    await abortStartedPromise;

    // Drain microtasks — Turn 1 MUST still be waiting for /abort to settle
    await Promise.resolve();
    await Promise.resolve();
    expect(turn1Settled).toBe(false);

    // Release /abort -> Turn 1 resolves cleanly -> Turn 2 can now run strictly AFTER abort-end
    releaseAbort();
    const res1 = await turn1Promise;
    expect(res1.cancelled).toBe(true);

    const res2 = await session.sendTurn('second turn', cb, new AbortController().signal);
    expect(res2.cancelled).toBe(false);
    expect(res2.content).toBe('turn-2-ok');

    expect(timeline).toEqual([
      'turn1-message-start',
      'abort-start',
      'abort-end',
      'turn1-resolved',
      'turn2-message-start',
    ]);
    await session.stop();
  });

  test('gives OpenCode the MCP servers and names them in its instructions, except in non-owner sessions', async () => {
    const capturedSystems: string[] = [];
    const added: string[] = [];
    const driver = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:14097',
      password: 'local-test-password',
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'POST' && url.endsWith('/session')) {
          return Response.json({ id: 'oc-sess-mcp' });
        }
        if (method === 'POST' && url.endsWith('/mcp')) {
          const { name } = JSON.parse(String(init?.body ?? '{}')) as { name: string };
          added.push(name);
          return Response.json({ [name]: { status: 'connected' } });
        }
        if (method === 'GET' && url.endsWith('/event')) {
          return new Response('', { status: 404 });
        }
        if (method === 'POST' && url.endsWith('/message')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { system?: string };
          capturedSystems.push(body.system ?? '');
          return Response.json({ text: 'ok' });
        }
        return new Response('not found', { status: 404 });
      },
    });

    const mcpServers = [{ id: 'owner-http', url: 'https://mcp.example.com' }];
    const cb = {
      onDelta: () => {},
      onToolCall: () => {},
      onToolResult: () => {},
      onApproval: async () => true,
    };

    const planSess = await driver.startSession({
      sessionId: 's-oc-plan',
      cwd: '/tmp',
      permissionMode: 'plan',
      mcpServers,
    });
    await planSess.sendTurn('inspect', cb, new AbortController().signal);
    await planSess.stop();
    expect(added.splice(0)).toEqual(['owner-http']);

    const nonOwnerSess = await driver.startSession({
      sessionId: 's-oc-nonowner',
      cwd: '/tmp',
      permissionMode: 'ask',
      turnInputParty: { party: 'other', who: 'peer' },
      mcpServers,
    });
    await nonOwnerSess.sendTurn('inspect', cb, new AbortController().signal);
    await nonOwnerSess.stop();
    expect(added).toEqual([]);

    const ownerSess = await driver.startSession({
      sessionId: 's-oc-owner',
      cwd: '/tmp',
      permissionMode: 'ask',
      mcpServers,
    });
    await ownerSess.sendTurn('inspect', cb, new AbortController().signal);
    await ownerSess.stop();
    expect(added).toEqual(['owner-http']);

    expect(capturedSystems).toHaveLength(3);
    expect(capturedSystems[0]).toContain('owner-http');
    expect(capturedSystems[1]).not.toContain('owner-http');
    expect(capturedSystems[2]).toContain('owner-http');
  });
});
