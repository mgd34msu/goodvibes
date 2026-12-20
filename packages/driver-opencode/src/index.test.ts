import { describe, expect, test } from 'bun:test';
import { encodeOpenCodeDirectoryHeader, OpenCodeAgentDriver, updateOpenCodePartTextState, type OpenCodeFetchLike } from './index.ts';

describe('driver-opencode', () => {
  test('communicates over loopback HTTP with Basic auth header', async () => {
    let sawAuth = '';
    const fakeFetch: OpenCodeFetchLike = async (input, init) => {
      const url = String(input);
      sawAuth = (init?.headers as Record<string, string>)['authorization'] ?? '';
      if (url.endsWith('/session')) {
        return new Response(JSON.stringify({ id: 'oc-1' }), { status: 200 });
      }
      return new Response(JSON.stringify({ parts: [{ type: 'text', text: 'OpenCode reply' }] }), { status: 200 });
    };

    const driver = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41234',
      password: 'opencode-test-password-16',
      fetchImpl: fakeFetch,
    });
    const session = await driver.startSession({ sessionId: 's1', cwd: '/tmp' });
    const res = await session.sendTurn(
      'Hello',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(res.content).toBe('OpenCode reply');
    expect(sawAuth).toStartWith('Basic ');
    await session.stop();
  });

  test('rejects non-object / invalid JSON responses on /session, /session/{id}/message, and /config/providers', async () => {
    // 1. /session returning null, array, primitive, non-string id, or unsafe path segment rejects cleanly
    for (const badBody of ['null', '[]', '"str"', JSON.stringify({ id: 123 }), JSON.stringify({ id: '../evil' })]) {
      const driver = new OpenCodeAgentDriver({
        baseUrl: 'http://127.0.0.1:41234',
        password: 'opencode-test-password-16',
        fetchImpl: async () => new Response(badBody, { status: 200, headers: { 'content-type': 'application/json' } }),
      });
      await expect(driver.startSession({ sessionId: 's-bad', cwd: '/tmp' })).rejects.toThrow();
    }

    // 2. /session/{id}/message returning non-object JSON rejects WITHOUT incrementing completedTurns
    let messageAttempt = 0;
    const msgDriver = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41234',
      password: 'opencode-test-password-16',
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/session')) return Response.json({ id: 'oc-msg-1' });
        if (url.endsWith('/event')) return new Response('', { status: 404 });
        messageAttempt += 1;
        if (messageAttempt === 1) return new Response('null', { status: 200, headers: { 'content-type': 'application/json' } });
        if (messageAttempt === 2) return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
        if (messageAttempt === 3) {
          // Malformed non-array parts + malformed info must not crash; valid array entries with null/primitive siblings work
          return Response.json({
            info: 'not-an-object',
            parts: [null, 42, { type: 'text', text: 'recovered-' }, { type: 'text', text: 'ok' }],
          });
        }
        return Response.json({ parts: 'not-an-array', text: 'fallback-text' });
      },
    });
    const session = await msgDriver.startSession({ sessionId: 's-msg', cwd: '/tmp', maxTurns: 1 });
    const cbs = { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true };
    await expect(session.sendTurn('bad-null', cbs, new AbortController().signal))
      .rejects.toThrow(/non-object JSON/i);
    await expect(session.sendTurn('bad-arr', cbs, new AbortController().signal))
      .rejects.toThrow(/non-object JSON/i);
    // Because neither failed turn incremented completedTurns, maxTurns=1 still permits one valid turn
    const okTurn = await session.sendTurn('good', cbs, new AbortController().signal);
    expect(okTurn.content).toBe('recovered-ok');
    // Now completedTurns === 1, so next turn hits maxTurns limit
    await expect(session.sendTurn('over-limit', cbs, new AbortController().signal))
      .rejects.toThrow(/maxTurns/i);
    await session.stop();

    // Also prove non-array `parts: "not-an-array"` does not throw or iterate characters
    const partsDriver = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41234',
      password: 'opencode-test-password-16',
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/session')) return Response.json({ id: 'oc-parts' });
        if (url.endsWith('/event')) return new Response('', { status: 404 });
        return Response.json({ parts: 'abc' });
      },
    });
    const partsSess = await partsDriver.startSession({ sessionId: 's-parts', cwd: '/tmp' });
    const partsRes = await partsSess.sendTurn('hi', cbs, new AbortController().signal);
    expect(partsRes.content).toBe('');
    await partsSess.stop();

    // 3. probeModels ignores non-object JSON and non-array `providers` string ("abc") without iterating chars
    let probeCall = 0;
    const probeDriver = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41234',
      password: 'opencode-test-password-16',
      fetchImpl: async () => {
        probeCall += 1;
        if (probeCall === 1) return Response.json({ providers: 'abc' });
        return new Response('null', { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    expect(await probeDriver.probeModels()).toEqual([]);

    const mixedProbeDriver = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41234',
      password: 'opencode-test-password-16',
      fetchImpl: async () => Response.json({
        providers: [null, 'bad', { id: 'p1', models: 'not-arr-or-obj' }, { id: 'p2', models: [null, { id: 'm1', name: 'Model 1' }] }],
      }),
    });
    expect(await mixedProbeDriver.probeModels()).toEqual([
      { id: 'p2/m1', displayName: 'Model 1', providerId: 'p2' },
    ]);
  });

  test('honors explicit transport: http without ACP fallback, falls back to ACP when transport is unset, and guards non-string SSE fields', async () => {
    // 1. Explicit transport: 'http' NEVER silently falls back to ACP even if local opencode spawn fails
    let acpCalledForExplicitHttp = false;
    const explicitHttpDriver = new OpenCodeAgentDriver({
      transport: 'http',
      binaryPath: '/nonexistent/opencode-r8-missing',
      acpSpawnImpl: () => {
        acpCalledForExplicitHttp = true;
        throw new Error('should not be invoked');
      },
    });
    await expect(explicitHttpDriver.startSession({ sessionId: 's-http-only', cwd: '/tmp' })).rejects.toThrow();
    expect(acpCalledForExplicitHttp).toBe(false);

    // 2. Unset transport DOES fall back cleanly to ACP when local opencode spawn fails inside try
    let acpCalledForAuto = false;
    const autoFallbackDriver = new OpenCodeAgentDriver({
      binaryPath: '/nonexistent/opencode-r8-missing',
      acpSpawnImpl: () => {
        acpCalledForAuto = true;
        let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
        const enc = new TextEncoder();
        const stdout = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
        const emit = (o: Record<string, unknown>): void => { ctrl?.enqueue(enc.encode(`${JSON.stringify(o)}\n`)); };
        return {
          stdin: {
            write(data: string | Uint8Array): number {
              const txt = typeof data === 'string' ? data : new TextDecoder().decode(data);
              for (const line of txt.split('\n')) {
                if (!line.trim()) continue;
                const m = JSON.parse(line) as Record<string, unknown>;
                if (m['method'] === 'initialize') emit({ jsonrpc: '2.0', id: m['id'], result: { protocolVersion: 1 } });
                else if (m['method'] === 'session/new') emit({ jsonrpc: '2.0', id: m['id'], result: { sessionId: 'acp-fb-1' } });
              }
              return txt.length;
            },
          },
          stdout,
          exited: Promise.resolve(0),
          kill() { try { ctrl?.close(); } catch { /* closed */ } },
        };
      },
    });
    const fbSession = await autoFallbackDriver.startSession({ sessionId: 's-auto-fb', cwd: '/tmp' });
    expect(acpCalledForAuto).toBe(true);
    await fbSession.stop();

    // 3. parseOpenCodeSseStream guards non-string delta/tool/permission fields without throwing TypeError
    const encoder = new TextEncoder();
    const sseBody = [
      `data: ${JSON.stringify({ sessionID: 'oc-sse-r8', delta: 12345, text: { bad: true }, properties: { delta: ['x'] } })}\n\n`,
      `data: ${JSON.stringify({ sessionID: 'oc-sse-r8', properties: { part: { type: 'tool', callID: 'tc-1', tool: 'bash', state: { status: 'running', title: { nested: 1 } } } } })}\n\n`,
      `data: ${JSON.stringify({ sessionID: 'oc-sse-r8', properties: { part: { type: 'tool', callID: 'tc-1', tool: 'bash', state: { status: 'done', output: { rows: 2 } } } } })}\n\n`,
      `data: ${JSON.stringify({ sessionID: 'oc-sse-r8', properties: { part: { type: 'tool', callID: 'tc-2', tool: 'bash', state: { status: 'error', error: { code: 500 } } } } })}\n\n`,
      `data: ${JSON.stringify({ sessionID: 'oc-sse-r8', tool: { id: 'tc-3', status: 'error', detail: { k: 'v' }, error: ['boom'] } })}\n\n`,
      `data: ${JSON.stringify({ sessionID: 'oc-sse-r8', type: 'permission.updated', properties: { id: 99, toolName: 123, title: ['nope'] } })}\n\n`,
      `data: ${JSON.stringify({ sessionID: 'oc-sse-r8', type: 'permission.updated', properties: { id: 'perm-r8', toolName: 123, title: { summaryObj: true } } })}\n\n`,
      `data: ${JSON.stringify({ sessionID: 'oc-sse-r8', delta: 'survived-r8' })}\n\n`,
      `data: ${JSON.stringify({ sessionID: 'oc-sse-r8', type: 'session.idle' })}\n\n`,
    ].join('');

    const sseDriver = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41234',
      password: 'opencode-test-password-16',
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/session')) return Response.json({ id: 'oc-sse-r8' });
        if (url.endsWith('/event')) return new Response('', { status: 404 });
        if (url.includes('/permissions/')) return new Response('{}', { status: 200 });
        return new Response(new ReadableStream<Uint8Array>({
          start(c) { c.enqueue(encoder.encode(sseBody)); c.close(); },
        }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
      },
    });

    const toolCalls: Array<{ callId: string; label: string }> = [];
    const toolResults: Array<{ callId: string; status: string; detail?: string | undefined; err?: string | undefined }> = [];
    const approvals: Array<{ callId: string; toolName: string; summary: string }> = [];
    const sseSession = await sseDriver.startSession({ sessionId: 's-sse-r8', cwd: '/tmp' });
    const turnRes = await sseSession.sendTurn(
      'run',
      {
        onDelta: () => {},
        onToolCall: (tc) => { toolCalls.push({ callId: tc.callId, label: tc.label }); },
        onToolResult: (callId, status, detail, err) => { toolResults.push({ callId, status, detail, err }); },
        onApproval: async (req) => {
          approvals.push({ callId: req.callId, toolName: req.toolName, summary: req.summary });
          return false;
        },
      },
      new AbortController().signal,
    );
    expect(turnRes.content).toBe('survived-r8');
    expect(toolCalls).toEqual([{ callId: 'tc-1', label: 'OpenCode bash' }]);
    expect(toolResults).toEqual([
      { callId: 'tc-1', status: 'done', detail: '{"rows":2}', err: undefined },
      { callId: 'tc-2', status: 'error', detail: '{"code":500}', err: '{"code":500}' },
      { callId: 'tc-3', status: 'error', detail: '{"k":"v"}', err: '["boom"]' },
    ]);
    expect(approvals).toEqual([{ callId: 'perm-r8', toolName: 'opencode_action', summary: 'OpenCode opencode_action' }]);
    await sseSession.stop();
  });

  test('probeModels returns [] cleanly when binary spawn throws, while invalid explicit baseUrl still throws', async () => {
    const missingBinDriver = new OpenCodeAgentDriver({
      binaryPath: '/nonexistent/opencode-r9-missing-bin',
    });
    expect(await missingBinDriver.probeModels()).toEqual([]);

    const invalidBaseDriver = new OpenCodeAgentDriver({
      baseUrl: 'https://evil.example.com:8443',
      password: 'opencode-test-password-16',
    });
    await expect(invalidBaseDriver.probeModels()).rejects.toThrow(/loopback/i);
  });

  test('suppresses >64 KiB tail backfill duplication on JSON, POST SSE, and reconnected event-bus streams while preserving <64 KiB backfill', async () => {
    const encoder = new TextEncoder();
    const head64k = 'A'.repeat(64 * 1024);
    const tail6k = 'B'.repeat(6 * 1024);
    const full70k = `${head64k}${tail6k}`;

    // 1. >64 KiB on /event followed by full 70 KiB JSON /message response must NOT duplicate the >64 KiB tail
    let resolveJsonBusDone!: () => void;
    const jsonBusDone = new Promise<void>((r) => { resolveJsonBusDone = r; });
    const jsonDriver = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41235',
      password: 'opencode-test-password-16',
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/session')) return Response.json({ id: 'oc-r12-json' });
        if (url.endsWith('/event')) {
          const stream = new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(encoder.encode(`data: ${JSON.stringify({ sessionID: 'oc-r12-json', delta: head64k })}\n\n`));
              c.enqueue(encoder.encode(`data: ${JSON.stringify({ sessionID: 'oc-r12-json', delta: tail6k })}\n\n`));
              c.enqueue(encoder.encode(`data: ${JSON.stringify({ sessionID: 'oc-r12-json', type: 'session.idle' })}\n\n`));
              c.close();
              resolveJsonBusDone();
            },
          });
          return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        await jsonBusDone;
        return Response.json({ parts: [{ type: 'text', text: full70k }] });
      },
    });
    const jsonSess = await jsonDriver.startSession({ sessionId: 's-r12-json', cwd: '/tmp' });
    const jsonDeltas: string[] = [];
    const jsonRes = await jsonSess.sendTurn(
      'big json',
      { onDelta: (d) => jsonDeltas.push(d), onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(jsonDeltas.join('')).toBe(full70k);
    expect(jsonRes.content).toBe(full70k);
    await jsonSess.stop();

    // 2. >64 KiB on /event followed by POST SSE replay must NOT duplicate the >64 KiB tail via postAccum
    let resolvePostSseBusDone!: () => void;
    const postSseBusDone = new Promise<void>((r) => { resolvePostSseBusDone = r; });
    const postSseDriver = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41236',
      password: 'opencode-test-password-16',
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/session')) return Response.json({ id: 'oc-r12-postsse' });
        if (url.endsWith('/event')) {
          const stream = new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(encoder.encode(`data: ${JSON.stringify({ sessionID: 'oc-r12-postsse', delta: head64k })}\n\n`));
              c.enqueue(encoder.encode(`data: ${JSON.stringify({ sessionID: 'oc-r12-postsse', delta: tail6k })}\n\n`));
              c.enqueue(encoder.encode(`data: ${JSON.stringify({ sessionID: 'oc-r12-postsse', type: 'session.idle' })}\n\n`));
              c.close();
              resolvePostSseBusDone();
            },
          });
          return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        await postSseBusDone;
        const postStream = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(encoder.encode(`data: ${JSON.stringify({ delta: head64k.slice(0, 32 * 1024) })}\n\n`));
            c.enqueue(encoder.encode(`data: ${JSON.stringify({ delta: head64k.slice(32 * 1024) + tail6k.slice(0, 3 * 1024) })}\n\n`));
            c.enqueue(encoder.encode(`data: ${JSON.stringify({ delta: tail6k.slice(3 * 1024) })}\n\n`));
            c.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'session.idle' })}\n\n`));
            c.close();
          },
        });
        return new Response(postStream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const postSseSess = await postSseDriver.startSession({ sessionId: 's-r12-postsse', cwd: '/tmp' });
    const postSseDeltas: string[] = [];
    await postSseSess.sendTurn(
      'big post sse',
      { onDelta: (d) => postSseDeltas.push(d), onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(postSseDeltas.join('')).toBe(full70k);
    await postSseSess.stop();

    // 3. Reconnected /event streams each <64 KiB whose combined output exceeds 64 KiB cap streamedFromEventBus and suppress tail duplication
    const chunk40k = 'C'.repeat(40 * 1024);
    const chunk30k = 'D'.repeat(30 * 1024);
    const combined70k = `${chunk40k}${chunk30k}`;
    let eventAttempts = 0;
    let resolveReconnectDone!: () => void;
    const reconnectDone = new Promise<void>((r) => { resolveReconnectDone = r; });
    const reconnectDriver = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41237',
      password: 'opencode-test-password-16',
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/session')) return Response.json({ id: 'oc-r12-reconn' });
        if (url.endsWith('/event')) {
          eventAttempts += 1;
          const attempt = eventAttempts;
          const stream = new ReadableStream<Uint8Array>({
            start(c) {
              if (attempt === 1) {
                c.enqueue(encoder.encode(`data: ${JSON.stringify({ sessionID: 'oc-r12-reconn', delta: chunk40k })}\n\n`));
                c.close();
              } else {
                c.enqueue(encoder.encode(`data: ${JSON.stringify({ sessionID: 'oc-r12-reconn', delta: chunk30k })}\n\n`));
                c.enqueue(encoder.encode(`data: ${JSON.stringify({ sessionID: 'oc-r12-reconn', type: 'session.idle' })}\n\n`));
                c.close();
                resolveReconnectDone();
              }
            },
          });
          return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        await reconnectDone;
        return Response.json({ parts: [{ type: 'text', text: combined70k }] });
      },
    });
    const reconnSess = await reconnectDriver.startSession({ sessionId: 's-r12-reconn', cwd: '/tmp' });
    const reconnDeltas: string[] = [];
    const reconnRes = await reconnSess.sendTurn(
      'reconnected big',
      { onDelta: (d) => reconnDeltas.push(d), onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(eventAttempts).toBe(2);
    expect(reconnDeltas.join('')).toBe(combined70k);
    expect(reconnRes.content).toBe(combined70k);
    await reconnSess.stop();

    // 4. Control: <64 KiB stream STILL backfills the missing suffix from JSON response
    let resolveSmallDone!: () => void;
    const smallDone = new Promise<void>((r) => { resolveSmallDone = r; });
    const smallDriver = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41238',
      password: 'opencode-test-password-16',
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/session')) return Response.json({ id: 'oc-r12-small' });
        if (url.endsWith('/event')) {
          const stream = new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(encoder.encode(`data: ${JSON.stringify({ sessionID: 'oc-r12-small', delta: 'hello ' })}\n\n`));
              c.enqueue(encoder.encode(`data: ${JSON.stringify({ sessionID: 'oc-r12-small', type: 'session.idle' })}\n\n`));
              c.close();
              resolveSmallDone();
            },
          });
          return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        await smallDone;
        return Response.json({ parts: [{ type: 'text', text: 'hello world' }] });
      },
    });
    const smallSess = await smallDriver.startSession({ sessionId: 's-r12-small', cwd: '/tmp' });
    const smallDeltas: string[] = [];
    const smallRes = await smallSess.sendTurn(
      'small',
      { onDelta: (d) => smallDeltas.push(d), onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(smallDeltas.join('')).toBe('hello world');
    expect(smallRes.content).toBe('hello world');
    await smallSess.stop();
  });

  test('POST-SSE dedup streams exact deltas without retaining postAccum after prefix match, empty event bus, or divergence', async () => {
    const encoder = new TextEncoder();

    // Case 1: Short event-bus prefix ("Hello") matched across chunks, followed by large multi-chunk POST SSE tail
    let resolvePrefixDone!: () => void;
    const prefixDone = new Promise<void>((r) => { resolvePrefixDone = r; });
    const tailChunks = Array.from({ length: 120 }, (_, i) => `chunk-${i}-${'z'.repeat(1024)}`);
    const expectedTail = tailChunks.join('');
    const prefixDriver = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41240',
      password: 'opencode-test-password-16',
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/session')) return Response.json({ id: 'oc-r13-prefix' });
        if (url.endsWith('/event')) {
          const stream = new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(encoder.encode(`data: ${JSON.stringify({ sessionID: 'oc-r13-prefix', delta: 'Hello' })}\n\n`));
              c.enqueue(encoder.encode(`data: ${JSON.stringify({ sessionID: 'oc-r13-prefix', type: 'session.idle' })}\n\n`));
              c.close();
              resolvePrefixDone();
            },
          });
          return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        await prefixDone;
        const postStream = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(encoder.encode(`data: ${JSON.stringify({ delta: 'Hel' })}\n\n`));
            c.enqueue(encoder.encode(`data: ${JSON.stringify({ delta: 'lo' })}\n\n`));
            for (const ch of tailChunks) {
              c.enqueue(encoder.encode(`data: ${JSON.stringify({ delta: ch })}\n\n`));
            }
            c.close();
          },
        });
        return new Response(postStream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const prefixSess = await prefixDriver.startSession({ sessionId: 's-r13-prefix', cwd: '/tmp' });
    const prefixDeltas: string[] = [];
    const prefixRes = await prefixSess.sendTurn(
      'prefix',
      { onDelta: (d) => prefixDeltas.push(d), onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(prefixDeltas.join('')).toBe(`Hello${expectedTail}`);
    expect(prefixRes.content).toBe(`Hello${expectedTail}`);
    expect(prefixRes.content.length).toBeLessThanOrEqual(4 * 1024 * 1024);
    await prefixSess.stop();

    // Case 2: POST-SSE diverges mid-prefix from event-bus stream
    let resolveDivDone!: () => void;
    const divDone = new Promise<void>((r) => { resolveDivDone = r; });
    const divDriver = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41241',
      password: 'opencode-test-password-16',
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/session')) return Response.json({ id: 'oc-r13-div' });
        if (url.endsWith('/event')) {
          const stream = new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(encoder.encode(`data: ${JSON.stringify({ sessionID: 'oc-r13-div', delta: 'Hello' })}\n\n`));
              c.enqueue(encoder.encode(`data: ${JSON.stringify({ sessionID: 'oc-r13-div', type: 'session.idle' })}\n\n`));
              c.close();
              resolveDivDone();
            },
          });
          return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        await divDone;
        const postStream = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(encoder.encode(`data: ${JSON.stringify({ delta: 'Hel' })}\n\n`));
            c.enqueue(encoder.encode(`data: ${JSON.stringify({ delta: 'p!' })}\n\n`));
            c.enqueue(encoder.encode(`data: ${JSON.stringify({ delta: ' now' })}\n\n`));
            c.close();
          },
        });
        return new Response(postStream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const divSess = await divDriver.startSession({ sessionId: 's-r13-div', cwd: '/tmp' });
    const divDeltas: string[] = [];
    const divRes = await divSess.sendTurn(
      'diverge',
      { onDelta: (d) => divDeltas.push(d), onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(divDeltas.join('')).toBe('HelloHelp! now');
    expect(divRes.content).toBe('HelloHelp! now');
    await divSess.stop();
  });

  test('preserves seenPartText and sawExplicitDelta across /event SSE reconnects without duplicating streamed text', async () => {
    const encoder = new TextEncoder();

    // 1. Cumulative message.part.updated across /event disconnect + reconnect + JSON backfill
    let cumAttempts = 0;
    let resolveCumDone!: () => void;
    const cumDone = new Promise<void>((r) => { resolveCumDone = r; });
    const cumDriver = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41242',
      password: 'opencode-test-password-16',
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/session')) return Response.json({ id: 'oc-r14-cum' });
        if (url.endsWith('/event')) {
          cumAttempts += 1;
          const attempt = cumAttempts;
          const stream = new ReadableStream<Uint8Array>({
            start(c) {
              if (attempt === 1) {
                c.enqueue(encoder.encode(`data: ${JSON.stringify({
                  type: 'message.part.updated',
                  properties: { part: { id: 'p-1', sessionID: 'oc-r14-cum', type: 'text', text: 'Hello' } },
                })}\n\n`));
                c.close();
              } else {
                c.enqueue(encoder.encode(`data: ${JSON.stringify({
                  type: 'message.part.updated',
                  properties: { part: { id: 'p-1', sessionID: 'oc-r14-cum', type: 'text', text: 'Hello world' } },
                })}\n\n`));
                c.enqueue(encoder.encode(`data: ${JSON.stringify({ sessionID: 'oc-r14-cum', type: 'session.idle' })}\n\n`));
                c.close();
              }
            },
          });
          return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        await cumDone;
        return Response.json({ parts: [{ type: 'text', text: 'Hello world' }] });
      },
    });
    const cumSess = await cumDriver.startSession({ sessionId: 's-r14-cum', cwd: '/tmp' });
    const cumDeltas: string[] = [];
    const cumRes = await cumSess.sendTurn(
      'cumulative reconnect',
      {
        onDelta: (d) => {
          cumDeltas.push(d);
          if (d.includes('world')) resolveCumDone();
        },
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
      },
      new AbortController().signal,
    );
    expect(cumAttempts).toBe(2);
    expect(cumDeltas).toEqual(['Hello', ' world']);
    expect(cumDeltas.join('')).toBe('Hello world');
    expect(cumRes.content).toBe('Hello world');
    await cumSess.stop();

    // 2. Cumulative message.part.updated across /event reconnect + POST-SSE dedup (uncorrupted streamedFromEventBus)
    let postCumAttempts = 0;
    let resolvePostCumDone!: () => void;
    const postCumDone = new Promise<void>((r) => { resolvePostCumDone = r; });
    const postCumDriver = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41243',
      password: 'opencode-test-password-16',
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/session')) return Response.json({ id: 'oc-r14-postsse' });
        if (url.endsWith('/event')) {
          postCumAttempts += 1;
          const attempt = postCumAttempts;
          const stream = new ReadableStream<Uint8Array>({
            start(c) {
              if (attempt === 1) {
                c.enqueue(encoder.encode(`data: ${JSON.stringify({
                  type: 'message.part.updated',
                  properties: { part: { id: 'p-1', sessionID: 'oc-r14-postsse', type: 'text', text: 'Hello' } },
                })}\n\n`));
                c.close();
              } else {
                c.enqueue(encoder.encode(`data: ${JSON.stringify({
                  type: 'message.part.updated',
                  properties: { part: { id: 'p-1', sessionID: 'oc-r14-postsse', type: 'text', text: 'Hello world' } },
                })}\n\n`));
                c.enqueue(encoder.encode(`data: ${JSON.stringify({ sessionID: 'oc-r14-postsse', type: 'session.idle' })}\n\n`));
                c.close();
              }
            },
          });
          return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        await postCumDone;
        const postStream = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(encoder.encode(`data: ${JSON.stringify({ delta: 'Hello world!' })}\n\n`));
            c.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'session.idle' })}\n\n`));
            c.close();
          },
        });
        return new Response(postStream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const postCumSess = await postCumDriver.startSession({ sessionId: 's-r14-postsse', cwd: '/tmp' });
    const postCumDeltas: string[] = [];
    const postCumRes = await postCumSess.sendTurn(
      'cumulative reconnect post sse',
      {
        onDelta: (d) => {
          postCumDeltas.push(d);
          if (d.includes('world')) resolvePostCumDone();
        },
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
      },
      new AbortController().signal,
    );
    expect(postCumAttempts).toBe(2);
    expect(postCumDeltas).toEqual(['Hello', ' world', '!']);
    expect(postCumDeltas.join('')).toBe('Hello world!');
    expect(postCumRes.content).toBe('Hello world!');
    await postCumSess.stop();

    // 3. Explicit message.part.delta -> /event reconnect -> message.part.updated (suppressed) + message.part.delta + JSON backfill
    let deltaAttempts = 0;
    let resolveDeltaDone!: () => void;
    const deltaDone = new Promise<void>((r) => { resolveDeltaDone = r; });
    const deltaDriver = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41244',
      password: 'opencode-test-password-16',
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/session')) return Response.json({ id: 'oc-r14-delta' });
        if (url.endsWith('/event')) {
          deltaAttempts += 1;
          const attempt = deltaAttempts;
          const stream = new ReadableStream<Uint8Array>({
            start(c) {
              if (attempt === 1) {
                c.enqueue(encoder.encode(`data: ${JSON.stringify({
                  type: 'message.part.delta',
                  properties: { sessionID: 'oc-r14-delta', field: 'text', delta: 'Hello' },
                })}\n\n`));
                c.close();
              } else {
                // Server replays cumulative message.part.updated snapshot after reconnect before next delta
                c.enqueue(encoder.encode(`data: ${JSON.stringify({
                  type: 'message.part.updated',
                  properties: { part: { id: 'p-1', sessionID: 'oc-r14-delta', type: 'text', text: 'Hello' } },
                })}\n\n`));
                c.enqueue(encoder.encode(`data: ${JSON.stringify({
                  type: 'message.part.updated',
                  properties: { part: { id: 'p-1', sessionID: 'oc-r14-delta', type: 'text', text: 'Hello world' } },
                })}\n\n`));
                c.enqueue(encoder.encode(`data: ${JSON.stringify({
                  type: 'message.part.delta',
                  properties: { sessionID: 'oc-r14-delta', field: 'text', delta: ' world' },
                })}\n\n`));
                c.enqueue(encoder.encode(`data: ${JSON.stringify({ sessionID: 'oc-r14-delta', type: 'session.idle' })}\n\n`));
                c.close();
              }
            },
          });
          return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        await deltaDone;
        return Response.json({ parts: [{ type: 'text', text: 'Hello world!' }] });
      },
    });
    const deltaSess = await deltaDriver.startSession({ sessionId: 's-r14-delta', cwd: '/tmp' });
    const deltaChunks: string[] = [];
    const deltaRes = await deltaSess.sendTurn(
      'delta reconnect',
      {
        onDelta: (d) => {
          deltaChunks.push(d);
          if (d.includes('world')) resolveDeltaDone();
        },
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
      },
      new AbortController().signal,
    );
    expect(deltaAttempts).toBe(2);
    expect(deltaChunks).toEqual(['Hello', ' world', '!']);
    expect(deltaChunks.join('')).toBe('Hello world!');
    expect(deltaRes.content).toBe('Hello world!');
    await deltaSess.stop();
  });

  test('R16 Finding 1: supports wrapped POST /session { data: { id } } envelope and rejects invalid wrapped/empty ids', async () => {
    const encoder = new TextEncoder();
    const seenUrls: string[] = [];
    let resolveEventDone!: () => void;
    const eventDone = new Promise<void>((r) => { resolveEventDone = r; });

    const driver = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41245',
      password: 'opencode-test-password-16',
      fetchImpl: async (input) => {
        const url = String(input);
        seenUrls.push(url);
        if (url.endsWith('/session')) {
          return Response.json({ data: { id: 'ses_wrapped_99' } });
        }
        if (url.endsWith('/event')) {
          const stream = new ReadableStream<Uint8Array>({
            start(c) {
              // Unrelated session must be filtered out; wrapped session ID must stream cleanly
              c.enqueue(encoder.encode(`data: ${JSON.stringify({ sessionID: 'ses_other', delta: 'IGN' })}\n\n`));
              c.enqueue(encoder.encode(`data: ${JSON.stringify({ sessionID: 'ses_wrapped_99', delta: 'wrapped-' })}\n\n`));
              c.enqueue(encoder.encode(`data: ${JSON.stringify({ sessionID: 'ses_wrapped_99', delta: 'ok' })}\n\n`));
              c.enqueue(encoder.encode(`data: ${JSON.stringify({ sessionID: 'ses_wrapped_99', type: 'session.idle' })}\n\n`));
              c.close();
              resolveEventDone();
            },
          });
          return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        await eventDone;
        return Response.json({ parts: [{ type: 'text', text: 'wrapped-ok' }] });
      },
    });

    const session = await driver.startSession({ sessionId: 's-local-fallback', cwd: '/tmp' });
    const deltas: string[] = [];
    const res = await session.sendTurn(
      'wrapped session test',
      { onDelta: (d) => deltas.push(d), onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(seenUrls.some((u) => u.endsWith('/session/ses_wrapped_99/message'))).toBe(true);
    expect(deltas).toEqual(['wrapped-', 'ok']);
    expect(res.content).toBe('wrapped-ok');
    await session.stop();

    // Non-string, empty/whitespace, or unsafe path segment ids in top-level or data envelope must reject
    for (const badPayload of [
      { data: { id: 123 } },
      { data: { id: null } },
      { data: { id: '' } },
      { data: { id: '   ' } },
      { data: { id: '../evil' } },
      { id: '', data: { id: 'ses_valid' } },
      { id: '   ', data: { id: 'ses_valid' } },
      { id: 'ses_valid', data: { id: 42 } },
    ]) {
      const badDriver = new OpenCodeAgentDriver({
        baseUrl: 'http://127.0.0.1:41245',
        password: 'opencode-test-password-16',
        fetchImpl: async () => Response.json(badPayload),
      });
      await expect(badDriver.startSession({ sessionId: 's-bad-wrap', cwd: '/tmp' })).rejects.toThrow();
    }
  });

  test('R16 Finding 2: bounds seenPartText entries at 64 KiB while streaming >64 KiB cumulative frames across reconnects without duplication', async () => {
    const encoder = new TextEncoder();
    const prefix64k = 'A'.repeat(65_536);
    const mid14k = 'B'.repeat(80_000 - 65_536);
    const tail15k = 'C'.repeat(15_000);
    const frame80k = `${prefix64k}${mid14k}`;
    const frame95k = `${frame80k}${tail15k}`;
    expect(frame80k.length).toBe(80_000);
    expect(frame95k.length).toBe(95_000);

    // 1. Direct state check: stored prefix stays <= 65536 while true length is tracked in seenPartLen and eviction cleans both maps
    const seenPartText = new Map<string, string>();
    const seenPartLen = new Map<string, number>();
    const streamState = { sawExplicitDelta: false, seenPartText, seenPartLen };

    const d1 = updateOpenCodePartTextState(streamState, seenPartLen, 'p-big', frame80k, false);
    expect(d1).toBe(frame80k);
    expect(seenPartText.get('p-big')?.length).toBe(65_536);
    expect(seenPartLen.get('p-big')).toBe(80_000);

    // Duplicate replay of 80_000 chars emits empty delta
    const dDup = updateOpenCodePartTextState(streamState, seenPartLen, 'p-big', frame80k, false);
    expect(dDup).toBe('');
    expect(seenPartText.get('p-big')?.length).toBe(65_536);
    expect(seenPartLen.get('p-big')).toBe(80_000);

    // Cumulative growth to 95_000 chars emits exact 15_000-char tail while keeping stored prefix <= 65536
    const d2 = updateOpenCodePartTextState(streamState, seenPartLen, 'p-big', frame95k, false);
    expect(d2).toBe(tail15k);
    expect(seenPartText.get('p-big')?.length).toBeLessThanOrEqual(65_536);
    expect(seenPartText.get('p-big')?.length).toBe(65_536);
    expect(seenPartLen.get('p-big')).toBe(95_000);

    // Eviction beyond 128 entries deletes oldest from BOTH seenPartText and seenPartLen
    for (let i = 0; i < 128; i += 1) {
      updateOpenCodePartTextState(streamState, seenPartLen, `p-fill-${i}`, `v-${i}`, false);
    }
    expect(seenPartText.has('p-big')).toBe(false);
    expect(seenPartLen.has('p-big')).toBe(false);
    expect(seenPartText.size).toBe(128);
    expect(seenPartLen.size).toBe(128);

    // 2. End-to-end OpenCodeAgentDriver reconnect with 80_000 -> duplicate 80_000 -> 95_000 cumulative message.part.updated frames
    let attempts = 0;
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => { resolveDone = r; });
    const driver = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41246',
      password: 'opencode-test-password-16',
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/session')) return Response.json({ id: 'oc-r16-big' });
        if (url.endsWith('/event')) {
          attempts += 1;
          const attempt = attempts;
          const stream = new ReadableStream<Uint8Array>({
            start(c) {
              if (attempt === 1) {
                c.enqueue(encoder.encode(`data: ${JSON.stringify({
                  type: 'message.part.updated',
                  properties: { part: { id: 'p-1', sessionID: 'oc-r16-big', type: 'text', text: frame80k } },
                })}\n\n`));
                c.close();
              } else {
                // Reconnect replays 80_000 snapshot then grows to 95_000
                c.enqueue(encoder.encode(`data: ${JSON.stringify({
                  type: 'message.part.updated',
                  properties: { part: { id: 'p-1', sessionID: 'oc-r16-big', type: 'text', text: frame80k } },
                })}\n\n`));
                c.enqueue(encoder.encode(`data: ${JSON.stringify({
                  type: 'message.part.updated',
                  properties: { part: { id: 'p-1', sessionID: 'oc-r16-big', type: 'text', text: frame95k } },
                })}\n\n`));
                c.enqueue(encoder.encode(`data: ${JSON.stringify({ sessionID: 'oc-r16-big', type: 'session.idle' })}\n\n`));
                c.close();
              }
            },
          });
          return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        await done;
        return Response.json({ parts: [{ type: 'text', text: frame95k }] });
      },
    });

    const session = await driver.startSession({ sessionId: 's-r16-big', cwd: '/tmp' });
    const deltas: string[] = [];
    const res = await session.sendTurn(
      'big cumulative reconnect',
      {
        onDelta: (d) => {
          deltas.push(d);
          if (d === tail15k) resolveDone();
        },
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
      },
      new AbortController().signal,
    );
    expect(attempts).toBe(2);
    expect(deltas).toEqual([frame80k, tail15k]);
    expect(deltas.join('')).toBe(frame95k);
    expect(res.content).toBe(frame95k);
    await session.stop();
  });

  test('encodeOpenCodeDirectoryHeader percent-encodes non-ASCII and control bytes on x-opencode-directory', async () => {
    expect(encodeOpenCodeDirectoryHeader('/tmp/ascii-workspace')).toBe('/tmp/ascii-workspace');
    expect(encodeOpenCodeDirectoryHeader('/tmp/プロジェクト/café')).toBe(encodeURIComponent('/tmp/プロジェクト/café'));
    expect(encodeOpenCodeDirectoryHeader('/tmp/evil\r\nX-Injected: 1')).toBe(encodeURIComponent('/tmp/evil\r\nX-Injected: 1'));

    const unicodeCwd = '/tmp/プロジェクト/café';
    const expectedHeader = encodeURIComponent(unicodeCwd);
    const seenDirectoryHeaders: string[] = [];
    const driver = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41234',
      password: 'opencode-test-password-16',
      fetchImpl: async (input, init) => {
        const hdrs = new Headers(init?.headers);
        const dirVal = hdrs.get('x-opencode-directory');
        if (dirVal !== null) seenDirectoryHeaders.push(dirVal);
        const url = String(input);
        if (url.endsWith('/session')) return Response.json({ id: 'oc-unicode' });
        if (url.endsWith('/event')) return new Response('', { status: 404 });
        return Response.json({ parts: [{ type: 'text', text: 'unicode-ok' }] });
      },
    });
    const session = await driver.startSession({ sessionId: 's-unicode', cwd: unicodeCwd });
    const res = await session.sendTurn(
      'hello',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(res.content).toBe('unicode-ok');
    expect(seenDirectoryHeaders.length).toBeGreaterThanOrEqual(2);
    expect(seenDirectoryHeaders.every((v) => v === expectedHeader)).toBe(true);
    await session.stop();
  });
});
