import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import type { JudgmentPort } from '@goodvibes/judgment';
import { ToolRegistry, type CoreToolDefinition } from '@goodvibes/tools-core';
import {
  applyContextEdits,
  CompactionManager,
  CompactionSnapshotStore,
  computeToolLoadoutDelta,
  createContextEdit,
  estimateConversationTokens,
  evaluateModelLimits,
  evaluateModelReadiness,
  failToolCallsFromTruncatedMessage,
  formatToolLoadoutDeltaNotice,
  hasOrphanToolResult,
  isTruncatedStopReason,
  NativeAgentDriver,
  resolveEffectiveContextTokens,
  routeDecisionWithBattery,
  type CompactableMessage,
  type FetchLike,
} from './index.ts';

const publicDns = async () => [{ address: '93.184.216.34', family: 4 as const }];

function makeStubJudgmentPort(
  responder: (questions: Record<string, { type: string }>, state: Record<string, unknown>) => Record<string, unknown>,
): JudgmentPort {
  return {
    ask: async (req: {
      readonly questions: Record<string, { type: string }>;
      readonly state: Record<string, unknown>;
    }) => ({
      answers: responder(req.questions, req.state),
      model: 'jev-test',
      usage: { input_tokens: 10, output_tokens: 5 },
      latencyMs: 1,
    }),
  } as unknown as JudgmentPort;
}

function makeSimpleTool(
  name: string,
  description: string,
  onExecute?: (args: { readonly value?: string | undefined }) => void,
): CoreToolDefinition {
  const schema = z.object({ value: z.string().optional() });
  return {
    name,
    description,
    riskClass: 'read',
    inputSchema: schema,
    describeActivity: (input) => {
      const parsed = input as { readonly value?: string | undefined };
      return { label: `Run ${name}`, detail: parsed.value };
    },
    execute: async (input) => {
      const parsed = input as { readonly value?: string | undefined };
      onExecute?.(parsed);
      return { ok: true, output: `${name}:${parsed.value ?? 'ok'}` };
    },
  };
}

function makeSseResponse(chunks: readonly string[]): Response {
  const encoder = new TextEncoder();
  const payload = chunks.join('');
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(payload));
        controller.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
}

