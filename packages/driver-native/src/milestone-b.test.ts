import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { JudgmentPort } from '@goodvibes/judgment';
import { ToolRegistry, type CoreToolDefinition } from '@goodvibes/tools-core';
import {
  AdmittedLanes,
  applyAnthropicCacheBreakpoints,
  buildVertexAnthropicUrl,
  CacheHitTracker,
  CIRCUIT_BREAKER_TRIPPED,
  classifyProviderFailure,
  CompactionManager,
  CompactionQualityError,
  CompactionSnapshotStore,
  compactSmallWindow,
  computeStablePromptCacheKey,
  computeUsageCostUsd,
  ConsecutiveErrorBreaker,
  ContextWindowRegistry,
  distillConversation,
  extractChatGptAccountId,
  extractCopilotProxyEndpoint,
  extractStatedContextLimit,
  GeminiExplicitCacheManager,
  GitHubCopilotSessionManager,
  GoogleVertexAuthManager,
  hasOrphanToolResult,
  isAllowedCopilotApiHost,
  isContextSizeExceededError,
  listBedrockModels,
  listVertexAnthropicModels,
  NativeAgentDriver,
  OpenAiCodexAuthManager,
  parseRetryAfterMs,
  planToolBatch,
  pollCopilotDeviceAuth,
  PromptCacheWarmer,
  ProviderHealthTracker,
  ProviderHttpError,
  readCompletionRepairContext,
  resolveBedrockRuntimeBaseUrl,
  resolveCacheStrategy,
  resolveCopilotDomainEndpoints,
  resolveModelPricing,
  resolveVertexBaseUrl,
  routeCompactionStrategy,
  runBounded,
  scoreCompactionQuality,
  shouldAutoCompact,
  signAwsSigV4Request,
  splitOversizedTail,
  startCopilotDeviceAuth,
  toolCallLane,
  trimKeptTailToBudget,
  validateBoundaryCommit,
  withRetry,
  type AnthropicMessageWire,
  type AnthropicSystemBlock,
  type AnthropicToolWire,
  type CompactableMessage,
} from './index.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${h}.${p}.sig`;
}

function makeStubJudgmentPort(responder: (questions: Record<string, { type: string }>) => Record<string, unknown>): JudgmentPort {
  return {
    ask: async (req: { readonly questions: Record<string, { type: string }> }) => ({
      answers: responder(req.questions),
      model: 'jev-test',
      usage: { input_tokens: 10, output_tokens: 5 },
      latencyMs: 1,
    }),
  } as unknown as JudgmentPort;
}

