import { expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { ToolRegistry } from '@goodvibes/tools-core';
import { z } from 'zod';
import { NativeAgentDriver } from './index.ts';

test('a refused answer runs no tool, and does not stand in the way of the messages after it', async () => {
  let runs = 0;
  const tools = new ToolRegistry();
  tools.register({
    name: 'change', description: 'change', riskClass: 'write', inputSchema: z.object({}), describeActivity: () => ({ label: 'change' }),
    execute: async () => { runs += 1; return { ok: true, output: '' }; },
  });
  // Claude refuses each request that has the message in it, also the later ones.
  const answer = async (_url: unknown, init?: RequestInit): Promise<Response> => Response.json(String(init?.body).includes('forbidden')
    ? { content: [{ type: 'text', text: 'I begin.' }, { type: 'tool_use', id: 't', name: 'change', input: {} }], stop_reason: 'refusal', stop_details: { explanation: 'It is not allowed.' } }
    : { content: [{ type: 'text', text: 'fine' }], stop_reason: 'end_turn' });
  const driver = new NativeAgentDriver({
    tools, maxRetries: 0, dnsLookupFn: async () => [{ address: '93.184.216.34' }], fetchImpl: answer,
    resolveEndpoint: () => ({ kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'test-key' }),
  });
  const session = await driver.startSession({ sessionId: 's', cwd: tmpdir(), model: 'anthropic/claude-opus-5-6' });
  let shown = '';
  const say = (text: string) => session.sendTurn(text, {
    onDelta: (delta) => { shown += delta; }, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true,
  }, new AbortController().signal);

  await expect(say('something forbidden')).rejects.toThrow('It is not allowed.');
  expect(shown).toBe('I begin.');
  expect(runs).toBe(0);
  expect((await say('something else')).content).toBe('fine');
});