describe('Wave 3A: Truncated tool-call rejection, cache-preserving tool deltas, context_edit & routing batteries', () => {
  test('failToolCallsFromTruncatedMessage rejects every tool call from length/max_tokens responses across all 4 wire adapters without executing any tool', async () => {
    expect(isTruncatedStopReason('length')).toBe(true);
    expect(isTruncatedStopReason('max_tokens')).toBe(true);
    expect(isTruncatedStopReason('MAX_TOKENS')).toBe(true);
    expect(isTruncatedStopReason('max_output_tokens')).toBe(true);
    expect(isTruncatedStopReason('stop')).toBe(false);
    expect(isTruncatedStopReason('end_turn')).toBe(false);
    expect(isTruncatedStopReason(undefined)).toBe(false);

    const directResults = failToolCallsFromTruncatedMessage(
      [
        { id: 'c1', name: 'alpha' },
        { id: 'c2', name: 'beta' },
      ],
      'max_tokens',
    );
    expect(directResults).toHaveLength(2);
    expect(directResults[0]?.isError).toBe(true);
    expect(directResults[0]?.role).toBe('tool');
    expect(directResults[0]?.toolCallId).toBe('c1');
    expect(directResults[0]?.content).toContain('output length limit');
    expect(directResults[0]?.content).toContain('max_tokens');
    expect(directResults[1]?.toolCallId).toBe('c2');
    expect(directResults[1]?.isError).toBe(true);

    // 1. OpenAI Compatible (`finish_reason: 'length'`) with 2 tool calls (1 valid JSON + 1 truncated JSON) -> ZERO executed on round 1, clean execution on round 2
    {
      const executed: string[] = [];
      let approvals = 0;
      const tools = new ToolRegistry();
      tools.register(makeSimpleTool('alpha', 'Alpha tool', (a) => executed.push(`alpha:${a.value ?? ''}`)));
      tools.register(makeSimpleTool('beta', 'Beta tool', (a) => executed.push(`beta:${a.value ?? ''}`)));

      const seenBodies: Array<Record<string, unknown>> = [];
      const fakeFetch: FetchLike = async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        seenBodies.push(body);
        if (seenBodies.length === 1) {
          return Response.json({
            choices: [
              {
                finish_reason: 'length',
                message: {
                  content: 'Calling both tools...',
                  tool_calls: [
                    { id: 'oai-tc-1', type: 'function', function: { name: 'alpha', arguments: '{"value":"valid-but-truncated-turn"}' } },
                    { id: 'oai-tc-2', type: 'function', function: { name: 'beta', arguments: '{"value":"cut-off' } },
                  ],
                },
              },
            ],
          });
        }
        if (seenBodies.length === 2) {
          return Response.json({
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  content: '',
                  tool_calls: [
                    { id: 'oai-tc-3', type: 'function', function: { name: 'alpha', arguments: '{"value":"retry-ok"}' } },
                  ],
                },
              },
            ],
          });
        }
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content: 'All done cleanly.' } }],
        });
      };

      const driver = new NativeAgentDriver({
        tools,
        maxRetries: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key' }),
        fetchImpl: fakeFetch,
      });
      const session = await driver.startSession({ sessionId: 's-trunc-oai', cwd: '/tmp', model: 'openai/gpt-4.1' });
      const toolStatuses: Array<{ id: string; status: string }> = [];
      const res = await session.sendTurn(
        'Run tools',
        {
          onDelta: () => {},
          onToolCall: () => {},
          onToolResult: (callId, status) => toolStatuses.push({ id: callId, status }),
          onApproval: async () => {
            approvals += 1;
            return true;
          },
        },
        new AbortController().signal,
      );
      expect(res.content).toContain('All done cleanly.');
      expect(executed).toEqual(['alpha:retry-ok']);
      expect(approvals).toBe(1);
      expect(toolStatuses.slice(0, 2)).toEqual([
        { id: 'oai-tc-1', status: 'error' },
        { id: 'oai-tc-2', status: 'error' },
      ]);
      const round2Messages = seenBodies[1]?.['messages'] as Array<{ role: string; tool_call_id?: string; content?: string }>;
      const errTools = round2Messages.filter((m) => m.role === 'tool');
      expect(errTools).toHaveLength(2);
      expect(errTools[0]?.tool_call_id).toBe('oai-tc-1');
      expect(errTools[0]?.content).toContain('output length limit');
      expect(errTools[1]?.tool_call_id).toBe('oai-tc-2');
      expect(errTools[1]?.content).toContain('output length limit');
      await session.stop();
      driver.dispose();
    }

    // 2. Anthropic SSE (`stop_reason: 'max_tokens'`) -> ZERO executed, wire `tool_result` has `is_error: true`
    {
      const executed: string[] = [];
      const tools = new ToolRegistry();
      tools.register(makeSimpleTool('alpha', 'Alpha tool', (a) => executed.push(`alpha:${a.value ?? ''}`)));
      const seenBodies: Array<Record<string, unknown>> = [];
      const fakeFetch: FetchLike = async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        seenBodies.push(body);
        if (seenBodies.length === 1) {
          return makeSseResponse([
            `data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 100 } } })}\n\n`,
            `data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'anth-tc-1', name: 'alpha' } })}\n\n`,
            `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"value":"truncated' } })}\n\n`,
            `data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 50 } })}\n\n`,
            `data: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
          ]);
        }
        return Response.json({
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'Recovered after max_tokens' }],
          usage: { input_tokens: 120, output_tokens: 12 },
        });
      };

      const driver = new NativeAgentDriver({
        tools,
        maxRetries: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'test-key' }),
        fetchImpl: fakeFetch,
      });
      const session = await driver.startSession({ sessionId: 's-trunc-anth', cwd: '/tmp', model: 'anthropic/claude-sonnet-4-6' });
      const res = await session.sendTurn(
        'Do work',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(res.content).toBe('Recovered after max_tokens');
      expect(executed).toEqual([]);
      expect(seenBodies).toHaveLength(2);
      const anthRound2Msgs = seenBodies[1]?.['messages'] as Array<{ role: string; content: unknown }>;
      const allAnthBlocks = anthRound2Msgs
        .filter((m) => m.role === 'user' && Array.isArray(m.content))
        .flatMap((m) => m.content as Array<Record<string, unknown>>);
      const errBlock = allAnthBlocks.find((b) => b['type'] === 'tool_result');
      expect(errBlock?.['tool_use_id']).toBe('anth-tc-1');
      expect(errBlock?.['is_error']).toBe(true);
      expect(String(errBlock?.['content'] ?? '')).toContain('output length limit');
      await session.stop();
      driver.dispose();
    }

    // 3. OpenAI Responses SSE (`response.incomplete` with `max_output_tokens`) -> ZERO executed
    {
      const executed: string[] = [];
      const tools = new ToolRegistry();
      tools.register(makeSimpleTool('alpha', 'Alpha tool', (a) => executed.push(`alpha:${a.value ?? ''}`)));
      const seenBodies: Array<Record<string, unknown>> = [];
      const fakeFetch: FetchLike = async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        seenBodies.push(body);
        if (seenBodies.length === 1) {
          return makeSseResponse([
            `data: ${JSON.stringify({ type: 'response.output_item.added', item: { id: 'fc-1', call_id: 'resp-tc-1', type: 'function_call', name: 'alpha', arguments: '' } })}\n\n`,
            `data: ${JSON.stringify({ type: 'response.function_call_arguments.delta', item_id: 'fc-1', delta: '{"value":"partial"}' })}\n\n`,
            `data: ${JSON.stringify({ type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, usage: { input_tokens: 40, output_tokens: 20 } } })}\n\n`,
          ]);
        }
        return Response.json({
          status: 'completed',
          output_text: 'Responses recovered',
          usage: { input_tokens: 60, output_tokens: 10 },
        });
      };

      const driver = new NativeAgentDriver({
        tools,
        maxRetries: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'openai-responses', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key' }),
        fetchImpl: fakeFetch,
      });
      const session = await driver.startSession({ sessionId: 's-trunc-resp', cwd: '/tmp', model: 'openai/gpt-5' });
      const res = await session.sendTurn(
        'Do work',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(res.content).toBe('Responses recovered');
      expect(executed).toEqual([]);
      const inputItems = seenBodies[1]?.['input'] as Array<Record<string, unknown>>;
      const errOut = inputItems.find((i) => i['type'] === 'function_call_output');
      expect(errOut?.['call_id']).toBe('resp-tc-1');
      expect(String(errOut?.['output'] ?? '')).toContain('output length limit');
      await session.stop();
      driver.dispose();
    }

    // 4. Gemini (`finishReason: 'MAX_TOKENS'`) -> ZERO executed, `functionResponse.response.isError === true`
    {
      const executed: string[] = [];
      const tools = new ToolRegistry();
      tools.register(makeSimpleTool('alpha', 'Alpha tool', (a) => executed.push(`alpha:${a.value ?? ''}`)));
      const seenBodies: Array<Record<string, unknown>> = [];
      const fakeFetch: FetchLike = async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        seenBodies.push(body);
        if (seenBodies.length === 1) {
          return Response.json({
            candidates: [
              {
                finishReason: 'MAX_TOKENS',
                content: {
                  parts: [{ functionCall: { name: 'alpha', args: { value: 'salvaged' } } }],
                },
              },
            ],
          });
        }
        return Response.json({
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'Gemini recovered' }] } }],
        });
      };

      const driver = new NativeAgentDriver({
        tools,
        maxRetries: 0,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => ({ kind: 'google', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'test-key' }),
        fetchImpl: fakeFetch,
      });
      const session = await driver.startSession({ sessionId: 's-trunc-gem', cwd: '/tmp', model: 'google/gemini-2.5-pro' });
      const res = await session.sendTurn(
        'Do work',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(res.content).toBe('Gemini recovered');
      expect(executed).toEqual([]);
      const contents = seenBodies[1]?.['contents'] as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
      const fnRespPart = contents.flatMap((c) => c.parts).find((p) => 'functionResponse' in p);
      const fnResp = fnRespPart?.['functionResponse'] as { name?: string; response?: { content?: string; isError?: boolean } } | undefined;
      expect(fnResp?.name).toBe('alpha');
      expect(fnResp?.response?.isError).toBe(true);
      expect(fnResp?.response?.content).toContain('output length limit');
      await session.stop();
      driver.dispose();
    }
  });

  test('computeToolLoadoutDelta emits append-only [Tool Loadout Update] deltas without mutating turn-1 system prefix while keeping live dispatch synchronized', async () => {
    const pureDelta = computeToolLoadoutDelta(['read', 'write', 'grep'], ['grep', 'mcp_search', 'read', 'apply']);
    expect(pureDelta).toEqual({
      toolsAdded: ['apply', 'mcp_search'],
      toolsRemoved: ['write'],
      changed: true,
    });
    expect(computeToolLoadoutDelta(['a', 'b'], ['b', 'a'])).toEqual({
      toolsAdded: [],
      toolsRemoved: [],
      changed: false,
    });
    const notice = formatToolLoadoutDeltaNotice(pureDelta, [{ name: 'mcp_search', description: 'Search MCP index' }]);
    expect(notice).toContain('[Tool Loadout Update]');
    expect(notice).toContain('Tools added: apply, mcp_search');
    expect(notice).toContain('- mcp_search: Search MCP index');
    expect(notice).toContain('Tools removed: write');

    // End-to-end Anthropic multi-turn session with mid-session tool addition & removal
    const executed: string[] = [];
    const tools = new ToolRegistry();
    tools.register(makeSimpleTool('tool_alpha', 'Baseline alpha', (a) => executed.push(`alpha:${a.value ?? ''}`)));
    tools.register(makeSimpleTool('tool_beta', 'Baseline beta', (a) => executed.push(`beta:${a.value ?? ''}`)));

    const observedDeltas: Array<{ readonly toolsAdded: readonly string[]; readonly toolsRemoved: readonly string[] }> = [];
    const seenBodies: Array<Record<string, unknown>> = [];
    let callIdx = 0;
    const fakeFetch: FetchLike = async (_url, init) => {
      callIdx += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      seenBodies.push(body);
      if (callIdx === 1) {
        return Response.json({
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'Turn 1 complete.' }],
          usage: { input_tokens: 200, output_tokens: 15 },
        });
      }
      if (callIdx === 2) {
        // Turn 2 round 1: model tries BOTH the newly added tool_gamma AND the removed tool_beta
        return Response.json({
          stop_reason: 'tool_use',
          content: [
            { type: 'tool_use', id: 'tu-gamma', name: 'tool_gamma', input: { value: 'fresh' } },
            { type: 'tool_use', id: 'tu-beta', name: 'tool_beta', input: { value: 'stale' } },
          ],
          usage: { input_tokens: 240, output_tokens: 25 },
        });
      }
      if (callIdx === 3) {
        return Response.json({
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'Turn 2 complete.' }],
          usage: { input_tokens: 260, output_tokens: 15 },
        });
      }
      return Response.json({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'Turn 3 complete.' }],
        usage: { input_tokens: 280, output_tokens: 15 },
      });
    };

    const driver = new NativeAgentDriver({
      tools,
      maxRetries: 0,
      dnsLookupFn: publicDns,
      onToolLoadoutDelta: (ev) => observedDeltas.push({ toolsAdded: ev.toolsAdded, toolsRemoved: ev.toolsRemoved }),
      resolveEndpoint: () => ({ kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'test-key' }),
      fetchImpl: fakeFetch,
    });
    const session = await driver.startSession({
      sessionId: 's-loadout-cache',
      cwd: '/tmp',
      model: 'anthropic/claude-sonnet-4-6',
      systemPrompt: 'STATIC-TURN-1-SYSTEM-PREFIX',
    });

    // Turn 1 pins baseline tools [tool_alpha, tool_beta]
    const t1 = await session.sendTurn(
      'First turn',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(t1.content).toBe('Turn 1 complete.');
    expect(observedDeltas).toHaveLength(0);

    // Mid-session change: remove tool_beta, add tool_gamma
    tools.unregister('tool_beta');
    tools.register(makeSimpleTool('tool_gamma', 'Dynamic MCP gamma', (a) => executed.push(`gamma:${a.value ?? ''}`)));

    const t2 = await session.sendTurn(
      'Second turn after tool change',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(t2.content).toBe('Turn 2 complete.');

    // Turn 1 system prefix must remain 100% unmutated across all requests
    const sysText = (b: Record<string, unknown> | undefined): string => {
      const sys = b?.['system'] as Array<{ text: string }> | undefined;
      return sys?.map((s) => s.text).join('\n') ?? '';
    };
    expect(sysText(seenBodies[0])).toBe('STATIC-TURN-1-SYSTEM-PREFIX');
    expect(sysText(seenBodies[1])).toBe('STATIC-TURN-1-SYSTEM-PREFIX');
    expect(sysText(seenBodies[2])).toBe('STATIC-TURN-1-SYSTEM-PREFIX');

    // Delta event and append-only [Tool Loadout Update] in turn-2 conversation stream
    expect(observedDeltas).toEqual([{ toolsAdded: ['tool_gamma'], toolsRemoved: ['tool_beta'] }]);
    const turn2WireText = JSON.stringify(seenBodies[1]?.['messages']);
    expect(turn2WireText).toContain('[Tool Loadout Update]');
    expect(turn2WireText).toContain('Tools added: tool_gamma');
    expect(turn2WireText).toContain('Tools removed: tool_beta');

    // Wire tools preserved turn-1 baseline prefix order [tool_alpha, tool_beta] and appended tool_gamma at the end
    const turn1ToolNames = (seenBodies[0]?.['tools'] as Array<{ name: string }>).map((t) => t.name);
    const turn2ToolNames = (seenBodies[1]?.['tools'] as Array<{ name: string }>).map((t) => t.name);
    expect(turn1ToolNames).toEqual(['tool_alpha', 'tool_beta']);
    expect(turn2ToolNames).toEqual(['tool_alpha', 'tool_beta', 'tool_gamma']);

    // Live callable dispatch synchronized: tool_gamma executed, removed tool_beta was rejected and NOT executed
    expect(executed).toEqual(['gamma:fresh']);
    const turn2Round2Str = JSON.stringify(seenBodies[2]?.['messages']);
    expect(turn2Round2Str).toContain('Unknown tool: tool_beta (removed from active tool loadout)');

    // Turn 3: remove tool_gamma -> wire tools remain append-only (do not shrink) and removal delta is emitted
    tools.unregister('tool_gamma');
    const t3 = await session.sendTurn(
      'Third turn after removing gamma',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(t3.content).toBe('Turn 3 complete.');
    expect(sysText(seenBodies[3])).toBe('STATIC-TURN-1-SYSTEM-PREFIX');
    const turn3ToolNames = (seenBodies[3]?.['tools'] as Array<{ name: string }>).map((t) => t.name);
    expect(turn3ToolNames).toEqual(['tool_alpha', 'tool_beta', 'tool_gamma']);
    expect(observedDeltas).toEqual([
      { toolsAdded: ['tool_gamma'], toolsRemoved: ['tool_beta'] },
      { toolsAdded: [], toolsRemoved: ['tool_gamma'] },
    ]);

    await session.stop();
    driver.dispose();
  });

  test('non-destructive context_edit rewrite/omit and automatic token-usage invalidation in CompactionManager & NativeDriverSession', async () => {
    const original: CompactableMessage[] = [
      { id: 'm0', role: 'system', content: 'System prompt' },
      { id: 'm1', role: 'user', content: 'Huge noisy prompt ' + 'A'.repeat(2_000) },
      {
        id: 'm2',
        role: 'assistant',
        content: 'Calling read',
        toolCalls: [{ id: 'tc-1', name: 'read', arguments: '{"path":"a.ts"}' }],
      },
      { id: 'm3', role: 'tool', toolCallId: 'tc-1', toolName: 'read', content: 'Large file output ' + 'B'.repeat(2_000) },
      { id: 'm4', role: 'assistant', content: 'Summary of findings' },
      { id: 'm5', role: 'user', content: 'Latest follow-up' },
    ];
    const originalSnapshot = structuredClone(original);

    // 1. Pure applyContextEdits: rewrite by ID + omit by index (cascades paired tool result so no orphan tools remain)
    const editRewrite = createContextEdit({
      targetMessageId: 'm1',
      operation: 'rewrite',
      replacementContent: 'Concise prompt',
      reason: 'Trim redundant boilerplate',
    });
    const editOmitAssistant = createContextEdit({
      targetIndex: 1,
      operation: 'omit',
      reason: 'Drop obsolete tool turn',
    });
    const projected = applyContextEdits(original, [editRewrite, editOmitAssistant]);

    // Original transcript must be 100% untouched (non-destructive)
    expect(original).toEqual(originalSnapshot);
    expect(projected.map((m) => m.id)).toEqual(['m0', 'm1', 'm4', 'm5']);
    expect(projected[1]?.content).toBe('Concise prompt');
    expect(hasOrphanToolResult(projected)).toBe(false);

    // Later append-only edit overrides earlier edit on same target
    const editRewriteAgain = createContextEdit({
      targetMessageId: 'm1',
      operation: 'rewrite',
      replacementContent: 'Even shorter',
    });
    const projected2 = applyContextEdits(original, [editRewrite, editRewriteAgain]);
    expect(projected2[1]?.content).toBe('Even shorter');

    // 2. Pure resolveEffectiveContextTokens timeline invalidation
    const beforeEdit = resolveEffectiveContextTokens(original, [{ type: 'usage', inputTokens: 12_345 }]);
    expect(beforeEdit).toEqual({ tokens: 12_345, source: 'reported' });

    const afterEdit = resolveEffectiveContextTokens(original, [
      { type: 'usage', inputTokens: 12_345 },
      editRewrite,
      editOmitAssistant,
    ]);
    expect(afterEdit.source).toBe('estimated');
    expect(afterEdit.invalidatedBy).toBe('context_edit');
    expect(afterEdit.tokens).toBe(estimateConversationTokens(projected));
    expect(afterEdit.tokens).toBeLessThan(12_345);

    const afterCompaction = resolveEffectiveContextTokens(original, [
      { type: 'usage', inputTokens: 9_999 },
      { type: 'compaction', checkpointId: 'cpt_1' },
    ]);
    expect(afterCompaction.source).toBe('estimated');
    expect(afterCompaction.invalidatedBy).toBe('compaction');

    const afterFreshUsage = resolveEffectiveContextTokens(original, [
      { type: 'usage', inputTokens: 9_999 },
      editRewrite,
      { type: 'usage', inputTokens: 1_500 },
    ]);
    expect(afterFreshUsage).toEqual({ tokens: 1_500, source: 'reported' });

    // 3. CompactionManager cached usage invalidation on context_edit AND compaction boundary commit
    const snapStore = new CompactionSnapshotStore();
    const mgr = new CompactionManager({
      sessionId: 's-ctx-edit',
      contextWindow: 16_000,
      snapshotStore: snapStore,
    });
    mgr.recordReportedUsage(14_000);
    expect(mgr.hasValidCachedUsage()).toBe(true);
    expect(mgr.getEffectiveTokens(original)).toEqual({ tokens: 14_000, source: 'reported' });

    // Recording a context_edit invalidates cached usage immediately and recomputes from projected messages
    mgr.recordContextEdit({
      targetMessageId: 'm1',
      operation: 'rewrite',
      replacementContent: 'Shortened prompt',
    });
    expect(mgr.hasValidCachedUsage()).toBe(false);
    const estAfterEdit = mgr.getEffectiveTokens(original);
    expect(estAfterEdit.source).toBe('estimated');
    expect(estAfterEdit.invalidatedBy).toBe('context_edit');
    expect(estAfterEdit.tokens).toBeLessThan(estimateConversationTokens(original));

    // Fresh usage report restores reported cache; compaction boundary commit invalidates it again
    const longHistory: CompactableMessage[] = [
      { role: 'system', content: 'System prompt' },
      ...Array.from({ length: 12 }, (_, i) => ({
        role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
        content: `Turn ${i}: ` + 'X'.repeat(400),
      })),
    ];
    mgr.clearContextEdits();
    mgr.recordReportedUsage(11_500);
    expect(mgr.hasValidCachedUsage()).toBe(true);

    const runOutcome = await mgr.run({
      messages: longHistory,
      strategy: 'autocompact',
      trigger: 'manual',
    });
    expect(runOutcome.commit).not.toBeNull();
    expect(mgr.hasValidCachedUsage()).toBe(false);
    const postCompactTokens = mgr.getEffectiveTokens(runOutcome.messages);
    expect(postCompactTokens.source).toBe('estimated');
    expect(postCompactTokens.invalidatedBy).toBe('compaction');
    expect(postCompactTokens.tokens).toBe(estimateConversationTokens(runOutcome.messages));
    mgr.dispose();

    // 4. NativeDriverSession.addContextEdit projects wire payload non-destructively
    const seenPayloads: Array<Array<{ role: string; content: string }>> = [];
    const driver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      dnsLookupFn: publicDns,
      resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'k' }),
      fetchImpl: async (_url, init) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; content: string }> };
        seenPayloads.push(parsed.messages);
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content: `reply-${seenPayloads.length}` } }],
          usage: { prompt_tokens: 500, completion_tokens: 10 },
        });
      },
    });
    const session = await driver.startSession({
      sessionId: 's-session-edit',
      cwd: '/tmp',
      model: 'openai/gpt-4.1',
      systemPrompt: 'sys',
    });
    await session.sendTurn(
      'Original bulky turn 1 text',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    session.addContextEdit?.({
      targetIndex: 0,
      operation: 'rewrite',
      replacementContent: 'Redacted turn 1 summary',
    });
    expect(session.getContextEdits?.()).toHaveLength(1);
    await session.sendTurn(
      'Turn 2 question',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(seenPayloads[1]?.[1]?.content).toBe('Redacted turn 1 summary');
    await session.stop();
    driver.dispose();
  });

  test('routing-batteries runtime helpers work with stub judgmentPort, fail safe when absent, and integrate into NativeAgentDriver routing/fallback', async () => {
    // 1. Standalone fail-safe behavior when judgmentPort is absent
    const readinessAbsent = await evaluateModelReadiness({
      candidateModel: { id: 'tiny-1b', contextWindow: 4_096, supportsTools: false, supportsReasoning: false },
      taskSummary: 'Complex refactor',
    });
    expect(readinessAbsent).toEqual({ capable: true, verdict: 'uncertain', usedBattery: false });

    const routerAbsent = await routeDecisionWithBattery({ prompt: 'Deep security audit', defaultTier: 'standard' });
    expect(routerAbsent).toEqual({ tier: 'standard', usedBattery: false });

    const limitsAbsentCtx = await evaluateModelLimits({ status: 400, body: 'prompt is too long: 215000 tokens > 200000' });
    expect(limitsAbsentCtx).toEqual({ failureKind: 'context_limit', usedBattery: false });
    const limitsAbsentRate = await evaluateModelLimits({ status: 429, body: 'Rate limit reached' });
    expect(limitsAbsentRate).toEqual({ failureKind: 'rate_limit', usedBattery: false });
    const limitsAbsentAuth = await evaluateModelLimits({ status: 401, body: 'Invalid credentials' });
    expect(limitsAbsentAuth).toEqual({ failureKind: 'auth', usedBattery: false });
    const limitsAbsentTransient = await evaluateModelLimits({ status: 503, body: 'Upstream unavailable' });
    expect(limitsAbsentTransient).toEqual({ failureKind: 'transient', usedBattery: false });
    const limitsAbsentPerm = await evaluateModelLimits({ status: 404, body: 'Model not found' });
    expect(limitsAbsentPerm).toEqual({ failureKind: 'permanent', usedBattery: false });

    // 2. Stub judgmentPort driving all 3 batteries directly and via NativeAgentDriver methods
    const stubPort = makeStubJudgmentPort((qs, state) => {
      if ('capable' in qs) {
        const cand = state['candidateModel'] as { id?: string } | undefined;
        const isTiny = cand?.id?.includes('tiny') === true;
        return { capable: { type: 'noul', noul: isTiny ? 0.05 : 0.95 } };
      }
      if ('tier' in qs) {
        const prompt = String(state['prompt'] ?? '');
        const choice = prompt.toLowerCase().includes('audit') ? 'deep' : 'fast';
        return {
          tier: {
            type: 'choice',
            choice,
            confidence: 0.92,
            probabilities:
              choice === 'deep'
                ? { fast: 0.04, standard: 0.04, deep: 0.92 }
                : { fast: 0.92, standard: 0.04, deep: 0.04 },
          },
        };
      }
      if ('failure_kind' in qs) {
        const body = String(state['body'] ?? '');
        const kind = body.includes('EXOTIC_OVERFLOW_CODE_99') ? 'context_limit' : 'transient';
        return {
          failure_kind: {
            type: 'choice',
            choice: kind,
            confidence: 0.95,
            probabilities:
              kind === 'context_limit'
                ? { context_limit: 0.95, rate_limit: 0.02, auth: 0.01, transient: 0.01, permanent: 0.01 }
                : { context_limit: 0.01, rate_limit: 0.01, auth: 0.01, transient: 0.95, permanent: 0.02 },
          },
        };
      }
      if ('completion_required' in qs) {
        return { completion_required: { type: 'noul', noul: 0.05 } };
      }
      return {};
    });

    const driverNoPort = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      dnsLookupFn: publicDns,
    });
    expect((await driverNoPort.evaluateModelReadiness({
      candidateModel: { id: 'tiny-1b', contextWindow: 4_096, supportsTools: false, supportsReasoning: false },
      taskSummary: 'Anything',
    })).usedBattery).toBe(false);
    expect((await driverNoPort.routeDecisionWithBattery({ prompt: 'Audit', defaultTier: 'fast' })).tier).toBe('fast');
    expect((await driverNoPort.evaluateModelLimits({ status: 429, body: 'too many requests' })).failureKind).toBe('rate_limit');
    driverNoPort.dispose();

    // 3. Integrated NativeAgentDriver routing:
    //    - decisionRouterBattery picks `deep` tier model (`openai/tiny-deep`)
    //    - modelReadinessBattery judges `openai/tiny-deep` incapable -> routes to capable fallback `openai/frontier-deep`
    //    - modelLimitsBattery classifies exotic HTTP 400 error `EXOTIC_OVERFLOW_CODE_99` as `context_limit` -> triggers reactive compaction & succeeds!
    const calledModels: string[] = [];
    let frontierAttempts = 0;
    const integratedDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      judgmentPort: stubPort,
      dnsLookupFn: publicDns,
      tierModels: {
        fast: 'openai/gpt-4.1-mini',
        standard: 'openai/gpt-4.1',
        deep: 'openai/tiny-deep',
      },
      fallbackModels: ['openai/frontier-deep'],
      resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key' }),
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
        calledModels.push(body.model);
        if (body.model === 'frontier-deep') {
          frontierAttempts += 1;
          if (frontierAttempts === 1) {
            return new Response(JSON.stringify({ error: { message: 'EXOTIC_OVERFLOW_CODE_99' } }), {
              status: 400,
              headers: { 'content-type': 'application/json' },
            });
          }
          return Response.json({
            choices: [{ finish_reason: 'stop', message: { content: 'Routed and recovered via batteries.' } }],
          });
        }
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content: `Unexpected model ${body.model}` } }],
        });
      },
    });

    // Direct driver method checks
    const readinessRes = await integratedDriver.evaluateModelReadiness({
      candidateModel: { id: 'openai/tiny-deep', contextWindow: 4_096, supportsTools: false, supportsReasoning: false },
      taskSummary: 'Security audit',
    });
    expect(readinessRes.capable).toBe(false);
    expect(readinessRes.usedBattery).toBe(true);

    const routeRes = await integratedDriver.routeDecisionWithBattery({ prompt: 'Run deep security audit' });
    expect(routeRes.tier).toBe('deep');
    expect(routeRes.usedBattery).toBe(true);

    const limitsRes = await integratedDriver.evaluateModelLimits({ status: 400, body: 'EXOTIC_OVERFLOW_CODE_99' });
    expect(limitsRes.failureKind).toBe('context_limit');
    expect(limitsRes.usedBattery).toBe(true);

    // End-to-end turn using all 3 batteries in provider routing & error recovery
    const session = await integratedDriver.startSession({
      sessionId: 's-routing-batteries',
      cwd: '/tmp',
      model: 'openai/tiny-default',
      history: Array.from({ length: 6 }, (_, i) => ({
        role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
        content: `Prior context ${i}: ` + 'Z'.repeat(600),
      })),
    });
    const turnRes = await session.sendTurn(
      'Perform a deep security audit across all modules',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(turnRes.content).toBe('Routed and recovered via batteries.');
    // `tiny-deep` and `tiny-default` were skipped by modelReadinessBattery; `frontier-deep` ran, hit exotic context overflow classified by modelLimitsBattery, compacted, and succeeded!
    expect(calledModels).toEqual(['frontier-deep', 'frontier-deep']);

    await session.stop();
    integratedDriver.dispose();

    // 4. Throwing judgmentPort fails safe cleanly
    const throwingPort = {
      ask: async () => {
        throw new Error('Decision model offline');
      },
    } as unknown as JudgmentPort;
    expect(
      await evaluateModelReadiness({
        candidateModel: { id: 'any', contextWindow: 8_192, supportsTools: true, supportsReasoning: false },
        taskSummary: 'test',
        judgmentPort: throwingPort,
      }),
    ).toEqual({ capable: true, verdict: 'uncertain', usedBattery: false });
    expect(
      await routeDecisionWithBattery({ prompt: 'test', defaultTier: 'deep', judgmentPort: throwingPort }),
    ).toEqual({ tier: 'deep', usedBattery: false });
    expect(
      await evaluateModelLimits({ status: 429, body: 'rate limit', judgmentPort: throwingPort }),
    ).toEqual({ failureKind: 'rate_limit', usedBattery: false });
  });
});
