import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ToolRegistry } from '@goodvibes/tools-core';
import {
  BUILTIN_PROVIDERS,
  createOpenAiCodexPkceFlow,
  exchangeOpenAiCodexAuthCode,
  ModelCatalogService,
  NativeAgentDriver,
  parseModelsDevApiJson,
  parseOpenAiCodexCallbackInput,
} from './index.ts';

const PUBLIC_DNS_STUB = async () => [{ address: '93.184.216.34', family: 4 }];

describe('ModelCatalogService (models.dev + live provider refresh + disk TTL cache)', () => {
  test('parseModelsDevApiJson maps aliases, filters non-chat models, and preserves pricing, limits, and capabilities', () => {
    const rawPayload = {
      openai: {
        id: 'openai',
        name: 'OpenAI',
        models: {
          'gpt-5.4': {
            id: 'gpt-5.4',
            name: 'GPT-5.4',
            family: 'gpt-5',
            release_date: '2026-03-01',
            reasoning: true,
            tool_call: true,
            modalities: { input: ['text', 'image'], output: ['text'] },
            cost: { input: 2.5, output: 10, cache_read: 1.25 },
            limit: { context: 400_000, output: 128_000 },
          },
          'text-embedding-3-large': {
            id: 'text-embedding-3-large',
            name: 'Embedding 3 Large',
            modalities: { input: ['text'], output: ['text'] },
          },
        },
      },
      togetherai: {
        id: 'togetherai',
        name: 'Together AI',
        models: {
          'meta-llama/Llama-3.3-70B': {
            id: 'meta-llama/Llama-3.3-70B',
            name: 'Llama 3.3 70B',
            tool_call: true,
            cost: { input: 0, output: 0 },
            limit: { context: 131_072, output: 16_384 },
          },
        },
      },
      openrouter: {
        id: 'openrouter',
        name: 'OpenRouter',
        models: {
          'qwen/qwen3-coder:free': {
            id: 'qwen/qwen3-coder:free',
            name: 'Qwen3 Coder Free',
            tool_call: true,
            limit: { context: 262_144, output: 32_768 },
          },
        },
      },
      lmstudio: {
        id: 'lmstudio',
        name: 'LM Studio',
        models: {
          'openai/gpt-oss-20b': {
            id: 'openai/gpt-oss-20b',
            name: 'GPT OSS 20B',
            limit: { context: 131_072, output: 32_768 },
          },
        },
      },
      'alibaba-token-plan': {
        id: 'alibaba-token-plan',
        name: 'Qwen Token Plan',
        models: {
          'qwen3.5-plus': {
            id: 'qwen3.5-plus',
            name: 'Qwen 3.5 Plus',
            limit: { context: 262_144, output: 32_768 },
          },
        },
      },
    };

    const parsed = parseModelsDevApiJson(rawPayload, new Set(['openai', 'openai-codex', 'together', 'openrouter', 'lm-studio', 'qwen-token-plan']));
    expect(parsed.map((m) => m.id)).toEqual([
      'openai/gpt-5.4',
      'together/meta-llama/Llama-3.3-70B',
      'openrouter/qwen/qwen3-coder:free',
      'qwen-token-plan/qwen3.5-plus',
    ]);
    // Local servers (LM Studio) are never imported as static models.dev entries or classified as subscription
    expect(parsed.some((m) => m.provider === 'lm-studio')).toBe(false);
    const qwenSub = parsed.find((m) => m.id === 'qwen-token-plan/qwen3.5-plus')!;
    expect(qwenSub.pricingTier).toBe('subscription');
    const gpt = parsed.find((m) => m.id === 'openai/gpt-5.4')!;
    expect(gpt.contextWindow).toBe(400_000);
    expect(gpt.maxOutputTokens).toBe(128_000);
    expect(gpt.inputPerMTok).toBe(2.5);
    expect(gpt.outputPerMTok).toBe(10);
    expect(gpt.pricingTier).toBe('paid');
    expect(gpt.capabilities).toEqual({ toolCalling: true, reasoning: true, multimodal: true, pictures: true, pdfs: false });

    const freeLlama = parsed.find((m) => m.provider === 'together')!;
    expect(freeLlama.pricingTier).toBe('free');
    const freeOr = parsed.find((m) => m.provider === 'openrouter')!;
    expect(freeOr.pricingTier).toBe('free');
  });

  test('refreshes models.dev + configured provider /models, caches atomically on disk, honors ETag 304, and degrades gracefully offline', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'gv-model-cat-'));
    try {
      let nowMs = 1_700_000_000_000;
      let mdFetchCount = 0;
      let providerDiscoverCount = 0;
      const seenIfNoneMatch: Array<string | null> = [];

      const providers = BUILTIN_PROVIDERS.map((p) => ({
        ...p,
        configured: p.id === 'openrouter',
      }));

      const makeService = (fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>) =>
        new ModelCatalogService({
          cacheDir,
          listProviders: () => providers,
          discoverProviderModels: async (pid) => {
            providerDiscoverCount += 1;
            if (pid === 'openrouter') {
              return ['openrouter/anthropic/claude-opus-4-6', 'openrouter/deepseek/deepseek-r1:free'];
            }
            return [];
          },
          env: {},
          fetchImpl,
          dnsLookupFn: PUBLIC_DNS_STUB,
          now: () => nowMs,
        });

      const onlineFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('models.dev')) {
          mdFetchCount += 1;
          const headers = new Headers(init?.headers);
          const inm = headers.get('if-none-match');
          seenIfNoneMatch.push(inm);
          if (inm === '"etag-v1"') {
            return new Response(null, { status: 304 });
          }
          return new Response(
            JSON.stringify({
              openai: {
                id: 'openai',
                models: {
                  'gpt-5.4-turbo': {
                    id: 'gpt-5.4-turbo',
                    name: 'GPT-5.4 Turbo',
                    limit: { context: 512_000, output: 64_000 },
                    cost: { input: 3, output: 12 },
                    tool_call: true,
                    reasoning: true,
                  },
                },
              },
              openrouter: {
                id: 'openrouter',
                models: {
                  'anthropic/claude-opus-4-6': {
                    id: 'anthropic/claude-opus-4-6',
                    name: 'Claude Opus 4.6 (OpenRouter)',
                    limit: { context: 1_000_000, output: 128_000 },
                    cost: { input: 15, output: 75 },
                    tool_call: true,
                    reasoning: true,
                  },
                },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json', etag: '"etag-v1"' } },
          );
        }
        throw new Error('local runtime unreachable');
      };

      const svc1 = makeService(onlineFetch);
      // Before anything is asked, the models are those of the list that comes with GoodVibes
      const before = svc1.getSnapshot();
      expect(before.stale).toBe(true);
      expect(before.sources.modelsDev).toBeGreaterThan(0);

      // 1. Live refresh fetches models.dev + live OpenRouter /models and writes disk caches
      const firstRefresh = await svc1.refresh({ force: false });
      expect(firstRefresh.modelsDevStatus).toBe('fetched');
      expect(firstRefresh.refreshedProviders).toBe(1);
      expect(mdFetchCount).toBe(1);
      expect(providerDiscoverCount).toBe(1);
      expect(existsSync(join(cacheDir, 'model-catalog.json'))).toBe(true);
      expect(existsSync(join(cacheDir, 'provider-models', 'openrouter.json'))).toBe(true);

      // Live OpenRouter model inherits rich models.dev 1M context window & pricing!
      const liveOpus = firstRefresh.models.find((m) => m.id === 'openrouter/anthropic/claude-opus-4-6')!;
      expect(liveOpus).toBeDefined();
      expect(liveOpus.source).toBe('live');
      expect(liveOpus.available).toBe(true);
      expect(liveOpus.contextWindow).toBe(1_000_000);
      expect(liveOpus.inputPerMTok).toBe(15);

      const mdTurbo = firstRefresh.models.find((m) => m.id === 'openai/gpt-5.4-turbo')!;
      expect(mdTurbo).toBeDefined();
      expect(mdTurbo.source).toBe('models.dev');
      expect(mdTurbo.contextWindow).toBe(512_000);

      // 2. Fresh instance hydrates cleanly from disk without hitting network when within TTL
      const svc2 = makeService(onlineFetch);
      const hydrated = await svc2.refresh({ force: false });
      expect(hydrated.modelsDevStatus).toBe('cache');
      expect(mdFetchCount).toBe(1);
      expect(providerDiscoverCount).toBe(1);

      // 3. After 24h TTL expires, non-force refresh sends If-None-Match ETag and honors 304 Not Modified
      nowMs += 25 * 60 * 60 * 1000;
      const condRefresh = await svc2.refresh({ force: false });
      expect(condRefresh.modelsDevStatus).toBe('not-modified');
      expect(seenIfNoneMatch.at(-1)).toBe('"etag-v1"');
      expect(mdFetchCount).toBe(2);

      // 4. Explicit force refresh bypasses TTL and re-queries live providers
      const forced = await svc2.refresh({ force: true });
      expect(forced.modelsDevStatus).toBe('fetched');
      expect(mdFetchCount).toBe(3);
      expect(providerDiscoverCount).toBe(3);

      // 5. Offline failure keeps cached models cleanly without throwing
      const offlineSvc = makeService(async () => {
        throw new Error('ECONNREFUSED');
      });
      const offlineRes = await offlineSvc.refresh({ force: true });
      expect(offlineRes.modelsDevStatus).toBe('cache');
      expect(offlineRes.models.some((m) => m.id === 'openai/gpt-5.4-turbo')).toBe(true);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  test('OpenAI Codex OAuth PKCE flow builds v3 authorize URL, parses callback URL/code with state check, and exchanges token bundle', async () => {
    const flow = createOpenAiCodexPkceFlow();
    const parsedUrl = new URL(flow.authorizationUrl);
    expect(parsedUrl.origin + parsedUrl.pathname).toBe('https://auth.openai.com/oauth/authorize');
    expect(parsedUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(parsedUrl.searchParams.get('redirect_uri')).toBe('http://localhost:1455/auth/callback');
    expect(parsedUrl.searchParams.get('codex_cli_simplified_flow')).toBe('true');
    expect(parsedUrl.searchParams.get('state')).toBe(flow.state);

    // Takes the whole address or the code alone, and nothing of another sign-in or a refused one
    const ofAnother = 'This does not belong to the sign-in you started';
    expect(parseOpenAiCodexCallbackInput(`http://localhost:1455/auth/callback?code=auth-code-123&state=${flow.state}`, flow.state)).toEqual({ code: 'auth-code-123' });
    expect(parseOpenAiCodexCallbackInput('bare-code-456', flow.state)).toEqual({ code: 'bare-code-456' });
    expect(() => parseOpenAiCodexCallbackInput('http://localhost:1455/auth/callback?code=abc&state=wrong-state', flow.state)).toThrow(ofAnother);
    expect(() => parseOpenAiCodexCallbackInput('http://localhost:1455/auth/callback?code=abc', flow.state)).toThrow(ofAnother);
    expect(() => parseOpenAiCodexCallbackInput('http://localhost:1455/auth/callback?error=access_denied', flow.state)).toThrow(ofAnother);
    expect(() => parseOpenAiCodexCallbackInput(`http://localhost:1455/auth/callback?error=access_denied&state=${flow.state}`, flow.state)).toThrow('refused the sign-in: access_denied');

    let capturedBody = '';
    const bundle = await exchangeOpenAiCodexAuthCode({
      code: 'auth-code-123',
      codeVerifier: flow.codeVerifier,
      dnsLookupFn: PUBLIC_DNS_STUB,
      fetchImpl: async (_input, init) => {
        capturedBody = String(init?.body ?? '');
        return new Response(
          JSON.stringify({
            access_token: 'synthetic-codex-access-value',
            refresh_token: 'synthetic-codex-refresh-value',
            expires_in: 3600,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    expect(capturedBody).toContain('grant_type=authorization_code');
    expect(capturedBody).toContain('code=auth-code-123');
    expect(bundle.accessToken).toBe('synthetic-codex-access-value');
    expect(bundle.refreshToken).toBe('synthetic-codex-refresh-value');
    expect(typeof bundle.expiresAt).toBe('number');
  });

  test('a key shows what its provider lists and nothing else, the newest first, and models.dev only where there is no list', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'goodvibes-key-list-'));
    try {
      let account = 'first key';
      let listed: string[] | Error = ['openai/gpt-older', 'openai/gpt-newer', 'openai/only-for-this-key'];
      const svc = new ModelCatalogService({
        cacheDir,
        listProviders: () => BUILTIN_PROVIDERS.filter((p) => p.id === 'openai').map((p) => ({ ...p, configured: true, account })),
        discoverProviderModels: async () => {
          if (listed instanceof Error) throw listed;
          return listed;
        },
        env: {},
        dnsLookupFn: PUBLIC_DNS_STUB,
        fetchImpl: async (input) => {
          if (!String(input).includes('models.dev')) throw new Error('unreachable');
          const model = (release_date: string, input: number) => ({ release_date, cost: { input, output: 8 } });
          return Response.json({
            openai: { models: { 'gpt-older': model('2025-01-01', 2), 'gpt-newer': model('2026-05-01', 3), 'gpt-of-others': model('2025-06-01', 4) } },
          });
        },
      });
      const shown = () => svc.getSnapshot({ providerId: 'openai' }).models.map(({ id, inputPerMTok }) => [id, inputPerMTok]);
      await svc.refresh({ force: true });
      expect(shown()).toEqual([['openai/gpt-newer', 3], ['openai/gpt-older', 2], ['openai/only-for-this-key', undefined]]);

      // The list belongs to the key it was asked with.
      account = 'another key';
      listed = new Error('The service answered with HTTP 404.');
      await svc.refresh({ force: true });
      expect(shown()).toEqual([['openai/gpt-newer', 3], ['openai/gpt-of-others', 4], ['openai/gpt-older', 2]]);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  test('a subscription shows the list of the signed-in account and nothing else, and says why when there is none', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'goodvibes-plan-list-'));
    try {
      let account = 'first';
      let listed: string[] | Error = ['openai-codex/gpt-5.4', 'openai-codex/only-for-this-account'];
      const open = (): ModelCatalogService => new ModelCatalogService({
        cacheDir,
        listProviders: () => BUILTIN_PROVIDERS
          .filter((p) => p.id === 'openai' || p.id === 'openai-codex')
          .map((p) => ({ ...p, configured: true, ...(p.id === 'openai-codex' ? { account } : {}) })),
        discoverProviderModels: async (id) => {
          if (id !== 'openai-codex') return [];
          if (listed instanceof Error) throw listed;
          return listed;
        },
        env: {},
        dnsLookupFn: PUBLIC_DNS_STUB,
        fetchImpl: async (input) => {
          if (!String(input).includes('models.dev')) throw new Error('unreachable');
          return Response.json({
            openai: {
              models: {
                'gpt-5.4': { id: 'gpt-5.4', name: 'GPT-5.4', limit: { context: 272_000 }, cost: { input: 2, output: 8 } },
                'gpt-api-only': { id: 'gpt-api-only', name: 'API only' },
              },
            },
          });
        },
      });
      const plan = (svc: ModelCatalogService) => svc.getSnapshot({ providerId: 'openai-codex' }).models;

      const svc = open();
      await svc.refresh({ force: true });
      expect(plan(svc).map((m) => m.id)).toEqual(['openai-codex/gpt-5.4', 'openai-codex/only-for-this-account']);
      expect(plan(svc)[0]).toMatchObject({ displayName: 'GPT-5.4', contextWindow: 272_000, pricingTier: 'subscription' });

      // After a restart the saved list is there at once, also when the service does not answer.
      listed = new Error('The service answered with HTTP 503.');
      const reopened = open();
      await reopened.refresh({ force: true });
      expect(plan(reopened)).toHaveLength(2);

      // Another account never sees it.
      account = 'second';
      expect(plan(reopened)).toEqual([]);
      const res = await reopened.refresh({ force: true, providerId: 'openai-codex' });
      expect(res.models).toEqual([]);
      expect(res.reports.find((r) => r.providerId === 'openai-codex'))
        .toMatchObject({ source: 'none', count: 0, error: 'The service answered with HTTP 503.' });
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  test('builds same-tier synthetic multi-provider pools (multi/<slug>) and resolves ordered failover backends without crossing billing tiers', async () => {
    const providers = BUILTIN_PROVIDERS.map((p) => ({
      ...p,
      configured: p.id === 'openrouter' || p.id === 'groq' || p.id === 'google',
    }));
    const svc = new ModelCatalogService({
      listProviders: () => providers,
      discoverProviderModels: async () => [],
      dnsLookupFn: PUBLIC_DNS_STUB,
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('models.dev')) {
          return new Response(
            JSON.stringify({
              openrouter: {
                id: 'openrouter',
                models: {
                  'openai/gpt-oss-120b': {
                    id: 'openai/gpt-oss-120b',
                    name: 'GPT OSS 120B',
                    limit: { context: 131_072, output: 16_384 },
                    cost: { input: 0, output: 0 },
                  },
                  'deepseek/deepseek-r1': {
                    id: 'deepseek/deepseek-r1',
                    name: 'DeepSeek R1',
                    limit: { context: 128_000, output: 16_384 },
                    cost: { input: 0.55, output: 2.19 },
                  },
                },
              },
              groq: {
                id: 'groq',
                models: {
                  'openai/gpt-oss-120b': {
                    id: 'openai/gpt-oss-120b',
                    name: 'GPT OSS 120B',
                    limit: { context: 131_072, output: 16_384 },
                    cost: { input: 0, output: 0 },
                  },
                },
              },
              deepseek: {
                id: 'deepseek',
                models: {
                  'deepseek-r1': {
                    id: 'deepseek-r1',
                    name: 'DeepSeek R1',
                    limit: { context: 128_000, output: 16_384 },
                    cost: { input: 0.55, output: 2.19 },
                  },
                },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        throw new Error('local runtime unreachable');
      },
    });
    const res = await svc.refresh({ force: true });
    // Free synthetic pool across openrouter + groq (both configured -> available: true!)
    const freePool = res.models.find((m) => m.id === 'multi/gpt-oss-120b-free');
    expect(freePool).toBeDefined();
    expect(freePool!.pricingTier).toBe('free');
    expect(freePool!.available).toBe(true);
    expect(freePool!.bareModelName).toBe('gpt-oss-120b');
    expect(freePool!.synthetic?.configuredBackendCount).toBe(2);
    expect(svc.resolveSyntheticBackends('multi/gpt-oss-120b-free')).toEqual([
      'groq/openai/gpt-oss-120b',
      'openrouter/openai/gpt-oss-120b',
    ]);

    // Paid synthetic pool across openrouter (configured) + deepseek/sambanova/nvidia (unconfigured -> available: false until >=2 configured)
    const paidPool = res.models.find((m) => m.id === 'multi/deepseek-r1-paid');
    expect(paidPool).toBeDefined();
    expect(paidPool!.pricingTier).toBe('paid');
    expect(paidPool!.available).toBe(false);
    expect(paidPool!.synthetic?.backendCount).toBeGreaterThanOrEqual(2);
    expect(paidPool!.synthetic?.configuredBackendCount).toBe(1);
  });

  test('all 4 streaming adapters (openai-responses/codex, openai, anthropic, google) sniff SSE framing even when Content-Type is missing, text/plain, or application/json (zero JSON Parse error on "event:")', async () => {
    const cases: Array<{
      readonly label: string;
      readonly kind: 'openai-responses' | 'openai' | 'anthropic' | 'google';
      readonly model: string;
      readonly baseUrl: string;
      readonly contentType: string | null;
      readonly sseBody: string;
      readonly expectedText: string;
      readonly expectAcceptSse?: boolean;
    }> = [
      {
        label: 'openai-responses (codex) with application/json content-type',
        kind: 'openai-responses',
        model: 'openai-codex/gpt-6.2-sol',
        baseUrl: 'https://chatgpt.com/backend-api/codex',
        contentType: 'application/json',
        sseBody:
          'event: response.created\n'
          + 'data: {"type":"response.created","response":{"id":"resp_1","status":"in_progress"}}\n\n'
          + 'event: response.output_text.delta\n'
          + 'data: {"type":"response.output_text.delta","delta":"Hello from Codex!"}\n\n'
          + 'event: response.completed\n'
          + 'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":12,"output_tokens":4}}}\n\n',
        expectedText: 'Hello from Codex!',
        expectAcceptSse: true,
      },
      {
        label: 'openai-responses (codex) with omitted content-type',
        kind: 'openai-responses',
        model: 'openai-codex/gpt-5.4',
        baseUrl: 'https://chatgpt.com/backend-api/codex',
        contentType: null,
        sseBody:
          'event: response.output_text.done\n'
          + 'data: {"type":"response.output_text.done","text":"Done text fallback"}\n\n'
          + 'event: response.done\n'
          + 'data: {"type":"response.done","response":{"status":"completed"}}\n\n',
        expectedText: 'Done text fallback',
        expectAcceptSse: true,
      },
      {
        label: 'openai-compatible with text/plain content-type',
        kind: 'openai',
        model: 'openai/gpt-5.4',
        baseUrl: 'https://api.openai.com/v1',
        contentType: 'text/plain',
        sseBody:
          'data: {"choices":[{"delta":{"content":"Hello from OpenAI"}}]}\n\n'
          + 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'
          + 'data: [DONE]\n\n',
        expectedText: 'Hello from OpenAI',
      },
      {
        label: 'anthropic with Text/Event-Stream mixed-case / text/plain content-type',
        kind: 'anthropic',
        model: 'anthropic/claude-sonnet-4-6',
        baseUrl: 'https://api.anthropic.com',
        contentType: 'text/plain; charset=utf-8',
        sseBody:
          'event: message_start\n'
          + 'data: {"type":"message_start","message":{"usage":{"input_tokens":5,"output_tokens":0}}}\n\n'
          + 'event: content_block_start\n'
          + 'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n'
          + 'event: content_block_delta\n'
          + 'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello from Claude"}}\n\n'
          + 'event: message_delta\n'
          + 'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}\n\n'
          + 'event: message_stop\n'
          + 'data: {"type":"message_stop"}\n\n',
        expectedText: 'Hello from Claude',
      },
      {
        label: 'google gemini with application/octet-stream content-type',
        kind: 'google',
        model: 'google/gemini-2.5-pro',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        contentType: 'application/octet-stream',
        sseBody:
          'data: {"candidates":[{"content":{"parts":[{"text":"Hello from Gemini"}]},"finishReason":"STOP"}]}\n\n',
        expectedText: 'Hello from Gemini',
      },
    ];

    for (const tc of cases) {
      let seenAccept: string | undefined;
      const driver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        env: {},
        dnsLookupFn: PUBLIC_DNS_STUB,
        resolveEndpoint: () => ({ kind: tc.kind, baseUrl: tc.baseUrl, apiKey: 'test-token' }),
        fetchImpl: async (_url, init) => {
          const hdrs = init?.headers as Record<string, string> | undefined;
          seenAccept = hdrs?.['accept'] ?? hdrs?.['Accept'];
          const respHeaders = new Headers();
          if (tc.contentType !== null) respHeaders.set('content-type', tc.contentType);
          return new Response(tc.sseBody, { status: 200, headers: respHeaders });
        },
      });
      const sess = await driver.startSession({ sessionId: `sse-${tc.kind}`, cwd: tmpdir(), model: tc.model });
      let streamed = '';
      const res = await sess.sendTurn('hello', {
        onDelta: (d) => { streamed += d; },
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
      }, new AbortController().signal);
      expect(res.content).toBe(tc.expectedText);
      expect(streamed).toBe(tc.expectedText);
      if (tc.expectAcceptSse) {
        expect(seenAccept).toBe('text/event-stream');
      }
    }
  });
});
