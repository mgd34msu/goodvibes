import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JudgmentPort } from '@goodvibes/judgment';
import { ToolRegistry } from '@goodvibes/tools-core';
import {
  buildJudgedViews,
  classifyProviderFailure,
  compactStructured,
  CompactionManager,
  CompactionSnapshotStore,
  defaultResolveEndpoint,
  distillConversation,
  isContextSizeExceededError,
  ModelCatalogService,
  NativeAgentDriver,
  parseLocalEnvEndpoints,
  pathsOverlap,
  ProviderHealthTracker,
  ProviderHttpError,
} from './index.ts';
import { classifyResponseStream, readSseLines } from './wire-shared.ts';
import { callOpenAiCompatible } from './wire-openai-chat.ts';
import { callAnthropic } from './wire-anthropic.ts';

const publicDns = async (): Promise<Array<{ address: string; family: 4 | 6 }>> => [
  { address: '93.184.216.34', family: 4 },
];

describe('driver-native compaction redaction, retry classification, wire SSE/tool assembly & local endpoint routing', () => {
  test('CompactionSnapshotStore, compactStructured, distillConversation, and buildJudgedViews redact vault & pattern secrets', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-d4-05-'));
    try {
      const vaultSecret = 'vault_custom_secret_marker_987654321';
      const secretValuesProvider = (): readonly string[] => [vaultSecret];
      const store = new CompactionSnapshotStore({ snapshotDir: dir, secretValuesProvider });

      const sensitiveMsgs = [
        {
          role: 'user' as const,
          content: `Deploy with ${vaultSecret} and Bearer synthetic_bearer_value_abcdef123456`,
        },
        {
          role: 'assistant' as const,
          content: `Calling tool with ${vaultSecret}`,
          toolCalls: [
            {
              id: 'tc-sec-1',
              name: 'write',
              arguments: JSON.stringify({ path: '.env', content: `SECRET=${vaultSecret}` }),
            },
          ],
          thinkingBlocks: [{ thinking: `Internal thought containing ${vaultSecret}` }],
        },
        {
          role: 'tool' as const,
          toolCallId: 'tc-sec-1',
          toolName: 'write',
          content: `Wrote ${vaultSecret}`,
        },
        {
          role: 'user' as const,
          content: 'Continue with the deployment checklist.',
        },
        {
          role: 'assistant' as const,
          content: 'Ready for next step.',
        },
      ];

      // 1. Snapshot disk persistence redacts content, toolCalls[].arguments, thinkingBlocks, and lineage.originalTask
      const snap = store.save({
        sessionId: 'sess-sec',
        timestamp: Date.now(),
        trigger: 'auto',
        strategy: 'autocompact',
        messagesBefore: sensitiveMsgs.length,
        messagesAfter: 2,
        tokensBeforeEstimate: 500,
        tokensAfterEstimate: 100,
        before: sensitiveMsgs,
        lineage: { originalTask: `Task with ${vaultSecret}`, entries: [`Prior ${vaultSecret}`] },
      });
      const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
      expect(files.length).toBe(1);
      const rawOnDisk = readFileSync(join(dir, files[0]!), 'utf8');
      expect(rawOnDisk).not.toContain(vaultSecret);
      expect(rawOnDisk).not.toContain('synthetic_bearer_value_abcdef123456');
      expect(JSON.stringify(snap)).not.toContain(vaultSecret);

      // 2. buildJudgedViews redacts both content and toolCalls[].arguments
      const views = buildJudgedViews(sensitiveMsgs, [{ role: 'user', content: `Summary ${vaultSecret}` }], [vaultSecret]);
      expect(views.source).not.toContain(vaultSecret);
      expect(views.written).not.toContain(vaultSecret);
      expect(views.compacted).not.toContain(vaultSecret);

      // 3. compactStructured redacts summaries
      const structured = await compactStructured(sensitiveMsgs, {
        contextWindow: 4_000,
        secretValuesProvider,
      });
      expect(structured.summary).not.toContain(vaultSecret);
      expect(structured.summary).not.toContain('synthetic_bearer_value_abcdef123456');

      // 4. distillConversation redacts transcript BEFORE sending to callDistiller AND redacts output
      let seenTranscript = '';
      const distilled = await distillConversation(sensitiveMsgs, {
        contextWindow: 4_000,
        secretValuesProvider,
        callDistiller: async ({ transcript }) => {
          seenTranscript = transcript;
          return [
            '## Task State',
            `Echoed ${vaultSecret}`,
            '## Decisions Made',
            'None',
            '## Open Threads',
            'None',
            '## Key References',
            '.env',
          ].join('\n');
        },
      });
      expect(seenTranscript).not.toContain(vaultSecret);
      expect(seenTranscript).not.toContain('synthetic_bearer_value_abcdef123456');
      expect(distilled.summary).not.toContain(vaultSecret);

      // 5. CompactionManager.run propagates redaction to snapshot + boundary commit
      const mgr = new CompactionManager({
        sessionId: 'sess-sec-mgr',
        contextWindow: 4_000,
        snapshotStore: store,
        secretValuesProvider,
      });
      const longMsgs = [
        ...sensitiveMsgs,
        ...Array.from({ length: 10 }, (_, i) => ({
          role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
          content: `Turn ${i} padding ${'x'.repeat(200)} ${vaultSecret}`,
        })),
      ];
      const runOut = await mgr.run({ messages: longMsgs, strategy: 'autocompact', trigger: 'manual' });
      expect(runOut.commit?.summary ?? '').not.toContain(vaultSecret);
      mgr.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('isContextSizeExceededError checks HTTP status before error code so 429/401/403/5xx are never misclassified', () => {
    for (const statusCode of [401, 403, 429, 500, 502, 503]) {
      for (const errorCode of ['request_too_large', 'context_length_exceeded', 'string_above_max_length']) {
        const err = new ProviderHttpError('Provider error', { statusCode, errorCode, body: '{"error":{"code":"request_too_large"}}' });
        expect(isContextSizeExceededError(err), `status=${statusCode} code=${errorCode}`).toBe(false);
      }
    }
    const rateLimit429 = new ProviderHttpError('TPM exceeded', { statusCode: 429, errorCode: 'request_too_large' });
    const classified = classifyProviderFailure(rateLimit429);
    expect(classified.category).toBe('rate_limit');
    expect(classified.retryable).toBe(true);

    // Valid context refusal statuses still classify as context_exceeded
    for (const statusCode of [400, 413, 422]) {
      const err = new ProviderHttpError('Too big', { statusCode, errorCode: 'context_length_exceeded' });
      expect(isContextSizeExceededError(err)).toBe(true);
    }
  });

  test('ProviderHealthTracker and NativeAgentDriver redact secrets from non-HTTP transport and fallback errors', async () => {
    const vaultSecret = 'vault_transport_secret_4455667788';
    const tracker = new ProviderHealthTracker({ secretValuesProvider: () => [vaultSecret] });
    tracker.recordCallOutcome('openai', new Error(`ECONNRESET https://proxy.example/?api_key=${vaultSecret}`), 1_000);
    tracker.recordUnreachable('anthropic', `Bearer synthetic_tok_99887766 ${vaultSecret}`, 1_000);

    const health = tracker.readHealth(1_500);
    expect(health['openai']?.reason).not.toContain(vaultSecret);
    expect(health['anthropic']?.reason).not.toContain(vaultSecret);
    expect(health['anthropic']?.reason).not.toContain('synthetic_tok_99887766');

    const driver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      secretValuesProvider: () => [vaultSecret],
      dnsLookupFn: publicDns,
      fallbackModels: ['anthropic/claude-sonnet-4-6'],
      resolveEndpoint: (model) =>
        model.startsWith('anthropic')
          ? { kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'test-anth' }
          : { kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-oai' },
      fetchImpl: async () => {
        throw new Error(`network failure carrying ${vaultSecret}`);
      },
    });
    const sess = await driver.startSession({ sessionId: 's-redact-fb', cwd: '/tmp/ws', model: 'openai/gpt-4.1' });
    let caughtMsg = '';
    try {
      await sess.sendTurn(
        'hi',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
    } catch (err) {
      caughtMsg = err instanceof Error ? err.message : String(err);
    }
    expect(caughtMsg).toContain('fallbacks failed');
    expect(caughtMsg).not.toContain(vaultSecret);
    expect(driver.providerHealth.readHealth()['openai']?.reason ?? '').not.toContain(vaultSecret);
    await sess.stop();
    driver.dispose();
  });

  test('readSseLines avoids O(N^2) blowup on multi-line data streams while preserving blank-line-free JSON flushing', async () => {
    // 1. Adversarial 50,000-line unclosed/malformed stream completes in linear time
    const enc = new TextEncoder();
    const hostileLines = ['data: {\n'];
    for (let i = 0; i < 50_000; i += 1) {
      hostileLines.push('data: }\n');
    }
    const hostilePayload = hostileLines.join('');
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(hostilePayload));
        c.close();
      },
    });
    const received: string[] = [];
    const t0 = performance.now();
    await readSseLines(stream, (d) => received.push(d));
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(1_500);
    expect(received[0]).toBe('{\n}');

    // 2. Legitimate multi-line JSON without blank line flushes cleanly
    const legitStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode('data: {"a":\ndata: 1}\ndata: {"b":2}\n\n'));
        c.close();
      },
    });
    const legitReceived: string[] = [];
    await readSseLines(legitStream, (d) => legitReceived.push(d));
    expect(legitReceived).toEqual(['{\n"a":\n1}'.replace('\n"a":', '"a":'), '{"b":2}']);
  });

  test('OpenAI Chat streaming handles late-arriving tool_call id and remapped wire index collisions cleanly', async () => {
    const sseBody = [
      // Late-arriving id on wire index 0: chunk 1 omits id, chunk 2 supplies id + rest of args
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'read', arguments: '{"path":' } }] } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_late_1', function: { arguments: '"a.ts"}' } }] } }] })}\n\n`,
      // Reused wire index 0 starts a second call (overflows into slot 1, incomplete JSON)
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_reuse_2', function: { name: 'write', arguments: '{"path":' } }] } }] })}\n\n`,
      // Unseen wire index 1 arrives WITHOUT id while slot 1 is already occupied by remapped index 0 -> must allocate slot 2
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 1, function: { name: 'grep', arguments: '{"q":"hi"}' } }] } }] })}\n\n`,
      // Finish remapped index 0 (slot 1)
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"b.ts"}' } }] } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
      'data: [DONE]\n\n',
    ].join('');

    const res = await callOpenAiCompatible(
      { kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key' },
      'openai/gpt-4.1',
      [{ role: 'user', content: 'run tools' }],
      [],
      { onDelta: () => {} },
      new AbortController().signal,
      async () => new Response(sseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    );

    expect(res.toolCalls).toHaveLength(3);
    expect(res.toolCalls[0]).toMatchObject({ id: 'call_late_1', name: 'read', args: { path: 'a.ts' } });
    expect(res.toolCalls[1]).toMatchObject({ id: 'call_reuse_2', name: 'write', args: { path: 'b.ts' } });
    expect(res.toolCalls[2]).toMatchObject({ name: 'grep', args: { q: 'hi' } });
    expect(res.toolCalls[2]!.id.length).toBeGreaterThan(0);
  });

  test('GOODVIBES_LOCAL_ENDPOINTS catalog models use colon-free IDs and route cleanly through inference', async () => {
    const env = { GOODVIBES_LOCAL_ENDPOINTS: 'http://127.0.0.1:9444/v1' };
    const parsedEps = parseLocalEnvEndpoints(env);
    expect(parsedEps).toHaveLength(1);
    expect(parsedEps[0]!.id).toBe('local-endpoint-127.0.0.1-9444');
    expect(parsedEps[0]!.id).not.toContain(':');

    const catalog = new ModelCatalogService({
      env,
      listProviders: () => [],
      discoverProviderModels: async () => [],
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.startsWith('http://127.0.0.1:9444/v1/models')) {
          return Response.json({ data: [{ id: 'my-local-coder' }] });
        }
        return new Response('not found', { status: 404 });
      },
    });
    await catalog.refresh({ includeModelsDev: false, force: true });
    const list = catalog.getSnapshot({ includeUnconfigured: false });
    const found = list.models.find((m) => m.id === 'local-endpoint-127.0.0.1-9444/my-local-coder');
    expect(found).toBeDefined();
    expect(found!.available).toBe(true);

    // defaultResolveEndpoint resolves that exact advertised model ID
    const resolved = defaultResolveEndpoint(found!.id, env);
    expect(resolved).toEqual({
      kind: 'custom',
      baseUrl: 'http://127.0.0.1:9444/v1',
      apiKey: 'local',
    });

    // NativeAgentDriver executes a turn using the exact catalog model ID
    let capturedUrl = '';
    let capturedModel = '';
    const driver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      env,
      maxRetries: 0,
      fetchImpl: async (input, init) => {
        capturedUrl = String(input);
        const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
        capturedModel = body.model ?? '';
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content: 'local-ok' } }],
        });
      },
    });
    const sess = await driver.startSession({ sessionId: 's-local-ep', cwd: '/tmp/ws', model: found!.id });
    const turn = await sess.sendTurn(
      'hello local',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(turn.content).toBe('local-ok');
    expect(capturedUrl).toBe('http://127.0.0.1:9444/v1/chat/completions');
    expect(capturedModel).toBe('my-local-coder');
    await sess.stop();
    driver.dispose();
  });

  test('pathsOverlap handles relative ancestor paths "." and ".." against relative descendants', () => {
    expect(pathsOverlap('.', 'src/app.ts')).toBe(true);
    expect(pathsOverlap('src/app.ts', '.')).toBe(true);
    expect(pathsOverlap('..', 'src/app.ts')).toBe(true);
    expect(pathsOverlap('..', '.')).toBe(true);
    expect(pathsOverlap('../..', '..')).toBe(true);
    expect(pathsOverlap('a/b/..', 'a/c.ts')).toBe(true);
    expect(pathsOverlap('src/a.ts', 'src/b.ts')).toBe(false);
    expect(pathsOverlap('../other/a.ts', 'src/b.ts')).toBe(false);
  });

  test('compactStructured propagates AbortError instead of swallowing aborts across judgment battery loops', async () => {
    const abortCtrl = new AbortController();
    let judgeCalls = 0;
    const abortingPort: JudgmentPort = {
      model: 'test-judge',
      async ask() {
        judgeCalls += 1;
        abortCtrl.abort();
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      },
    };
    const msgs = Array.from({ length: 24 }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `Fixed bug #${i} and actually changed approach ${'z'.repeat(200)}`,
    }));

    await expect(
      compactStructured(msgs, {
        contextWindow: 4_000,
        judgmentPort: abortingPort,
        signal: abortCtrl.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(judgeCalls).toBe(1);
  });

  test('concurrent NativeAgentDriver.startSession calls for the same sessionId leak zero PromptCacheWarmers', async () => {
    const driver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      resolveEndpoint: () => ({ kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'test-key' }),
      dnsLookupFn: publicDns,
    });
    const warmers = (driver as unknown as { readonly activeWarmers: Set<unknown> }).activeWarmers;
    const sessions = await Promise.all([
      driver.startSession({ sessionId: 'same-id', cwd: '/tmp/ws', model: 'anthropic/claude-sonnet-4-6' }),
      driver.startSession({ sessionId: 'same-id', cwd: '/tmp/ws', model: 'anthropic/claude-sonnet-4-6' }),
      driver.startSession({ sessionId: 'same-id', cwd: '/tmp/ws', model: 'anthropic/claude-sonnet-4-6' }),
    ]);
    expect(warmers.size).toBe(1);
    for (const s of sessions) {
      await s.stop();
    }
    expect(warmers.size).toBe(0);
    driver.dispose();
  });

  test('Anthropic streaming preserves pre-populated tool_use.input on content_block_start when no input_json_delta arrives', async () => {
    const sseBody = [
      `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 0 } } })}\n\n`,
      `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_prepop_1', name: 'read', input: { path: 'README.md', limit: 20 } } })}\n\n`,
      `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
    ].join('');

    const res = await callAnthropic(
      { kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'test-key' },
      'anthropic/claude-sonnet-4-6',
      [{ role: 'user', content: 'read readme' }],
      [],
      { onDelta: () => {} },
      new AbortController().signal,
      async () => new Response(sseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    );
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]).toEqual({
      id: 'toolu_prepop_1',
      name: 'read',
      args: { path: 'README.md', limit: 20 },
    });
  });

  test('classifyResponseStream classifies non-text/event-stream SSE with >256-byte leading comment padding as sse', async () => {
    const enc = new TextEncoder();
    const paddedComment = `: ${'k'.repeat(1024)}\ndata: {"ok":true}\n\n`;
    // Stream in 128-byte chunks so multiple reads are required past the old 256-byte cap
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        const bytes = enc.encode(paddedComment);
        for (let i = 0; i < bytes.length; i += 128) {
          c.enqueue(bytes.slice(i, i + 128));
        }
        c.close();
      },
    });
    const resp = new Response(body, { status: 200, headers: { 'content-type': 'text/plain' } });
    const classified = await classifyResponseStream(resp);
    expect(classified.kind).toBe('sse');
    const seen: string[] = [];
    await readSseLines(classified.stream!, (d) => seen.push(d));
    expect(seen).toEqual(['{"ok":true}']);
  });
});
