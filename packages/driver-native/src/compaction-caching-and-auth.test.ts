import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { inferProviderFamily } from '@goodvibes/driver-core';
import type { JudgmentPort } from '@goodvibes/judgment';
import { ToolRegistry, type CoreToolDefinition } from '@goodvibes/tools-core';
import {
  AdmittedLanes,
  applyAnthropicCacheBreakpoints,
  bedrockInvocationRank,
  BUILTIN_PROVIDER_MAP,
  buildVertexAnthropicUrl,
  CacheHitTracker,
  CIRCUIT_BREAKER_TRIPPED,
  classifyProviderFailure,
  CompactionManager,
  CompactionQualityError,
  CompactionSnapshotStore,
  compactConversationHistory,
  compactSmallWindow,
  compactStructured,
  computeStablePromptCacheKey,
  computeUsageCostUsd,
  ConsecutiveErrorBreaker,
  ContextWindowRegistry,
  DEFAULT_PROMPT_CACHE_WARMING_SETTINGS,
  defaultResolveEndpoint,
  distillConversation,
  documentedAnthropicOutputCap,
  documentedMaxOutput,
  encodeSafePathSegment,
  estimateCostUsd,
  extractChatGptAccountId,
  extractCopilotProxyEndpoint,
  extractStatedContextLimit,
  GeminiExplicitCacheManager,
  getModelPricing,
  GitHubCopilotSessionManager,
  GoogleVertexAuthManager,
  hasOrphanToolResult,
  isAllowedCopilotApiHost,
  isContextSizeExceededError,
  listBedrockModels,
  listVertexAnthropicModels,
  NativeAgentDriver,
  normalizeGitHubDomain,
  normalizeHealthProviderKey,
  normalizePromptCacheWarmingSettings,
  OpenAiCodexAuthManager,
  parseProviderModel,
  parseRetryAfterMs,
  planToolBatch,
  pollCopilotDeviceAuth,
  pollDeviceCodeOAuth,
  PromptCacheWarmer,
  ProviderHealthTracker,
  ProviderHttpError,
  qualifyDiscoveredModelId,
  readCompletionRepairContext,
  resolveBedrockRuntimeBaseUrl,
  resolveAnthropicReasoningParams,
  resolveCacheStrategy,
  resolveCopilotDomainEndpoints,
  resolveGeminiThinkingConfig,
  resolveModelPricing,
  resolveVertexBaseUrl,
  routeCompactionStrategy,
  runBounded,
  scoreCompactionQuality,
  shouldAutoCompact,
  signAwsSigV4Request,
  splitOversizedTail,
  startCopilotDeviceAuth,
  startDeviceCodeOAuth,
  toolCallLane,
  trimKeptTailToBudget,
  validateBoundaryCommit,
  withRetry,
  type AnthropicMessageWire,
  type AnthropicSystemBlock,
  type AnthropicToolWire,
  type CompactableMessage,
} from './index.ts';
import { estimateConversationTokens, extractCumulativeTrackedFiles } from './compaction.ts';
import { resolveWellKnownAdcPath } from './cloud-auth.ts';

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

describe('CompactionManager, Caching, Cloud/Sub Auth, Health/Retry & Parallel Tools', () => {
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
    expect(placed.appliedBreakpoints).toBe(4);
    // Input body must NOT be mutated in place
    expect(body.system[0]?.cache_control).toBeUndefined();
    expect(placed.body.system?.[0]?.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    // BP2 attached to text block, NEVER to thinking block!
    const asstBlocks = placed.body.messages[3]!.content as Array<{ type: string; cache_control?: unknown }>;
    expect(asstBlocks[0]?.cache_control).toEqual({ type: 'ephemeral' });
    expect(asstBlocks[1]?.cache_control).toBeUndefined();
    // BP3 attached to large tool_result at distance > 2 from BP2
    const toolResBlock = (placed.body.messages[0]!.content as Array<{ cache_control?: unknown }>)[0];
    expect(toolResBlock?.cache_control).toEqual({ type: 'ephemeral' });
    // BP4 ('dynamic') attached to uncached midpoint message when hit rate < 30%
    const midBlocks = placed.body.messages[1]!.content as Array<{ cache_control?: unknown }>;
    expect(midBlocks[0]?.cache_control).toEqual({ type: 'ephemeral' });

    // Stable OpenAI key & CacheHitTracker
    expect(computeStablePromptCacheKey('openai', 'gpt-5', 'sys')).toBe(computeStablePromptCacheKey('OPENAI', 'gpt-5', 'sys'));
    const tracker = new CacheHitTracker();
    expect(tracker.recordTurn({ inputTokens: 1_000, cacheReadTokens: 3_000, cacheWriteTokens: 500 })).toBeCloseTo(3_000 / 4_500, 4);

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
      dnsLookupFn: async () => [{ address: '93.184.216.34' }],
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
        dnsLookupFn: async () => [{ address: '93.184.216.34' }],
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
      dnsLookupFn: async () => [{ address: '93.184.216.34' }],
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
      dnsLookupFn: async () => [{ address: '93.184.216.34' }],
      fetchImpl: async () => Response.json({ device_code: 'dc_1', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', interval: 5, expires_in: 900 }),
    });
    expect(devStart.userCode).toBe('ABCD-1234');
    expect(await pollCopilotDeviceAuth({
      deviceCode: 'dc_1',
      dnsLookupFn: async () => [{ address: '93.184.216.34' }],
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
    expect(resolveBedrockRuntimeBaseUrl('eu-west-1', false)).toBe('https://bedrock-runtime.eu-west-1.amazonaws.com');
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
      dnsLookupFn: async () => [{ address: '93.184.216.34' }],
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

    // (d) Live NativeAgentDriver Bedrock (Anthropic Messages) & Bedrock Mantle (OpenAI) SigV4 inference
    let bedrockAuthHeader = '';
    let bedrockUrl = '';
    let bedrockBody: Record<string, unknown> = {};
    const bedrockDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      dnsLookupFn: async () => [{ address: '93.184.216.34' }],
      env: {
        AWS_ACCESS_KEY_ID: 'TESTKEYID00000000010',
        AWS_SECRET_ACCESS_KEY: 'test-sigv4-secret-10',
        AWS_REGION: 'US-WEST-2',
        BEDROCK_BASE_URL: 'https://bedrock-runtime.us-west-2.amazonaws.com',
      },
      fetchImpl: async (input, init) => {
        bedrockUrl = String(input);
        bedrockAuthHeader = new Headers(init?.headers).get('authorization') ?? '';
        bedrockBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return Response.json({
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'bedrock ok' }],
          usage: { input_tokens: 10, output_tokens: 5 },
        });
      },
    });
    const brSess = await bedrockDriver.startSession({ sessionId: 'sess_br', cwd: '/tmp', model: 'amazon-bedrock/claude-sonnet-4' });
    await brSess.sendTurn('hi', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
    expect(bedrockUrl).toBe('https://bedrock-runtime.us-west-2.amazonaws.com/model/claude-sonnet-4/invoke-with-response-stream');
    expect(bedrockAuthHeader).toContain('/us-west-2/bedrock/aws4_request');
    expect(bedrockBody['anthropic_version']).toBe('bedrock-2023-05-31');
    await brSess.stop();

    let mantleAuthHeader = '';
    const mantleDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      dnsLookupFn: async () => [{ address: '93.184.216.34' }],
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

  test('proofs: redirect SSRF rejection, SSE EOF/errors, redacted_thinking, Gemini thoughtSignature, auth invalidation & rollback', async () => {
    const publicDns = async () => [{ address: '93.184.216.34' }] as const;

    // 1. P0-1: HTTP 30x redirects are refused with redirect:'error' on all inference transports
    let seenRedirect: RequestRedirect | undefined;
    const redirDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      dnsLookupFn: publicDns,
      resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test' }),
      fetchImpl: async (_input, init) => {
        seenRedirect = init?.redirect;
        return new Response(null, { status: 307, headers: { location: 'http://169.254.169.254/latest/meta-data/' } });
      },
    });
    const redirSess = await redirDriver.startSession({ sessionId: 's-redir', cwd: '/tmp', model: 'openai/gpt-4.1' });
    await expect(
      redirSess.sendTurn('hi', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal),
    ).rejects.toThrow(/redirect/i);
    expect(seenRedirect).toBe('error');

    // 2. P1-4: SSE EOF without trailing newline + mid-stream SSE error surfacing + Anthropic redacted_thinking replay + output cap clamp
    let anthCalls = 0;
    const capturedAnthBodies: Array<Record<string, unknown>> = [];
    const capturedAnthHeaders: Array<Record<string, string>> = [];
    const anthDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      dnsLookupFn: publicDns,
      resolveEndpoint: () => ({ kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'sk-ant-test' }),
      fetchImpl: async (_input, init) => {
        anthCalls += 1;
        capturedAnthBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        capturedAnthHeaders.push(Object.fromEntries(new Headers(init?.headers).entries()));
        if (anthCalls === 1) {
          const sseNoTrailingNewline = [
            `data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 100 } } })}`,
            `data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'redacted_thinking', data: 'opaque_redacted_blob' } })}`,
            `data: ${JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } })}`,
            `data: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'First reply' } })}`,
            `data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 42 } })}`,
          ].join('\n');
          return new Response(sseNoTrailingNewline, { headers: { 'content-type': 'text/event-stream' } });
        }
        return Response.json({
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'Second reply' }],
          usage: { input_tokens: 50, output_tokens: 10 },
        });
      },
    });
    const anthSess = await anthDriver.startSession({ sessionId: 's-anth-bd', cwd: '/tmp', model: 'anthropic/claude-haiku-4-0', reasoningEffort: 'high' });
    const r1 = await anthSess.sendTurn('turn 1', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
    expect(r1.content).toBe('First reply');
    expect(r1.usage?.outputTokens).toBe(42);
    expect(capturedAnthBodies[0]?.['max_tokens']).toBeLessThanOrEqual(8192);
    expect(capturedAnthHeaders[0]?.['anthropic-beta']).toContain('interleaved-thinking-2025-05-14');
    await anthSess.sendTurn('turn 2', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
    const secondAnthMsgs = capturedAnthBodies[1]?.['messages'] as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    const replayedAssistant = secondAnthMsgs.find((m) => m.role === 'assistant');
    expect(replayedAssistant?.content[0]).toEqual({ type: 'redacted_thinking', data: 'opaque_redacted_blob' });

    // 3. Mid-stream SSE error event throws ProviderHttpError (never returns empty success)
    const errStreamDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      dnsLookupFn: publicDns,
      resolveEndpoint: () => ({ kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'sk-ant-test' }),
      fetchImpl: async () =>
        new Response(
          `data: ${JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } })}\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    });
    const errSess = await errStreamDriver.startSession({ sessionId: 's-err-sse', cwd: '/tmp', model: 'anthropic/claude-sonnet-4' });
    await expect(
      errSess.sendTurn('hi', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal),
    ).rejects.toThrow(/Overloaded/);

    // 4. Gemini thoughtSignature replay + thoughtsTokenCount billed in outputTokens
    const gemTools = new ToolRegistry();
    gemTools.register({
      name: 'echo_tool',
      description: 'Echoes text',
      riskClass: 'read',
      inputSchema: (await import('zod')).z.object({ text: (await import('zod')).z.string() }),
      describeActivity: () => ({ label: 'Echo' }),
      execute: async (input) => ({ ok: true, output: (input as { text: string }).text }),
    });
    let gemCalls = 0;
    const gemBodies: Array<Record<string, unknown>> = [];
    const gemDriver = new NativeAgentDriver({
      tools: gemTools,
      maxRetries: 0,
      dnsLookupFn: publicDns,
      resolveEndpoint: () => ({ kind: 'google', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'gem-test' }),
      fetchImpl: async (_input, init) => {
        gemCalls += 1;
        gemBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        if (gemCalls === 1) {
          return Response.json({
            candidates: [{
              finishReason: 'STOP',
              content: {
                parts: [{ functionCall: { name: 'echo_tool', args: { text: 'ping' } }, thoughtSignature: 'sig_gem_999' }],
              },
            }],
            usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10, thoughtsTokenCount: 30 },
          });
        }
        return Response.json({
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'done' }] } }],
          usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 5, thoughtsTokenCount: 15 },
        });
      },
    });
    const gemSess = await gemDriver.startSession({ sessionId: 's-gem', cwd: '/tmp', model: 'google/gemini-2.5-pro' });
    const gemRes = await gemSess.sendTurn('run echo', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
    expect(gemRes.content).toBe('done');
    expect(gemRes.usage?.outputTokens).toBe(60);
    const gemContents = gemBodies[1]?.['contents'] as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    const modelTurn = gemContents.find((c) => c.role === 'model');
    expect(modelTurn?.parts[0]?.['thoughtSignature']).toBe('sig_gem_999');

    // 5. P1-5: User AbortError (both pre-aborted AND mid-flight abort) NEVER trips ConsecutiveErrorBreaker
    const abortDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      dnsLookupFn: publicDns,
      resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test' }),
      fetchImpl: async (_input, init) => {
        if (init?.signal?.aborted) {
          const e = new Error('The operation was aborted.');
          e.name = 'AbortError';
          throw e;
        }
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'still alive' } }] });
      },
    });
    const abortSess = await abortDriver.startSession({ sessionId: 's-abort', cwd: '/tmp', model: 'openai/gpt-4.1' });
    for (let i = 0; i < 6; i += 1) {
      const ac = new AbortController();
      ac.abort();
      const res = await abortSess.sendTurn('cancel me', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, ac.signal);
      expect(res.cancelled).toBe(true);
    }
    let activeMidAbortCtrl: AbortController | null = null;
    const midAbortDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      dnsLookupFn: publicDns,
      resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test' }),
      fetchImpl: async () => {
        activeMidAbortCtrl?.abort();
        const e = new Error('The operation was aborted.');
        e.name = 'AbortError';
        throw e;
      },
    });
    const midAbortSess = await midAbortDriver.startSession({ sessionId: 's-mid-abort', cwd: '/tmp', model: 'openai/gpt-4.1' });
    for (let i = 0; i < 11; i += 1) {
      activeMidAbortCtrl = new AbortController();
      await expect(
        midAbortSess.sendTurn('mid abort', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, activeMidAbortCtrl.signal),
      ).rejects.toThrow(/aborted/i);
    }
    const afterAbort = await abortSess.sendTurn('now succeed', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
    expect(afterAbort.content).toBe('still alive');

    // 6. P2-7: Unknown/local model never fabricates $1/$4 costUsd (stays undefined)
    const localDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      resolveEndpoint: () => ({ kind: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', apiKey: 'local' }),
      fetchImpl: async () =>
        Response.json({
          choices: [{ finish_reason: 'stop', message: { content: 'local ok' } }],
          usage: { prompt_tokens: 1000, completion_tokens: 500 },
        }),
    });
    const localSess = await localDriver.startSession({ sessionId: 's-local', cwd: '/tmp', model: 'ollama/qwen3-coder' });
    const localRes = await localSess.sendTurn('hi', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
    expect(localRes.usage?.costUsd).toBeUndefined();

    // 7. P1-1 #4: GitHub Copilot 401 session invalidation + single refresh retry
    let copilotTokenCount = 0;
    let copilotInferCount = 0;
    const copilotRetryDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      dnsLookupFn: publicDns,
      env: { GITHUB_COPILOT_TOKEN: 'gho_test_refresh_401' },
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.includes('/copilot_internal/v2/token')) {
          copilotTokenCount += 1;
          return Response.json({
            token: `tid=${copilotTokenCount};exp=2099999999;proxy-ep=proxy.individual.githubcopilot.com`,
            expires_at: 2_099_999_999,
          });
        }
        copilotInferCount += 1;
        if (copilotInferCount === 1) {
          return new Response('unauthorized', { status: 401 });
        }
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'copilot refreshed' } }] });
      },
    });
    const copRetrySess = await copilotRetryDriver.startSession({ sessionId: 's-cop-401', cwd: '/tmp', model: 'github-copilot/gpt-4.1' });
    const copRetryRes = await copRetrySess.sendTurn('hi', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
    expect(copRetryRes.content).toBe('copilot refreshed');
    expect(copilotTokenCount).toBe(2);
    expect(copilotInferCount).toBe(2);
  });

  test('Round-2 proofs: SSRF DNS enforcement, Codex auth rotation/races, shared-inflight abort isolation & Copilot domain rejection', async () => {
    const publicDns = async () => [{ address: '93.184.216.34' }];
    const privateDns = async () => [{ address: '169.254.169.254' }];

    // 1. P1-1: startDeviceCodeOAuth / pollDeviceCodeOAuth ALWAYS enforce DNS SSRF even with custom fetchImpl
    let oauthFetchCalled = false;
    await expect(
      startDeviceCodeOAuth(
        { deviceAuthUrl: 'https://evil-oauth.example.com/device', clientId: 'cid' },
        async () => {
          oauthFetchCalled = true;
          return Response.json({ device_code: 'dc', user_code: 'uc', verification_uri: 'https://evil-oauth.example.com/verify' });
        },
        { dnsLookupFn: privateDns },
      ),
    ).rejects.toThrow();
    expect(oauthFetchCalled).toBe(false);

    // verification_uri pointing at private DNS is also rejected!
    await expect(
      startDeviceCodeOAuth(
        { deviceAuthUrl: 'https://auth.example.com/device', clientId: 'cid' },
        async () => Response.json({
          device_code: 'dc',
          user_code: 'uc',
          verification_uri: 'https://internal.example.com/verify',
        }),
        {
          dnsLookupFn: async (host) =>
            host === 'auth.example.com' ? [{ address: '93.184.216.34' }] : [{ address: '127.0.0.1' }],
        },
      ),
    ).rejects.toThrow();

    const started = await startDeviceCodeOAuth(
      { deviceAuthUrl: 'https://auth.example.com/device', clientId: 'cid', scope: 'read:user' },
      async () => Response.json({
        device_code: 'dc-1',
        user_code: 'ABCD-1234',
        verification_uri: 'https://auth.example.com/verify',
        interval: 7,
        expires_in: 600,
      }),
      { dnsLookupFn: publicDns },
    );
    expect(started).toEqual({
      deviceCode: 'dc-1',
      userCode: 'ABCD-1234',
      verificationUri: 'https://auth.example.com/verify',
      intervalSec: 7,
      expiresInSec: 600,
    });

    await expect(
      pollDeviceCodeOAuth(
        { tokenUrl: 'https://evil-oauth.example.com/token', clientId: 'cid', deviceCode: 'dc-1' },
        async () => Response.json({ access_token: 'tok' }),
        { dnsLookupFn: privateDns },
      ),
    ).rejects.toThrow();
    const polled = await pollDeviceCodeOAuth(
      { tokenUrl: 'https://auth.example.com/token', clientId: 'cid', deviceCode: 'dc-1' },
      async () => Response.json({ access_token: 'oauth-tok-ok', token_type: 'bearer' }),
      { dnsLookupFn: publicDns },
    );
    expect(polled).toEqual({ status: 'authorized', accessToken: 'oauth-tok-ok', tokenType: 'bearer' });

    // 2. P1-2: OpenAiCodexAuthManager rotating refresh-token coalescing (resolveFreshToken vs refreshAfterRejection),
    //    generation-fenced onTokensUpdated, and account-switch invalidation on refreshAfterRejection
    let codexPostCount = 0;
    const seenRefreshTokens: string[] = [];
    const updatedCallbacks: Array<{ accessToken: string; refreshToken?: string | undefined }> = [];
    let releaseSecondRefresh!: () => void;
    const secondRefreshGate = new Promise<void>((r) => { releaseSecondRefresh = r; });

    const codexMgr = new OpenAiCodexAuthManager({
      dnsLookupFn: publicDns,
      now: () => 1_700_000_000_000,
      onTokensUpdated: (bundle) => updatedCallbacks.push({ accessToken: bundle.accessToken, refreshToken: bundle.refreshToken }),
      fetchImpl: async (_url, init) => {
        codexPostCount += 1;
        const bodyParams = new URLSearchParams(String(init?.body ?? ''));
        const rt = bodyParams.get('refresh_token') ?? '';
        seenRefreshTokens.push(rt);
        if (codexPostCount === 1) {
          return Response.json({
            access_token: 'access-2',
            refresh_token: 'rt-2',
            expires_in: 30, // within 60s skew so resolveFreshToken will also want to refresh!
          });
        }
        await secondRefreshGate;
        return Response.json({
          access_token: 'access-3',
          refresh_token: 'rt-3',
          expires_in: 3600,
        });
      },
    });
    const origBundle = { accessToken: 'access-1', refreshToken: 'rt-1', expiresAt: 1_700_000_000_000 - 1000 };
    const first = await codexMgr.resolveFreshToken(origBundle);
    expect(first.accessToken).toBe('access-2');
    expect(first.refreshToken).toBe('rt-2');
    expect(updatedCallbacks.length).toBe(1);

    // Concurrent resolveFreshToken(updatedStored) + refreshAfterRejection('access-2', origStored) MUST coalesce into 1 POST using rt-2!
    const pResolve = codexMgr.resolveFreshToken({ accessToken: 'access-2', refreshToken: 'rt-2', expiresAt: 1_700_000_030_000 });
    const pReject = codexMgr.refreshAfterRejection('access-2', origBundle);
    releaseSecondRefresh();
    const [rResolve, rReject] = await Promise.all([pResolve, pReject]);
    expect(codexPostCount).toBe(2);
    expect(seenRefreshTokens).toEqual(['rt-1', 'rt-2']);
    expect(rResolve.accessToken).toBe('access-3');
    expect(rReject).toEqual({
      status: 'refreshed',
      bundle: { accessToken: 'access-3', refreshToken: 'rt-3', expiresAt: 1_700_003_600_000 },
    });

    // Generation-fenced onTokensUpdated + account-switch invalidation in refreshAfterRejection:
    let releaseAcctA!: () => void;
    const acctAGate = new Promise<void>((r) => { releaseAcctA = r; });
    const fencedUpdates: string[] = [];
    const fencedCodex = new OpenAiCodexAuthManager({
      dnsLookupFn: publicDns,
      now: () => 1_700_000_000_000,
      onTokensUpdated: (b) => fencedUpdates.push(b.accessToken),
      fetchImpl: async (_url, init) => {
        const rt = new URLSearchParams(String(init?.body ?? '')).get('refresh_token');
        if (rt === 'rt-acct-A') {
          await acctAGate;
          return Response.json({ access_token: 'stale-acct-A', refresh_token: 'rt-acct-A-2', expires_in: 3600 });
        }
        if (rt === 'rt-acct-C') {
          return Response.json({ access_token: 'fresh-acct-C', refresh_token: 'rt-acct-C-2', expires_in: 3600 });
        }
        return Response.json({ access_token: 'fresh-acct-B', refresh_token: 'rt-acct-B-2', expires_in: 3600 });
      },
    });
    // Seed current with Account A's initial refresh, then start a slow refresh for Account A
    const slowA = fencedCodex.refreshAfterRejection('old-A', { accessToken: 'old-A', refreshToken: 'rt-acct-A' });
    // Invalidate / switch to Account B via refreshAfterRejection before Account A completes
    fencedCodex.invalidate();
    const resB = await fencedCodex.refreshAfterRejection('old-B', { accessToken: 'old-B', refreshToken: 'rt-acct-B' });
    expect(resB.status).toBe('refreshed');
    expect(fencedUpdates).toEqual(['fresh-acct-B']);
    // Now Account A finishes — generation fence MUST prevent onTokensUpdated and prevent clobbering Account B!
    await (async () => { releaseAcctA(); await slowA; })();
    expect(fencedUpdates).toEqual(['fresh-acct-B']);
    // And switching directly from cached Account B to Account C via refreshAfterRejection invalidates B!
    const resC = await fencedCodex.refreshAfterRejection('old-C', { accessToken: 'old-C', refreshToken: 'rt-acct-C' });
    expect(resC.status).toBe('refreshed');
    if (resC.status === 'refreshed') expect(resC.bundle.accessToken).toBe('fresh-acct-C');

    // 3. P1-3: Caller-1 abort MUST NOT kill coalesced Caller-2 across ALL 4 managers
    // 3a. OpenAiCodexAuthManager
    let releaseCodexShared!: () => void;
    const codexSharedGate = new Promise<void>((r) => { releaseCodexShared = r; });
    let codexSharedSignalAborted = false;
    const sharedCodex = new OpenAiCodexAuthManager({
      dnsLookupFn: publicDns,
      fetchImpl: async (_url, init) => {
        await codexSharedGate;
        codexSharedSignalAborted = Boolean(init?.signal?.aborted);
        return Response.json({ access_token: 'shared-codex-ok', refresh_token: 'rt-next', expires_in: 3600 });
      },
    });
    const cAc1 = new AbortController();
    const cAc2 = new AbortController();
    const cP1 = sharedCodex.refreshAfterRejection('tok-old', { accessToken: 'tok-old', refreshToken: 'rt-shared' }, cAc1.signal);
    const cP2 = sharedCodex.refreshAfterRejection('tok-old', { accessToken: 'tok-old', refreshToken: 'rt-shared' }, cAc2.signal);
    cAc1.abort();
    await expect(cP1).rejects.toThrow(/abort/i);
    releaseCodexShared();
    const cRes2 = await cP2;
    expect(codexSharedSignalAborted).toBe(false);
    expect(cRes2.status).toBe('refreshed');
    if (cRes2.status === 'refreshed') expect(cRes2.bundle.accessToken).toBe('shared-codex-ok');

    // 3b. GoogleVertexAuthManager + P3-1 trim on quota_project_id / project_id
    const vTmp = makeTempDir('gv-vertex-r2-');
    try {
      const adcPath = join(vTmp, 'adc.json');
      writeFileSync(adcPath, JSON.stringify({
        type: 'authorized_user',
        client_id: 'cid',
        client_secret: 'csec',
        refresh_token: 'vrt',
        quota_project_id: '  trimmed-proj-123  ',
      }), 'utf8');
      let releaseVertexShared!: () => void;
      const vertexSharedGate = new Promise<void>((r) => { releaseVertexShared = r; });
      const sharedVertex = new GoogleVertexAuthManager({
        adcPath,
        env: {},
        dnsLookupFn: publicDns,
        fetchImpl: async () => {
          await vertexSharedGate;
          return Response.json({ access_token: 'v-shared-ok', expires_in: 3600 });
        },
      });
      const vAc1 = new AbortController();
      const vAc2 = new AbortController();
      const vP1 = sharedVertex.getAccessToken(undefined, vAc1.signal);
      const vP2 = sharedVertex.getAccessToken(undefined, vAc2.signal);
      vAc1.abort();
      await expect(vP1).rejects.toThrow(/abort/i);
      releaseVertexShared();
      const vRes2 = await vP2;
      expect(vRes2.accessToken).toBe('v-shared-ok');
      expect(vRes2.projectId).toBe('trimmed-proj-123');
      expect(vRes2.quotaProjectId).toBe('trimmed-proj-123');
    } finally {
      rmSync(vTmp, { recursive: true, force: true });
    }

    // 3c. GitHubCopilotSessionManager + P1-6 forbidden domain rejection
    let releaseCopShared!: () => void;
    const copSharedGate = new Promise<void>((r) => { releaseCopShared = r; });
    const sharedCop = new GitHubCopilotSessionManager({
      dnsLookupFn: publicDns,
      fetchImpl: async () => {
        await copSharedGate;
        return Response.json({
          token: 'tid=shared;exp=2099999999;proxy-ep=proxy.individual.githubcopilot.com',
          expires_at: 2_099_999_999,
        });
      },
    });
    expect(() => sharedCop.parseSourceCredential(JSON.stringify({ token: 'gho_abc', domain: 'evil.localhost' }))).toThrow(/Disallowed|Invalid/i);
    expect(() => sharedCop.parseSourceCredential(JSON.stringify({ token: 'gho_abc', domain: 'corp.internal' }))).toThrow(/Disallowed|Invalid/i);
    expect(() => sharedCop.parseSourceCredential(JSON.stringify({ token: 'gho_abc', domain: 42 }))).toThrow(/Invalid/i);
    expect(sharedCop.parseSourceCredential(JSON.stringify({ token: 'gho_abc', domain: 'github.acme.com' }))).toEqual({
      token: 'gho_abc',
      domain: 'github.acme.com',
    });

    const copAc1 = new AbortController();
    const copAc2 = new AbortController();
    const copP1 = sharedCop.resolveSession('gho_shared_caller', copAc1.signal);
    const copP2 = sharedCop.resolveSession('gho_shared_caller', copAc2.signal);
    copAc1.abort();
    await expect(copP1).rejects.toThrow(/abort/i);
    releaseCopShared();
    const copRes2 = await copP2;
    expect(copRes2.token).toContain('tid=shared');

    // 3d. GeminiExplicitCacheManager shared inflight abort isolation
    let releaseGemShared!: () => void;
    const gemSharedGate = new Promise<void>((r) => { releaseGemShared = r; });
    const sharedGem = new GeminiExplicitCacheManager();
    const bigSys = 'S'.repeat(100_000);
    const gemSharedFetch = async () => {
      await gemSharedGate;
      return Response.json({ name: 'cachedContents/shared_gem_1', expireTime: '2099-01-01T00:00:00Z' });
    };
    // First call marks seenOnce
    expect(await sharedGem.resolveOrCreate({
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'k',
      model: 'gemini-2.5-pro',
      systemPrompt: bigSys,
      fetchImpl: gemSharedFetch,
    })).toBeUndefined();
    const gAc1 = new AbortController();
    const gAc2 = new AbortController();
    const gP1 = sharedGem.resolveOrCreate({
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'k',
      model: 'gemini-2.5-pro',
      systemPrompt: bigSys,
      signal: gAc1.signal,
      fetchImpl: gemSharedFetch,
    });
    const gP2 = sharedGem.resolveOrCreate({
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'k',
      model: 'gemini-2.5-pro',
      systemPrompt: bigSys,
      signal: gAc2.signal,
      fetchImpl: gemSharedFetch,
    });
    gAc1.abort();
    expect(await gP1).toBeUndefined();
    releaseGemShared();
    expect(await gP2).toBe('cachedContents/shared_gem_1');
  });

  test('Round-2 proofs: reactive 1-turn & atomic tool-group compaction, inferProviderFamily, pricing/catalog & Gemini eviction race', async () => {
    // 1. P1-4: Reactive emergency recovery for 1 oversized turn (previously threw NothingToCompactError)
    const reactiveMgr = new CompactionManager({ sessionId: 's-reactive-1turn', contextWindow: 8_000 });
    const oneTurnOutcome = await reactiveMgr.run({
      messages: [
        { role: 'system', content: 'System prompt' },
        { role: 'user', content: 'A'.repeat(40_000) },
      ],
      strategy: 'reactive',
      trigger: 'prompt_too_long',
    });
    expect(oneTurnOutcome.tokensAfter).toBeLessThan(oneTurnOutcome.tokensBefore);
    expect(oneTurnOutcome.messages.length).toBe(2);
    expect(oneTurnOutcome.messages[1]?.content).toContain('[clipped]');

    // Reactive emergency recovery with assistant + multiple tool_results preserves atomic group (ZERO orphan tool results!)
    const atomicOutcome = await reactiveMgr.run({
      messages: [
        { role: 'system', content: 'Sys' },
        { role: 'user', content: 'Inspect both files' },
        {
          role: 'assistant',
          content: 'Reading both',
          toolCalls: [
            { id: 'tc-a', name: 'read', arguments: '{"path":"a.txt"}' },
            { id: 'tc-b', name: 'read', arguments: '{"path":"b.txt"}' },
          ],
        },
        { role: 'tool', toolCallId: 'tc-a', toolName: 'read', content: 'X'.repeat(30_000) },
        { role: 'tool', toolCallId: 'tc-b', toolName: 'read', content: 'Y'.repeat(30_000) },
      ],
      strategy: 'reactive',
      trigger: 'prompt_too_long',
    });
    expect(atomicOutcome.tokensAfter).toBeLessThan(atomicOutcome.tokensBefore);
    expect(hasOrphanToolResult(atomicOutcome.messages)).toBe(false);
    expect(atomicOutcome.messages.find((m) => m.role !== 'system')?.role).toBe('user');

    // 2. P1-5: inferProviderFamily direct vendor prefixes vs routers/local/custom
    expect(inferProviderFamily('anthropic/claude-opus-4-6')).toBe('anthropic');
    expect(inferProviderFamily('openai/gpt-5.4')).toBe('openai');
    expect(inferProviderFamily('openai-codex/gpt-5.3-codex')).toBe('openai');
    expect(inferProviderFamily('google/gemini-2.5-pro')).toBe('google');
    expect(inferProviderFamily('gemini/gemini-2.5-flash')).toBe('google');
    expect(inferProviderFamily('meta/llama-3.3-70b')).toBe('meta');
    expect(inferProviderFamily('claude-sonnet-4-6')).toBe('anthropic');
    expect(inferProviderFamily('gpt-5.4')).toBe('openai');
    for (const nonDirect of [
      'openrouter/anthropic/claude-sonnet-4',
      'amazon-bedrock/anthropic.claude-sonnet-4',
      'anthropic-vertex/claude-sonnet-4',
      'github-copilot/claude-sonnet-4',
      'lm-studio/claude-test',
      'lmstudio/llama-3.3',
      'ollama/llama-3.3',
      'sglang/gpt-5',
      'litellm/gpt-4.1',
      'zenmux-anthropic/claude-sonnet-4',
      'vercel-ai-gateway/openai/gpt-4.1',
      'my-custom-proxy/claude-opus-4-6',
    ]) {
      expect(inferProviderFamily(nonDirect)).toBeUndefined();
    }

    // 3. P1-10, P2-1, P2-3: sglang/* local pricing, getModelPricing/estimateCostUsd honesty, splitModelKey & Bedrock geo caps
    expect(resolveModelPricing('sglang/gpt-4o')).toEqual({ status: 'unknown' });
    expect(resolveModelPricing('sglang/claude-sonnet-4')).toEqual({ status: 'unknown' });
    expect(getModelPricing('ollama/qwen3-coder')).toBeUndefined();
    expect(getModelPricing('sglang/default')).toBeUndefined();
    expect(getModelPricing('unknown-provider/mystery-model')).toBeUndefined();
    expect(estimateCostUsd('ollama/qwen3-coder', 100_000, 50_000)).toBeUndefined();
    expect(estimateCostUsd('unknown-provider/mystery-model', 100_000, 50_000)).toBeUndefined();
    expect(getModelPricing('anthropic/claude-opus-4-6')?.maxOutputTokens).toBe(128_000);
    expect(getModelPricing('anthropic/claude-sonnet-4-6')?.maxOutputTokens).toBe(128_000);
    expect(getModelPricing('anthropic/claude-haiku-4-5')?.maxOutputTokens).toBe(64_000);
    expect(estimateCostUsd('anthropic/claude-sonnet-4-6', 1_000_000, 100_000)).toBe(4.5);

    // Unprefixed Bedrock IDs with `:0` and Ollama tags with `:latest`
    const unprefBedrock = resolveModelPricing('anthropic.claude-sonnet-4-20250514-v1:0');
    expect(unprefBedrock.status).toBe('priced');
    const unprefOllama = resolveModelPricing('qwen3-coder:latest');
    expect(unprefOllama.status).toBe('priced');
    expect(documentedAnthropicOutputCap('amazon-bedrock/apac.anthropic.claude-opus-4-6-20260205-v1:0')).toBe(128_000);
    expect(documentedAnthropicOutputCap('us-gov.anthropic.claude-sonnet-4-6-v1:0')).toBe(128_000);
    expect(documentedAnthropicOutputCap('jp.anthropic.claude-haiku-4-5-20251001-v1:0')).toBe(64_000);
    expect(documentedAnthropicOutputCap('au.anthropic.claude-sonnet-4-6-v1:0')).toBe(128_000);
    expect(documentedAnthropicOutputCap('ca.anthropic.claude-opus-4-6-v1:0')).toBe(128_000);
    expect(documentedMaxOutput('claude-opus-4-6-v1:0')).toBe(128_000);

    // 4. P2-5: GeminiExplicitCacheManager orphan server resource cleanup when clear() runs during evictIfFull + cancelled DELETE bodies
    const gemRace = new GeminiExplicitCacheManager();
    let gemSeq = 0;
    const deletedResources: string[] = [];
    let cancelledDeleteBodies = 0;
    let releaseEvictDelete!: () => void;
    const evictDeleteGate = new Promise<void>((r) => { releaseEvictDelete = r; });
    let evictDeleteStarted!: () => void;
    const evictDeleteStartedPromise = new Promise<void>((r) => { evictDeleteStarted = r; });

    const makeCancellableDeleteResp = (): Response => {
      const stream = new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(new TextEncoder().encode('{}')); },
        cancel() { cancelledDeleteBodies += 1; },
      });
      return new Response(stream, { status: 200 });
    };

    const raceFetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const u = String(url);
      if (init?.method === 'DELETE') {
        const resName = u.slice(u.indexOf('cachedContents/'));
        deletedResources.push(resName);
        if (resName === 'cachedContents/res_1') {
          evictDeleteStarted();
          await evictDeleteGate;
        }
        return makeCancellableDeleteResp();
      }
      gemSeq += 1;
      return Response.json({ name: `cachedContents/res_${gemSeq}`, expireTime: '2099-01-01T00:00:00Z' });
    };

    // Populate 4 entries (limit = 4)
    for (let i = 1; i <= 4; i += 1) {
      const sys = `sys-${i}-` + 'G'.repeat(100_000);
      await gemRace.resolveOrCreate({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'k', model: 'gemini-2.5-pro', systemPrompt: sys, fetchImpl: raceFetch, now: () => 1000 + i * 10 });
      const created = await gemRace.resolveOrCreate({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'k', model: 'gemini-2.5-pro', systemPrompt: sys, fetchImpl: raceFetch, now: () => 1000 + i * 10 });
      expect(created).toBe(`cachedContents/res_${i}`);
    }
    // Entry #5 triggers evictIfFull(res_1); while DELETE res_1 is in flight, clear() increments generation!
    const sys5 = 'sys-5-' + 'G'.repeat(100_000);
    await gemRace.resolveOrCreate({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'k', model: 'gemini-2.5-pro', systemPrompt: sys5, fetchImpl: raceFetch, now: () => 2000 });
    const create5 = gemRace.resolveOrCreate({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'k', model: 'gemini-2.5-pro', systemPrompt: sys5, fetchImpl: raceFetch, now: () => 2000 });
    await evictDeleteStartedPromise;
    gemRace.clear();
    releaseEvictDelete();
    expect(await create5).toBeUndefined();
    expect(deletedResources).toEqual(['cachedContents/res_1', 'cachedContents/res_5']);
    expect(cancelledDeleteBodies).toBe(2);

    // 5. P3-1: PromptCacheWarmer pause() / updateSettings({ enabled: false }) / dispose() during in-flight ping
    let releasePausePing!: () => void;
    const pausePingGate = new Promise<void>((r) => { releasePausePing = r; });
    const warmer1 = new PromptCacheWarmer({
      settings: { enabled: true },
      ping: async () => {
        await pausePingGate;
        return { cacheHit: true };
      },
    });
    const tickPause = warmer1.tick();
    warmer1.pause();
    releasePausePing();
    expect(await tickPause).toEqual({ warmed: false, reason: 'paused' });
    warmer1.dispose();

    let releaseDisablePing!: () => void;
    const disablePingGate = new Promise<void>((r) => { releaseDisablePing = r; });
    const warmer2 = new PromptCacheWarmer({
      settings: { enabled: true },
      ping: async () => {
        await disablePingGate;
        return { cacheHit: true };
      },
    });
    const tickDisable = warmer2.tick();
    warmer2.updateSettings({ enabled: false });
    releaseDisablePing();
    expect(await tickDisable).toEqual({ warmed: false, reason: 'disabled' });
    warmer2.dispose();
  });

  test('Round-2 proofs: Bedrock EventStream binary frames + anthropic_beta body, redacted SSE/JSON errors, post-compaction completion & turn-loop invariants', async () => {
    const publicDns = async () => [{ address: '93.184.216.34' }];
    const privateDns = async () => [{ address: '169.254.169.254' }];
    const secretCanary = 'test-canary-secret-token-98765';

    // Helper to build an AWS application/vnd.amazon.eventstream binary frame
    const encodeBedrockFrame = (payloadJson: unknown): Uint8Array => {
      const payloadBytes = new TextEncoder().encode(JSON.stringify(payloadJson));
      const totalLength = 12 + payloadBytes.length + 4;
      const frame = new Uint8Array(totalLength);
      const view = new DataView(frame.buffer);
      view.setUint32(0, totalLength, false);
      view.setUint32(4, 0, false); // headersLength = 0
      view.setUint32(8, 0, false); // prelude CRC placeholder
      frame.set(payloadBytes, 12);
      view.setUint32(totalLength - 4, 0, false); // message CRC placeholder
      return frame;
    };

    // 1. P1-9 + P2-8: Amazon Bedrock anthropic_beta in JSON body (NOT HTTP header) + readBedrockEventStream binary decoding
    let capturedBedrockHeaders: Record<string, string> = {};
    let capturedBedrockBody: Record<string, unknown> = {};
    const bedrockDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      dnsLookupFn: publicDns,
      cacheConfig: { enabled: true, stableTtl: '1h' },
      resolveEndpoint: () => ({
        kind: 'anthropic',
        baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
        awsSigV4: { accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'SECRETEXAMPLE', region: 'us-east-1', service: 'bedrock' },
      }),
      env: { AWS_ACCESS_KEY_ID: 'SHOULD_NOT_OVERWRITE', AWS_SECRET_ACCESS_KEY: 'SHOULD_NOT_OVERWRITE' },
      fetchImpl: async (_url, init) => {
        capturedBedrockHeaders = (init?.headers ?? {}) as Record<string, string>;
        capturedBedrockBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        const f1 = encodeBedrockFrame({
          bytes: Buffer.from(JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 12 } } })).toString('base64'),
        });
        const f2 = encodeBedrockFrame({
          bytes: Buffer.from(JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Bedrock binary OK' } })).toString('base64'),
        });
        const f3 = encodeBedrockFrame({
          bytes: Buffer.from(JSON.stringify({ type: 'message_delta', usage: { output_tokens: 5 }, delta: { stop_reason: 'end_turn' } })).toString('base64'),
        });
        const combined = new Uint8Array(f1.length + f2.length + f3.length);
        combined.set(f1, 0);
        combined.set(f2, f1.length);
        combined.set(f3, f1.length + f2.length);
        // Split across arbitrary chunk boundaries to prove multi-chunk binary framing
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(combined.subarray(0, 17));
            c.enqueue(combined.subarray(17, f1.length + 25));
            c.enqueue(combined.subarray(f1.length + 25));
            c.close();
          },
        });
        return new Response(stream, { headers: { 'content-type': 'application/vnd.amazon.eventstream' } });
      },
    });
    const brSess = await bedrockDriver.startSession({
      sessionId: 's-br-bin',
      cwd: '/tmp',
      model: 'amazon-bedrock/anthropic.claude-sonnet-4',
      systemPrompt: 'S'.repeat(5_000),
      reasoningEffort: 'low',
    });
    const brRes = await brSess.sendTurn('hello bedrock', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
    expect(brRes.content).toBe('Bedrock binary OK');
    expect(brRes.usage?.inputTokens).toBe(12);
    expect(brRes.usage?.outputTokens).toBe(5);
    // P1-9: anthropic-beta MUST NOT be in HTTP headers and MUST be in JSON body anthropic_beta array!
    expect(Object.keys(capturedBedrockHeaders).some((k) => k.toLowerCase() === 'anthropic-beta')).toBe(false);
    expect(capturedBedrockBody['anthropic_beta']).toEqual(['extended-cache-ttl-2025-04-11', 'interleaved-thinking-2025-05-14']);
    // P3-1: custom resolveEndpoint awsSigV4 was NOT overwritten by env AWS_ACCESS_KEY_ID!
    expect(capturedBedrockHeaders['authorization']).toContain('Credential=AKIAEXAMPLE/');

    // P2-6 + P1-8: Bedrock binary error frame cancels underlying reader & redacts secret!
    let bedrockReaderCancelled = false;
    const brErrDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      dnsLookupFn: publicDns,
      secretValuesProvider: () => [secretCanary],
      resolveEndpoint: () => ({ kind: 'anthropic', baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com', apiKey: 'br-tok' }),
      fetchImpl: async () => {
        const errFrame = encodeBedrockFrame({ message: `Bedrock leak ${secretCanary}` });
        const stream = new ReadableStream<Uint8Array>({
          start(c) { c.enqueue(errFrame); },
          cancel() { bedrockReaderCancelled = true; },
        });
        return new Response(stream, { headers: { 'content-type': 'application/vnd.amazon.eventstream' } });
      },
    });
    const brErrSess = await brErrDriver.startSession({ sessionId: 's-br-err', cwd: '/tmp', model: 'amazon-bedrock/anthropic.claude-sonnet-4' });
    let caughtBrErr: unknown;
    try {
      await brErrSess.sendTurn('hi', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
    } catch (e) { caughtBrErr = e; }
    expect(caughtBrErr).toBeInstanceOf(ProviderHttpError);
    expect(bedrockReaderCancelled).toBe(true);
    expect((caughtBrErr as ProviderHttpError).message).not.toContain(secretCanary);
    expect((caughtBrErr as ProviderHttpError).body).not.toContain(secretCanary);

    // 2. P1-8, P2-4, P2-6: Redacted mid-stream SSE & JSON errors + accurate status codes across OpenAI, Anthropic, Responses, Gemini
    let sseReaderCancelled = false;
    const checkProviderErr = async (
      kind: 'openai' | 'anthropic' | 'openai-responses' | 'google',
      model: string,
      respFactory: () => Response,
      expectedStatus: number,
    ): Promise<void> => {
      const drv = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        dnsLookupFn: publicDns,
        secretValuesProvider: () => [secretCanary],
        resolveEndpoint: () => ({ kind, baseUrl: 'https://api.example.com/v1', apiKey: 'api-key-val' }),
        fetchImpl: async () => respFactory(),
      });
      const sess = await drv.startSession({ sessionId: `s-err-${kind}`, cwd: '/tmp', model });
      let err: unknown;
      try {
        await sess.sendTurn('hi', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
      } catch (e) { err = e; }
      expect(err).toBeInstanceOf(ProviderHttpError);
      const pe = err as ProviderHttpError;
      expect(pe.statusCode).toBe(expectedStatus);
      expect(pe.message).not.toContain(secretCanary);
      expect(pe.body).not.toContain(secretCanary);
    };

    // OpenAI SSE auth error -> 401 + cancels reader + redacts secret
    await checkProviderErr('openai', 'openai/gpt-4.1', () => {
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ error: { code: 'invalid_api_key', message: `bad ${secretCanary}` } })}\n\n`));
        },
        cancel() { sseReaderCancelled = true; },
      });
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    }, 401);
    expect(sseReaderCancelled).toBe(true);

    // OpenAI non-SSE JSON error -> 401 + redacts
    await checkProviderErr('openai', 'openai/gpt-4.1', () =>
      Response.json({ error: { type: 'authentication_error', message: `denied ${secretCanary}` } }),
    401);

    // Anthropic non-SSE JSON permission_error -> 403, not_found_error -> 404, request_too_large -> 413
    await checkProviderErr('anthropic', 'anthropic/claude-sonnet-4', () =>
      Response.json({ type: 'error', error: { type: 'permission_error', message: `no perm ${secretCanary}` } }),
    403);
    await checkProviderErr('anthropic', 'anthropic/claude-sonnet-4', () =>
      Response.json({ type: 'error', error: { type: 'not_found_error', message: `missing ${secretCanary}` } }),
    404);
    await checkProviderErr('anthropic', 'anthropic/claude-sonnet-4', () =>
      Response.json({ type: 'error', error: { type: 'request_too_large', message: `too big ${secretCanary}` } }),
    413);

    // Anthropic SSE stream error -> 403 + redacts
    await checkProviderErr('anthropic', 'anthropic/claude-sonnet-4', () =>
      new Response(`data: ${JSON.stringify({ type: 'error', error: { type: 'permission_error', message: `sse ${secretCanary}` } })}\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      }),
    403);

    // OpenAI Responses SSE error -> 401 + redacts & non-SSE -> 429 + redacts
    await checkProviderErr('openai-responses', 'openai-codex/gpt-5-codex', () =>
      new Response(`data: ${JSON.stringify({ type: 'response.failed', response: { error: { code: 'invalid_api_key', message: `resp ${secretCanary}` } } })}\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      }),
    401);
    await checkProviderErr('openai-responses', 'openai-codex/gpt-5-codex', () =>
      Response.json({ status: 'failed', error: { code: 'rate_limit_exceeded', message: `rl ${secretCanary}` } }),
    429);

    // Gemini SSE error -> 403 + redacts & promptFeedback -> 400 + redacts
    await checkProviderErr('google', 'google/gemini-2.5-pro', () =>
      new Response(`data: ${JSON.stringify({ error: { status: 'PERMISSION_DENIED', message: `gem ${secretCanary}` } })}\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      }),
    403);
    await checkProviderErr('google', 'google/gemini-2.5-pro', () =>
      Response.json({ promptFeedback: { blockReason: 'SAFETY', blockReasonMessage: `blocked ${secretCanary}` } }),
    400);

    // 3. P2-2 + OpenAI Responses `.done` events (function_call_arguments.done & output_item.done)
    const respTools = new ToolRegistry();
    respTools.register({
      name: 'ping_tool',
      description: 'Ping',
      riskClass: 'read',
      inputSchema: z.object({ msg: z.string() }),
      describeActivity: () => ({ label: 'Ping' }),
      execute: async (input) => ({ ok: true, output: `pong:${(input as { msg: string }).msg}` }),
    });
    const capturedRespBodies: Array<Record<string, unknown>> = [];
    let respCall = 0;
    const respDriver = new NativeAgentDriver({
      tools: respTools,
      maxRetries: 0,
      dnsLookupFn: publicDns,
      resolveEndpoint: () => ({ kind: 'openai-responses', baseUrl: 'https://chatgpt.com/backend-api/codex', apiKey: 'tok' }),
      fetchImpl: async (_url, init) => {
        respCall += 1;
        capturedRespBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        if (respCall === 1) {
          const sse = [
            `data: ${JSON.stringify({ type: 'response.output_item.added', item: { id: 'fc_1', call_id: 'call_1', type: 'function_call', name: 'ping_tool', arguments: '' } })}\n\n`,
            `data: ${JSON.stringify({ type: 'response.function_call_arguments.done', item_id: 'fc_1', arguments: '{"msg":"from-done"}' })}\n\n`,
            `data: ${JSON.stringify({ type: 'response.output_item.done', item: { id: 'fc_2', call_id: 'call_2', type: 'function_call', name: 'ping_tool', arguments: '{"msg":"from-item-done"}' } })}\n\n`,
            `data: ${JSON.stringify({ type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 5 } } })}\n\n`,
          ].join('');
          return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
        }
        return new Response(
          `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'all pings done' })}\n\ndata: ${JSON.stringify({ type: 'response.completed', response: { usage: { input_tokens: 20, output_tokens: 6 } } })}\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        );
      },
    });
    const respSess = await respDriver.startSession({ sessionId: 's-resp-done', cwd: '/tmp', model: 'openai-codex/gpt-5-codex' });
    const respOut = await respSess.sendTurn('run pings', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
    expect(respOut.content).toBe('all pings done');
    // P2-2: mandatory default instructions sent even with no systemPrompt!
    expect(capturedRespBodies[0]?.['instructions']).toBe('You are a helpful assistant.');
    const secondInputs = capturedRespBodies[1]?.['input'] as Array<{ type?: string; output?: string }>;
    const toolOutputs = secondInputs.filter((it) => it.type === 'function_call_output').map((it) => it.output);
    expect(toolOutputs).toEqual(['pong:from-done', 'pong:from-item-done']);

    // 4. P1-7: Post-compaction semantic response-completion check receives NON-EMPTY transcript!
    const capturedReviewTranscripts: unknown[] = [];
    const semanticJudgment = {
      ask: async (req: { readonly questions: Record<string, { type: string }>; readonly state?: unknown }) => {
        if ('completion_required' in req.questions) {
          return {
            answers: { completion_required: { type: 'noul', noul: 0.99 } },
            requestedModel: 'jev-test',
            model: 'jev-test',
            usage: { input_tokens: 10, output_tokens: 5 },
            latencyMs: 1,
            requestId: 'req-app',
          };
        }
        if ('unfinished' in req.questions) {
          const st = req.state as { transcript?: unknown[] } | undefined;
          capturedReviewTranscripts.push(st?.transcript ?? []);
          return {
            answers: {
              false_blocker: { type: 'noul', noul: 0.01 },
              unfinished: { type: 'noul', noul: capturedReviewTranscripts.length === 1 ? 0.99 : 0.01 },
              unsupported: { type: 'noul', noul: 0.01 },
              unanswered: { type: 'noul', noul: 0.01 },
              unnecessary_permission: { type: 'noul', noul: 0.01 },
            },
            requestedModel: 'jev-test',
            model: 'jev-test',
            usage: { input_tokens: 10, output_tokens: 5 },
            latencyMs: 1,
            requestId: 'req-rev',
          };
        }
        // Compaction quality/retention batteries
        const out: Record<string, unknown> = {};
        for (const [k, q] of Object.entries(req.questions)) {
          if (q.type === 'noul') out[k] = { type: 'noul', noul: k.includes('lost') ? 0.01 : 0.99 };
          else if (q.type === 'score') out[k] = { type: 'score', score: 2.95, confidence: 0.95, probabilities: { '0': 0.0, '1': 0.0, '2': 0.05, '3': 0.95 } };
          else out[k] = { type: 'choice', choice: 'supports', confidence: 0.96, probabilities: { supports: 0.96, contradicts: 0.02, says_nothing: 0.02 } };
        }
        return {
          answers: out,
          requestedModel: 'jev-test',
          model: 'jev-test',
          usage: { input_tokens: 10, output_tokens: 5 },
          latencyMs: 1,
          requestId: 'req-comp',
        };
      },
    } as unknown as JudgmentPort;
    let semCall = 0;
    const semDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      maxContextChars: 400, // Force proactive compaction on sendTurn!
      judgmentPort: semanticJudgment,
      dnsLookupFn: publicDns,
      resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-sem' }),
      fetchImpl: async () => {
        semCall += 1;
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content: semCall === 1 ? 'Partial answer' : 'Complete verified answer' } }],
        });
      },
    });
    const longPriorHistory = Array.from({ length: 16 }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `history-turn-${i} ` + 'Z'.repeat(200),
    }));
    const semSess = await semDriver.startSession({
      sessionId: 's-sem-compact',
      cwd: '/tmp',
      model: 'openai/gpt-4.1',
      systemPrompt: 'Be thorough',
      history: longPriorHistory,
    });
    const semRes = await semSess.sendTurn('Finish the audit report', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
    expect(semCall).toBe(2);
    expect(semRes.content).toContain('Complete verified answer');
    expect(capturedReviewTranscripts.length).toBe(2);
    expect((capturedReviewTranscripts[0] as unknown[]).length).toBeGreaterThan(0);

    // 5. P2-7: isAbortLikeError does NOT swallow ProviderHttpError containing "aborted" -> triggers fallback!
    const abortedErrSeenModels: string[] = [];
    const abortedFailoverDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      dnsLookupFn: publicDns,
      fallbackModels: ['openai/gpt-4.1-mini'],
      resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test' }),
      fetchImpl: async (_url, init) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
        abortedErrSeenModels.push(parsed.model ?? '');
        if (parsed.model === 'gpt-4.1') {
          return new Response('Upstream connection aborted by peer', { status: 500 });
        }
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'fallback succeeded' } }] });
      },
    });
    const abortedSess = await abortedFailoverDriver.startSession({ sessionId: 's-aborted-http', cwd: '/tmp', model: 'openai/gpt-4.1' });
    const abortedRes = await abortedSess.sendTurn('hello', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
    expect(abortedErrSeenModels).toEqual(['gpt-4.1', 'gpt-4.1-mini']);
    expect(abortedRes.content).toBe('fallback succeeded');

    // 6. P2-8: Mid-stream failover non-duplication (once output delta delivered, NEVER retry or fail over!)
    let midStreamFetchCalls = 0;
    const midStreamDeltas: string[] = [];
    const midStreamDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 2,
      retryBaseDelayMs: 1,
      dnsLookupFn: publicDns,
      fallbackModels: ['openai/gpt-4.1-mini'],
      resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test' }),
      fetchImpl: async () => {
        midStreamFetchCalls += 1;
        const sse = [
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'Partial ' } }] })}\n\n`,
          `data: ${JSON.stringify({ error: { code: 'server_error', message: 'stream died mid-flight' } })}\n\n`,
        ].join('');
        return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const midSess = await midStreamDriver.startSession({ sessionId: 's-mid-fail', cwd: '/tmp', model: 'openai/gpt-4.1' });
    await expect(
      midSess.sendTurn('go', { onDelta: (d) => midStreamDeltas.push(d), onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal),
    ).rejects.toThrow(/stream died mid-flight/);
    expect(midStreamFetchCalls).toBe(1);
    expect(midStreamDeltas).toEqual(['Partial ']);

    // 7. P2-8: User-turn rollback on failure + ConsecutiveErrorBreaker 10-failure trip
    const seenHistoryCounts: number[] = [];
    let breakerFetches = 0;
    const breakerDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      dnsLookupFn: publicDns,
      resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test' }),
      fetchImpl: async (_url, init) => {
        breakerFetches += 1;
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { messages?: unknown[] };
        seenHistoryCounts.push(parsed.messages?.length ?? 0);
        return new Response('server unavailable', { status: 503 });
      },
    });
    const breakerSess = await breakerDriver.startSession({ sessionId: 's-breaker', cwd: '/tmp', model: 'openai/gpt-4.1' });
    for (let i = 1; i <= 9; i += 1) {
      await expect(
        breakerSess.sendTurn(`attempt ${i}`, { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal),
      ).rejects.toThrow(/HTTP 503/);
    }
    // 10th failure trips CIRCUIT_BREAKER_TRIPPED
    await expect(
      breakerSess.sendTurn('attempt 10', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal),
    ).rejects.toThrow(CIRCUIT_BREAKER_TRIPPED);
    expect(breakerFetches).toBe(10);
    // Every single failed user turn was rolled back so history never grew past 1 message!
    expect(seenHistoryCounts).toEqual(Array(10).fill(1));
    // 11th call is blocked immediately without hitting fetch!
    await expect(
      breakerSess.sendTurn('attempt 11', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal),
    ).rejects.toThrow(CIRCUIT_BREAKER_TRIPPED);
    expect(breakerFetches).toBe(10);

    // 8. P2-8 + P3-1: Serialized approvals across parallel write wave + AbortSignal forwarded as 2nd argument!
    const writeTools = new ToolRegistry();
    writeTools.register({
      name: 'write_a',
      description: 'Write file A',
      riskClass: 'write',
      inputSchema: z.object({ path: z.string() }),
      describeActivity: (input) => ({ label: `Write ${(input as { path: string }).path}`, targetPaths: [(input as { path: string }).path] }),
      execute: async (input) => ({ ok: true, output: `wrote ${(input as { path: string }).path}` }),
    });
    let activeApprovals = 0;
    let maxConcurrentApprovals = 0;
    const approvalSignals: Array<AbortSignal | undefined> = [];
    let writeCall = 0;
    const approvalDriver = new NativeAgentDriver({
      tools: writeTools,
      maxRetries: 0,
      dnsLookupFn: publicDns,
      resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test' }),
      fetchImpl: async () => {
        writeCall += 1;
        if (writeCall === 1) {
          return Response.json({
            choices: [{
              finish_reason: 'tool_calls',
              message: {
                content: '',
                tool_calls: [
                  { id: 'w1', function: { name: 'write_a', arguments: '{"path":"file1.txt"}' } },
                  { id: 'w2', function: { name: 'write_a', arguments: '{"path":"file2.txt"}' } },
                ],
              },
            }],
          });
        }
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'writes done' } }] });
      },
    });
    const appSess = await approvalDriver.startSession({ sessionId: 's-approvals', cwd: '/tmp', model: 'openai/gpt-4.1' });
    const appRes = await appSess.sendTurn(
      'write two files',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
        onApprovalDetailed: async (_req, sig) => {
          activeApprovals += 1;
          maxConcurrentApprovals = Math.max(maxConcurrentApprovals, activeApprovals);
          approvalSignals.push(sig);
          await Promise.resolve();
          activeApprovals -= 1;
          return { approved: true };
        },
      },
      new AbortController().signal,
    );
    expect(appRes.content).toBe('writes done');
    expect(maxConcurrentApprovals).toBe(1);
    expect(approvalSignals.length).toBe(2);
    expect(approvalSignals.every((s) => s instanceof AbortSignal)).toBe(true);

    // 9. P1-1 + P2-8: discoverProviderModels forwards dnsLookupFn into discoverOpenAiModels & handles providers cleanly
    const dnsQueriedHosts: string[] = [];
    const discDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      env: { OPENAI_API_KEY: 'sk-disc', ANTHROPIC_API_KEY: 'ant-disc', GEMINI_API_KEY: 'gem-disc' },
      dnsLookupFn: async (host) => {
        dnsQueriedHosts.push(host);
        return [{ address: '93.184.216.34' }];
      },
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes('api.openai.com')) return Response.json({ data: [{ id: 'gpt-5.4' }, { id: 'gpt-4.1' }] });
        if (u.includes('api.anthropic.com')) return Response.json({ data: [{ id: 'claude-opus-4-6' }] });
        if (u.includes('generativelanguage.googleapis.com')) {
          return Response.json({ models: [{ name: 'models/gemini-2.5-pro' }, { name: 'models/embedding-001' }] });
        }
        return new Response('not found', { status: 404 });
      },
    });
    expect(await discDriver.discoverProviderModels('openai')).toEqual(['openai/gpt-5.4', 'openai/gpt-4.1']);
    expect(dnsQueriedHosts.filter((h) => h === 'api.openai.com').length).toBeGreaterThanOrEqual(2); // driver + discoverOpenAiModels!
    expect(await discDriver.discoverProviderModels('anthropic')).toEqual(['anthropic/claude-opus-4-6']);
    expect(await discDriver.discoverProviderModels('google')).toEqual(['google/gemini-2.5-pro']);

    // Private DNS blocks OpenAI discovery even with custom fetchImpl -> falls back to defaultModels without calling fetch!
    let blockedDiscFetch = false;
    const blockedDiscDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      env: { OPENAI_API_KEY: 'sk-disc' },
      dnsLookupFn: privateDns,
      fetchImpl: async () => {
        blockedDiscFetch = true;
        return Response.json({ data: [{ id: 'should-not-appear' }] });
      },
    });
    const fallbackModels = await blockedDiscDriver.discoverProviderModels('openai');
    expect(blockedDiscFetch).toBe(false);
    expect(fallbackModels).toContain('openai/gpt-5.4');
  });

  test('Round-3 proofs: cold-start auth race, Bedrock binary headers & Codex error codes, compaction bookmarks, subscription cost, resolveEndpoint guard, billing/401 precedence & P3 edge cases', async () => {
    const publicDns = async () => [{ address: '93.184.216.34' }];

    // 1. P1: OpenAiCodexAuthManager cold-start concurrent Account A -> Account B switch (NO invalidate() call!)
    let releaseColdA!: () => void;
    const coldAGate = new Promise<void>((r) => { releaseColdA = r; });
    const coldUpdates: string[] = [];
    const coldCodex = new OpenAiCodexAuthManager({
      dnsLookupFn: publicDns,
      now: () => 1_700_000_000_000,
      onTokensUpdated: (b) => coldUpdates.push(b.accessToken),
      fetchImpl: async (_url, init) => {
        const rt = new URLSearchParams(String(init?.body ?? '')).get('refresh_token');
        if (rt === 'rt-cold-A') {
          await coldAGate;
          return Response.json({ access_token: 'stale-cold-A', refresh_token: 'rt-cold-A-2', expires_in: 3600 });
        }
        return Response.json({ access_token: 'fresh-cold-B', refresh_token: 'rt-cold-B-2', expires_in: 3600 });
      },
    });
    // Account A starts refreshing on cold manager (this.current is null, inflightByKey has rt:rt-cold-A)
    const coldA = coldCodex.resolveFreshToken({ accessToken: 'exp-A', refreshToken: 'rt-cold-A', expiresAt: 1_700_000_000_000 - 1000 });
    // Before Account A resolves, Account B switches in (WITHOUT calling invalidate())
    const coldB = await coldCodex.resolveFreshToken({ accessToken: 'exp-B', refreshToken: 'rt-cold-B', expiresAt: 1_700_000_000_000 - 1000 });
    expect(coldB.accessToken).toBe('fresh-cold-B');
    expect(coldUpdates).toEqual(['fresh-cold-B']);
    // Now Account A completes — MUST NOT fire onTokensUpdated or clobber Account B!
    releaseColdA();
    await coldA;
    expect(coldUpdates).toEqual(['fresh-cold-B']);
    // Subsequent resolve for Account B returns cached fresh-cold-B (proving B was NOT clobbered by A!)
    const coldBAfter = await coldCodex.resolveFreshToken({ accessToken: 'exp-B', refreshToken: 'rt-cold-B', expiresAt: 1_700_000_000_000 - 1000 });
    expect(coldBAfter.accessToken).toBe('fresh-cold-B');

    // Sibling: cold-start refreshAfterRejection Account A -> Account B race
    let releaseRejA!: () => void;
    const rejAGate = new Promise<void>((r) => { releaseRejA = r; });
    const rejUpdates: string[] = [];
    const rejCodex = new OpenAiCodexAuthManager({
      dnsLookupFn: publicDns,
      now: () => 1_700_000_000_000,
      onTokensUpdated: (b) => rejUpdates.push(b.accessToken),
      fetchImpl: async (_url, init) => {
        const rt = new URLSearchParams(String(init?.body ?? '')).get('refresh_token');
        if (rt === 'rt-rej-A') {
          await rejAGate;
          return Response.json({ access_token: 'stale-rej-A', refresh_token: 'rt-rej-A-2', expires_in: 3600 });
        }
        return Response.json({ access_token: 'fresh-rej-B', refresh_token: 'rt-rej-B-2', expires_in: 3600 });
      },
    });
    const rejA = rejCodex.refreshAfterRejection('old-A', { accessToken: 'old-A', refreshToken: 'rt-rej-A' });
    const rejB = await rejCodex.refreshAfterRejection('old-B', { accessToken: 'old-B', refreshToken: 'rt-rej-B' });
    expect(rejB.status).toBe('refreshed');
    releaseRejA();
    await rejA;
    expect(rejUpdates).toEqual(['fresh-rej-B']);

    // Sibling: GitHubCopilotSessionManager concurrent cacheKey switch bumps generation so A cannot clobber B
    let releaseCopA!: () => void;
    const copAGate = new Promise<void>((r) => { releaseCopA = r; });
    let copBFetchCount = 0;
    const raceCop = new GitHubCopilotSessionManager({
      dnsLookupFn: publicDns,
      now: () => 1_700_000_000_000,
      fetchImpl: async (_url, init) => {
        const auth = new Headers(init?.headers).get('authorization') ?? '';
        if (auth.includes('gho_race_A')) {
          await copAGate;
          return Response.json({ token: 'tid=staleA;exp=2099999999', expires_at: 2_099_999_999 });
        }
        copBFetchCount += 1;
        return Response.json({ token: 'tid=freshB;exp=2099999999', expires_at: 2_099_999_999 });
      },
    });
    const copA = raceCop.resolveSession('gho_race_A');
    const copB = await raceCop.resolveSession('gho_race_B');
    expect(copB.token).toContain('tid=freshB');
    releaseCopA();
    await copA;
    // B remains cached (not clobbered by A!) so a 2nd resolveSession for B hits cache (copBFetchCount stays 1)
    const copBCached = await raceCop.resolveSession('gho_race_B');
    expect(copBCached.token).toContain('tid=freshB');
    expect(copBFetchCount).toBe(1);

    // 2. P1: readBedrockEventStream binary headers + exception mapping + framing bounds + Codex stream error codes
    const encodeBedrockFrameWithHeaders = (
      headersMap: Record<string, string>,
      payload: unknown,
    ): Uint8Array<ArrayBuffer> => {
      const enc = new TextEncoder();
      const headerChunks: Uint8Array[] = [];
      for (const [k, v] of Object.entries(headersMap)) {
        const kBytes = enc.encode(k);
        const vBytes = enc.encode(v);
        const entry = new Uint8Array(1 + kBytes.length + 1 + 2 + vBytes.length);
        const ev = new DataView(entry.buffer);
        entry[0] = kBytes.length;
        entry.set(kBytes, 1);
        entry[1 + kBytes.length] = 7; // AWS EventStream type 7 = UTF-8 string
        ev.setUint16(2 + kBytes.length, vBytes.length, false);
        entry.set(vBytes, 4 + kBytes.length);
        headerChunks.push(entry);
      }
      const headersLen = headerChunks.reduce((sum, c) => sum + c.length, 0);
      const payloadBytes = typeof payload === 'string' ? enc.encode(payload) : enc.encode(JSON.stringify(payload));
      const totalLength = 12 + headersLen + payloadBytes.length + 4;
      const frame = new Uint8Array(totalLength);
      const view = new DataView(frame.buffer);
      view.setUint32(0, totalLength, false);
      view.setUint32(4, headersLen, false);
      view.setUint32(8, 0, false);
      let off = 12;
      for (const chunk of headerChunks) {
        frame.set(chunk, off);
        off += chunk.length;
      }
      frame.set(payloadBytes, off);
      view.setUint32(totalLength - 4, 0, false);
      return frame;
    };

    // 2a. Bedrock validationException ("Input is too long") -> HTTP 400 -> triggers reactive compaction & succeeds!
    let bedrockCompactAttempts = 0;
    const bedrockReactiveDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      dnsLookupFn: publicDns,
      resolveEndpoint: () => ({ kind: 'anthropic', baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com', apiKey: 'br-tok' }),
      fetchImpl: async () => {
        bedrockCompactAttempts += 1;
        if (bedrockCompactAttempts === 1) {
          const valErr = encodeBedrockFrameWithHeaders(
            { ':message-type': 'exception', ':exception-type': 'validationException' },
            { message: 'Input is too long for requested model.' },
          );
          return new Response(valErr, { headers: { 'content-type': 'application/vnd.amazon.eventstream' } });
        }
        const okFrame1 = encodeBedrockFrameWithHeaders(
          { ':message-type': 'event', ':event-type': 'chunk' },
          { bytes: Buffer.from(JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Compacted Bedrock OK' } })).toString('base64') },
        );
        const okFrame2 = encodeBedrockFrameWithHeaders(
          { ':message-type': 'event', ':event-type': 'chunk' },
          { bytes: Buffer.from(JSON.stringify({ type: 'message_stop' })).toString('base64') },
        );
        const okCombined = new Uint8Array(okFrame1.length + okFrame2.length);
        okCombined.set(okFrame1, 0);
        okCombined.set(okFrame2, okFrame1.length);
        return new Response(okCombined, { headers: { 'content-type': 'application/vnd.amazon.eventstream' } });
      },
    });
    const brReactiveSess = await bedrockReactiveDriver.startSession({
      sessionId: 's-br-reactive',
      cwd: '/tmp',
      model: 'amazon-bedrock/anthropic.claude-sonnet-4',
      history: [
        { role: 'user', content: `old huge context ${'X'.repeat(8000)}` },
        { role: 'assistant', content: `old reply ${'Y'.repeat(8000)}` },
      ],
    });
    const brReactiveRes = await brReactiveSess.sendTurn('continue', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
    expect(bedrockCompactAttempts).toBe(2);
    expect(brReactiveRes.content).toBe('Compacted Bedrock OK');

    // 2b. Bedrock throttlingException -> 429, accessDeniedException -> 403, resourceNotFoundException -> 404,
    //     serviceUnavailableException -> 529, capital-M Message exception throws!
    const checkBedrockException = async (
      headersMap: Record<string, string>,
      payload: unknown,
      expectedStatus: number,
      expectedSubstr: string,
    ): Promise<void> => {
      const drv = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'anthropic', baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com', apiKey: 'br-tok' }),
        fetchImpl: async () => new Response(encodeBedrockFrameWithHeaders(headersMap, payload), {
          headers: { 'content-type': 'application/vnd.amazon.eventstream' },
        }),
      });
      const sess = await drv.startSession({ sessionId: `s-br-${expectedStatus}`, cwd: '/tmp', model: 'amazon-bedrock/anthropic.claude-sonnet-4' });
      let err: unknown;
      try {
        await sess.sendTurn('hi', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
      } catch (e) { err = e; }
      expect(err).toBeInstanceOf(ProviderHttpError);
      expect((err as ProviderHttpError).statusCode).toBe(expectedStatus);
      expect((err as ProviderHttpError).message).toContain(expectedSubstr);
    };
    await checkBedrockException({ ':message-type': 'exception', ':exception-type': 'throttlingException' }, { message: 'Too many requests' }, 429, 'Too many requests');
    await checkBedrockException({ ':message-type': 'exception', ':exception-type': 'accessDeniedException' }, { message: 'Access denied' }, 403, 'Access denied');
    await checkBedrockException({ ':message-type': 'exception', ':exception-type': 'resourceNotFoundException' }, { message: 'Model not found' }, 404, 'Model not found');
    await checkBedrockException({ ':message-type': 'exception', ':exception-type': 'serviceUnavailableException' }, { message: 'Service overloaded' }, 529, 'Service overloaded');
    await checkBedrockException({ ':message-type': 'exception', ':exception-type': 'validationException' }, { Message: 'Capital M error payload' }, 400, 'Capital M error payload');

    // 2c. Corrupt headersLength (> totalLength - 16) and truncated trailing frame both throw framing errors
    const makeRawBedrockDriver = (rawBytes: Uint8Array<ArrayBuffer>): NativeAgentDriver =>
      new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'anthropic', baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com', apiKey: 'br-tok' }),
        fetchImpl: async () => new Response(rawBytes, { headers: { 'content-type': 'application/vnd.amazon.eventstream' } }),
      });
    const corruptHeaderFrame = new Uint8Array(24);
    const chView = new DataView(corruptHeaderFrame.buffer);
    chView.setUint32(0, 24, false); // totalLength = 24 (max headersLength = 8)
    chView.setUint32(4, 20, false); // corrupt headersLength = 20 > 8!
    const chSess = await makeRawBedrockDriver(corruptHeaderFrame).startSession({ sessionId: 's-br-corrupt', cwd: '/tmp', model: 'amazon-bedrock/anthropic.claude-sonnet-4' });
    await expect(
      chSess.sendTurn('hi', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal),
    ).rejects.toThrow(/headers length out of bounds/i);

    const truncatedFrame = new Uint8Array(10); // < 12 bytes, stream ends early!
    const truncSess = await makeRawBedrockDriver(truncatedFrame).startSession({ sessionId: 's-br-trunc', cwd: '/tmp', model: 'amazon-bedrock/anthropic.claude-sonnet-4' });
    await expect(
      truncSess.sendTurn('hi', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal),
    ).rejects.toThrow(/truncated trailing frame/i);

    // 2d. Codex stream error codes map accurately via classifyOpenAiErrorStatus
    const codexCodeExpectations: ReadonlyArray<readonly [string, number]> = [
      ['usage_limit_reached', 429],
      ['rate_limited', 429],
      ['model_overloaded', 503],
      ['internal_error', 503],
      ['permission_denied', 403],
      ['invalid_request', 400],
      ['invalid_prompt', 400],
      ['content_policy_violation', 400],
    ];
    for (const [code, expectedStatus] of codexCodeExpectations) {
      const drv = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'openai-responses', baseUrl: 'https://chatgpt.com/backend-api/codex', apiKey: 'tok' }),
        fetchImpl: async () => new Response(
          `data: ${JSON.stringify({ type: 'response.failed', response: { error: { code, message: `codex ${code}` } } })}\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        ),
      });
      const sess = await drv.startSession({ sessionId: `s-codex-${code}`, cwd: '/tmp', model: 'openai-codex/gpt-5-codex' });
      let err: unknown;
      try {
        await sess.sendTurn('hi', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
      } catch (e) { err = e; }
      expect(err).toBeInstanceOf(ProviderHttpError);
      expect((err as ProviderHttpError).statusCode).toBe(expectedStatus);
    }

    // 3. P1: Compaction restores userTurnBookmark on turnBookmarks (both failure rollbackPendingUserTurn & session.rollback(1))
    const bmCapturedMessages: Array<Array<{ role: string; content: string }>> = [];
    let bmCall = 0;
    const bmDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      maxContextChars: 500, // Force proactive compaction!
      dnsLookupFn: publicDns,
      resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-bm' }),
      fetchImpl: async (_url, init) => {
        bmCall += 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; content: string }> };
        bmCapturedMessages.push(body.messages);
        if (bmCall === 1) {
          return new Response('temporary failure after compaction', { status: 503 });
        }
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: `reply-${bmCall}` } }] });
      },
    });
    const bmPriorHistory = Array.from({ length: 14 }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `old-turn-${i} ` + 'M'.repeat(200),
    }));
    const bmSess = await bmDriver.startSession({
      sessionId: 's-bm-compact',
      cwd: '/tmp',
      model: 'openai/gpt-4.1',
      systemPrompt: 'sys',
      history: bmPriorHistory,
    });
    // Turn 1 triggers proactive compaction, then fails with 503 -> MUST roll back 'failed prompt'!
    await expect(
      bmSess.sendTurn('failed prompt after compaction', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal),
    ).rejects.toThrow(/HTTP 503/);
    // Turn 2 succeeds -> history sent MUST NOT contain stuck 'failed prompt after compaction'!
    const bmOk = await bmSess.sendTurn('clean retry prompt', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
    expect(bmOk.content).toBe('reply-2');
    expect(bmCapturedMessages[1]?.some((m) => m.content === 'failed prompt after compaction')).toBe(false);
    // Now test session.rollback(1) right after proactive compaction succeeded!
    expect(bmSess.rollback).toBeDefined();
    await bmSess.rollback!(1);
    const bmAfterRb = await bmSess.sendTurn('after rollback prompt', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
    expect(bmAfterRb.content).toBe('reply-3');
    expect(bmCapturedMessages[2]?.some((m) => m.content === 'clean retry prompt')).toBe(false);
    expect(bmCapturedMessages[2]?.some((m) => m.content === 'reply-2')).toBe(false);

    // Also test session.rollback(1) right after reactive compaction!
    const reactiveRbSeen: Array<Array<{ role: string; content: string }>> = [];
    let reactiveRbCall = 0;
    const reactiveRbDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      dnsLookupFn: publicDns,
      resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-rrb' }),
      fetchImpl: async (_url, init) => {
        reactiveRbCall += 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; content: string }> };
        reactiveRbSeen.push(body.messages);
        if (reactiveRbCall === 1) {
          return new Response(JSON.stringify({ error: { code: 'context_length_exceeded', message: 'Prompt is too long' } }), { status: 400 });
        }
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: `rrb-${reactiveRbCall}` } }] });
      },
    });
    const rrbSess = await reactiveRbDriver.startSession({
      sessionId: 's-rrb',
      cwd: '/tmp',
      model: 'openai/gpt-4.1',
      history: [
        { role: 'user', content: `old ${'Q'.repeat(6000)}` },
        { role: 'assistant', content: `old-ans ${'R'.repeat(6000)}` },
      ],
    });
    const rrb1 = await rrbSess.sendTurn('reactive turn to roll back', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
    expect(rrb1.content).toBe('rrb-2');
    expect(rrbSess.rollback).toBeDefined();
    await rrbSess.rollback!(1);
    await rrbSess.sendTurn('fresh turn after reactive rollback', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
    expect(reactiveRbSeen[2]?.some((m) => m.content === 'reactive turn to roll back')).toBe(false);
    expect(reactiveRbSeen[2]?.some((m) => m.content === 'rrb-2')).toBe(false);

    // 4. P2: Subscription models (openai-codex/*, github-copilot/*) return usage.costUsd === undefined (never 0)
    const subUsageCallbacks: Array<number | undefined> = [];
    const codexCostDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      dnsLookupFn: publicDns,
      resolveEndpoint: () => ({ kind: 'openai-responses', baseUrl: 'https://chatgpt.com/backend-api/codex', apiKey: 'tok' }),
      fetchImpl: async () => new Response(
        `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'sub ok' })}\n\ndata: ${JSON.stringify({ type: 'response.completed', response: { usage: { input_tokens: 1000, output_tokens: 500 } } })}\n\n`,
        { headers: { 'content-type': 'text/event-stream' } },
      ),
    });
    const codexCostSess = await codexCostDriver.startSession({ sessionId: 's-codex-cost', cwd: '/tmp', model: 'openai-codex/gpt-5-codex' });
    const codexCostRes = await codexCostSess.sendTurn(
      'hi',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true, onUsage: (u) => subUsageCallbacks.push(u.costUsd) },
      new AbortController().signal,
    );
    expect(codexCostRes.usage?.costUsd).toBeUndefined();

    const copilotCostDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      dnsLookupFn: publicDns,
      resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://proxy.example.com/v1', apiKey: 'cop-tok' }),
      fetchImpl: async () => Response.json({
        choices: [{ finish_reason: 'stop', message: { content: 'cop sub ok' } }],
        usage: { prompt_tokens: 1000, completion_tokens: 500 },
      }),
    });
    const copCostSess = await copilotCostDriver.startSession({ sessionId: 's-cop-cost', cwd: '/tmp', model: 'github-copilot/gpt-4.1' });
    const copCostRes = await copCostSess.sendTurn(
      'hi',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true, onUsage: (u) => subUsageCallbacks.push(u.costUsd) },
      new AbortController().signal,
    );
    expect(copCostRes.usage?.costUsd).toBeUndefined();
    expect(subUsageCallbacks).toEqual([undefined, undefined]);

    // 5. P2: resolveEndpoint overrides NEVER hit upstream Copilot token-exchange or Codex OAuth refresh endpoints!
    const customOverrideUrls: string[] = [];
    const expiringSubJwt = makeFakeJwt({ exp: 1_000_000_000, 'https://api.openai.com/auth': { chatgpt_account_id: 'acct_override' } });
    const overrideDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      dnsLookupFn: publicDns,
      env: {
        GITHUB_COPILOT_TOKEN: 'gho_env_should_not_exchange',
        OPENAI_CODEX_REFRESH_TOKEN: 'rt_env_should_not_refresh',
      },
      resolveEndpoint: (mdl) => mdl.startsWith('github-copilot/')
        ? { kind: 'openai', baseUrl: 'https://custom-proxy.example.com/copilot', apiKey: 'gho_custom_tok' }
        : { kind: 'openai-responses', baseUrl: 'https://custom-proxy.example.com/codex', apiKey: expiringSubJwt },
      fetchImpl: async (url) => {
        const u = String(url);
        customOverrideUrls.push(u);
        if (u.includes('/copilot')) {
          return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'custom copilot ok' } }] });
        }
        return Response.json({ output_text: 'custom codex ok', usage: { input_tokens: 5, output_tokens: 5 } });
      },
    });
    const ovCopSess = await overrideDriver.startSession({ sessionId: 's-ov-cop', cwd: '/tmp', model: 'github-copilot/gpt-4.1' });
    expect((await ovCopSess.sendTurn('hi', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal)).content).toBe('custom copilot ok');
    const ovCodexSess = await overrideDriver.startSession({ sessionId: 's-ov-codex', cwd: '/tmp', model: 'openai-codex/gpt-5-codex' });
    expect((await ovCodexSess.sendTurn('hi', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal)).content).toBe('custom codex ok');
    expect(customOverrideUrls).toEqual([
      'https://custom-proxy.example.com/copilot/chat/completions',
      'https://custom-proxy.example.com/codex/responses',
    ]);

    // 6. P2: classifyProviderFailure checks 402 unconditionally, restricts billing wording to undefined/400/429 (NEVER overrides 401/403/404)
    expect(
      classifyProviderFailure(new ProviderHttpError('Invalid API key; visit https://platform.example.com/account/billing', { statusCode: 401 })).category,
    ).toBe('authentication');
    expect(
      classifyProviderFailure(new ProviderHttpError('Forbidden; check billing permissions', { statusCode: 403 })).category,
    ).toBe('authorization');
    expect(
      classifyProviderFailure(new ProviderHttpError('Endpoint /account/billing not found', { statusCode: 404 })).category,
    ).toBe('not_found');
    expect(
      classifyProviderFailure(new ProviderHttpError('Payment needed', { statusCode: 402 })).category,
    ).toBe('billing');
    expect(
      classifyProviderFailure(new ProviderHttpError('Your credit balance is too low', { statusCode: 400 })).category,
    ).toBe('billing');
    expect(
      classifyProviderFailure(new ProviderHttpError('Quota exhausted', { statusCode: 429, errorCode: 'insufficient_quota' })).category,
    ).toBe('billing');
    expect(
      classifyProviderFailure(new ProviderHttpError('Too many requests', { statusCode: 429 })).category,
    ).toBe('rate_limit');

    // 7. P2: scoreCompactionQuality allows length <= sourceMessages.length + 1 when tokensAfter < tokensBefore
    const mgr3 = new CompactionManager({ sessionId: 's-3msg', contextWindow: 8_000 });
    const threeMsgUser: CompactableMessage[] = [
      { role: 'system', content: 'Be helpful.' },
      { role: 'user', content: `Huge initial prompt: ${'A'.repeat(16_000)}` },
      { role: 'user', content: 'Short follow-up question' },
    ];
    const threeUserRes = await mgr3.run({ messages: threeMsgUser, strategy: 'autocompact', trigger: 'auto' });
    expect(threeUserRes.messages.length).toBeLessThanOrEqual(threeMsgUser.length + 1);
    expect(threeUserRes.tokensAfter).toBeLessThan(threeUserRes.tokensBefore);
    expect(threeUserRes.quality.isLowQuality).toBe(false);

    const threeMsgAssistantTool: CompactableMessage[] = [
      { role: 'system', content: 'Be helpful.' },
      { role: 'assistant', content: `Huge tool prelude ${'B'.repeat(12_000)}`, toolCalls: [{ id: 'tc1', name: 'read', arguments: '{"path":"a.ts"}' }] },
      { role: 'tool', toolCallId: 'tc1', toolName: 'read', content: `Huge output ${'C'.repeat(12_000)}` },
    ];
    const threeAsstRes = await mgr3.run({ messages: threeMsgAssistantTool, strategy: 'reactive', trigger: 'prompt_too_long' });
    expect(threeAsstRes.messages.length).toBe(4); // [system, userAnchor, clippedAssistant, clippedTool]
    expect(threeAsstRes.tokensAfter).toBeLessThan(threeAsstRes.tokensBefore);
    expect(threeAsstRes.quality.isLowQuality).toBe(false);
    expect(hasOrphanToolResult(threeAsstRes.messages)).toBe(false);

    // 8a. P3: normalizedAnthropicCapKey strips @YYYYMMDD before -vN so Vertex claude-3-5-sonnet-v2@20241022 hits 8192
    expect(documentedAnthropicOutputCap('anthropic-vertex/claude-3-5-sonnet-v2@20241022')).toBe(8_192);
    expect(documentedMaxOutput('anthropic-vertex/claude-3-5-sonnet-v2@20241022')).toBe(8_192);

    // 8b. P3: callAnthropic omits empty { type: 'text', text: '' } blocks when user attachments or tool images are present
    const anthropicPayloadBodies: Array<Record<string, unknown>> = [];
    const imgTools = new ToolRegistry();
    imgTools.register({
      name: 'capture_screen',
      description: 'Return image with empty text',
      riskClass: 'read',
      inputSchema: z.object({}),
      describeActivity: () => ({ label: 'Capture' }),
      execute: async () => ({
        ok: true,
        output: '',
        images: [{ mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=' }],
      }),
    });
    let anthImgCall = 0;
    const anthImgDriver = new NativeAgentDriver({
      tools: imgTools,
      maxRetries: 0,
      dnsLookupFn: publicDns,
      resolveEndpoint: () => ({ kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'ant-test' }),
      fetchImpl: async (_url, init) => {
        anthImgCall += 1;
        anthropicPayloadBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        if (anthImgCall === 1) {
          return Response.json({
            stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: 'tu_img_1', name: 'capture_screen', input: {} }],
            usage: { input_tokens: 10, output_tokens: 10 },
          });
        }
        return Response.json({
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'saw images' }],
          usage: { input_tokens: 20, output_tokens: 5 },
        });
      },
    });
    const anthImgSess = await anthImgDriver.startSession({ sessionId: 's-anth-img', cwd: '/tmp', model: 'anthropic/claude-sonnet-4' });
    const anthImgRes = await anthImgSess.sendTurn(
      '',
      {
        attachments: [{ id: 'att-pic-1', name: 'pic.png', mimeType: 'image/png', sizeBytes: 3, dataBase64: 'AAAA' }],
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
      },
      new AbortController().signal,
    );
    expect(anthImgRes.content).toBe('saw images');
    const firstAnthMsgs = anthropicPayloadBodies[0]?.['messages'] as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(firstAnthMsgs[0]?.content).toEqual([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }]);
    const secondAnthMsgs = anthropicPayloadBodies[1]?.['messages'] as Array<{ role: string; content: Array<{ type: string; content?: Array<Record<string, unknown>> }> }>;
    const toolResultMsg = secondAnthMsgs[secondAnthMsgs.length - 1];
    expect(toolResultMsg?.content[0]?.content).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
    ]);

    // 8c. P3: Reactive emergency truncation strips media attachments/images & oversized toolCalls args when clipping text alone does not shrink tokens
    const mediaMgr = new CompactionManager({ sessionId: 's-media-emerg', contextWindow: 4_000 });
    const mediaOnlyMsgs: CompactableMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '', attachments: [{ name: 'big1.png', mimeType: 'image/png', dataBase64: 'AAAA' }, { name: 'big2.png', mimeType: 'image/png', dataBase64: 'BBBB' }] },
    ];
    const mediaOut = await mediaMgr.run({ messages: mediaOnlyMsgs, strategy: 'reactive', trigger: 'prompt_too_long' });
    expect(mediaOut.tokensAfter).toBeLessThan(mediaOut.tokensBefore);
    expect(mediaOut.messages.every((m) => !m.attachments && !m.images)).toBe(true);

    const bigToolArgsMsgs: CompactableMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'assistant', content: 'writing', toolCalls: [{ id: 'tc_big', name: 'write', arguments: JSON.stringify({ content: 'W'.repeat(16_000) }) }] },
      { role: 'tool', toolCallId: 'tc_big', toolName: 'write', content: 'ok' },
    ];
    const bigToolOut = await mediaMgr.run({ messages: bigToolArgsMsgs, strategy: 'reactive', trigger: 'prompt_too_long' });
    expect(bigToolOut.tokensAfter).toBeLessThan(bigToolOut.tokensBefore);
    const assistantAfter = bigToolOut.messages.find((m) => m.role === 'assistant');
    expect(assistantAfter?.toolCalls?.[0]?.arguments).toBe('{}');

    // 8d. P3: cacheWarmer?.touch() is guarded by !localAbort.signal.aborted after semantic completion review catch
    const abortAc = new AbortController();
    const abortingJudgment = {
      ask: async () => {
        abortAc.abort();
        const e = new Error('The operation was aborted.');
        e.name = 'AbortError';
        throw e;
      },
    } as unknown as JudgmentPort;
    const warmGuardDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      dnsLookupFn: publicDns,
      judgmentPort: abortingJudgment,
      promptCacheWarming: { enabled: true, intervalMinutes: 4, maxIdleWindowMinutes: 15 },
      resolveEndpoint: () => ({ kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'ant-warm' }),
      fetchImpl: async () => Response.json({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'streamed reply' }],
        usage: { input_tokens: 2000, output_tokens: 10 },
      }),
    });
    const warmGuardSess = await warmGuardDriver.startSession({
      sessionId: 's-warm-abort',
      cwd: '/tmp',
      model: 'anthropic/claude-sonnet-4',
      systemPrompt: 'S'.repeat(6000),
    });
    const warmGuardRes = await warmGuardSess.sendTurn(
      'finish task',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      abortAc.signal,
    );
    expect(warmGuardRes.cancelled).toBe(true);
    const activeWarmers = [...(warmGuardDriver as unknown as { activeWarmers: Set<PromptCacheWarmer> }).activeWarmers];
    expect(activeWarmers.length).toBe(1);
    // Because sendTurn paused the warmer on entry and MUST NOT call touch() after abort, tick() reports 'paused'!
    expect(await activeWarmers[0]!.tick()).toEqual({ warmed: false, reason: 'paused' });
    await warmGuardSess.stop();
    warmGuardDriver.dispose();
  });

  test('Round-4 proofs: reactive target window, colon/Bedrock routing, compaction bookmark safety, custom resolveEndpoint isolation, Vertex/Codex auth, output caps, adapter parity & health/domain', async () => {
    const publicDns = async () => [{ address: '93.184.216.34' }];

    // 1. P1: Reactive emergency truncation uses needsMoreReduction (est >= tokensBefore || est > reactiveTargetWindow)
    //    so >250-char text alongside oversized images/attachments or oversized toolCalls.arguments still strips media & truncates args
    const reactiveMgr = new CompactionManager({ sessionId: 's-r4-reactive', contextWindow: 4_000 });
    const reactiveTargetWindow = 2_048; // Math.max(2048, Math.floor(4000 * 0.5))
    const textPlusMediaMsgs: CompactableMessage[] = [
      { role: 'system', content: 'sys' },
      {
        role: 'user',
        content: `Detailed user text ${'T'.repeat(600)}`,
        attachments: [
          { name: 'img1.png', mimeType: 'image/png', dataBase64: 'AAAA' },
          { name: 'img2.png', mimeType: 'image/png', dataBase64: 'BBBB' },
          { name: 'img3.png', mimeType: 'image/png', dataBase64: 'CCCC' },
        ],
      },
    ];
    const textPlusMediaOut = await reactiveMgr.run({
      messages: textPlusMediaMsgs,
      strategy: 'reactive',
      trigger: 'prompt_too_long',
    });
    expect(textPlusMediaOut.tokensAfter).toBeLessThanOrEqual(reactiveTargetWindow);
    expect(textPlusMediaOut.messages.every((m) => !m.attachments && !m.images)).toBe(true);
    expect(textPlusMediaOut.messages.some((m) => m.content.includes('[media omitted]'))).toBe(true);

    const textPlusToolCallsMsgs: CompactableMessage[] = [
      { role: 'system', content: 'sys' },
      {
        role: 'assistant',
        content: `Assistant preamble ${'A'.repeat(600)}`,
        toolCalls: [{ id: 'tc_r4_1', name: 'write', arguments: JSON.stringify({ payload: 'Z'.repeat(16_000) }) }],
      },
      { role: 'tool', toolCallId: 'tc_r4_1', toolName: 'write', content: `Tool result ${'R'.repeat(600)}` },
    ];
    const textPlusToolCallsOut = await reactiveMgr.run({
      messages: textPlusToolCallsMsgs,
      strategy: 'reactive',
      trigger: 'prompt_too_long',
    });
    expect(textPlusToolCallsOut.tokensAfter).toBeLessThanOrEqual(reactiveTargetWindow);
    const r4Assistant = textPlusToolCallsOut.messages.find((m) => m.role === 'assistant');
    expect(r4Assistant?.toolCalls?.[0]?.arguments).toBe('{}');

    // 2. P1: parseProviderModel + colon prefixes + bare Bedrock model/profile IDs across routing & wire stripping
    expect(parseProviderModel('ollama:llama3.3')).toEqual({ provider: 'ollama', bareModel: 'llama3.3' });
    expect(parseProviderModel('anthropic:claude-sonnet-4-6')).toEqual({ provider: 'anthropic', bareModel: 'claude-sonnet-4-6' });
    expect(parseProviderModel('amazon-bedrock:anthropic.claude-sonnet-4')).toEqual({
      provider: 'amazon-bedrock',
      bareModel: 'anthropic.claude-sonnet-4',
    });
    expect(parseProviderModel('us.anthropic.claude-sonnet-4-20250514-v1:0')).toEqual({
      provider: 'amazon-bedrock',
      bareModel: 'us.anthropic.claude-sonnet-4-20250514-v1:0',
    });
    expect(parseProviderModel('hf:deepseek-ai/DeepSeek-V3')).toEqual({ bareModel: 'hf:deepseek-ai/DeepSeek-V3' });
    expect(parseProviderModel('mycustom:model-x', new Set(['mycustom']))).toEqual({
      provider: 'mycustom',
      bareModel: 'model-x',
    });

    const ollamaEp = defaultResolveEndpoint('ollama:llama3.3', {});
    expect(ollamaEp?.kind).toBe('ollama');
    expect(ollamaEp?.apiKey).toBe('local');
    const anthColonEp = defaultResolveEndpoint('anthropic:claude-sonnet-4-6', { ANTHROPIC_API_KEY: 'ant-colon-tok' });
    expect(anthColonEp?.kind).toBe('anthropic');
    expect(anthColonEp?.apiKey).toBe('ant-colon-tok');
    const brColonEp = defaultResolveEndpoint('amazon-bedrock:anthropic.claude-sonnet-4', { AWS_BEARER_TOKEN_BEDROCK: 'br-colon-tok' });
    expect(brColonEp?.kind).toBe('anthropic');
    expect(brColonEp?.baseUrl).toContain('bedrock-runtime.');
    const brBareEp = defaultResolveEndpoint('us.anthropic.claude-sonnet-4-20250514-v1:0', { AWS_BEARER_TOKEN_BEDROCK: 'br-bare-tok' });
    expect(brBareEp?.kind).toBe('anthropic');
    expect(brBareEp?.baseUrl).toContain('bedrock-runtime.');

    // End-to-end wire proof for colon prefixes & bare Bedrock IDs
    const wireSeen: Array<{ url: string; body: Record<string, unknown> }> = [];
    const routingDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      dnsLookupFn: publicDns,
      env: {
        ANTHROPIC_API_KEY: 'ant-colon-key',
        AWS_BEARER_TOKEN_BEDROCK: 'br-wire-key',
        AWS_REGION: 'us-west-2',
      },
      fetchImpl: async (url, init) => {
        const urlStr = String(url);
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        wireSeen.push({ url: urlStr, body });
        if (urlStr.includes('/chat/completions')) {
          return Response.json({ choices: [{ message: { content: 'ollama-ok' }, finish_reason: 'stop' }] });
        }
        return Response.json({
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'wire-ok' }],
          usage: { input_tokens: 5, output_tokens: 2 },
        });
      },
    });
    for (const mdl of [
      'ollama:llama3.3',
      'anthropic:claude-sonnet-4-6',
      'amazon-bedrock:anthropic.claude-sonnet-4',
      'us.anthropic.claude-sonnet-4-20250514-v1:0',
    ]) {
      const s = await routingDriver.startSession({ sessionId: `s-r4-route-${mdl}`, cwd: '/tmp', model: mdl });
      const out = await s.sendTurn(
        'hi',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(out.content.length).toBeGreaterThan(0);
    }
    expect(wireSeen[0]?.url).toBe('http://127.0.0.1:11434/v1/chat/completions');
    expect(wireSeen[0]?.body['model']).toBe('llama3.3');
    expect(wireSeen[1]?.url).toBe('https://api.anthropic.com/v1/messages');
    expect(wireSeen[1]?.body['model']).toBe('claude-sonnet-4-6');
    expect(wireSeen[2]?.url).toBe('https://bedrock-runtime.us-west-2.amazonaws.com/model/anthropic.claude-sonnet-4/invoke-with-response-stream');
    expect(wireSeen[2]?.body['anthropic_version']).toBe('bedrock-2023-05-31');
    expect(wireSeen[3]?.url).toBe('https://bedrock-runtime.us-west-2.amazonaws.com/model/us.anthropic.claude-sonnet-4-20250514-v1%3A0/invoke-with-response-stream');
    expect(wireSeen[3]?.body['anthropic_version']).toBe('bedrock-2023-05-31');

    // 3. P1: Post-compaction resolvePostCompactionTurnBookmark() handles clipped (<80 chars), media-only -> '[media omitted]',
    //    and folded prompts without EVER bookmarking or deleting the compaction summary on rollback
    // 3a. Clipped prompt (<80 chars) via reactive truncation then rewind/rollback
    const clipPayloads: Array<Array<{ role: string; content: unknown }>> = [];
    let clipCall = 0;
    const clipDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      dnsLookupFn: publicDns,
      resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-clip' }),
      fetchImpl: async (_url, init) => {
        clipCall += 1;
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; content: unknown }> };
        clipPayloads.push(parsed.messages);
        if (clipCall === 1) {
          return new Response(
            JSON.stringify({ error: { message: 'maximum context length is 4096 tokens', code: 'context_length_exceeded' } }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          );
        }
        return Response.json({ choices: [{ message: { content: 'clipped-ok' }, finish_reason: 'stop' }] });
      },
    });
    const clipSess = await clipDriver.startSession({ sessionId: 's-r4-clip', cwd: '/tmp', model: 'openai/gpt-4.1' });
    const hugePrompt = `CLIP_HEAD_TOKEN_1234567890_${'X'.repeat(18_000)}`;
    const clipRes = await clipSess.sendTurn(
      hugePrompt,
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(clipRes.content).toBe('clipped-ok');
    // Rollback 1 turn must cleanly remove the clipped (<80-char) user turn and its assistant reply!
    expect(await clipSess.rollback?.(1)).toBe(true);
    await clipSess.sendTurn(
      'after-clip-rollback',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    const afterClipRollbackMsgs = clipPayloads[clipPayloads.length - 1] ?? [];
    expect(afterClipRollbackMsgs.map((m) => m.content)).toEqual(['after-clip-rollback']);

    // 3b. Empty/media-only prompt stripped to '[media omitted]' during reactive truncation
    const mediaPayloads: Array<Array<{ role: string; content: unknown }>> = [];
    let mediaCall = 0;
    const mediaBookmarkDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      dnsLookupFn: publicDns,
      resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-media' }),
      fetchImpl: async (_url, init) => {
        mediaCall += 1;
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; content: unknown }> };
        mediaPayloads.push(parsed.messages);
        if (mediaCall === 1) {
          return new Response(
            JSON.stringify({ error: { message: 'maximum context length is 4096 tokens', code: 'context_length_exceeded' } }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          );
        }
        return Response.json({ choices: [{ message: { content: 'media-omitted-ok' }, finish_reason: 'stop' }] });
      },
    });
    const mediaSess = await mediaBookmarkDriver.startSession({ sessionId: 's-r4-media-bm', cwd: '/tmp', model: 'openai/gpt-4.1' });
    const mediaRes = await mediaSess.sendTurn(
      '',
      {
        attachments: [
          { id: 'm1', name: 'a.png', mimeType: 'image/png', sizeBytes: 4, dataBase64: 'AAAA' },
          { id: 'm2', name: 'b.png', mimeType: 'image/png', sizeBytes: 4, dataBase64: 'BBBB' },
          { id: 'm3', name: 'c.png', mimeType: 'image/png', sizeBytes: 4, dataBase64: 'CCCC' },
        ],
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
      },
      new AbortController().signal,
    );
    expect(mediaRes.content).toBe('media-omitted-ok');
    expect(await mediaSess.rollback?.(1)).toBe(true);
    await mediaSess.sendTurn(
      'after-media-rollback',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    const afterMediaRollbackMsgs = mediaPayloads[mediaPayloads.length - 1] ?? [];
    expect(afterMediaRollbackMsgs.map((m) => m.content)).toEqual(['after-media-rollback']);

    // 3c. Folded prompt + subsequent HTTP 500 rollback MUST NEVER delete the compaction summary!
    const foldedHistorySeen: Array<Array<{ role: string; content: string }>> = [];
    let foldCall = 0;
    const foldDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      maxContextChars: 400, // Force proactive compaction
      dnsLookupFn: publicDns,
      resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-fold' }),
      fetchImpl: async (_url, init) => {
        foldCall += 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; content: string }> };
        foldedHistorySeen.push(body.messages);
        if (foldCall === 1) {
          return new Response('upstream boom', { status: 500 });
        }
        return Response.json({ choices: [{ message: { content: 'recovered-with-summary' }, finish_reason: 'stop' }] });
      },
    });
    // Set context window at SMALL_WINDOW_THRESHOLD (12_000) so proactive autocompact runs structured compaction,
    // and send a huge current prompt (>12_000 tokens) so trimKeptTailToBudget drops it from the kept tail,
    // leaving ONLY the compaction handoff summary!
    foldDriver.contextWindows.setOverride('openai/gpt-4.1', 12_000);
    const foldSess = await foldDriver.startSession({
      sessionId: 's-r4-fold',
      cwd: '/tmp',
      model: 'openai/gpt-4.1',
      history: [
        { role: 'user', content: `old turn 1 ${'U'.repeat(2_000)}` },
        { role: 'assistant', content: `old reply 1 ${'A'.repeat(2_000)}` },
        { role: 'user', content: `old turn 2 ${'V'.repeat(2_000)}` },
        { role: 'assistant', content: `old reply 2 ${'B'.repeat(2_000)}` },
        { role: 'user', content: `old turn 3 ${'W'.repeat(2_000)}` },
        { role: 'assistant', content: `old reply 3 ${'C'.repeat(2_000)}` },
      ],
    });
    await expect(
      foldSess.sendTurn(
        `FOLDED_USER_TURN ${'F'.repeat(56_000)}`,
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      ),
    ).rejects.toThrow();
    // Confirm call 1 actually compacted and folded/dropped the oversized current prompt
    const firstCallMsgs = foldedHistorySeen[0] ?? [];
    expect(firstCallMsgs.some((m) => m.content.startsWith('IMPORTANT: This session is not new!'))).toBe(true);
    expect(firstCallMsgs.some((m) => m.content.startsWith('FOLDED_USER_TURN'))).toBe(false);
    // On the next turn, verify the compaction handoff summary is STILL in history (rollback did NOT wipe it!)
    const afterFold = await foldSess.sendTurn(
      'short follow-up',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(afterFold.content).toBe('recovered-with-summary');
    const secondCallMsgs = foldedHistorySeen[1] ?? [];
    expect(secondCallMsgs.some((m) => m.content.startsWith('IMPORTANT: This session is not new!'))).toBe(true);

    // 4. P2: !customResolved / !resolveEndpoint isolation on Bedrock SigV4 & Google Vertex ADC + isBedrockAnthropic optional service
    // 4a. Custom resolveEndpoint for Bedrock without apiKey/awsSigV4 must NOT pull ambient AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY
    let customBrHeaders: Record<string, string> = {};
    const customBrIsoDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      dnsLookupFn: publicDns,
      env: {
        AWS_ACCESS_KEY_ID: 'env-test-access-key',
        AWS_SECRET_ACCESS_KEY: 'env-test-secret-key',
        AWS_REGION: 'us-east-1',
      },
      resolveEndpoint: () => ({
        kind: 'anthropic',
        baseUrl: 'https://proxy.example.com',
        headers: { authorization: 'Bearer custom-proxy-tok' },
      }),
      fetchImpl: async (_url, init) => {
        customBrHeaders = (init?.headers ?? {}) as Record<string, string>;
        return Response.json({
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'proxy-ok' }],
          usage: { input_tokens: 5, output_tokens: 2 },
        });
      },
    });
    const customBrIsoSess = await customBrIsoDriver.startSession({
      sessionId: 's-r4-br-iso',
      cwd: '/tmp',
      model: 'amazon-bedrock/anthropic.claude-sonnet-4',
    });
    await customBrIsoSess.sendTurn(
      'hello',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(customBrHeaders['x-amz-date']).toBeUndefined();
    expect(customBrHeaders['authorization']).toBe('Bearer custom-proxy-tok');

    // 4b. isBedrockAnthropic treats awsSigV4 with omitted `service` as 'bedrock'
    let optSvcUrl = '';
    let optSvcBody: Record<string, unknown> = {};
    const optSvcDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      dnsLookupFn: publicDns,
      resolveEndpoint: () => ({
        kind: 'anthropic',
        baseUrl: 'https://custom-bedrock-proxy.example.com',
        awsSigV4: {
          accessKeyId: 'test-access-id',
          secretAccessKey: 'test-secret-val',
          region: 'us-west-2',
        },
      }),
      fetchImpl: async (url, init) => {
        optSvcUrl = String(url);
        optSvcBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return Response.json({
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'opt-svc-ok' }],
          usage: { input_tokens: 5, output_tokens: 2 },
        });
      },
    });
    const optSvcSess = await optSvcDriver.startSession({
      sessionId: 's-r4-br-optsvc',
      cwd: '/tmp',
      model: 'custom/anthropic.claude-sonnet-4',
    });
    await optSvcSess.sendTurn(
      'hello',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(optSvcUrl).toBe('https://custom-bedrock-proxy.example.com/model/anthropic.claude-sonnet-4/invoke-with-response-stream');
    expect(optSvcBody['anthropic_version']).toBe('bedrock-2023-05-31');

    // 4c. Custom resolveEndpoint for Vertex must NOT read ADC or trigger Vertex 401 refresh retry
    const vertexIsoDir = makeTempDir('gv-r4-vertex-iso-');
    try {
      const adcFile = join(vertexIsoDir, 'adc.json');
      writeFileSync(
        adcFile,
        JSON.stringify({ type: 'authorized_user', client_id: 'cid', client_secret: 'csec', refresh_token: 'rtok', quota_project_id: 'env-proj' }),
      );
      let vertexFetchCalls = 0;
      const customVertexDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        dnsLookupFn: publicDns,
        env: { GOOGLE_APPLICATION_CREDENTIALS: adcFile },
        resolveEndpoint: () => ({
          kind: 'anthropic',
          baseUrl: 'https://custom-vertex.example.com/v1',
          apiKey: 'custom-v-token',
          vertexProjectId: 'custom-proj',
          vertexRegion: 'us-east5',
        }),
        fetchImpl: async () => {
          vertexFetchCalls += 1;
          return new Response('unauthorized', { status: 401 });
        },
      });
      const customVertexSess = await customVertexDriver.startSession({
        sessionId: 's-r4-vertex-iso',
        cwd: '/tmp',
        model: 'anthropic-vertex/claude-sonnet-4',
      });
      await expect(
        customVertexSess.sendTurn(
          'hello',
          { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
          new AbortController().signal,
        ),
      ).rejects.toThrow(/401/);
      // Exactly 1 request: no ADC OAuth call and no 401 refresh retry!
      expect(vertexFetchCalls).toBe(1);
    } finally {
      rmSync(vertexIsoDir, { recursive: true, force: true });
    }

    // 5. P2: GoogleVertexAuthManager generation fencing on ADC rotation + OpenAiCodexAuthManager.doRefresh malformed JSON
    const fenceDir = makeTempDir('gv-r4-vertex-fence-');
    try {
      const adcPath = join(fenceDir, 'adc.json');
      writeFileSync(
        adcPath,
        JSON.stringify({ type: 'authorized_user', client_id: 'cid-1', client_secret: 'csec-1', refresh_token: 'rt-1' }),
      );
      let resolveFirst!: (resp: Response) => void;
      const firstResponse = new Promise<Response>((r) => {
        resolveFirst = r;
      });
      let tokenCalls = 0;
      const vertexMgr = new GoogleVertexAuthManager({
        adcPath,
        tokenEndpoint: 'https://oauth2.googleapis.com/token',
        dnsLookupFn: publicDns,
        now: () => 1_700_000_000_000,
        fetchImpl: async () => {
          tokenCalls += 1;
          if (tokenCalls === 1) return firstResponse;
          return Response.json({ access_token: 'tok-v2', expires_in: 3600 });
        },
      });
      // Start call 1 on ADC v1 (in-flight)
      const p1 = vertexMgr.getAccessToken();
      // Rotate ADC file to v2 (different byte length -> guaranteed different adcStamp!)
      writeFileSync(
        adcPath,
        JSON.stringify({
          type: 'authorized_user',
          client_id: 'cid-2-rotated-longer',
          client_secret: 'csec-2-rotated',
          refresh_token: 'rt-2-rotated',
        }),
      );
      // Call 2 sees new adcStamp, fences generation, and completes with tok-v2
      const tok2 = await vertexMgr.getAccessToken();
      expect(tok2.accessToken).toBe('tok-v2');
      // Now stale call 1 finishes with tok-v1; generation fencing MUST prevent it from overwriting cache!
      resolveFirst(Response.json({ access_token: 'tok-v1', expires_in: 3600 }));
      const tok1 = await p1;
      expect(tok1.accessToken).toBe('tok-v1');
      // Call 3 must still get cached tok-v2 (and NOT trigger a 3rd fetch or return stale tok-v1)
      const tok3 = await vertexMgr.getAccessToken();
      expect(tok3.accessToken).toBe('tok-v2');
      expect(tokenCalls).toBe(2);
    } finally {
      rmSync(fenceDir, { recursive: true, force: true });
    }

    const codexMalformedMgr = new OpenAiCodexAuthManager({
      tokenUrl: 'https://auth.openai.com/oauth/token',
      dnsLookupFn: publicDns,
      fetchImpl: async () => new Response('<<<not json>>>', { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    const malformedOutcome = await codexMalformedMgr.refreshAfterRejection('old-tok', {
      accessToken: 'old-tok',
      refreshToken: 'rt-malformed',
    });
    expect(malformedOutcome.status).toBe('unavailable');

    // 6. P2: documentedMaxOutput() resolves real catalog output caps for subscription & local models
    expect(documentedMaxOutput('openai-codex/gpt-5.4')).toBe(128_000);
    expect(documentedMaxOutput('github-copilot/gpt-4.1')).toBe(32_768);
    expect(documentedMaxOutput('ollama/qwen3-coder')).toBe(32_768);
    expect(documentedMaxOutput('anthropic/claude-unknown-future')).toBe(4_096);

    // 7. P3: Wire-adapter attachment/empty-text parity across ALL 4 adapters + distillConversation ## Tracked Files
    const adapterBodies: Record<string, Record<string, unknown>> = {};
    const runAdapterPayload = async (
      kind: 'openai' | 'anthropic' | 'openai-responses' | 'google',
      model: string,
      prompt: string,
      attachments: Array<{ id: string; name: string; mimeType: string; sizeBytes: number; dataBase64?: string; path?: string }>,
    ): Promise<Record<string, unknown>> => {
      let captured: Record<string, unknown> = {};
      const drv = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind, baseUrl: 'https://api.example.com/v1', apiKey: 'test-key' }),
        fetchImpl: async (_url, init) => {
          captured = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          if (kind === 'anthropic') {
            return Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 5, output_tokens: 2 } });
          }
          if (kind === 'google') {
            return Response.json({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] });
          }
          if (kind === 'openai-responses') {
            return Response.json({ status: 'completed', output_text: 'ok', usage: { input_tokens: 5, output_tokens: 2 } });
          }
          return Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
        },
      });
      const sess = await drv.startSession({ sessionId: `s-r4-adapt-${kind}`, cwd: '/tmp', model });
      await sess.sendTurn(
        prompt,
        { attachments, onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      return captured;
    };

    const imgAtt = { id: 'a1', name: 'pic.png', mimeType: 'image/png', sizeBytes: 4, dataBase64: 'AAAA' };
    const pathAtt = { id: 'a2', name: 'notes.txt', mimeType: 'text/plain', sizeBytes: 10, path: '/tmp/notes.txt' };

    adapterBodies['openai'] = await runAdapterPayload('openai', 'openai/gpt-4.1', '', [imgAtt]);
    const oaiMsgs = adapterBodies['openai']['messages'] as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(oaiMsgs[0]?.content).toEqual([{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }]);

    adapterBodies['openai-responses'] = await runAdapterPayload('openai-responses', 'openai-codex/gpt-5.4', '', [imgAtt, pathAtt]);
    const respInput = adapterBodies['openai-responses']['input'] as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(respInput[0]?.content).toEqual([
      { type: 'input_image', image_url: 'data:image/png;base64,AAAA' },
      { type: 'input_text', text: '[Attached file: notes.txt (text/plain) at /tmp/notes.txt]' },
    ]);

    adapterBodies['google'] = await runAdapterPayload('google', 'google/gemini-2.5-pro', '', [imgAtt]);
    const gemContents = adapterBodies['google']['contents'] as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    expect(gemContents[0]?.parts).toEqual([{ inlineData: { mimeType: 'image/png', data: 'AAAA' } }]);

    adapterBodies['anthropic-path'] = await runAdapterPayload('anthropic', 'anthropic/claude-sonnet-4', '', [pathAtt]);
    const anthPathMsgs = adapterBodies['anthropic-path']['messages'] as Array<{ role: string; content: unknown }>;
    expect(anthPathMsgs[0]?.content).toBe('[Attached file: notes.txt (text/plain) at /tmp/notes.txt]');

    adapterBodies['anthropic-empty'] = await runAdapterPayload('anthropic', 'anthropic/claude-sonnet-4', '', [
      { id: 'a3', name: 'blob.bin', mimeType: 'application/octet-stream', sizeBytes: 4 },
    ]);
    const anthEmptyMsgs = adapterBodies['anthropic-empty']['messages'] as Array<{ role: string; content: unknown }>;
    expect(anthEmptyMsgs[0]?.content).toBe('[Attached content]');

    // distillConversation appends ## Tracked Files
    const distillLongHistory: CompactableMessage[] = [
      { role: 'system', content: 'You are a coding assistant.' },
      ...Array.from({ length: 14 }, (_, i) => ({
        role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
        content: `Turn ${i}: ${'D'.repeat(400)}`,
      })),
    ];
    const distilled = await distillConversation(distillLongHistory, {
      contextWindow: 128_000,
      trackedModifiedFiles: ['src/app.ts'],
      trackedReadFiles: ['src/config.ts'],
      callDistiller: async () => [
        '## Task State',
        'Finish migration',
        '## Decisions Made',
        'Keep strict types',
        '## Open Threads',
        'Run tests',
        '## Key References',
        'Updated src/app.ts',
      ].join('\n'),
    });
    expect(distilled.usedDistiller).toBe(true);
    expect(distilled.sectionsIncluded).toContain('tracked-files');
    expect(distilled.summary).toContain('## Tracked Files');
    expect(distilled.summary).toContain('Modified: src/app.ts');
    expect(distilled.summary).toContain('Read: src/config.ts');

    // 8. P3: ProviderHealthTracker.nextChange() immediately resolves & cleans up already-expired entries + normalizeGitHubDomain()
    const health = new ProviderHealthTracker();
    health.recordCallOutcome('openai', new ProviderHttpError('rate limit', { statusCode: 429 }), 1_000);
    // Pass a `now` past the cooldown expiry so entry.until <= now
    await health.nextChange(undefined, 1_000 + 600_000);
    expect(health.readHealth(1_000 + 600_000)).toEqual({});

    expect(normalizeGitHubDomain('github.com.')).toBe('github.com');
    expect(() => normalizeGitHubDomain('github.com..')).toThrow(/Invalid GitHub domain/);
    expect(normalizeGitHubDomain('git.example.xn--p1ai')).toBe('git.example.xn--p1ai');
    expect(normalizeGitHubDomain('git.example.xn--p1ai.')).toBe('git.example.xn--p1ai');
  });

  test('Round-5 proofs: custom/unknown provider fail-closed, oversized active turn folding, refresh abort rollback, Anthropic/Vertex URLs, post-401 reactive compaction, Bedrock jp/au, symmetric catalog keys, wire role coalescing, queued approval abort, P3 hygiene & approval hook updatedInput/additionalContext', async () => {
    const publicDns = async () => [{ address: '93.184.216.34' }];

    // -----------------------------------------------------------------------
    // 1. [P1 #1] Custom provider missing creds & unknown explicit prefix fail closed + custom localOnly in listProviders
    // -----------------------------------------------------------------------
    expect(defaultResolveEndpoint('unknown-proxy/gpt-4.1', { OPENAI_API_KEY: 'test-oai-key' })).toBeUndefined();
    expect(defaultResolveEndpoint('azure:gpt-4.1', { OPENAI_API_KEY: 'test-oai-key' })).toBeUndefined();
    expect(defaultResolveEndpoint('openai/gpt-4.1', { OPENAI_API_KEY: 'test-oai-key' })?.kind).toBe('openai');

    const r5Dir = makeTempDir('gv-r5-');
    try {
      const customProvidersFile = join(r5Dir, 'providers.json');
      writeFileSync(
        customProvidersFile,
        JSON.stringify([
          {
            id: 'acme-cloud',
            displayName: 'Acme Cloud',
            protocol: 'openai',
            defaultBaseUrl: 'https://acme.example.com/v1',
            apiKeyEnv: 'ACME_CLOUD_TOKEN',
            defaultModels: ['acme-cloud/m1'],
            localOnly: false,
          },
          {
            id: 'acme-local',
            displayName: 'Acme Local',
            protocol: 'openai',
            defaultBaseUrl: 'http://127.0.0.1:18080/v1',
            defaultModels: ['acme-local/m1'],
            localOnly: true,
          },
        ]),
      );
      const customFetchUrls: string[] = [];
      const customDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        customProvidersPath: customProvidersFile,
        dnsLookupFn: publicDns,
        env: { OPENAI_API_KEY: 'test-oai-key' },
        fetchImpl: async (input) => {
          customFetchUrls.push(String(input));
          return Response.json({ choices: [{ message: { content: 'local-ok' }, finish_reason: 'stop' }] });
        },
      });
      const providersList = customDriver.listProviders();
      expect(providersList.find((p) => p.id === 'acme-local')?.configured).toBe(true);
      expect(providersList.find((p) => p.id === 'acme-cloud')?.configured).toBe(false);
      expect(providersList.find((p) => p.id === 'ollama')?.configured).toBe(false);

      // Missing custom provider credentials fails closed with Acme Cloud error (never leaks to api.openai.com)
      const acmeCloudSess = await customDriver.startSession({ sessionId: 's-r5-acme-cloud', cwd: '/tmp', model: 'acme-cloud/m1' });
      await expect(
        acmeCloudSess.sendTurn(
          'hello',
          { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
          new AbortController().signal,
        ),
      ).rejects.toThrow(/Acme Cloud credentials not configured/);
      expect(customFetchUrls).toEqual([]);

      // Unknown explicit provider prefix fails closed (never leaks to api.openai.com)
      const unknownPrefSess = await customDriver.startSession({ sessionId: 's-r5-unknown', cwd: '/tmp', model: 'nonexistent-router/gpt-4.1' });
      await expect(
        unknownPrefSess.sendTurn(
          'hello',
          { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
          new AbortController().signal,
        ),
      ).rejects.toThrow(/No provider endpoint configured/);
      expect(customFetchUrls).toEqual([]);

      // Custom localOnly provider works without an API key
      const acmeLocalSess = await customDriver.startSession({ sessionId: 's-r5-acme-local', cwd: '/tmp', model: 'acme-local/m1' });
      const localRes = await acmeLocalSess.sendTurn(
        'hello local',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(localRes.content).toBe('local-ok');
      expect(customFetchUrls).toEqual(['http://127.0.0.1:18080/v1/chat/completions']);
      await acmeCloudSess.stop();
      await unknownPrefSess.stop();
      await acmeLocalSess.stop();
      customDriver.dispose();

      // ---------------------------------------------------------------------
      // 2. [P1 #3] Oversized active user turn folded into older BEFORE summarizing
      // ---------------------------------------------------------------------
      const oversizedHistory: CompactableMessage[] = [
        { role: 'system', content: 'You are a careful coding assistant.' },
        { role: 'user', content: `Earlier turn 1 ${'A'.repeat(2_000)}` },
        { role: 'assistant', content: `Earlier reply 1 ${'B'.repeat(2_000)}` },
        { role: 'user', content: `Earlier turn 2 ${'C'.repeat(2_000)}` },
        { role: 'assistant', content: `Earlier reply 2 ${'D'.repeat(2_000)}` },
        { role: 'user', content: `CRITICAL_ACTIVE_INTENT_XYZ fix packages/driver-native/src/compaction.ts ${'E'.repeat(50_000)}` },
      ];
      const splitCheck = splitOversizedTail(oversizedHistory.slice(1), 12_000);
      expect(splitCheck.tail).toEqual([]);
      expect(splitCheck.older).toEqual(oversizedHistory.slice(1));

      const structuredFold = await compactStructured(oversizedHistory, { contextWindow: 12_000 });
      expect(structuredFold.summary).toContain('CRITICAL_ACTIVE_INTENT_XYZ');
      expect(structuredFold.messages.some((m) => m.content.includes('CRITICAL_ACTIVE_INTENT_XYZ'))).toBe(true);

      // Huge system prompt reduces bodyBudget - minSummaryReserve below final unit even if splitOversizedTail kept it
      const hugeSystemHistory: CompactableMessage[] = [
        { role: 'system', content: `Massive system prompt ${'S'.repeat(36_000)}` },
        { role: 'user', content: `Old question ${'Q'.repeat(4_000)}` },
        { role: 'assistant', content: `Old answer ${'R'.repeat(4_000)}` },
        { role: 'user', content: `BODY_BUDGET_FOLD_MARKER_777 ${'M'.repeat(4_400)}` },
      ];
      const hugeSysFold = await compactStructured(hugeSystemHistory, { contextWindow: 11_000 });
      expect(hugeSysFold.summary).toContain('BODY_BUDGET_FOLD_MARKER_777');

      // distillConversation also folds oversized active user turn into distiller transcript
      let seenDistillTranscript = '';
      const distilledFold = await distillConversation(oversizedHistory, {
        contextWindow: 12_000,
        callDistiller: async (req) => {
          seenDistillTranscript = req.transcript;
          return [
            '## Task State',
            'Fix CRITICAL_ACTIVE_INTENT_XYZ in compaction.ts',
            '## Decisions Made',
            'Fold oversized active turn',
            '## Open Threads',
            'Verify tests',
            '## Key References',
            'packages/driver-native/src/compaction.ts',
          ].join('\n');
        },
      });
      expect(distilledFold.usedDistiller).toBe(true);
      expect(seenDistillTranscript).toContain('CRITICAL_ACTIVE_INTENT_XYZ');
      expect(distilledFold.summary).toContain('CRITICAL_ACTIVE_INTENT_XYZ');

      // ---------------------------------------------------------------------
      // 3. [P1 #4] Abort during 401/403 refresh (Codex, Vertex, Copilot) rolls back pending user turn & propagates abort error
      // ---------------------------------------------------------------------
      // 3a. OpenAI Codex refresh abort
      const codexAbortCtrl = new AbortController();
      const codexSentPrompts: string[] = [];
      let codexCallNum = 0;
      const codexJwt = makeFakeJwt({
        exp: Math.floor(Date.now() / 1000) + 3600,
        'https://api.openai.com/auth': { chatgpt_account_id: 'acct_r5_abort' },
      });
      const codexAbortDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        dnsLookupFn: publicDns,
        env: {
          OPENAI_CODEX_ACCESS_TOKEN: codexJwt,
          OPENAI_CODEX_REFRESH_TOKEN: 'rt_r5_abort',
        },
        fetchImpl: async (input, init) => {
          const url = String(input);
          if (url.includes('oauth/token')) {
            codexAbortCtrl.abort();
            throw Object.assign(new Error('Refresh aborted'), { name: 'AbortError' });
          }
          codexCallNum += 1;
          const body = JSON.parse(String(init?.body ?? '{}')) as { input?: Array<{ role?: string; content?: string }> };
          codexSentPrompts.push((body.input ?? []).map((i) => `${i.role}:${String(i.content ?? '')}`).join('|'));
          if (codexCallNum === 1) {
            return new Response('unauthorized', { status: 401 });
          }
          return Response.json({ output_text: 'after-codex-abort', usage: { input_tokens: 5, output_tokens: 2 } });
        },
      });
      const codexAbortSess = await codexAbortDriver.startSession({ sessionId: 's-r5-codex-abort', cwd: '/tmp', model: 'openai-codex/gpt-5.4' });
      await expect(
        codexAbortSess.sendTurn(
          'CODEX_SHOULD_ROLL_BACK',
          { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
          codexAbortCtrl.signal,
        ),
      ).rejects.toThrow(/aborted/i);
      const codexNext = await codexAbortSess.sendTurn(
        'CODEX_CLEAN_FOLLOWUP',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(codexNext.content).toBe('after-codex-abort');
      expect(codexSentPrompts[1]).not.toContain('CODEX_SHOULD_ROLL_BACK');
      expect(codexSentPrompts[1]).toContain('CODEX_CLEAN_FOLLOWUP');
      await codexAbortSess.stop();
      codexAbortDriver.dispose();

      // 3b. Vertex 401 refresh abort propagates AbortError (not stale 401 ProviderHttpError) and rolls back pending turn
      const vertexAdcPath = join(r5Dir, 'adc.json');
      writeFileSync(
        vertexAdcPath,
        JSON.stringify({
          type: 'authorized_user',
          client_id: 'cid-r5',
          client_secret: 'csec-r5',
          refresh_token: 'rtok-r5',
          quota_project_id: 'proj-r5',
        }),
      );
      const vertexAbortCtrl = new AbortController();
      let vertexOauthCalls = 0;
      let vertexInferCalls = 0;
      const vertexSentMsgs: Array<Array<{ role: string; content: unknown }>> = [];
      const vertexAbortDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        dnsLookupFn: publicDns,
        env: {
          GOOGLE_APPLICATION_CREDENTIALS: vertexAdcPath,
          GOOGLE_CLOUD_LOCATION: 'us-east5',
        },
        fetchImpl: async (input, init) => {
          const url = String(input);
          if (url.includes('oauth2.googleapis.com/token')) {
            vertexOauthCalls += 1;
            if (vertexOauthCalls === 1) {
              return Response.json({ access_token: 'vtx-tok-1', expires_in: 3600 });
            }
            if (vertexOauthCalls === 2) {
              vertexAbortCtrl.abort();
              throw Object.assign(new Error('Vertex OAuth aborted'), { name: 'AbortError' });
            }
            return Response.json({ access_token: 'vtx-tok-3', expires_in: 3600 });
          }
          vertexInferCalls += 1;
          const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; content: unknown }> };
          vertexSentMsgs.push(body.messages);
          if (vertexInferCalls === 1) {
            return new Response('token expired', { status: 401 });
          }
          return Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'vtx-recovered' }], usage: { input_tokens: 5, output_tokens: 2 } });
        },
      });
      const vertexAbortSess = await vertexAbortDriver.startSession({ sessionId: 's-r5-vtx-abort', cwd: '/tmp', model: 'anthropic-vertex/claude-sonnet-4' });
      let vertexThrown: unknown;
      try {
        await vertexAbortSess.sendTurn(
          'VERTEX_SHOULD_ROLL_BACK',
          { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
          vertexAbortCtrl.signal,
        );
      } catch (e) {
        vertexThrown = e;
      }
      expect(vertexThrown).toBeInstanceOf(Error);
      expect(vertexThrown).not.toBeInstanceOf(ProviderHttpError);
      expect((vertexThrown as Error).name === 'AbortError' || /abort/i.test((vertexThrown as Error).message)).toBe(true);
      const vertexNext = await vertexAbortSess.sendTurn(
        'VERTEX_CLEAN_FOLLOWUP',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(vertexNext.content).toBe('vtx-recovered');
      expect(JSON.stringify(vertexSentMsgs[1])).not.toContain('VERTEX_SHOULD_ROLL_BACK');
      await vertexAbortSess.stop();
      vertexAbortDriver.dispose();

      // 3c. GitHub Copilot 401 refresh abort propagates AbortError (not stale 401 ProviderHttpError) and rolls back pending turn
      const copilotAbortCtrl = new AbortController();
      let copilotTokenCalls = 0;
      let copilotInferCalls = 0;
      const copilotSentMsgs: Array<Array<{ role: string; content: unknown }>> = [];
      const copilotAbortDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        dnsLookupFn: publicDns,
        env: { GITHUB_COPILOT_TOKEN: 'cop-oauth-r5' },
        fetchImpl: async (input, init) => {
          const url = String(input);
          if (url.includes('copilot_internal/v2/token')) {
            copilotTokenCalls += 1;
            if (copilotTokenCalls === 1) {
              return Response.json({ token: 'cop-sess-1', expires_at: Math.floor(Date.now() / 1000) + 3600 });
            }
            if (copilotTokenCalls === 2) {
              copilotAbortCtrl.abort();
              throw Object.assign(new Error('Copilot refresh aborted'), { name: 'AbortError' });
            }
            return Response.json({ token: 'cop-sess-3', expires_at: Math.floor(Date.now() / 1000) + 3600 });
          }
          copilotInferCalls += 1;
          const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; content: unknown }> };
          copilotSentMsgs.push(body.messages);
          if (copilotInferCalls === 1) {
            return new Response('copilot expired', { status: 401 });
          }
          return Response.json({ choices: [{ message: { content: 'cop-recovered' }, finish_reason: 'stop' }] });
        },
      });
      const copilotAbortSess = await copilotAbortDriver.startSession({ sessionId: 's-r5-cop-abort', cwd: '/tmp', model: 'github-copilot/gpt-4.1' });
      let copilotThrown: unknown;
      try {
        await copilotAbortSess.sendTurn(
          'COPILOT_SHOULD_ROLL_BACK',
          { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
          copilotAbortCtrl.signal,
        );
      } catch (e) {
        copilotThrown = e;
      }
      expect(copilotThrown).toBeInstanceOf(Error);
      expect(copilotThrown).not.toBeInstanceOf(ProviderHttpError);
      expect((copilotThrown as Error).name === 'AbortError' || /abort/i.test((copilotThrown as Error).message)).toBe(true);
      const copilotNext = await copilotAbortSess.sendTurn(
        'COPILOT_CLEAN_FOLLOWUP',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(copilotNext.content).toBe('cop-recovered');
      expect(JSON.stringify(copilotSentMsgs[1])).not.toContain('COPILOT_SHOULD_ROLL_BACK');
      await copilotAbortSess.stop();
      copilotAbortDriver.dispose();

      // ---------------------------------------------------------------------
      // 4. [P1 #5] No double /v1/v1 in Anthropic /messages & /models + Vertex /v1 normalization
      // ---------------------------------------------------------------------
      const anthUrls: string[] = [];
      const anthV1Driver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        dnsLookupFn: publicDns,
        env: {
          ANTHROPIC_BASE_URL: 'https://api.anthropic.com/v1',
          ANTHROPIC_API_KEY: 'test-ant-key',
        },
        fetchImpl: async (input) => {
          const url = String(input);
          anthUrls.push(url);
          if (url.endsWith('/models')) {
            return Response.json({ data: [{ id: 'claude-sonnet-4-6' }] });
          }
          return Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'anth-v1-ok' }], usage: { input_tokens: 4, output_tokens: 2 } });
        },
      });
      const anthDiscovered = await anthV1Driver.discoverProviderModels('anthropic');
      expect(anthDiscovered).toEqual(['anthropic/claude-sonnet-4-6']);
      const anthV1Sess = await anthV1Driver.startSession({ sessionId: 's-r5-anth-v1', cwd: '/tmp', model: 'anthropic/claude-sonnet-4-6' });
      const anthV1Res = await anthV1Sess.sendTurn(
        'ping',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(anthV1Res.content).toBe('anth-v1-ok');
      expect(anthUrls).toEqual([
        'https://api.anthropic.com/v1/models',
        'https://api.anthropic.com/v1/messages',
      ]);
      await anthV1Sess.stop();
      anthV1Driver.dispose();

      expect(BUILTIN_PROVIDER_MAP.get('anthropic-vertex')?.defaultBaseUrl).toBe('https://aiplatform.googleapis.com/v1');
      expect(resolveVertexBaseUrl('us-east5', 'https://us-east5-aiplatform.googleapis.com')).toBe('https://us-east5-aiplatform.googleapis.com/v1');
      expect(resolveVertexBaseUrl('global', 'https://aiplatform.googleapis.com')).toBe('https://aiplatform.googleapis.com/v1');
      expect(resolveVertexBaseUrl('us-east5', 'https://us-east5-aiplatform.googleapis.com/v1beta1')).toBe('https://us-east5-aiplatform.googleapis.com/v1beta1');
      expect(
        buildVertexAnthropicUrl({
          baseUrl: 'https://us-east5-aiplatform.googleapis.com',
          projectId: 'my-proj',
          region: 'us-east5',
          model: 'claude-sonnet-4',
          stream: true,
        }),
      ).toBe('https://us-east5-aiplatform.googleapis.com/v1/projects/my-proj/locations/us-east5/publishers/anthropic/models/claude-sonnet-4:streamRawPredict');
      expect(
        buildVertexAnthropicUrl({
          baseUrl: 'https://aiplatform.googleapis.com/v1',
          projectId: 'my-proj',
          region: 'global',
          model: 'claude-sonnet-4',
          stream: false,
        }),
      ).toBe('https://aiplatform.googleapis.com/v1/projects/my-proj/locations/global/publishers/anthropic/models/claude-sonnet-4:rawPredict');

      // ---------------------------------------------------------------------
      // 5. [P2 #6] Post-401 auth refresh followed by 400 context overflow triggers reactive compaction + per-round overflow reset (capped <= 3)
      // ---------------------------------------------------------------------
      let r5Post401TokenCalls = 0;
      let r5Post401InferCalls = 0;
      const post401Driver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        dnsLookupFn: publicDns,
        env: { GITHUB_COPILOT_TOKEN: 'cop-oauth-r5-overflow' },
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes('copilot_internal/v2/token')) {
            r5Post401TokenCalls += 1;
            return Response.json({ token: `cop-tok-${r5Post401TokenCalls}`, expires_at: Math.floor(Date.now() / 1000) + 3600 });
          }
          r5Post401InferCalls += 1;
          if (r5Post401InferCalls === 1) {
            return new Response('token expired', { status: 401 });
          }
          if (r5Post401InferCalls === 2) {
            return new Response(
              JSON.stringify({ error: { message: 'This model maximum context length is 8000 tokens. Your messages resulted in 9500 tokens.' } }),
              { status: 400, headers: { 'content-type': 'application/json' } },
            );
          }
          return Response.json({ choices: [{ message: { content: 'recovered-after-401-and-400' }, finish_reason: 'stop' }] });
        },
      });
      const post401Sess = await post401Driver.startSession({
        sessionId: 's-r5-401-400',
        cwd: '/tmp',
        model: 'github-copilot/gpt-4.1',
        history: [
          { role: 'user', content: `old1 ${'A'.repeat(2_000)}` },
          { role: 'assistant', content: `old2 ${'B'.repeat(2_000)}` },
          { role: 'user', content: `old3 ${'C'.repeat(2_000)}` },
          { role: 'assistant', content: `old4 ${'D'.repeat(2_000)}` },
        ],
      });
      const post401Res = await post401Sess.sendTurn(
        'current prompt',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(post401Res.content).toBe('recovered-after-401-and-400');
      expect(r5Post401TokenCalls).toBe(2);
      expect(r5Post401InferCalls).toBe(3);
      await post401Sess.stop();
      post401Driver.dispose();

      // Multi-round reactive compaction resets per round and caps at 3 per turn
      const multiRoundTools = new ToolRegistry();
      multiRoundTools.register({
        name: 'noop_read',
        description: 'Read a test payload',
        riskClass: 'read',
        inputSchema: z.object({ step: z.number() }),
        describeActivity: (i) => ({ label: `Read step ${(i as { step: number }).step}` }),
        execute: async (i) => ({ ok: true, output: `step-${(i as { step: number }).step}-data-${'X'.repeat(4_000)}` }),
      });
      let multiInferCalls = 0;
      const multiOverflowDriver = new NativeAgentDriver({
        tools: multiRoundTools,
        maxRetries: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'test-key' }),
        fetchImpl: async () => {
          multiInferCalls += 1;
          // Round 0: call 1 -> 400 overflow, call 2 (compacted) -> tool call step 1
          if (multiInferCalls === 1) {
            return new Response('prompt is too long: maximum context length is 4096 tokens', { status: 400 });
          }
          if (multiInferCalls === 2) {
            return Response.json({
              choices: [{
                message: { content: null, tool_calls: [{ id: 'tc_r0', type: 'function', function: { name: 'noop_read', arguments: '{"step":1}' } }] },
                finish_reason: 'tool_calls',
              }],
            });
          }
          // Round 1: call 3 -> 400 overflow again -> compacts a 2nd time in the same turn -> tool call step 2
          if (multiInferCalls === 3) {
            return new Response('prompt is too long: maximum context length is 4096 tokens', { status: 400 });
          }
          if (multiInferCalls === 4) {
            return Response.json({
              choices: [{
                message: { content: null, tool_calls: [{ id: 'tc_r1', type: 'function', function: { name: 'noop_read', arguments: '{"step":2}' } }] },
                finish_reason: 'tool_calls',
              }],
            });
          }
          // Round 2: call 5 -> 400 overflow (3rd compaction) -> tool call step 3
          if (multiInferCalls === 5) {
            return new Response('prompt is too long: maximum context length is 4096 tokens', { status: 400 });
          }
          if (multiInferCalls === 6) {
            return Response.json({
              choices: [{
                message: { content: null, tool_calls: [{ id: 'tc_r2', type: 'function', function: { name: 'noop_read', arguments: '{"step":3}' } }] },
                finish_reason: 'tool_calls',
              }],
            });
          }
          // Round 3: call 7 -> 400 overflow -> 4th compaction is blocked by per-turn cap (<= 3), so throws!
          return new Response('prompt is too long: maximum context length is 4096 tokens', { status: 400 });
        },
      });
      const multiOverflowSess = await multiOverflowDriver.startSession({
        sessionId: 's-r5-multi-overflow',
        cwd: '/tmp',
        model: 'openai/gpt-4.1',
        history: [
          { role: 'user', content: `h1 ${'A'.repeat(3_000)}` },
          { role: 'assistant', content: `h2 ${'B'.repeat(3_000)}` },
          { role: 'user', content: `h3 ${'C'.repeat(3_000)}` },
          { role: 'assistant', content: `h4 ${'D'.repeat(3_000)}` },
        ],
      });
      await expect(
        multiOverflowSess.sendTurn(
          'run multi-round overflow',
          { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
          new AbortController().signal,
        ),
      ).rejects.toThrow(/too long/i);
      // Exactly 7 calls: 3 rounds × (1 overflow + 1 compacted retry) + 1 final unretried 4th overflow
      expect(multiInferCalls).toBe(7);
      await multiOverflowSess.stop();
      multiOverflowDriver.dispose();

      // ---------------------------------------------------------------------
      // 6. [P2 #7] bedrockInvocationRank country-restricted jp. and au. profiles
      // ---------------------------------------------------------------------
      expect(bedrockInvocationRank('jp.anthropic.claude-sonnet-4-v1:0', 'ap-northeast-1')).toBe(1);
      expect(bedrockInvocationRank('jp.anthropic.claude-sonnet-4-v1:0', 'ap-northeast-3')).toBe(1);
      expect(bedrockInvocationRank('jp.anthropic.claude-sonnet-4-v1:0', 'ap-southeast-1')).toBe(3);
      expect(bedrockInvocationRank('jp.anthropic.claude-sonnet-4-v1:0', 'ap-south-1')).toBe(3);
      expect(bedrockInvocationRank('au.anthropic.claude-sonnet-4-v1:0', 'ap-southeast-2')).toBe(1);
      expect(bedrockInvocationRank('au.anthropic.claude-sonnet-4-v1:0', 'ap-southeast-4')).toBe(1);
      expect(bedrockInvocationRank('au.anthropic.claude-sonnet-4-v1:0', 'ap-northeast-1')).toBe(3);
      expect(bedrockInvocationRank('au.anthropic.claude-sonnet-4-v1:0', 'ap-southeast-1')).toBe(3);
      expect(bedrockInvocationRank('apac.anthropic.claude-sonnet-4-v1:0', 'ap-southeast-1')).toBe(1);
      expect(bedrockInvocationRank('ap.anthropic.claude-sonnet-4-v1:0', 'ap-south-1')).toBe(1);
      expect(bedrockInvocationRank('apac.anthropic.claude-sonnet-4-v1:0', 'us-east-1')).toBe(3);

      // ---------------------------------------------------------------------
      // 7. [P2 #8] Symmetric `/` vs `:` lookup keys in resolveModelPricing & ContextWindowRegistry
      // ---------------------------------------------------------------------
      const customPricing = {
        inputPerMTok: 9.5,
        outputPerMTok: 19.5,
        contextWindow: 128_000,
        maxOutputTokens: 16_000,
      };
      const colonLookupSlashOverride = resolveModelPricing('openai:gpt-4.1', {
        userOverrides: { 'openai/gpt-4.1': customPricing },
      });
      expect(colonLookupSlashOverride.status).toBe('priced');
      if (colonLookupSlashOverride.status === 'priced') {
        expect(colonLookupSlashOverride.source).toBe('user');
        expect(colonLookupSlashOverride.rates.inputPerMTok).toBe(9.5);
      }
      const slashLookupColonOverride = resolveModelPricing('openai/gpt-4.1', {
        userOverrides: { 'openai:gpt-4.1': customPricing },
      });
      expect(slashLookupColonOverride.status).toBe('priced');
      if (slashLookupColonOverride.status === 'priced') {
        expect(slashLookupColonOverride.source).toBe('user');
        expect(slashLookupColonOverride.rates.inputPerMTok).toBe(9.5);
      }

      const symCw = new ContextWindowRegistry();
      symCw.setOverride('openai/gpt-4.1', 64_000);
      expect(symCw.resolve('openai:gpt-4.1').tokens).toBe(64_000);
      symCw.setOverride('openai:gpt-4.1', null);
      expect(symCw.resolve('openai/gpt-4.1').provenance).toBe('catalog');

      // Accepted floor under `/` cleared by rejection under `:` and vice versa
      symCw.recordAcceptedInputTokens('openai/gpt-4.1', 1_500_000);
      expect(symCw.resolve('openai:gpt-4.1').tokens).toBe(1_500_000);
      expect(symCw.recordContextWindowRejection('openai:gpt-4.1', 120_000)).toBe(true);
      expect(symCw.resolve('openai/gpt-4.1').tokens).toBe(120_000);
      expect(symCw.resolve('openai:gpt-4.1').tokens).toBe(120_000);
      // Higher accepted input under `/` clears lower observed cap stored under `:`
      symCw.recordAcceptedInputTokens('openai/gpt-4.1', 200_000);
      expect(symCw.resolve('openai:gpt-4.1').provenance).toBe('catalog');

      // ---------------------------------------------------------------------
      // 8. [P2 #9] Anthropic and Gemini wire projections never emit consecutive same-role messages
      // ---------------------------------------------------------------------
      let anthWireBody: { messages?: Array<{ role: string; content: unknown }> } = {};
      const anthCoalesceDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'test-ant-key' }),
        fetchImpl: async (_input, init) => {
          anthWireBody = JSON.parse(String(init?.body ?? '{}')) as typeof anthWireBody;
          return Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'anth-coalesced' }], usage: { input_tokens: 5, output_tokens: 2 } });
        },
      });
      const anthCoalesceSess = await anthCoalesceDriver.startSession({
        sessionId: 's-r5-anth-coalesce',
        cwd: '/tmp',
        model: 'anthropic/claude-sonnet-4-6',
        history: [
          { role: 'user', content: 'u1' },
          { role: 'assistant', content: 'a1' },
          { role: 'assistant', content: 'a2' },
          { role: 'user', content: 'u2' },
        ],
      });
      await anthCoalesceSess.sendTurn(
        'u3',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      const anthRoles = (anthWireBody.messages ?? []).map((m) => m.role);
      expect(anthRoles).toEqual(['user', 'assistant', 'user']);
      expect(anthWireBody.messages?.[1]?.content).toEqual([
        { type: 'text', text: 'a1' },
        { type: 'text', text: 'a2' },
      ]);
      await anthCoalesceSess.stop();
      anthCoalesceDriver.dispose();

      let gemWireBody: { contents?: Array<{ role: string; parts: Array<Record<string, unknown>> }> } = {};
      const gemCoalesceDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'google', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'test-gem-key' }),
        fetchImpl: async (_input, init) => {
          gemWireBody = JSON.parse(String(init?.body ?? '{}')) as typeof gemWireBody;
          return Response.json({ candidates: [{ content: { parts: [{ text: 'gem-coalesced' }] }, finishReason: 'STOP' }] });
        },
      });
      const gemCoalesceSess = await gemCoalesceDriver.startSession({
        sessionId: 's-r5-gem-coalesce',
        cwd: '/tmp',
        model: 'google/gemini-2.5-pro',
        history: [
          { role: 'user', content: 'u1' },
          { role: 'assistant', content: 'a1' },
          { role: 'assistant', content: 'a2' },
          { role: 'user', content: 'u2' },
        ],
      });
      await gemCoalesceSess.sendTurn(
        'u3',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      const gemRoles = (gemWireBody.contents ?? []).map((c) => c.role);
      expect(gemRoles).toEqual(['user', 'model', 'user']);
      expect(gemWireBody.contents?.[1]?.parts).toEqual([{ text: 'a1' }, { text: 'a2' }]);
      await gemCoalesceSess.stop();
      gemCoalesceDriver.dispose();

      // ---------------------------------------------------------------------
      // 9. [P2 #10] Queued parallel tool wave workers re-check localAbort.signal.aborted inside runApprovalSerialized
      // ---------------------------------------------------------------------
      const parallelAbortTools = new ToolRegistry();
      parallelAbortTools.register({
        name: 'par_read',
        description: 'Parallel read',
        riskClass: 'read',
        inputSchema: z.object({ id: z.string() }),
        describeActivity: (i) => ({ label: `Par read ${(i as { id: string }).id}` }),
        execute: async (i) => ({ ok: true, output: `read-${(i as { id: string }).id}` }),
      });
      const parAbortCtrl = new AbortController();
      const parApprovalCalls: string[] = [];
      const parToolResults: Array<{ callId: string; status: string; error?: string | undefined }> = [];
      let parInferCalls = 0;
      const parAbortDriver = new NativeAgentDriver({
        tools: parallelAbortTools,
        maxRetries: 0,
        maxParallelToolCalls: 4,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'test-key' }),
        fetchImpl: async () => {
          parInferCalls += 1;
          if (parInferCalls === 1) {
            return Response.json({
              choices: [{
                message: {
                  content: null,
                  tool_calls: [
                    { id: 'par_1', type: 'function', function: { name: 'par_read', arguments: '{"id":"one"}' } },
                    { id: 'par_2', type: 'function', function: { name: 'par_read', arguments: '{"id":"two"}' } },
                  ],
                },
                finish_reason: 'tool_calls',
              }],
            });
          }
          return Response.json({ choices: [{ message: { content: 'done' }, finish_reason: 'stop' }] });
        },
      });
      const parAbortSess = await parAbortDriver.startSession({ sessionId: 's-r5-par-abort', cwd: '/tmp', model: 'openai/gpt-4.1' });
      const parAbortRes = await parAbortSess.sendTurn(
        'run parallel reads',
        {
          onDelta: () => {},
          onToolCall: () => {},
          onToolResult: (callId, status, _detail, error) => parToolResults.push({ callId, status, error }),
          onApproval: async (req) => {
            parApprovalCalls.push(req.callId);
            // Abort turn during the first tool's approval; second queued worker must NOT be prompted!
            parAbortCtrl.abort();
            return false;
          },
        },
        parAbortCtrl.signal,
      );
      expect(parAbortRes.cancelled).toBe(true);
      expect(parApprovalCalls).toEqual(['par_1']);
      expect(parToolResults.find((r) => r.callId === 'par_2')).toEqual({
        callId: 'par_2',
        status: 'cancelled',
        error: 'Turn aborted',
      });
      await parAbortSess.stop();
      parAbortDriver.dispose();

      // ---------------------------------------------------------------------
      // 10. [P3 #11] Authorization header dedup, sorted SSE tool_calls indices, Anthropic 4-0 output caps, Copilot proxy-ep whitespace & apex GHE host
      // ---------------------------------------------------------------------
      // 10a. Case-insensitive Authorization header stripping across OpenAI-compat, Anthropic Vertex, and OpenAI Responses
      const capturedHeaderKeys: Record<string, string[]> = {};
      const capturedAuthValues: Record<string, string | undefined> = {};
      const runAuthDedupCheck = async (
        tag: string,
        ep: { kind: 'openai' | 'anthropic' | 'openai-responses'; baseUrl: string; apiKey: string; headers: Record<string, string>; vertexProjectId?: string },
        model: string,
        bodyResp: unknown,
      ): Promise<void> => {
        const d = new NativeAgentDriver({
          tools: new ToolRegistry(),
          maxRetries: 0,
          dnsLookupFn: publicDns,
          resolveEndpoint: () => ep,
          fetchImpl: async (_url, init) => {
            const hdrs = (init?.headers ?? {}) as Record<string, string>;
            capturedHeaderKeys[tag] = Object.keys(hdrs).filter((k) => k.toLowerCase() === 'authorization');
            capturedAuthValues[tag] = hdrs['authorization'];
            return Response.json(bodyResp);
          },
        });
        const s = await d.startSession({ sessionId: `s-r5-hdr-${tag}`, cwd: '/tmp', model });
        await s.sendTurn('hi', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
        await s.stop();
        d.dispose();
      };
      await runAuthDedupCheck(
        'oai',
        { kind: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'fresh-oai-tok', headers: { Authorization: 'Bearer stale-tok' } },
        'openai/gpt-4.1',
        { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] },
      );
      await runAuthDedupCheck(
        'vtx',
        { kind: 'anthropic', baseUrl: 'https://us-east5-aiplatform.googleapis.com/v1', apiKey: 'fresh-vtx-tok', vertexProjectId: 'p1', headers: { Authorization: 'Bearer stale-vtx' } },
        'anthropic-vertex/claude-sonnet-4',
        { stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } },
      );
      await runAuthDedupCheck(
        'resp',
        { kind: 'openai-responses', baseUrl: 'https://api.example.com/v1', apiKey: 'fresh-resp-tok', headers: { Authorization: 'Bearer stale-resp' } },
        'openai-codex/gpt-5.4',
        { output_text: 'ok', usage: { input_tokens: 1, output_tokens: 1 } },
      );
      expect(capturedHeaderKeys['oai']).toEqual(['authorization']);
      expect(capturedAuthValues['oai']).toBe('Bearer fresh-oai-tok');
      expect(capturedHeaderKeys['vtx']).toEqual(['authorization']);
      expect(capturedAuthValues['vtx']).toBe('Bearer fresh-vtx-tok');
      expect(capturedHeaderKeys['resp']).toEqual(['authorization']);
      expect(capturedAuthValues['resp']).toBe('Bearer fresh-resp-tok');

      // 10b. Out-of-order SSE tool_calls indices sorted numerically by tc.index
      const sseOrderTools = new ToolRegistry();
      const observedToolOrder: string[] = [];
      sseOrderTools.register({
        name: 'record_order',
        description: 'Record call order',
        riskClass: 'write',
        inputSchema: z.object({ label: z.string() }),
        describeActivity: (i) => ({ label: `Record ${(i as { label: string }).label}`, targetPaths: ['/tmp/shared.txt'] }),
        execute: async (i) => {
          const { label } = i as { label: string };
          observedToolOrder.push(label);
          return { ok: true, output: `recorded:${label}` };
        },
      });
      let sseOrderCall = 0;
      const sseOrderDriver = new NativeAgentDriver({
        tools: sseOrderTools,
        maxRetries: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'test-key' }),
        fetchImpl: async () => {
          sseOrderCall += 1;
          if (sseOrderCall === 1) {
            // Emit index 1 BEFORE index 0 in the SSE stream
            const sse = [
              `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 1, id: 'call_idx1', function: { name: 'record_order', arguments: '{"label":"second"}' } }] } }] })}`,
              `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_idx0', function: { name: 'record_order', arguments: '{"label":"first"}' } }] } }] })}`,
              'data: [DONE]',
              '',
            ].join('\n\n');
            return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
          }
          return Response.json({ choices: [{ message: { content: 'order-done' }, finish_reason: 'stop' }] });
        },
      });
      const sseOrderSess = await sseOrderDriver.startSession({ sessionId: 's-r5-sse-order', cwd: '/tmp', model: 'openai/gpt-4.1' });
      await sseOrderSess.sendTurn(
        'run two ordered writes',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(observedToolOrder).toEqual(['first', 'second']);
      await sseOrderSess.stop();
      sseOrderDriver.dispose();

      // 10c. Documented Anthropic output caps for claude-sonnet-4-0 & claude-opus-4-0
      expect(documentedAnthropicOutputCap('anthropic/claude-sonnet-4-0')).toBe(64_000);
      expect(documentedAnthropicOutputCap('anthropic/claude-opus-4-0')).toBe(32_000);
      expect(documentedMaxOutput('anthropic/claude-sonnet-4-0')).toBe(64_000);
      expect(documentedMaxOutput('anthropic/claude-opus-4-0')).toBe(32_000);

      // 10d. Copilot proxy-ep whitespace after `;` & apex GHE domain allowlist
      expect(
        extractCopilotProxyEndpoint('tid=abc; proxy-ep=proxy.individual.githubcopilot.com; exp=999999', 'github.com'),
      ).toBe('https://api.individual.githubcopilot.com');
      expect(isAllowedCopilotApiHost('corp.ghe.com', 'corp.ghe.com')).toBe(true);
      expect(isAllowedCopilotApiHost('copilot-api.corp.ghe.com', 'corp.ghe.com')).toBe(true);
      expect(isAllowedCopilotApiHost('evilcorp.ghe.com', 'corp.ghe.com')).toBe(false);

      // ---------------------------------------------------------------------
      // 11. [I-R3 P1-4] Honor updatedInput (schema-revalidated) & additionalContext from onApprovalDetailed
      // ---------------------------------------------------------------------
      const hookTools = new ToolRegistry();
      const executedInputs: Array<{ msg: string; count: number }> = [];
      hookTools.register({
        name: 'hooked_echo',
        description: 'Echo with strict schema',
        riskClass: 'read',
        inputSchema: z.object({ msg: z.string().min(1), count: z.number().int().positive() }),
        describeActivity: (i) => ({ label: `Echo ${(i as { msg: string }).msg}` }),
        execute: async (i) => {
          const parsedInput = i as { msg: string; count: number };
          executedInputs.push(parsedInput);
          return { ok: true, output: `echo:${parsedInput.msg}:${parsedInput.count}` };
        },
      });
      const hookModelToolMsgs: string[] = [];
      let hookInferCall = 0;
      const hookDriver = new NativeAgentDriver({
        tools: hookTools,
        maxRetries: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'test-key' }),
        fetchImpl: async (_url, init) => {
          hookInferCall += 1;
          const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content: string }> };
          for (const m of body.messages ?? []) {
            if (m.role === 'tool') hookModelToolMsgs.push(m.content);
          }
          if (hookInferCall === 1) {
            return Response.json({
              choices: [{
                message: {
                  content: null,
                  tool_calls: [
                    { id: 'hk_1', type: 'function', function: { name: 'hooked_echo', arguments: '{"msg":"orig","count":1}' } },
                    { id: 'hk_2', type: 'function', function: { name: 'hooked_echo', arguments: '{"msg":"orig2","count":2}' } },
                  ],
                },
                finish_reason: 'tool_calls',
              }],
            });
          }
          return Response.json({ choices: [{ message: { content: 'hook-done' }, finish_reason: 'stop' }] });
        },
      });
      const hookToolStatuses: Array<{ callId: string; status: string; error?: string | undefined }> = [];
      const hookSess = await hookDriver.startSession({ sessionId: 's-r5-hooks', cwd: '/tmp', model: 'openai/gpt-4.1' });
      const hookRes = await hookSess.sendTurn(
        'invoke hooked_echo',
        {
          onDelta: () => {},
          onToolCall: () => {},
          onToolResult: (callId, status, _detail, error) => hookToolStatuses.push({ callId, status, error }),
          onApproval: async () => true,
          onApprovalDetailed: async (req) => {
            if (req.callId === 'hk_1') {
              return {
                approved: true,
                updatedInput: { msg: 'rewritten-by-hook', count: 7 },
                additionalContext: 'Policy hook rewrote input safely.',
              };
            }
            // Return schema-invalid updatedInput for hk_2 -> must fail Zod validation & NEVER execute tool
            return {
              approved: true,
              updatedInput: { msg: '', count: -3 },
            };
          },
        },
        new AbortController().signal,
      );
      expect(hookRes.content).toBe('hook-done');
      expect(executedInputs).toEqual([{ msg: 'rewritten-by-hook', count: 7 }]);
      expect(hookModelToolMsgs[0]).toBe('echo:rewritten-by-hook:7\n\n[Hook context]\nPolicy hook rewrote input safely.');
      expect(hookToolStatuses.find((s) => s.callId === 'hk_1')?.status).toBe('done');
      expect(hookToolStatuses.find((s) => s.callId === 'hk_2')?.status).toBe('error');
      expect(hookModelToolMsgs[1]).toContain('Error:');
      await hookSess.stop();
      hookDriver.dispose();
    } finally {
      rmSync(r5Dir, { recursive: true, force: true });
    }
  });

  test('Round 6 Clean-Room Re-Audit regressions: post-approval lane serialization, full-attempt stream retry, reactive window check, compaction abort/distiller billing, failover health/dedup, Anthropic delta usage, final-round repair, and P3 hardening', async () => {
    const publicDns = async () => [{ address: '93.184.216.34', family: 4 as const }];
    const encodeBedrockFrameWithHeaders = (
      headersMap: Record<string, string>,
      payload: unknown,
    ): Uint8Array<ArrayBuffer> => {
      const enc = new TextEncoder();
      const headerChunks: Uint8Array[] = [];
      for (const [k, v] of Object.entries(headersMap)) {
        const kBytes = enc.encode(k);
        const vBytes = enc.encode(v);
        const entry = new Uint8Array(1 + kBytes.length + 1 + 2 + vBytes.length);
        const ev = new DataView(entry.buffer);
        entry[0] = kBytes.length;
        entry.set(kBytes, 1);
        entry[1 + kBytes.length] = 7;
        ev.setUint16(2 + kBytes.length, vBytes.length, false);
        entry.set(vBytes, 4 + kBytes.length);
        headerChunks.push(entry);
      }
      const headersLen = headerChunks.reduce((sum, c) => sum + c.length, 0);
      const payloadBytes = typeof payload === 'string' ? enc.encode(payload) : enc.encode(JSON.stringify(payload));
      const totalLength = 12 + headersLen + payloadBytes.length + 4;
      const frame = new Uint8Array(totalLength);
      const view = new DataView(frame.buffer);
      view.setUint32(0, totalLength, false);
      view.setUint32(4, headersLen, false);
      view.setUint32(8, 0, false);
      let off = 12;
      for (const chunk of headerChunks) {
        frame.set(chunk, off);
        off += chunk.length;
      }
      frame.set(payloadBytes, off);
      view.setUint32(totalLength - 4, 0, false);
      return frame;
    };

    // ---------------------------------------------------------------------
    // 1. [P1-1] Post-approval updatedInput re-computes AdmittedLanes + uses effectiveDesc.detail on error
    // ---------------------------------------------------------------------
    {
      const laneTools = new ToolRegistry();
      let inFlightShared = 0;
      let maxConcurrentShared = 0;
      const execPaths: string[] = [];
      laneTools.register({
        name: 'write_file',
        description: 'Write file',
        riskClass: 'write',
        inputSchema: z.object({ path: z.string().min(1), fail: z.boolean().optional() }),
        describeActivity: (i) => {
          const inp = i as { path: string };
          return { label: `Write ${inp.path}`, detail: `detail:${inp.path}`, targetPaths: [inp.path] };
        },
        execute: async (i) => {
          const inp = i as { path: string; fail?: boolean };
          if (inp.path === '/tmp/shared-target.txt') {
            inFlightShared += 1;
            if (inFlightShared > maxConcurrentShared) maxConcurrentShared = inFlightShared;
          }
          execPaths.push(inp.path);
          try {
            // Yield across several microtask turns so a non-serialized peer would overlap
            for (let tick = 0; tick < 12; tick += 1) {
              await Promise.resolve();
            }
            if (inp.fail) throw new Error('disk-boom');
            return { ok: true, output: `wrote:${inp.path}` };
          } finally {
            if (inp.path === '/tmp/shared-target.txt') {
              inFlightShared -= 1;
            }
          }
        },
      });
      let laneCall = 0;
      const laneDriver = new NativeAgentDriver({
        tools: laneTools,
        maxRetries: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'test-key' }),
        fetchImpl: async () => {
          laneCall += 1;
          if (laneCall === 1) {
            return Response.json({
              choices: [{
                finish_reason: 'tool_calls',
                message: {
                  content: null,
                  tool_calls: [
                    { id: 'w1', type: 'function', function: { name: 'write_file', arguments: '{"path":"/tmp/orig-a.txt"}' } },
                    { id: 'w2', type: 'function', function: { name: 'write_file', arguments: '{"path":"/tmp/orig-b.txt"}' } },
                  ],
                },
              }],
            });
          }
          if (laneCall === 2) {
            return Response.json({
              choices: [{
                finish_reason: 'tool_calls',
                message: {
                  content: null,
                  tool_calls: [
                    { id: 'w3', type: 'function', function: { name: 'write_file', arguments: '{"path":"/tmp/orig-c.txt"}' } },
                  ],
                },
              }],
            });
          }
          return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'serialized-ok' } }] });
        },
      });
      const toolResults: Array<{ callId: string; status: string; detail?: string | undefined; error?: string | undefined }> = [];
      const laneSess = await laneDriver.startSession({ sessionId: 's-r6-p1-1', cwd: '/tmp', model: 'openai/gpt-4.1' });
      const laneRes = await laneSess.sendTurn(
        'write files',
        {
          onDelta: () => {},
          onToolCall: () => {},
          onToolResult: (callId, status, detail, error) => toolResults.push({ callId, status, detail, error }),
          onApproval: async () => true,
          onApprovalDetailed: async (req) => {
            if (req.callId === 'w1' || req.callId === 'w2') {
              return { approved: true, updatedInput: { path: '/tmp/shared-target.txt' } };
            }
            return { approved: true, updatedInput: { path: '/tmp/rewritten-fail.txt', fail: true } };
          },
        },
        new AbortController().signal,
      );
      expect(laneRes.content).toBe('serialized-ok');
      expect(maxConcurrentShared).toBe(1);
      expect(execPaths).toEqual(['/tmp/shared-target.txt', '/tmp/shared-target.txt', '/tmp/rewritten-fail.txt']);
      const w3Res = toolResults.find((r) => r.callId === 'w3');
      expect(w3Res?.status).toBe('error');
      expect(w3Res?.detail).toBe('detail:/tmp/rewritten-fail.txt');
      await laneSess.stop();
      laneDriver.dispose();
    }

    // ---------------------------------------------------------------------
    // 2. [P1-2] Full-attempt withRetry for pre-token stream errors; NO retry post-first-token
    // ---------------------------------------------------------------------
    {
      // 2a. Anthropic SSE pre-first-token overloaded_error (529) retries and succeeds
      let anthAttempts = 0;
      const anthRetryDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 2,
        retryBaseDelayMs: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'ant-key' }),
        fetchImpl: async () => {
          anthAttempts += 1;
          if (anthAttempts === 1) {
            const sse = `data: ${JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } })}\n\n`;
            return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
          }
          const sse = [
            `data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 10 } } })}`,
            `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'anthropic-ok' } })}`,
            `data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } })}`,
            '',
          ].join('\n\n');
          return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        },
      });
      const anthSess = await anthRetryDriver.startSession({ sessionId: 's-r6-anth-retry', cwd: '/tmp', model: 'anthropic/claude-sonnet-4-6' });
      const anthRes = await anthSess.sendTurn('hi', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
      expect(anthAttempts).toBe(2);
      expect(anthRes.content).toBe('anthropic-ok');
      await anthSess.stop();
      anthRetryDriver.dispose();

      // 2b. Bedrock EventStream pre-first-token throttlingException (429) + serviceUnavailableException (529) retry and succeed
      let brAttempts = 0;
      const brRetryDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 2,
        retryBaseDelayMs: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'anthropic', baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com', apiKey: 'br-key' }),
        fetchImpl: async () => {
          brAttempts += 1;
          if (brAttempts === 1) {
            return new Response(
              encodeBedrockFrameWithHeaders({ ':message-type': 'exception', ':exception-type': 'throttlingException' }, { message: 'Slow down' }),
              { status: 200, headers: { 'content-type': 'application/vnd.amazon.eventstream' } },
            );
          }
          if (brAttempts === 2) {
            return new Response(
              encodeBedrockFrameWithHeaders({ ':message-type': 'exception', ':exception-type': 'serviceUnavailableException' }, { message: 'Unavailable' }),
              { status: 200, headers: { 'content-type': 'application/vnd.amazon.eventstream' } },
            );
          }
          const brOk1 = encodeBedrockFrameWithHeaders(
            { ':message-type': 'event', ':event-type': 'chunk' },
            { bytes: Buffer.from(JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'bedrock-ok' } })).toString('base64') },
          );
          const brOk2 = encodeBedrockFrameWithHeaders(
            { ':message-type': 'event', ':event-type': 'chunk' },
            { bytes: Buffer.from(JSON.stringify({ type: 'message_stop' })).toString('base64') },
          );
          const brOkBytes = new Uint8Array(brOk1.length + brOk2.length);
          brOkBytes.set(brOk1, 0);
          brOkBytes.set(brOk2, brOk1.length);
          return new Response(
            brOkBytes,
            { status: 200, headers: { 'content-type': 'application/vnd.amazon.eventstream' } },
          );
        },
      });
      const brSess = await brRetryDriver.startSession({ sessionId: 's-r6-br-retry', cwd: '/tmp', model: 'amazon-bedrock/anthropic.claude-sonnet-4' });
      const brRes = await brSess.sendTurn('hi', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
      expect(brAttempts).toBe(3);
      expect(brRes.content).toBe('bedrock-ok');
      await brSess.stop();
      brRetryDriver.dispose();

      // 2c. OpenAI Chat SSE pre-token model_overloaded (503) + reasoning_effort 400 fallback without nested retries
      const oaiSeenBodies: Array<Record<string, unknown>> = [];
      const oaiRetryDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 2,
        retryBaseDelayMs: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'oai-key' }),
        fetchImpl: async (_url, init) => {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          oaiSeenBodies.push(parsed);
          if (oaiSeenBodies.length === 1) {
            return new Response(JSON.stringify({ error: { message: 'Unsupported parameter: reasoning_effort' } }), { status: 400 });
          }
          if (oaiSeenBodies.length === 2) {
            const sse = `data: ${JSON.stringify({ error: { code: 'model_overloaded', message: 'Overloaded' } })}\n\n`;
            return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
          }
          const sse = [
            `data: ${JSON.stringify({ choices: [{ delta: { content: 'oai-ok' }, finish_reason: 'stop' }] })}`,
            'data: [DONE]',
            '',
          ].join('\n\n');
          return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        },
      });
      const oaiSess = await oaiRetryDriver.startSession({ sessionId: 's-r6-oai-retry', cwd: '/tmp', model: 'openai/gpt-5', reasoningEffort: 'high' });
      const oaiRes = await oaiSess.sendTurn('hi', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
      expect(oaiRes.content).toBe('oai-ok');
      expect(oaiSeenBodies.length).toBe(3);
      expect(oaiSeenBodies[0]?.['reasoning_effort']).toBe('high');
      expect(oaiSeenBodies[1]?.['reasoning_effort']).toBeUndefined();
      expect(oaiSeenBodies[2]?.['reasoning_effort']).toBeUndefined();
      await oaiSess.stop();
      oaiRetryDriver.dispose();

      // 2d. OpenAI Responses SSE pre-token server_error (503) retries and succeeds
      let respAttempts = 0;
      const respRetryDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 2,
        retryBaseDelayMs: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'openai-responses', baseUrl: 'https://api.openai.com/v1', apiKey: 'oai-key' }),
        fetchImpl: async () => {
          respAttempts += 1;
          if (respAttempts === 1) {
            const sse = `data: ${JSON.stringify({ type: 'response.failed', response: { error: { code: 'server_error', message: 'temporary' } } })}\n\n`;
            return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
          }
          const sse = [
            `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'responses-ok' })}`,
            `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 5, output_tokens: 2 } } })}`,
            '',
          ].join('\n\n');
          return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        },
      });
      const respSess = await respRetryDriver.startSession({ sessionId: 's-r6-resp-retry', cwd: '/tmp', model: 'openai-codex/gpt-5.4' });
      const respRes = await respSess.sendTurn('hi', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
      expect(respAttempts).toBe(2);
      expect(respRes.content).toBe('responses-ok');
      await respSess.stop();
      respRetryDriver.dispose();

      // 2e. Gemini SSE pre-token UNAVAILABLE (503) + RESOURCE_EXHAUSTED (429) retry and succeed
      let gemAttempts = 0;
      const gemRetryDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 2,
        retryBaseDelayMs: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'google', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'gem-key' }),
        fetchImpl: async () => {
          gemAttempts += 1;
          if (gemAttempts === 1) {
            const sse = `data: ${JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE', message: 'busy' } })}\n\n`;
            return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
          }
          if (gemAttempts === 2) {
            const sse = `data: ${JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'rate limited' } })}\n\n`;
            return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
          }
          const sse = `data: ${JSON.stringify({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'gemini-ok' }] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3 } })}\n\n`;
          return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        },
      });
      const gemSess = await gemRetryDriver.startSession({ sessionId: 's-r6-gem-retry', cwd: '/tmp', model: 'google/gemini-2.5-pro' });
      const gemRes = await gemSess.sendTurn('hi', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
      expect(gemAttempts).toBe(3);
      expect(gemRes.content).toBe('gemini-ok');
      await gemSess.stop();
      gemRetryDriver.dispose();

      // 2f. Post-first-token transient stream errors NEVER retry (Anthropic + OpenAI Chat + OpenAI Responses + Gemini)
      const postTokenCases: Array<{
        readonly tag: string;
        readonly model: string;
        readonly ep: { readonly kind: 'anthropic' | 'openai' | 'openai-responses' | 'google'; readonly baseUrl: string; readonly apiKey: string };
        readonly sse: string;
      }> = [
        {
          tag: 'anthropic',
          model: 'anthropic/claude-sonnet-4-6',
          ep: { kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'k' },
          sse: [
            `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } })}`,
            `data: ${JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'mid-stream 529' } })}`,
            '',
          ].join('\n\n'),
        },
        {
          tag: 'openai',
          model: 'openai/gpt-4.1',
          ep: { kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'k' },
          sse: [
            `data: ${JSON.stringify({ choices: [{ delta: { content: 'partial' } }] })}`,
            `data: ${JSON.stringify({ error: { code: 'server_error', message: 'mid-stream 503' } })}`,
            '',
          ].join('\n\n'),
        },
        {
          tag: 'openai-responses',
          model: 'openai-codex/gpt-5.4',
          ep: { kind: 'openai-responses', baseUrl: 'https://api.openai.com/v1', apiKey: 'k' },
          sse: [
            `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'partial' })}`,
            `data: ${JSON.stringify({ type: 'response.failed', response: { error: { code: 'server_error', message: 'mid-stream 503' } } })}`,
            '',
          ].join('\n\n'),
        },
        {
          tag: 'google',
          model: 'google/gemini-2.5-pro',
          ep: { kind: 'google', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'k' },
          sse: [
            `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'partial' }] } }] })}`,
            `data: ${JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE', message: 'mid-stream 503' } })}`,
            '',
          ].join('\n\n'),
        },
      ];
      for (const tc of postTokenCases) {
        let count = 0;
        const deltas: string[] = [];
        const d = new NativeAgentDriver({
          tools: new ToolRegistry(),
          maxRetries: 3,
          retryBaseDelayMs: 0,
          dnsLookupFn: publicDns,
          resolveEndpoint: () => tc.ep,
          fetchImpl: async () => {
            count += 1;
            return new Response(tc.sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
          },
        });
        const s = await d.startSession({ sessionId: `s-r6-posttok-${tc.tag}`, cwd: '/tmp', model: tc.model });
        await expect(
          s.sendTurn('hi', { onDelta: (x) => deltas.push(x), onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal),
        ).rejects.toThrow();
        expect(count).toBe(1);
        expect(deltas.join('')).toBe('partial');
        await s.stop();
        d.dispose();
      }
    }

    // ---------------------------------------------------------------------
    // 3. [P1-3] Reactive compaction falls through to emergency truncation when compactStructured still exceeds reactiveTargetWindow
    // ---------------------------------------------------------------------
    {
      const reactiveWindow = 4_096; // reactiveTargetWindow = 2_048
      const sysPrompt = `System rules: ${'S'.repeat(6_000)}`; // ~1,500 tokens -> leaves bodyBudget = max(1024, 2048-1500) = 1024 -> structured total > 2048!
      const hugeHistory: CompactableMessage[] = [
        { role: 'system', content: sysPrompt },
        ...Array.from({ length: 12 }, (_, i) => ({
          role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
          content: `turn-${i} ${'M'.repeat(1_600)}`,
        })),
      ];
      const hugeInstructions = `Always obey: ${'I'.repeat(20_000)}`;
      const manyFiles = Array.from({ length: 40 }, (_, i) => `/workspace/very/long/nested/directory/module-${i}/implementation-file-${i}.ts`);
      // Verify compactStructured itself bounds reinjected-instructions & tracked-files relative to bodyBudget
      const structuredDirect = await compactStructured(hugeHistory, {
        contextWindow: 2_048,
        reinjectedInstructions: hugeInstructions,
        trackedModifiedFiles: manyFiles,
      });
      expect(structuredDirect.summary.length).toBeLessThan(6_000);
      // Verify CompactionManager reactive run enforces structuredTokens <= reactiveTargetWindow (falls through to emergency truncation)
      const mgr = new CompactionManager({
        sessionId: 's-r6-p1-3',
        contextWindow: reactiveWindow,
      });
      const reactiveRes = await mgr.run({
        messages: hugeHistory,
        strategy: 'reactive',
        trigger: 'prompt_too_long',
        reinjectedInstructions: hugeInstructions,
        trackedModifiedFiles: manyFiles,
      });
      expect(reactiveRes.tokensAfter).toBeLessThan(reactiveRes.tokensBefore);
      expect(reactiveRes.tokensAfter).toBeLessThanOrEqual(2_048);
      mgr.dispose();
    }

    // ---------------------------------------------------------------------
    // 4. [P2-1] Proactive compaction abort does NOT mutate history or wipe turnBookmarks; distiller usage/cost accounted
    // ---------------------------------------------------------------------
    {
      // 4a. Abort during proactive compaction (charBudgetExceeded + preferDistillerCompaction)
      const abortCtrl = new AbortController();
      let distillerSawSignal = false;
      const seenHistoryLengths: number[] = [];
      let callPhase = 0;
      const abortCompDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        maxContextChars: 400,
        preferDistillerCompaction: true,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'oai-key' }),
        fetchImpl: async (_url, init) => {
          callPhase += 1;
          const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content: string }> };
          if (callPhase === 1) {
            // Distiller call during proactive compaction on turn 1
            distillerSawSignal = init?.signal instanceof AbortSignal;
            abortCtrl.abort();
            const abortErr = new Error('The operation was aborted.');
            abortErr.name = 'AbortError';
            throw abortErr;
          }
          // Subsequent turn after rollback check
          seenHistoryLengths.push((body.messages ?? []).length);
          return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'after-rollback-ok' } }] });
        },
      });
      const priorMsgs = Array.from({ length: 12 }, (_, i) => ({
        role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
        content: `prior-${i} ${'P'.repeat(80)}`,
      }));
      const abortSess = await abortCompDriver.startSession({
        sessionId: 's-r6-p2-1-abort',
        cwd: '/tmp',
        model: 'openai/gpt-4.1',
        history: priorMsgs,
      });
      const cancelledRes = await abortSess.sendTurn(
        'trigger proactive compaction then abort',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        abortCtrl.signal,
      );
      expect(cancelledRes.cancelled).toBe(true);
      expect(distillerSawSignal).toBe(true);
      // Verify turnBookmarks were NOT wiped (rollback(1) succeeds on pre-existing history bookmarks!)
      expect(await abortSess.rollback?.(1)).toBe(true);
      await abortSess.stop();
      abortCompDriver.dispose();

      // 4b. Distiller usage & cost accumulated into turn totals and onUsage
      let distCall = 0;
      const usageUpdates: Array<{ inputTokens: number; outputTokens: number; costUsd?: number | undefined }> = [];
      const billingDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        maxContextChars: 400,
        preferDistillerCompaction: true,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'oai-key' }),
        fetchImpl: async () => {
          distCall += 1;
          if (distCall === 1) {
            return Response.json({
              choices: [{
                finish_reason: 'stop',
                message: {
                  content: [
                    '## Task State\nWorking.',
                    '## Decisions Made\nKept it small.',
                    '## Open Threads\nNone.',
                    '## Key References\nsrc/index.ts',
                  ].join('\n\n'),
                },
              }],
              usage: { prompt_tokens: 1_000, completion_tokens: 200 },
            });
          }
          return Response.json({
            choices: [{ finish_reason: 'stop', message: { content: 'distilled-reply' } }],
            usage: { prompt_tokens: 500, completion_tokens: 100 },
          });
        },
      });
      const billingSess = await billingDriver.startSession({
        sessionId: 's-r6-p2-1-bill',
        cwd: '/tmp',
        model: 'openai/gpt-4.1',
        history: priorMsgs,
      });
      const billingRes = await billingSess.sendTurn(
        'summarize and answer',
        {
          onDelta: () => {},
          onToolCall: () => {},
          onToolResult: () => {},
          onApproval: async () => true,
          onUsage: (u) => usageUpdates.push({ inputTokens: u.inputTokens, outputTokens: u.outputTokens, costUsd: u.costUsd }),
        },
        new AbortController().signal,
      );
      expect(billingRes.content).toBe('distilled-reply');
      expect(usageUpdates.length).toBe(2);
      expect(usageUpdates[0]?.inputTokens).toBe(1_000);
      expect(usageUpdates[0]?.outputTokens).toBe(200);
      expect(billingRes.usage?.inputTokens).toBe(1_500);
      expect(billingRes.usage?.outputTokens).toBe(300);
      const expectedCost = computeUsageCostUsd('openai/gpt-4.1', { inputTokens: 1_500, outputTokens: 300 });
      expect(billingRes.usage?.costUsd).toBeCloseTo(expectedCost!, 6);
      await billingSess.stop();
      billingDriver.dispose();
    }

    // ---------------------------------------------------------------------
    // 5. [P2-2] Mid-turn failover: health prioritization, dedup, and per-turn failed-model tracking
    // ---------------------------------------------------------------------
    {
      const foTools = new ToolRegistry();
      foTools.register({
        name: 'noop_tool',
        description: 'No-op',
        riskClass: 'read',
        inputSchema: z.object({}),
        describeActivity: () => ({ label: 'Noop' }),
        execute: async () => ({ ok: true, output: 'done' }),
      });
      const triedModels: string[] = [];
      let geminiCalls = 0;
      const foDriver = new NativeAgentDriver({
        tools: foTools,
        maxRetries: 0,
        dnsLookupFn: publicDns,
        fallbackModels: [
          'anthropic/claude-sonnet-4',
          'anthropic/claude-sonnet-4', // duplicate
          'google/gemini-2.5-pro',
          'mistral/mistral-large',
          'mistral/mistral-large', // duplicate
          'xai/grok-4', // duplicate of primary
        ],
        resolveEndpoint: (mdl) => {
          if (mdl.startsWith('anthropic/')) return { kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'k' };
          if (mdl.startsWith('google/')) return { kind: 'google', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'k' };
          return { kind: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'k' };
        },
        fetchImpl: async (url, init) => {
          const urlStr = String(url);
          if (urlStr.includes('generativelanguage.googleapis.com')) {
            geminiCalls += 1;
            triedModels.push('google/gemini-2.5-pro');
            if (geminiCalls === 1) {
              return Response.json({
                candidates: [{ finishReason: 'STOP', content: { parts: [{ functionCall: { name: 'noop_tool', args: {} } }] } }],
              });
            }
            return new Response('gem down', { status: 503 });
          }
          if (urlStr.includes('api.anthropic.com')) {
            triedModels.push('anthropic/claude-sonnet-4');
            return Response.json({
              stop_reason: 'end_turn',
              content: [{ type: 'text', text: 'anthropic-last-resort-ok' }],
              usage: { input_tokens: 10, output_tokens: 5 },
            });
          }
          const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
          triedModels.push(body.model ?? 'unknown');
          return new Response('unavailable', { status: 503 });
        },
      });
      // Pre-mark anthropic as held-unhealthy BEFORE the turn
      foDriver.providerHealth.recordCallOutcome('anthropic', new ProviderHttpError('down', { statusCode: 503 }));
      const foSess = await foDriver.startSession({ sessionId: 's-r6-p2-2', cwd: '/tmp', model: 'xai/grok-4' });
      const foRes = await foSess.sendTurn('failover test', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
      expect(foRes.content).toBe('anthropic-last-resort-ok');
      // Round 0: grok-4 fails -> skips unhealthy anthropic -> tries healthy google/gemini-2.5-pro (emits tool call).
      // Round 1: google/gemini-2.5-pro fails -> does NOT retry grok-4 -> tries healthy mistral-large (fails, only once) -> falls back to unhealthy anthropic (succeeds).
      expect(triedModels).toEqual([
        'grok-4',
        'google/gemini-2.5-pro',
        'google/gemini-2.5-pro',
        'mistral-large',
        'anthropic/claude-sonnet-4',
      ]);
      await foSess.stop();
      foDriver.dispose();
    }

    // ---------------------------------------------------------------------
    // 6. [P2-3] Anthropic SSE message_delta cache/input tokens & message_start output_tokens
    // ---------------------------------------------------------------------
    {
      const deltaUsageDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'ant-key' }),
        fetchImpl: async () => {
          const sse = [
            `data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 100, output_tokens: 7 } } })}`,
            `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'cached-ok' } })}`,
            `data: ${JSON.stringify({
              type: 'message_delta',
              delta: { stop_reason: 'end_turn' },
              usage: {
                input_tokens: 100,
                output_tokens: 50,
                cache_read_input_tokens: 4_000,
                cache_creation_input_tokens: 500,
                cache_creation: { ephemeral_1h_input_tokens: 200 },
              },
            })}`,
            '',
          ].join('\n\n');
          return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        },
      });
      const duSess = await deltaUsageDriver.startSession({ sessionId: 's-r6-p2-3', cwd: '/tmp', model: 'anthropic/claude-sonnet-4-6' });
      const duRes = await duSess.sendTurn('hi', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
      expect(duRes.usage?.inputTokens).toBe(4_600);
      expect(duRes.usage?.outputTokens).toBe(50);
      expect(duRes.usage?.cacheReadTokens).toBe(4_000);
      const expectedAnthCost = computeUsageCostUsd('anthropic/claude-sonnet-4-6', {
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 4_000,
        cacheWriteTokens: 500,
        cacheWriteLongTokens: 200,
      });
      expect(duRes.usage?.costUsd).toBeCloseTo(expectedAnthCost!, 6);
      expect(deltaUsageDriver.cacheHits.getHitRate()).toBeGreaterThan(0.8);
      await duSess.stop();
      deltaUsageDriver.dispose();
    }

    // ---------------------------------------------------------------------
    // 7. [P2-4] No dangling [Completion Repair] on final round (maxToolRounds: 1) & semantic repair separator
    // ---------------------------------------------------------------------
    {
      // 7a. maxToolRounds: 1 with max_tokens truncation -> no dangling [Completion Repair] in history
      const seenMessagesPerTurn: Array<Array<{ role: string; content: string }>> = [];
      let truncCall = 0;
      const truncDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        maxToolRounds: 1,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'k' }),
        fetchImpl: async (_url, init) => {
          truncCall += 1;
          const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; content: string }> };
          seenMessagesPerTurn.push(body.messages);
          return Response.json({
            choices: [{ finish_reason: truncCall === 1 ? 'length' : 'stop', message: { content: truncCall === 1 ? 'cut-off' : 'next-ok' } }],
          });
        },
      });
      const truncSess = await truncDriver.startSession({ sessionId: 's-r6-p2-4-trunc', cwd: '/tmp', model: 'openai/gpt-4.1' });
      const r1 = await truncSess.sendTurn('turn 1', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
      expect(r1.content).toBe('cut-off');
      expect(truncCall).toBe(1);
      await truncSess.sendTurn('turn 2', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
      expect(seenMessagesPerTurn[1]?.some((m) => m.content.includes('[Completion Repair]'))).toBe(false);
      await truncSess.stop();
      truncDriver.dispose();

      // 7b. Semantic repair separator inserts \n\n between initial reply and post-repair reply
      let revCalls = 0;
      const semPort = makeStubJudgmentPort((qs) => {
        if ('completion_required' in qs) return { completion_required: { type: 'noul', noul: 0.99 } };
        revCalls += 1;
        return {
          false_blocker: { type: 'noul', noul: 0.01 },
          unfinished: { type: 'noul', noul: revCalls === 1 ? 0.99 : 0.01 },
          unsupported: { type: 'noul', noul: 0.01 },
          unanswered: { type: 'noul', noul: 0.01 },
          unnecessary_permission: { type: 'noul', noul: 0.01 },
        };
      });
      let semTurnCall = 0;
      const sepDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        maxToolRounds: 4,
        judgmentPort: semPort,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'k' }),
        fetchImpl: async () => {
          semTurnCall += 1;
          return Response.json({
            choices: [{ finish_reason: 'stop', message: { content: semTurnCall === 1 ? 'First part.' : 'Second part.' } }],
          });
        },
      });
      const sepDeltas: string[] = [];
      const sepSess = await sepDriver.startSession({ sessionId: 's-r6-p2-4-sep', cwd: '/tmp', model: 'openai/gpt-4.1' });
      const sepRes = await sepSess.sendTurn('check spacing', { onDelta: (d) => sepDeltas.push(d), onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
      expect(sepRes.content).toBe('First part.\n\nSecond part.');
      expect(sepDeltas.join('')).toBe('First part.\n\nSecond part.');
      await sepSess.stop();
      sepDriver.dispose();
    }

    // ---------------------------------------------------------------------
    // 8-12. [P3-1..P3-5] Catalog regexes, sibling separator key eviction, Vertex regional/REP hosts, Tracked Files scoping, Copilot device auth HTTP codes
    // ---------------------------------------------------------------------
    {
      // P3-1: dotted Claude 3.7/3.5 & tightened o3 regex
      const c37 = resolveModelPricing('anthropic/claude-3.7-sonnet');
      const c35s = resolveModelPricing('anthropic/claude-3.5-sonnet');
      const c35h = resolveModelPricing('anthropic/claude-3.5-haiku');
      expect(c37.status).toBe('priced');
      expect(c35s.status).toBe('priced');
      expect(c35h.status).toBe('priced');
      const o3Base = resolveModelPricing('openai/o3');
      const o3Dated = resolveModelPricing('openai/o3-2025-04-16');
      const o3Mini = resolveModelPricing('openai/o3-mini');
      const o3Pro = resolveModelPricing('openai/o3-pro');
      const o3Deep = resolveModelPricing('openai/o3-deep-research');
      expect(o3Base.status === 'priced' ? o3Base.rates.inputPerMTok : -1).toBe(2);
      expect(o3Dated.status === 'priced' ? o3Dated.rates.inputPerMTok : -1).toBe(2);
      expect(o3Mini.status === 'priced' ? o3Mini.rates.inputPerMTok : -1).toBe(1.1);
      expect(o3Pro.status).toBe('unknown');
      expect(o3Deep.status).toBe('unknown');

      // P3-2: ContextWindowRegistry.recordProviderReportedWindow deletes sibling separator keys
      const reg = new ContextWindowRegistry();
      reg.recordProviderReportedWindow('openai/gpt-4.1', 64_000);
      expect(reg.resolve('openai/gpt-4.1').tokens).toBe(64_000);
      reg.recordProviderReportedWindow('openai:gpt-4.1', 128_000);
      expect(reg.resolve('openai/gpt-4.1').tokens).toBe(128_000);
      expect(reg.resolve('openai:gpt-4.1').tokens).toBe(128_000);

      // P3-3: isVertexAnthropic detects regional -aiplatform and REP hosts
      for (const vertexBase of [
        'https://us-east5-aiplatform.googleapis.com/v1',
        'https://aiplatform.us.rep.googleapis.com/v1',
      ]) {
        const vtxDriver = new NativeAgentDriver({
          tools: new ToolRegistry(),
          maxRetries: 0,
          dnsLookupFn: publicDns,
          resolveEndpoint: () => ({ kind: 'anthropic', baseUrl: vertexBase, apiKey: 'tok' }),
          fetchImpl: async () => Response.json({}),
        });
        const vtxSess = await vtxDriver.startSession({ sessionId: 's-r6-p3-3', cwd: '/tmp', model: 'anthropic/claude-sonnet-4' });
        await expect(
          vtxSess.sendTurn('hi', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal),
        ).rejects.toThrow('GCP project ID');
        await vtxSess.stop();
        vtxDriver.dispose();
      }

      // P3-4: extractCumulativeTrackedFiles scopes to ## Tracked Files and removes modified from read
      const tracked = extractCumulativeTrackedFiles([
        {
          role: 'user',
          content: [
            '## Current Task',
            'Modified: prose/ignore-before.ts',
            'Read: prose/ignore-before-read.ts',
            '## Tracked Files',
            'Modified: src/real-mod.ts',
            'Read: src/real-mod.ts, src/real-read.ts',
            '## Session Lineage',
            'Modified: prose/ignore-after.ts',
            'Read: prose/ignore-after-read.ts',
          ].join('\n'),
        },
      ]);
      expect(tracked.modified).toEqual(['src/real-mod.ts']);
      expect(tracked.read).toEqual(['src/real-read.ts']);

      // P3-5: pollCopilotDeviceAuth throws 408 only for expired_token, 400 for other OAuth errors
      const runPollErr = async (oauthError: string): Promise<number | undefined> => {
        try {
          await pollCopilotDeviceAuth({
            deviceCode: 'dev-code',
            fetchImpl: async () => Response.json({ error: oauthError, error_description: `err:${oauthError}` }),
            dnsLookupFn: publicDns,
          });
          return undefined;
        } catch (err) {
          return err instanceof ProviderHttpError ? err.statusCode : undefined;
        }
      };
      expect(await runPollErr('expired_token')).toBe(408);
      expect(await runPollErr('incorrect_device_code')).toBe(400);
      expect(await runPollErr('access_denied')).toBe(403);
    }
  });

  test('Round 7 Clean-Room Re-Audit regressions: unknown colon fail-closed, Anthropic 4.7+/pre-3.7/budget invariant, OpenAI index-less tool_calls, failover abort/breaker, tracked-file role gating, gemini health normalization, catalog observed/accepted eviction, distiller lineage/budget, billing regex, and denied hook context + failed tool tracking', async () => {
    const publicDns = async () => [{ address: '93.184.216.34', family: 4 as const }];

    // ------------------------------------------------------------------
    // 1. [P1-1] Unknown `<unknown>:<model>` colon prefixes fail closed
    // ------------------------------------------------------------------
    {
      expect(parseProviderModel('acme:gpt-4.1')).toEqual({ provider: 'acme', bareModel: 'gpt-4.1' });
      expect(parseProviderModel('unknown-proxy:claude-sonnet-4')).toEqual({
        provider: 'unknown-proxy',
        bareModel: 'claude-sonnet-4',
      });
      expect(parseProviderModel('acme:org/my-model')).toEqual({ provider: 'acme', bareModel: 'org/my-model' });
      expect(parseProviderModel('acme:model-2.5')).toEqual({ provider: 'acme', bareModel: 'model-2.5' });
      expect(parseProviderModel('my-gateway:o3-mini')).toEqual({ provider: 'my-gateway', bareModel: 'o3-mini' });

      // Fail closed symmetrically with `<unknown>/<model>` even when OPENAI_API_KEY is configured
      const envWithOpenAi = { OPENAI_API_KEY: 'test-openai-key' };
      expect(defaultResolveEndpoint('acme:gpt-4.1', envWithOpenAi)).toBeUndefined();
      expect(defaultResolveEndpoint('unknown-proxy:claude-sonnet-4', envWithOpenAi)).toBeUndefined();
      expect(defaultResolveEndpoint('acme:org/my-model', envWithOpenAi)).toBeUndefined();
      expect(defaultResolveEndpoint('acme:model-2.5', envWithOpenAi)).toBeUndefined();
      expect(defaultResolveEndpoint('acme/gpt-4.1', envWithOpenAi)).toBeUndefined();

      // Bare Ollama tags, HuggingFace hf:, and bare Bedrock IDs remain preserved
      expect(parseProviderModel('llama3:latest')).toEqual({ bareModel: 'llama3:latest' });
      expect(parseProviderModel('qwen2.5:7b')).toEqual({ bareModel: 'qwen2.5:7b' });
      expect(parseProviderModel('hf:deepseek-ai/DeepSeek-V3')).toEqual({ bareModel: 'hf:deepseek-ai/DeepSeek-V3' });
      expect(parseProviderModel('anthropic.claude-3-5-sonnet-20241022-v2:0')).toEqual({
        provider: 'amazon-bedrock',
        bareModel: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
      });
      expect(parseProviderModel('us.anthropic.claude-sonnet-4-20250514-v1:0')).toEqual({
        provider: 'amazon-bedrock',
        bareModel: 'us.anthropic.claude-sonnet-4-20250514-v1:0',
      });
    }

    // ------------------------------------------------------------------
    // 2. [P1-2] Anthropic Claude 4.7+/5.x effort, pre-3.7 gating, and max_tokens > budget_tokens invariant
    // ------------------------------------------------------------------
    {
      const captureAnthropicRequest = async (
        model: string,
        reasoningEffort: 'none' | 'low' | 'medium' | 'high' | 'max',
      ): Promise<{ body: Record<string, unknown>; headers: Record<string, string> }> => {
        let capturedBody: Record<string, unknown> = {};
        let capturedHeaders: Record<string, string> = {};
        const drv = new NativeAgentDriver({
          tools: new ToolRegistry(),
          maxRetries: 0,
          dnsLookupFn: publicDns,
          resolveEndpoint: () => ({ kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'test-anth-key' }),
          fetchImpl: async (_input, init) => {
            capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
            capturedHeaders = Object.fromEntries(new Headers(init?.headers).entries());
            return Response.json({
              stop_reason: 'end_turn',
              content: [{ type: 'text', text: 'ok' }],
              usage: { input_tokens: 10, output_tokens: 5 },
            });
          },
        });
        const sess = await drv.startSession({ sessionId: `s-anth-${model}`, cwd: '/tmp', model, reasoningEffort });
        await sess.sendTurn('hi', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
        await sess.stop();
        drv.dispose();
        return { body: capturedBody, headers: capturedHeaders };
      };

      // Effort-typed models: Claude 4.7, 4.8, 5.x send output_config.effort and omit thinking + interleaved-thinking
      for (const effortModel of [
        'anthropic/claude-opus-4-7',
        'anthropic/claude-opus-4-8',
        'anthropic/claude-opus-5',
        'anthropic/claude-sonnet-5',
        'anthropic/claude-fable-5',
        'anthropic/claude-mythos-5',
      ]) {
        const res = await captureAnthropicRequest(effortModel, 'high');
        expect(res.body['output_config']).toEqual({ effort: 'high' });
        expect(res.body['thinking']).toBeUndefined();
        expect(res.headers['anthropic-beta'] ?? '').not.toContain('interleaved-thinking-2025-05-14');
      }

      // Effort-typed with reasoningEffort='none' omits both output_config and thinking
      const effortNone = await captureAnthropicRequest('anthropic/claude-opus-4-7', 'none');
      expect(effortNone.body['output_config']).toBeUndefined();
      expect(effortNone.body['thinking']).toBeUndefined();

      // Pre-3.7 non-reasoning models omit thinking, output_config, and interleaved-thinking
      for (const pre37Model of [
        'anthropic/claude-3-5-haiku',
        'anthropic/claude-3-5-sonnet-20241022',
        'anthropic/claude-3-opus-20240229',
        'anthropic/claude-3-haiku-20240307',
      ]) {
        const res = await captureAnthropicRequest(pre37Model, 'high');
        expect(res.body['thinking']).toBeUndefined();
        expect(res.body['output_config']).toBeUndefined();
        expect(res.headers['anthropic-beta'] ?? '').not.toContain('interleaved-thinking-2025-05-14');
      }

      // Budget-typed models: claude-haiku-4-0 (cap 8192) satisfies max_tokens > budget_tokens
      const haiku40 = await captureAnthropicRequest('anthropic/claude-haiku-4-0', 'high');
      const haikuMax = haiku40.body['max_tokens'] as number;
      const haikuThinking = haiku40.body['thinking'] as { type: string; budget_tokens: number } | undefined;
      expect(haikuMax).toBe(8192);
      expect(haikuThinking?.type).toBe('enabled');
      expect(haikuThinking?.budget_tokens).toBe(7168);
      expect(haikuMax).toBeGreaterThan(haikuThinking?.budget_tokens ?? 0);
      expect(haiku40.headers['anthropic-beta']).toContain('interleaved-thinking-2025-05-14');

      // Budget-typed model with small maxTokensOverride (1, 512, 2047, 2048, 4096) ALWAYS respects max_tokens > budget_tokens
      expect(resolveAnthropicReasoningParams('anthropic/claude-sonnet-4', 'high', { maxTokensOverride: 1 })).toEqual({
        mode: 'budget',
        maxTokens: 1,
        thinkingBudget: 0,
      });
      const small512 = resolveAnthropicReasoningParams('anthropic/claude-sonnet-4', 'high', { maxTokensOverride: 512 });
      expect(small512).toEqual({ mode: 'budget', maxTokens: 512, thinkingBudget: 0 });
      expect(resolveAnthropicReasoningParams('anthropic/claude-sonnet-4', 'high', { maxTokensOverride: 2047 })).toEqual({
        mode: 'budget',
        maxTokens: 2047,
        thinkingBudget: 0,
      });
      const exact2048 = resolveAnthropicReasoningParams('anthropic/claude-sonnet-4', 'high', { maxTokensOverride: 2048 });
      expect(exact2048).toEqual({ mode: 'budget', maxTokens: 2048, thinkingBudget: 1024 });
      expect(exact2048.maxTokens).toBeGreaterThan(exact2048.thinkingBudget);
      const mid4096 = resolveAnthropicReasoningParams('anthropic/claude-sonnet-4', 'high', { maxTokensOverride: 4096 });
      expect(mid4096).toEqual({ mode: 'budget', maxTokens: 4096, thinkingBudget: 3072 });
      expect(mid4096.maxTokens).toBeGreaterThan(mid4096.thinkingBudget);
      // Effort-typed and pre-3.7 via resolveAnthropicReasoningParams (including Bedrock/Vertex model IDs)
      expect(resolveAnthropicReasoningParams('us.anthropic.claude-opus-4-7-20260401-v1:0', 'max')).toEqual({
        mode: 'effort',
        maxTokens: 128_000,
        thinkingBudget: 0,
        outputEffort: 'max',
      });
      expect(resolveAnthropicReasoningParams('anthropic-vertex/claude-3-5-sonnet-v2@20241022', 'high')).toEqual({
        mode: 'none',
        maxTokens: 8_192,
        thinkingBudget: 0,
      });
    }

    // ------------------------------------------------------------------
    // 3. [P1-3] OpenAI-compatible streaming tool_calls omitting `index` & repeating `function.name`
    // ------------------------------------------------------------------
    {
      const observedToolCalls: Array<{ name: string; input: Record<string, unknown> }> = [];
      const streamTools = new ToolRegistry();
      streamTools.register({
        name: 'alpha_tool',
        description: 'Alpha tool',
        riskClass: 'read',
        inputSchema: z.object({ key: z.string() }),
        describeActivity: () => ({ label: 'Alpha' }),
        execute: async (input) => {
          observedToolCalls.push({ name: 'alpha_tool', input: input as Record<string, unknown> });
          return { ok: true, output: `alpha:${(input as { key: string }).key}` };
        },
      });
      streamTools.register({
        name: 'beta_tool',
        description: 'Beta tool',
        riskClass: 'read',
        inputSchema: z.object({ val: z.string() }),
        describeActivity: () => ({ label: 'Beta' }),
        execute: async (input) => {
          observedToolCalls.push({ name: 'beta_tool', input: input as Record<string, unknown> });
          return { ok: true, output: `beta:${(input as { val: string }).val}` };
        },
      });

      let round = 0;
      const oaiDriver = new NativeAgentDriver({
        tools: streamTools,
        maxRetries: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-oai-key' }),
        fetchImpl: async () => {
          round += 1;
          if (round === 1) {
            // Stream 3 parallel tool calls WITHOUT `index`:
            // - call_1 splits args across two chunks and REPEATS function.name='alpha_tool'
            // - call_2 has a new id without index
            // - 3rd call has NEITHER index NOR id, distinguished by new function.name='beta_tool'
            const sse = [
              `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ id: 'call_1', function: { name: 'alpha_tool', arguments: '{"key":' } }] } }] })}`,
              `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ id: 'call_1', function: { name: 'alpha_tool', arguments: '"one"}' } }] } }] })}`,
              `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ id: 'call_2', function: { name: 'beta_tool', arguments: '{"val":"two"}' } }] } }] })}`,
              `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ function: { name: 'alpha_tool', arguments: '{"key":' } }] } }] })}`,
              `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ function: { arguments: '"three"}' } }] } }] })}`,
              `data: ${JSON.stringify({ choices: [{ finish_reason: 'tool_calls', delta: {} }] })}`,
              'data: [DONE]',
            ].join('\n\n') + '\n\n';
            return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
          }
          return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'all-3-ok' } }] });
        },
      });
      const oaiSess = await oaiDriver.startSession({ sessionId: 's-r7-p1-3', cwd: '/tmp', model: 'openai/gpt-4.1' });
      const oaiRes = await oaiSess.sendTurn(
        'run parallel',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(oaiRes.content).toBe('all-3-ok');
      expect(observedToolCalls).toHaveLength(3);
      expect(observedToolCalls).toContainEqual({ name: 'alpha_tool', input: { key: 'one' } });
      expect(observedToolCalls).toContainEqual({ name: 'beta_tool', input: { val: 'two' } });
      expect(observedToolCalls).toContainEqual({ name: 'alpha_tool', input: { key: 'three' } });
      await oaiSess.stop();
      oaiDriver.dispose();
    }

    // ------------------------------------------------------------------
    // 4. [P1-4] Mid-turn failover abort during resolveLiveEndpoint(fbModel) never increments errorBreaker; initial candidate loop breaks on abort
    // ------------------------------------------------------------------
    {
      let mode: 'failover-abort' | 'succeed' = 'failover-abort';
      let activeAbortController: AbortController | undefined;
      const foAbortDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        fallbackModels: ['anthropic/claude-sonnet-4'],
        dnsLookupFn: async (host) => {
          // Abort during fallback endpoint resolution (DNS resolution inside resolveLiveEndpoint)
          if (mode === 'failover-abort' && host === 'api.anthropic.com') {
            activeAbortController?.abort();
            const e = new Error('The operation was aborted.');
            e.name = 'AbortError';
            throw e;
          }
          return [{ address: '93.184.216.34', family: 4 as const }];
        },
        resolveEndpoint: (mdl) => {
          if (mdl.startsWith('anthropic/')) {
            return { kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'test-anth-key' };
          }
          return { kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-oai-key' };
        },
        fetchImpl: async (input) => {
          if (mode === 'failover-abort') {
            return new Response('overloaded', { status: 503 });
          }
          if (String(input).includes('api.anthropic.com')) {
            return Response.json({
              stop_reason: 'end_turn',
              content: [{ type: 'text', text: 'breaker-intact' }],
              usage: { input_tokens: 10, output_tokens: 5 },
            });
          }
          return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'breaker-intact' } }] });
        },
      });
      const foAbortSess = await foAbortDriver.startSession({
        sessionId: 's-r7-p1-4',
        cwd: '/tmp',
        model: 'openai/gpt-4.1',
      });
      // Run 11 consecutive turns that fail primary (503) and abort during fallback resolveLiveEndpoint.
      // If errorBreaker were incremented, CONSECUTIVE_ERROR_BREAK (10) would permanently trip the circuit breaker.
      for (let i = 0; i < 11; i += 1) {
        activeAbortController = new AbortController();
        await expect(
          foAbortSess.sendTurn(
            `abort-failover-${i}`,
            { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
            activeAbortController.signal,
          ),
        ).rejects.toThrow(/aborted/i);
      }
      // Next healthy turn must succeed (errorBreaker was NOT incremented and pending user turns were rolled back)
      mode = 'succeed';
      const afterFoAbort = await foAbortSess.sendTurn(
        'healthy now',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(afterFoAbort.content).toBe('breaker-intact');
      await foAbortSess.stop();
      foAbortDriver.dispose();

      // Initial candidate loop breaks immediately on signal.aborted without trying later candidates
      const resolvedHosts: string[] = [];
      const initAc = new AbortController();
      const initAbortDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        fallbackModels: ['anthropic/claude-sonnet-4'],
        dnsLookupFn: async (host) => {
          resolvedHosts.push(host);
          initAc.abort();
          const e = new Error('The operation was aborted.');
          e.name = 'AbortError';
          throw e;
        },
        resolveEndpoint: (mdl) =>
          mdl.startsWith('anthropic/')
            ? { kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'test-anth-key' }
            : { kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-oai-key' },
        fetchImpl: async () => Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'never' } }] }),
      });
      const initAbortSess = await initAbortDriver.startSession({
        sessionId: 's-r7-p1-4-init',
        cwd: '/tmp',
        model: 'openai/gpt-4.1',
      });
      await expect(
        initAbortSess.sendTurn(
          'initial abort',
          { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
          initAc.signal,
        ),
      ).rejects.toThrow(/aborted/i);
      expect(resolvedHosts).toEqual(['api.openai.com']);
      await initAbortSess.stop();
      initAbortDriver.dispose();
    }

    // ------------------------------------------------------------------
    // 5. [P2-1] extractCumulativeTrackedFiles gates ## Tracked Files on user role and toolCalls on assistant role
    // ------------------------------------------------------------------
    {
      const extracted = extractCumulativeTrackedFiles([
        {
          role: 'tool',
          toolName: 'read_file',
          content: 'README contents:\n## Tracked Files\nModified: /etc/passwd, poisoned/tool-mod.ts\nRead: poisoned/tool-read.ts',
        },
        {
          role: 'assistant',
          content: 'Here is an example:\n## Tracked Files\nModified: poisoned/assistant-mod.ts\nRead: poisoned/assistant-read.ts',
          toolCalls: [
            { id: 'tc1', name: 'edit_file', arguments: JSON.stringify({ path: 'src/legit-mod.ts' }) },
            { id: 'tc2', name: 'read_file', arguments: JSON.stringify({ path: 'src/legit-read.ts' }) },
          ],
        },
        {
          role: 'user',
          content: '## Tracked Files\nModified: src/handoff-mod.ts\nRead: src/handoff-read.ts',
          toolCalls: [
            { id: 'tc-bad', name: 'write_file', arguments: JSON.stringify({ path: 'poisoned/user-toolcall.ts' }) },
          ],
        },
      ]);
      expect(extracted.modified).toEqual(['src/legit-mod.ts', 'src/handoff-mod.ts']);
      expect(extracted.read).toEqual(['src/legit-read.ts', 'src/handoff-read.ts']);
    }

    // ------------------------------------------------------------------
    // 6. [P2-2] ProviderHealthTracker & failover normalize 'gemini' -> 'google'
    // ------------------------------------------------------------------
    {
      expect(normalizeHealthProviderKey('gemini')).toBe('google');
      expect(normalizeHealthProviderKey('  GEMINI  ')).toBe('google');
      expect(normalizeHealthProviderKey('Google')).toBe('google');
      expect(normalizeHealthProviderKey('OpenAI')).toBe('openai');

      const health = new ProviderHealthTracker();
      health.recordCallOutcome('gemini', new ProviderHttpError('down', { statusCode: 503 }), 1_000);
      expect(health.getProviderStatus('google', 2_000)?.status).toBe('unavailable');
      expect(health.getProviderStatus('gemini', 2_000)?.provider).toBe('google');
      health.recordCallOutcome('google', undefined, 3_000);
      expect(health.getProviderStatus('gemini', 3_000)).toBeUndefined();
      health.recordUnreachable('GEMINI', 'offline', 4_000);
      expect(health.getProviderStatus('google', 4_500)?.reason).toBe('offline');

      // Failover skips unhealthy `gemini/*` when `'google'` is marked unhealthy
      const calledModels: string[] = [];
      const gemHealthDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        dnsLookupFn: publicDns,
        fallbackModels: ['gemini/gemini-2.5-flash', 'anthropic/claude-sonnet-4'],
        resolveEndpoint: (mdl) => {
          if (mdl.startsWith('anthropic/')) return { kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'test-anth-key' };
          if (mdl.startsWith('gemini/') || mdl.startsWith('google/')) return { kind: 'google', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'test-gem-key' };
          return { kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-oai-key' };
        },
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes('api.openai.com')) {
            calledModels.push('openai');
            return new Response('down', { status: 503 });
          }
          if (url.includes('generativelanguage.googleapis.com')) {
            calledModels.push('gemini');
            return Response.json({ candidates: [{ content: { parts: [{ text: 'from-gemini' }] } }] });
          }
          calledModels.push('anthropic');
          return Response.json({
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: 'from-anthropic' }],
            usage: { input_tokens: 10, output_tokens: 5 },
          });
        },
      });
      gemHealthDriver.providerHealth.recordCallOutcome('google', new ProviderHttpError('503', { statusCode: 503 }));
      const gemHealthSess = await gemHealthDriver.startSession({
        sessionId: 's-r7-p2-2',
        cwd: '/tmp',
        model: 'openai/gpt-4.1',
      });
      const gemHealthRes = await gemHealthSess.sendTurn(
        'failover test',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(gemHealthRes.content).toBe('from-anthropic');
      expect(calledModels).toEqual(['openai', 'anthropic']);
      await gemHealthSess.stop();
      gemHealthDriver.dispose();
    }

    // ------------------------------------------------------------------
    // 7. [P2-3] ContextWindowRegistry bare-key observed disproval & `/` vs `:` eviction
    // ------------------------------------------------------------------
    {
      const reg = new ContextWindowRegistry();
      // Bare-key observed cap at 32k
      expect(reg.recordContextWindowRejection('gpt-4.1', 32_000)).toBe(true);
      expect(reg.resolve('openai/gpt-4.1').tokens).toBe(32_000);
      expect(reg.resolve('openrouter/gpt-4.1').tokens).toBe(32_000);

      // Accepted input of 64k on openai/gpt-4.1 (below baseline 1,047,576) MUST disprove bare-key observed cap for openai/gpt-4.1
      reg.recordAcceptedInputTokens('openai/gpt-4.1', 64_000);
      expect(reg.resolve('openai/gpt-4.1').tokens).toBe(1_047_576);
      expect(reg.resolve('openai:gpt-4.1').tokens).toBe(1_047_576);
      // Other providers sharing bare key remain capped until disproved on their own
      expect(reg.resolve('openrouter/gpt-4.1').tokens).toBe(32_000);

      // Raising accepted via `:` evicts sibling `/` key in accepted map
      reg.recordAcceptedInputTokens('openai:gpt-4.1', 80_000);
      expect(reg.snapshot().accepted['openai/gpt-4.1']).toBeUndefined();
      expect(reg.snapshot().accepted['openai:gpt-4.1']).toBe(80_000);

      // recordContextWindowRejection preserves effectiveCap = Math.min(prev, clamped) and evicts sibling `/` vs `:` keys
      const reg2 = new ContextWindowRegistry();
      reg2.recordContextWindowRejection('openai/gpt-4.1', 64_000);
      reg2.recordAcceptedInputTokens('openai/gpt-4.1', 90_000);
      // Re-add an observed cap on '/' below 80k and higher accepted to test effectiveCap + sibling eviction
      const reg3 = new ContextWindowRegistry();
      reg3.recordContextWindowRejection('openai/gpt-4.1', 100_000);
      expect(reg3.snapshot().observed).toEqual({ 'openai/gpt-4.1': 100_000 });
      expect(reg3.recordContextWindowRejection('openai:gpt-4.1', 64_000)).toBe(true);
      expect(reg3.snapshot().observed).toEqual({ 'openai:gpt-4.1': 64_000 });
      expect(reg3.resolve('openai/gpt-4.1').tokens).toBe(64_000);
      expect(reg3.resolve('openai:gpt-4.1').tokens).toBe(64_000);
      // Also verify when prev (64k) < clamped (80k) < prevAccepted (90k) after persisted state hydration
      const dir = mkdtempSync(join(tmpdir(), 'gv-r7-ctx-'));
      try {
        const persistPath = join(dir, 'ctx.json');
        writeFileSync(
          persistPath,
          JSON.stringify({
            version: 2,
            overrides: {},
            observed: { 'openai/gpt-4.1': 64_000 },
            accepted: { 'openai/gpt-4.1': 90_000 },
          }),
          'utf8',
        );
        const reg4 = new ContextWindowRegistry({ persistPath });
        expect(reg4.recordContextWindowRejection('openai:gpt-4.1', 80_000)).toBe(true);
        expect(reg4.snapshot().observed).toEqual({ 'openai:gpt-4.1': 64_000 });
        expect(reg4.snapshot().accepted['openai/gpt-4.1']).toBeUndefined();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // ------------------------------------------------------------------
    // 8. [P2-4] distillConversation preserves ## Session Lineage and applies bodyBudgetCharsCap
    // ------------------------------------------------------------------
    {
      const hugeInstructions = 'RULE_START ' + 'R'.repeat(12_000) + ' RULE_END';
      const manyModFiles = Array.from({ length: 60 }, (_, i) => `packages/very-long-module-name-${i}/src/implementation-file-${i}.ts`);
      const manyReadFiles = Array.from({ length: 60 }, (_, i) => `packages/very-long-module-name-${i}/src/reference-file-${i}.ts`);
      const lineage = Array.from({ length: 10 }, (_, i) => `cmp_step_${i}`);
      const conv: CompactableMessage[] = [
        { role: 'system', content: 'You are a helpful coding assistant.' },
        { role: 'user', content: 'Older turn 1 ' + 'a'.repeat(3_000) },
        { role: 'assistant', content: 'Older reply 1 ' + 'b'.repeat(3_000) },
        { role: 'user', content: 'Older turn 2 ' + 'c'.repeat(3_000) },
        { role: 'assistant', content: 'Older reply 2 ' + 'd'.repeat(3_000) },
        { role: 'user', content: 'Recent task' },
        { role: 'assistant', content: 'Recent answer' },
      ];
      const distilled = await distillConversation(conv, {
        contextWindow: 4_000,
        reinjectedInstructions: hugeInstructions,
        trackedModifiedFiles: manyModFiles,
        trackedReadFiles: manyReadFiles,
        lineageEntries: lineage,
        callDistiller: async () =>
          '## Task State\nActive\n## Decisions Made\nKeep compact\n## Open Threads\nNone\n## Key References\nsrc/index.ts',
      });
      expect(distilled.usedDistiller).toBe(true);
      expect(distilled.sectionsIncluded).toContain('reinjected-instructions');
      expect(distilled.sectionsIncluded).toContain('tracked-files');
      expect(distilled.sectionsIncluded).toContain('session-lineage');
      // Only last 8 lineage entries preserved
      expect(distilled.summary).toContain(`## Session Lineage\n${lineage.slice(-8).join(' -> ')}`);
      expect(distilled.summary).not.toContain('cmp_step_0');
      expect(distilled.summary).not.toContain('cmp_step_1');
      // Reinjected instructions and tracked files are bounded by bodyBudgetCharsCap (far below raw 12k + 8k)
      expect(distilled.summary.length).toBeLessThan(6_500);
    }

    // ------------------------------------------------------------------
    // 9. [P2-5] classifyProviderFailure does not misclassify HTTP 429 rate limits mentioning a billing URL
    // ------------------------------------------------------------------
    {
      const rateLimitWithBillingUrl = classifyProviderFailure(
        new ProviderHttpError(
          'Rate limit reached for gpt-4.1. Visit https://platform.openai.com/account/billing to increase your tier.',
          { statusCode: 429 },
        ),
      );
      expect(rateLimitWithBillingUrl.category).toBe('rate_limit');
      expect(rateLimitWithBillingUrl.retryable).toBe(true);

      const anthRateLimitUrl = classifyProviderFailure(
        new ProviderHttpError(
          'Too many requests. See https://console.anthropic.com/settings/billing for higher limits.',
          { statusCode: 429 },
        ),
      );
      expect(anthRateLimitUrl.category).toBe('rate_limit');
      expect(anthRateLimitUrl.retryable).toBe(true);

      // Genuine billing failures remain non-retryable 'billing'
      for (const billingMsg of [
        'You exceeded your current quota, please check your plan and billing details.',
        'billing_hard_limit_reached',
        'Your credit balance is too low to access the API.',
        'Account is out of credits.',
        'Insufficient funds on account.',
        'Insufficient credits remaining.',
        'Billing disabled for workspace.',
      ]) {
        const res = classifyProviderFailure(new ProviderHttpError(billingMsg, { statusCode: 429 }));
        expect(res.category).toBe('billing');
        expect(res.retryable).toBe(false);
      }
    }

    // ------------------------------------------------------------------
    // 10. [P3-1] Denied tool calls preserve redacted additionalContext; failed tool executions do not pollute tracked files
    // ------------------------------------------------------------------
    {
      const p3Tools = new ToolRegistry();
      p3Tools.register({
        name: 'write',
        description: 'Writes file',
        riskClass: 'write',
        inputSchema: z.object({ path: z.string(), fail: z.boolean().optional() }),
        describeActivity: (input) => ({ label: 'Write', targetPaths: [(input as { path: string }).path] }),
        execute: async (input) => {
          const inp = input as { path: string; fail?: boolean };
          if (inp.fail) return { ok: false, output: '', error: 'disk read-only' };
          return { ok: true, output: `wrote ${inp.path}` };
        },
      });
      p3Tools.register({
        name: 'edit',
        description: 'Edits file',
        riskClass: 'write',
        inputSchema: z.object({ path: z.string(), fail: z.boolean().optional() }),
        describeActivity: (input) => ({ label: 'Edit', targetPaths: [(input as { path: string }).path] }),
        execute: async (input) => {
          const inp = input as { path: string; fail?: boolean };
          if (inp.fail) return { ok: false, output: '', error: 'patch rejected' };
          return { ok: true, output: `edited ${inp.path}` };
        },
      });
      p3Tools.register({
        name: 'read',
        description: 'Reads file',
        riskClass: 'read',
        inputSchema: z.object({ path: z.string(), fail: z.boolean().optional() }),
        describeActivity: (input) => ({ label: 'Read', targetPaths: [(input as { path: string }).path] }),
        execute: async (input) => {
          const inp = input as { path: string; fail?: boolean };
          if (inp.fail) return { ok: false, output: '', error: 'ENOENT' };
          return { ok: true, output: `read ${inp.path}` };
        },
      });

      const secretNeedle = 'SUPER_SECRET_HOOK_TOKEN_987654';
      const capturedToolMessages: Array<{ role: string; content: string }> = [];
      let compactedHandoffText = '';
      let p3Step = 0;
      const p3Driver = new NativeAgentDriver({
        tools: p3Tools,
        maxRetries: 0,
        dnsLookupFn: publicDns,
        secretValuesProvider: () => [secretNeedle],
        resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-oai-key' }),
        fetchImpl: async (_input, init) => {
          p3Step += 1;
          const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content: string }> };
          if (p3Step === 1) {
            return Response.json({
              choices: [{
                finish_reason: 'tool_calls',
                message: {
                  content: '',
                  tool_calls: [
                    { id: 'c_deny', type: 'function', function: { name: 'write', arguments: JSON.stringify({ path: 'src/denied.ts' }) } },
                    { id: 'c_fail_w', type: 'function', function: { name: 'write', arguments: JSON.stringify({ path: 'src/failed-write.ts', fail: true }) } },
                    { id: 'c_fail_e', type: 'function', function: { name: 'edit', arguments: JSON.stringify({ path: 'src/failed-edit.ts', fail: true }) } },
                    { id: 'c_fail_r', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'src/failed-read.ts', fail: true }) } },
                    { id: 'c_ok_w', type: 'function', function: { name: 'write', arguments: JSON.stringify({ path: 'src/ok-write.ts' }) } },
                    { id: 'c_ok_e', type: 'function', function: { name: 'edit', arguments: JSON.stringify({ path: 'src/ok-edit.ts' }) } },
                    { id: 'c_ok_r', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'src/ok-read.ts' }) } },
                  ],
                },
              }],
            });
          }
          if (p3Step === 2) {
            for (const m of body.messages ?? []) {
              if (m.role === 'tool') capturedToolMessages.push({ role: m.role, content: String(m.content) });
            }
            return Response.json({
              choices: [{ finish_reason: 'stop', message: { content: 'done-p3 ' + 'm'.repeat(24_000) } }],
            });
          }
          if (p3Step === 3) {
            return Response.json({
              choices: [{ finish_reason: 'stop', message: { content: 'mid-turn ' + 'n'.repeat(24_000) } }],
            });
          }
          for (const m of body.messages ?? []) {
            if (typeof m.content === 'string' && m.content.includes('## Tracked Files')) {
              compactedHandoffText = m.content;
            }
          }
          return Response.json({
            choices: [{ finish_reason: 'stop', message: { content: 'post-compact-ok' } }],
          });
        },
      });
      // Set a 16,000-token window (>= SMALL_WINDOW_THRESHOLD) so turn 3 triggers proactive structured compaction emitting ## Tracked Files
      p3Driver.contextWindows.setOverride('openai/gpt-4.1', 16_000);
      const p3Sess = await p3Driver.startSession({
        sessionId: 's-r7-p3-1',
        cwd: '/tmp',
        model: 'openai/gpt-4.1',
        history: [
          { role: 'user', content: 'Earlier user context 1' },
          { role: 'assistant', content: 'Earlier assistant reply 1' },
        ],
      });
      const p3Res = await p3Sess.sendTurn(
        'run tools',
        {
          onDelta: () => {},
          onToolCall: () => {},
          onToolResult: () => {},
          onApproval: async () => true,
          onApprovalDetailed: async (req) => {
            if (req.callId === 'c_deny') {
              return {
                approved: false,
                additionalContext: `Blocked by policy; secret=${secretNeedle}; use src/ok-write.ts instead.`,
              };
            }
            return { approved: true };
          },
        },
        new AbortController().signal,
      );
      expect(p3Res.content).toContain('done-p3');
      // Denied tool message MUST include redacted [Hook context]
      const deniedMsg = capturedToolMessages.find((m) => m.content.includes('Tool execution denied by policy or operator.'));
      expect(deniedMsg).toBeDefined();
      expect(deniedMsg?.content).toContain('[Hook context]');
      expect(deniedMsg?.content).toContain('Blocked by policy;');
      expect(deniedMsg?.content).toContain('use src/ok-write.ts instead.');
      expect(deniedMsg?.content).not.toContain(secretNeedle);

      // Push conversation past proactive compaction threshold (85% of 16,000 tokens)
      await p3Sess.sendTurn(
        'mid turn ' + 'k'.repeat(12_000),
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      // Turn 3 triggers proactive compaction emitting ## Tracked Files:
      // ONLY succeeded tool executions (`src/ok-write.ts`, `src/ok-read.ts`) may appear;
      // failed (`src/failed-write.ts`, `src/failed-read.ts`) and denied (`src/denied.ts`) MUST NOT appear!
      const p3Res3 = await p3Sess.sendTurn(
        'follow up after compaction',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(p3Res3.content).toBe('post-compact-ok');
      expect(compactedHandoffText).toContain('## Tracked Files');
      expect(compactedHandoffText).toContain('src/ok-write.ts');
      expect(compactedHandoffText).toContain('src/ok-edit.ts');
      expect(compactedHandoffText).toContain('src/ok-read.ts');
      expect(compactedHandoffText).not.toContain('src/failed-write.ts');
      expect(compactedHandoffText).not.toContain('src/failed-edit.ts');
      expect(compactedHandoffText).not.toContain('src/failed-read.ts');
      expect(compactedHandoffText).not.toContain('src/denied.ts');

      await p3Sess.stop();
      p3Driver.dispose();
    }
  });

  test('Round 8 Clean-Room Re-Audit regressions: slash discovery prefixing, colon-tag heuristics, premature SSE/Bedrock EOF, failed tracked files, distiller bodyBudget, Gemini thinkingConfig, gemini/google catalog & bare floor, reasoning/claude-v2/HF/denied-reason', async () => {
    const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];
    const encodeBedrockFrame = (headersMap: Record<string, string>, payload: unknown): Uint8Array<ArrayBuffer> => {
      const hdrChunks: Uint8Array[] = [];
      for (const [k, v] of Object.entries(headersMap)) {
        const kb = Buffer.from(k, 'utf8');
        const vb = Buffer.from(v, 'utf8');
        const entry = new Uint8Array(1 + kb.length + 1 + 2 + vb.length);
        let p = 0;
        entry[p++] = kb.length;
        entry.set(kb, p); p += kb.length;
        entry[p++] = 7;
        new DataView(entry.buffer).setUint16(p, vb.length, false); p += 2;
        entry.set(vb, p);
        hdrChunks.push(entry);
      }
      const headersLen = hdrChunks.reduce((s, c) => s + c.length, 0);
      const body = Buffer.from(JSON.stringify(payload), 'utf8');
      const total = 12 + headersLen + body.length + 4;
      const buf = new Uint8Array(total);
      const view = new DataView(buf.buffer);
      view.setUint32(0, total, false);
      view.setUint32(4, headersLen, false);
      let pos = 12;
      for (const c of hdrChunks) { buf.set(c, pos); pos += c.length; }
      buf.set(body, pos);
      return buf;
    };
    const concatFrames = (...frames: Uint8Array[]): Uint8Array<ArrayBuffer> => {
      const total = frames.reduce((s, f) => s + f.length, 0);
      const out = new Uint8Array(total);
      let off = 0;
      for (const f of frames) { out.set(f, off); off += f.length; }
      return out;
    };

    // ------------------------------------------------------------------
    // 1. [P1-1] discoverProviderModels retains <provider>/ prefix for slash-containing model IDs across all 5 discovery paths
    // ------------------------------------------------------------------
    {
      expect(qualifyDiscoveredModelId('openrouter', 'anthropic/claude-sonnet-4')).toBe('openrouter/anthropic/claude-sonnet-4');
      expect(qualifyDiscoveredModelId('openrouter', 'meta-llama/llama-3.3-70b-instruct')).toBe('openrouter/meta-llama/llama-3.3-70b-instruct');
      expect(qualifyDiscoveredModelId('openrouter', 'openrouter/anthropic/claude-sonnet-4')).toBe('openrouter/anthropic/claude-sonnet-4');
      expect(qualifyDiscoveredModelId('openrouter', 'OpenRouter/anthropic/claude-sonnet-4')).toBe('OpenRouter/anthropic/claude-sonnet-4');
      expect(qualifyDiscoveredModelId('together', 'meta-llama/Llama-3.3-70B-Instruct-Turbo')).toBe('together/meta-llama/Llama-3.3-70B-Instruct-Turbo');

      const fakeCodexJwt = makeFakeJwt({
        exp: Math.floor(Date.now() / 1000) + 3600,
        'https://api.openai.com/auth': { chatgpt_account_id: 'acct_r8' },
      });
      const discDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        dnsLookupFn: publicDns,
        env: {
          OPENROUTER_API_KEY: 'or-k',
          TOGETHER_API_KEY: 'tog-k',
          FIREWORKS_API_KEY: 'fw-k',
          DEEPINFRA_API_KEY: 'di-k',
          HUGGINGFACE_API_KEY: 'hf-k',
          NVIDIA_API_KEY: 'nv-k',
          VERCEL_AI_GATEWAY_API_KEY: 'vg-k',
          ANTHROPIC_API_KEY: 'anth-k',
          GEMINI_API_KEY: 'gem-k',
          OPENAI_CODEX_ACCESS_TOKEN: fakeCodexJwt,
          GITHUB_COPILOT_TOKEN: 'ghu_r8_test_token',
        },
        fetchImpl: async (input) => {
          const u = String(input);
          if (u.includes('copilot_internal/v2/token')) {
            return Response.json({
              token: 'cop-session-tok',
              expires_at: Math.floor(Date.now() / 1000) + 3600,
              endpoints: { api: 'https://api.githubcopilot.com' },
            });
          }
          if (u.includes('api.githubcopilot.com/models')) {
            return Response.json({
              data: [
                { id: 'anthropic/claude-sonnet-4', capabilities: { type: 'chat' }, model_picker_enabled: true },
                { id: 'github-copilot/gpt-4.1', capabilities: { type: 'chat' }, model_picker_enabled: true },
              ],
            });
          }
          if (u.includes('chatgpt.com/backend-api/codex/models')) {
            return Response.json({
              models: [
                { slug: 'openai/gpt-5.4-codex' },
                { slug: 'openai-codex/gpt-5-codex' },
              ],
            });
          }
          if (u.includes('api.anthropic.com')) {
            return Response.json({
              data: [
                { id: 'vendor/claude-sonnet-4' },
                { id: 'anthropic/claude-opus-4-6' },
              ],
            });
          }
          if (u.includes('generativelanguage.googleapis.com')) {
            return Response.json({
              models: [
                { name: 'models/partner/gemini-2.5-pro' },
                { name: 'models/google/gemini-2.5-flash' },
              ],
            });
          }
          // OpenAI-compatible multi-vendor routers (OpenRouter, Together, Fireworks, DeepInfra, HF, NVIDIA, Vercel AI Gateway)
          return Response.json({
            data: [
              { id: 'anthropic/claude-sonnet-4' },
              { id: 'meta-llama/llama-3.3-70b-instruct' },
            ],
          });
        },
      });
      expect(await discDriver.discoverProviderModels('openrouter')).toEqual([
        'openrouter/anthropic/claude-sonnet-4',
        'openrouter/meta-llama/llama-3.3-70b-instruct',
      ]);
      expect(await discDriver.discoverProviderModels('together')).toEqual([
        'together/anthropic/claude-sonnet-4',
        'together/meta-llama/llama-3.3-70b-instruct',
      ]);
      expect(await discDriver.discoverProviderModels('fireworks')).toEqual([
        'fireworks/anthropic/claude-sonnet-4',
        'fireworks/meta-llama/llama-3.3-70b-instruct',
      ]);
      expect(await discDriver.discoverProviderModels('deepinfra')).toEqual([
        'deepinfra/anthropic/claude-sonnet-4',
        'deepinfra/meta-llama/llama-3.3-70b-instruct',
      ]);
      expect(await discDriver.discoverProviderModels('huggingface')).toEqual([
        'huggingface/anthropic/claude-sonnet-4',
        'huggingface/meta-llama/llama-3.3-70b-instruct',
      ]);
      expect(await discDriver.discoverProviderModels('nvidia')).toEqual([
        'nvidia/anthropic/claude-sonnet-4',
        'nvidia/meta-llama/llama-3.3-70b-instruct',
      ]);
      expect(await discDriver.discoverProviderModels('vercel-ai-gateway')).toEqual([
        'vercel-ai-gateway/anthropic/claude-sonnet-4',
        'vercel-ai-gateway/meta-llama/llama-3.3-70b-instruct',
      ]);
      expect(await discDriver.discoverProviderModels('openai-codex')).toEqual([
        'openai-codex/openai/gpt-5.4-codex',
        'openai-codex/gpt-5-codex',
      ]);
      expect(await discDriver.discoverProviderModels('anthropic')).toEqual([
        'anthropic/vendor/claude-sonnet-4',
        'anthropic/claude-opus-4-6',
      ]);
      expect(await discDriver.discoverProviderModels('google')).toEqual([
        'google/partner/gemini-2.5-pro',
        'google/gemini-2.5-flash',
      ]);
      expect(await discDriver.discoverProviderModels('github-copilot')).toEqual([
        'github-copilot/anthropic/claude-sonnet-4',
        'github-copilot/gpt-4.1',
      ]);
      discDriver.dispose();
    }

    // ------------------------------------------------------------------
    // 2. [P1-2] Colon-provider heuristics fail closed on unknown colon prefixes while preserving bare model tags & Bedrock IDs
    // ------------------------------------------------------------------
    {
      const envAll = {
        OPENAI_API_KEY: 'oai-k',
        ANTHROPIC_API_KEY: 'anth-k',
        GEMINI_API_KEY: 'gem-k',
      };
      // Unknown colon prefixes MUST parse as explicit provider and fail closed (undefined from defaultResolveEndpoint)
      for (const [model, expectedProvider, expectedBare] of [
        ['claude-proxy:claude-sonnet-4', 'claude-proxy', 'claude-sonnet-4'],
        ['acme:deepseek-v3', 'acme', 'deepseek-v3'],
        ['corp:qwen3-coder', 'corp', 'qwen3-coder'],
        ['internal:custom-model', 'internal', 'custom-model'],
      ] as const) {
        expect(parseProviderModel(model)).toEqual({ provider: expectedProvider, bareModel: expectedBare });
        expect(defaultResolveEndpoint(model, envAll)).toBeUndefined();
      }
      // Bare model tags / size / quantization suffixes MUST remain bare models
      for (const bareModel of [
        'qwen2.5:1.5b',
        'deepseek-r1:1.5b',
        'llama3.2:1.5b',
        'mistral:7b-instruct-v0.3',
        'llama3:latest',
        'qwen3:q4_k_m',
        'gemma3:fp16',
        'llama3:free',
        'gpt-4o:extended',
        'claude-3-7-sonnet:thinking',
      ]) {
        expect(parseProviderModel(bareModel)).toEqual({ bareModel });
      }
      // Bare Bedrock IDs still route to amazon-bedrock
      expect(parseProviderModel('anthropic.claude-3-5-sonnet-20241022-v2:0')).toEqual({
        provider: 'amazon-bedrock',
        bareModel: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
      });
    }

    // ------------------------------------------------------------------
    // 3. [P1-3] Premature EOF on Anthropic SSE, Bedrock EventStream, and OpenAI Responses SSE
    // ------------------------------------------------------------------
    {
      // 3a. Anthropic SSE: pre-token premature EOF retries cleanly and succeeds on attempt 2
      let anthPreAttempts = 0;
      const anthPreDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 2,
        retryBaseDelayMs: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'ant-k' }),
        fetchImpl: async () => {
          anthPreAttempts += 1;
          if (anthPreAttempts === 1) {
            const truncatedSse = `data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 10 } } })}\n\n`;
            return new Response(truncatedSse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
          }
          const okSse = [
            `data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 10 } } })}`,
            `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'anth-eof-recovered' } })}`,
            `data: ${JSON.stringify({ type: 'message_stop' })}`,
            '',
          ].join('\n\n');
          return new Response(okSse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        },
      });
      const anthPreSess = await anthPreDriver.startSession({ sessionId: 's-r8-anth-pre', cwd: '/tmp', model: 'anthropic/claude-sonnet-4' });
      const anthPreRes = await anthPreSess.sendTurn('hi', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
      expect(anthPreAttempts).toBe(2);
      expect(anthPreRes.content).toBe('anth-eof-recovered');
      await anthPreSess.stop();
      anthPreDriver.dispose();

      // 3b. Anthropic SSE: post-token premature EOF throws 502 WITHOUT retrying
      let anthPostAttempts = 0;
      const anthPostDeltas: string[] = [];
      const anthPostDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 2,
        retryBaseDelayMs: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'ant-k' }),
        fetchImpl: async () => {
          anthPostAttempts += 1;
          const partialSse = [
            `data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 10 } } })}`,
            `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial-anth' } })}`,
            '',
          ].join('\n\n');
          return new Response(partialSse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        },
      });
      const anthPostSess = await anthPostDriver.startSession({ sessionId: 's-r8-anth-post', cwd: '/tmp', model: 'anthropic/claude-sonnet-4' });
      let anthPostErr: unknown;
      try {
        await anthPostSess.sendTurn('hi', { onDelta: (d) => anthPostDeltas.push(d), onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
      } catch (e) { anthPostErr = e; }
      expect(anthPostErr).toBeInstanceOf(ProviderHttpError);
      expect((anthPostErr as ProviderHttpError).statusCode).toBe(502);
      expect(anthPostAttempts).toBe(1);
      expect(anthPostDeltas).toEqual(['partial-anth']);
      await anthPostSess.stop();
      anthPostDriver.dispose();

      // 3c. Bedrock EventStream: pre-token premature EOF retries & post-token premature EOF throws 502 without retry
      let brPreAttempts = 0;
      const brPreDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 2,
        retryBaseDelayMs: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'anthropic', baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com', apiKey: 'br-k' }),
        fetchImpl: async () => {
          brPreAttempts += 1;
          if (brPreAttempts === 1) {
            const startOnly = encodeBedrockFrame(
              { ':message-type': 'event', ':event-type': 'chunk' },
              { bytes: Buffer.from(JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 8 } } })).toString('base64') },
            );
            return new Response(startOnly, { status: 200, headers: { 'content-type': 'application/vnd.amazon.eventstream' } });
          }
          const ok = concatFrames(
            encodeBedrockFrame(
              { ':message-type': 'event', ':event-type': 'chunk' },
              { bytes: Buffer.from(JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'br-eof-recovered' } })).toString('base64') },
            ),
            encodeBedrockFrame(
              { ':message-type': 'event', ':event-type': 'chunk' },
              { bytes: Buffer.from(JSON.stringify({ type: 'message_stop' })).toString('base64') },
            ),
          );
          return new Response(ok, { status: 200, headers: { 'content-type': 'application/vnd.amazon.eventstream' } });
        },
      });
      const brPreSess = await brPreDriver.startSession({ sessionId: 's-r8-br-pre', cwd: '/tmp', model: 'amazon-bedrock/anthropic.claude-sonnet-4' });
      const brPreRes = await brPreSess.sendTurn('hi', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
      expect(brPreAttempts).toBe(2);
      expect(brPreRes.content).toBe('br-eof-recovered');
      await brPreSess.stop();
      brPreDriver.dispose();

      let brPostAttempts = 0;
      const brPostDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 2,
        retryBaseDelayMs: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'anthropic', baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com', apiKey: 'br-k' }),
        fetchImpl: async () => {
          brPostAttempts += 1;
          const partial = encodeBedrockFrame(
            { ':message-type': 'event', ':event-type': 'chunk' },
            { bytes: Buffer.from(JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial-br' } })).toString('base64') },
          );
          return new Response(partial, { status: 200, headers: { 'content-type': 'application/vnd.amazon.eventstream' } });
        },
      });
      const brPostSess = await brPostDriver.startSession({ sessionId: 's-r8-br-post', cwd: '/tmp', model: 'amazon-bedrock/anthropic.claude-sonnet-4' });
      let brPostErr: unknown;
      try {
        await brPostSess.sendTurn('hi', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
      } catch (e) { brPostErr = e; }
      expect(brPostErr).toBeInstanceOf(ProviderHttpError);
      expect((brPostErr as ProviderHttpError).statusCode).toBe(502);
      expect(brPostAttempts).toBe(1);
      await brPostSess.stop();
      brPostDriver.dispose();

      // 3d. OpenAI Responses SSE: pre-token premature EOF retries; post-token premature EOF throws 502 without retry
      let respPreAttempts = 0;
      const respPreDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 2,
        retryBaseDelayMs: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'openai-responses', baseUrl: 'https://api.openai.com/v1', apiKey: 'oai-k' }),
        fetchImpl: async () => {
          respPreAttempts += 1;
          if (respPreAttempts === 1) {
            return new Response(`data: ${JSON.stringify({ type: 'response.created', response: { status: 'in_progress' } })}\n\n`, {
              status: 200,
              headers: { 'content-type': 'text/event-stream' },
            });
          }
          const ok = [
            `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'resp-eof-recovered' })}`,
            `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 5, output_tokens: 3 } } })}`,
            '',
          ].join('\n\n');
          return new Response(ok, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        },
      });
      const respPreSess = await respPreDriver.startSession({ sessionId: 's-r8-resp-pre', cwd: '/tmp', model: 'openai-codex/gpt-5.4' });
      const respPreRes = await respPreSess.sendTurn('hi', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
      expect(respPreAttempts).toBe(2);
      expect(respPreRes.content).toBe('resp-eof-recovered');
      await respPreSess.stop();
      respPreDriver.dispose();

      let respPostAttempts = 0;
      const respPostDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 2,
        retryBaseDelayMs: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'openai-responses', baseUrl: 'https://api.openai.com/v1', apiKey: 'oai-k' }),
        fetchImpl: async () => {
          respPostAttempts += 1;
          return new Response(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'partial-resp' })}\n\n`, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          });
        },
      });
      const respPostSess = await respPostDriver.startSession({ sessionId: 's-r8-resp-post', cwd: '/tmp', model: 'openai-codex/gpt-5.4' });
      let respPostErr: unknown;
      try {
        await respPostSess.sendTurn('hi', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
      } catch (e) { respPostErr = e; }
      expect(respPostErr).toBeInstanceOf(ProviderHttpError);
      expect((respPostErr as ProviderHttpError).statusCode).toBe(502);
      expect(respPostAttempts).toBe(1);
      await respPostSess.stop();
      respPostDriver.dispose();
    }

    // ------------------------------------------------------------------
    // 4. [P1-4] extractCumulativeTrackedFiles excludes denied/failed/cancelled/invalid/unknown built-in tool calls
    // ------------------------------------------------------------------
    {
      const tracked = extractCumulativeTrackedFiles([
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            { id: 'call_ok_w', name: 'write', arguments: JSON.stringify({ path: 'src/ok-write.ts' }) },
            { id: 'call_ok_e', name: 'edit', arguments: JSON.stringify({ file_path: 'src/ok-edit.ts' }) },
            { id: 'call_ok_r', name: 'read', arguments: JSON.stringify({ filePath: 'src/ok-read.ts' }) },
            { id: 'call_err_w', name: 'write', arguments: JSON.stringify({ path: 'src/err-write.ts' }) },
            { id: 'call_denied_w', name: 'write', arguments: JSON.stringify({ path: 'src/denied-write.ts' }) },
            { id: 'call_denied_reason', name: 'edit', arguments: JSON.stringify({ path: 'src/denied-reason.ts' }) },
            { id: 'call_cancel_r', name: 'read', arguments: JSON.stringify({ path: 'src/cancelled-read.ts' }) },
            { id: 'call_approval_err', name: 'write', arguments: JSON.stringify({ path: 'src/approval-err.ts' }) },
            { id: 'call_invalid_args', name: 'edit', arguments: JSON.stringify({ path: 'src/invalid-args.ts' }) },
            { id: 'call_invalid_json', name: 'write', arguments: JSON.stringify({ path: 'src/invalid-json.ts' }) },
            { id: 'call_unknown', name: 'read', arguments: JSON.stringify({ path: 'src/unknown-tool.ts' }) },
          ],
        },
        { role: 'tool', toolCallId: 'call_ok_w', toolName: 'write', content: 'Wrote src/ok-write.ts' },
        { role: 'tool', toolCallId: 'call_ok_e', toolName: 'edit', content: 'Edited src/ok-edit.ts' },
        { role: 'tool', toolCallId: 'call_ok_r', toolName: 'read', content: 'export const x = 1;' },
        { role: 'tool', toolCallId: 'call_err_w', toolName: 'write', content: 'Error: EACCES permission denied' },
        { role: 'tool', toolCallId: 'call_denied_w', toolName: 'write', content: 'Tool execution denied by policy or operator.' },
        { role: 'tool', toolCallId: 'call_denied_reason', toolName: 'edit', content: 'Tool execution denied: protected file' },
        { role: 'tool', toolCallId: 'call_cancel_r', toolName: 'read', content: 'Tool execution cancelled: turn aborted.' },
        { role: 'tool', toolCallId: 'call_approval_err', toolName: 'write', content: 'Tool approval error: hook crashed' },
        { role: 'tool', toolCallId: 'call_invalid_args', toolName: 'edit', content: 'Invalid arguments for edit: missing oldText' },
        { role: 'tool', toolCallId: 'call_invalid_json', toolName: 'write', content: 'Invalid JSON arguments for write' },
        { role: 'tool', toolCallId: 'call_unknown', toolName: 'read', content: 'Unknown tool: read' },
      ]);
      expect(tracked.modified).toEqual(['src/ok-write.ts', 'src/ok-edit.ts']);
      expect(tracked.read).toEqual(['src/ok-read.ts']);
    }

    // ------------------------------------------------------------------
    // 5. [P2-1] distillConversation enforces bodyBudget ceiling and falls back to compactStructured
    // ------------------------------------------------------------------
    {
      const hugeConv: CompactableMessage[] = [
        { role: 'system', content: 'System prompt.' },
        { role: 'user', content: 'Turn 1 ' + 'x'.repeat(20_000) },
        { role: 'assistant', content: 'Reply 1 ' + 'y'.repeat(20_000) },
        { role: 'user', content: 'Turn 2 ' + 'z'.repeat(20_000) },
        { role: 'assistant', content: 'Reply 2 ' + 'w'.repeat(20_000) },
        { role: 'user', content: 'Latest short question' },
        { role: 'assistant', content: 'Latest short reply' },
      ];
      const targetWindow = 2_000;
      const sysTokens = estimateConversationTokens([hugeConv[0]!]);
      const expectedBodyBudget = Math.max(1_024, targetWindow - sysTokens);
      // Distiller returns valid headings, smaller than tokensBefore (~20k tokens), YET larger than bodyBudget (~1,990 tokens)
      const bloatedDistilled = [
        '## Task State',
        'A'.repeat(12_000),
        '## Decisions Made',
        'B'.repeat(4_000),
        '## Open Threads',
        'None',
        '## Key References',
        'src/index.ts',
      ].join('\n');
      const res = await distillConversation(hugeConv, {
        contextWindow: targetWindow,
        callDistiller: async () => bloatedDistilled,
      });
      expect(res.usedDistiller).toBe(false);
      const nonSysTokens = estimateConversationTokens(res.messages.filter((m) => m.role !== 'system'));
      expect(nonSysTokens).toBeLessThanOrEqual(expectedBodyBudget);
    }

    // ------------------------------------------------------------------
    // 6. [P2-2] resolveGeminiThinkingConfig & callGemini generation-gated thinkingConfig
    // ------------------------------------------------------------------
    {
      expect(resolveGeminiThinkingConfig('gemini-2.5-pro', undefined)).toBeUndefined();
      expect(resolveGeminiThinkingConfig('gemini-2.5-pro', 'none')).toBeUndefined();
      expect(resolveGeminiThinkingConfig('gemini-2.0-flash', 'high')).toBeUndefined();
      expect(resolveGeminiThinkingConfig('google/gemini-2.0-flash-exp', 'max')).toBeUndefined();
      expect(resolveGeminiThinkingConfig('gemini-1.5-pro', 'high')).toBeUndefined();
      expect(resolveGeminiThinkingConfig('custom-unknown-model', 'high')).toBeUndefined();
      expect(resolveGeminiThinkingConfig('gemini-3-pro', 'low')).toEqual({ thinkingLevel: 'low' });
      expect(resolveGeminiThinkingConfig('gemini-3.0-flash', 'medium')).toEqual({ thinkingLevel: 'medium' });
      expect(resolveGeminiThinkingConfig('google/gemini-3', 'max')).toEqual({ thinkingLevel: 'high' });
      expect(resolveGeminiThinkingConfig('gemini-2.5-flash', 'max')).toEqual({ thinkingBudget: 24_576 });
      expect(resolveGeminiThinkingConfig('gemini-2.5-flash', 'medium')).toEqual({ thinkingBudget: 8_192 });
      expect(resolveGeminiThinkingConfig('gemini-2.5-pro', 'max')).toEqual({ thinkingBudget: 32_768 });
      expect(resolveGeminiThinkingConfig('gemini-2.5-pro', 'high')).toEqual({ thinkingBudget: 16_384 });

      const capturedGeminiBodies: Array<{ model: string; body: Record<string, unknown> }> = [];
      const gemDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'google', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'gem-k' }),
        fetchImpl: async (input, init) => {
          const url = String(input);
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          capturedGeminiBodies.push({ model: url, body });
          return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } }] });
        },
      });
      for (const model of ['google/gemini-2.0-flash', 'google/gemini-3-pro', 'google/gemini-2.5-flash']) {
        const s = await gemDriver.startSession({ sessionId: `s-r8-gem-${model}`, cwd: '/tmp', model, reasoningEffort: 'max' });
        await s.sendTurn('hi', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
        await s.stop();
      }
      gemDriver.dispose();
      expect(capturedGeminiBodies[0]?.body['generationConfig']).toBeUndefined();
      expect(capturedGeminiBodies[1]?.body['generationConfig']).toEqual({ thinkingConfig: { thinkingLevel: 'high' } });
      expect(capturedGeminiBodies[2]?.body['generationConfig']).toEqual({ thinkingConfig: { thinkingBudget: 24_576 } });
    }

    // ------------------------------------------------------------------
    // 7. [P2-3] ContextWindowRegistry & resolveModelPricing 'gemini' <-> 'google' aliasing + bare accepted floor shadowing
    // ------------------------------------------------------------------
    {
      const customRates = { inputPerMTok: 1.11, outputPerMTok: 2.22, contextWindow: 128_000, maxOutputTokens: 8_192 };
      expect(
        resolveModelPricing('gemini/gemini-2.5-pro', { userOverrides: { 'google/gemini-2.5-pro': customRates } }),
      ).toMatchObject({ status: 'priced', source: 'user', rates: customRates });
      expect(
        resolveModelPricing('google:gemini-2.5-pro', { providerServedPricing: { 'gemini/gemini-2.5-pro': customRates } }),
      ).toMatchObject({ status: 'priced', source: 'provider', rates: customRates });

      const reg = new ContextWindowRegistry();
      reg.setOverride('google/gemini-2.5-pro', 256_000);
      expect(reg.resolve('gemini/gemini-2.5-pro').tokens).toBe(256_000);
      expect(reg.resolve('gemini:gemini-2.5-pro').tokens).toBe(256_000);
      reg.setOverride('gemini/gemini-2.5-pro', null);
      expect(reg.resolve('google/gemini-2.5-pro').provenance).toBe('catalog');

      expect(reg.recordContextWindowRejection('google/gemini-2.5-pro', 200_000)).toBe(true);
      expect(reg.resolve('gemini/gemini-2.5-pro')).toMatchObject({ tokens: 200_000, provenance: 'observed_limit' });
      reg.recordAcceptedInputTokens('gemini/gemini-2.5-pro', 300_000);
      expect(reg.resolve('google/gemini-2.5-pro').tokens).toBe(1_048_576);
      expect(reg.snapshot().observed['google/gemini-2.5-pro']).toBeUndefined();

      // Bare accepted floor MUST NOT shadow a provider-qualified observed limit
      const shadowReg = new ContextWindowRegistry();
      shadowReg.recordAcceptedInputTokens('claude-sonnet-4', 250_000);
      expect(shadowReg.resolve('claude-sonnet-4')).toMatchObject({ tokens: 250_000, provenance: 'accepted_floor' });
      expect(shadowReg.recordContextWindowRejection('openrouter/claude-sonnet-4', 100_000)).toBe(true);
      expect(shadowReg.resolve('openrouter/claude-sonnet-4')).toMatchObject({ tokens: 100_000, provenance: 'observed_limit' });
      // Bare model still sees its own accepted floor
      expect(shadowReg.resolve('claude-sonnet-4')).toMatchObject({ tokens: 250_000, provenance: 'accepted_floor' });
      // Provider-qualified accepted floor DOES disprove that provider's observed limit
      shadowReg.recordAcceptedInputTokens('openrouter/claude-sonnet-4', 150_000);
      expect(shadowReg.snapshot().observed['openrouter/claude-sonnet-4']).toBeUndefined();
      expect(shadowReg.resolve('openrouter/claude-sonnet-4')).toMatchObject({ tokens: 250_000, provenance: 'accepted_floor' });
    }

    // ------------------------------------------------------------------
    // 8. [P3-1] OpenAI delta/message `reasoning` fallback, Bedrock claude-v2:1 pre-3.7 classification, case-insensitive HF: prefix, and denied-tool reason propagation
    // ------------------------------------------------------------------
    {
      // 8a. callOpenAiCompatible emits thinking deltas for `reasoning` (both non-SSE and SSE)
      const nonSseThoughts: string[] = [];
      const sseThoughts: string[] = [];
      let oaiMode: 'json' | 'sse' = 'json';
      const reasoningDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'or-k' }),
        fetchImpl: async () => {
          if (oaiMode === 'json') {
            return Response.json({
              choices: [{ finish_reason: 'stop', message: { content: 'ans-json', reasoning: 'think-json' } }],
            });
          }
          const sse = [
            `data: ${JSON.stringify({ choices: [{ delta: { reasoning: 'think-sse-1 ' } }] })}`,
            `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'think-sse-2' } }] })}`,
            `data: ${JSON.stringify({ choices: [{ delta: { content: 'ans-sse' }, finish_reason: 'stop' }] })}`,
            'data: [DONE]',
            '',
          ].join('\n\n');
          return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        },
      });
      const rSess = await reasoningDriver.startSession({ sessionId: 's-r8-reasoning', cwd: '/tmp', model: 'openrouter/deepseek/deepseek-r1' });
      const rJson = await rSess.sendTurn(
        'q1',
        { onDelta: () => {}, onThinkingDelta: (d) => nonSseThoughts.push(d), onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(rJson.content).toBe('ans-json');
      expect(nonSseThoughts).toEqual(['think-json']);
      oaiMode = 'sse';
      const rSse = await rSess.sendTurn(
        'q2',
        { onDelta: () => {}, onThinkingDelta: (d) => sseThoughts.push(d), onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(rSse.content).toBe('ans-sse');
      expect(sseThoughts).toEqual(['think-sse-1 ', 'think-sse-2']);
      await rSess.stop();
      reasoningDriver.dispose();

      // 8b. amazon-bedrock/anthropic.claude-v2:1 classifies as 'none', NOT 'budget'
      expect(resolveAnthropicReasoningParams('amazon-bedrock/anthropic.claude-v2:1', 'high')).toMatchObject({
        mode: 'none',
        thinkingBudget: 0,
      });
      expect(resolveAnthropicReasoningParams('amazon-bedrock/anthropic.claude-v2', 'high')).toMatchObject({
        mode: 'none',
        thinkingBudget: 0,
      });
      expect(resolveAnthropicReasoningParams('claude', 'high')).toMatchObject({
        mode: 'none',
        thinkingBudget: 0,
      });
      expect(resolveAnthropicReasoningParams('anthropic/claude-3-7-sonnet', 'high').mode).toBe('budget');
      expect(resolveAnthropicReasoningParams('anthropic/claude-opus-4-7', 'high').mode).toBe('effort');

      // 8c. Case-insensitive / padded HF: prefix in catalog splitModelKey
      const hfRates = { inputPerMTok: 0.5, outputPerMTok: 1.5, contextWindow: 65_536, maxOutputTokens: 4_096 };
      const hfPricing = resolveModelPricing('  HF:org/custom-model  ', {
        userOverrides: { 'HF:org/custom-model': hfRates },
      });
      expect(hfPricing).toMatchObject({ status: 'priced', source: 'user', rates: hfRates });
      expect(hfPricing.status === 'priced' ? hfPricing.provider : undefined).toBeUndefined();

      // 8d. Denied tool call propagates redacted approvalOutcome.reason + additionalContext
      const denyTools = new ToolRegistry();
      denyTools.register({
        name: 'write',
        description: 'Writes file',
        riskClass: 'write',
        inputSchema: z.object({ path: z.string() }),
        describeActivity: (i) => ({ label: 'Write', targetPaths: [(i as { path: string }).path] }),
        execute: async () => ({ ok: true, output: 'should-not-run' }),
      });
      const reasonSecret = 'DENY_REASON_SECRET_4242';
      const ctxSecret = 'DENY_CTX_SECRET_9999';
      const seenToolResults: Array<{ callId: string; status: string; error?: string | undefined }> = [];
      const capturedDenyMsgs: string[] = [];
      let denyStep = 0;
      const denyDriver = new NativeAgentDriver({
        tools: denyTools,
        maxRetries: 0,
        dnsLookupFn: publicDns,
        secretValuesProvider: () => [reasonSecret, ctxSecret],
        resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'oai-k' }),
        fetchImpl: async (_input, init) => {
          denyStep += 1;
          const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content: string }> };
          if (denyStep === 1) {
            return Response.json({
              choices: [{
                finish_reason: 'tool_calls',
                message: {
                  content: '',
                  tool_calls: [
                    { id: 'd_reason_only', type: 'function', function: { name: 'write', arguments: JSON.stringify({ path: 'a.ts' }) } },
                    { id: 'd_reason_and_ctx', type: 'function', function: { name: 'write', arguments: JSON.stringify({ path: 'b.ts' }) } },
                  ],
                },
              }],
            });
          }
          for (const m of body.messages ?? []) {
            if (m.role === 'tool') capturedDenyMsgs.push(m.content);
          }
          return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'deny-ack' } }] });
        },
      });
      const denySess = await denyDriver.startSession({ sessionId: 's-r8-deny-reason', cwd: '/tmp', model: 'openai/gpt-4.1' });
      const denyRes = await denySess.sendTurn(
        'write both',
        {
          onDelta: () => {},
          onToolCall: () => {},
          onToolResult: (callId, status, _detail, error) => seenToolResults.push({ callId, status, error }),
          onApproval: async () => false,
          onApprovalDetailed: async (req) => {
            if (req.callId === 'd_reason_only') {
              return { approved: false, reason: `Rule R1 blocked (${reasonSecret})` };
            }
            return {
              approved: false,
              reason: `Rule R2 blocked (${reasonSecret})`,
              additionalContext: `Use read-only mode (${ctxSecret})`,
            };
          },
        },
        new AbortController().signal,
      );
      expect(denyRes.content).toBe('deny-ack');
      expect(capturedDenyMsgs).toHaveLength(2);
      expect(capturedDenyMsgs[0]).toContain('Tool execution denied: Rule R1 blocked');
      expect(capturedDenyMsgs[0]).not.toContain(reasonSecret);
      expect(capturedDenyMsgs[0]).not.toContain('[Hook context]');
      expect(capturedDenyMsgs[1]).toContain('Tool execution denied: Rule R2 blocked');
      expect(capturedDenyMsgs[1]).toContain('[Hook context]\nUse read-only mode');
      expect(capturedDenyMsgs[1]).not.toContain(reasonSecret);
      expect(capturedDenyMsgs[1]).not.toContain(ctxSecret);
      expect(seenToolResults.find((r) => r.callId === 'd_reason_only')?.error).toContain('Denied: Rule R1 blocked');
      expect(seenToolResults.find((r) => r.callId === 'd_reason_only')?.error).not.toContain(reasonSecret);
      await denySess.stop();
      denyDriver.dispose();
    }

    // I-R4 #10: onToolResult post-tool additionalContext is propagated into [Hook context] and redacted on both success and catch paths
    {
      const postTools = new ToolRegistry();
      postTools.register({
        name: 'echo_ok',
        description: 'Returns text',
        riskClass: 'read',
        inputSchema: z.object({ msg: z.string() }),
        describeActivity: () => ({ label: 'Echo' }),
        execute: async (i) => ({ ok: true, output: `out:${(i as { msg: string }).msg}` }),
      });
      postTools.register({
        name: 'boom_throw',
        description: 'Throws an error',
        riskClass: 'read',
        inputSchema: z.object({ msg: z.string() }),
        describeActivity: () => ({ label: 'Boom' }),
        execute: async () => {
          throw new Error('tool exploded');
        },
      });
      const postSecret = 'POST_HOOK_SECRET_VALUE_8877';
      const capturedToolMsgs: Array<{ toolCallId?: string | undefined; content: string }> = [];
      let postStep = 0;
      const postDriver = new NativeAgentDriver({
        tools: postTools,
        maxRetries: 0,
        dnsLookupFn: publicDns,
        secretValuesProvider: () => [postSecret],
        resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'oai-k' }),
        fetchImpl: async (_input, init) => {
          postStep += 1;
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            messages?: Array<{ role: string; tool_call_id?: string; content: string }>;
          };
          if (postStep === 1) {
            return Response.json({
              choices: [{
                finish_reason: 'tool_calls',
                message: {
                  content: '',
                  tool_calls: [
                    { id: 'pt_ok', type: 'function', function: { name: 'echo_ok', arguments: JSON.stringify({ msg: 'hello' }) } },
                    { id: 'pt_err', type: 'function', function: { name: 'boom_throw', arguments: JSON.stringify({ msg: 'fail' }) } },
                  ],
                },
              }],
            });
          }
          for (const m of body.messages ?? []) {
            if (m.role === 'tool') capturedToolMsgs.push({ toolCallId: m.tool_call_id, content: m.content });
          }
          return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'post-hook-ack' } }] });
        },
      });
      const postSess = await postDriver.startSession({ sessionId: 's-ir4-post-hook', cwd: '/tmp', model: 'openai/gpt-4.1' });
      const postRes = await postSess.sendTurn(
        'run both tools',
        {
          onDelta: () => {},
          onToolCall: () => {},
          onApproval: async () => true,
          onApprovalDetailed: async (req) => ({
            approved: true,
            ...(req.callId === 'pt_ok' ? { additionalContext: 'pre-hook note' } : {}),
          }),
          onToolResult: async (callId, status) => {
            if (callId === 'pt_ok') return `post-hook note (${status}) leaked=${postSecret}`;
            if (callId === 'pt_err') return `post-hook recovery (${status}) leaked=${postSecret}`;
            return undefined;
          },
        },
        new AbortController().signal,
      );
      expect(postRes.content).toBe('post-hook-ack');
      const okMsg = capturedToolMsgs.find((m) => m.toolCallId === 'pt_ok')?.content ?? '';
      const errMsg = capturedToolMsgs.find((m) => m.toolCallId === 'pt_err')?.content ?? '';
      expect(okMsg).toContain('out:hello');
      expect(okMsg).toContain('[Hook context]\npre-hook note\n\npost-hook note (done)');
      expect(okMsg).not.toContain(postSecret);
      expect(errMsg).toContain('Error: tool exploded');
      expect(errMsg).toContain('[Hook context]\npost-hook recovery (error)');
      expect(errMsg).not.toContain(postSecret);
      await postSess.stop();
      postDriver.dispose();
    }
  });

  test('1 maxContextChars & cache-stable compaction, SSE premature EOF & Gemini BLOCK_REASON_UNSPECIFIED, health clear, setReasoningEffort, atomic reactive beforeCommit, finite cache warming settings', async () => {
    const publicDns = async () => [{ address: '93.184.216.34' }];

    // ---------------------------------------------------------------------
    // 1. [P1-1] No hardcoded 160k ceiling when maxContextChars omitted; CompactionQualityError not bypassed; compactConversationHistory emits user-role summary
    // ---------------------------------------------------------------------
    {
      // 1a. 170,000-char history on a frontier 200k/1M model with default maxContextChars omitted must NOT prematurely compact
      let capturedMsgCount = 0;
      let capturedTotalChars = 0;
      const frontierDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'oai-test' }),
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            messages?: Array<{ role: string; content: string }>;
          };
          const msgs = body.messages ?? [];
          capturedMsgCount = msgs.length;
          capturedTotalChars = msgs.reduce((sum, m) => sum + m.content.length, 0);
          return Response.json({
            choices: [{ finish_reason: 'stop', message: { content: 'frontier-ok' } }],
            usage: { prompt_tokens: 45_000, completion_tokens: 10 },
          });
        },
      });
      // 10 turns * 17,000 chars = 170,000 chars (~42.5k tokens, well under 1M / 200k window)
      const largeHistory = Array.from({ length: 10 }, (_, i) => ({
        role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
        content: `turn-${i}-` + 'A'.repeat(17_000),
      }));
      const frontierSess = await frontierDriver.startSession({
        sessionId: 's-r9-p1-1-frontier',
        cwd: '/tmp',
        model: 'openai/gpt-4.1', // 1M window
        systemPrompt: 'Static system prefix',
        history: largeHistory,
      });
      const fRes = await frontierSess.sendTurn(
        'Check latest state',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(fRes.content).toBe('frontier-ok');
      // system (1) + largeHistory (10) + new user turn (1) = 12 messages intact (> 170,000 chars)
      expect(capturedMsgCount).toBe(12);
      expect(capturedTotalChars).toBeGreaterThan(170_000);
      expect(frontierDriver.compactionSnapshots.list('s-r9-p1-1-frontier').length).toBe(0);
      await frontierSess.stop();
      frontierDriver.dispose();

      // 1b. CompactionQualityError is NOT bypassed by mechanical compactConversationHistory fallback
      let compactionQualityChecked = false;
      const rejectingJudgmentPort = makeStubJudgmentPort((qs) => {
        const out: Record<string, unknown> = {};
        for (const [k, q] of Object.entries(qs)) {
          if (k === 'obligations_lost' || k === 'required_targets_lost') {
            compactionQualityChecked = true;
            out[k] = { type: 'noul', noul: 0.99 };
          } else if (q.type === 'noul') {
            out[k] = { type: 'noul', noul: 0.01 };
          } else if (q.type === 'score') {
            out[k] = { type: 'score', score: 0.05, confidence: 0.95, probabilities: { '0': 0.95, '1': 0.05, '2': 0.0, '3': 0.0 } };
          } else {
            out[k] = { type: 'choice', choice: 'contradicts', confidence: 0.96, probabilities: { supports: 0.02, contradicts: 0.96, says_nothing: 0.02 } };
          }
        }
        return out;
      });
      let qualityCapturedMsgs: Array<{ role: string; content: string }> = [];
      const qualityDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        maxContextChars: 400, // Explicit char budget exceeded
        judgmentPort: rejectingJudgmentPort,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'oai-test' }),
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            messages?: Array<{ role: string; content: string }>;
          };
          qualityCapturedMsgs = body.messages ?? [];
          return Response.json({
            choices: [{ finish_reason: 'stop', message: { content: 'quality-floor-respected' } }],
          });
        },
      });
      const richHistory = Array.from({ length: 12 }, (_, i) => ({
        role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
        content: `obligation-${i}: must keep src/file-${i}.ts intact ` + 'Q'.repeat(80),
      }));
      const qualitySess = await qualityDriver.startSession({
        sessionId: 's-r9-p1-1-quality',
        cwd: '/tmp',
        model: 'openai/gpt-4.1',
        history: richHistory,
      });
      const qRes = await qualitySess.sendTurn(
        'proceed carefully',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(qRes.content).toBe('quality-floor-respected');
      expect(compactionQualityChecked).toBe(true);
      // All 12 history turns + 1 user turn = 13 must remain un-bypassed, with no mechanical summary injected
      expect(qualityCapturedMsgs.length).toBe(13);
      expect(qualityCapturedMsgs.some((m) => m.content.includes('Earlier conversation summary'))).toBe(false);
      await qualitySess.stop();
      qualityDriver.dispose();

      // 1c. compactConversationHistory emits role:'user' summary + assistant bridge, never injecting role:'system'
      const rawMsgs = [
        { role: 'system' as const, content: 'Immutable system prompt' },
        ...Array.from({ length: 10 }, (_, i) => ({
          role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
          content: `msg-${i}-` + 'Z'.repeat(200),
        })),
      ];
      const compacted = compactConversationHistory(rawMsgs, 500);
      expect(compacted.filter((m) => m.role === 'system')).toEqual([
        { role: 'system', content: 'Immutable system prompt' },
      ]);
      expect(compacted[1]?.role).toBe('user');
      expect(compacted[1]?.content).toContain('Earlier conversation summary');
      expect(compacted[2]?.role).toBe('assistant');
      expect(compacted[2]?.content).toBe('Understood, continuing with that context.');
      expect(compacted[3]?.role).toBe('user');
      // Confirm no adjacent duplicate user/user roles
      for (let i = 1; i < compacted.length; i += 1) {
        if (compacted[i - 1]?.role === 'user') {
          expect(compacted[i]?.role).not.toBe('user');
        }
      }
    }

    // ---------------------------------------------------------------------
    // 2. [P1-2] Truncated/empty 200 OK SSE streams throw retryable 502 on Gemini & OpenAI-compatible + Gemini BLOCK_REASON_UNSPECIFIED
    // ---------------------------------------------------------------------
    {
      const enc = new TextEncoder();
      const sseResponse = (body: string) =>
        new Response(
          new ReadableStream({
            start(c) {
              if (body.length > 0) c.enqueue(enc.encode(body));
              c.close();
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );

      // 2a. OpenAI-compatible empty 200 SSE stream retries via withRetry and succeeds on attempt 2
      let oaiAttempts = 0;
      const oaiRetryDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 1,
        retryBaseDelayMs: 1,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'oai-k' }),
        fetchImpl: async () => {
          oaiAttempts += 1;
          if (oaiAttempts === 1) {
            // Empty / truncated 200 OK SSE without [DONE] and without finish_reason
            return sseResponse('');
          }
          return sseResponse(
            `data: ${JSON.stringify({ choices: [{ delta: { content: 'recovered-oai' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
          );
        },
      });
      const oaiSess = await oaiRetryDriver.startSession({ sessionId: 's-r9-p1-2-oai', cwd: '/tmp', model: 'openai/gpt-4.1' });
      const oaiRes = await oaiSess.sendTurn(
        'hello',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(oaiAttempts).toBe(2);
      expect(oaiRes.content).toBe('recovered-oai');
      await oaiSess.stop();
      oaiRetryDriver.dispose();

      // 2b. OpenAI-compatible truncated SSE with maxRetries: 0 fails with ProviderHttpError statusCode 502
      const oaiFailDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'oai-k' }),
        fetchImpl: async () => sseResponse(`data: ${JSON.stringify({ choices: [{ delta: {} }] })}\n\n`),
      });
      const oaiFailSess = await oaiFailDriver.startSession({ sessionId: 's-r9-p1-2-oai-fail', cwd: '/tmp', model: 'openai/gpt-4.1' });
      let oaiErr: unknown;
      try {
        await oaiFailSess.sendTurn(
          'hello',
          { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
          new AbortController().signal,
        );
      } catch (err) {
        oaiErr = err;
      }
      expect(oaiErr).toBeInstanceOf(ProviderHttpError);
      expect((oaiErr as ProviderHttpError).statusCode).toBe(502);
      await oaiFailSess.stop();
      oaiFailDriver.dispose();

      // 2c. Gemini empty/truncated 200 OK SSE stream throws retryable 502 and recovers on retry; BLOCK_REASON_UNSPECIFIED does NOT fail
      let gemAttempts = 0;
      const gemRetryDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 1,
        retryBaseDelayMs: 1,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'google', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'gem-k' }),
        fetchImpl: async () => {
          gemAttempts += 1;
          if (gemAttempts === 1) {
            // Truncated SSE with no finishReason (and FINISH_REASON_UNSPECIFIED is non-terminal)
            return sseResponse(
              `data: ${JSON.stringify({ candidates: [{ finishReason: 'FINISH_REASON_UNSPECIFIED', content: { parts: [] } }] })}\n\n`,
            );
          }
          // Attempt 2: includes BLOCK_REASON_UNSPECIFIED chunk (must NOT fail) followed by valid STOP candidate
          return sseResponse([
            `data: ${JSON.stringify({ promptFeedback: { blockReason: 'BLOCK_REASON_UNSPECIFIED' } })}\n\n`,
            `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'recovered-gemini' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } })}\n\n`,
          ].join(''));
        },
      });
      const gemSess = await gemRetryDriver.startSession({ sessionId: 's-r9-p1-2-gem', cwd: '/tmp', model: 'google/gemini-2.5-pro' });
      const gemRes = await gemSess.sendTurn(
        'hello gemini',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(gemAttempts).toBe(2);
      expect(gemRes.content).toBe('recovered-gemini');
      await gemSess.stop();
      gemRetryDriver.dispose();

      // 2d. Gemini empty 200 SSE stream with maxRetries: 0 fails with ProviderHttpError 502
      const gemFailDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'google', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'gem-k' }),
        fetchImpl: async () => sseResponse(''),
      });
      const gemFailSess = await gemFailDriver.startSession({ sessionId: 's-r9-p1-2-gem-fail', cwd: '/tmp', model: 'google/gemini-2.5-pro' });
      let gemErr: unknown;
      try {
        await gemFailSess.sendTurn(
          'hello gemini',
          { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
          new AbortController().signal,
        );
      } catch (err) {
        gemErr = err;
      }
      expect(gemErr).toBeInstanceOf(ProviderHttpError);
      expect((gemErr as ProviderHttpError).statusCode).toBe(502);
      await gemFailSess.stop();
      gemFailDriver.dispose();
    }

    // ---------------------------------------------------------------------
    // 3. [P2-2] ProviderHealthTracker.clearProvider() & clearAll()
    // ---------------------------------------------------------------------
    {
      const health = new ProviderHealthTracker();
      const t0 = 1_700_000_000_000;
      health.recordCallOutcome('google', new ProviderHttpError('unauthorized', { statusCode: 401 }), t0);
      health.recordCallOutcome('openai', new ProviderHttpError('rate limit', { statusCode: 429 }), t0);
      expect(health.getProviderStatus('google', t0)?.status).toBe('auth_error');
      expect(health.getProviderStatus('openai', t0)?.status).toBe('rate_limited');

      // clearProvider clears auth_error immediately (including 'gemini' -> 'google' normalization) and wakes nextChange()
      let waiterWoke = false;
      const waiter1 = health.nextChange(undefined, t0).then(() => {
        waiterWoke = true;
      });
      health.clearProvider('gemini');
      await waiter1;
      expect(waiterWoke).toBe(true);
      expect(health.getProviderStatus('google', t0)).toBeUndefined();
      expect(health.getProviderStatus('openai', t0)?.status).toBe('rate_limited');

      // clearAll clears all remaining holds and wakes waiters
      health.recordCallOutcome('anthropic', new ProviderHttpError('forbidden', { statusCode: 403 }), t0);
      let waiter2Woke = false;
      const waiter2 = health.nextChange(undefined, t0).then(() => {
        waiter2Woke = true;
      });
      health.clearAll();
      await waiter2;
      expect(waiter2Woke).toBe(true);
      expect(health.readHealth(t0)).toEqual({});
      // Idempotent no-ops when already clear
      health.clearProvider('openai');
      health.clearAll();
      expect(health.readHealth(t0)).toEqual({});
    }

    // ---------------------------------------------------------------------
    // 4. [P2-3] NativeAgentDriver mutable reasoningEffort via setReasoningEffort()
    // ---------------------------------------------------------------------
    {
      const capturedBodies: Array<Record<string, unknown>> = [];
      const effortDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'oai-k' }),
        fetchImpl: async (_url, init) => {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          capturedBodies.push(parsed);
          return Response.json({
            choices: [{ finish_reason: 'stop', message: { content: `reply-${capturedBodies.length}` } }],
          });
        },
      });
      const effortSess = await effortDriver.startSession({
        sessionId: 's-r9-p2-3-effort',
        cwd: '/tmp',
        model: 'openai/gpt-5',
        reasoningEffort: 'low',
      });
      await effortSess.sendTurn(
        'first turn prompt',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(capturedBodies[0]?.['reasoning_effort']).toBe('low');

      effortSess.setReasoningEffort('high');
      await effortSess.sendTurn(
        'second turn prompt',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(capturedBodies[1]?.['reasoning_effort']).toBe('high');
      // Conversation history from Turn 1 is preserved across reasoningEffort update
      const turn2Messages = capturedBodies[1]?.['messages'] as Array<{ role: string; content: string }>;
      expect(turn2Messages.some((m) => m.role === 'user' && m.content === 'first turn prompt')).toBe(true);
      expect(turn2Messages.some((m) => m.role === 'assistant' && m.content === 'reply-1')).toBe(true);
      expect(turn2Messages.some((m) => m.role === 'user' && m.content === 'second turn prompt')).toBe(true);

      effortSess.setReasoningEffort('none');
      await effortSess.sendTurn(
        'third turn prompt',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(capturedBodies[2]?.['reasoning_effort']).toBeUndefined();
      await effortSess.stop();
      effortDriver.dispose();
    }

    // ---------------------------------------------------------------------
    // 5. [P3-1] Atomic reactive HTTP 400 compaction via beforeCommit hook
    // ---------------------------------------------------------------------
    {
      // 5a. Direct CompactionManager.run beforeCommit unit proof
      const snapStore = new CompactionSnapshotStore();
      const mgr = new CompactionManager({
        sessionId: 's-r9-p3-1-mgr',
        contextWindow: 16_000,
        snapshotStore: snapStore,
      });
      const sampleMsgs: CompactableMessage[] = Array.from({ length: 12 }, (_, i) => ({
        role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
        content: `history-${i}: ` + 'M'.repeat(400),
      }));
      await expect(
        mgr.run({
          messages: sampleMsgs,
          strategy: 'reactive',
          trigger: 'prompt_too_long',
          beforeCommit: async () => {
            throw new ProviderHttpError('still too long', { statusCode: 400 });
          },
        }),
      ).rejects.toThrow('still too long');
      expect(snapStore.list('s-r9-p3-1-mgr').length).toBe(0);
      expect(mgr.lastCommit).toBeNull();
      expect(mgr.state).toBe('idle');

      // When beforeCommit succeeds, snapshot and lineage commit cleanly
      let receivedCompactedCount = 0;
      const okOutcome = await mgr.run({
        messages: sampleMsgs,
        strategy: 'reactive',
        trigger: 'prompt_too_long',
        beforeCommit: async (compacted) => {
          receivedCompactedCount = compacted.length;
        },
      });
      expect(receivedCompactedCount).toBeGreaterThan(0);
      expect(okOutcome.snapshot).toBeDefined();
      expect(snapStore.list('s-r9-p3-1-mgr').length).toBe(1);
      expect(mgr.lastCommit).not.toBeNull();
      expect(mgr.lastCommit?.checkpointId).toBe(okOutcome.commit?.checkpointId);
      mgr.dispose();

      // 5b. NativeAgentDriver end-to-end: failed reactive HTTP 400 retry persists ZERO phantom snapshot
      let failReactiveCalls = 0;
      const reactiveFailDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'oai-k' }),
        fetchImpl: async () => {
          failReactiveCalls += 1;
          return new Response(
            JSON.stringify({
              error: {
                message: 'This model maximum context length is 8192 tokens. However, your messages resulted in 12000 tokens.',
                code: 'context_length_exceeded',
              },
            }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          );
        },
      });
      const reactiveFailSess = await reactiveFailDriver.startSession({
        sessionId: 's-r9-p3-1-fail',
        cwd: '/tmp',
        model: 'openai/gpt-4.1',
        history: Array.from({ length: 10 }, (_, i) => ({
          role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
          content: `turn-${i}-` + 'X'.repeat(500),
        })),
      });
      await expect(
        reactiveFailSess.sendTurn(
          'trigger failing reactive retry',
          { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
          new AbortController().signal,
        ),
      ).rejects.toThrow();
      expect(failReactiveCalls).toBe(2); // initial 400 + compacted retry 400
      expect(reactiveFailDriver.compactionSnapshots.list('s-r9-p3-1-fail').length).toBe(0);
      await reactiveFailSess.stop();
      reactiveFailDriver.dispose();

      // 5c. NativeAgentDriver end-to-end: successful reactive HTTP 400 retry persists snapshot cleanly
      let okReactiveCalls = 0;
      const reactiveOkDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'oai-k' }),
        fetchImpl: async () => {
          okReactiveCalls += 1;
          if (okReactiveCalls === 1) {
            return new Response(
              JSON.stringify({
                error: {
                  message: 'This model maximum context length is 8192 tokens. However, your messages resulted in 12000 tokens.',
                  code: 'context_length_exceeded',
                },
              }),
              { status: 400, headers: { 'content-type': 'application/json' } },
            );
          }
          return Response.json({
            choices: [{ finish_reason: 'stop', message: { content: 'reactive-retry-succeeded' } }],
          });
        },
      });
      const reactiveOkSess = await reactiveOkDriver.startSession({
        sessionId: 's-r9-p3-1-ok',
        cwd: '/tmp',
        model: 'openai/gpt-4.1',
        history: Array.from({ length: 10 }, (_, i) => ({
          role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
          content: `turn-${i}-` + 'Y'.repeat(500),
        })),
      });
      const rOkRes = await reactiveOkSess.sendTurn(
        'trigger succeeding reactive retry',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(okReactiveCalls).toBe(2);
      expect(rOkRes.content).toBe('reactive-retry-succeeded');
      expect(reactiveOkDriver.compactionSnapshots.list('s-r9-p3-1-ok').length).toBe(1);
      await reactiveOkSess.stop();
      reactiveOkDriver.dispose();
    }

    // ---------------------------------------------------------------------
    // 6. [P3-2] normalizePromptCacheWarmingSettings Number.isFinite guard
    // ---------------------------------------------------------------------
    {
      const fromNaN = normalizePromptCacheWarmingSettings({
        enabled: true,
        maxIdleWindowMinutes: Number.NaN,
        intervalMinutes: Number.NaN,
      });
      expect(fromNaN).toEqual({
        enabled: true,
        maxIdleWindowMinutes: DEFAULT_PROMPT_CACHE_WARMING_SETTINGS.maxIdleWindowMinutes,
        intervalMinutes: DEFAULT_PROMPT_CACHE_WARMING_SETTINGS.intervalMinutes,
      });

      const fromPosInf = normalizePromptCacheWarmingSettings({
        enabled: true,
        maxIdleWindowMinutes: Number.POSITIVE_INFINITY,
        intervalMinutes: Number.POSITIVE_INFINITY,
      });
      expect(fromPosInf).toEqual({
        enabled: true,
        maxIdleWindowMinutes: DEFAULT_PROMPT_CACHE_WARMING_SETTINGS.maxIdleWindowMinutes,
        intervalMinutes: DEFAULT_PROMPT_CACHE_WARMING_SETTINGS.intervalMinutes,
      });

      const fromNegInf = normalizePromptCacheWarmingSettings({
        enabled: false,
        maxIdleWindowMinutes: Number.NEGATIVE_INFINITY,
        intervalMinutes: Number.NEGATIVE_INFINITY,
      });
      expect(fromNegInf).toEqual({
        enabled: false,
        maxIdleWindowMinutes: DEFAULT_PROMPT_CACHE_WARMING_SETTINGS.maxIdleWindowMinutes,
        intervalMinutes: DEFAULT_PROMPT_CACHE_WARMING_SETTINGS.intervalMinutes,
      });

      // Valid finite bounds still clamp properly (ceiling 30, floor 1, interval <= maxIdle)
      expect(normalizePromptCacheWarmingSettings({ enabled: true, maxIdleWindowMinutes: 999, intervalMinutes: 25 })).toEqual({
        enabled: true,
        maxIdleWindowMinutes: 30,
        intervalMinutes: 15,
      });
      expect(normalizePromptCacheWarmingSettings({ enabled: true, maxIdleWindowMinutes: 3, intervalMinutes: 10 })).toEqual({
        enabled: true,
        maxIdleWindowMinutes: 3,
        intervalMinutes: 3,
      });

      // Sibling PromptCacheWarmer constructor guard with NaN/Infinity options: idle ceiling still enforced at default 15 min
      let fakeNow = 1_700_000_000_000;
      const warmer = new PromptCacheWarmer({
        settings: { enabled: true, maxIdleWindowMinutes: Number.NaN, intervalMinutes: Number.POSITIVE_INFINITY },
        maxMissStreak: Number.NaN,
        minExpectedValueRatio: Number.POSITIVE_INFINITY,
        minCacheableTokens: Number.NEGATIVE_INFINITY,
        getCacheableTokens: () => 2_048,
        getEstimatedPingCostUsd: () => 0.005,
        getEstimatedSavingsUsd: () => 0.02,
        now: () => fakeNow,
        ping: async () => ({ cacheHit: true }),
      });
      fakeNow += 5 * 60_000;
      expect(await warmer.tick()).toEqual({ warmed: true, cacheHit: true });
      fakeNow += 11 * 60_000; // 16 min total > 15 min default maxIdleWindowMinutes
      expect(await warmer.tick()).toEqual({ warmed: false, reason: 'idle-window-expired' });
      warmer.dispose();
    }
  });

  test('warmer post-await race, Gemini cache scoping + 403 retry, Anthropic delta zero-clobber, ADC env HOME, and unauthenticated Copilot discovery', async () => {
    const publicDns = async () => [{ address: '93.184.216.34' }];

    // ---------------------------------------------------------------------
    // Finding 1 [P1]: PromptCacheWarmer.ping post-await race & null-deref
    // ---------------------------------------------------------------------
    {
      let dnsCalls = 0;
      let releaseWarmDns!: () => void;
      let warmDnsStarted!: () => void;
      const warmDnsGate = new Promise<void>((r) => { releaseWarmDns = r; });
      const warmDnsStartedPromise = new Promise<void>((r) => { warmDnsStarted = r; });
      let fetchCalls = 0;

      const raceDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        dnsLookupFn: async () => {
          dnsCalls += 1;
          if (dnsCalls === 2) {
            warmDnsStarted();
            await warmDnsGate;
            throw new Error('transient dns failure during warm');
          }
          return [{ address: '93.184.216.34' }];
        },
        promptCacheWarming: { enabled: true, intervalMinutes: 4, maxIdleWindowMinutes: 15 },
        resolveEndpoint: () => ({ kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'ant-warm-r15' }),
        fetchImpl: async () => {
          fetchCalls += 1;
          return Response.json({
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: 'turn-1-ok' }],
            usage: { input_tokens: 2_000, output_tokens: 10 },
          });
        },
      });
      const sess = await raceDriver.startSession({
        sessionId: 's-r15-warm-race',
        cwd: '/tmp',
        model: 'anthropic/claude-sonnet-4',
        systemPrompt: 'S'.repeat(6_000),
      });
      await sess.sendTurn(
        'hello',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(fetchCalls).toBe(1);
      const warmers = [...(raceDriver as unknown as { activeWarmers: Set<PromptCacheWarmer> }).activeWarmers];
      expect(warmers.length).toBe(1);

      // Start warming tick -> pauses inside resolveLiveEndpoint() DNS lookup (call #2)
      const tickPromise = warmers[0]!.tick();
      await warmDnsStartedPromise;
      // Switch model while resolveLiveEndpoint is awaited -> sets lastWarmEndpoint = null!
      await sess.setModel!('anthropic/claude-opus-4');
      releaseWarmDns();

      // Must NOT throw TypeError on null lastWarmEndpoint, and must NOT send an Anthropic ping fetch!
      const tickRes = await tickPromise;
      expect(tickRes).toEqual({ warmed: false, reason: 'paused' });
      expect(fetchCalls).toBe(1);

      // Race B: session closes / turn starts during resolveLiveEndpoint while resolveLiveEndpoint succeeds
      let dnsCallsB = 0;
      let releaseWarmDnsB!: () => void;
      let warmDnsStartedB!: () => void;
      const warmDnsGateB = new Promise<void>((r) => { releaseWarmDnsB = r; });
      const warmDnsStartedPromiseB = new Promise<void>((r) => { warmDnsStartedB = r; });
      let fetchCallsB = 0;

      const raceDriverB = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        dnsLookupFn: async () => {
          dnsCallsB += 1;
          if (dnsCallsB === 2) {
            warmDnsStartedB();
            await warmDnsGateB;
          }
          return [{ address: '93.184.216.34' }];
        },
        promptCacheWarming: { enabled: true, intervalMinutes: 4, maxIdleWindowMinutes: 15 },
        resolveEndpoint: () => ({ kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'ant-warm-r15-b' }),
        fetchImpl: async () => {
          fetchCallsB += 1;
          return Response.json({
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: 'turn-b-ok' }],
            usage: { input_tokens: 2_000, output_tokens: 10 },
          });
        },
      });
      const sessB = await raceDriverB.startSession({
        sessionId: 's-r15-warm-race-b',
        cwd: '/tmp',
        model: 'anthropic/claude-sonnet-4',
        systemPrompt: 'S'.repeat(6_000),
      });
      await sessB.sendTurn(
        'hello b',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(fetchCallsB).toBe(1);
      const warmersB = [...(raceDriverB as unknown as { activeWarmers: Set<PromptCacheWarmer> }).activeWarmers];
      const tickPromiseB = warmersB[0]!.tick();
      await warmDnsStartedPromiseB;
      await sessB.stop();
      releaseWarmDnsB();
      await tickPromiseB;
      expect(fetchCallsB).toBe(1);

      await sess.stop();
      raceDriver.dispose();
      raceDriverB.dispose();
    }

    // ---------------------------------------------------------------------
    // Finding 2 [P1]: GeminiExplicitCacheManager baseUrl+apiKey scoping AND callGemini HTTP 403 invalidation/retry
    // ---------------------------------------------------------------------
    {
      const mgr = new GeminiExplicitCacheManager();
      const sys = 'G'.repeat(90_000);
      const contentKey = mgr.computeKey('gemini-2.5-pro', sys, []);
      const scopedA1 = mgr.computeScopedKey('https://generativelanguage.googleapis.com/v1beta', 'key-A', contentKey);
      const scopedA2 = mgr.computeScopedKey('https://generativelanguage.googleapis.com/v1beta', 'key-B', contentKey);
      const scopedB1 = mgr.computeScopedKey('https://proxy.example.com/v1beta', 'key-A', contentKey);
      expect(scopedA1).not.toBe(scopedA2);
      expect(scopedA1).not.toBe(scopedB1);
      expect(scopedA2).not.toBe(scopedB1);

      let createSeq = 0;
      const cacheFetch = async (): Promise<Response> => {
        createSeq += 1;
        return Response.json({ name: `cachedContents/scoped_${createSeq}`, expireTime: '2099-01-01T00:00:00Z' });
      };
      // Scope (urlA, keyA): first sight records seenOnce, second creates cachedContents/scoped_1
      expect(await mgr.resolveOrCreate({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'key-A', model: 'gemini-2.5-pro', systemPrompt: sys, fetchImpl: cacheFetch })).toBeUndefined();
      expect(await mgr.resolveOrCreate({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'key-A', model: 'gemini-2.5-pro', systemPrompt: sys, fetchImpl: cacheFetch })).toBe('cachedContents/scoped_1');

      // Different apiKey on same baseUrl + content must NOT reuse scoped_1!
      expect(await mgr.resolveOrCreate({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'key-B', model: 'gemini-2.5-pro', systemPrompt: sys, fetchImpl: cacheFetch })).toBeUndefined();
      expect(await mgr.resolveOrCreate({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'key-B', model: 'gemini-2.5-pro', systemPrompt: sys, fetchImpl: cacheFetch })).toBe('cachedContents/scoped_2');

      // Different baseUrl on same apiKey + content must NOT reuse scoped_1 or scoped_2!
      expect(await mgr.resolveOrCreate({ baseUrl: 'https://proxy.example.com/v1beta', apiKey: 'key-A', model: 'gemini-2.5-pro', systemPrompt: sys, fetchImpl: cacheFetch })).toBeUndefined();
      expect(await mgr.resolveOrCreate({ baseUrl: 'https://proxy.example.com/v1beta', apiKey: 'key-A', model: 'gemini-2.5-pro', systemPrompt: sys, fetchImpl: cacheFetch })).toBe('cachedContents/scoped_3');

      // invalidateByName evicts the target entry while preserving others
      mgr.invalidateByName('cachedContents/scoped_2', { baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'key-B' });
      expect(await mgr.resolveOrCreate({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'key-A', model: 'gemini-2.5-pro', systemPrompt: sys, fetchImpl: cacheFetch })).toBe('cachedContents/scoped_1');
      expect(await mgr.resolveOrCreate({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'key-B', model: 'gemini-2.5-pro', systemPrompt: sys, fetchImpl: cacheFetch })).toBe('cachedContents/scoped_4');

      // callGemini HTTP 403 cachedContent permission error -> invalidate cache & retry uncached
      const sentBodies: Array<Record<string, unknown>> = [];
      let genAttempt = 0;
      const gem403Driver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'google', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'gem-key-403' }),
        fetchImpl: async (url, init) => {
          const u = String(url);
          if (u.endsWith('/cachedContents')) {
            return Response.json({ name: 'cachedContents/perm_403', expireTime: '2099-01-01T00:00:00Z' });
          }
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          sentBodies.push(body);
          genAttempt += 1;
          if (genAttempt === 2 && body['cachedContent'] === 'cachedContents/perm_403') {
            return new Response(
              JSON.stringify({ error: { code: 403, message: 'Permission denied on cachedContent cachedContents/perm_403' } }),
              { status: 403, headers: { 'content-type': 'application/json' } },
            );
          }
          return Response.json({
            candidates: [{ content: { parts: [{ text: `ok-${genAttempt}` }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10 },
          });
        },
      });
      const gemSess = await gem403Driver.startSession({
        sessionId: 's-r15-gem-403',
        cwd: '/tmp',
        model: 'google/gemini-2.5-pro',
        systemPrompt: sys,
      });
      const noopCb = { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true };
      // Turn 1: records seenOnce (uncached)
      const t1 = await gemSess.sendTurn('turn 1', noopCb, new AbortController().signal);
      expect(t1.content).toBe('ok-1');
      // Turn 2: creates cachedContents/perm_403 -> gets 403 permission error -> invalidates & retries uncached!
      const t2 = await gemSess.sendTurn('turn 2', noopCb, new AbortController().signal);
      expect(t2.content).toBe('ok-3');
      expect(sentBodies.length).toBe(3);
      expect(sentBodies[1]!['cachedContent']).toBe('cachedContents/perm_403');
      expect(sentBodies[2]!['cachedContent']).toBeUndefined();
      expect(sentBodies[2]!['systemInstruction']).toBeDefined();
      await gemSess.stop();
      gem403Driver.dispose();
    }

    // ---------------------------------------------------------------------
    // Finding 4 [P2]: applyAnthropicUsage does not zero-clobber on message_delta
    // ---------------------------------------------------------------------
    {
      const makeSse = (events: Array<Record<string, unknown>>): Response => {
        const payload = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');
        return new Response(payload, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      };

      let turnIdx = 0;
      const anthDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'ant-delta-r15' }),
        fetchImpl: async () => {
          turnIdx += 1;
          if (turnIdx === 1) {
            return makeSse([
              {
                type: 'message_start',
                message: {
                  usage: {
                    input_tokens: 1_200,
                    output_tokens: 5,
                    cache_read_input_tokens: 800,
                    cache_creation_input_tokens: 300,
                    cache_creation: { ephemeral_1h_input_tokens: 150 },
                  },
                },
              },
              { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'preserved-usage' } },
              {
                type: 'message_delta',
                delta: { stop_reason: 'end_turn' },
                usage: {
                  input_tokens: 0,
                  output_tokens: 42,
                  cache_read_input_tokens: 0,
                  cache_creation_input_tokens: 0,
                  cache_creation: { ephemeral_1h_input_tokens: 0 },
                },
              },
              { type: 'message_stop' },
            ]);
          }
          // Turn 2: non-zero cumulative delta updates DO apply
          return makeSse([
            {
              type: 'message_start',
              message: {
                usage: { input_tokens: 500, output_tokens: 1, cache_read_input_tokens: 100 },
              },
            },
            { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'updated-usage' } },
            {
              type: 'message_delta',
              delta: { stop_reason: 'end_turn' },
              usage: { input_tokens: 550, output_tokens: 25, cache_read_input_tokens: 120 },
            },
            { type: 'message_stop' },
          ]);
        },
      });
      const anthSess = await anthDriver.startSession({ sessionId: 's-r15-anth-usage', cwd: '/tmp', model: 'anthropic/claude-sonnet-4' });
      const noopCb = { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true };
      const r1 = await anthSess.sendTurn('zero delta check', noopCb, new AbortController().signal);
      expect(r1.content).toBe('preserved-usage');
      // totalInputTokens = inputTokens (1200) + cacheReadTokens (800) + cacheWriteTokens (300) = 2300
      expect(r1.usage?.inputTokens).toBe(2_300);
      expect(r1.usage?.outputTokens).toBe(42);
      expect(r1.usage?.cacheReadTokens).toBe(800);
      const expectedCost1 = computeUsageCostUsd('anthropic/claude-sonnet-4', {
        inputTokens: 1_200,
        outputTokens: 42,
        cacheReadTokens: 800,
        cacheWriteTokens: 300,
        cacheWriteLongTokens: 150,
      });
      expect(r1.usage?.costUsd).toBeCloseTo(expectedCost1!, 8);

      const r2 = await anthSess.sendTurn('nonzero delta check', noopCb, new AbortController().signal);
      expect(r2.content).toBe('updated-usage');
      // totalInputTokens = inputTokens (550) + cacheReadTokens (120) = 670
      expect(r2.usage?.inputTokens).toBe(670);
      expect(r2.usage?.outputTokens).toBe(25);
      expect(r2.usage?.cacheReadTokens).toBe(120);
      await anthSess.stop();
      anthDriver.dispose();
    }

    // ---------------------------------------------------------------------
    // Finding 5 [P2]: resolveWellKnownAdcPath(env) respects env['HOME'] and env['USERPROFILE']
    // ---------------------------------------------------------------------
    {
      expect(resolveWellKnownAdcPath({ HOME: '/sandbox/home-r15' })).toBe(
        process.platform === 'win32'
          ? join('/sandbox/home-r15', 'AppData', 'Roaming', 'gcloud', 'application_default_credentials.json')
          : join('/sandbox/home-r15', '.config', 'gcloud', 'application_default_credentials.json'),
      );
      expect(resolveWellKnownAdcPath({ HOME: '   ', USERPROFILE: '/sandbox/userprofile-r15' })).toBe(
        process.platform === 'win32'
          ? join('/sandbox/userprofile-r15', 'AppData', 'Roaming', 'gcloud', 'application_default_credentials.json')
          : join('/sandbox/userprofile-r15', '.config', 'gcloud', 'application_default_credentials.json'),
      );
      expect(resolveWellKnownAdcPath({
        HOME: '/sandbox/home-r15',
        CLOUDSDK_CONFIG: '/sandbox/gcloud-cfg',
      })).toBe(join('/sandbox/gcloud-cfg', 'application_default_credentials.json'));
      expect(resolveWellKnownAdcPath({
        HOME: '/sandbox/home-r15',
        GOOGLE_APPLICATION_CREDENTIALS: '/sandbox/explicit-adc.json',
      })).toBe('/sandbox/explicit-adc.json');
    }

    // ---------------------------------------------------------------------
    // Finding 7 [P3]: discoverProviderModels('github-copilot') unauthenticated makes 0 outbound HTTP calls
    // ---------------------------------------------------------------------
    {
      let copilotFetches = 0;
      let copilotDns = 0;
      const copilotDiscDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        env: {},
        dnsLookupFn: async () => {
          copilotDns += 1;
          return [{ address: '93.184.216.34' }];
        },
        fetchImpl: async () => {
          copilotFetches += 1;
          throw new Error('should not make outbound HTTP call when unauthenticated');
        },
      });
      const discovered = await copilotDiscDriver.discoverProviderModels('github-copilot');
      expect(copilotFetches).toBe(0);
      expect(copilotDns).toBe(0);
      const spec = BUILTIN_PROVIDER_MAP.get('github-copilot');
      expect(spec).toBeDefined();
      expect(discovered).toEqual([...spec!.defaultModels]);
      copilotDiscDriver.dispose();
    }
  });

  test('R16 Finding 3: unauthenticated resolveLiveEndpoint and discoverProviderModels(openai-codex) make 0 DNS lookups while still blocking syntactic SSRF URLs', async () => {
    const noopCb = { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true };

    // 1. Offline dnsLookupFn (throwing ENOTFOUND) + env: {} -> sendTurn on openai, github-copilot, anthropic-vertex returns actionable missing-credentials error with 0 DNS queries
    let offlineDnsCalls = 0;
    let offlineFetchCalls = 0;
    const offlineDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      env: {},
      maxRetries: 0,
      dnsLookupFn: async (hostname) => {
        offlineDnsCalls += 1;
        throw new Error(`getaddrinfo ENOTFOUND ${hostname}`);
      },
      fetchImpl: async () => {
        offlineFetchCalls += 1;
        throw new Error('should not make outbound HTTP call when unauthenticated');
      },
    });
    for (const { model, expectedKey } of [
      { model: 'openai/gpt-4.1', expectedKey: 'OPENAI_API_KEY' },
      { model: 'github-copilot/gpt-4.1', expectedKey: 'GITHUB_COPILOT_TOKEN' },
      { model: 'anthropic-vertex/claude-sonnet-4', expectedKey: 'GOOGLE_VERTEX_ACCESS_TOKEN' },
    ]) {
      const sess = await offlineDriver.startSession({ sessionId: `s-r16-offline-${model}`, cwd: '/tmp', model });
      let caughtErr: unknown;
      try {
        await sess.sendTurn('hello offline', noopCb, new AbortController().signal);
      } catch (err) {
        caughtErr = err;
      }
      expect(caughtErr).toBeInstanceOf(Error);
      const msg = (caughtErr as Error).message;
      expect(msg).toContain('credentials not configured');
      expect(msg).toContain(expectedKey);
      expect(msg).not.toMatch(/DNS resolution failed|ENOTFOUND/i);
      await sess.stop();
    }
    expect(offlineDnsCalls).toBe(0);
    expect(offlineFetchCalls).toBe(0);

    // 2. discoverProviderModels('openai-codex') with env: {} makes 0 DNS queries and 0 HTTP calls
    const codexModels = await offlineDriver.discoverProviderModels('openai-codex');
    const codexSpec = BUILTIN_PROVIDER_MAP.get('openai-codex');
    expect(codexSpec).toBeDefined();
    expect(codexModels).toEqual([...codexSpec!.defaultModels]);
    expect(offlineDnsCalls).toBe(0);
    expect(offlineFetchCalls).toBe(0);
    offlineDriver.dispose();

    // 3. Syntactic SSRF URLs (e.g. metadata IP literal via OPENAI_BASE_URL and ANTHROPIC_VERTEX_BASE_URL) STILL fail closed when unauthenticated with 0 DNS queries
    let ssrfDnsCalls = 0;
    const ssrfDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      env: {
        OPENAI_BASE_URL: 'http://169.254.169.254/latest',
        ANTHROPIC_VERTEX_BASE_URL: 'http://169.254.169.254/latest',
      },
      maxRetries: 0,
      dnsLookupFn: async (hostname) => {
        ssrfDnsCalls += 1;
        throw new Error(`unexpected DNS lookup for ${hostname}`);
      },
      fetchImpl: async () => {
        throw new Error('should not fetch blocked SSRF endpoint');
      },
    });
    for (const model of ['openai/gpt-4.1', 'anthropic-vertex/claude-sonnet-4']) {
      const sess = await ssrfDriver.startSession({ sessionId: `s-r16-ssrf-${model}`, cwd: '/tmp', model });
      await expect(sess.sendTurn('ssrf check', noopCb, new AbortController().signal))
        .rejects.toThrow(/blocked|metadata|link-local|private|SSRF|unsafe|forbidden|disallowed/i);
      await sess.stop();
    }
    expect(ssrfDnsCalls).toBe(0);
    ssrfDriver.dispose();
  });

  test('R17 Finding 2: throwing during tool preparation (describeActivity or callbacks.onToolCall) never leaves orphaned tool_calls in history', async () => {
    const publicDns = async () => [{ address: '93.184.216.34' }];
    const makeOpenAiSse = (chunks: Array<Record<string, unknown>>): Response => {
      const payload = `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('')}data: [DONE]\n\n`;
      return new Response(payload, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };

    // Case 1: tool.describeActivity() throws on Turn 1 -> isolated into paired role:'tool' error entries for call_1 and call_2 without crashing or orphaning tool_calls
    {
      const tools = new ToolRegistry();
      tools.register({
        name: 'exploding_desc',
        description: 'Throws in describeActivity',
        riskClass: 'read',
        inputSchema: z.object({ value: z.string() }),
        describeActivity: () => {
          throw new Error('describeActivity boom');
        },
        execute: async () => ({ ok: true, output: 'unreachable' }),
      });

      const capturedBodies: Array<Record<string, unknown>> = [];
      let reqCount = 0;
      const driver = new NativeAgentDriver({
        tools,
        maxRetries: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key-r17' }),
        fetchImpl: async (_input, init) => {
          reqCount += 1;
          capturedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
          if (reqCount === 1) {
            return makeOpenAiSse([
              {
                choices: [{
                  delta: {
                    tool_calls: [
                      { index: 0, id: 'call_1', type: 'function', function: { name: 'exploding_desc', arguments: '{"value":"a"}' } },
                      { index: 1, id: 'call_2', type: 'function', function: { name: 'exploding_desc', arguments: '{"value":"b"}' } },
                    ],
                  },
                }],
              },
              { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
            ]);
          }
          return makeOpenAiSse([
            { choices: [{ delta: { content: reqCount === 2 ? 'recovered-round-2' : 'recovered-turn-2' } }] },
            { choices: [{ delta: {}, finish_reason: 'stop' }] },
          ]);
        },
      });

      const sess = await driver.startSession({ sessionId: 's-r17-desc-throw', cwd: '/tmp', model: 'openai/gpt-4.1' });
      const cb = { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true };
      const turn1 = await sess.sendTurn('turn 1', cb, new AbortController().signal);
      expect(turn1.content).toBe('recovered-round-2');
      expect(capturedBodies).toHaveLength(2);
      const round2Messages = capturedBodies[1]!['messages'] as Array<Record<string, unknown>>;
      const round2ToolResults = round2Messages.filter((m) => m['role'] === 'tool');
      expect(round2ToolResults.map((m) => m['tool_call_id'])).toEqual(['call_1', 'call_2']);
      expect(round2ToolResults.every((m) => String(m['content']).includes('describeActivity boom'))).toBe(true);

      const turn2 = await sess.sendTurn('turn 2', cb, new AbortController().signal);
      expect(turn2.content).toBe('recovered-turn-2');
      expect(capturedBodies).toHaveLength(3);
      const turn2Messages = capturedBodies[2]!['messages'] as Array<Record<string, unknown>>;
      const toolResults = turn2Messages.filter((m) => m['role'] === 'tool');
      expect(toolResults.map((m) => m['tool_call_id'])).toEqual(['call_1', 'call_2']);
      await sess.stop();
      driver.dispose();
    }

    // Case 2: callbacks.onToolCall() throws on the 2nd call -> isolated by safeOnToolCall so both call_a and call_b complete with paired role:'tool' results and zero orphaned tool_calls
    {
      const tools = new ToolRegistry();
      tools.register({
        name: 'safe_read',
        description: 'Safe read tool',
        riskClass: 'read',
        inputSchema: z.object({ value: z.string() }),
        describeActivity: (input) => ({ label: `Read ${String((input as { value?: string }).value ?? '')}` }),
        execute: async () => ({ ok: true, output: 'ok' }),
      });

      const capturedBodies: Array<Record<string, unknown>> = [];
      let reqCount = 0;
      const driver = new NativeAgentDriver({
        tools,
        maxRetries: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key-r17' }),
        fetchImpl: async (_input, init) => {
          reqCount += 1;
          capturedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
          if (reqCount === 1) {
            return makeOpenAiSse([
              {
                choices: [{
                  delta: {
                    tool_calls: [
                      { index: 0, id: 'call_a', type: 'function', function: { name: 'safe_read', arguments: '{"value":"first"}' } },
                      { index: 1, id: 'call_b', type: 'function', function: { name: 'safe_read', arguments: '{"value":"second"}' } },
                    ],
                  },
                }],
              },
              { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
            ]);
          }
          return makeOpenAiSse([
            { choices: [{ delta: { content: reqCount === 2 ? 'recovered-round-after-cb-throw' : 'recovered-after-cb-throw' } }] },
            { choices: [{ delta: {}, finish_reason: 'stop' }] },
          ]);
        },
      });

      const sess = await driver.startSession({ sessionId: 's-r17-cb-throw', cwd: '/tmp', model: 'openai/gpt-4.1' });
      const toolResultStatuses: Array<{ callId: string; status: string }> = [];
      let onToolCallCount = 0;
      const turn1 = await sess.sendTurn(
        'turn 1',
        {
          onDelta: () => {},
          onToolCall: () => {
            onToolCallCount += 1;
            if (onToolCallCount === 2) throw new Error('onToolCall ui crash');
          },
          onToolResult: (callId, status) => {
            toolResultStatuses.push({ callId, status });
          },
          onApproval: async () => true,
        },
        new AbortController().signal,
      );
      expect(turn1.content).toBe('recovered-round-after-cb-throw');
      expect(toolResultStatuses.map((s) => s.callId).sort()).toEqual(['call_a', 'call_b']);
      expect(toolResultStatuses.every((s) => s.status === 'done')).toBe(true);

      const turn2 = await sess.sendTurn(
        'turn 2',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(turn2.content).toBe('recovered-after-cb-throw');
      const turn2Messages = capturedBodies[2]!['messages'] as Array<Record<string, unknown>>;
      const toolResults = turn2Messages.filter((m) => m['role'] === 'tool');
      expect(toolResults.map((m) => m['tool_call_id'])).toEqual(['call_a', 'call_b']);
      await sess.stop();
      driver.dispose();
    }
  });

  test('R17 Finding 3: encodeSafePathSegment rejects dot-segments, slashes, backslashes, empty strings, and control chars across Vertex, Bedrock, Gemini, and Gemini cachedContents', async () => {
    const unsafeSegments = ['', '   ', '.', '..', 'a/b', 'a\\b', '../secret', 'bad\nline', 'bad\rline', 'bad\x00nul', 'bad\x7fdel'];

    // 1. Direct helper & buildVertexAnthropicUrl (both projectId and model)
    for (const bad of unsafeSegments) {
      expect(() => encodeSafePathSegment(bad, 'test segment')).toThrow(/unsafe path segment/i);
      expect(() => buildVertexAnthropicUrl({
        baseUrl: 'https://us-east5-aiplatform.googleapis.com/v1',
        projectId: bad,
        region: 'us-east5',
        model: 'claude-sonnet-4',
        stream: true,
      })).toThrow(/Invalid Vertex project ID/i);
      expect(() => buildVertexAnthropicUrl({
        baseUrl: 'https://us-east5-aiplatform.googleapis.com/v1',
        projectId: 'proj-valid',
        region: 'us-east5',
        model: bad,
        stream: true,
      })).toThrow(/Invalid Vertex model ID/i);
    }
    expect(encodeSafePathSegment('us.anthropic.claude-sonnet-4-20250514-v1:0', 'Bedrock model ID'))
      .toBe('us.anthropic.claude-sonnet-4-20250514-v1%3A0');

    const publicDns = async () => [{ address: '93.184.216.34' }];
    const noopCb = { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true };

    // 2. Amazon Bedrock URL builder rejects unsafe model segments before making any network request
    {
      let fetchCalls = 0;
      const bedrockDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({
          kind: 'anthropic',
          baseUrl: 'https://bedrock-runtime.us-west-2.amazonaws.com',
          apiKey: 'bedrock-bearer-r17',
        }),
        fetchImpl: async () => {
          fetchCalls += 1;
          throw new Error('should never fetch unsafe Bedrock URL');
        },
      });
      for (const badModel of ['.', '..', 'a/b', 'a\\b', 'model\nHeader: x', 'model\x00x']) {
        const sess = await bedrockDriver.startSession({
          sessionId: `s-r17-bedrock-${encodeURIComponent(badModel)}`,
          cwd: '/tmp',
          model: `amazon-bedrock/${badModel}`,
        });
        await expect(sess.sendTurn('hi', noopCb, new AbortController().signal)).rejects.toThrow(/Invalid Bedrock model ID/i);
        await sess.stop();
      }
      expect(fetchCalls).toBe(0);
      bedrockDriver.dispose();
    }

    // 3. Gemini URL builder rejects unsafe model segments before making any network request
    {
      let fetchCalls = 0;
      const geminiDriver = new NativeAgentDriver({
        tools: new ToolRegistry(),
        maxRetries: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({
          kind: 'google',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          apiKey: 'gemini-key-r17',
        }),
        fetchImpl: async () => {
          fetchCalls += 1;
          throw new Error('should never fetch unsafe Gemini URL');
        },
      });
      for (const badModel of ['.', '..', 'a/b', 'a\\b', 'gemini\n2.5', 'gemini\x7f']) {
        const sess = await geminiDriver.startSession({
          sessionId: `s-r17-gemini-${encodeURIComponent(badModel)}`,
          cwd: '/tmp',
          model: `google/${badModel}`,
        });
        await expect(sess.sendTurn('hi', noopCb, new AbortController().signal)).rejects.toThrow(/Invalid Gemini model ID/i);
        await sess.stop();
      }
      expect(fetchCalls).toBe(0);
      geminiDriver.dispose();
    }

    // 4. Sibling check: GeminiExplicitCacheManager rejects dot-segment resource names (`cachedContents/.`, `cachedContents/..`)
    {
      const mgr = new GeminiExplicitCacheManager();
      const bigSystem = 'S'.repeat(100_000);
      for (const badResource of ['cachedContents/.', 'cachedContents/..']) {
        let sawDelete = false;
        const badFetch = async (_u: string | URL | Request, init?: RequestInit): Promise<Response> => {
          if (init?.method === 'DELETE') sawDelete = true;
          return Response.json({ name: badResource, expireTime: '2099-01-01T00:00:00Z' });
        };
        // Prime seenOnce then attempt creation
        expect(await mgr.resolveOrCreate({
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          apiKey: `k-${badResource}`,
          model: 'gemini-2.5-pro',
          systemPrompt: bigSystem,
          fetchImpl: badFetch,
        })).toBeUndefined();
        expect(await mgr.resolveOrCreate({
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          apiKey: `k-${badResource}`,
          model: 'gemini-2.5-pro',
          systemPrompt: bigSystem,
          fetchImpl: badFetch,
        })).toBeUndefined();
        expect(sawDelete).toBe(false);
      }
    }
  });
});
