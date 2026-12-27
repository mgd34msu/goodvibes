import { expect, test } from 'bun:test';
import { ToolRegistry } from '@goodvibes/tools-core';
import { NativeAgentDriver, type ConversationMessage } from './index.ts';

test('a session opened again goes on from the conversation it is given', async () => {
  const sentMessages: Array<Array<{ role: string; content: string }>> = [];
  const driver = new NativeAgentDriver({
    tools: new ToolRegistry(),
    env: { OPENAI_API_KEY: 'test-key-rebuild' },
    dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { input?: Array<{ role: string; content: string }> };
      sentMessages.push(body.input ?? []);
      return Response.json({
        status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'reply' }] }],
        usage: { input_tokens: 20, output_tokens: 8 },
      });
    },
  });

  const open = (history?: ConversationMessage[]) => driver.startSession({
    sessionId: 'sess_branch_rebuild',
    cwd: '/tmp',
    model: 'openai/gpt-4.1',
    systemPrompt: 'System instructions',
    ...(history ? { history } : {}),
  });
  const branchA = await open();
  await branchA.sendTurn(
    'branch A message',
    { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => false },
    new AbortController().signal,
  );
  await branchA.stop();
  const session = await open([
    { id: 'b2_u1', role: 'user', content: 'branch B prior user' },
    { id: 'b2_a1', role: 'assistant', content: 'branch B prior assistant' },
  ]);
  await session.sendTurn(
    'branch B next turn',
    { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => false },
    new AbortController().signal,
  );
  const secondPayload = sentMessages[1] ?? [];
  expect(secondPayload.some((m) => m.content === 'System instructions')).toBe(true);
  expect(secondPayload.some((m) => m.content === 'branch B prior user')).toBe(true);
  expect(secondPayload.some((m) => m.content === 'branch A message')).toBe(false);

  await session.stop();
});
