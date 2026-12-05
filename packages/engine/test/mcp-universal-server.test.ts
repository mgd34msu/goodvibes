// Proves: Universal MCP server negotiates all 5 MCP protocol revisions on stdio and HTTP, enforces stateful Mcp-Session-Id lifecycle with GET /mcp SSE + Last-Event-ID replay + DELETE teardown + Origin DNS-rebinding defense, streams POST /mcp SSE responses when requested or notifying, and serves legacy 2024-11-05 HTTP+SSE dual-endpoint sessions safely.
// Red when: Any of the 5 revisions fails negotiation, Mcp-Session-Id is missing/unvalidated/unbounded, GET /mcp drops replay events or accepts forbidden Origins, POST /mcp fails SSE streaming mode or breaks JSON default, or legacy GET /mcp/sse + POST /mcp/messages drops responses or accepts unknown sessions.

import { afterEach, describe, expect, test } from 'bun:test';
import {
  createLegacyHttpSseMcpHandler,
  createStreamableHttpMcpHandler,
  createUniversalHttpMcpHandler,
  DEFAULT_MCP_PROTOCOL_VERSION,
  OperatorMcpServer,
  SERVED_MCP_PROTOCOL_VERSIONS,
  serveOperatorMcp,
} from '../platform/src/platform/mcp/server/index.js';
import { declaredRoute } from '../platform/src/platform/daemon/http/route-manifest.js';

interface ParsedSseEvent {
  readonly id?: string | undefined;
  readonly event?: string | undefined;
  readonly data: string;
}

class SseReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly decoder = new TextDecoder();
  private buffer = '';

  constructor(response: Response) {
    if (!response.body) {
      throw new Error('Expected SSE response body stream');
    }
    this.reader = response.body.getReader();
  }

  async nextEvent(): Promise<ParsedSseEvent | null> {
    while (true) {
      const boundary = this.buffer.indexOf('\n\n');
      if (boundary !== -1) {
        const block = this.buffer.slice(0, boundary);
        this.buffer = this.buffer.slice(boundary + 2);
        const parsed = parseSseBlock(block);
        if (parsed !== null) return parsed;
        continue;
      }
      const chunk = await this.reader.read();
      if (chunk.done) {
        const tail = parseSseBlock(this.buffer);
        this.buffer = '';
        return tail;
      }
      this.buffer += this.decoder.decode(chunk.value, { stream: true });
    }
  }

  async readAll(): Promise<ParsedSseEvent[]> {
    const events: ParsedSseEvent[] = [];
    while (true) {
      const ev = await this.nextEvent();
      if (ev === null) break;
      events.push(ev);
    }
    return events;
  }

  async cancel(): Promise<void> {
    try {
      await this.reader.cancel();
    } catch {
      // Stream may already be closed.
    }
  }
}

function parseSseBlock(block: string): ParsedSseEvent | null {
  let id: string | undefined;
  let event: string | undefined;
  const dataLines: string[] = [];
  for (const rawLine of block.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (line.length === 0 || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'id') id = value;
    else if (field === 'event') event = value;
    else if (field === 'data') dataLines.push(value);
  }
  if (dataLines.length === 0) return null;
  return {
    ...(id !== undefined ? { id } : {}),
    ...(event !== undefined ? { event } : {}),
    data: dataLines.join('\n'),
  };
}

