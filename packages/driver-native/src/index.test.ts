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
      const fakeFetch: FetchLike = async () => {
        callNum += 1;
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
});
