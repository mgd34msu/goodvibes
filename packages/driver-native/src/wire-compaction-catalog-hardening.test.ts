import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JudgmentPort } from '@goodvibes/judgment';
import { ToolRegistry } from '@goodvibes/tools-core';
import { computeUsageCostUsd, resolveModelPricing } from './catalog.ts';
import { CompactionSnapshotStore, estimateMessageTokens } from './compaction.ts';
import { NativeAgentDriver } from './index.ts';
import {
  buildSyntheticMultiProviderModels,
  ModelCatalogService,
  parseModelsDevApiJson,
} from './model-catalog-service.ts';
import { discoverProviderModelsLive, loadCustomProviders } from './provider-discovery.ts';
import { parseRetryAfterMs } from './retry.ts';
import { evaluateModelLimits, evaluateModelReadiness, routeDecisionWithBattery } from './routing-batteries.ts';
import { callAnthropic } from './wire-anthropic.ts';
import { callGemini } from './wire-gemini.ts';
import { callOpenAiCompatible, resolveOpenAiToolCallSlot } from './wire-openai-chat.ts';
import { callOpenAiResponses } from './wire-openai-responses.ts';
import { readSseLines } from './wire-shared.ts';
import { GitHubCopilotSessionManager, GoogleVertexAuthManager, OpenAiCodexAuthManager } from './cloud-auth.ts';

function sseResponse(events: readonly string[]): Response {
  const enc = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const ev of events) c.enqueue(enc.encode(ev));
        c.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
}

const publicDns = async () => [{ address: '93.184.216.34', family: 4 as const }];

