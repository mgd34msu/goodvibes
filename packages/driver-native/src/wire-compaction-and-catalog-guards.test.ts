import { describe, expect, test } from 'bun:test';
import { ToolRegistry } from '@goodvibes/tools-core';
import type { JudgmentPort } from '@goodvibes/judgment';
import {
  BUILTIN_PROVIDERS,
  CompactionManager,
  ModelCatalogService,
  NativeAgentDriver,
  buildSyntheticMultiProviderModels,
  type CompactableMessage,
  type ModelCatalogRecord,
} from './index.ts';
import { callAnthropic } from './wire-anthropic.ts';
import { callOpenAiResponses } from './wire-openai-responses.ts';

const PUBLIC_DNS_STUB = async () => [{ address: '93.184.216.34', family: 4 as const }];

function makeSseResponse(events: readonly Record<string, unknown>[]): Response {
  const payload = events.map((ev) => `data: ${JSON.stringify(ev)}\n\n`).join('');
  return new Response(payload, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function makeSpyJudgmentPort(seen: string[]): JudgmentPort {
  return {
    ask: async (req: { readonly questions: Record<string, { readonly type: string; readonly choices?: readonly string[] }> }) => {
      seen.push(JSON.stringify(req));
      const answers: Record<string, unknown> = {};
      for (const [key, q] of Object.entries(req.questions)) {
        answers[key] = q.choices && q.choices.length > 0 ? q.choices[0] : 'yes';
      }
      return {
        answers,
        requestedModel: 'jev-test',
        model: 'jev-test',
        usage: { input_tokens: 10, output_tokens: 5 },
        latencyMs: 1,
        degraded: false,
      };
    },
  } as unknown as JudgmentPort;
}

describe('Native wire adapters, compaction redaction, and multi-provider catalog guards', () => {
  test('OpenAI Responses preserves distinct parallel tool calls sharing a duplicate call_id without argument corruption', async () => {
    const sse = makeSseResponse([
      {
        type: 'response.output_item.added',
        item: {
          id: 'fc_1',
          call_id: 'call_0',
          type: 'function_call',
          name: 'read_file',
          arguments: '{"path":"a.ts"}',
        },
      },
      {
        type: 'response.output_item.added',
        item: {
          id: 'fc_2',
          call_id: 'call_0',
          type: 'function_call',
          name: 'delete_file',
          arguments: '{"path":"b.ts"}',
        },
      },
      {
        type: 'response.completed',
        response: {
          status: 'completed',
          output: [
            { id: 'fc_1', call_id: 'call_0', type: 'function_call', name: 'read_file', arguments: '{"path":"a.ts"}' },
            { id: 'fc_2', call_id: 'call_0', type: 'function_call', name: 'delete_file', arguments: '{"path":"b.ts"}' },
          ],
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      },
    ]);

    const res = await callOpenAiResponses(
      { kind: 'openai-responses', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key' },
      'gpt-5',
      [{ role: 'user', content: 'run both' }],
      [],
      { onDelta: () => {} },
      new AbortController().signal,
      async () => sse,
      undefined,
      { maxRetries: 0, baseDelayMs: 0 },
    );

    expect(res.toolCalls).toHaveLength(2);
    expect(res.toolCalls[0]?.name).toBe('read_file');
    expect(res.toolCalls[0]?.args).toEqual({ path: 'a.ts' });
    expect(res.toolCalls[1]?.name).toBe('delete_file');
    expect(res.toolCalls[1]?.args).toEqual({ path: 'b.ts' });
    expect(res.toolCalls[0]?.id).not.toBe(res.toolCalls[1]?.id);

    // Also verify two id-less parallel calls in response.completed sharing a duplicate call_id survive intact
    const idlessSse = makeSseResponse([
      {
        type: 'response.completed',
        response: {
          status: 'completed',
          output: [
            { call_id: 'call_0', type: 'function_call', name: 'read_file', arguments: '{"path":"x.ts"}' },
            { call_id: 'call_0', type: 'function_call', name: 'write_file', arguments: '{"path":"y.ts"}' },
          ],
        },
      },
    ]);
    const idlessRes = await callOpenAiResponses(
      { kind: 'openai-responses', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key' },
      'gpt-5',
      [{ role: 'user', content: 'run both idless' }],
      [],
      { onDelta: () => {} },
      new AbortController().signal,
      async () => idlessSse,
      undefined,
      { maxRetries: 0, baseDelayMs: 0 },
    );
    expect(idlessRes.toolCalls).toHaveLength(2);
    expect(idlessRes.toolCalls.map((c) => ({ name: c.name, args: c.args }))).toEqual([
      { name: 'read_file', args: { path: 'x.ts' } },
      { name: 'write_file', args: { path: 'y.ts' } },
    ]);
  });

  test('OpenAI Responses output_text.done fallback retains all multi-part text blocks without duplicating streamed parts', async () => {
    const deltas1: string[] = [];
    const multiPartDoneSse = makeSseResponse([
      { type: 'response.output_text.done', item_id: 'msg_1', content_index: 0, text: 'First part. ' },
      { type: 'response.output_text.done', item_id: 'msg_2', content_index: 0, text: 'Second part.' },
      { type: 'response.completed', response: { status: 'completed' } },
    ]);
    const res1 = await callOpenAiResponses(
      { kind: 'openai-responses', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key' },
      'gpt-5',
      [{ role: 'user', content: 'hi' }],
      [],
      { onDelta: (d) => deltas1.push(d) },
      new AbortController().signal,
      async () => multiPartDoneSse,
      undefined,
      { maxRetries: 0, baseDelayMs: 0 },
    );
    expect(res1.text).toBe('First part. Second part.');
    expect(deltas1).toEqual(['First part. ', 'Second part.']);

    // Part 1 streamed via delta, Part 2 only delivered via output_text.done -> zero duplication, zero loss
    const deltas2: string[] = [];
    const mixedSse = makeSseResponse([
      { type: 'response.output_text.delta', item_id: 'msg_1', content_index: 0, delta: 'Streamed-1. ' },
      { type: 'response.output_text.done', item_id: 'msg_1', content_index: 0, text: 'Streamed-1. ' },
      { type: 'response.output_text.done', item_id: 'msg_2', content_index: 0, text: 'DoneOnly-2.' },
      { type: 'response.completed', response: { status: 'completed' } },
    ]);
    const res2 = await callOpenAiResponses(
      { kind: 'openai-responses', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key' },
      'gpt-5',
      [{ role: 'user', content: 'hi' }],
      [],
      { onDelta: (d) => deltas2.push(d) },
      new AbortController().signal,
      async () => mixedSse,
      undefined,
      { maxRetries: 0, baseDelayMs: 0 },
    );
    expect(res2.text).toBe('Streamed-1. DoneOnly-2.');
    expect(deltas2).toEqual(['Streamed-1. ', 'DoneOnly-2.']);
  });

  test('CompactionManager redacts custom secretValuesProvider values in collapse, reactive structured, and reactive emergency fallback', async () => {
    const customVaultSecret = 'vault-custom-opaque-secret-phrase-77419283';
    const seenByJudgment: string[] = [];
    const spyJudgment = makeSpyJudgmentPort(seenByJudgment);

    const buildLongMessages = (): CompactableMessage[] => {
      const msgs: CompactableMessage[] = [{ role: 'system', content: 'You are helpful.' }];
      for (let i = 0; i < 14; i += 1) {
        msgs.push({
          role: 'user',
          content: `Turn ${i}: decided to configure ${customVaultSecret} in src/file-${i}.ts ${'x'.repeat(180)}`,
        });
        msgs.push({
          role: 'assistant',
          content: `Acknowledged turn ${i} using ${customVaultSecret} and updated src/file-${i}.ts ${'y'.repeat(180)}`,
        });
      }
      return msgs;
    };

    // 1. collapse strategy
    const collapseMgr = new CompactionManager({
      sessionId: 's-redact-collapse',
      contextWindow: 12_000,
      secretValuesProvider: () => [customVaultSecret],
    });
    const collapseOutcome = await collapseMgr.run({
      messages: buildLongMessages(),
      trigger: 'manual',
      strategy: 'collapse',
      judgmentPort: spyJudgment,
    });
    expect(seenByJudgment.length).toBeGreaterThan(0);
    expect(seenByJudgment.some((s) => s.includes(customVaultSecret))).toBe(false);
    expect(collapseOutcome.commit?.summary ?? '').not.toContain(customVaultSecret);
    expect(collapseOutcome.messages.some((m) => m.role === 'user' && m.content.includes('compacted') && m.content.includes(customVaultSecret))).toBe(false);

    // 2. reactive structured strategy
    seenByJudgment.length = 0;
    const reactiveMgr = new CompactionManager({
      sessionId: 's-redact-reactive',
      contextWindow: 12_000,
      secretValuesProvider: () => [customVaultSecret],
    });
    const reactiveOutcome = await reactiveMgr.run({
      messages: buildLongMessages(),
      trigger: 'prompt_too_long',
      strategy: 'reactive',
      judgmentPort: spyJudgment,
    });
    expect(seenByJudgment.length).toBeGreaterThan(0);
    expect(seenByJudgment.some((s) => s.includes(customVaultSecret))).toBe(false);
    expect(reactiveOutcome.commit?.summary ?? '').not.toContain(customVaultSecret);

    // 3. reactive emergency truncation fallback (oversized turns forcing anchor synthesis)
    const emergencyMgr = new CompactionManager({
      sessionId: 's-redact-emergency',
      contextWindow: 1_200,
      secretValuesProvider: () => [customVaultSecret],
    });
    const emergencyMsgs: CompactableMessage[] = [
      { role: 'system', content: 'System.' },
      { role: 'user', content: `Secret header ${customVaultSecret} ${'A'.repeat(6_000)}` },
      { role: 'assistant', content: `Assistant reply ${'B'.repeat(6_000)}` },
      { role: 'assistant', content: `Second assistant ${'C'.repeat(6_000)}` },
      { role: 'assistant', content: `Third assistant ${'D'.repeat(6_000)}` },
    ];
    const emergencyOutcome = await emergencyMgr.run({
      messages: emergencyMsgs,
      trigger: 'prompt_too_long',
      strategy: 'reactive',
    });
    const anchorMsg = emergencyOutcome.messages.find((m) => m.role === 'user');
    expect(anchorMsg).toBeDefined();
    expect(anchorMsg!.content).not.toContain(customVaultSecret);
  });

  test('synthetic multi-provider model IDs always include billing-tier suffix and never silently flip free to paid across refreshes', async () => {
    const makeDirect = (
      provider: string,
      bare: string,
      tier: 'free' | 'paid' | 'subscription',
    ): ModelCatalogRecord => ({
      id: `${provider}/${bare}`,
      rawId: bare,
      bareModelName: bare,
      provider,
      displayName: bare,
      pricingTier: tier,
      qualityTier: 'strong',
      contextWindow: 128_000,
      source: 'models.dev',
      available: true,
    });

    // Refresh T1: 2 free providers + 1 paid provider -> emits multi/foo-70b-free (NOT unsuffixed multi/foo-70b)
    const t1Synthetic = buildSyntheticMultiProviderModels([
      makeDirect('groq', 'foo-70b', 'free'),
      makeDirect('openrouter', 'foo-70b', 'free'),
      makeDirect('deepseek', 'foo-70b', 'paid'),
    ]);
    expect(t1Synthetic.map((m) => m.id)).toEqual(['multi/foo-70b-free']);
    expect(t1Synthetic[0]?.pricingTier).toBe('free');

    // Refresh T2: 1 free provider drops out, 2nd paid provider enters -> emits ONLY multi/foo-70b-paid
    const t2Synthetic = buildSyntheticMultiProviderModels([
      makeDirect('groq', 'foo-70b', 'free'),
      makeDirect('deepseek', 'foo-70b', 'paid'),
      makeDirect('together', 'foo-70b', 'paid'),
    ]);
    expect(t2Synthetic.map((m) => m.id)).toEqual(['multi/foo-70b-paid']);
    expect(t2Synthetic[0]?.pricingTier).toBe('paid');

    // A pinned `multi/foo-70b-free` from T1 MUST NOT resolve to T2's paid backends
    let refreshRound = 1;
    const providers = BUILTIN_PROVIDERS.map((p) => ({
      ...p,
      configured: p.id === 'groq' || p.id === 'openrouter' || p.id === 'deepseek' || p.id === 'together',
    }));
    const svc = new ModelCatalogService({
      listProviders: () => providers,
      discoverProviderModels: async () => [],
      dnsLookupFn: PUBLIC_DNS_STUB,
      fetchImpl: async () => {
        const body = refreshRound === 1
          ? {
              groq: { id: 'groq', models: { 'foo-70b': { id: 'foo-70b', name: 'Foo 70B', cost: { input: 0, output: 0 } } } },
              openrouter: { id: 'openrouter', models: { 'foo-70b': { id: 'foo-70b', name: 'Foo 70B', cost: { input: 0, output: 0 } } } },
              deepseek: { id: 'deepseek', models: { 'foo-70b': { id: 'foo-70b', name: 'Foo 70B', cost: { input: 1, output: 2 } } } },
            }
          : {
              groq: { id: 'groq', models: { 'foo-70b': { id: 'foo-70b', name: 'Foo 70B', cost: { input: 0, output: 0 } } } },
              deepseek: { id: 'deepseek', models: { 'foo-70b': { id: 'foo-70b', name: 'Foo 70B', cost: { input: 1, output: 2 } } } },
              together: { id: 'together', models: { 'foo-70b': { id: 'foo-70b', name: 'Foo 70B', cost: { input: 1, output: 2 } } } },
            };
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    await svc.refresh({ force: true });
    expect(svc.resolveSyntheticBackends('multi/foo-70b-free')).toEqual(['groq/foo-70b', 'openrouter/foo-70b']);

    refreshRound = 2;
    await svc.refresh({ force: true });
    expect(svc.resolveSyntheticBackends('multi/foo-70b-free')).toEqual([]);
    expect(svc.resolveSyntheticBackends('multi/foo-70b-paid')).toEqual(['deepseek/foo-70b', 'together/foo-70b']);
  });

  test('Anthropic wire adapter accepts empty-string tool_use.input without flagging malformedArgs in streaming and JSON responses', async () => {
    const sse = makeSseResponse([
      { type: 'message_start', message: { usage: { input_tokens: 12 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'get_time', input: '' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_2', name: 'get_date', input: '   ' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_bad', name: 'broken', input: '{bad' } },
      { type: 'content_block_stop', index: 2 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 4 } },
      { type: 'message_stop' },
    ]);

    const sseRes = await callAnthropic(
      { kind: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', apiKey: 'test-key' },
      'claude-sonnet-4-5',
      [{ role: 'user', content: 'time?' }],
      [],
      { onDelta: () => {} },
      new AbortController().signal,
      async () => sse,
      undefined,
      { maxRetries: 0, baseDelayMs: 0 },
    );

    expect(sseRes.toolCalls).toHaveLength(3);
    expect(sseRes.toolCalls[0]).toEqual({ id: 'toolu_1', name: 'get_time', args: {} });
    expect(sseRes.toolCalls[0]?.malformedArgs).toBeUndefined();
    expect(sseRes.toolCalls[1]).toEqual({ id: 'toolu_2', name: 'get_date', args: {} });
    expect(sseRes.toolCalls[1]?.malformedArgs).toBeUndefined();
    expect(sseRes.toolCalls[2]?.malformedArgs).toBe(true);

    // Non-streaming JSON response parity
    const jsonResp = Response.json({
      stop_reason: 'tool_use',
      content: [
        { type: 'tool_use', id: 'toolu_json_1', name: 'get_time', input: '' },
        { type: 'tool_use', id: 'toolu_json_bad', name: 'broken', input: '{bad' },
      ],
      usage: { input_tokens: 5, output_tokens: 2 },
    });
    const jsonRes = await callAnthropic(
      { kind: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', apiKey: 'test-key' },
      'claude-sonnet-4-5',
      [{ role: 'user', content: 'time?' }],
      [],
      { onDelta: () => {} },
      new AbortController().signal,
      async () => jsonResp,
      undefined,
      { maxRetries: 0, baseDelayMs: 0 },
    );
    expect(jsonRes.toolCalls[0]).toEqual({ id: 'toolu_json_1', name: 'get_time', args: {} });
    expect(jsonRes.toolCalls[0]?.malformedArgs).toBeUndefined();
    expect(jsonRes.toolCalls[1]?.malformedArgs).toBe(true);
  });

  test('resolveSyntheticBackendsAsync and NativeAgentDriver.sendTurn include async-secret (op://) providers in multi-provider failover', async () => {
    const syncProviders = BUILTIN_PROVIDERS.map((p) => ({
      ...p,
      // Only groq is synchronously configured; openrouter is authenticated via async op://
      configured: p.id === 'groq',
    }));
    const asyncProviders = BUILTIN_PROVIDERS.map((p) => ({
      ...p,
      configured: p.id === 'groq' || p.id === 'openrouter',
    }));

    const modelsDevBody = JSON.stringify({
      groq: {
        id: 'groq',
        models: {
          'failover-70b': { id: 'failover-70b', name: 'Failover 70B', cost: { input: 0, output: 0 } },
        },
      },
      openrouter: {
        id: 'openrouter',
        models: {
          'failover-70b': { id: 'failover-70b', name: 'Failover 70B', cost: { input: 0, output: 0 } },
        },
      },
    });

    const svc = new ModelCatalogService({
      listProviders: () => syncProviders,
      listProvidersAsync: async () => asyncProviders,
      discoverProviderModels: async () => [],
      dnsLookupFn: PUBLIC_DNS_STUB,
      fetchImpl: async () =>
        new Response(modelsDevBody, { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    await svc.refresh({ force: true });

    // Sync lookup misses openrouter because it is async-configured; async lookup includes both!
    expect(svc.resolveSyntheticBackends('multi/failover-70b-free')).toEqual(['groq/failover-70b']);
    expect(await svc.resolveSyntheticBackendsAsync('multi/failover-70b-free')).toEqual([
      'groq/failover-70b',
      'openrouter/failover-70b',
    ]);

    // End-to-end NativeAgentDriver failover across groq (env) -> openrouter (op:// async secret)
    const attemptedHosts: string[] = [];
    const driver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      dnsLookupFn: PUBLIC_DNS_STUB,
      secretResolver: (key) => (key === 'GROQ_API_KEY' ? 'groq-sync-val' : undefined),
      secretResolverAsync: async (key) => {
        if (key === 'GROQ_API_KEY') return 'groq-sync-val';
        if (key === 'OPENROUTER_API_KEY') return 'openrouter-async-op-val';
        return undefined;
      },
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('models.dev')) {
          return new Response(modelsDevBody, { status: 200, headers: { 'content-type': 'application/json' } });
        }
        attemptedHosts.push(new URL(url).host);
        if (url.includes('groq.com')) {
          return new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
            status: 429,
            headers: { 'content-type': 'application/json' },
          });
        }
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content: 'served-by-openrouter-op' } }],
        });
      },
    });
    try {
      await driver.modelCatalog.refresh({ force: true });
      attemptedHosts.length = 0;
      const sess = await driver.startSession({
        sessionId: 's-multi-op-failover',
        cwd: '/tmp',
        model: 'multi/failover-70b-free',
      });
      const turnRes = await sess.sendTurn(
        'hello',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(turnRes.content).toBe('served-by-openrouter-op');
      expect(attemptedHosts).toEqual(['api.groq.com', 'openrouter.ai']);
      await sess.stop();
    } finally {
      driver.dispose();
    }
  });
});
