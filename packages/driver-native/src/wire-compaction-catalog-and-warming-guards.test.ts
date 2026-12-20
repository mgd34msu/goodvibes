import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JudgmentPort } from '@goodvibes/judgment';
import { ToolRegistry } from '@goodvibes/tools-core';
import {
  listBedrockModels,
  OpenAiCodexAuthManager,
  startCopilotDeviceAuth,
} from './cloud-auth.ts';
import {
  CompactionManager,
  CompactionSnapshotStore,
  compactStructured,
  type CompactableMessage,
} from './compaction.ts';
import { NativeAgentDriver } from './index.ts';
import { ModelCatalogService, parseModelsDevApiJson } from './model-catalog-service.ts';
import {
  loadCustomProviders,
  startDeviceCodeOAuth,
} from './provider-discovery.ts';
import { classifyProviderFailure, ProviderHttpError } from './retry.ts';
import { evaluateModelReadiness } from './routing-batteries.ts';
import { callAnthropic } from './wire-anthropic.ts';
import { callGemini } from './wire-gemini.ts';
import { callOpenAiCompatible } from './wire-openai-chat.ts';
import { callOpenAiResponses } from './wire-openai-responses.ts';
import { classifyResponseStream, type ConversationMessage } from './wire-shared.ts';

const publicDns = async () => [{ address: '93.184.216.34', family: 4 as const }];

function makeStubJudgmentPort(onAsk: (state: Record<string, unknown>) => void): JudgmentPort {
  return {
    ask: async (req: {
      readonly questions: Record<string, { type: string }>;
      readonly state: Record<string, unknown>;
    }) => {
      onAsk(req.state);
      const answers: Record<string, unknown> = {};
      for (const k of Object.keys(req.questions)) {
        answers[k] = { answer: 'yes', confidence: 0.95 };
      }
      return {
        answers,
        model: 'jev-test',
        usage: { input_tokens: 10, output_tokens: 5 },
        latencyMs: 1,
      };
    },
  } as unknown as JudgmentPort;
}