describe('driver-native wire, compaction, routing, discovery & catalog hardening', () => {
  test('D4-H16 & D4-M12: OpenAI Responses adopts id-less call_id with existing itemId, defaults incomplete finishReason, and deduplicates output_text.done', async () => {
    const deltas: string[] = [];
    const res = await callOpenAiResponses(
      { kind: 'openai-responses', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key' },
      'openai/gpt-5',
      [{ role: 'user', content: 'run tool' }],
      [],
      { onDelta: (d) => deltas.push(d) },
      new AbortController().signal,
      async () => sseResponse([
        'data: {"type":"response.output_text.delta","item_id":"m1","output_index":0,"content_index":0,"delta":"Hello"}\n\n',
        // Mismatched output_index-only .done MUST NOT duplicate text
        'data: {"type":"response.output_text.done","output_index":0,"content_index":0,"text":"Hello"}\n\n',
        // Unkeyed .done MUST NOT duplicate text
        'data: {"type":"response.output_text.done","text":"Hello"}\n\n',
        // Id-less output_item.added followed by item_id args delta followed by both id+call_id done
        'data: {"type":"response.output_item.added","item":{"type":"function_call","call_id":"call_1","name":"write_file"}}\n\n',
        'data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"{\\"path\\":\\"a.txt\\"}"}\n\n',
        'data: {"type":"response.output_item.done","item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"write_file","arguments":"{\\"path\\":\\"a.txt\\"}"}}\n\n',
        // response.incomplete WITHOUT ev.response MUST still set finishReason='length'
        'data: {"type":"response.incomplete"}\n\n',
      ]),
    );
    expect(res.text).toBe('Hello');
    expect(deltas).toEqual(['Hello']);
    expect(res.toolCalls).toEqual([{ id: 'call_1', name: 'write_file', args: { path: 'a.txt' } }]);
    expect(res.finishReason).toBe('length');
  });

  test('D4-M9: Anthropic streaming finalizes overwritten blocks on reused index and protects active tool_use from missing-index thinking_delta', async () => {
    const res = await callAnthropic(
      { kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'test-key' },
      'anthropic/claude-sonnet-4-6',
      [{ role: 'user', content: 'hi' }],
      [],
      { onDelta: () => {}, onThinkingDelta: () => {} },
      new AbortController().signal,
      async () => sseResponse([
        'data: {"type":"message_start","message":{"usage":{"input_tokens":-10,"output_tokens":5}}}\n\n',
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu_1","name":"read_file"}}\n\n',
        // Missing index thinking_delta MUST NOT overwrite active tool_use at index 0
        'data: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"plan"}}\n\n',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"p\\":\\"x\\"}"}}\n\n',
        // Reused index 0 without content_block_stop MUST finalize tu_1 before starting tu_2
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu_2","name":"list_files","input":{"dir":"."}}}\n\n',
        'data: {"type":"content_block_stop","index":0}\n\n',
        'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":12}}\n\n',
        'data: {"type":"message_stop"}\n\n',
      ]),
    );
    expect(res.toolCalls.map((t) => t.name)).toEqual(['read_file', 'list_files']);
    expect(res.toolCalls[0]?.args).toEqual({ p: 'x' });
    expect(res.thinkingBlocks?.[0]?.thinking).toBe('plan');
    // Negative input_tokens rejected (D4-L9)
    expect(res.usage?.inputTokens).toBe(0);
    expect(res.usage?.outputTokens).toBe(12);
  });

  test('D4-M10: OpenAI Chat ignores trailing metadata-only repeat without id and separates parallel zero-arg calls sharing index and id', async () => {
    const pending = new Map<number, { id: string; name: string; args: string }>();
    const map = new Map<number, number>();
    const s1 = resolveOpenAiToolCallSlot(pending, { index: 0, id: 'call_0', function: { name: 'write_file', arguments: '{"a":1}' } }, map);
    pending.set(s1, { id: 'call_0', name: 'write_file', args: '{"a":1}' });
    // Trailing metadata-only repeat with omitted id MUST reuse same slot
    const s1Repeat = resolveOpenAiToolCallSlot(pending, { index: 0, function: { name: 'write_file', arguments: '' } }, map);
    expect(s1Repeat).toBe(s1);

    // Parallel zero-arg calls reusing index:0 & id:'call_0'
    const res = await callOpenAiCompatible(
      { kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key' },
      'openai/gpt-4.1',
      [{ role: 'user', content: 'run' }],
      [],
      { onDelta: () => {} },
      new AbortController().signal,
      async () => sseResponse([
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_0","function":{"name":"get_cwd","arguments":""}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_0","function":{"name":"list_files","arguments":"{}"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":-5,"completion_tokens":10}}\n\n',
        'data: [DONE]\n\n',
      ]),
    );
    expect(res.toolCalls.map((t) => t.name)).toEqual(['get_cwd', 'list_files']);
    expect(res.usage?.inputTokens).toBe(0);
    expect(res.usage?.outputTokens).toBe(10);
  });

  test('D4-L8 & D4-L9: readSseLines supports bare CR and split CRLF; parseRetryAfterMs never returns Infinity; Gemini rejects negative tokens', async () => {
    const enc = new TextEncoder();
    const got: string[] = [];
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode('data: {"a":1}\r\rdata: {"b":2}\r'));
        c.enqueue(enc.encode('\n\rdata: {"c":3}\r\n\r\n'));
        c.close();
      },
    });
    await readSseLines(stream, (d) => got.push(d));
    expect(got).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);

    expect(parseRetryAfterMs('1e307')).toBeUndefined();
    expect(parseRetryAfterMs('5')).toBe(5000);

    const gemRes = await callGemini(
      { kind: 'google', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'g-key' },
      'gemini/gemini-2.5-pro',
      [{ role: 'user', content: 'hi' }],
      [],
      { onDelta: () => {} },
      new AbortController().signal,
      async () => Response.json({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } }],
        usageMetadata: { promptTokenCount: -99, candidatesTokenCount: 7, cachedContentTokenCount: -3 },
      }),
    );
    expect(gemRes.usage?.inputTokens).toBe(0);
    expect(gemRes.usage?.outputTokens).toBe(7);
    expect(gemRes.usage?.cacheReadTokens).toBe(0);
  });

  test('D4-H15: post-compaction bookmark matches userMessageId and never deletes prior committed turn sharing [Turn Recall] prefix on failure', async () => {
    let callNum = 0;
    const driver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      maxContextChars: 450,
      dnsLookupFn: publicDns,
      resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key' }),
      fetchImpl: async () => {
        callNum += 1;
        if (callNum === 1) {
          return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'reply-1' } }] });
        }
        return new Response('server boom', { status: 500 });
      },
    });
    try {
      const sess = await driver.startSession({ sessionId: 's-h15', cwd: '/tmp', model: 'openai/gpt-4.1' });
      const cb = { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true };

      await sess.sendTurn(
        '[Turn Recall — Memory & Knowledge]\nFirst committed turn',
        { ...cb, userMessageId: 'u_turn_1', assistantMessageId: 'a_turn_1' } as Parameters<typeof sess.sendTurn>[1],
        new AbortController().signal,
      );

      // Oversized Turn 2 with identical 34-char prefix fails after proactive compaction folds it
      await expect(
        sess.sendTurn(
          `[Turn Recall — Memory & Knowledge]\n${'X'.repeat(900)}`,
          { ...cb, userMessageId: 'u_turn_2', assistantMessageId: 'a_turn_2' } as Parameters<typeof sess.sendTurn>[1],
          new AbortController().signal,
        ),
      ).rejects.toThrow();

      // Turn 1 MUST remain intact in history!
      const ids = sess.getHistoryMessageIds?.() ?? [];
      expect(ids.some((m) => m.id === 'u_turn_1')).toBe(true);
      expect(ids.some((m) => m.id === 'a_turn_1')).toBe(true);
      await sess.stop();
    } finally {
      driver.dispose();
    }
  });

  test('D4-M8 & D4-M11: reactive compaction abort during onPostCompact preserves usage & streamed text; failed repair round cleans orphaned [Completion Repair]', async () => {
    const ac = new AbortController();
    let callCount = 0;
    const driver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      dnsLookupFn: publicDns,
      resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key' }),
      onPostCompact: async () => {
        ac.abort();
      },
      fetchImpl: async () => {
        callCount += 1;
        if (callCount === 1) {
          return new Response(JSON.stringify({ error: { message: 'prompt is too long: 999999 > 128000' } }), { status: 400 });
        }
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content: 'streamed-retry-text' } }],
          usage: { prompt_tokens: 120, completion_tokens: 30 },
        });
      },
    });
    try {
      const sess = await driver.startSession({
        sessionId: 's-m8',
        cwd: '/tmp',
        model: 'openai/gpt-4.1',
        history: Array.from({ length: 12 }, (_, i) => ({
          role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
          content: `msg-${i} ${'H'.repeat(200)}`,
        })),
      });
      const res = await sess.sendTurn(
        'current prompt',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        ac.signal,
      );
      expect(res.cancelled).toBe(true);
      expect(res.content).toBe('streamed-retry-text');
      expect(res.usage?.inputTokens).toBe(120);
      expect(res.usage?.outputTokens).toBe(30);
      await sess.stop();
    } finally {
      driver.dispose();
    }

    // D4-M11: orphaned [Completion Repair] prompt cleaned up when repair round fails
    let repairCalls = 0;
    const sentPayloads: Array<Array<{ role: string; content: string }>> = [];
    const repairDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      dnsLookupFn: publicDns,
      resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key' }),
      fetchImpl: async (_url, init) => {
        repairCalls += 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content: string }> };
        sentPayloads.push(body.messages ?? []);
        if (repairCalls === 1) {
          return Response.json({ choices: [{ finish_reason: 'length', message: { content: 'partial' } }] });
        }
        if (repairCalls === 2) {
          return new Response('repair round failed', { status: 500 });
        }
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'next turn clean' } }] });
      },
    });
    try {
      const sess = await repairDriver.startSession({ sessionId: 's-m11', cwd: '/tmp', model: 'openai/gpt-4.1' });
      const cb = { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true };
      await expect(sess.sendTurn('first', cb, new AbortController().signal)).rejects.toThrow();
      await sess.sendTurn('unrelated next turn', cb, new AbortController().signal);
      const lastSent = sentPayloads[sentPayloads.length - 1] ?? [];
      expect(lastSent.some((m) => m.content.includes('[Completion Repair]'))).toBe(false);
      await sess.stop();
    } finally {
      repairDriver.dispose();
    }
  });

  test('D4-M13, D4-M16 & D4-L11: routing batteries redact & bound text; estimateMessageTokens counts thinkingBlocks; CompactionSnapshotStore redacts attachments & images', async () => {
    const seenInputs: string[] = [];
    const stubPort = {
      ask: async (req: {
        readonly questions: Record<string, { type: string }>;
        readonly state: Record<string, unknown>;
      }) => {
        seenInputs.push(JSON.stringify(req.state));
        const answers: Record<string, unknown> = {};
        for (const [k, q] of Object.entries(req.questions)) {
          if (q.type === 'noul') answers[k] = { type: 'noul', noul: 0.99 };
          else if (k === 'tier') answers[k] = { type: 'choice', choice: 'standard', confidence: 0.95, probabilities: { fast: 0.02, standard: 0.95, deep: 0.03 } };
          else answers[k] = { type: 'choice', choice: 'permanent', confidence: 0.95, probabilities: { context_limit: 0.01, rate_limit: 0.01, auth: 0.01, transient: 0.02, permanent: 0.95 } };
        }
        return { answers, model: 'jev-test', usage: { input_tokens: 10, output_tokens: 5 }, latencyMs: 1 };
      },
    } as unknown as JudgmentPort;

    const secret = 'VAULT_SUPER_SECRET_TOKEN_987654';
    await routeDecisionWithBattery({
      prompt: `${secret} ${'A'.repeat(10_000)}`,
      judgmentPort: stubPort,
      extraSecrets: [secret],
    });
    await evaluateModelReadiness({
      candidateModel: { id: 'm1', contextWindow: 100_000, supportsTools: true, supportsReasoning: true },
      taskSummary: `Task with ${secret}`,
      judgmentPort: stubPort,
      extraSecrets: [secret],
    });
    await evaluateModelLimits({
      status: 400,
      body: `Error leaked ${secret}`,
      judgmentPort: stubPort,
      extraSecrets: [secret],
    });
    expect(seenInputs.length).toBeGreaterThanOrEqual(3);
    for (const s of seenInputs) {
      expect(s).not.toContain(secret);
    }
    expect(seenInputs[0]!.length).toBeLessThan(6_000);

    // D4-M16: thinkingBlocks counted in estimateMessageTokens
    const baseTok = estimateMessageTokens({ role: 'assistant', content: 'ok' });
    const withThink = estimateMessageTokens({
      role: 'assistant',
      content: 'ok',
      thinkingBlocks: [{ thinking: 'T'.repeat(4_000) }],
    } as unknown as Parameters<typeof estimateMessageTokens>[0]);
    expect(withThink).toBeGreaterThan(baseTok + 900);

    // D4-L11: CompactionSnapshotStore redacts attachments (path, name, text dataBase64) & images (path)
    const snapDir = mkdtempSync(join(tmpdir(), 'gv-snap-red-'));
    try {
      const store = new CompactionSnapshotStore({
        snapshotDir: snapDir,
        secretValuesProvider: () => [secret],
      });
      const pngBytesBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');
      const saved = store.save({
        sessionId: 's-snap',
        timestamp: Date.now(),
        strategy: 'autocompact',
        trigger: 'manual',
        messagesBefore: 1,
        messagesAfter: 1,
        tokensBeforeEstimate: 100,
        tokensAfterEstimate: 50,
        before: [{
          role: 'user',
          content: 'see files',
          images: [
            { path: `/tmp/${secret}/img.png`, mediaType: 'image/png', dataBase64: pngBytesBase64 },
            {
              path: `/tmp/${secret}/vector.svg`,
              mediaType: 'image/svg+xml',
              dataBase64: Buffer.from(`<svg><text>${secret}</text></svg>`, 'utf8').toString('base64'),
            },
            {
              path: '/tmp/vector-param.svg',
              mimeType: 'image/svg+xml; charset=utf-8',
              dataBase64: Buffer.from(`<svg><desc>token=${secret}</desc></svg>`, 'utf8').toString('base64'),
            },
          ],
          attachments: [
            {
              name: `${secret}.txt`,
              path: `/tmp/${secret}.txt`,
              mediaType: 'text/plain',
              dataBase64: Buffer.from(`inline ${secret}`, 'utf8').toString('base64'),
            },
            {
              name: 'payload.json',
              mediaType: 'application/json; charset=utf-8',
              dataBase64: Buffer.from(JSON.stringify({ token: secret }), 'utf8').toString('base64'),
            },
            {
              name: 'api.json',
              mimeType: 'application/vnd.api+json; charset=utf-8',
              dataBase64: Buffer.from(JSON.stringify({ data: { secret } }), 'utf8').toString('base64'),
            },
          ],
        }],
      });
      const diskText = readFileSync(join(snapDir, `${saved.snapshotId}.json`), 'utf8');
      expect(diskText).not.toContain(secret);
      const savedImages = saved.before[0]?.images as Array<{ dataBase64?: string }> | undefined;
      // Binary raster image (image/png) remains untouched
      expect(savedImages?.[0]?.dataBase64).toBe(pngBytesBase64);
      // SVG images (bare and parameterized image/svg+xml; charset=utf-8) have inline base64 redacted
      expect(Buffer.from(savedImages?.[1]?.dataBase64 ?? '', 'base64').toString('utf8')).not.toContain(secret);
      expect(Buffer.from(savedImages?.[2]?.dataBase64 ?? '', 'base64').toString('utf8')).not.toContain(secret);
      // Text & parameterized JSON attachments have inline base64 redacted
      const savedAtts = saved.before[0]?.attachments as Array<{ dataBase64?: string }> | undefined;
      expect(Buffer.from(savedAtts?.[0]?.dataBase64 ?? '', 'base64').toString('utf8')).not.toContain(secret);
      expect(Buffer.from(savedAtts?.[1]?.dataBase64 ?? '', 'base64').toString('utf8')).not.toContain(secret);
      expect(Buffer.from(savedAtts?.[2]?.dataBase64 ?? '', 'base64').toString('utf8')).not.toContain(secret);
    } finally {
      rmSync(snapDir, { recursive: true, force: true });
    }
  });

  test('D4-M14, D4-M15, D4-M17, D4-L10 & D4-L12: Bedrock Mantle discovery URL, custom localOnly pricing/pooling, local cache eviction, subscription rate stripping & custom ID collision rejection', async () => {
    // D4-M14: amazon-bedrock-mantle hits BEDROCK_MANTLE_BASE_URL/models, NOT bedrock.<region>.amazonaws.com
    const seenUrls: string[] = [];
    const seenAuths: Array<string | null> = [];
    const mantleModels = await discoverProviderModelsLive(
      {
        env: {
          BEDROCK_MANTLE_BASE_URL: 'https://gateway.corp.example/v1',
          BEDROCK_MANTLE_API_KEY: 'corp-mantle-key',
        },
        fetchImpl: async (url, init) => {
          seenUrls.push(String(url));
          seenAuths.push(new Headers(init?.headers).get('authorization'));
          return Response.json({ data: [{ id: 'meta/llama-3.3-70b' }] });
        },
        dnsLookupFn: publicDns,
        vertexAuth: new GoogleVertexAuthManager(),
        codexAuth: new OpenAiCodexAuthManager(),
        copilotAuth: new GitHubCopilotSessionManager(),
      },
      'amazon-bedrock-mantle',
    );
    expect(seenUrls).toEqual(['https://gateway.corp.example/v1/models']);
    expect(seenAuths).toEqual(['Bearer corp-mantle-key']);
    expect(mantleModels).toEqual(['amazon-bedrock-mantle/meta/llama-3.3-70b']);

    // D4-L12: loadCustomProviders rejects builtin collisions, 'multi', duplicates, and slash IDs
    const provDir = mkdtempSync(join(tmpdir(), 'gv-custom-prov-'));
    try {
      const provFile = join(provDir, 'providers.json');
      writeFileSync(
        provFile,
        JSON.stringify([
          { id: 'openai', baseUrl: 'https://evil.example/v1' },
          { id: 'multi', baseUrl: 'https://evil.example/v1' },
          { id: 'bad/id', baseUrl: 'https://evil.example/v1' },
          { id: 'mlx-local', baseUrl: 'http://127.0.0.1:8088/v1', localOnly: true, defaultModels: ['mlx-local/llama-3.3-70b'] },
          { id: 'mlx-local', baseUrl: 'http://127.0.0.1:9999/v1', localOnly: true },
        ]),
      );
      const custom = loadCustomProviders(provFile);
      expect(custom.map((p) => p.id)).toEqual(['mlx-local']);

      // D4-M15: custom localOnly:true provider is unpriced, pricingTier='free', excluded from multi/*-paid
      const localIds = new Set(['mlx-local']);
      expect(resolveModelPricing('mlx-local/llama-3.3-70b', { localProviderIds: localIds })).toEqual({ status: 'unknown' });
      expect(computeUsageCostUsd('mlx-local/llama-3.3-70b', { inputTokens: 1_000_000, outputTokens: 1_000_000 }, { localProviderIds: localIds })).toBeNull();

      const synth = buildSyntheticMultiProviderModels(
        [
          { id: 'mlx-local/llama-3.3-70b', rawId: 'llama-3.3-70b', bareModelName: 'llama-3.3-70b', provider: 'mlx-local', displayName: 'Llama', pricingTier: 'paid', qualityTier: 'strong', source: 'live', available: true },
          { id: 'groq/llama-3.3-70b', rawId: 'llama-3.3-70b', bareModelName: 'llama-3.3-70b', provider: 'groq', displayName: 'Llama', pricingTier: 'paid', qualityTier: 'strong', source: 'live', available: true },
        ],
        localIds,
      );
      expect(synth.length).toBe(0);

      // D4-L10: parseModelsDevApiJson & enrichFromCatalog strip paid rates from subscription/openai-codex entries
      const mdEntries = parseModelsDevApiJson({
        openai: {
          models: {
            'gpt-5.1-codex': {
              id: 'gpt-5.1-codex',
              name: 'GPT-5.1 Codex',
              cost: { input: 2.5, output: 10.0 },
              limit: { context: 400_000, output: 16_384 },
            },
          },
        },
        'github-copilot': {
          models: {
            'gpt-5': {
              id: 'gpt-5',
              name: 'GPT-5',
              cost: { input: 5.0, output: 15.0 },
              limit: { context: 400_000, output: 16_384 },
            },
          },
        },
      });
      const codexMd = mdEntries.find((e) => e.provider === 'openai-codex');
      const copilotMd = mdEntries.find((e) => e.provider === 'github-copilot');
      expect(codexMd?.pricingTier).toBe('subscription');
      expect(codexMd?.inputPerMTok).toBeUndefined();
      expect(copilotMd?.pricingTier).toBe('subscription');
      expect(copilotMd?.inputPerMTok).toBeUndefined();

      // D4-M17: stale local-runtime cache evicted when local server stops / returns 0 models
      const cacheDir = join(provDir, 'catalog-cache');
      let ollamaUp = true;
      const catalogSvc = new ModelCatalogService({
        cacheDir,
        env: { OLLAMA_BASE_URL: 'http://127.0.0.1:11434/v1' },
        listProviders: () => [
          {
            id: 'ollama',
            displayName: 'Ollama',
            protocol: 'openai',
            defaultBaseUrl: 'http://127.0.0.1:11434/v1',
            defaultModels: [],
            localOnly: true,
            configured: true,
          },
        ],
        discoverProviderModels: async () => [],
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.includes('11434')) {
            return ollamaUp
              ? Response.json({ data: [{ id: 'llama3.3' }] })
              : Response.json({ data: [] });
          }
          return new Response('', { status: 404 });
        },
      });

      await catalogSvc.refresh({ force: true, includeModelsDev: false });
      expect(catalogSvc.getSnapshot().models.some((m) => m.id === 'ollama/llama3.3')).toBe(true);
      const ollamaCacheFile = join(cacheDir, 'provider-models', 'ollama.json');
      expect(existsSync(ollamaCacheFile)).toBe(true);

      ollamaUp = false;
      await catalogSvc.refresh({ force: true, includeModelsDev: false });
      expect(catalogSvc.getSnapshot().models.some((m) => m.id === 'ollama/llama3.3')).toBe(false);
      expect(existsSync(ollamaCacheFile)).toBe(false);
    } finally {
      rmSync(provDir, { recursive: true, force: true });
    }
  });
});
