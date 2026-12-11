import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBuiltinCoreTools, ToolRegistry } from '@goodvibes/tools-core';
import { compactConversationHistory, NativeAgentDriver, type FetchLike } from './index.ts';

describe('driver-native', () => {
  test('streams SSE deltas, executes gated tool calls, and supports rollback', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-native-'));
    try {
      writeFileSync(join(root, 'hello.txt'), 'world-from-file\n', 'utf8');
      const tools = new ToolRegistry();
      tools.registerAll(createBuiltinCoreTools());

      let callNum = 0;
      const seenModels: unknown[] = [];
      const fakeFetch: FetchLike = async (_url, init) => {
        callNum += 1;
        const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        seenModels.push(parsed['model']);
        const encoder = new TextEncoder();
        if (callNum === 1) {
          const sse = [
            `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'tc-1', function: { name: 'read', arguments: '{"path":"hello.txt"}' } }] } }] })}\n\n`,
            `data: ${JSON.stringify({ usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`,
            'data: [DONE]\n\n',
          ].join('');
          return new Response(new ReadableStream({
            start(c) { c.enqueue(encoder.encode(sse)); c.close(); },
          }), { headers: { 'content-type': 'text/event-stream' } });
        }
        const sse = [
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'Read ' } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'world-from-file!' } }] })}\n\n`,
          `data: ${JSON.stringify({ usage: { prompt_tokens: 20, completion_tokens: 8 } })}\n\n`,
          'data: [DONE]\n\n',
        ].join('');
        return new Response(new ReadableStream({
          start(c) { c.enqueue(encoder.encode(sse)); c.close(); },
        }), { headers: { 'content-type': 'text/event-stream' } });
      };

      const driver = new NativeAgentDriver({
        tools,
        fetchImpl: fakeFetch,
        resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'http://127.0.0.1:9999/v1', apiKey: 'test-key' }),
      });
      const session = await driver.startSession({ sessionId: 's1', cwd: root, model: 'openai/gpt-4.1' });

      const deltas: string[] = [];
      const toolLabels: string[] = [];
      const approvalTools: string[] = [];
      const res = await session.sendTurn(
        'Read hello.txt',
        {
          onDelta: (d) => deltas.push(d),
          onToolCall: (t) => toolLabels.push(t.label),
          onToolResult: () => {},
          onApproval: async (req) => {
            approvalTools.push(req.toolName);
            return true;
          },
        },
        new AbortController().signal,
      );

      expect(seenModels).toEqual(['gpt-4.1', 'gpt-4.1']);
      expect(deltas.join('')).toBe('Read world-from-file!');
      expect(res.content).toBe('Read world-from-file!');
      expect(toolLabels).toEqual(['Reading hello.txt']);
      expect(approvalTools).toEqual(['read']);
      expect(await session.rollback?.(1)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('compacts older conversation turns when character budget is exceeded', () => {
    const msgs = [
      { role: 'system' as const, content: 'sys' },
      ...Array.from({ length: 10 }, (_, i) => ({
        role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
        content: `message-${i}-` + 'x'.repeat(200),
      })),
    ];
    const compacted = compactConversationHistory(msgs, 500);
    expect(compacted.length).toBeLessThan(msgs.length);
    expect(compacted[1]?.content).toContain('Earlier conversation summary');
  });

  test('preserves Anthropic extended thinking + signature blocks across tool-call turns and streams OpenAI Responses API', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-native-m10-'));
    try {
      writeFileSync(join(root, 'note.txt'), 'secret-free-note', 'utf8');
      const tools = new ToolRegistry();
      tools.registerAll(createBuiltinCoreTools());

      const capturedAnthropicBodies: Array<Record<string, unknown>> = [];
      let anthCall = 0;
      const anthDriver = new NativeAgentDriver({
        tools,
        resolveEndpoint: () => ({ kind: 'anthropic', baseUrl: 'http://fake-anthropic.local', apiKey: 'test-key' }),
        fetchImpl: async (_url, init) => {
          anthCall += 1;
          capturedAnthropicBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
          if (anthCall === 1) {
            return new Response(
              JSON.stringify({
                content: [
                  { type: 'thinking', thinking: 'Let me inspect note.txt', signature: 'sig_abc_123' },
                  { type: 'tool_use', id: 'tu_1', name: 'read', input: { path: 'note.txt' } },
                ],
                usage: { input_tokens: 10, output_tokens: 20 },
              }),
              { headers: { 'content-type': 'application/json' } },
            );
          }
          return new Response(
            JSON.stringify({
              content: [{ type: 'text', text: 'Found note!' }],
              usage: { input_tokens: 30, output_tokens: 15 },
            }),
            { headers: { 'content-type': 'application/json' } },
          );
        },
      });

      const thinkingDeltas: string[] = [];
      const anthSess = await anthDriver.startSession({ sessionId: 's-anth', cwd: root, model: 'anthropic/claude-sonnet-4', reasoningEffort: 'low' });
      const anthRes = await anthSess.sendTurn(
        'Read note.txt',
        {
          onDelta: () => {},
          onThinkingDelta: (d) => thinkingDeltas.push(d),
          onToolCall: () => {},
          onToolResult: () => {},
          onApproval: async () => true,
        },
        new AbortController().signal,
      );
      expect(anthRes.content).toBe('Found note!');
      expect(thinkingDeltas).toEqual(['Let me inspect note.txt']);
      // Second Anthropic call MUST preserve the signed thinking block on the prior assistant turn!
      const secondMsgs = capturedAnthropicBodies[1]?.['messages'] as Array<{ role: string; content: Array<Record<string, unknown>> }>;
      const assistantTurn = secondMsgs.find((m) => m.role === 'assistant');
      expect(assistantTurn?.content[0]).toEqual({ type: 'thinking', thinking: 'Let me inspect note.txt', signature: 'sig_abc_123' });

      // OpenAI Codex Responses API (/responses) SSE streaming
      let seenUrl = '';
      const codexDriver = new NativeAgentDriver({
        tools,
        resolveEndpoint: () => ({ kind: 'openai-responses', baseUrl: 'http://fake-codex.local/v1', apiKey: 'test-key' }),
        fetchImpl: async (url) => {
          seenUrl = String(url);
          const sse = [
            `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Codex ' })}\n\n`,
            `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'works!' })}\n\n`,
            `data: ${JSON.stringify({ type: 'response.completed', response: { usage: { input_tokens: 5, output_tokens: 7 } } })}\n\n`,
          ].join('');
          return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
        },
      });
      const codexSess = await codexDriver.startSession({ sessionId: 's-codex', cwd: root, model: 'openai-codex/gpt-5-codex' });
      const codexRes = await codexSess.sendTurn(
        'hi',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(seenUrl).toBe('http://fake-codex.local/v1/responses');
      expect(codexRes.content).toBe('Codex works!');
      expect(codexRes.usage?.outputTokens).toBe(7);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
