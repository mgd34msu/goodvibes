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
import { computeStablePromptCacheKey } from '../platform/src/platform/providers/prompt-cache-warming.js';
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
});