describe('driver-native wire, compaction, catalog, warming, and auth hardening', () => {
  test('H-06: reactive emergency compaction strips thinkingBlocks and compactStructured respects tight reactive budgets', async () => {
    const manager = new CompactionManager({
      sessionId: 's-thinking-emergency',
      contextWindow: 3_000,
    });
    const hugeThinking = 'T'.repeat(30_000);
    const messages: ConversationMessage[] = [
      { role: 'system', content: 'S'.repeat(8_000) },
      { role: 'user', content: 'Analyze this carefully.' },
      {
        role: 'assistant',
        content: 'Short answer.',
        thinkingBlocks: [{ thinking: hugeThinking, signature: 'sig-abc' }],
      },
    ];
    const result = await manager.run({
      messages: messages as readonly CompactableMessage[],
      strategy: 'reactive',
      trigger: 'prompt_too_long',
    });
    expect(result.tokensAfter).toBeLessThan(result.tokensBefore);
    const assistantMsg = result.messages.find((m) => m.role === 'assistant') as ConversationMessage | undefined;
    expect(assistantMsg?.thinkingBlocks).toBeUndefined();

    // Tight budget below 1024 in compactStructured
    const tightMessages: CompactableMessage[] = [
      { role: 'system', content: 'S'.repeat(2_000) },
      { role: 'user', content: `old turn 1 ${'A'.repeat(1_200)}` },
      { role: 'assistant', content: `old answer 1 ${'B'.repeat(1_200)}` },
      { role: 'user', content: `old turn 2 ${'C'.repeat(1_200)}` },
      { role: 'assistant', content: `old answer 2 ${'D'.repeat(1_200)}` },
      { role: 'user', content: 'latest question' },
    ];
    const compactRes = await compactStructured(tightMessages, {
      contextWindow: 1_100,
    });
    expect(compactRes.messages.length).toBeGreaterThan(0);
    expect(compactRes.messages.length).toBeLessThan(tightMessages.length);
  });

  test('M-18: CompactionSnapshotStore.save clears thinkingBlocks[].signature when secret redaction modifies thinking', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-snap-sig-'));
    try {
      const store = new CompactionSnapshotStore({
        snapshotDir: dir,
        secretValuesProvider: () => ['MY_SUPER_SECRET_TOKEN_98765'],
      });
      const beforeMsgs: ConversationMessage[] = [
        {
          role: 'assistant',
          content: 'ok',
          thinkingBlocks: [
            { thinking: 'Found secret MY_SUPER_SECRET_TOKEN_98765 inside env', signature: 'sig-invalid-after-redact' },
            { thinking: 'No secrets here', signature: 'sig-still-valid' },
          ],
        },
      ];
      const saved = store.save({
        sessionId: 's-sig',
        timestamp: Date.now(),
        trigger: 'auto',
        strategy: 'collapse',
        messagesBefore: 1,
        messagesAfter: 1,
        tokensBeforeEstimate: 100,
        tokensAfterEstimate: 50,
        before: beforeMsgs as readonly CompactableMessage[],
        lineage: { originalTask: 'test', entries: [] },
      });
      const blocks = (saved.before[0] as ConversationMessage | undefined)?.thinkingBlocks;
      expect(blocks?.[0]?.thinking).not.toContain('MY_SUPER_SECRET_TOKEN_98765');
      expect(blocks?.[0]?.signature).toBeUndefined();
      expect(blocks?.[1]?.thinking).toBe('No secrets here');
      expect(blocks?.[1]?.signature).toBe('sig-still-valid');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('M-11: all 4 wire adapters reject empty, HTML/truncated JSON, and empty-object HTTP 200 responses with retryable 502', async () => {
    const noopCb = { onDelta: () => {} };
    const noRetry = { maxRetries: 0, baseDelayMs: 1 };
    const signal = new AbortController().signal;

    const badBodies = ['', '<html>502 Bad Gateway</html>', '{"partial":', '{}'];

    const expectRetryable502 = async (run: () => Promise<unknown>): Promise<void> => {
      let caught: unknown;
      try {
        await run();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ProviderHttpError);
      expect((caught as ProviderHttpError).statusCode).toBe(502);
    };

    for (const body of badBodies) {
      await expectRetryable502(() =>
        callOpenAiCompatible(
          { kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test' },
          'openai/gpt-4.1',
          [{ role: 'user', content: 'hi' }],
          [],
          noopCb,
          signal,
          async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }),
          undefined,
          noRetry,
        ),
      );

      await expectRetryable502(() =>
        callAnthropic(
          { kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'sk-ant' },
          'anthropic/claude-sonnet-4-6',
          [{ role: 'user', content: 'hi' }],
          [],
          noopCb,
          signal,
          async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }),
          undefined,
          noRetry,
        ),
      );

      await expectRetryable502(() =>
        callGemini(
          { kind: 'google', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'g-key' },
          'google/gemini-2.5-pro',
          [{ role: 'user', content: 'hi' }],
          [],
          noopCb,
          signal,
          async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }),
          undefined,
          noRetry,
        ),
      );

      await expectRetryable502(() =>
        callOpenAiResponses(
          { kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test' },
          'openai/gpt-5.4',
          [{ role: 'user', content: 'hi' }],
          [],
          noopCb,
          signal,
          async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }),
          undefined,
          noRetry,
        ),
      );
    }

    // Verify retry recovers from empty HTTP 200 body on attempt 1
    let attempt = 0;
    const recovered = await callOpenAiCompatible(
      { kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test' },
      'openai/gpt-4.1',
      [{ role: 'user', content: 'hi' }],
      [],
      noopCb,
      signal,
      async () => {
        attempt += 1;
        if (attempt === 1) return new Response('', { status: 200 });
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'recovered' } }] });
      },
      undefined,
      { maxRetries: 1, baseDelayMs: 1 },
    );
    expect(attempt).toBe(2);
    expect(recovered.text).toBe('recovered');
  });

  test('M-12: classifyResponseStream recognizes CR-only and chunk-split CRLF SSE comment lines', async () => {
    const enc = new TextEncoder();
    const crOnlyStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(': OPENROUTER PROCESSING\rdata: {"ok":true}\r\r'));
        c.close();
      },
    });
    const res1 = await classifyResponseStream(new Response(crOnlyStream, { status: 200 }));
    expect(res1.kind).toBe('sse');

    const splitCrlfStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(': OPENROUTER PROCESSING\r'));
        c.enqueue(enc.encode('\ndata: {"ok":true}\r\n\r\n'));
        c.close();
      },
    });
    const res2 = await classifyResponseStream(new Response(splitCrlfStream, { status: 200 }));
    expect(res2.kind).toBe('sse');
  });

  test('M-13 & L-13: custom providers.json gets kind=custom (no prompt_cache_key) and rejects colon in provider IDs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-custom-prov-'));
    try {
      const provFile = join(dir, 'providers.json');
      writeFileSync(
        provFile,
        JSON.stringify({
          providers: [
            {
              id: 'myvllm',
              protocol: 'openai',
              defaultBaseUrl: 'https://vllm.example.com/v1',
              apiKeyEnv: 'MY_VLLM_KEY',
            },
            {
              id: 'bad:colon',
              protocol: 'openai',
              defaultBaseUrl: 'https://bad.example.com/v1',
            },
          ],
        }),
      );
      const loaded = loadCustomProviders(provFile);
      expect(loaded.map((p) => p.id)).toEqual(['myvllm']);

      let capturedBody: Record<string, unknown> | undefined;
      const driver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        customProvidersPath: provFile,
        env: { MY_VLLM_KEY: 'vllm-secret' },
        dnsLookupFn: publicDns,
        maxRetries: 0,
        fetchImpl: async (_url, init) => {
          capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'hi from vllm' } }] });
        },
      });
      const sess = await driver.startSession({
        sessionId: 's-vllm',
        cwd: '/tmp',
        model: 'myvllm/qwen-72b',
        systemPrompt: 'You are helpful.',
      });
      const res = await sess.sendTurn(
        'hello',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(res.content).toBe('hi from vllm');
      expect(capturedBody?.['prompt_cache_key']).toBeUndefined();
      await sess.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('M-14 & L-09: evaluateModelReadiness redacts secrets straddling offset 600 and merges extraSecrets with secretValuesProvider', async () => {
    const seenStates: Array<Record<string, unknown>> = [];
    const mockJudgment = makeStubJudgmentPort((state) => {
      seenStates.push(state);
    });

    const straddlingSecret = 'VAULT_SECRET_TOKEN_ABCDEF1234567890';
    const promptWithBoundarySecret = `${'A'.repeat(590)}${straddlingSecret}${'B'.repeat(50)}`;
    const driver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      dnsLookupFn: publicDns,
      maxRetries: 0,
      judgmentPort: mockJudgment,
      fallbackModels: ['openai/gpt-4.1-mini'],
      secretValuesProvider: () => [straddlingSecret],
      resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test' }),
      fetchImpl: async () => Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] }),
    });
    const sess = await driver.startSession({
      sessionId: 's-readiness-redact',
      cwd: '/tmp',
      model: 'openai/gpt-4.1',
    });
    await sess.sendTurn(
      promptWithBoundarySecret,
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(seenStates.length).toBeGreaterThan(0);
    expect(JSON.stringify(seenStates[0])).not.toContain('VAULT_SECRET');
    await sess.stop();

    // L-09: extraSecrets: [] must NOT discard secretValuesProvider
    seenStates.length = 0;
    await evaluateModelReadiness({
      candidateModel: { id: 'openai/gpt-4.1', contextWindow: 128_000, supportsTools: true, supportsReasoning: true },
      taskSummary: `Do task with ${straddlingSecret}`,
      judgmentPort: mockJudgment,
      extraSecrets: [],
      secretValuesProvider: () => [straddlingSecret],
    });
    expect(JSON.stringify(seenStates[0])).not.toContain(straddlingSecret);
  });

  test('M-15 & L-14: cacheWarmer skips when cacheConfig.enabled is false and never posts to unauthenticated endpoint after cred removal', async () => {
    let fetchCount = 0;
    let apiKey: string | undefined = 'sk-ant-initial';
    const driverDisabled = new NativeAgentDriver({
      tools: new ToolRegistry(),
      dnsLookupFn: publicDns,
      maxRetries: 0,
      cacheConfig: { enabled: false },
      promptCacheWarming: { enabled: true },
      secretResolver: () => apiKey,
      fetchImpl: async () => {
        fetchCount += 1;
        return Response.json({
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 5, output_tokens: 2 },
        });
      },
    });
    const sess1 = await driverDisabled.startSession({
      sessionId: 's-warm-disabled',
      cwd: '/tmp',
      model: 'anthropic/claude-sonnet-4-6',
    });
    await sess1.sendTurn(
      'hello',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(fetchCount).toBe(1);
    const warmers1 = (
      driverDisabled as unknown as {
        activeWarmers: Set<{
          options: { shouldWarm: () => string | null; ping: (s: AbortSignal) => Promise<{ cacheHit: boolean }> };
        }>;
      }
    ).activeWarmers;
    const warmer1 = [...warmers1][0]!;
    expect(warmer1.options.shouldWarm()).toBe('skipped');
    await sess1.stop();

    // M-15: enabled cacheConfig, turn succeeds with key, then key is revoked -> ping MUST NOT call fetchImpl!
    fetchCount = 0;
    apiKey = 'sk-ant-live';
    const driverRevoked = new NativeAgentDriver({
      tools: new ToolRegistry(),
      dnsLookupFn: publicDns,
      maxRetries: 0,
      env: {},
      promptCacheWarming: { enabled: true },
      secretResolver: (k) => (k === 'ANTHROPIC_API_KEY' ? apiKey : undefined),
      fetchImpl: async () => {
        fetchCount += 1;
        return Response.json({
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 5, output_tokens: 2 },
        });
      },
    });
    const sess2 = await driverRevoked.startSession({
      sessionId: 's-warm-revoked',
      cwd: '/tmp',
      model: 'anthropic/claude-sonnet-4-6',
    });
    await sess2.sendTurn(
      'secret conversation',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(fetchCount).toBe(1);
    apiKey = undefined;
    const warmers2 = (
      driverRevoked as unknown as {
        activeWarmers: Set<{ options: { ping: (s: AbortSignal) => Promise<{ cacheHit: boolean }> } }>;
      }
    ).activeWarmers;
    const warmer2 = [...warmers2][0]!;
    const pingRes = await warmer2.options.ping(new AbortController().signal);
    expect(pingRes.cacheHit).toBe(false);
    expect(fetchCount).toBe(1);
    await sess2.stop();
  });

  test('M-16: multi-turn rollback(2) succeeds after compaction preserves prior user turns in tail', async () => {
    const captured: Array<Array<{ role: string; content: string }>> = [];
    let callNum = 0;
    const driver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      dnsLookupFn: publicDns,
      maxRetries: 0,
      maxContextChars: 1_400,
      resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-rb' }),
      fetchImpl: async (_url, init) => {
        callNum += 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; content: string }> };
        captured.push(body.messages);
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: `ans-${callNum}` } }] });
      },
    });

    const priorHistory = [
      { role: 'user' as const, content: `ancient-1 ${'X'.repeat(800)}` },
      { role: 'assistant' as const, content: `ancient-a1 ${'Y'.repeat(800)}` },
      { role: 'user' as const, content: 'preserved-turn-2' },
      { role: 'assistant' as const, content: 'preserved-ans-2' },
    ];
    const sess = await driver.startSession({
      sessionId: 's-multi-rb',
      cwd: '/tmp',
      model: 'openai/gpt-4.1',
      systemPrompt: 'sys',
      history: priorHistory,
    });

    await sess.sendTurn(
      'turn-3-current',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(captured[0]?.some((m) => m.content === 'preserved-turn-2')).toBe(true);
    expect(captured[0]?.some((m) => m.content === 'turn-3-current')).toBe(true);

    const ok = await sess.rollback!(2);
    expect(ok).toBe(true);

    await sess.sendTurn(
      'turn-after-rb2',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(captured[1]?.some((m) => m.content === 'turn-3-current')).toBe(false);
    expect(captured[1]?.some((m) => m.content === 'preserved-turn-2')).toBe(false);
    expect(captured[1]?.some((m) => m.content === 'turn-after-rb2')).toBe(true);
    await sess.stop();
  });

  test('M-17 & L-18: ModelCatalogService never caches fallback defaults or wipes rich cache on force: true, and strips positive rates on :free models', async () => {
    const parsedFree = parseModelsDevApiJson(
      {
        openrouter: {
          id: 'openrouter',
          name: 'OpenRouter',
          models: {
            'deepseek/r1:free': {
              id: 'deepseek/r1:free',
              name: 'DeepSeek R1 Free',
              cost: { input: 2.5, output: 10, cache_read: 0.5, cache_write: 1 },
              limit: { context: 128_000, output: 8_192 },
            },
          },
        },
      },
      new Set(['openrouter']),
    );
    expect(parsedFree.length).toBe(1);
    expect(parsedFree[0]?.pricingTier).toBe('free');
    expect(parsedFree[0]?.inputPerMTok).toBeUndefined();
    expect(parsedFree[0]?.outputPerMTok).toBeUndefined();
    expect(parsedFree[0]?.cacheReadPerMTok).toBeUndefined();
    expect(parsedFree[0]?.cacheWritePerMTok).toBeUndefined();

    const cacheDir = mkdtempSync(join(tmpdir(), 'gv-cat-fb-'));
    try {
      let mode: 'offline' | 'rich' = 'offline';
      let discoverCalls = 0;
      const defaultOpenAi = ['openai/gpt-5.4', 'openai/gpt-5.4-mini', 'openai/o3'];
      const richOpenAi = ['openai/gpt-5.4', 'openai/gpt-5.4-mini', 'openai/o3', 'openai/gpt-5.4-pro', 'openai/gpt-4.1'];
      const svc = new ModelCatalogService({
        cacheDir,
        listProviders: () => [
          {
            id: 'openai',
            displayName: 'OpenAI',
            protocol: 'openai',
            defaultBaseUrl: 'https://api.openai.com/v1',
            defaultModels: defaultOpenAi,
            configured: true,
          },
        ],
        discoverProviderModels: async () => {
          discoverCalls += 1;
          return mode === 'offline' ? defaultOpenAi : richOpenAi;
        },
      });

      await svc.refresh({ includeModelsDev: false, force: false });
      expect(discoverCalls).toBe(1);

      mode = 'rich';
      const recovered = await svc.refresh({ includeModelsDev: false, force: false });
      expect(discoverCalls).toBe(2);
      expect(recovered.models.some((m) => m.id === 'openai/gpt-5.4-pro')).toBe(true);

      mode = 'offline';
      const forcedDuringOutage = await svc.refresh({ includeModelsDev: false, force: true });
      expect(discoverCalls).toBe(3);
      expect(forcedDuringOutage.models.some((m) => m.id === 'openai/gpt-5.4-pro')).toBe(true);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  test('L-10, L-11, L-12, L-15, L-16, L-17: retry classification, Gemini null args, OAuth bounds, localOnly cost, abort propagation, and Codex session-dead clear', async () => {
    // L-10
    const classified = classifyProviderFailure(new Error('Pinned HTTP response stream closed prematurely'));
    expect(classified.category).toBe('network');
    expect(classified.retryable).toBe(true);

    // L-11
    const geminiRes = await callGemini(
      { kind: 'google', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'g-key' },
      'google/gemini-2.5-pro',
      [{ role: 'user', content: 'hi' }],
      [],
      { onDelta: () => {} },
      new AbortController().signal,
      async () =>
        Response.json({
          candidates: [
            {
              finishReason: 'STOP',
              content: { parts: [{ functionCall: { name: 'list_files', args: null } }] },
            },
          ],
        }),
      undefined,
      { maxRetries: 0, baseDelayMs: 1 },
    );
    expect(geminiRes.toolCalls.length).toBe(1);
    expect(geminiRes.toolCalls[0]?.args).toEqual({});
    expect(geminiRes.toolCalls[0]?.malformedArgs).toBeUndefined();

    // L-12
    const devOAuth = await startDeviceCodeOAuth(
      { deviceAuthUrl: 'https://auth.example.com/device', clientId: 'cid' },
      async () =>
        Response.json({
          device_code: 'dc1',
          user_code: 'UC1',
          verification_uri: 'https://auth.example.com/verify',
          interval: 0,
          expires_in: -10,
        }),
      { dnsLookupFn: publicDns },
    );
    expect(devOAuth.intervalSec).toBe(5);
    expect(devOAuth.expiresInSec).toBe(900);

    const copilotOAuth = await startCopilotDeviceAuth({
      fetchImpl: async () =>
        Response.json({
          device_code: 'dc2',
          user_code: 'UC2',
          verification_uri: 'https://github.com/login/device',
          interval: -5,
          expires_in: 0,
        }),
      dnsLookupFn: publicDns,
    });
    expect(copilotOAuth.intervalSec).toBe(5);
    expect(copilotOAuth.expiresInSec).toBe(900);

    // L-15
    let observedUsageCost: number | undefined = -1;
    const localDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      dnsLookupFn: publicDns,
      maxRetries: 0,
      resolveEndpoint: () => ({
        kind: 'custom',
        baseUrl: 'http://127.0.0.1:11434/v1',
        apiKey: 'local',
        localOnly: true,
      }),
      fetchImpl: async () =>
        Response.json({
          choices: [{ finish_reason: 'stop', message: { content: 'local reply' } }],
          usage: { prompt_tokens: 1_000, completion_tokens: 500 },
        }),
    });
    const localSess = await localDriver.startSession({
      sessionId: 's-local-cost',
      cwd: '/tmp',
      model: 'openai/gpt-4.1',
    });
    const localRes = await localSess.sendTurn(
      'hello local',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
        onUsage: (u) => {
          observedUsageCost = u.costUsd;
        },
      },
      new AbortController().signal,
    );
    expect(localRes.usage?.costUsd).toBeUndefined();
    expect(observedUsageCost).toBeUndefined();
    await localSess.stop();

    // L-16
    const expectAbortError = async (run: () => Promise<unknown>): Promise<void> => {
      let caught: unknown;
      try {
        await run();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).name).toBe('AbortError');
    };

    const cmpMgr = new CompactionManager({ sessionId: 's-abort', contextWindow: 1_000 });
    const cmpAc = new AbortController();
    cmpAc.abort();
    await expectAbortError(() =>
      cmpMgr.run({
        messages: [
          { role: 'user', content: 'u1 '.repeat(400) },
          { role: 'assistant', content: 'a1 '.repeat(400) },
          { role: 'user', content: 'u2' },
        ],
        strategy: 'microcompact',
        trigger: 'manual',
        signal: cmpAc.signal,
      }),
    );

    const brAc = new AbortController();
    let brCalls = 0;
    await expectAbortError(() =>
      listBedrockModels({
        region: 'us-east-1',
        awsCredentials: { accessKeyId: 'TESTKEYID00000000000', secretAccessKey: 'test-secret-placeholder-value' },
        signal: brAc.signal,
        dnsLookupFn: publicDns,
        fetchImpl: async (url) => {
          brCalls += 1;
          if (String(url).includes('/foundation-models')) {
            brAc.abort();
            return Response.json({
              modelSummaries: [
                {
                  modelId: 'anthropic.claude-sonnet-4-6',
                  providerName: 'Anthropic',
                  modelLifecycle: { status: 'ACTIVE' },
                  outputModalities: ['TEXT'],
                  responseStreamingSupported: true,
                },
              ],
            });
          }
          throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
        },
      }),
    );
    expect(brCalls).toBe(2);

    // L-17: OpenAiCodexAuthManager clears revoked this.current on session-dead (401)
    let nowMs = 1_000_000;
    let refreshCall = 0;
    const codexAuth = new OpenAiCodexAuthManager({
      now: () => nowMs,
      dnsLookupFn: publicDns,
      fetchImpl: async () => {
        refreshCall += 1;
        if (refreshCall === 1) {
          return Response.json({
            access_token: 'rotated-access-token',
            refresh_token: 'rotated-refresh-token',
            expires_in: 600,
          });
        }
        return new Response('{"error":"invalid_grant"}', { status: 401 });
      },
    });
    const storedInitial = {
      accessToken: 'initial-expired-token',
      refreshToken: 'initial-refresh-token',
      expiresAt: nowMs - 10_000,
    };
    const firstFresh = await codexAuth.resolveFreshToken(storedInitial);
    expect(firstFresh.accessToken).toBe('rotated-access-token');

    // Now the rotated token is revoked on 401 -> refreshAfterRejection returns session-dead AND clears this.current!
    const deadResult = await codexAuth.refreshAfterRejection('rotated-access-token', storedInitial);
    expect(deadResult.status).toBe('session-dead');
    expect((codexAuth as unknown as { current: unknown }).current).toBeNull();
  });
});
