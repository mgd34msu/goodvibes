import { describe, expect, test } from 'bun:test';
import type { JudgmentPort, JudgmentRequest, JudgmentResult, Questions, ResultFor } from '@goodvibes/judgment';
import { ToolRegistry } from '@goodvibes/tools-core';
import {
  NativeAgentDriver,
  PromptCacheWarmer,
  type FetchLike,
} from './index.ts';

function sseOpenAiText(text: string): Response {
  const payload = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 5 } })}\n\n`,
    'data: [DONE]\n\n',
  ].join('');
  return new Response(payload, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function sseAnthropicText(text: string): Response {
  const payload = [
    `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 2048, cache_read_input_tokens: 1500, output_tokens: 0 } } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text } })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } })}\n\n`,
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ].join('');
  return new Response(payload, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

const publicDnsLookup = async (): Promise<readonly { readonly address: string; readonly family: number }[]> => [
  { address: '93.184.216.34', family: 4 },
];

describe('NativeAgentDriver async op:// secrets, message IDs, empty tierModels guard, and live cache warming', () => {
  test('resolves op:// secrets via secretResolverAsync across discovery, catalog refresh, probeStatus, and sendTurn without sending literal op://', async () => {
    const resolvedKey = ['ant', 'live', 'resolved', 'key', '8811'].join('_');
    const seenApiKeys: string[] = [];

    const fetchImpl: FetchLike = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes('anthropic.com')) {
        return new Response('not found', { status: 404 });
      }
      const headers = new Headers(init?.headers);
      const key = headers.get('x-api-key') ?? headers.get('authorization') ?? '';
      seenApiKeys.push(key);
      if (url.includes('/models')) {
        return Response.json({ data: [{ id: 'claude-sonnet-4-6' }] }, { status: 200 });
      }
      return sseAnthropicText('hello from op-resolved key');
    };

    const driver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      env: {},
      // Sync resolver returns literal op:// (simulating cold cache or legacy caller) — must NEVER be sent on the wire!
      secretResolver: (k) => (k === 'ANTHROPIC_API_KEY' ? 'op://Vault/Anthropic/api-key' : undefined),
      secretResolverAsync: async (k) => (k === 'ANTHROPIC_API_KEY' ? resolvedKey : undefined),
      fetchImpl,
      dnsLookupFn: publicDnsLookup,
    });

    try {
      const status = await driver.probeStatus();
      expect(status.authenticated).toBe(true);

      const discovered = await driver.discoverProviderModels('anthropic');
      expect(discovered).toContain('anthropic/claude-sonnet-4-6');

      await driver.modelCatalog.refresh({ includeModelsDev: false, force: true });

      const session = await driver.startSession({
        sessionId: 's_op_async',
        cwd: '/tmp',
        model: 'anthropic/claude-sonnet-4-6',
      });
      const turn = await session.sendTurn(
        'Say hi',
        {
          onDelta: () => {},
          onToolCall: () => {},
          onToolResult: () => {},
          onApproval: async () => true,
        },
        new AbortController().signal,
      );
      expect(turn.content).toBe('hello from op-resolved key');
      await session.stop();

      expect(seenApiKeys.length).toBeGreaterThanOrEqual(2);
      expect(seenApiKeys.every((k) => k === resolvedKey)).toBe(true);
      expect(seenApiKeys.some((k) => k.includes('op://'))).toBe(false);
    } finally {
      driver.dispose();
    }
  });

  test('fails closed instead of sending literal op:// when secretResolverAsync returns undefined', async () => {
    let fetchCalled = false;
    const driver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      env: { ANTHROPIC_API_KEY: 'op://Vault/Missing/api-key' },
      secretResolver: () => 'op://Vault/Missing/api-key',
      secretResolverAsync: async () => undefined,
      fetchImpl: async () => {
        fetchCalled = true;
        return sseAnthropicText('should not be called');
      },
      dnsLookupFn: publicDnsLookup,
    });

    try {
      const session = await driver.startSession({
        sessionId: 's_op_fail_closed',
        cwd: '/tmp',
        model: 'anthropic/claude-sonnet-4-6',
      });
      await expect(
        session.sendTurn(
          'hello',
          {
            onDelta: () => {},
            onToolCall: () => {},
            onToolResult: () => {},
            onApproval: async () => true,
          },
          new AbortController().signal,
        ),
      ).rejects.toThrow('There is no API key for Anthropic yet');
      expect(fetchCalled).toBe(false);
      await session.stop();
    } finally {
      driver.dispose();
    }
  });

  test('preserves hydrated message IDs and assigns IDs on live turns so contextEdit by targetMessageId edits/omits messages', async () => {
    const sentMessagesPerCall: Array<Array<{ readonly role: string; readonly content: string }>> = [];
    const fetchImpl: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        readonly messages?: Array<{ readonly role: string; readonly content: string }>;
      };
      sentMessagesPerCall.push(body.messages ?? []);
      return sseOpenAiText(`reply-${sentMessagesPerCall.length}`);
    };

    const driver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key' }),
      fetchImpl,
      dnsLookupFn: publicDnsLookup,
    });

    try {
      const session = await driver.startSession({
        sessionId: 's_ctx_ids',
        cwd: '/tmp',
        model: 'openai/gpt-4.1',
        history: [
          { id: 'msg_prior_u0', role: 'user', content: 'anchor user prompt' },
          { id: 'msg_prior_a0', role: 'assistant', content: 'anchor assistant answer' },
          { id: 'msg_prior_u1', role: 'user', content: 'old noisy prompt' },
          { id: 'msg_prior_a1', role: 'assistant', content: 'old noisy answer' },
        ],
      });

      // Omit hydrated message by targetMessageId and verify it disappears from the wire payload
      session.addContextEdit?.({
        targetMessageId: 'msg_prior_u1',
        operation: 'omit',
      });
      // Replace hydrated assistant message by targetMessageId
      session.addContextEdit?.({
        targetMessageId: 'msg_prior_a1',
        operation: 'rewrite',
        replacementContent: 'concise summary',
      });

      await session.sendTurn(
        'live-turn-1',
        {
          onDelta: () => {},
          onToolCall: () => {},
          onToolResult: () => {},
          onApproval: async () => true,
          userMessageId: 'msg_live_u1',
          assistantMessageId: 'msg_live_a1',
        } as Parameters<typeof session.sendTurn>[1],
        new AbortController().signal,
      );

      expect(sentMessagesPerCall[0]?.some((m) => m.content === 'old noisy prompt')).toBe(false);
      expect(sentMessagesPerCall[0]?.some((m) => m.content === 'concise summary')).toBe(true);

      // Now target the live-turn assistant message by its ID on Turn 2
      const ids = session.getHistoryMessageIds?.() ?? [];
      expect(ids.some((entry) => entry.id === 'msg_live_u1')).toBe(true);
      expect(ids.some((entry) => entry.id === 'msg_live_a1')).toBe(true);

      session.addContextEdit?.({
        targetMessageId: 'msg_live_a1',
        operation: 'rewrite',
        replacementContent: 'edited live reply 1',
      });

      await session.sendTurn(
        'live-turn-2',
        {
          onDelta: () => {},
          onToolCall: () => {},
          onToolResult: () => {},
          onApproval: async () => true,
        },
        new AbortController().signal,
      );

      expect(sentMessagesPerCall[1]?.some((m) => m.content === 'edited live reply 1')).toBe(true);
      expect(sentMessagesPerCall[1]?.some((m) => m.content === 'reply-1')).toBe(false);
      await session.stop();
    } finally {
      driver.dispose();
    }
  });

  test('skips decisionRouterBattery when tierModels is empty or whitespace-only', async () => {
    const askedBatteries: string[] = [];
    const judgmentPort: JudgmentPort = {
      model: 'stub-router',
      async ask<const Q extends Questions>(request: JudgmentRequest<Q>): Promise<JudgmentResult<Q>> {
        askedBatteries.push(Object.keys(request.questions).join(','));
        const answers = Object.fromEntries(
          Object.entries(request.questions).map(([k, q]) => {
            if (q.type === 'choice') {
              const first = Object.keys(q.criteria)[0] ?? 'standard';
              return [k, { type: 'choice', choice: first, confidence: 0.95, probabilities: { [first]: 0.95 } } as ResultFor<typeof q>];
            }
            return [k, { type: 'noul', noul: 0.01 } as ResultFor<typeof q>];
          }),
        ) as JudgmentResult<Q>['answers'];
        return {
          answers,
          requestedModel: 'stub-router',
          model: 'stub-router',
          usage: { inputTokens: 8, outputTokens: 2 },
          latencyMs: 1,
          requestId: 'req_router',
        };
      },
    };

    const driver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      judgmentPort,
      tierModels: { fast: '   ' },
      resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key' }),
      fetchImpl: async () => sseOpenAiText('plain answer'),
      dnsLookupFn: publicDnsLookup,
    });

    try {
      const session = await driver.startSession({
        sessionId: 's_empty_tiers',
        cwd: '/tmp',
        model: 'openai/gpt-4.1',
      });
      await session.sendTurn(
        'Explain closures',
        {
          onDelta: () => {},
          onToolCall: () => {},
          onToolResult: () => {},
          onApproval: async () => true,
        },
        new AbortController().signal,
      );
      await session.stop();
      expect(askedBatteries.some((keys) => keys.includes('tier'))).toBe(false);
    } finally {
      driver.dispose();
    }
  });

  test('PromptCacheWarmer.updateSettings updates budgetAlertUsd live and NativeAgentDriver activates warming on already-live sessions', async () => {
    // 1. Direct PromptCacheWarmer live budgetAlertUsd update
    let pingCount = 0;
    const warmer = new PromptCacheWarmer({
      settings: { enabled: true, intervalMinutes: 4, maxIdleWindowMinutes: 15 },
      budgetAlertUsd: 1.0,
      getEstimatedPingCostUsd: () => 0.05,
      getEstimatedSavingsUsd: () => 0.20,
      getSessionSpendUsd: () => 0.50,
      getCacheableTokens: () => 2_048,
      ping: async () => {
        pingCount += 1;
        return { cacheHit: true };
      },
    });
    expect(warmer.getBudgetAlertUsd()).toBe(1.0);
    expect(await warmer.tick()).toEqual({ warmed: true, cacheHit: true });
    expect(pingCount).toBe(1);

    // Lower budgetAlertUsd live below spend+pingCost (0.50 + 0.05 >= 0.52) -> budget-exceeded!
    warmer.updateSettings({ budgetAlertUsd: 0.52 });
    expect(warmer.getBudgetAlertUsd()).toBe(0.52);
    expect(await warmer.tick()).toEqual({ warmed: false, reason: 'budget-exceeded' });
    expect(pingCount).toBe(1);

    // Clear budgetAlertUsd (null/0) -> warming allowed again
    warmer.updateSettings({ budgetAlertUsd: null });
    expect(warmer.getBudgetAlertUsd()).toBe(0);
    expect(await warmer.tick()).toEqual({ warmed: true, cacheHit: true });
    expect(pingCount).toBe(2);
    warmer.dispose();

    // 2. NativeAgentDriver: session started while promptCacheWarming.enabled=false gets activated when toggled true
    let anthropicCalls = 0;
    const driver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      promptCacheWarming: { enabled: false, intervalMinutes: 4, maxIdleWindowMinutes: 15 },
      resolveEndpoint: () => ({ kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'test-key' }),
      fetchImpl: async () => {
        anthropicCalls += 1;
        return sseAnthropicText('x'.repeat(5_000));
      },
      dnsLookupFn: publicDnsLookup,
    });

    try {
      const session = await driver.startSession({
        sessionId: 's_live_warm_toggle',
        cwd: '/tmp',
        model: 'anthropic/claude-sonnet-4-6',
      });
      await session.sendTurn(
        'y'.repeat(5_000),
        {
          onDelta: () => {},
          onToolCall: () => {},
          onToolResult: () => {},
          onApproval: async () => true,
        },
        new AbortController().signal,
      );
      expect(anthropicCalls).toBe(1);

      const warmers = (driver as unknown as { readonly activeWarmers: ReadonlySet<PromptCacheWarmer> }).activeWarmers;
      expect(warmers.size).toBe(1);
      const sessionWarmer = [...warmers][0]!;

      // While disabled, tick reports disabled
      expect(await sessionWarmer.tick()).toEqual({ warmed: false, reason: 'disabled' });

      // Toggle enabled -> true and set budgetAlertUsd via updatePromptCacheSettings
      driver.updatePromptCacheSettings({ enabled: true, budgetAlertUsd: 10 });
      expect(sessionWarmer.getBudgetAlertUsd()).toBe(10);
      const outcome = await sessionWarmer.tick();
      expect(outcome).toEqual({ warmed: true, cacheHit: true });
      expect(anthropicCalls).toBe(2);

      // Tighten budgetAlertUsd below 0.0001 -> immediately blocks live session warmer
      driver.updatePromptCacheSettings({ budgetAlertUsd: 0.0000001 });
      expect(await sessionWarmer.tick()).toEqual({ warmed: false, reason: 'budget-exceeded' });

      await session.stop();
      expect(warmers.size).toBe(0);
    } finally {
      driver.dispose();
    }
  });
});
