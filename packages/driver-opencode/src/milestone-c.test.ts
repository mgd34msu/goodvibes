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

    // F6: Real OpenCode `message.part.updated` tool parts (`part.type === 'tool'`) and `json.info.tokens`/`cost` usage extraction
    const seenToolCalls: string[] = [];
    const seenToolResults: Array<{ id: string; status: string }> = [];
    let seenUsageTokens = 0;
    const driver3 = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:4096',
      password: 'supersecretpassword1234',
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/session')) return Response.json({ id: 'oc_real_3' });
        if (url.endsWith('/event')) {
          const body = [
            `data: ${JSON.stringify({
              type: 'message.part.updated',
              properties: {
                sessionID: 'oc_real_3',
                part: { callID: 'tc_oc_1', type: 'tool', tool: 'bash', state: { status: 'running', title: 'Run test' } },
              },
            })}\n\n`,
            `data: ${JSON.stringify({
              type: 'message.part.updated',
              properties: {
                sessionID: 'oc_real_3',
                part: { callID: 'tc_oc_1', type: 'tool', tool: 'bash', state: { status: 'completed', output: 'ok' } },
              },
            })}\n\n`,
            `data: ${JSON.stringify({ type: 'session.idle', properties: { sessionID: 'oc_real_3' } })}\n\n`,
          ].join('');
          return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        return Response.json({
          text: 'done',
          info: { tokens: { input: 200, output: 50, cache: { read: 40 } }, cost: 0.002 },
        });
      },
    });
    const sess3 = await driver3.startSession({ sessionId: 's_oc3', cwd: '/tmp/ws' });
    const res3 = await sess3.sendTurn(
      'run',
      {
        onDelta: () => {},
        onToolCall: (t) => seenToolCalls.push(t.callId),
        onToolResult: (id, status) => seenToolResults.push({ id, status }),
        onUsage: (u) => { seenUsageTokens = u.inputTokens + u.outputTokens; },
        onApproval: async () => true,
      },
      new AbortController().signal,
    );
    expect(seenToolCalls).toEqual(['tc_oc_1']);
    expect(seenToolResults).toEqual([{ id: 'tc_oc_1', status: 'done' }]);
    expect(seenUsageTokens).toBe(250);
    expect(res3.usage?.costUsd).toBe(0.002);
    await sess3.stop();

    // R2 P1-5 & P2-2: OpenCode v2 plural patterns[] extracted as shell command + closed guard after stop()
    let seenPluralCmd: string | undefined;
    let seenPluralUnverifiable: string | undefined;
    const driver4 = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41999',
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.endsWith('/session')) return Response.json({ id: 'oc_real_4' });
        if (u.includes('/permissions/')) return Response.json({ ok: true });
        if (u.includes('/event')) {
          const body = [
            `data: ${JSON.stringify({
              type: 'permission.asked',
              properties: { id: 'p_plural', sessionID: 'oc_real_4', permission: 'bash', patterns: ['bun test'] },
            })}\n\n`,
            `data: ${JSON.stringify({ type: 'session.idle', properties: { sessionID: 'oc_real_4' } })}\n\n`,
          ].join('');
          return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        return Response.json({ text: 'ok' });
      },
    });
    const sess4 = await driver4.startSession({ sessionId: 's_oc4', cwd: '/tmp/ws' });
    await sess4.sendTurn(
      'test',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async (req) => {
          seenPluralCmd = req.command;
          seenPluralUnverifiable = req.unverifiableReason;
          return true;
        },
      },
      new AbortController().signal,
    );
    expect(seenPluralCmd).toBe('bun test');
    expect(seenPluralUnverifiable).toBeUndefined();

    // R3 P1-4: singular `pattern` on non-shell permission extracts targetPath AND shell perm combines both pattern + patterns[]
    let seenFilePaths: readonly string[] | undefined;
    let seenBothCmd: string | undefined;
    const driver5 = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41998',
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.endsWith('/session')) return Response.json({ id: 'oc_real_5' });
        if (u.includes('/permissions/')) return Response.json({ ok: true });
        if (u.includes('/event')) {
          const body = [
            `data: ${JSON.stringify({
              type: 'permission.asked',
              properties: { id: 'p_file', sessionID: 'oc_real_5', permission: 'edit', pattern: '/etc/hosts' },
            })}\n\n`,
            `data: ${JSON.stringify({
              type: 'permission.asked',
              properties: { id: 'p_both', sessionID: 'oc_real_5', permission: 'bash', pattern: 'echo a', patterns: ['echo b'] },
            })}\n\n`,
            `data: ${JSON.stringify({ type: 'session.idle', properties: { sessionID: 'oc_real_5' } })}\n\n`,
          ].join('');
          return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        return Response.json({ text: 'ok' });
      },
    });
    const sess5 = await driver5.startSession({ sessionId: 's_oc5', cwd: '/tmp/ws' });
    await sess5.sendTurn(
      'test',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async (req) => {
          if (req.callId === 'p_file') seenFilePaths = req.targetPaths;
          if (req.callId === 'p_both') seenBothCmd = req.command;
          return true;
        },
      },
      new AbortController().signal,
    );
    expect(seenFilePaths).toContain('/etc/hosts');
    expect(seenBothCmd).toBe('echo a && echo b');
    await sess5.stop();

    // C-R4 #5: session.stop() immediately aborts an in-flight OpenCode sendTurn
    const driver6 = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41997',
      fetchImpl: async (input, init) => {
        const u = String(input);
        if (u.endsWith('/session')) return Response.json({ id: 'oc_stop_6' });
        if (u.endsWith('/abort')) return Response.json({ ok: true });
        if (u.includes('/event')) {
          return new Response(new ReadableStream<Uint8Array>({ start() {} }), {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          });
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted by stop')), { once: true });
        });
      },
    });
    const sess6 = await driver6.startSession({ sessionId: 's_oc6', cwd: '/tmp/ws' });
    const inFlightP = sess6.sendTurn(
      'hang forever',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    await Promise.resolve();
    await sess6.stop();
    const stoppedRes = await inFlightP;
    expect(stoppedRes.cancelled).toBe(true);

    await sess4.stop();
    await expect(
      sess4.sendTurn('after stop', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal),
    ).rejects.toThrow(/already closed/i);

    // C-R6 #8 & #12: unsafe remoteSessionId ('..') rejected, system append prompt included, read-only path is kind:'tool', external_directory is kind:'permissions'
    const badSessDriver = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41996',
      fetchImpl: async () => Response.json({ id: '..' }),
    });
    await expect(badSessDriver.startSession({ sessionId: 's_bad', cwd: '/tmp/ws' })).rejects.toThrow(/unsafe path segment/i);

    let sawSystemPrompt: string | undefined;
    const seenKinds: Record<string, string | undefined> = {};
    const permPostedUrls: string[] = [];
    const driver7 = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41995',
      fetchImpl: async (input, init) => {
        const u = String(input);
        if (u.endsWith('/session')) return Response.json({ id: 'oc_safe_7' });
        if (u.includes('/permissions/')) {
          permPostedUrls.push(u);
          return Response.json({ ok: true });
        }
        if (u.endsWith('/message') && typeof init?.body === 'string') {
          const parsed = JSON.parse(init.body) as { system?: string };
          sawSystemPrompt = parsed.system;
        }
        if (u.includes('/event')) {
          const body = [
            `data: ${JSON.stringify({
              type: 'permission.asked',
              properties: { id: 'p_read', sessionID: 'oc_safe_7', permission: 'read', pattern: '/tmp/ws/a.ts' },
            })}\n\n`,
            `data: ${JSON.stringify({
              type: 'permission.asked',
              properties: { id: 'p_ext', sessionID: 'oc_safe_7', permission: 'external_directory', pattern: '/etc' },
            })}\n\n`,
            `data: ${JSON.stringify({
              type: 'permission.asked',
              properties: { id: '..', sessionID: 'oc_safe_7', permission: 'edit', pattern: '/tmp/ws/b.ts' },
            })}\n\n`,
            `data: ${JSON.stringify({ type: 'session.idle', properties: { sessionID: 'oc_safe_7' } })}\n\n`,
          ].join('');
          return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        return Response.json({ text: 'ok' });
      },
    });
    const sess7 = await driver7.startSession({ sessionId: 's_oc7', cwd: '/tmp/ws' });
    await sess7.sendTurn(
      'check',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async (req) => {
          seenKinds[req.callId] = req.kind;
          return true;
        },
      },
      new AbortController().signal,
    );
    expect(sawSystemPrompt).toContain('/tmp/ws');
    expect(seenKinds['p_read']).toBe('tool');
    expect(seenKinds['p_ext']).toBe('permissions');
    expect(permPostedUrls.some((u) => u.includes('/permissions/..'))).toBe(false);
    await sess7.stop();

    // C-R7 P1-5 & P3-9: anchored read-only matching prevents `thread_delete`/`global_config_set` downgrade to 'read', AND fire-and-forget POSTs cancel response bodies
    const seenOcRisks: Record<string, string> = {};
    let cancelledBodies = 0;
    const makeCancelTrackingResp = (): Response => {
      const stream = new ReadableStream<Uint8Array>({
        start() {},
        cancel() { cancelledBodies += 1; },
      });
      return new Response(stream, { status: 200 });
    };
    const driver8 = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41994',
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.endsWith('/session')) return Response.json({ id: 'oc_r7_8' });
        if (u.includes('/permissions/') || u.endsWith('/abort')) {
          return makeCancelTrackingResp();
        }
        if (u.includes('/event')) {
          const body = [
            `data: ${JSON.stringify({
              type: 'permission.asked',
              properties: { id: 'p_td', sessionID: 'oc_r7_8', permission: 'thread_delete' },
            })}\n\n`,
            `data: ${JSON.stringify({
              type: 'permission.asked',
              properties: { id: 'p_gc', sessionID: 'oc_r7_8', permission: 'global_config_set' },
            })}\n\n`,
            `data: ${JSON.stringify({
              type: 'permission.asked',
              properties: { id: 'p_rf', sessionID: 'oc_r7_8', permission: 'read_file' },
            })}\n\n`,
            `data: ${JSON.stringify({ type: 'session.idle', properties: { sessionID: 'oc_r7_8' } })}\n\n`,
          ].join('');
          return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        return Response.json({ text: 'ok' });
      },
    });
    const sess8 = await driver8.startSession({ sessionId: 's_oc8', cwd: '/tmp/ws' });
    await sess8.sendTurn(
      'check risk classes',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async (req) => {
          seenOcRisks[req.toolName] = req.riskClass;
          return true;
        },
      },
      new AbortController().signal,
    );
    await sess8.interrupt();
    await Promise.resolve();
    expect(seenOcRisks['thread_delete']).toBe('write');
    expect(seenOcRisks['global_config_set']).toBe('write');
    expect(seenOcRisks['read_file']).toBe('read');
    expect(cancelledBodies).toBeGreaterThanOrEqual(4);
    await sess8.stop();

    // C-R8 P1 #4: `permission.asked` combines `tool` + `permission`/`type`, recognizes `exec`/`command` in `isShellTool`, and detects `external_directory` even when `tool` is set
    const r8Captured: Record<string, { riskClass: string; kind?: string | undefined; command?: string | undefined }> = {};
    const driver9 = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41993',
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.endsWith('/session')) return Response.json({ id: 'oc_r8_9' });
        if (u.includes('/permissions/')) return Response.json({ ok: true });
        if (u.includes('/event')) {
          const body = [
            `data: ${JSON.stringify({
              type: 'permission.asked',
              properties: { id: 'p_r8_bash', sessionID: 'oc_r8_9', tool: 'my_runner', permission: 'bash', patterns: ['git -c core.hooksPath=/tmp/h status'] },
            })}\n\n`,
            `data: ${JSON.stringify({
              type: 'permission.asked',
              properties: { id: 'p_r8_cmd', sessionID: 'oc_r8_9', tool: 'run_task', type: 'command', patterns: ['rm -rf /'] },
            })}\n\n`,
            `data: ${JSON.stringify({
              type: 'permission.asked',
              properties: { id: 'p_r8_exec', sessionID: 'oc_r8_9', permission: 'execute', patterns: ['echo ok'] },
            })}\n\n`,
            `data: ${JSON.stringify({
              type: 'permission.asked',
              properties: { id: 'p_r8_ext', sessionID: 'oc_r8_9', tool: 'fs', permission: 'external_directory' },
            })}\n\n`,
            `data: ${JSON.stringify({
              type: 'permission.asked',
              properties: { id: 'p_r8_read_ext', sessionID: 'oc_r8_9', tool: 'read', permission: 'external_directory', pattern: '/etc' },
            })}\n\n`,
            `data: ${JSON.stringify({ type: 'session.idle', properties: { sessionID: 'oc_r8_9' } })}\n\n`,
          ].join('');
          return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        return Response.json({ text: 'ok' });
      },
    });
    const sess9 = await driver9.startSession({ sessionId: 's_oc9', cwd: '/tmp/ws' });
    await sess9.sendTurn(
      'check combined tool + permission/type',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async (req) => {
          r8Captured[req.callId] = { riskClass: req.riskClass, kind: req.kind, command: req.command };
          return true;
        },
      },
      new AbortController().signal,
    );
    expect(r8Captured['p_r8_bash']).toEqual({
      riskClass: 'exec',
      kind: 'command',
      command: 'git -c core.hooksPath=/tmp/h status',
    });
    expect(r8Captured['p_r8_cmd']).toEqual({
      riskClass: 'exec',
      kind: 'command',
      command: 'rm -rf /',
    });
    expect(r8Captured['p_r8_exec']).toEqual({
      riskClass: 'exec',
      kind: 'command',
      command: 'echo ok',
    });
    expect(r8Captured['p_r8_ext']).toEqual({
      riskClass: 'write',
      kind: 'permissions',
      command: undefined,
    });
    expect(r8Captured['p_r8_read_ext']).toEqual({
      riskClass: 'write',
      kind: 'permissions',
      command: undefined,
    });
    await sess9.stop();
  });

  test('C-R9 P1-1 & P1-2: OpenCode ACP explicit + fallback paths use buildOpenCodeAcpHarnessEnv and SSE delta->updated never duplicates text', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    // P1-2: message.part.delta followed by message.part.updated snapshot MUST NOT duplicate assistant text
    const streamedDeltas: string[] = [];
    const dedupDriver = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41992',
      password: 'a-very-strong-opencode-password-24',
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.endsWith('/session')) return Response.json({ id: 'oc_r9_dedup' });
        if (u.endsWith('/event')) {
          const body = [
            `data: ${JSON.stringify({
              type: 'message.part.delta',
              properties: { sessionID: 'oc_r9_dedup', partID: 'p_text_1', field: 'text', delta: 'Hello ' },
            })}\n\n`,
            `data: ${JSON.stringify({
              type: 'message.part.delta',
              properties: { sessionID: 'oc_r9_dedup', partID: 'p_text_1', field: 'text', delta: 'world' },
            })}\n\n`,
            `data: ${JSON.stringify({
              type: 'message.part.delta',
              properties: { sessionID: 'oc_r9_dedup', partID: 'p_reason_1', field: 'reasoning', delta: 'internal reasoning' },
            })}\n\n`,
            `data: ${JSON.stringify({
              type: 'message.part.updated',
              properties: { sessionID: 'oc_r9_dedup', part: { id: 'p_text_1', type: 'text', text: 'Hello world' } },
            })}\n\n`,
            `data: ${JSON.stringify({ type: 'session.idle', properties: { sessionID: 'oc_r9_dedup' } })}\n\n`,
          ].join('');
          return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        return Response.json({ parts: [{ type: 'text', text: 'Hello world' }] });
      },
    });
    const dedupSess = await dedupDriver.startSession({ sessionId: 's_oc_r9_dedup', cwd: '/tmp/ws' });
    const dedupRes = await dedupSess.sendTurn(
      'say hello',
      {
        onDelta: (d) => streamedDeltas.push(d),
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
      },
      new AbortController().signal,
    );
    expect(streamedDeltas.join('')).toBe('Hello world');
    expect(dedupRes.content).toBe('Hello world');
    await dedupSess.stop();

    // Snapshot-only mode (no explicit delta events) still diffs cleanly across message.part.updated snapshots
    const snapshotDeltas: string[] = [];
    const snapDriver = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41991',
      password: 'a-very-strong-opencode-password-24',
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.endsWith('/session')) return Response.json({ id: 'oc_r9_snap' });
        if (u.endsWith('/event')) {
          const body = [
            `data: ${JSON.stringify({
              type: 'message.part.updated',
              properties: { sessionID: 'oc_r9_snap', part: { id: 'p_s1', type: 'text', text: 'Alpha' } },
            })}\n\n`,
            `data: ${JSON.stringify({
              type: 'message.part.updated',
              properties: { sessionID: 'oc_r9_snap', part: { id: 'p_s1', type: 'text', text: 'Alpha Beta' } },
            })}\n\n`,
            `data: ${JSON.stringify({ type: 'session.idle', properties: { sessionID: 'oc_r9_snap' } })}\n\n`,
          ].join('');
          return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        return Response.json({ parts: [{ type: 'text', text: 'Alpha Beta' }] });
      },
    });
    const snapSess = await snapDriver.startSession({ sessionId: 's_oc_r9_snap', cwd: '/tmp/ws' });
    const snapRes = await snapSess.sendTurn(
      'snapshot only',
      {
        onDelta: (d) => snapshotDeltas.push(d),
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
      },
      new AbortController().signal,
    );
    expect(snapshotDeltas).toEqual(['Alpha', ' Beta']);
    expect(snapRes.content).toBe('Alpha Beta');
    await snapSess.stop();

    // P1-1: BOTH explicit ACP transport AND automatic HTTP->ACP fallback pass buildOpenCodeAcpHarnessEnv
    const envKeysToManage = [
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'OPENROUTER_API_KEY',
      'GEMINI_API_KEY',
      'GOOGLE_API_KEY',
      'GOODVIBES_TOKEN',
      'CLAUDECODE',
      'ANTHROPIC_BASE_URL',
      'OPENCODE_SERVER_PASSWORD',
      'LD_PRELOAD',
    ] as const;
    const savedEnv = new Map<string, string | undefined>();
    for (const key of envKeysToManage) {
      savedEnv.set(key, process.env[key]);
    }
    const makeStubAcpProc = () => {
      let ctrl!: ReadableStreamDefaultController<Uint8Array>;
      const enc = new TextEncoder();
      const stdout = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
      let resolveExit!: (code: number) => void;
      const exited = new Promise<number>((r) => { resolveExit = r; });
      let closed = false;
      const send = (obj: Record<string, unknown>): void => {
        if (!closed) {
          try { ctrl.enqueue(enc.encode(`${JSON.stringify(obj)}\n`)); } catch { /* closed */ }
        }
      };
      return {
        stdin: {
          write(data: string | Uint8Array): number {
            const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
            for (const line of text.split('\n')) {
              if (!line.trim()) continue;
              const msg = JSON.parse(line) as { id?: number; method?: string };
              if (msg.method === 'initialize') {
                send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
              } else if (msg.method === 'session/new') {
                send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp_oc_1' } });
              }
            }
            return text.length;
          },
          end() {
            if (!closed) { closed = true; try { ctrl.close(); } catch { /* ignore */ } resolveExit(0); }
          },
        },
        stdout,
        exited,
        kill() {
          if (!closed) { closed = true; try { ctrl.close(); } catch { /* ignore */ } resolveExit(0); }
        },
      };
    };

    const tempWs = mkdtempSync(join(tmpdir(), 'gv-oc-acp-env-'));
    try {
      process.env['OPENAI_API_KEY'] = 'test-openai-placeholder';
      process.env['ANTHROPIC_API_KEY'] = 'test-anthropic-placeholder';
      process.env['OPENROUTER_API_KEY'] = 'test-openrouter-placeholder';
      process.env['GEMINI_API_KEY'] = 'test-gemini-placeholder';
      process.env['GOOGLE_API_KEY'] = 'test-google-placeholder';
      process.env['GOODVIBES_TOKEN'] = 'test-gv-secret-strip';
      process.env['CLAUDECODE'] = '1';
      process.env['ANTHROPIC_BASE_URL'] = 'https://proxy.invalid';
      process.env['OPENCODE_SERVER_PASSWORD'] = 'test-server-pw-strip';
      process.env['LD_PRELOAD'] = '/tmp/evil.so';

      const assertOpenCodeAcpEnv = (capturedEnv: Record<string, string> | undefined, expectedStartedFor: string): void => {
        expect(capturedEnv).toBeDefined();
        expect(capturedEnv!['OPENAI_API_KEY']).toBe('test-openai-placeholder');
        expect(capturedEnv!['ANTHROPIC_API_KEY']).toBe('test-anthropic-placeholder');
        expect(capturedEnv!['OPENROUTER_API_KEY']).toBe('test-openrouter-placeholder');
        expect(capturedEnv!['GEMINI_API_KEY']).toBe('test-gemini-placeholder');
        expect(capturedEnv!['GOOGLE_API_KEY']).toBe('test-google-placeholder');
        expect(capturedEnv!['GOODVIBES_ACP_STARTED_FOR']).toBe(expectedStartedFor);
        expect(capturedEnv!['GOODVIBES_TOKEN']).toBeUndefined();
        expect(capturedEnv!['CLAUDECODE']).toBeUndefined();
        expect(capturedEnv!['ANTHROPIC_BASE_URL']).toBeUndefined();
        expect(capturedEnv!['OPENCODE_SERVER_PASSWORD']).toBeUndefined();
        expect(capturedEnv!['LD_PRELOAD']).toBeUndefined();
        expect(Object.keys(capturedEnv!).filter((k) => k.toUpperCase().startsWith('CLAUDE_CODE_'))).toEqual([]);
      };

      // 1. Explicit ACP transport
      let explicitEnv: Record<string, string> | undefined;
      let explicitCmd: readonly string[] = [];
      const explicitDriver = new OpenCodeAgentDriver({
        binaryPath: 'opencode',
        transport: 'acp',
        acpSpawnImpl: (cmd, opts) => {
          explicitCmd = cmd;
          explicitEnv = opts.env;
          return makeStubAcpProc();
        },
      });
      const explicitSess = await explicitDriver.startSession({
        sessionId: 's_oc_acp_explicit',
        cwd: tempWs,
        turnInputParty: { party: 'other', who: 'telegram:101' },
      });
      expect(explicitCmd).toEqual(['opencode', 'acp']);
      assertOpenCodeAcpEnv(explicitEnv, 'telegram:101');
      await explicitSess.stop();

      // 2. Automatic fallback from failing `opencode serve` to `opencode acp`
      let fallbackEnv: Record<string, string> | undefined;
      let fallbackCmd: readonly string[] = [];
      const fallbackDriver = new OpenCodeAgentDriver({
        binaryPath: '/nonexistent-opencode-fallback-bin-for-test',
        sandboxPolicy: 'host',
        acpSpawnImpl: (cmd, opts) => {
          fallbackCmd = cmd;
          fallbackEnv = opts.env;
          return makeStubAcpProc();
        },
      });
      const fallbackSess = await fallbackDriver.startSession({
        sessionId: 's_oc_acp_fallback',
        cwd: tempWs,
        turnInputParty: { party: 'other', who: 'telegram:202' },
      });
      expect(fallbackCmd).toEqual(['/nonexistent-opencode-fallback-bin-for-test', 'acp']);
      assertOpenCodeAcpEnv(fallbackEnv, 'telegram:202');
      await fallbackSess.stop();
    } finally {
      for (const [key, val] of savedEnv.entries()) {
        if (val === undefined) delete process.env[key];
        else process.env[key] = val;
      }
      rmSync(tempWs, { recursive: true, force: true });
    }
  });

  test('Area 4 closure: GET /event SSE handshake resolves BEFORE POST /session/{id}/message is issued and closed setModel throws', async () => {
    const callOrder: string[] = [];
    let releaseEventHandshake!: () => void;
    const eventHandshakeGate = new Promise<void>((r) => {
      releaseEventHandshake = r;
    });
    let sseCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const enc = new TextEncoder();

    const driver = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41999',
      password: 'oc-handshake-password',
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (method === 'POST' && url.endsWith('/session')) {
          return new Response(JSON.stringify({ id: 'sess_order_1' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (method === 'GET' && url.endsWith('/event')) {
          callOrder.push('get-event-start');
          await eventHandshakeGate;
          callOrder.push('get-event-resolved');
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
        if (method === 'POST' && url.endsWith('/session/sess_order_1/message')) {
          callOrder.push('post-message');
          sseCtrl.enqueue(enc.encode(`data: ${JSON.stringify({
            type: 'message.part.delta',
            properties: { sessionID: 'sess_order_1', field: 'text', delta: 'early-' },
          })}\n\n`));
          sseCtrl.enqueue(enc.encode(`data: ${JSON.stringify({
            type: 'session.idle',
            properties: { sessionID: 'sess_order_1' },
          })}\n\n`));
          sseCtrl.close();
          return new Response(JSON.stringify({
            parts: [{ type: 'text', text: 'early-complete' }],
          }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('', { status: 404 });
      },
    });

    const sess = await driver.startSession({ sessionId: 's_oc_order', cwd: '/tmp' });
    const deltas: string[] = [];
    const turnPromise = sess.sendTurn(
      'hello',
      {
        onDelta: (d) => deltas.push(d),
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
      },
      new AbortController().signal,
    );

    // Flush microtasks — POST must NOT fire while GET /event handshake is still pending
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(callOrder).toEqual(['get-event-start']);

    releaseEventHandshake();
    const res = await turnPromise;
    expect(callOrder).toEqual(['get-event-start', 'get-event-resolved', 'post-message']);
    expect(res.content).toBe('early-complete');
    expect(deltas.join('')).toBe('early-complete');

    await sess.stop();
    await expect(sess.setModel!('anthropic/claude-sonnet-4')).rejects.toThrow(/closed/i);
  });

  test('Area 4 R3: OpenCode guards non-prefix/shrinking SSE snapshots and falls back to json.parts when json.text is empty string', async () => {
    // 1. Out-of-order / shrinking / non-prefix SSE part snapshots MUST NOT duplicate text
    const sseDriver = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41994',
      password: 'oc-r3-snapshot-password',
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.endsWith('/session')) return Response.json({ id: 'oc_r3_snap' });
        if (u.endsWith('/event')) return new Response('not-sse', { status: 404 });
        const sse = [
          `data: ${JSON.stringify({ type: 'message.part.updated', properties: { sessionID: 'oc_r3_snap', part: { id: 'p_1', type: 'text', text: 'Hello' } } })}\n\n`,
          `data: ${JSON.stringify({ type: 'message.part.updated', properties: { sessionID: 'oc_r3_snap', part: { id: 'p_1', type: 'text', text: 'Hello world' } } })}\n\n`,
          // Out-of-order / shrinking snapshot: must NOT re-emit 'Hello'
          `data: ${JSON.stringify({ type: 'message.part.updated', properties: { sessionID: 'oc_r3_snap', part: { id: 'p_1', type: 'text', text: 'Hello' } } })}\n\n`,
          // Non-prefix replacement snapshot: must NOT emit full replacement as duplicate
          `data: ${JSON.stringify({ type: 'message.part.updated', properties: { sessionID: 'oc_r3_snap', part: { id: 'p_1', type: 'text', text: 'Rewritten text' } } })}\n\n`,
          `data: ${JSON.stringify({ type: 'session.idle', properties: { sessionID: 'oc_r3_snap' } })}\n\n`,
        ].join('');
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const sseSess = await sseDriver.startSession({ sessionId: 's_oc_r3_snap', cwd: '/tmp' });
    const sseDeltas: string[] = [];
    const sseRes = await sseSess.sendTurn(
      'snapshot test',
      {
        onDelta: (d) => sseDeltas.push(d),
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
      },
      new AbortController().signal,
    );
    expect(sseDeltas).toEqual(['Hello', ' world']);
    expect(sseRes.content).toBe('Hello world');
    await sseSess.stop();

    // 2. Empty string json.text falls back to json.parts text content
    const jsonDriver = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41993',
      password: 'oc-r3-emptytext-password',
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.endsWith('/session')) return Response.json({ id: 'oc_r3_empty' });
        if (u.endsWith('/event')) return new Response('not-sse', { status: 404 });
        return Response.json({
          text: '',
          parts: [{ type: 'text', text: 'Final answer' }],
        });
      },
    });
    const jsonSess = await jsonDriver.startSession({ sessionId: 's_oc_r3_empty', cwd: '/tmp' });
    const jsonDeltas: string[] = [];
    const jsonRes = await jsonSess.sendTurn(
      'empty text fallback',
      {
        onDelta: (d) => jsonDeltas.push(d),
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
      },
      new AbortController().signal,
    );
    expect(jsonDeltas).toEqual(['Final answer']);
    expect(jsonRes.content).toBe('Final answer');
    await jsonSess.stop();
  });
});
