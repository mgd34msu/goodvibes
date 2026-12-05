// Proves: Agent operator policy diet (<= 3,200 bytes), static/dynamic system prompt cache decoupling, Anthropic BP1 & OpenAI prompt_cache_key stability, inline mid-conversation thinking-effort markers, 5m default cache.stableTtl, and direct codemode tool promotion.
// Red when: Policy bloats back past 3,500 chars, per-turn memory mutates staticSystemPrompt or busts Anthropic BP1 / OpenAI prompt_cache_key, default cache.stableTtl reverts to 1h, or codemode is demoted to a one-line stub in full profile.

import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GOODVIBES_AGENT_OPERATOR_POLICY } from '../terminal-shell/src/agent-turn/operator-policy.js';
import { AGENT_CONVERSATIONAL_CAPTURE_POLICY } from '../terminal-shell/src/agent-turn/conversational-capture.js';
import { composeRuntimePromptWithReceipt } from '../terminal-shell/src/agent-turn/prompt-context-receipts.js';
import { createAgentOccasionsTool } from '../terminal-shell/src/agent-turn/occasions-tool.js';
import { createAgentProfileTool } from '../terminal-shell/src/agent-turn/profile-tool.js';
import { createShellPathService } from '../platform/src/platform/runtime/shell.js';
import { MemoryEmbeddingProviderRegistry, MemoryRegistry, MemoryStore, memoryProjectOf, type MemoryRecord } from '../platform/src/platform/state/index.js';
import { buildAnthropicChatRequestBody } from '../platform/src/platform/providers/anthropic.js';
import { AnthropicCompatProvider } from '../platform/src/platform/providers/anthropic-compat.js';
import { buildCompatChatRequest } from '../platform/src/platform/providers/openai-compat.js';
import { computeStablePromptCacheKey, PromptCacheWarmer } from '../platform/src/platform/providers/prompt-cache-warming.js';
import { createOrchestratorPromptCacheWarmer } from '../platform/src/platform/core/orchestrator-attachments.js';
import { composeStaticTurnSystemPrompt } from '../platform/src/platform/core/orchestrator-turn-loop-types.js';
import { ConversationManager } from '../platform/src/platform/core/conversation.js';
import type { LLMProvider, ChatRequest } from '../platform/src/platform/providers/interface.js';
import type { ModelDefinition } from '../platform/src/platform/providers/registry-types.js';
import { getCacheCapability, getStableTtl } from '../platform/src/platform/providers/cache-capability.js';
import { resolveCacheStrategy } from '../platform/src/platform/providers/cache-strategy.js';
import { ConfigManager } from '../platform/src/platform/config/manager.js';
import { DEFAULT_CONFIG } from '../platform/src/platform/config/schema.js';
import { ToolRegistry } from '../platform/src/platform/tools/registry.js';
import { CODEMODE_DEFINITION } from '../platform/src/platform/tools/codemode/schema.js';
import type { ReasoningEffortSpec } from '../platform/src/platform/providers/reasoning-effort.js';

function makeReviewedMemory(id: string, summary: string, detail: string, projectDir: string): MemoryRecord {
  const now = Date.now();
  return {
    id,
    cls: 'decision',
    scope: 'project',
    project: memoryProjectOf(projectDir),
    summary,
    detail,
    confidence: 95,
    reviewState: 'reviewed',
    provenance: [{ kind: 'file', ref: 'test-fixture' }],
    createdAt: now,
    updatedAt: now,
    tags: [],
  };
}