function createTestMcpServer(): OperatorMcpServer {
  return new OperatorMcpServer({
    toolSet: {
      tools: [
        {
          name: 'demo_echo',
          operatorMethodId: 'demo.echo',
          description: 'Echo a message',
          inputSchema: { type: 'object', properties: { msg: { type: 'string' }, streamProgress: { type: 'boolean' } } },
        },
      ],
      methodIdByToolName: new Map([['demo_echo', 'demo.echo']]),
    },
    invoke: async (_methodId, input, opts) => {
      if (input['streamProgress'] === true && opts.notify) {
        opts.notify('notifications/progress', { progress: 50, total: 100, message: 'halfway' });
        opts.notify('notifications/progress', { progress: 100, total: 100, message: 'complete' });
      }
      return { echoed: input['msg'] ?? '' };
    },
    resources: {
      listResources: () => [],
      readResource: () => null,
    },
  });
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

describe('Universal MCP Server (Every Flavor)', () => {
  test('negotiates all 5 MCP protocol revisions cleanly on stdio and HTTP', async () => {
    const expectedRevisions = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25', '2026-07-28'] as const;
    expect(SERVED_MCP_PROTOCOL_VERSIONS).toEqual(expectedRevisions);

    const server = createTestMcpServer();

    // 1. Stdio negotiation across all 5 revisions + unknown fallback + server/discover + resources/templates/list
    const inboundLines: string[] = [
      ...expectedRevisions.map((ver, idx) =>
        JSON.stringify({ jsonrpc: '2.0', id: idx + 1, method: 'initialize', params: { protocolVersion: ver } })),
      JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'initialize', params: { protocolVersion: '1999-01-01' } }),
      JSON.stringify({ jsonrpc: '2.0', id: 101, method: 'server/discover', params: { protocolVersion: '2025-11-25' } }),
      JSON.stringify({ jsonrpc: '2.0', id: 102, method: 'resources/templates/list', params: {} }),
    ];
    const outboundLines: string[] = [];
    async function* lineSource(): AsyncIterable<string> {
      for (const line of inboundLines) yield line;
    }
    await serveOperatorMcp(server, {
      lines: lineSource(),
      write: (line) => { outboundLines.push(line.trim()); },
    });

    const parsedById = new Map<number, { result?: Record<string, unknown> }>();
    for (const raw of outboundLines) {
      const msg = JSON.parse(raw) as { id: number; result?: Record<string, unknown> };
      parsedById.set(msg.id, msg);
    }
    for (let i = 0; i < expectedRevisions.length; i += 1) {
      expect(parsedById.get(i + 1)?.result?.['protocolVersion']).toBe(expectedRevisions[i]);
    }
    expect(parsedById.get(100)?.result?.['protocolVersion']).toBe(DEFAULT_MCP_PROTOCOL_VERSION);
    expect(parsedById.get(101)?.result?.['protocolVersion']).toBe('2025-11-25');
    expect(parsedById.get(102)?.result?.['resourceTemplates']).toEqual([]);

    // 2. HTTP negotiation across all 5 revisions via MCP-Protocol-Version + initialize/server/discover
    const handler = createStreamableHttpMcpHandler(server, { heartbeatIntervalMs: 0 });
    cleanups.push(() => handler.close());

    for (const ver of expectedRevisions) {
      const initRes = await handler(new Request('http://127.0.0.1/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': ver,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: `init-${ver}`, method: 'initialize', params: { protocolVersion: ver } }),
      }));
      expect(initRes.status).toBe(200);
      expect(initRes.headers.get('MCP-Protocol-Version')).toBe(ver);
      const sid = initRes.headers.get('Mcp-Session-Id');
      expect(typeof sid).toBe('string');
      expect(sid!.length).toBeGreaterThanOrEqual(24);
      const body = await initRes.json() as { result: { protocolVersion: string } };
      expect(body.result.protocolVersion).toBe(ver);
    }

    // Reject unknown MCP-Protocol-Version header with 400
    const badVerRes = await handler(new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2099-01-01',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'bad', method: 'ping' }),
    }));
    expect(badVerRes.status).toBe(400);
  });

  test('Streamable HTTP enforces stateful Mcp-Session-Id, GET /mcp SSE + Last-Event-ID replay, DELETE teardown, TTL/cap, and Origin 403', async () => {
    let clockMs = 1_700_000_000_000;
    const server = createTestMcpServer();
    const handler = createStreamableHttpMcpHandler(server, {
      allowedOrigins: new Set(['http://127.0.0.1:4193']),
      maxSessions: 2,
      sessionTtlMs: 60_000,
      maxReplayEvents: 16,
      heartbeatIntervalMs: 0,
      now: () => clockMs,
      resolveOwnerKey: (req) => req.headers.get('x-test-principal') ?? undefined,
    });
    cleanups.push(() => handler.close());

    // Origin DNS-rebinding defense returns 403 across GET, POST, and DELETE
    for (const method of ['GET', 'POST', 'DELETE'] as const) {
      const blocked = await handler(new Request('http://127.0.0.1/mcp', {
        method,
        headers: {
          Origin: 'https://attacker.example',
          Accept: 'text/event-stream',
          ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(method === 'POST' ? { body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) } : {}),
      }));
      expect(blocked.status).toBe(403);
    }
    const nullOrigin = await handler(new Request('http://127.0.0.1/mcp', {
      method: 'GET',
      headers: { Origin: 'null', Accept: 'text/event-stream' },
    }));
    expect(nullOrigin.status).toBe(403);

    // Initialize creates a stateful session bound to principal-a
    const initRes = await handler(new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://127.0.0.1:4193',
        'x-test-principal': 'principal-a',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }),
    }));
    expect(initRes.status).toBe(200);
    const sessionId = initRes.headers.get('Mcp-Session-Id')!;
    expect(sessionId).toBeTruthy();

    // Another principal cannot use principal-a's Mcp-Session-Id
    const hijackRes = await handler(new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': sessionId,
        'x-test-principal': 'principal-b',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
    }));
    expect(hijackRes.status).toBe(404);

    // Open GET /mcp standalone SSE stream for the session
    const sseAbort = new AbortController();
    const sseRes = await handler(new Request('http://127.0.0.1/mcp', {
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        Origin: 'http://127.0.0.1:4193',
        'Mcp-Session-Id': sessionId,
        'x-test-principal': 'principal-a',
      },
      signal: sseAbort.signal,
    }));
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('Content-Type')).toBe('text/event-stream');
    expect(sseRes.headers.get('Mcp-Session-Id')).toBe(sessionId);
    const sseReader = new SseReader(sseRes);
    cleanups.push(() => sseReader.cancel());

    // Emit server-initiated notifications and verify monotonic event IDs arrive live
    const [id1] = handler.sessions.emitNotification('notifications/tools/list_changed', {}, { sessionId });
    const [id2] = handler.sessions.emitNotification('notifications/progress', { progress: 1, total: 2 }, { sessionId });
    expect(id1).toBeDefined();
    expect(id2).toBeDefined();
    expect(id1).not.toBe(id2);

    const live1 = await sseReader.nextEvent();
    const live2 = await sseReader.nextEvent();
    expect(live1?.id).toBe(id1);
    expect(JSON.parse(live1!.data)).toEqual({ jsonrpc: '2.0', method: 'notifications/tools/list_changed', params: {} });
    expect(live2?.id).toBe(id2);
    expect(JSON.parse(live2!.data)).toEqual({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1, total: 2 } });

    // Disconnect first stream, emit a 3rd notification while disconnected, then reconnect with Last-Event-ID: id1
    sseAbort.abort();
    await sseReader.cancel();

    const [id3] = handler.sessions.emitNotification('notifications/progress', { progress: 2, total: 2 }, { sessionId });
    const resumeAbort = new AbortController();
    const resumeRes = await handler(new Request('http://127.0.0.1/mcp', {
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        'Mcp-Session-Id': sessionId,
        'Last-Event-ID': id1!,
        'x-test-principal': 'principal-a',
      },
      signal: resumeAbort.signal,
    }));
    expect(resumeRes.status).toBe(200);
    const resumeReader = new SseReader(resumeRes);
    cleanups.push(() => resumeReader.cancel());

    const replayed2 = await resumeReader.nextEvent();
    const replayed3 = await resumeReader.nextEvent();
    expect(replayed2?.id).toBe(id2);
    expect(replayed3?.id).toBe(id3);
    expect(JSON.parse(replayed3!.data)).toEqual({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 2, total: 2 } });

    // DELETE /mcp tears down the session and closes the open SSE stream; unknown session returns 404
    const delUnknown = await handler(new Request('http://127.0.0.1/mcp', {
      method: 'DELETE',
      headers: { 'Mcp-Session-Id': 'does-not-exist', 'x-test-principal': 'principal-a' },
    }));
    expect(delUnknown.status).toBe(404);

    const delOk = await handler(new Request('http://127.0.0.1/mcp', {
      method: 'DELETE',
      headers: { 'Mcp-Session-Id': sessionId, 'x-test-principal': 'principal-a' },
    }));
    expect(delOk.status).toBe(204);
    expect(await resumeReader.nextEvent()).toBeNull();

    // Subsequent request with terminated session id returns 404
    const afterDelete = await handler(new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sessionId, 'x-test-principal': 'principal-a' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
    }));
    expect(afterDelete.status).toBe(404);

    // Bounded maxSessions cap (2) refuses 3rd concurrent session with 503, then TTL expiry frees capacity
    const s1 = await handler(new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-principal': 'principal-a' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 's1', method: 'initialize', params: { protocolVersion: '2025-11-25' } }),
    }));
    const s2 = await handler(new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-principal': 'principal-a' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 's2', method: 'initialize', params: { protocolVersion: '2025-11-25' } }),
    }));
    const s3 = await handler(new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-principal': 'principal-a' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 's3', method: 'initialize', params: { protocolVersion: '2025-11-25' } }),
    }));
    expect(s1.status).toBe(200);
    expect(s2.status).toBe(200);
    expect(s3.status).toBe(503);

    // Advance deterministic clock past TTL (60s) -> expired session returns 404 and new session succeeds
    clockMs += 60_001;
    const expiredId = s1.headers.get('Mcp-Session-Id')!;
    const expiredUse = await handler(new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': expiredId, 'x-test-principal': 'principal-a' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'exp', method: 'ping' }),
    }));
    expect(expiredUse.status).toBe(404);

    const s4 = await handler(new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-principal': 'principal-a' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 's4', method: 'initialize', params: { protocolVersion: '2025-11-25' } }),
    }));
    expect(s4.status).toBe(200);
  });

  test('POST /mcp responds with text/event-stream when Accept prefers SSE or notifications stream, preserving application/json default', async () => {
    const server = createTestMcpServer();
    const handler = createStreamableHttpMcpHandler(server, { heartbeatIntervalMs: 0 });
    cleanups.push(() => handler.close());

    // 1. JSON-only client receives application/json default
    const jsonRes = await handler(new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'json-1',
        method: 'tools/call',
        params: { name: 'demo_echo', arguments: { msg: 'plain' } },
      }),
    }));
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers.get('Content-Type')).toBe('application/json');
    const jsonBody = await jsonRes.json() as { id: string; result: { content: Array<{ text: string }> } };
    expect(jsonBody.id).toBe('json-1');
    expect(jsonBody.result.content[0]!.text).toContain('plain');

    // 2. Client preferring text/event-stream receives SSE frames with monotonic event IDs
    const ssePreferredRes = await handler(new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'sse-1',
        method: 'tools/call',
        params: { name: 'demo_echo', arguments: { msg: 'streamed', streamProgress: true } },
      }),
    }));
    expect(ssePreferredRes.status).toBe(200);
    expect(ssePreferredRes.headers.get('Content-Type')).toBe('text/event-stream');
    const sseEvents = await new SseReader(ssePreferredRes).readAll();
    expect(sseEvents).toHaveLength(3);
    expect(sseEvents.every((ev) => typeof ev.id === 'string' && ev.id.length > 0)).toBe(true);
    expect(new Set(sseEvents.map((ev) => ev.id)).size).toBe(3);
    expect(JSON.parse(sseEvents[0]!.data)).toEqual({
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: { progress: 50, total: 100, message: 'halfway' },
    });
    expect(JSON.parse(sseEvents[1]!.data)).toEqual({
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: { progress: 100, total: 100, message: 'complete' },
    });
    const finalReply = JSON.parse(sseEvents[2]!.data) as { id: string; result: { content: Array<{ text: string }> } };
    expect(finalReply.id).toBe('sse-1');
    expect(finalReply.result.content[0]!.text).toContain('streamed');

    // 3. Client accepting both application/json and text/event-stream gets JSON when silent, SSE when notifications fire
    const dualSilent = await handler(new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'dual-silent',
        method: 'tools/call',
        params: { name: 'demo_echo', arguments: { msg: 'quiet' } },
      }),
    }));
    expect(dualSilent.status).toBe(200);
    expect(dualSilent.headers.get('Content-Type')).toBe('application/json');

    const dualStreaming = await handler(new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'dual-stream',
        method: 'tools/call',
        params: { name: 'demo_echo', arguments: { msg: 'noisy', streamProgress: true } },
      }),
    }));
    expect(dualStreaming.status).toBe(200);
    expect(dualStreaming.headers.get('Content-Type')).toBe('text/event-stream');
    const dualEvents = await new SseReader(dualStreaming).readAll();
    expect(dualEvents).toHaveLength(3);
    expect((JSON.parse(dualEvents[2]!.data) as { id: string }).id).toBe('dual-stream');
  });

  test('Legacy 2024-11-05 HTTP+SSE handles endpoint handshake, message delivery, unknown session 404, Origin 403, and daemon route manifest coverage', async () => {
    const server = createTestMcpServer();
    const universal = createUniversalHttpMcpHandler(server, {
      allowedOrigins: new Set(['http://127.0.0.1:4193']),
      maxBodyBytes: 256,
      heartbeatIntervalMs: 0,
    });
    cleanups.push(() => universal.close());

    // Verify Origin DNS-rebinding defense on both legacy endpoints
    expect((await universal.handle(new Request('http://127.0.0.1/mcp/sse', {
      method: 'GET',
      headers: { Origin: 'https://evil.example' },
    }))).status).toBe(403);
    expect((await universal.handle(new Request('http://127.0.0.1/mcp/messages?sessionId=abc', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    }))).status).toBe(403);

    // Unknown session id returns 404
    const unknownPost = await universal.handle(new Request('http://127.0.0.1/mcp/messages?sessionId=nonexistent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    }));
    expect(unknownPost.status).toBe(404);

    // 1. Open GET /mcp/sse -> immediately receives `event: endpoint` with `/mcp/messages?sessionId=...`
    const sseAbort = new AbortController();
    const sseRes = await universal.handle(new Request('http://127.0.0.1/mcp/sse', {
      method: 'GET',
      headers: { Origin: 'http://127.0.0.1:4193' },
      signal: sseAbort.signal,
    }));
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('Content-Type')).toBe('text/event-stream');
    const reader = new SseReader(sseRes);
    cleanups.push(() => reader.cancel());

    const endpointEvent = await reader.nextEvent();
    expect(endpointEvent?.event).toBe('endpoint');
    expect(endpointEvent?.data.startsWith('/mcp/messages?sessionId=')).toBe(true);
    const messagesUrl = `http://127.0.0.1${endpointEvent!.data}`;

    // Oversized body (> 256 bytes) is rejected with 413
    const oversized = await universal.handle(new Request(messagesUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'big', method: 'ping', params: { pad: 'x'.repeat(400) } }),
    }));
    expect(oversized.status).toBe(413);

    // 2. POST /mcp/messages?sessionId=... -> returns 202 Accepted and delivers response onto SSE stream
    const initPost = await universal.handle(new Request(messagesUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:4193' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'legacy-init',
        method: 'initialize',
        params: { protocolVersion: '2024-11-05' },
      }),
    }));
    expect(initPost.status).toBe(202);

    const initEvent = await reader.nextEvent();
    expect(initEvent?.event).toBe('message');
    const initReply = JSON.parse(initEvent!.data) as { id: string; result: { protocolVersion: string } };
    expect(initReply.id).toBe('legacy-init');
    expect(initReply.result.protocolVersion).toBe('2024-11-05');

    // 3. Tool call with progress notifications delivers notifications + response onto SSE stream
    const callPost = await universal.handle(new Request(messagesUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'legacy-call',
        method: 'tools/call',
        params: { name: 'demo_echo', arguments: { msg: 'legacy-ok', streamProgress: true } },
      }),
    }));
    expect(callPost.status).toBe(202);

    const p1 = await reader.nextEvent();
    const p2 = await reader.nextEvent();
    const callReplyEv = await reader.nextEvent();
    expect(JSON.parse(p1!.data)).toEqual({
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: { progress: 50, total: 100, message: 'halfway' },
    });
    expect(JSON.parse(p2!.data)).toEqual({
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: { progress: 100, total: 100, message: 'complete' },
    });
    const callReply = JSON.parse(callReplyEv!.data) as { id: string; result: { content: Array<{ text: string }> } };
    expect(callReply.id).toBe('legacy-call');
    expect(callReply.result.content[0]!.text).toContain('legacy-ok');

    // 4. Closing SSE stream removes session so subsequent POST returns 404
    sseAbort.abort();
    await reader.cancel();
    const afterClose = await universal.handle(new Request(messagesUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'after', method: 'ping' }),
    }));
    expect(afterClose.status).toBe(404);

    // 5. `/api/mcp/sse` emits `/api/mcp/messages?sessionId=...` endpoint path
    const apiSseAbort = new AbortController();
    const apiSseRes = await universal.handle(new Request('http://127.0.0.1/api/mcp/sse', {
      method: 'GET',
      signal: apiSseAbort.signal,
    }));
    expect(apiSseRes.status).toBe(200);
    const apiReader = new SseReader(apiSseRes);
    cleanups.push(() => {
      apiSseAbort.abort();
      return apiReader.cancel();
    });
    const apiEndpointEv = await apiReader.nextEvent();
    expect(apiEndpointEv?.event).toBe('endpoint');
    expect(apiEndpointEv?.data.startsWith('/api/mcp/messages?sessionId=')).toBe(true);

    // Standalone createLegacyHttpSseMcpHandler also rejects missing sessionId with 400
    const standaloneLegacy = createLegacyHttpSseMcpHandler(server, { heartbeatIntervalMs: 0 });
    cleanups.push(() => standaloneLegacy.close());
    expect((await standaloneLegacy.handleMessages(new Request('http://127.0.0.1/mcp/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    }))).status).toBe(400);

    // 6. All 10 universal MCP HTTP routes are declared in the daemon route manifest
    const requiredManifestRoutes: readonly [string, string][] = [
      ['GET', '/mcp'],
      ['POST', '/mcp'],
      ['DELETE', '/mcp'],
      ['GET', '/api/mcp'],
      ['POST', '/api/mcp'],
      ['DELETE', '/api/mcp'],
      ['GET', '/mcp/sse'],
      ['POST', '/mcp/messages'],
      ['GET', '/api/mcp/sse'],
      ['POST', '/api/mcp/messages'],
    ];
    for (const [method, path] of requiredManifestRoutes) {
      expect(declaredRoute(method, path)).not.toBeNull();
    }
  });

  test('isolates SSE replay per owner-verified session, fails closed on missing owner or mismatched Host, enforces stream caps/backpressure/TTL heartbeat expiry, and cancels POST SSE streams', async () => {
    let clockMs = 1_700_000_000_000;
    const server = createTestMcpServer();
    const universal = createUniversalHttpMcpHandler(server, {
      allowedOrigins: new Set(['http://127.0.0.1:4193']),
      maxSessions: 8,
      maxStreams: 3,
      maxStreamsPerSession: 2,
      sseHighWaterMark: 2,
      sessionTtlMs: 1_000,
      heartbeatIntervalMs: 0,
      now: () => clockMs,
      resolveOwnerKey: (req) => req.headers.get('x-test-principal') ?? undefined,
    });
    cleanups.push(() => universal.close());

    // 1. W3-3C-3: Host header validation when Origin is absent (DNS-rebinding defense)
    expect((await universal.handle(new Request('http://127.0.0.1:4193/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Host: 'attacker.rebind.invalid:4193',
        'x-test-principal': 'principal-a',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'host-bad', method: 'ping' }),
    }))).status).toBe(403);
    expect((await universal.handle(new Request('http://127.0.0.1:4193/mcp/sse', {
      method: 'GET',
      headers: {
        Host: '127.0.0.1:9999',
        'x-test-principal': 'principal-a',
      },
    }))).status).toBe(403);
    expect((await universal.handle(new Request('http://127.0.0.1:4193/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Host: '127.0.0.1:4193',
        'x-test-principal': 'principal-a',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'host-ok', method: 'ping' }),
    }))).status).toBe(200);

    // 2. W3-3C-3: Fail closed (401) when resolveOwnerKey is configured and returns undefined
    expect((await universal.handle(new Request('http://127.0.0.1:4193/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Host: '127.0.0.1:4193' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'no-auth', method: 'ping' }),
    }))).status).toBe(401);
    expect((await universal.handle(new Request('http://127.0.0.1:4193/mcp', {
      method: 'GET',
      headers: { Accept: 'text/event-stream', Host: '127.0.0.1:4193' },
    }))).status).toBe(401);
    expect((await universal.handle(new Request('http://127.0.0.1:4193/mcp/sse', {
      method: 'GET',
      headers: { Host: '127.0.0.1:4193' },
    }))).status).toBe(401);
    expect((await universal.handle(new Request('http://127.0.0.1:4193/mcp/messages?sessionId=abc', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Host: '127.0.0.1:4193' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    }))).status).toBe(401);

    // Unconditional ownerKey equality: ownerless session is never usable by a named principal
    const ownerless = universal.streamableSessions.createSession('2025-11-25');
    expect(ownerless).not.toBeNull();
    expect(universal.streamableSessions.getSession(ownerless!.id, 'principal-b')).toBeNull();
    expect(universal.streamableSessions.terminateSession(ownerless!.id, 'principal-b')).toBe(false);
    expect(universal.streamableSessions.terminateSession(ownerless!.id, undefined)).toBe(true);

    // 3. W3-3C-1 [CRITICAL]: Stateless POST SSE responses NEVER leak into globalChannel replay
    const statelessSse = await universal.handle(new Request('http://127.0.0.1:4193/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Host: '127.0.0.1:4193',
        'x-test-principal': 'principal-a',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'secret-a',
        method: 'tools/call',
        params: { name: 'demo_echo', arguments: { msg: 'TOP-SECRET-PRINCIPAL-A', streamProgress: true } },
      }),
    }));
    expect(statelessSse.status).toBe(200);
    const statelessEvents = await new SseReader(statelessSse).readAll();
    expect(statelessEvents).toHaveLength(3);
    expect(statelessEvents[0]!.id?.startsWith('ephemeral:')).toBe(true);

    // Missing/terminated session also emits ephemeral ID and never stores in globalChannel
    const missingFrame = universal.streamableSessions.recordResponseFrame('does-not-exist', '{"secret":true}');
    expect(missingFrame.id.startsWith('ephemeral:')).toBe(true);

    // Principal B opening standalone GET /mcp with Last-Event-ID: global:0 or ephemeral:0 receives ZERO replayed events
    const probeAbort = new AbortController();
    const probeRes = await universal.handle(new Request('http://127.0.0.1:4193/mcp', {
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        Host: '127.0.0.1:4193',
        'Last-Event-ID': 'global:0',
        'x-test-principal': 'principal-b',
      },
      signal: probeAbort.signal,
    }));
    expect(probeRes.status).toBe(200);
    // Close stream immediately after opening; readAll() must yield zero events (no replayed frames from principal-a)
    probeAbort.abort();
    const probeEvents = await new SseReader(probeRes).readAll();
    expect(probeEvents).toEqual([]);

    // 4. W3-3C-2: Concurrent GET /mcp stream caps (maxStreamsPerSession=2, maxStreams=3)
    const initA = await universal.handle(new Request('http://127.0.0.1:4193/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Host: '127.0.0.1:4193', 'x-test-principal': 'principal-a' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'a1', method: 'initialize', params: { protocolVersion: '2025-11-25' } }),
    }));
    const sidA = initA.headers.get('Mcp-Session-Id')!;
    const initB = await universal.handle(new Request('http://127.0.0.1:4193/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Host: '127.0.0.1:4193', 'x-test-principal': 'principal-b' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'b1', method: 'initialize', params: { protocolVersion: '2025-11-25' } }),
    }));
    const sidB = initB.headers.get('Mcp-Session-Id')!;

    // Cross-principal GET /mcp with sidA returns 404 (never falls back to globalChannel)
    expect((await universal.handle(new Request('http://127.0.0.1:4193/mcp', {
      method: 'GET',
      headers: { Accept: 'text/event-stream', Host: '127.0.0.1:4193', 'Mcp-Session-Id': sidA, 'x-test-principal': 'principal-b' },
    }))).status).toBe(404);

    const a1Abort = new AbortController();
    const a2Abort = new AbortController();
    const b1Abort = new AbortController();
    const streamA1 = await universal.handle(new Request('http://127.0.0.1:4193/mcp', {
      method: 'GET',
      headers: { Accept: 'text/event-stream', Host: '127.0.0.1:4193', 'Mcp-Session-Id': sidA, 'x-test-principal': 'principal-a' },
      signal: a1Abort.signal,
    }));
    const streamA2 = await universal.handle(new Request('http://127.0.0.1:4193/mcp', {
      method: 'GET',
      headers: { Accept: 'text/event-stream', Host: '127.0.0.1:4193', 'Mcp-Session-Id': sidA, 'x-test-principal': 'principal-a' },
      signal: a2Abort.signal,
    }));
    expect(streamA1.status).toBe(200);
    expect(streamA2.status).toBe(200);
    // 3rd stream for session A exceeds maxStreamsPerSession=2 -> 503
    expect((await universal.handle(new Request('http://127.0.0.1:4193/mcp', {
      method: 'GET',
      headers: { Accept: 'text/event-stream', Host: '127.0.0.1:4193', 'Mcp-Session-Id': sidA, 'x-test-principal': 'principal-a' },
    }))).status).toBe(503);

    // Session B can still open stream #3 globally -> 200; 4th global stream -> 503
    const streamB1 = await universal.handle(new Request('http://127.0.0.1:4193/mcp', {
      method: 'GET',
      headers: { Accept: 'text/event-stream', Host: '127.0.0.1:4193', 'Mcp-Session-Id': sidB, 'x-test-principal': 'principal-b' },
      signal: b1Abort.signal,
    }));
    expect(streamB1.status).toBe(200);
    expect((await universal.handle(new Request('http://127.0.0.1:4193/mcp', {
      method: 'GET',
      headers: { Accept: 'text/event-stream', Host: '127.0.0.1:4193', 'Mcp-Session-Id': sidB, 'x-test-principal': 'principal-b' },
    }))).status).toBe(503);

    // 5. W3-3C-2: Bounded backpressure queue closes stalled consumer when desiredSize <= 0 (highWaterMark=2)
    //    streamA1 & streamA2 have not been read (each already has ': connected\n\n' queued).
    //    Emitting 2 notifications fills queue (desiredSize=0) then trips backpressure -> closes both stalled streams!
    universal.streamableSessions.emitNotification('notifications/progress', { n: 1 }, { sessionId: sidA });
    universal.streamableSessions.emitNotification('notifications/progress', { n: 2 }, { sessionId: sidA });
    // Now stalled streams were closed & slots freed, so a fresh stream on sidA succeeds (200)
    const afterBackpressureAbort = new AbortController();
    const afterBackpressure = await universal.handle(new Request('http://127.0.0.1:4193/mcp', {
      method: 'GET',
      headers: { Accept: 'text/event-stream', Host: '127.0.0.1:4193', 'Mcp-Session-Id': sidA, 'x-test-principal': 'principal-a' },
      signal: afterBackpressureAbort.signal,
    }));
    expect(afterBackpressure.status).toBe(200);
    afterBackpressureAbort.abort();
    b1Abort.abort();
    a1Abort.abort();
    a2Abort.abort();

    // Legacy SSE backpressure closes stalled consumer and removes its session
    const legacyStalled = await universal.handle(new Request('http://127.0.0.1:4193/mcp/sse', {
      method: 'GET',
      headers: { Host: '127.0.0.1:4193', 'x-test-principal': 'principal-a' },
    }));
    expect(legacyStalled.status).toBe(200);
    expect(universal.legacySessions.sessionCount).toBe(1);
    universal.legacySessions.emitNotification('notifications/progress', { n: 1 });
    universal.legacySessions.emitNotification('notifications/progress', { n: 2 });
    expect(universal.legacySessions.sessionCount).toBe(0);

    // 6. W3-3C-2: Heartbeat interval checks session TTL expiry and closes expired SSE stream
    let hbClockMs = 1_700_000_000_000;
    const hbHandler = createStreamableHttpMcpHandler(server, {
      sessionTtlMs: 10,
      heartbeatIntervalMs: 5,
      now: () => hbClockMs,
    });
    cleanups.push(() => hbHandler.close());
    const hbInit = await hbHandler(new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'hb', method: 'initialize', params: { protocolVersion: '2025-11-25' } }),
    }));
    const hbSid = hbInit.headers.get('Mcp-Session-Id')!;
    const hbStreamRes = await hbHandler(new Request('http://127.0.0.1/mcp', {
      method: 'GET',
      headers: { Accept: 'text/event-stream', 'Mcp-Session-Id': hbSid },
    }));
    expect(hbStreamRes.status).toBe(200);
    const hbReader = new SseReader(hbStreamRes);
    cleanups.push(() => hbReader.cancel());
    // Advance clock past TTL; the heartbeat timer fires, detects TTL expiry, and closes the stream
    hbClockMs += 50;
    expect(await hbReader.nextEvent()).toBeNull();
    expect(hbHandler.sessions.sessionCount).toBe(0);

    // 7. W3-3C-2: POST /mcp SSE cancel() stops remaining batch execution when consumer cancels
    let invokeCount = 0;
    let releaseFirstCall!: () => void;
    const firstCallEntered = new Promise<void>((resolve) => {
      releaseFirstCall = resolve;
    });
    let resumeFirstCall!: () => void;
    const waitFirstCall = new Promise<void>((resolve) => {
      resumeFirstCall = resolve;
    });
    const slowServer = new OperatorMcpServer({
      toolSet: {
        tools: [{
          name: 'slow_step',
          operatorMethodId: 'demo.slow',
          description: 'Slow step',
          inputSchema: { type: 'object', properties: {} },
        }],
        methodIdByToolName: new Map([['slow_step', 'demo.slow']]),
      },
      invoke: async () => {
        invokeCount += 1;
        if (invokeCount === 1) {
          releaseFirstCall();
          await waitFirstCall;
        }
        return { step: invokeCount };
      },
      resources: { listResources: () => [], readResource: () => null },
    });
    const cancelHandler = createStreamableHttpMcpHandler(slowServer, { heartbeatIntervalMs: 0 });
    cleanups.push(() => cancelHandler.close());
    const postSseRes = await cancelHandler(new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'slow_step', arguments: {} } },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'slow_step', arguments: {} } },
      ]),
    }));
    expect(postSseRes.status).toBe(200);
    await firstCallEntered;
    await postSseRes.body!.cancel();
    resumeFirstCall();
    // Flush microtasks so the batch loop exits after noticing closed=true from cancel()
    await Promise.resolve();
    await Promise.resolve();
    expect(invokeCount).toBe(1);
  });
});
