import { expect, test } from 'bun:test';
import { ToolRegistry } from '@goodvibes/tools-core';
import { NativeAgentDriver, type NativeDriverTurnCallbacks } from './index.ts';

test('an answer that was begun ahead is asked for once, and one to another message is neither used nor remembered, but counted', async () => {
  const asked: string[][] = [];
  const driver = new NativeAgentDriver({
    tools: new ToolRegistry(),
    env: { OPENAI_API_KEY: 'test-key-ahead' },
    dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: async (_url, init) => {
      const { input } = JSON.parse(String(init?.body)) as { input: { role: string; content: string }[] };
      const said = input.map(({ content }) => content);
      asked.push(said);
      return Response.json({
        status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `reply to ${said.at(-1)}` }] }],
        usage: { input_tokens: 20, output_tokens: 8 },
      });
    },
  });
  const session = await driver.startSession({ sessionId: 'sess_ahead', cwd: '/tmp', model: 'openai/gpt-4.1' });
  const send = async (text: string, begunFor: string) => {
    const ahead = await session.answerAhead!(begunFor, {});
    const callbacks: NativeDriverTurnCallbacks = {
      onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => false, ahead,
    };
    const { content } = await session.sendTurn(text, callbacks, new AbortController().signal);
    return { content, unused: (await ahead.drop())?.inputTokens };
  };

  expect(await send('And tomorrow?', 'And tomorrow?')).toEqual({ content: 'reply to And tomorrow?', unused: undefined });
  expect(asked).toHaveLength(1);

  const { content, unused } = await send('And on Monday in Berlin?', 'And on Monday');
  expect(content).toBe('reply to And on Monday in Berlin?');
  expect(unused).toBeGreaterThan(0);
  expect(asked).toHaveLength(3);
  expect(asked[2]).toEqual([...asked[0]!, 'reply to And tomorrow?', 'And on Monday in Berlin?']);
  await session.stop();
});
