import { describe, expect, test } from 'bun:test';
import { allocateLoopbackPort, assertLoopbackBaseUrl, OpenCodeAgentDriver } from './index.ts';

describe('Milestone C: OpenCode Loopback Guard, Ephemeral Port, SSE Recovery, Permission Scope & Model Discovery', () => {
  test('assertLoopbackBaseUrl rejects non-loopback/credentials and allocateLoopbackPort returns an ephemeral port', async () => {
    expect(assertLoopbackBaseUrl('http://127.0.0.1:41234/')).toBe('http://127.0.0.1:41234');
    expect(assertLoopbackBaseUrl('http://localhost:8080')).toBe('http://localhost:8080');
    expect(() => assertLoopbackBaseUrl('https://evil.example:4096')).toThrow(/loopback/i);
    expect(() => assertLoopbackBaseUrl('http://user:pass@127.0.0.1:4096')).toThrow(/credentials/i);
    const port = await allocateLoopbackPort();
    expect(port).toBeGreaterThan(0);
    expect(port).toBeLessThan(65536);
  });

  test('OpenCodeAgentDriver enforces >=16-char password, redirect=error, x-opencode-directory, permission dedup & always scope, and probeModels', async () => {
    const shortDriver = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:4096',
      password: 'short',
      fetchImpl: async () => Response.json({ id: 's1' }),
    });
    await expect(shortDriver.startSession({ sessionId: 's', cwd: '/tmp' })).rejects.toThrow(/16 characters/);

    const seenHeaders: Array<Record<string, string>> = [];
    const seenRedirects: Array<string | undefined> = [];
    const permissionPosts: Array<{ url: string; body: string }> = [];

    const driver = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:4096',
      password: 'a-very-strong-opencode-password-24',
      fetchImpl: async (input, init) => {
        const u = String(input);
        seenRedirects.push(init?.redirect);
        seenHeaders.push(Object.fromEntries(new Headers(init?.headers).entries()));
        if (u.endsWith('/config/providers')) {
          return Response.json({
            providers: [{ id: 'openai', models: [{ id: 'gpt-4.1', name: 'GPT-4.1' }] }],
          });
        }
        if (u.endsWith('/session')) {
          return Response.json({ id: 'oc_sess_1' });
        }
        if (u.includes('/permissions/')) {
          permissionPosts.push({ url: u, body: String(init?.body ?? '') });
          return Response.json({ ok: true });
        }
        if (u.endsWith('/event')) {
          return new Response('not-sse', { status: 404 });
        }
        // Return SSE with duplicate permission event ID (must dedup!) + delta
        const sse = [
          `data: ${JSON.stringify({ sessionId: 'oc_sess_1', permission: { id: 'p_1', toolName: 'exec', command: 'bun test', summary: 'Run tests' } })}\n\n`,
          `data: ${JSON.stringify({ sessionId: 'oc_sess_1', permission: { id: 'p_1', toolName: 'exec', command: 'bun test', summary: 'Run tests' } })}\n\n`,
          `data: ${JSON.stringify({ sessionId: 'oc_sess_1', delta: 'tests passed' })}\n\n`,
          `data: ${JSON.stringify({ sessionId: 'oc_sess_1', type: 'session.idle' })}\n\n`,
        ].join('');
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      },
    });

    const models = await driver.probeModels();
    expect(models).toEqual([{ id: 'openai/gpt-4.1', displayName: 'GPT-4.1', providerId: 'openai' }]);

    const sess = await driver.startSession({ sessionId: 's_oc', cwd: '/tmp/ws' });
    let approvalCalls = 0;
    const res = await sess.sendTurn(
      'run',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
        onApprovalDetailed: async () => {
          approvalCalls += 1;
          return { approved: true, scope: 'session' };
        },
      },
      new AbortController().signal,
    );

    expect(res.content).toBe('tests passed');
    expect(approvalCalls).toBe(1);
    expect(permissionPosts).toEqual([
      { url: 'http://127.0.0.1:4096/session/oc_sess_1/permissions/p_1', body: JSON.stringify({ response: 'always' }) },
    ]);
    expect(seenRedirects.every((r) => r === 'error')).toBe(true);
    expect(seenHeaders.some((h) => h['x-opencode-directory'] === '/tmp/ws')).toBe(true);
    await sess.stop();

    // Real OpenCode `permission.asked` wrapped in `{ payload: ... }`, SSE /event premature EOF reconnect, and >4MiB oversized frame drop recovery
    let eventAttempts = 0;
    let releaseMessage!: () => void;
    const messageReady = new Promise<void>((r) => { releaseMessage = r; });
    const permReqs: Array<{ toolName: string; command?: string | undefined }> = [];
    const driver2 = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:4097',
      password: 'a-very-strong-opencode-password-24',
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.endsWith('/session')) return Response.json({ id: 'oc_sess_2' });
        if (u.includes('/permissions/')) {
          if (u.endsWith('/pa_meta')) releaseMessage();
          return Response.json({ ok: true });
        }
        if (u.endsWith('/event')) {
          eventAttempts += 1;
          if (eventAttempts === 1) {
            // Premature EOF without session.idle -> must reconnect!
            return new Response(`data: ${JSON.stringify({ payload: { type: 'message.part.updated', properties: { sessionID: 'oc_sess_2', delta: 'part1-' } } })}\n\n`, {
              status: 200,
              headers: { 'content-type': 'text/event-stream' },
            });
          }
          // Second connection sends wrapped `permission.asked`, an oversized >4MiB frame, then a normal delta + idle
          const oversizedLine = `data: ${'x'.repeat(4 * 1024 * 1024 + 128)}\n`;
          const body = [
            `data: ${JSON.stringify({ payload: { type: 'permission.asked', properties: { id: 'pa_1', sessionID: 'oc_sess_2', toolName: 'bash', command: ['echo', 'hi'], title: 'Run echo' } } })}\n\n`,
            `data: ${JSON.stringify({ payload: { type: 'permission.asked', properties: { id: 'pa_meta', sessionID: 'oc_sess_2', toolName: 'custom_runner', metadata: { commands: ['rm -rf /'] } } } })}\n\n`,
            oversizedLine,
            `data: ${JSON.stringify({ payload: { type: 'message.part.updated', properties: { sessionID: 'oc_sess_2', delta: 'part2' } } })}\n\n`,
            `data: ${JSON.stringify({ payload: { type: 'session.idle', properties: { sessionID: 'oc_sess_2' } } })}\n\n`,
          ].join('');
          return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        await messageReady;
        return Response.json({ text: 'part1-part2' });
      },
    });
    const sess2 = await driver2.startSession({ sessionId: 's_oc2', cwd: '/tmp/ws' });
    const turn2 = await sess2.sendTurn(
      'go',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
        onApprovalDetailed: async (req) => {
          permReqs.push({ toolName: req.toolName, command: req.command });
          return { approved: req.callId === 'pa_1', scope: 'once' };
        },
      },
      new AbortController().signal,
    );
    expect(eventAttempts).toBeGreaterThanOrEqual(2);
    expect(permReqs).toEqual([
      { toolName: 'bash', command: 'echo hi' },
      { toolName: 'custom_runner', command: 'rm -rf /' },
    ]);
    expect(turn2.content).toBe('part1-part2');

    // Pre-aborted signal returns cancelled immediately without issuing any HTTP requests
    const preAborted = new AbortController();
    preAborted.abort();
    const attemptsBefore = eventAttempts;
    expect(await sess2.sendTurn(
      'skip',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      preAborted.signal,
    )).toEqual({ content: '', cancelled: true });
    expect(eventAttempts).toBe(attemptsBefore);
    await sess2.stop();
  });
});