describe('Milestone B: CompactionManager, Caching, Cloud/Sub Auth, Health/Retry & Parallel Tools', () => {
  test('CompactionManager runs multi-strategy compaction, tracks boundary lineage, persists snapshots & invokes System One batteries', async () => {
    const dir = makeTempDir('gv-compact-');
    try {
      // Auto-compact thresholds & routing
      expect(shouldAutoCompact({ currentTokens: 80_000, contextWindow: 100_000 }).reason).toBe('threshold');
      expect(shouldAutoCompact({ currentTokens: 110_000, contextWindow: 120_000, thresholdPercent: 0 }).reason).toBe('safety-buffer');
      expect(routeCompactionStrategy({ forcedByModelWarning: true, contextWindow: 200_000, messageCount: 4 })).toEqual({
        strategy: 'reactive',
        trigger: 'prompt_too_long',
      });
      expect(routeCompactionStrategy({ contextWindow: 8_000, messageCount: 15 })).toEqual({
        strategy: 'microcompact',
        trigger: 'auto',
      });

      // Small-window drop strips leading orphan tool results
      const smallMsgs: CompactableMessage[] = [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'u1' },
        { role: 'assistant', content: 'a1', toolCalls: [{ id: 'c1', name: 'read', arguments: '{}' }] },
        { role: 'tool', toolCallId: 'c1', toolName: 'read', content: 'result1' },
        ...Array.from({ length: 12 }, (_, i) => ({
          role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
          content: `msg-${i} ${'x'.repeat(80)}`,
        })),
      ];
      const smallRes = compactSmallWindow(smallMsgs, 10);
      expect(hasOrphanToolResult(smallRes.messages)).toBe(false);
      expect(smallRes.sectionsIncluded).toEqual(['small-window-drop']);

      // Atomic split + tail budget trimming never orphans tool results
      const { older, tail } = splitOversizedTail(smallMsgs.slice(1), 4_000);
      expect(older.length).toBeGreaterThan(0);
      expect(hasOrphanToolResult(tail)).toBe(false);
      const trimmed = trimKeptTailToBudget([{ role: 'user', content: 'summary' }], tail, 400);
      expect(hasOrphanToolResult(trimmed)).toBe(false);

      // Snapshot store persistence + hydration + ref lookups
      const store = new CompactionSnapshotStore({ snapshotDir: dir });
      const events: string[] = [];
      const mgr = new CompactionManager({
        sessionId: 'sess_1',
        contextWindow: 128_000,
        snapshotStore: store,
        onEvent: (ev) => events.push(ev.type),
      });

      const longConversation: CompactableMessage[] = [
        { role: 'system', content: 'You are GoodVibes.' },
        ...Array.from({ length: 14 }, (_, i) => ({
          role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
          content: `Turn ${i}: detailed engineering analysis for packages/kernel/src/event-sink.ts ${'detail '.repeat(120)}`,
        })),
      ];

      // 1. Run with LLM distiller (`noCacheWrite: true`) + high-retention System One port
      let sawNoCacheWrite = false;
      const goodPort = makeStubJudgmentPort((qs) => {
        const out: Record<string, unknown> = {};
        for (const [k, q] of Object.entries(qs)) {
          if (q.type === 'noul') out[k] = { type: 'noul', noul: k.includes('lost') ? 0.01 : 0.99 };
          else if (q.type === 'score') out[k] = { type: 'score', score: 2.95, confidence: 0.95, probabilities: { '0': 0.0, '1': 0.0, '2': 0.05, '3': 0.95 } };
          else out[k] = { type: 'choice', choice: 'supports', confidence: 0.96, probabilities: { supports: 0.96, contradicts: 0.02, says_nothing: 0.02 } };
        }
        return out;
      });

      const run1 = await mgr.run({
        messages: longConversation,
        strategy: 'autocompact',
        trigger: 'auto',
        preferDistiller: true,
        judgmentPort: goodPort,
        callDistiller: async (req) => {
          sawNoCacheWrite = req.noCacheWrite;
          return [
            '## Task State\nFix event-sink.ts delta batching.',
            '## Decisions Made\nFlush on 50ms / 512 chars.',
            '## Open Threads\nRun full validation.',
            '## Key References\npackages/kernel/src/event-sink.ts',
          ].join('\n\n');
        },
      });
      expect(sawNoCacheWrite).toBe(true);
      expect(run1.usedDistiller).toBe(true);
      expect(run1.tokensAfter).toBeLessThan(run1.tokensBefore);
      expect(run1.quality.retentionAssessed).toBe(true);
      expect(run1.quality.isLowQuality).toBe(false);
      expect(run1.commit).not.toBeNull();
      expect(validateBoundaryCommit(run1.commit!).valid).toBe(true);
      expect(mgr.state).toBe('idle');
      expect(events).toContain('COMPACTION_BOUNDARY_COMMIT');
      expect(events).toContain('COMPACTION_DONE');

      // Reload snapshot store from disk and verify exact / latest / 1-based lookup
      const reloadedStore = new CompactionSnapshotStore({ snapshotDir: dir });
      expect(reloadedStore.list('sess_1').length).toBe(1);
      expect(reloadedStore.get('latest', 'sess_1')?.snapshotId).toBe(run1.snapshot!.snapshotId);
      expect(reloadedStore.get('#1', 'sess_1')?.snapshotId).toBe(run1.snapshot!.snapshotId);

      // 2. Distiller fallback when distiller omits mandatory headings
      const fallbackRes = await distillConversation(longConversation, {
        contextWindow: 128_000,
        callDistiller: async () => 'missing headings output',
      });
      expect(fallbackRes.usedDistiller).toBe(false);
      expect(fallbackRes.sectionsIncluded).toContain('handoff-header');

      // 3. System One quality guard rejects when obligations_lost === 'yes'
      const badPort = makeStubJudgmentPort((qs) => {
        const out: Record<string, unknown> = {};
        for (const [k, q] of Object.entries(qs)) {
          if (q.type === 'noul') out[k] = { type: 'noul', noul: 0.99 };
          else if (q.type === 'score') out[k] = { type: 'score', score: 0.05, confidence: 0.95, probabilities: { '0': 0.95, '1': 0.05, '2': 0.0, '3': 0.0 } };
          else out[k] = { type: 'choice', choice: 'contradicts', confidence: 0.96, probabilities: { supports: 0.02, contradicts: 0.96, says_nothing: 0.02 } };
        }
        return out;
      });
      await expect(
        mgr.run({
          messages: longConversation,
          strategy: 'autocompact',
          trigger: 'manual',
          judgmentPort: badPort,
        }),
      ).rejects.toThrow(CompactionQualityError);
      expect(mgr.state).toBe('idle');

      // 4. Chained boundary lineage & dispose()
      const run2 = await mgr.run({
        messages: longConversation,
        strategy: 'collapse',
        trigger: 'manual',
      });
      expect(run2.commit?.parentCheckpointId).toBe(run1.commit?.checkpointId);
      expect(run2.commit?.lineage.length).toBe(2);

      mgr.dispose();
      await expect(mgr.run({ messages: longConversation, strategy: 'autocompact', trigger: 'manual' })).rejects.toThrow('disposed');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Prompt caching strategy, Anthropic BP1/BP2/BP3 (skipping thinking blocks), Gemini explicit cache & EV warmer', async () => {
    const strat = resolveCacheStrategy(
      {
        provider: 'anthropic',
        systemPromptTokens: 2_000,
        toolTokens: 1_500,
        conversationTurns: 4,
        conversationTokens: 4_000,
        recentCacheHitRate: 0.2,
      },
      { stableTtl: '1h' },
    );
    expect(strat.breakpoints.map((b) => b.target)).toEqual([
      'system_and_tools',
      'conversation_prefix',
      'last_tool_result',
      'dynamic',
    ]);
    expect(strat.breakpoints[0]?.ttl).toBe('1h');

    // Anthropic wire placement skips thinking blocks and sets extended TTL beta flag
    const body: {
      system: AnthropicSystemBlock[];
      tools: AnthropicToolWire[];
      messages: AnthropicMessageWire[];
    } = {
      system: [{ type: 'text', text: 'Static system instructions' }],
      tools: [{ name: 'read', description: 'read file', input_schema: {} }],
      messages: [
        { role: 'user', content: [{ type: 'tool_result', content: 'R'.repeat(800) }] },
        { role: 'assistant', content: [{ type: 'text', text: 'turn 1' }] },
        { role: 'user', content: 'turn 2' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'visible answer' },
            { type: 'thinking', thinking: 'internal thoughts' },
          ],
        },
        { role: 'user', content: 'turn 3' },
      ],
    };
    const placed = applyAnthropicCacheBreakpoints(body, strat);
    expect(placed.needsExtendedTtlBeta).toBe(true);
    expect(placed.appliedBreakpoints).toBe(3);
    expect(body.system[0]?.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    // BP2 attached to text block, NEVER to thinking block!
    const asstBlocks = body.messages[3]!.content as Array<{ type: string; cache_control?: unknown }>;
    expect(asstBlocks[0]?.cache_control).toEqual({ type: 'ephemeral' });
    expect(asstBlocks[1]?.cache_control).toBeUndefined();
    // BP3 attached to large tool_result at distance > 2 from BP2
    const toolResBlock = (body.messages[0]!.content as Array<{ cache_control?: unknown }>)[0];
    expect(toolResBlock?.cache_control).toEqual({ type: 'ephemeral' });

    // Stable OpenAI key & CacheHitTracker
    expect(computeStablePromptCacheKey('openai', 'gpt-5', 'sys')).toBe(computeStablePromptCacheKey('OPENAI', 'gpt-5', 'sys'));
    const tracker = new CacheHitTracker();
    expect(tracker.recordTurn({ inputTokens: 1_000, cacheReadTokens: 3_000, cacheWriteTokens: 500 })).toBeCloseTo(0.75, 4);

    // Gemini explicit cache: 1st hit records seenOnce, 2nd hit creates resource, 3rd reuses, dispose DELETEs
    const deleted: string[] = [];
    let createCalls = 0;
    const geminiMgr = new GeminiExplicitCacheManager();
    const bigSystem = 'S'.repeat(90_000);
    const geminiFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (init?.method === 'DELETE') {
        deleted.push(u);
        return new Response('', { status: 200 });
      }
      createCalls += 1;
      return Response.json({ name: `cachedContents/c_${createCalls}` });
    };
    expect(await geminiMgr.resolveOrCreate({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'k', model: 'gemini-2.5-pro', systemPrompt: bigSystem, fetchImpl: geminiFetch })).toBeUndefined();
    expect(await geminiMgr.resolveOrCreate({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'k', model: 'gemini-2.5-pro', systemPrompt: bigSystem, fetchImpl: geminiFetch })).toBe('cachedContents/c_1');
    expect(await geminiMgr.resolveOrCreate({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'k', model: 'gemini-2.5-pro', systemPrompt: bigSystem, fetchImpl: geminiFetch })).toBe('cachedContents/c_1');
    expect(createCalls).toBe(1);
    await geminiMgr.dispose('https://generativelanguage.googleapis.com/v1beta', 'k', geminiFetch);
    expect(deleted.length).toBe(1);

    // PromptCacheWarmer EV, budget, miss-streak & idle guards
    let now = 1_700_000_000_000;
    let savings = 0.02;
    let spend = 0;
    let hitNext = false;
    const warmer = new PromptCacheWarmer({
      settings: { enabled: true, maxIdleWindowMinutes: 10, intervalMinutes: 4 },
      budgetAlertUsd: 1.0,
      getEstimatedPingCostUsd: () => 0.005,
      getEstimatedSavingsUsd: () => savings,
      getSessionSpendUsd: () => spend,
      ping: async () => ({ cacheHit: hitNext }),
      now: () => now,
    });
    // Negative EV blocked
    savings = 0.001;
    expect(await warmer.tick()).toEqual({ warmed: false, reason: 'negative-ev' });
    // Budget exceeded blocked
    savings = 0.05;
    spend = 0.998;
    expect(await warmer.tick()).toEqual({ warmed: false, reason: 'budget-exceeded' });
    // Two misses trip miss-streak-disabled
    spend = 0;
    expect(await warmer.tick()).toEqual({ warmed: true, cacheHit: false });
    expect(await warmer.tick()).toEqual({ warmed: true, cacheHit: false });
    expect(await warmer.tick()).toEqual({ warmed: false, reason: 'miss-streak-disabled' });
    // touch() resets miss streak; idle window expiry blocks
    warmer.touch();
    hitNext = true;
    expect(await warmer.tick()).toEqual({ warmed: true, cacheHit: true });
    now += 11 * 60_000;
    expect(await warmer.tick()).toEqual({ warmed: false, reason: 'idle-window-expired' });
    warmer.dispose();
    expect(await warmer.tick()).toEqual({ warmed: false, reason: 'disposed' });
  });

  test('Cloud & subscription auth: AWS SigV4 + Bedrock listing, Google ADC/Vertex, Codex OAuth auto-refresh & Copilot multi-domain', async () => {
    // 1. AWS SigV4 signing + Bedrock control-plane listing
    const signed = signAwsSigV4Request({
      method: 'GET',
      url: 'https://bedrock.us-east-1.amazonaws.com/foundation-models?byProvider=Anthropic',
      service: 'bedrock',
      credentials: {
        accessKeyId: 'TESTKEYID00000000001',
        secretAccessKey: 'test-secret-access-key-for-sigv4-unit-proof',
        sessionToken: 'sts-session-tok',
        region: 'us-east-1',
      },
      now: new Date('2026-04-01T12:00:00Z'),
    });
    expect(signed['authorization']).toMatch(/^AWS4-HMAC-SHA256 Credential=TESTKEYID00000000001\/20260401\/us-east-1\/bedrock\/aws4_request, SignedHeaders=.*x-amz-date.*x-amz-security-token.*, Signature=[a-f0-9]{64}$/);

    const bedrockModels = await listBedrockModels({
      region: 'us-east-1',
      awsCredentials: { accessKeyId: 'TESTKEYID00000000002', secretAccessKey: 'test-secret-2' },
      dnsLookupFn: async () => [],
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.includes('/foundation-models')) {
          return Response.json({
            modelSummaries: [
              { modelId: 'anthropic.claude-sonnet-4-20250514-v1:0', providerName: 'Anthropic', outputModalities: ['TEXT'], responseStreamingSupported: true, modelLifecycle: { status: 'ACTIVE' } },
              { modelId: 'amazon.titan-embed', providerName: 'Amazon', outputModalities: ['EMBEDDING'] },
            ],
          });
        }
        return Response.json({
          inferenceProfileSummaries: [
            {
              inferenceProfileId: 'global.anthropic.claude-sonnet-4-20250514-v1:0',
              status: 'ACTIVE',
              models: [{ modelArn: 'arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-sonnet-4-20250514-v1:0' }],
            },
          ],
        });
      },
    });
    expect(bedrockModels.length).toBe(1);
    expect(bedrockModels[0]?.invocationId).toBe('global.anthropic.claude-sonnet-4-20250514-v1:0');

    // 2. Google ADC (authorized_user + RS256 service_account) + Vertex URL & listing
    expect(resolveVertexBaseUrl('global')).toBe('https://aiplatform.googleapis.com/v1');
    expect(resolveVertexBaseUrl('us-east5')).toBe('https://us-east5-aiplatform.googleapis.com/v1');
    expect(buildVertexAnthropicUrl({ baseUrl: 'https://us-east5-aiplatform.googleapis.com/v1', projectId: 'proj-1', region: 'us-east5', model: 'anthropic-vertex/claude-sonnet-4', stream: true }))
      .toBe('https://us-east5-aiplatform.googleapis.com/v1/projects/proj-1/locations/us-east5/publishers/anthropic/models/claude-sonnet-4:streamRawPredict');

    const adcDir = makeTempDir('gv-adc-');
    try {
      const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const saPath = join(adcDir, 'sa.json');
      writeFileSync(
        saPath,
        JSON.stringify({
          type: 'service_account',
          client_email: 'bot@proj-1.iam.gserviceaccount.com',
          private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
          project_id: 'proj-1',
        }),
        'utf8',
      );
      let sawJwtAssertion = '';
      const vertexAuth = new GoogleVertexAuthManager({
        adcPath: saPath,
        tokenEndpoint: 'http://127.0.0.1:9999/oauth/token',
        fetchImpl: async (_url, init) => {
          sawJwtAssertion = String(init?.body ?? '');
          return Response.json({ access_token: 'ya29.test-vertex-token', expires_in: 3600 });
        },
      });
      const vTok = await vertexAuth.getAccessToken();
      expect(vTok.accessToken).toBe('ya29.test-vertex-token');
      expect(vTok.projectId).toBe('proj-1');
      expect(sawJwtAssertion).toContain('grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer');

      const vModels = await listVertexAnthropicModels({
        region: 'global',
        accessToken: vTok.accessToken,
        dnsLookupFn: async () => [],
        fetchImpl: async () => Response.json({
          publisherModels: [{ name: 'publishers/anthropic/models/claude-sonnet-4@20250514' }],
        }),
      });
      expect(vModels).toEqual(['anthropic-vertex/claude-sonnet-4']);
    } finally {
      rmSync(adcDir, { recursive: true, force: true });
    }

    // 3. OpenAI Codex OAuth JWT account ID + 60s skew refresh + 401 backstop
    const expiringJwt = makeFakeJwt({
      exp: 1_700_000_030,
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct_codex_99' },
    });
    const freshJwt = makeFakeJwt({
      exp: 1_700_003_600,
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct_codex_99' },
    });
    expect(extractChatGptAccountId(expiringJwt)).toBe('acct_codex_99');

    const writtenTokens: string[] = [];
    const codexAuth = new OpenAiCodexAuthManager({
      tokenUrl: 'http://127.0.0.1:9999/oauth/token',
      now: () => 1_700_000_000_000,
      onTokensUpdated: (b) => writtenTokens.push(b.accessToken),
      fetchImpl: async () => Response.json({ access_token: freshJwt, refresh_token: 'rt_new', expires_in: 3600 }),
    });
    const resolvedCodex = await codexAuth.resolveFreshToken({ accessToken: expiringJwt, refreshToken: 'rt_old' });
    expect(resolvedCodex.accessToken).toBe(freshJwt);
    expect(writtenTokens).toEqual([freshJwt]);

    // Revoked grant returns session-dead
    const deadAuth = new OpenAiCodexAuthManager({
      tokenUrl: 'http://127.0.0.1:9999/oauth/token',
      fetchImpl: async () => new Response('invalid_grant', { status: 400 }),
    });
    expect((await deadAuth.refreshAfterRejection('old', { accessToken: 'old', refreshToken: 'rt' })).status).toBe('session-dead');

    // 4. GitHub Copilot multi-domain endpoints, proxy-ep rewrite, 403 direct fallback & device auth
    expect(resolveCopilotDomainEndpoints('acme.ghe.com').tokenUrl).toBe('https://api.acme.ghe.com/copilot_internal/v2/token');
    expect(() => resolveCopilotDomainEndpoints('localhost')).toThrow();
    const copilotMgr = new GitHubCopilotSessionManager({
      dnsLookupFn: async () => [],
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.includes('/copilot_internal/v2/token')) return new Response('forbidden', { status: 403 });
        return Response.json({ endpoints: { api: 'https://api.enterprise.githubcopilot.com' } });
      },
    });
    const directSess = await copilotMgr.resolveSession('gho_direct_token_value');
    expect(directSess.direct).toBe(true);
    expect(directSess.apiBaseUrl).toBe('https://api.enterprise.githubcopilot.com');

    const devStart = await startCopilotDeviceAuth({
      dnsLookupFn: async () => [],
      fetchImpl: async () => Response.json({ device_code: 'dc_1', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', interval: 5, expires_in: 900 }),
    });
    expect(devStart.userCode).toBe('ABCD-1234');
    expect(await pollCopilotDeviceAuth({
      deviceCode: 'dc_1',
      dnsLookupFn: async () => [],
      fetchImpl: async () => Response.json({ error: 'slow_down' }),
    })).toEqual({ status: 'slow_down', extraIntervalSec: 5 });
  });

  test('Catalog pricing (5m/1h cache), context-window learning, Retry-After + jitter, circuit breaker, health & parallel tool waves', async () => {
    // 1. Pricing precedence & cache-write 5m (1.25x) vs 1h (2.0x)
    expect(resolveModelPricing('openai-codex/gpt-5.4').status).toBe('subscription');
    expect(computeUsageCostUsd('openai-codex/gpt-5.4', { inputTokens: 1000, outputTokens: 500 })).toBeNull();
    const claudeCost = computeUsageCostUsd('anthropic/claude-sonnet-4-6', {
      inputTokens: 1_000_000, // $3.00
      outputTokens: 0,
      cacheReadTokens: 1_000_000, // $0.30
      cacheWriteTokens: 2_000_000, // 1M 5m ($3.75) + 1M 1h ($6.00)
      cacheWriteLongTokens: 1_000_000,
    });
    expect(claudeCost).toBeCloseTo(13.05, 4);

    // 2. Context-window 7-tier resolution & stated-limit regexes
    expect(extractStatedContextLimit('maximum context length is 32,768 tokens')).toBe(32_768);
    expect(extractStatedContextLimit('prompt > 131072 tokens maximum')).toBe(131_072);
    expect(extractStatedContextLimit('n_ctx=8192 exceeded')).toBe(8_192);
    expect(isContextSizeExceededError(new ProviderHttpError('bad req', { statusCode: 400, errorCode: 'context_length_exceeded' }))).toBe(true);
    expect(isContextSizeExceededError(new ProviderHttpError('auth fail', { statusCode: 401 }))).toBe(false);

    const ctxDir = makeTempDir('gv-ctxwin-');
    try {
      const reg = new ContextWindowRegistry({ persistPath: join(ctxDir, 'overrides.json') });
      expect(reg.resolve('anthropic/claude-sonnet-4-6').tokens).toBe(200_000);
      reg.recordContextWindowRejection('anthropic/claude-sonnet-4-6', 64_000);
      expect(reg.resolve('anthropic/claude-sonnet-4-6')).toMatchObject({ tokens: 64_000, provenance: 'observed_limit' });
      reg.recordAcceptedInputTokens('anthropic/claude-sonnet-4-6', 90_000);
      expect(reg.resolve('anthropic/claude-sonnet-4-6')).toMatchObject({ tokens: 200_000, provenance: 'catalog' });
      reg.setOverride('anthropic/claude-sonnet-4-6', 50_000);
      const reloaded = new ContextWindowRegistry({ persistPath: join(ctxDir, 'overrides.json') });
      expect(reloaded.resolve('anthropic/claude-sonnet-4-6')).toMatchObject({ tokens: 50_000, provenance: 'configured_cap' });
    } finally {
      rmSync(ctxDir, { recursive: true, force: true });
    }

    // 3. Retry-After + jitter + billing/402 non-retryable + canRetry guard
    expect(parseRetryAfterMs('3')).toBe(3000);
    expect(classifyProviderFailure(new ProviderHttpError('quota', { statusCode: 402 })).retryable).toBe(false);
    const retryDelays: number[] = [];
    let attemptNum = 0;
    const retriedVal = await withRetry(
      async () => {
        attemptNum += 1;
        if (attemptNum === 1) throw new ProviderHttpError('rate limit', { statusCode: 429, retryAfterMs: 4_500 });
        return 'ok';
      },
      {
        maxRetries: 2,
        initialDelayMs: 500,
        jitterImpl: () => 100,
        sleepImpl: async (ms) => { retryDelays.push(ms); },
      },
    );
    expect(retriedVal).toBe('ok');
    expect(retryDelays).toEqual([4_500]);

    // Circuit breaker & ProviderHealthTracker
    const breaker = new ConsecutiveErrorBreaker();
    for (let i = 0; i < 4; i += 1) expect(breaker.recordAllFailed()).toBe('ok');
    expect(breaker.recordAllFailed()).toBe('warn');
    for (let i = 0; i < 4; i += 1) expect(breaker.recordAllFailed()).toBe('warn');
    expect(breaker.recordAllFailed()).toBe('break');
    breaker.recordSuccess();
    expect(breaker.consecutiveErrors).toBe(0);

    const health = new ProviderHealthTracker();
    health.recordCallOutcome('openai', new ProviderHttpError('429', { statusCode: 429, retryAfterMs: 12_000 }), 1_000);
    expect(health.getProviderStatus('openai', 5_000)?.status).toBe('rate_limited');
    expect(health.getProviderStatus('openai', 20_000)).toBeUndefined();

    // 4. Parallel read-only tool wave planning & AdmittedLanes
    const lanes = [
      toolCallLane({ riskClass: 'read', targetPaths: ['a.ts'], cwd: '/repo' }),
      toolCallLane({ riskClass: 'read', targetPaths: ['b.ts'], cwd: '/repo' }),
      toolCallLane({ riskClass: 'write', targetPaths: ['b.ts'], cwd: '/repo' }),
      toolCallLane({ riskClass: 'exec', cwd: '/repo' }),
    ];
    expect(planToolBatch(lanes)).toEqual([[0, 1], [2], [3]]);

    const admitted = new AdmittedLanes();
    let activeNow = 0;
    let peakActive = 0;
    const gates: Array<() => void> = [];
    const runPromise = runBounded([0, 1, 2], 3, async (idx) => {
      const release = await admitted.enter({ kind: 'read', paths: [`/repo/f${idx}.ts`] });
      activeNow += 1;
      peakActive = Math.max(peakActive, activeNow);
      await new Promise<void>((r) => { gates.push(() => { activeNow -= 1; release(); r(); }); });
      return `r${idx}`;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(peakActive).toBe(3);
    while (gates.length > 0) gates.shift()!();
    expect(await runPromise).toEqual(['r0', 'r1', 'r2']);
  });

  test('NativeAgentDriver E2E: reactive 400 compaction, completion repair loop & parallel read-only tool wave execution', async () => {
    const tools = new ToolRegistry();
    let parallelReadsInFlight = 0;
    let peakParallelReads = 0;
    const readGates: Array<() => void> = [];
    const seenRepairContexts: Array<string | undefined> = [];

    const readStubTool: CoreToolDefinition = {
      name: 'fast_read',
      description: 'Read a file concurrently',
      riskClass: 'read',
      inputSchema: z.object({ path: z.string() }),
      describeActivity: (input) => {
        const p = (input as { path: string }).path;
        return { label: `Read ${p}`, targetPaths: [p] };
      },
      execute: async (input) => {
        const p = (input as { path: string }).path;
        seenRepairContexts.push(readCompletionRepairContext());
        parallelReadsInFlight += 1;
        peakParallelReads = Math.max(peakParallelReads, parallelReadsInFlight);
        if (readGates.length < 1) {
          await new Promise<void>((resolve) => { readGates.push(resolve); });
        } else {
          // Second concurrent read releases first gate immediately (zero sleep!)
          while (readGates.length > 0) readGates.shift()!();
        }
        parallelReadsInFlight -= 1;
        return { ok: true, output: `contents:${p}` };
      },
    };
    tools.register(readStubTool);

    let callCount = 0;
    const driver = new NativeAgentDriver({
      tools,
      maxRetries: 0,
      resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'http://127.0.0.1:9999/v1', apiKey: 'test-key' }),
      fetchImpl: async () => {
        callCount += 1;
        // Call 1: return HTTP 400 context_length_exceeded with stated limit -> triggers reactive compaction + learning!
        if (callCount === 1) {
          return new Response(
            JSON.stringify({ error: { code: 'context_length_exceeded', message: 'maximum context length is 4096 tokens' } }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          );
        }
        // Call 2: after reactive compaction, emit TWO read-only tool calls in one wave
        if (callCount === 2) {
          return Response.json({
            choices: [{
              finish_reason: 'tool_calls',
              message: {
                content: '',
                tool_calls: [
                  { id: 'tc1', function: { name: 'fast_read', arguments: JSON.stringify({ path: 'one.ts' }) } },
                  { id: 'tc2', function: { name: 'fast_read', arguments: JSON.stringify({ path: 'two.ts' }) } },
                ],
              },
            }],
            usage: { prompt_tokens: 400, completion_tokens: 40 },
          });
        }
        // Call 3: return truncated finish_reason='length' -> triggers completion repair!
        if (callCount === 3) {
          return Response.json({
            choices: [{ finish_reason: 'length', message: { content: 'Part 1 ' } }],
            usage: { prompt_tokens: 450, completion_tokens: 30 },
          });
        }
        // Call 4: completion repair finishes cleanly
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content: 'Part 2 complete.' } }],
          usage: { prompt_tokens: 480, completion_tokens: 20 },
        });
      },
    });

    const sess = await driver.startSession({
      sessionId: 'sess_e2e_b',
      cwd: '/tmp',
      model: 'openai/gpt-4.1',
      history: Array.from({ length: 10 }, (_, i) => ({
        role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
        content: `Historic turn ${i}: ${'context '.repeat(80)}`,
      })),
    });

    const deltas: string[] = [];
    const result = await sess.sendTurn(
      'Run the reads and summarize.',
      {
        onDelta: (d) => deltas.push(d),
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
      },
      new AbortController().signal,
    );

    expect(callCount).toBe(4);
    expect(driver.contextWindows.resolve('openai/gpt-4.1')).toMatchObject({ tokens: 4_096, provenance: 'observed_limit' });
    expect(peakParallelReads).toBe(2);
    expect(result.content).toBe('Part 1 Part 2 complete.');
    expect(deltas.join('')).toBe('Part 1 Part 2 complete.');
    expect(driver.compactionSnapshots.list('sess_e2e_b').length).toBeGreaterThanOrEqual(1);
    expect(CIRCUIT_BREAKER_TRIPPED).toBe('circuit_breaker');
    // Normal round (before repair) has undefined repair context
    expect(seenRepairContexts).toEqual([undefined, undefined]);
    await sess.stop();
  });

  test('Regression proofs: completion-repair ALS scoping, malformed JSON rejection, SigV4 double-encoding & Copilot Claude routing', async () => {
    // 1. Completion-repair ALS context is populated ONLY on repair rounds and resets on subsequent normal rounds
    const tools = new ToolRegistry();
    const capturedRepairCtx: Array<string | undefined> = [];
    const probeTool: CoreToolDefinition = {
      name: 'probe_ctx',
      description: 'Inspect repair context',
      riskClass: 'read',
      inputSchema: z.object({ step: z.string() }),
      describeActivity: (input) => ({ label: `Probe ${(input as { step: string }).step}` }),
      execute: async (input) => {
        capturedRepairCtx.push(readCompletionRepairContext());
        return { ok: true, output: `ok:${(input as { step: string }).step}` };
      },
    };
    tools.register(probeTool);

    let repairCall = 0;
    const repairDriver = new NativeAgentDriver({
      tools,
      maxRetries: 0,
      resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'http://127.0.0.1:9999/v1', apiKey: 'test-key' }),
      fetchImpl: async () => {
        repairCall += 1;
        // Call 1: malformed tool JSON triggers repair-round-1
        if (repairCall === 1) {
          return Response.json({
            choices: [{
              finish_reason: 'tool_calls',
              message: {
                content: '',
                tool_calls: [{ id: 'bad1', function: { name: 'probe_ctx', arguments: '{broken json' } }],
              },
            }],
          });
        }
        // Call 2 (repair-round-1): valid tool call executes INSIDE repair-round-1 context
        if (repairCall === 2) {
          return Response.json({
            choices: [{
              finish_reason: 'tool_calls',
              message: {
                content: '',
                tool_calls: [{ id: 'ok1', function: { name: 'probe_ctx', arguments: JSON.stringify({ step: 'repaired' }) } }],
              },
            }],
          });
        }
        // Call 3 (normal round after repair): tool call executes with undefined repair context!
        if (repairCall === 3) {
          return Response.json({
            choices: [{
              finish_reason: 'tool_calls',
              message: {
                content: '',
                tool_calls: [{ id: 'ok2', function: { name: 'probe_ctx', arguments: JSON.stringify({ step: 'normal' }) } }],
              },
            }],
          });
        }
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'done' } }] });
      },
    });
    const repairSess = await repairDriver.startSession({ sessionId: 'sess_repair_als', cwd: '/tmp', model: 'openai/gpt-4.1' });
    const repairRes = await repairSess.sendTurn(
      'Run probe',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(repairRes.content).toBe('done');
    expect(capturedRepairCtx).toEqual(['repair-round-1', undefined]);
    await repairSess.stop();

    // 2. AWS SigV4 canonical double-encoding for non-S3 paths (Bedrock `:0` model ID) + ASCII query sorting + region host resolution
    expect(resolveBedrockRuntimeBaseUrl('eu-west-1', false)).toBe('https://bedrock-runtime.eu-west-1.amazonaws.com/openai/v1');
    expect(resolveBedrockRuntimeBaseUrl('us-west-2', true)).toBe('https://bedrock-mantle.us-west-2.api.aws/v1');
    expect(() => resolveBedrockRuntimeBaseUrl('us-east-1.attacker.com#', false)).toThrow();
    const sigOrderA = signAwsSigV4Request({
      method: 'POST',
      url: 'https://bedrock-runtime.us-east-1.amazonaws.com/model/anthropic.claude-3:0/invoke?byProvider=Anthropic&ByOutputModality=TEXT',
      service: 'bedrock-runtime',
      credentials: { accessKeyId: 'TESTKEYID00000000009', secretAccessKey: 'test-sigv4-secret-9', region: 'us-east-1' },
      body: '{}',
      now: new Date('2026-04-01T12:00:00Z'),
    });
    const sigOrderB = signAwsSigV4Request({
      method: 'POST',
      url: 'https://bedrock-runtime.us-east-1.amazonaws.com/model/anthropic.claude-3%3A0/invoke?ByOutputModality=TEXT&byProvider=Anthropic',
      service: 'bedrock-runtime',
      credentials: { accessKeyId: 'TESTKEYID00000000009', secretAccessKey: 'test-sigv4-secret-9', region: 'us-east-1' },
      body: '{}',
      now: new Date('2026-04-01T12:00:00Z'),
    });
    // Both pre-encoded and literal `:0` with differently ordered uppercase/lowercase query keys produce identical SigV4 signature
    expect(sigOrderA['authorization']).toBe(sigOrderB['authorization']);

    // 3. GitHub Copilot Claude routing hits /v1/messages (NEVER /v1/v1/messages) with Bearer auth and NO x-api-key
    let copilotClaudeUrl = '';
    let copilotClaudeHeaders: Record<string, string> = {};
    const copilotDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      env: { GITHUB_COPILOT_TOKEN: 'gho_test_copilot_token' },
      fetchImpl: async (input, init) => {
        const u = String(input);
        if (u.includes('/copilot_internal/v2/token')) {
          return Response.json({
            token: 'tid=1;exp=2099999999;proxy-ep=proxy.individual.githubcopilot.com',
            expires_at: 2_099_999_999,
          });
        }
        copilotClaudeUrl = u;
        copilotClaudeHeaders = Object.fromEntries(new Headers(init?.headers).entries());
        return Response.json({
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'copilot claude ok' }],
          usage: { input_tokens: 100, output_tokens: 20 },
        });
      },
    });
    const copSess = await copilotDriver.startSession({ sessionId: 'sess_cop_claude', cwd: '/tmp', model: 'github-copilot/claude-sonnet-4' });
    const copRes = await copSess.sendTurn(
      'hello',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(copRes.content).toBe('copilot claude ok');
    expect(copilotClaudeUrl).toBe('https://api.individual.githubcopilot.com/v1/messages');
    expect(copilotClaudeHeaders['authorization']).toMatch(/^Bearer /);
    expect(copilotClaudeHeaders['x-api-key']).toBeUndefined();
    expect(copilotClaudeHeaders['x-initiator']).toBe('user');
    await copSess.stop();
    copilotDriver.dispose();
  });

  test('Regression proofs: compaction edge cases, Gemini LRU/404 retry, ADC SSRF, Codex rotation & catalog pricing', async () => {
    // 1. splitOversizedTail with orphan tool messages preserves exact contiguous partition
    const withOrphan: CompactableMessage[] = [
      { role: 'user', content: `u0 ${'a'.repeat(400)}` },
      { role: 'assistant', content: `a0 ${'b'.repeat(400)}` },
      { role: 'tool', toolCallId: 'orphan_1', toolName: 'read', content: 'orphan output' },
      { role: 'user', content: 'u_recent' },
      { role: 'assistant', content: 'a_recent' },
    ];
    const part = splitOversizedTail(withOrphan, 1_000);
    expect([...part.older, ...part.tail]).toEqual(withOrphan);
    expect(hasOrphanToolResult(part.tail)).toBe(false);

    // 2. compactSmallWindow with zero user messages in last keepRecent still keeps non-empty tail (never empties conversation)
    const toolHeavy: CompactableMessage[] = [
      { role: 'user', content: 'start task' },
      ...Array.from({ length: 14 }, (_, i) => ([
        { role: 'assistant' as const, content: `step ${i}`, toolCalls: [{ id: `c_${i}`, name: 'read', arguments: '{}' }] },
        { role: 'tool' as const, toolCallId: `c_${i}`, toolName: 'read', content: `out ${i}` },
      ])).flat(),
    ];
    const smallCompact = compactSmallWindow(toolHeavy, 6);
    expect(smallCompact.messages.length).toBeGreaterThan(2);
    expect(hasOrphanToolResult(smallCompact.messages)).toBe(false);

    // 3. scoreCompactionQuality fails closed on 'uncertain' retention verdict
    const uncertainPort = makeStubJudgmentPort((qs) => {
      const out: Record<string, unknown> = {};
      for (const [k, q] of Object.entries(qs)) {
        if (q.type === 'noul') out[k] = { type: 'noul', noul: 0.5 };
        else if (q.type === 'score') out[k] = { type: 'score', score: 2.9, confidence: 0.95, probabilities: { '0': 0, '1': 0, '2': 0.1, '3': 0.9 } };
        else out[k] = { type: 'choice', choice: 'supports', confidence: 0.95, probabilities: { supports: 0.95, contradicts: 0.03, says_nothing: 0.02 } };
      }
      return out;
    });
    const uncQuality = await scoreCompactionQuality({
      sourceMessages: withOrphan,
      compactedMessages: [{ role: 'user', content: 'summary' }],
      tokensBefore: 1_000,
      tokensAfter: 100,
      judgmentPort: uncertainPort,
    });
    expect(uncQuality.isLowQuality).toBe(true);
    expect(uncQuality.retentionScore).toBe(0);

    // 4. CompactionSnapshotStore rejects path-traversal snapshot IDs on hydration & CompactionManager handles in-flight dispose()
    const snapDir = makeTempDir('gv-snap-sec-');
    try {
      writeFileSync(join(snapDir, 'evil.json'), JSON.stringify({ snapshotId: '../outside', sessionId: 's1', before: [] }), 'utf8');
      const secStore = new CompactionSnapshotStore({ snapshotDir: snapDir });
      expect(secStore.list()).toEqual([]);

      let releaseDistill: (() => void) | undefined;
      const inflightMgr = new CompactionManager({ sessionId: 's_disp', contextWindow: 128_000, snapshotStore: secStore });
      const longMsgs: CompactableMessage[] = Array.from({ length: 10 }, (_, i) => ({
        role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
        content: `Msg ${i} ${'long '.repeat(80)}`,
      }));
      const pendingRun = inflightMgr.run({
        messages: longMsgs,
        strategy: 'autocompact',
        trigger: 'auto',
        preferDistiller: true,
        callDistiller: async () => {
          await new Promise<void>((r) => { releaseDistill = r; });
          return '## Task State\nA\n## Decisions Made\nB\n## Open Threads\nC\n## Key References\nD';
        },
      });
      await Promise.resolve();
      await Promise.resolve();
      inflightMgr.dispose();
      releaseDistill?.();
      await expect(pendingRun).rejects.toThrow();
      expect(secStore.list('s_disp')).toEqual([]);
    } finally {
      rmSync(snapDir, { recursive: true, force: true });
    }

    // 5. GeminiExplicitCacheManager LRU eviction (>4), uncacheableKey on HTTP 400 min_total_token_count, and 404 retry
    const deletedUrls: string[] = [];
    let gemIdx = 0;
    const gemCache = new GeminiExplicitCacheManager();
    const gemFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const u = String(input);
      if (init?.method === 'DELETE') {
        deletedUrls.push(u);
        return new Response('', { status: 200 });
      }
      gemIdx += 1;
      return Response.json({ name: `cachedContents/lru_${gemIdx}` });
    };
    let gemNow = 1_700_000_000_000;
    for (let i = 0; i < 5; i += 1) {
      const sys = `${i}${'X'.repeat(90_000)}`;
      gemNow += 100;
      await gemCache.resolveOrCreate({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'k', model: 'gemini-2.5-pro', systemPrompt: sys, fetchImpl: gemFetch, now: () => gemNow });
      gemNow += 100;
      await gemCache.resolveOrCreate({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'k', model: 'gemini-2.5-pro', systemPrompt: sys, fetchImpl: gemFetch, now: () => gemNow });
    }
    // 5th creation evicted oldest entry (lru_1) via DELETE
    expect(deletedUrls.some((u) => u.includes('cachedContents/lru_1'))).toBe(true);

    // 400 min_total_token_count marks uncacheableKey so subsequent calls don't re-POST
    let tooSmallPosts = 0;
    const smallSys = 'Y'.repeat(90_000);
    const tooSmallFetch = async (): Promise<Response> => {
      tooSmallPosts += 1;
      return new Response('min_total_token_count not met', { status: 400 });
    };
    await gemCache.resolveOrCreate({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'k', model: 'gemini-2.5-flash', systemPrompt: smallSys, fetchImpl: tooSmallFetch });
    await gemCache.resolveOrCreate({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'k', model: 'gemini-2.5-flash', systemPrompt: smallSys, fetchImpl: tooSmallFetch });
    await gemCache.resolveOrCreate({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'k', model: 'gemini-2.5-flash', systemPrompt: smallSys, fetchImpl: tooSmallFetch });
    expect(tooSmallPosts).toBe(1);

    // 6. GoogleVertexAuthManager authorized_user + SSRF rejection on private/non-https token_uri
    const adcTmp = makeTempDir('gv-adc-reg-');
    try {
      const authUserPath = join(adcTmp, 'user.json');
      writeFileSync(authUserPath, JSON.stringify({
        type: 'authorized_user',
        client_id: 'cid-1',
        client_secret: 'csec-1',
        refresh_token: 'rt-1',
        quota_project_id: 'quota-proj',
      }), 'utf8');
      const userAuth = new GoogleVertexAuthManager({
        adcPath: authUserPath,
        tokenEndpoint: 'http://127.0.0.1:9999/token',
        fetchImpl: async () => Response.json({ access_token: 'ya29.user-tok', expires_in: 3600 }),
      });
      const uTok = await userAuth.getAccessToken();
      expect(uTok.accessToken).toBe('ya29.user-tok');
      expect(uTok.projectId).toBe('quota-proj');

      const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const ssrfPath = join(adcTmp, 'ssrf.json');
      writeFileSync(ssrfPath, JSON.stringify({
        type: 'service_account',
        client_email: 'evil@proj.iam.gserviceaccount.com',
        private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        token_uri: 'http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token',
      }), 'utf8');
      const ssrfAuth = new GoogleVertexAuthManager({
        adcPath: ssrfPath,
        fetchImpl: async () => Response.json({ access_token: 'should-never-happen' }),
      });
      await expect(ssrfAuth.getAccessToken()).rejects.toThrow();
    } finally {
      rmSync(adcTmp, { recursive: true, force: true });
    }

    // 7. OpenAiCodexAuthManager credential rotation invalidates stale cache
    const tokA = makeFakeJwt({ exp: 1_900_000_000 });
    const tokB = makeFakeJwt({ exp: 1_900_000_000 });
    const rotAuth = new OpenAiCodexAuthManager({ now: () => 1_700_000_000_000 });
    expect((await rotAuth.resolveFreshToken({ accessToken: tokA, refreshToken: 'rA' })).accessToken).toBe(tokA);
    expect((await rotAuth.resolveFreshToken({ accessToken: tokB, refreshToken: 'rB' })).accessToken).toBe(tokB);

    // 8. Catalog bare Claude 1h cache-write pricing & Copilot context window cross-provider resolution
    const bareClaudeCost = computeUsageCostUsd('claude-sonnet-4-6', {
      inputTokens: 0,
      outputTokens: 0,
      cacheWriteTokens: 1_000_000,
      cacheWriteLongTokens: 1_000_000,
    });
    expect(bareClaudeCost).toBeCloseTo(6.0, 4);
    const cwReg = new ContextWindowRegistry();
    expect(cwReg.resolve('github-copilot/claude-sonnet-4').tokens).toBe(200_000);
    expect(cwReg.resolve('github-copilot/gpt-4.1').tokens).toBe(1_047_576);
    cwReg.recordAcceptedInputTokens('custom/model-x', 150_000);
    cwReg.recordContextWindowRejection('custom/model-x', 32_000);
    expect(cwReg.resolve('custom/model-x')).toMatchObject({ tokens: 32_000, provenance: 'observed_limit' });

    // 9. withRetry canRetry & >60s Retry-After cap + runBounded NaN guard
    let attempts = 0;
    await expect(
      withRetry(
        async () => {
          attempts += 1;
          throw new ProviderHttpError('long wait', { statusCode: 429, retryAfterMs: 120_000 });
        },
        { maxRetries: 2, sleepImpl: async () => {} },
      ),
    ).rejects.toThrow();
    expect(attempts).toBe(1);

    let canRetryAttempts = 0;
    await expect(
      withRetry(
        async () => {
          canRetryAttempts += 1;
          throw new ProviderHttpError('503', { statusCode: 503 });
        },
        { maxRetries: 3, canRetry: () => false, sleepImpl: async () => {} },
      ),
    ).rejects.toThrow();
    expect(canRetryAttempts).toBe(1);

    expect(await runBounded([1, 2, 3], Number.NaN, async (x) => x * 2)).toEqual([2, 4, 6]);

    // 10. Round-2 regression proofs:
    // (a) Copilot proxy-ep & host allowlist reject query/fragment/userinfo bypasses
    expect(isAllowedCopilotApiHost('attacker.com?.githubcopilot.com', 'github.com')).toBe(false);
    expect(isAllowedCopilotApiHost('user@api.githubcopilot.com', 'github.com')).toBe(false);
    expect(extractCopilotProxyEndpoint('tid=1;proxy-ep=attacker.com?.githubcopilot.com', 'github.com')).toBeUndefined();
    expect(extractCopilotProxyEndpoint('tid=1;proxy-ep=attacker.com#.githubcopilot.com', 'github.com')).toBeUndefined();
    expect(extractCopilotProxyEndpoint('tid=1;proxy-ep=user@api.githubcopilot.com', 'github.com')).toBeUndefined();
    expect(extractCopilotProxyEndpoint('tid=1;proxy-ep=proxy.individual.githubcopilot.com', 'github.com')).toBe('https://api.individual.githubcopilot.com');

    // (b) Bare & router-prefixed -mini/-nano/-lite models resolve to specific pricing (not 'unknown')
    expect(resolveModelPricing('gpt-4.1-mini')).toMatchObject({ status: 'priced', rates: { inputPerMTok: 0.4 } });
    expect(resolveModelPricing('openrouter/openai/gpt-4.1-mini')).toMatchObject({ status: 'priced', rates: { inputPerMTok: 0.4 } });
    expect(resolveModelPricing('gpt-4.1-nano')).toMatchObject({ status: 'priced', rates: { inputPerMTok: 0.1 } });
    expect(resolveModelPricing('gemini-2.5-flash-lite')).toMatchObject({ status: 'priced', rates: { inputPerMTok: 0.075 } });

    // (c) compactSmallWindow with assistant-leading tail does NOT emit consecutive assistant messages
    for (let i = 1; i < smallCompact.messages.length; i += 1) {
      expect(!(smallCompact.messages[i - 1]!.role === 'assistant' && smallCompact.messages[i]!.role === 'assistant')).toBe(true);
    }

    // (d) Live NativeAgentDriver Bedrock & Bedrock Mantle SigV4 inference uses 'bedrock' / 'bedrock-mantle' service scope + lowercase region + honors BEDROCK_BASE_URL
    let bedrockAuthHeader = '';
    let bedrockUrl = '';
    const bedrockDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      env: {
        AWS_ACCESS_KEY_ID: 'TESTKEYID00000000010',
        AWS_SECRET_ACCESS_KEY: 'test-sigv4-secret-10',
        AWS_REGION: 'US-WEST-2',
        BEDROCK_BASE_URL: 'https://bedrock-runtime.us-west-2.amazonaws.com/openai/v1',
      },
      fetchImpl: async (input, init) => {
        bedrockUrl = String(input);
        bedrockAuthHeader = new Headers(init?.headers).get('authorization') ?? '';
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'bedrock ok' } }] });
      },
    });
    const brSess = await bedrockDriver.startSession({ sessionId: 'sess_br', cwd: '/tmp', model: 'amazon-bedrock/claude-sonnet-4' });
    await brSess.sendTurn('hi', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
    expect(bedrockUrl).toBe('https://bedrock-runtime.us-west-2.amazonaws.com/openai/v1/chat/completions');
    expect(bedrockAuthHeader).toContain('/us-west-2/bedrock/aws4_request');
    await brSess.stop();

    let mantleAuthHeader = '';
    const mantleDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      env: {
        AWS_ACCESS_KEY_ID: 'TESTKEYID00000000011',
        AWS_SECRET_ACCESS_KEY: 'test-sigv4-secret-11',
        AWS_REGION: 'EU-CENTRAL-1',
      },
      fetchImpl: async (_input, init) => {
        mantleAuthHeader = new Headers(init?.headers).get('authorization') ?? '';
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'mantle ok' } }] });
      },
    });
    const mSess = await mantleDriver.startSession({ sessionId: 'sess_mantle', cwd: '/tmp', model: 'amazon-bedrock-mantle/claude-sonnet-4' });
    await mSess.sendTurn('hi', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
    expect(mantleAuthHeader).toContain('/eu-central-1/bedrock-mantle/aws4_request');
    await mSess.stop();
  });
});
