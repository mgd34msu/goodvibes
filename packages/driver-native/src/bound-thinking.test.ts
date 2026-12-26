import { expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { ToolRegistry } from '@goodvibes/tools-core';
import { z } from 'zod';
import { NativeAgentDriver, type NativeDriverTurnCallbacks } from './index.ts';
import type { ConversationMessage } from './wire-shared.ts';

interface Block { readonly type: string; readonly text?: string; readonly signature?: string; readonly cache_control?: unknown }
interface Request { readonly system?: unknown; readonly tools?: unknown; readonly messages: ReadonlyArray<{ readonly role: string; readonly content: string | readonly Block[] }> }

/** Signs each block with all that stands before it, and refuses one that comes back with anything else before it, as Anthropic does. */
function strictProvider() {
  const requests: Array<{ readonly status: number; readonly thinking: number }> = [];
  const seen = (request: Request, before: ReadonlyArray<readonly [string, Block]>): string =>
    JSON.stringify([request.system, request.tools, before.filter(([, block]) => block.type !== 'thinking')], (key, value: unknown) => (key === 'cache_control' ? undefined : value));
  const answer = async (_url: unknown, init?: RequestInit): Promise<Response> => {
    const request = JSON.parse(String(init?.body)) as Request;
    const blocks = request.messages.flatMap(({ role, content }) =>
      (typeof content === 'string' ? [{ type: 'text', text: content }] : content).map((block) => [role, block] as const));
    const thinking = blocks.filter(([, block]) => block.type === 'thinking').length;
    const isRefused = blocks.some(([, block], i) => block.type === 'thinking' && block.signature !== seen(request, blocks.slice(0, i)));
    requests.push({ status: isRefused ? 400 : 200, thinking });
    if (isRefused) {
      return Response.json({ type: 'error', error: {
        type: 'invalid_request_error', message: 'messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation.',
      } }, { status: 400 });
    }
    const first = { type: 'thinking', thinking: '', signature: seen(request, blocks) };
    const said = { type: 'text', text: 'First this.' };
    const second = { type: 'thinking', thinking: '', signature: seen(request, [...blocks, ['assistant', said]]) };
    return Response.json({ content: [first, said, second, { type: 'text', text: 'Then that.' }], stop_reason: 'end_turn' });
  };
  return { requests, answer };
}

async function chat(history?: readonly ConversationMessage[]) {
  const { requests, answer } = strictProvider();
  const tools = new ToolRegistry();
  const kept: ConversationMessage[] = [...history ?? []];
  const driver = new NativeAgentDriver({
    tools,
    maxRetries: 0,
    dnsLookupFn: async () => [{ address: '93.184.216.34' }],
    resolveEndpoint: () => ({ kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'test-key' }),
    fetchImpl: answer,
  });
  const open = () => driver.startSession({ sessionId: 's', cwd: tmpdir(), model: 'anthropic/claude-opus-5-6', systemPrompt: 'Help.', history: kept });
  let session = await open();
  return {
    addTool: (name: string) => tools.register({
      name, description: name, riskClass: 'read', inputSchema: z.object({}), describeActivity: () => ({ label: name }), execute: async () => ({ ok: true, output: '' }),
    }),
    reopen: async () => { session = await open(); },
    /** Every request the message took: its status, and how many blocks of thinking went along. */
    say: async (text: string): Promise<string> => {
      const from = requests.length;
      const callbacks: NativeDriverTurnCallbacks = {
        onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true, onConversation: (news) => { kept.push(...news); },
      };
      await session.sendTurn(text, callbacks, new AbortController().signal);
      return requests.slice(from).map(({ status, thinking }) => `${status}/${thinking}`).join(' ');
    },
  };
}

test('thinking goes back only where nothing changed before it, so a chat goes on when the tools change', async () => {
  const { say, addTool, reopen } = await chat();
  expect(await say('one')).toBe('200/0');
  expect(await say('two')).toBe('200/2');
  addTool('late');
  expect(await say('three')).toBe('200/0');
  expect(await say('four')).toBe('200/2');
  await reopen();
  expect(await say('five')).toBe('200/4');
});

test('a chat of 4.4.0 whose thinking the provider refuses goes on without it, for good', async () => {
  const { say, reopen } = await chat([
    { role: 'user', content: 'one' },
    { role: 'assistant', content: 'First this.', thinkingBlocks: [{ thinking: '', signature: 'made with other tools' }] },
  ]);
  expect(await say('two')).toBe('400/1 200/0');
  await reopen();
  expect(await say('three')).toBe('200/2');
});