describe('Wave 4A: Prompt-cache stability, agent policy diet, and token economy', () => {
  test('GOODVIBES_AGENT_OPERATOR_POLICY stays slim (<= 3,500 bytes) while keeping non-derivable capture invariants and leaving choreography in owning tools', () => {
    const policyBytes = Buffer.byteLength(GOODVIBES_AGENT_OPERATOR_POLICY, 'utf8');
    const captureBytes = Buffer.byteLength(AGENT_CONVERSATIONAL_CAPTURE_POLICY, 'utf8');
    expect(GOODVIBES_AGENT_OPERATOR_POLICY.length).toBeLessThanOrEqual(3_500);
    expect(policyBytes).toBeLessThanOrEqual(3_500);
    expect(captureBytes).toBeLessThanOrEqual(1_400);

    // Core behavioral invariants stay in the every-turn policy (cannot be lost to tool-description compaction)
    expect(GOODVIBES_AGENT_OPERATOR_POLICY).toContain('owner-direct');
    expect(GOODVIBES_AGENT_OPERATOR_POLICY).toContain('persistedTo');
    expect(GOODVIBES_AGENT_OPERATOR_POLICY).toContain('/api/goodvibes-agent/knowledge/*');
    expect(GOODVIBES_AGENT_OPERATOR_POLICY).toContain('accounts action:"record"');
    expect(GOODVIBES_AGENT_OPERATOR_POLICY).toContain('noted');
    expect(AGENT_CONVERSATIONAL_CAPTURE_POLICY).toContain('unverified');
    expect(AGENT_CONVERSATIONAL_CAPTURE_POLICY).toContain('propose');
    expect(AGENT_CONVERSATIONAL_CAPTURE_POLICY).toContain('kind');
    expect(AGENT_CONVERSATIONAL_CAPTURE_POLICY).toContain('fabricate');
    expect(AGENT_CONVERSATIONAL_CAPTURE_POLICY).toContain('plan_confirm');
    expect(AGENT_CONVERSATIONAL_CAPTURE_POLICY).toContain('plan_propose');
    expect(AGENT_CONVERSATIONAL_CAPTURE_POLICY).toContain('acknowledged');

    // Detailed gift-interview choreography is NOT paid on every coding/math turn
    expect(GOODVIBES_AGENT_OPERATOR_POLICY).not.toContain('interview_answer');
    expect(GOODVIBES_AGENT_OPERATOR_POLICY).not.toContain('interview_record');

    // Moved choreography lives on the owning tool descriptions
    const stubInvoke = async () => ({ ok: true as const, route: 'in-process' as const, data: {} });
    const occasionsTool = createAgentOccasionsTool({ invoke: stubInvoke });
    const profileTool = createAgentProfileTool({ invoke: stubInvoke });

    expect(occasionsTool.definition.description).toContain('interview_answer');
    expect(occasionsTool.definition.description).toContain('interview_record');
    expect(occasionsTool.definition.description).toContain('plan_confirm');
    expect(occasionsTool.definition.description).toContain('action:"answer"');
    expect(profileTool.definition.description).toContain('owner-direct');
    expect(profileTool.definition.description).toContain('calendar-event');
    expect(profileTool.definition.description).toContain('action:"person"');
  });

  test('composeRuntimePromptWithReceipt keeps staticSystemPrompt byte-identical across turns with different memory and occasion prompts', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'gv-prompt-cache-'));
    const memoryStore = new MemoryStore(join(tempDir, 'memory.sqlite'), {
      embeddingRegistry: new MemoryEmbeddingProviderRegistry({
        configManager: new ConfigManager({ configDir: join(tempDir, 'config') }),
      }),
      enableVectorIndex: false,
    });
    try {
      const shellPaths = createShellPathService({ workingDirectory: tempDir, homeDirectory: tempDir });
      await memoryStore.init();
      const memoryRegistry = new MemoryRegistry(memoryStore);

      const memTurn1 = makeReviewedMemory(
        'mem-pg-1',
        'PostgreSQL migration lock workaround',
        'Always set lock_timeout=2s before ALTER TABLE on production PostgreSQL schemas.',
        tempDir,
      );
      const memTurn2 = makeReviewedMemory(
        'mem-rust-2',
        'Rust async lifetime convention',
        'Prefer owned Arc<str> across tokio::spawn task boundaries.',
        tempDir,
      );

      const baseInput = {
        sessionId: 'sess-cache-1',
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        contextWindow: 200_000,
        tierPrompt: 'Use tools directly and report exact results.',
        runtimePrompt: 'You are GoodVibes Agent.',
        operatorPolicy: GOODVIBES_AGENT_OPERATOR_POLICY,
        shellPaths,
        memoryRegistry,
      } as const;

      const turn1 = await composeRuntimePromptWithReceipt({
        ...baseInput,
        turnId: 'turn-1',
        turnText: 'Debug PostgreSQL migration lock timeout',
        memoryRecallSnapshot: {
          mode: 'local',
          stale: false,
          capturedAt: 1,
          ageMs: 0,
          note: '',
          records: [memTurn1],
          search: null,
        },
      });

      const turn2 = await composeRuntimePromptWithReceipt({
        ...baseInput,
        turnId: 'turn-2',
        turnText: 'Fix Rust async lifetime borrow error',
        memoryRecallSnapshot: {
          mode: 'local',
          stale: false,
          capturedAt: 2,
          ageMs: 0,
          note: '',
          records: [memTurn2],
          search: null,
        },
        activeOccasionPrompt: 'Alex\'s birthday is coming up soon. Do you want to sort something for it?',
      });

      // Static prefix is 100% byte-identical across turns
      expect(turn1.staticSystemPrompt).toBe(turn2.staticSystemPrompt);
      expect(turn1.staticSystemPrompt).toContain('You are GoodVibes Agent.');
      expect(turn1.staticSystemPrompt).toContain('## GoodVibes Agent Operator Policy');

      // Per-turn memory and active occasion guidance live strictly in dynamicSystemSuffix
      expect(turn1.staticSystemPrompt).not.toContain('PostgreSQL migration lock');
      expect(turn2.staticSystemPrompt).not.toContain('Rust async lifetime');
      expect(turn2.staticSystemPrompt).not.toContain('Alex\'s birthday');

      expect(turn1.dynamicSystemSuffix).toContain('PostgreSQL migration lock');
      expect(turn1.dynamicSystemSuffix).not.toContain('interview_answer');

      expect(turn2.dynamicSystemSuffix).toContain('Rust async lifetime');
      expect(turn2.dynamicSystemSuffix).toContain('Alex\'s birthday');
      expect(turn2.dynamicSystemSuffix).toContain('interview_answer');
      expect(turn1.dynamicSystemSuffix).not.toBe(turn2.dynamicSystemSuffix);

      // Combined fallback prompt keeps static prefix first and dynamic suffix trailing
      expect(turn1.prompt.startsWith(turn1.staticSystemPrompt)).toBe(true);
      expect(turn2.prompt.startsWith(turn2.staticSystemPrompt)).toBe(true);
    } finally {
      memoryStore.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('Anthropic and AnthropicCompat cache only the static system block (5m default), OpenAI/Copilot pin prompt_cache_key to staticSystemPrompt, and mid-conversation effort markers preserve prefix stability', async () => {
    // Large enough (> 4,100 chars -> > 1,024 tokens) to trigger Anthropic BP1
    const staticSystemPrompt = `Static agent instructions.\n${'Stable architecture context line.\n'.repeat(140)}`;
    const dynamicTurn1 = '## Relevant Memory\n- PostgreSQL lock_timeout=2s';
    const dynamicTurn2 = '## Relevant Memory\n- Rust async Arc<str> convention';

    // 1. Anthropic BP1: cache_control on block 0 (static) with default 5m ephemeral (no 1h ttl),
    //    block 1 (dynamic) uncached and trailing.
    const anthTurn1 = buildAnthropicChatRequestBody(
      'anthropic',
      {
        model: 'claude-sonnet-4-6',
        systemPrompt: staticSystemPrompt,
        dynamicSystemPrompt: dynamicTurn1,
        messages: [{ role: 'user', content: 'Turn 1 question' }],
      },
      { clampMaxTokens: (_m, req) => Math.min(req, 8192) },
    );
    const anthTurn2 = buildAnthropicChatRequestBody(
      'anthropic',
      {
        model: 'claude-sonnet-4-6',
        systemPrompt: staticSystemPrompt,
        dynamicSystemPrompt: dynamicTurn2,
        messages: [
          { role: 'user', content: 'Turn 1 question' },
          { role: 'assistant', content: 'Turn 1 answer' },
          { role: 'user', content: 'Turn 2 question' },
        ],
      },
      { clampMaxTokens: (_m, req) => Math.min(req, 8192) },
    );

    const sys1 = anthTurn1.body['system'] as Array<Record<string, unknown>>;
    const sys2 = anthTurn2.body['system'] as Array<Record<string, unknown>>;
    expect(sys1).toHaveLength(2);
    expect(sys2).toHaveLength(2);
    expect(sys1[0]).toEqual(sys2[0]);
    expect(sys1[0]!['text']).toBe(staticSystemPrompt);
    expect(sys1[0]!['cache_control']).toEqual({ type: 'ephemeral' }); // default 5m (no '1h' ttl)
    expect(sys1[1]!['text']).toBe(dynamicTurn1);
    expect(sys1[1]!['cache_control']).toBeUndefined();
    expect(sys2[1]!['text']).toBe(dynamicTurn2);
    expect(sys2[1]!['cache_control']).toBeUndefined();

    // Explicit 1h TTL still selectable when configured
    const anth1h = buildAnthropicChatRequestBody(
      'anthropic',
      {
        model: 'claude-sonnet-4-6',
        systemPrompt: staticSystemPrompt,
        dynamicSystemPrompt: dynamicTurn1,
        messages: [{ role: 'user', content: 'Turn 1 question' }],
      },
      {
        clampMaxTokens: (_m, req) => Math.min(req, 8192),
        cachePolicy: {
          get: (key) => (key === 'cache.stableTtl' ? '1h' : true),
        },
      },
    );
    const sys1h = anth1h.body['system'] as Array<Record<string, unknown>>;
    expect(sys1h[0]!['cache_control']).toEqual({ type: 'ephemeral', ttl: '1h' });

    // 2. Inline mid-conversation thinking-effort marker on budget-based Anthropic model:
    //    anchors top-level thinking.budget_tokens to baseline ('medium') so BP1/BP2 stay valid,
    //    and emits the effort transition marker in the uncached trailing system block.
    const budgetSpec: ReasoningEffortSpec = {
      kind: 'budget_tokens',
      values: ['low', 'medium', 'high'],
      defaultValue: 'medium',
      minBudgetTokens: 1024,
      canDisableReasoning: false,
      source: 'family',
    };
    const anthEffortBaseline = buildAnthropicChatRequestBody(
      'anthropic',
      {
        model: 'claude-sonnet-4-5',
        systemPrompt: staticSystemPrompt,
        dynamicSystemPrompt: dynamicTurn1,
        reasoningEffort: 'medium',
        reasoningEffortSpec: budgetSpec,
        messages: [{ role: 'user', content: 'Turn 1' }],
      },
      { clampMaxTokens: (_m, req) => Math.min(req, 32_768) },
    );
    const anthEffortChanged = buildAnthropicChatRequestBody(
      'anthropic',
      {
        model: 'claude-sonnet-4-5',
        systemPrompt: staticSystemPrompt,
        dynamicSystemPrompt: dynamicTurn2,
        reasoningEffort: 'high',
        previousReasoningEffort: 'medium',
        reasoningEffortSpec: budgetSpec,
        messages: [
          { role: 'user', content: 'Turn 1' },
          { role: 'assistant', content: 'Answer 1' },
          { role: 'user', content: 'Turn 2 deeper analysis' },
        ],
      },
      { clampMaxTokens: (_m, req) => Math.min(req, 32_768) },
    );
    expect(anthEffortChanged.body['thinking']).toEqual(anthEffortBaseline.body['thinking']);
    const sysChanged = anthEffortChanged.body['system'] as Array<Record<string, unknown>>;
    expect(String(sysChanged[1]!['text'])).toContain('medium -> high');
    expect(sysChanged[1]!['cache_control']).toBeUndefined();

    // 3. OpenAI / Copilot prompt_cache_key hashes staticSystemPrompt ONLY, never dynamicSystemPrompt or effort
    const oaiTurn1 = buildCompatChatRequest(
      {
        name: 'github-copilot',
        reasoningFormat: 'reasoning-effort',
        cacheCapability: getCacheCapability('github-copilot'),
        enablePromptCacheKey: true,
        trailingDynamicSystem: true,
      },
      {
        systemPrompt: staticSystemPrompt,
        dynamicSystemPrompt: dynamicTurn1,
        reasoningEffort: 'low',
        messages: [{ role: 'user', content: 'Turn 1' }],
      },
      'gpt-5',
    );
    const oaiTurn2 = buildCompatChatRequest(
      {
        name: 'github-copilot',
        reasoningFormat: 'reasoning-effort',
        cacheCapability: getCacheCapability('github-copilot'),
        enablePromptCacheKey: true,
        trailingDynamicSystem: true,
      },
      {
        systemPrompt: staticSystemPrompt,
        dynamicSystemPrompt: dynamicTurn2,
        reasoningEffort: 'high',
        previousReasoningEffort: 'low',
        messages: [
          { role: 'user', content: 'Turn 1' },
          { role: 'assistant', content: 'Answer 1' },
          { role: 'user', content: 'Turn 2' },
        ],
      },
      'gpt-5',
    );

    const expectedKey = computeStablePromptCacheKey('github-copilot', 'gpt-5', staticSystemPrompt);
    expect(oaiTurn1.body['prompt_cache_key']).toBe(expectedKey);
    expect(oaiTurn2.body['prompt_cache_key']).toBe(expectedKey);

    const oaiMessages2 = oaiTurn2.body['messages'] as Array<{ role: string; content: string }>;
    expect(oaiMessages2[0]).toEqual({ role: 'system', content: staticSystemPrompt });
    expect(oaiMessages2[oaiMessages2.length - 2]?.role).toBe('system');
    expect(oaiMessages2[oaiMessages2.length - 2]?.content).toContain(dynamicTurn2);
    expect(oaiMessages2[oaiMessages2.length - 2]?.content).toContain('low -> high');
    expect(oaiMessages2[oaiMessages2.length - 1]).toEqual({ role: 'user', content: 'Turn 2' });

    // 4. AnthropicCompatProvider mirrors Anthropic baseline-effort anchoring for budget_tokens models when caching is active
    const capturedBodies: Array<Record<string, unknown>> = [];
    const ssePayload = [
      'event: message_start',
      'data: {"type":"message_start","message":{"id":"msg_compat","type":"message","role":"assistant","content":[],"model":"claude-sonnet-4-5","stop_reason":null,"usage":{"input_tokens":10,"output_tokens":1}}}',
      '',
      'event: content_block_start',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}',
      '',
      'event: content_block_stop',
      'data: {"type":"content_block_stop","index":0}',
      '',
      'event: message_delta',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      '',
    ].join('\n');
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        capturedBodies.push((await req.json()) as Record<string, unknown>);
        return new Response(ssePayload, { headers: { 'Content-Type': 'text/event-stream' } });
      },
    });
    try {
      const baseURL = `http://127.0.0.1:${server.port}/v1`;
      const cachedCompat = new AnthropicCompatProvider({
        name: 'compat-cached',
        baseURL,
        apiKey: 'test-key-placeholder',
        models: ['claude-sonnet-4-5'],
        modelListing: 'none',
        enablePromptCaching: true,
      });
      await cachedCompat.chat({
        model: 'claude-sonnet-4-5',
        systemPrompt: staticSystemPrompt,
        dynamicSystemPrompt: dynamicTurn1,
        reasoningEffort: 'medium',
        reasoningEffortSpec: budgetSpec,
        messages: [{ role: 'user', content: 'Turn 1' }],
      });
      await cachedCompat.chat({
        model: 'claude-sonnet-4-5',
        systemPrompt: staticSystemPrompt,
        dynamicSystemPrompt: dynamicTurn2,
        reasoningEffort: 'high',
        previousReasoningEffort: 'medium',
        reasoningEffortSpec: budgetSpec,
        messages: [
          { role: 'user', content: 'Turn 1' },
          { role: 'assistant', content: 'Answer 1' },
          { role: 'user', content: 'Turn 2' },
        ],
      });
      expect(capturedBodies).toHaveLength(2);
      expect(capturedBodies[1]!['thinking']).toEqual(capturedBodies[0]!['thinking']);
      const compatSys = capturedBodies[1]!['system'] as Array<Record<string, unknown>>;
      expect(compatSys[0]!['cache_control']).toEqual({ type: 'ephemeral' });
      expect(String(compatSys[1]!['text'])).toContain('medium -> high');
      expect(compatSys[1]!['cache_control']).toBeUndefined();

      // Control: when prompt caching is disabled, effort updates top-level thinking directly
      const uncachedCompat = new AnthropicCompatProvider({
        name: 'compat-uncached',
        baseURL,
        apiKey: 'test-key-placeholder',
        models: ['claude-sonnet-4-5'],
        modelListing: 'none',
        enablePromptCaching: false,
      });
      await uncachedCompat.chat({
        model: 'claude-sonnet-4-5',
        systemPrompt: staticSystemPrompt,
        dynamicSystemPrompt: dynamicTurn2,
        reasoningEffort: 'high',
        previousReasoningEffort: 'medium',
        reasoningEffortSpec: budgetSpec,
        messages: [
          { role: 'user', content: 'Turn 1' },
          { role: 'assistant', content: 'Answer 1' },
          { role: 'user', content: 'Turn 2' },
        ],
      });
      expect(capturedBodies[2]!['thinking']).not.toEqual(capturedBodies[0]!['thinking']);
    } finally {
      server.stop(true);
    }
  });

  test('default cache.stableTtl is 5m (1h selectable) and codemode is directly exposed in full and codemode-first profiles', () => {
    expect(DEFAULT_CONFIG.cache.stableTtl).toBe('5m');
    expect(getStableTtl(getCacheCapability('anthropic'))?.label).toBe('5m');

    const defaultStrat = resolveCacheStrategy({
      providerName: 'anthropic',
      systemPromptTokens: 2000,
      toolCount: 5,
      toolTokens: 1000,
      conversationTurns: 1,
      conversationTokens: 200,
    });
    expect(defaultStrat.breakpoints[0]?.ttl).toBe('5m');
    expect(defaultStrat.breakpoints[0]?.ttlSeconds).toBe(300);

    const explicit1hStrat = resolveCacheStrategy(
      {
        providerName: 'anthropic',
        systemPromptTokens: 2000,
        toolCount: 5,
        toolTokens: 1000,
        conversationTurns: 1,
        conversationTokens: 200,
      },
      { get: (key) => (key === 'cache.stableTtl' ? '1h' : true) },
    );
    expect(explicit1hStrat.breakpoints[0]?.ttl).toBe('1h');
    expect(explicit1hStrat.breakpoints[0]?.ttlSeconds).toBe(3600);

    // Codemode ergonomics: directly exposed with full schema (not a stub) when registered
    expect(CODEMODE_DEFINITION.core).toBe(true);
    const registry = new ToolRegistry();
    registry.register({
      definition: CODEMODE_DEFINITION,
      execute: async () => ({ callId: 'c', success: true, output: 'ok' }),
    });
    registry.register({
      definition: {
        name: 'read',
        core: true,
        description: 'Read file',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
      execute: async () => ({ callId: 'c', success: true, output: 'ok' }),
    });
    registry.register({
      definition: {
        name: 'secondary_tool',
        description: 'Secondary tool that stays deferred in full profile.',
        parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      },
      execute: async () => ({ callId: 'c', success: true, output: 'ok' }),
    });

    const fullDefs = registry.getModelToolDefinitions('full');
    const codemodeFull = fullDefs.find((d) => d.name === 'codemode');
    const secondaryFull = fullDefs.find((d) => d.name === 'secondary_tool');
    expect(codemodeFull).toBeDefined();
    expect(Object.keys((codemodeFull!.parameters['properties'] as Record<string, unknown>) ?? {})).toContain('code');
    expect(codemodeFull!.description).toContain('QuickJS-WASM');
    // Backwards-compatible full profile keeps secondary tools as compact stubs
    expect(secondaryFull).toBeDefined();
    expect(Object.keys((secondaryFull!.parameters['properties'] as Record<string, unknown>) ?? {})).toHaveLength(0);

    // codemode-first stays crisp: codemode + core + tool_schema, secondary omitted
    const leanNames = registry.getModelToolDefinitions('codemode-first').map((d) => d.name);
    expect(leanNames).toContain('codemode');
    expect(leanNames).toContain('read');
    expect(leanNames).toContain('tool_schema');
    expect(leanNames).not.toContain('secondary_tool');

    // Disabling tools.codemode.enabled at runtime removes codemode from offered definitions, tool_schema, and deferredCallRefusal
    registry.setCodemodeEnabled(false);
    expect(registry.getModelToolDefinitions('full').some((d) => d.name === 'codemode')).toBe(false);
    expect(registry.deferredCallRefusal('call-1', 'codemode', {})).toBeUndefined();
    const disabledCodemodeFirst = registry.getModelToolDefinitions('codemode-first').map((d) => d.name);
    expect(disabledCodemodeFirst).not.toContain('codemode');
    expect(disabledCodemodeFirst).toContain('secondary_tool');
    registry.setCodemodeEnabled(true);
    expect(registry.getModelToolDefinitions('full').some((d) => d.name === 'codemode')).toBe(true);
  });

  test('PromptCacheWarmer gates on positive EV, skips unreplayable Anthropic budget_tokens thinking, and auto-disables after miss streak until touch()', async () => {
    // 1. EV-gated warming: skip with negative-ev when savings <= pingCost * ratio or tokens < minCacheableTokens
    let pingCalls = 0;
    let savingsUsd = 0.002;
    let cacheableTokens = 500;
    const evWarmer = new PromptCacheWarmer({
      getSettings: () => ({ enabled: true, maxIdleWindowMinutes: 15, intervalMinutes: 4 }),
      getSessionSpendUsd: () => 0,
      getBudgetAlertUsd: () => 0,
      estimatedPingCostUsd: 0.005,
      estimateCacheWriteSavingsUsd: () => savingsUsd,
      minExpectedValueRatio: 1.5,
      minCacheableTokens: 1024,
      getEstimatedCacheableTokens: () => cacheableTokens,
      sendWarmPing: async () => {
        pingCalls += 1;
        return { sent: true, cacheHit: true };
      },
    });
    try {
      expect(await evWarmer.tick()).toEqual({ sent: false, reason: 'negative-ev' });
      cacheableTokens = 4_000;
      expect(await evWarmer.tick()).toEqual({ sent: false, reason: 'negative-ev' }); // 0.002 <= 0.005 * 1.5
      savingsUsd = 0.01;
      expect(await evWarmer.tick()).toEqual({ sent: true });
      expect(pingCalls).toBe(1);
    } finally {
      evWarmer.dispose();
    }

    // 2. Miss-streak auto-disable: 2 consecutive cacheHit=false pauses warming until touch()
    let hitNext = false;
    let streakPings = 0;
    const streakWarmer = new PromptCacheWarmer({
      getSettings: () => ({ enabled: true, maxIdleWindowMinutes: 15, intervalMinutes: 4 }),
      getSessionSpendUsd: () => 0,
      getBudgetAlertUsd: () => 0,
      maxMissStreak: 2,
      sendWarmPing: async () => {
        streakPings += 1;
        return { sent: true, cacheHit: hitNext };
      },
    });
    try {
      expect(await streakWarmer.tick()).toEqual({ sent: true });
      expect(streakWarmer.missStreak).toBe(1);
      // A cache hit resets the streak
      hitNext = true;
      expect(await streakWarmer.tick()).toEqual({ sent: true });
      expect(streakWarmer.missStreak).toBe(0);
      // Two consecutive misses auto-disable warming
      hitNext = false;
      expect(await streakWarmer.tick()).toEqual({ sent: true });
      expect(await streakWarmer.tick()).toEqual({ sent: true });
      expect(streakWarmer.missStreak).toBe(2);
      expect(await streakWarmer.tick()).toEqual({ sent: false, reason: 'miss-streak-disabled' });
      expect(streakPings).toBe(4);
      // Real user turn (touch()) resets streak and re-enables warming
      streakWarmer.touch();
      expect(streakWarmer.missStreak).toBe(0);
      hitNext = true;
      expect(await streakWarmer.tick()).toEqual({ sent: true });
      expect(streakPings).toBe(5);
    } finally {
      streakWarmer.dispose();
    }

    // 3. Orchestrator warmer: skips cache-incapable providers ('none'), skips Anthropic budget_tokens thinking,
    //    and reports cacheHit from response.usage.cacheReadTokens
    const conv = new ConversationManager();
    conv.addUserMessage('Earlier prompt');
    conv.addAssistantMessage('Earlier reply');
    const chatRequests: ChatRequest[] = [];
    let nextCacheReadTokens = 0;
    let currentModel: ModelDefinition = {
      id: 'mistral-large',
      provider: 'mistral',
      registryKey: 'mistral:mistral-large',
      displayName: 'Mistral Large',
      description: 'Mistral',
      contextWindow: 128_000,
      selectable: true,
      pricing: { input: 2, output: 6 },
      capabilities: { toolCalling: true, codeEditing: true, reasoning: false, multimodal: false },
    };
    let configuredEffort: string | undefined = 'medium';
    const fakeProvider: LLMProvider = {
      name: 'anthropic',
      adapterKind: 'anthropic',
      models: ['claude-sonnet-4-5'],
      credentialAuthority: 'anonymous',
      async chat(req: ChatRequest) {
        chatRequests.push(req);
        return {
          content: '',
          toolCalls: [],
          usage: { inputTokens: 2_000, outputTokens: 1, cacheReadTokens: nextCacheReadTokens },
          stopReason: 'completed',
        };
      },
    };
    const fakeRegistry = {
      getCurrentModel: () => currentModel,
      getForModel: () => fakeProvider,
      resolveModelPricing: () => ({
        status: 'priced' as const,
        source: 'catalog' as const,
        rates: {
          inputPerMTok: currentModel.pricing?.input ?? 3,
          outputPerMTok: currentModel.pricing?.output ?? 15,
          ...(currentModel.provider === 'anthropic' ? { cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75 } : {}),
        },
      }),
      cacheRatios: (p: string) => (p === 'anthropic' ? { read: 0.1, write: 1.25 } : undefined),
    };
    const fakeConfig = {
      get: (key: string) => {
        if (key === 'provider.promptCacheWarming.enabled') return true;
        if (key === 'provider.reasoningEffort') return configuredEffort;
        return undefined;
      },
    };
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const orchWarmer = createOrchestratorPromptCacheWarmer({
      conversation: conv,
      toolRegistry: new ToolRegistry(),
      getUsage: () => usage,
      getLastInputTokens: () => 4_000,
      getCoreServices: () => ({
        configManager: fakeConfig as unknown as ConfigManager,
        providerRegistry: fakeRegistry as unknown as never,
      }),
      getSystemPrompt: () => 'Static prompt',
    });
    try {
      // Provider with cacheCapability 'none' (mistral) -> skipped with negative-ev
      expect(await orchWarmer.tick()).toEqual({ sent: false, reason: 'negative-ev' });
      expect(chatRequests).toHaveLength(0);

      // Anthropic budget_tokens model with active thinking budget -> skipped with unreplayable-thinking
      currentModel = {
        id: 'claude-sonnet-4-5',
        provider: 'anthropic',
        registryKey: 'anthropic:claude-sonnet-4-5',
        displayName: 'Claude Sonnet 4.5',
        description: 'Anthropic budget model',
        contextWindow: 200_000,
        selectable: true,
        pricing: { input: 3, output: 15 },
        capabilities: { toolCalling: true, codeEditing: true, reasoning: true, multimodal: true },
        reasoningEffort: {
          kind: 'budget_tokens',
          values: ['none', 'low', 'medium', 'high'],
          defaultValue: 'medium',
          minBudgetTokens: 1024,
          canDisableReasoning: true,
          source: 'family',
        },
      };
      expect(await orchWarmer.tick()).toEqual({ sent: false, reason: 'unreplayable-thinking' });
      expect(chatRequests).toHaveLength(0);

      // With reasoning effort disabled ('none'), warming proceeds, sends the exact composed static turn system prompt,
      // and tracks cache misses -> auto-disables after 2 misses
      configuredEffort = 'none';
      nextCacheReadTokens = 0;
      expect(await orchWarmer.tick()).toEqual({ sent: true });
      expect(await orchWarmer.tick()).toEqual({ sent: true });
      expect(await orchWarmer.tick()).toEqual({ sent: false, reason: 'miss-streak-disabled' });
      expect(chatRequests).toHaveLength(2);
      expect(chatRequests[0]!.systemPrompt).toBe(composeStaticTurnSystemPrompt('Static prompt'));
    } finally {
      orchWarmer.dispose();
    }

    // 4. OpenAI gpt-4o (50% cache read discount, no write surcharge) is rejected as negative-ev (no fabricated 1.25x surcharge),
    //    while an unpriced explicit-cache model (pricing.status === 'unknown') is NOT falsely rejected as negative-ev,
    //    and getLastEffectiveSystemPrompt() is replayed byte-for-byte when available.
    let modelCase: 'openai-gpt4o' | 'anthropic-unknown' = 'openai-gpt4o';
    const pricingChatRequests: ChatRequest[] = [];
    const openaiModel: ModelDefinition = {
      id: 'gpt-4o',
      provider: 'openai',
      registryKey: 'openai:gpt-4o',
      displayName: 'GPT-4o',
      description: 'OpenAI GPT-4o',
      contextWindow: 128_000,
      selectable: true,
      pricing: { input: 2.5, output: 10 },
      capabilities: { toolCalling: true, codeEditing: true, reasoning: false, multimodal: true },
    };
    const unknownAnthropicModel: ModelDefinition = {
      id: 'claude-custom-preview',
      provider: 'anthropic',
      registryKey: 'anthropic:claude-custom-preview',
      displayName: 'Claude Custom Preview',
      description: 'Unpriced explicit-cache model',
      contextWindow: 200_000,
      selectable: true,
      capabilities: { toolCalling: true, codeEditing: true, reasoning: false, multimodal: true },
    };
    const pricingProvider: LLMProvider = {
      name: 'pricing-probe',
      models: ['gpt-4o', 'claude-custom-preview'],
      credentialAuthority: 'anonymous',
      async chat(req: ChatRequest) {
        pricingChatRequests.push(req);
        return {
          content: '',
          toolCalls: [],
          usage: { inputTokens: 100, outputTokens: 1, cacheReadTokens: 3_900 },
          stopReason: 'completed',
        };
      },
    };
    const pricingRegistry = {
      getCurrentModel: () => (modelCase === 'openai-gpt4o' ? openaiModel : unknownAnthropicModel),
      getForModel: () => pricingProvider,
      resolveModelPricing: () =>
        modelCase === 'openai-gpt4o'
          ? {
              status: 'priced' as const,
              source: 'catalog' as const,
              rates: { inputPerMTok: 2.5, outputPerMTok: 10, cacheReadPerMTok: 1.25 },
            }
          : { status: 'unknown' as const },
      cacheRatios: (p: string) => (p === 'openai' ? { read: 0.5 } : undefined),
    };
    let lastEffectivePrompt: string | undefined;
    const pricingWarmer = createOrchestratorPromptCacheWarmer({
      conversation: conv,
      toolRegistry: new ToolRegistry(),
      getUsage: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
      getLastInputTokens: () => 4_000,
      getLastEffectiveSystemPrompt: () => lastEffectivePrompt,
      getCoreServices: () => ({
        configManager: fakeConfig as unknown as ConfigManager,
        providerRegistry: pricingRegistry as unknown as never,
      }),
      getSystemPrompt: () => 'Static prompt',
    });
    try {
      // OpenAI gpt-4o: 50% cache read discount with no write surcharge (write multiplier 1.0, never fabricated 1.25)
      // has avoided savings ($0.005) <= ping cost ($0.00501), so it must skip as negative-ev.
      expect(await pricingWarmer.tick()).toEqual({ sent: false, reason: 'negative-ev' });
      expect(pricingChatRequests).toHaveLength(0);

      // Explicit-cache Anthropic model with pricing.status === 'unknown': savings is undefined,
      // so EV comparison is skipped rather than falsely rejecting as negative-ev.
      modelCase = 'anthropic-unknown';
      lastEffectivePrompt = 'HOOK_MUTATED_EXACT_TURN_SYSTEM_PROMPT';
      expect(await pricingWarmer.tick()).toEqual({ sent: true });
      expect(pricingChatRequests).toHaveLength(1);
      expect(pricingChatRequests[0]!.systemPrompt).toBe('HOOK_MUTATED_EXACT_TURN_SYSTEM_PROMPT');
    } finally {
      pricingWarmer.dispose();
    }
  });
});
