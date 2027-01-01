import { afterEach, describe, expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { ToolRegistry, type CoreToolDefinition } from '@goodvibes/tools-core';
import { z } from 'zod';
import { NativeAgentDriver, type NativeDriverTurnCallbacks } from './index.ts';
import { finderFor, forgetRefusalsOfTools, takesToolsOnDemand } from './tools-on-demand.ts';
import type { ConversationMessage, NativeProviderEndpoint } from './wire-shared.ts';

type Fields = Record<string, unknown>;

const ran: string[] = [];
const toolOf = (name: string, description: string): CoreToolDefinition => ({
  name, description, riskClass: 'write', inputSchema: z.object({ day: z.string().optional() }),
  describeActivity: () => ({ label: name }), execute: async () => { ran.push(name); return { ok: true, output: 'done' }; },
});
const OTHERS = ['browser_open', 'browser_click', 'email_list', 'email_send', 'board_list', 'board_change', 'memory_save', 'memory_search', 'mcp:music:play', 'skills_read'];
const TOOLS = [
  toolOf('read', 'Reads a file.'), toolOf('exec', 'Runs a command.'), toolOf('calendar_range', 'Lists the appointments between two days. They come in order.'),
  toolOf('calendar_upsert', 'Adds or changes an appointment.'), ...OTHERS.map((name) => toolOf(name, `Does ${name}.`)),
];

/** Answers one request after the other with these calls, and then with a text. */
async function chat(model: string, kind: NativeProviderEndpoint['kind'], calls: ReadonlyArray<readonly [name: string, args: Fields]>, refuses: (body: string) => string | undefined = () => undefined) {
  const sent: Fields[] = [];
  const left = [...calls];
  const asked: string[] = [];
  const tools = new ToolRegistry();
  tools.registerAll(TOOLS);
  const answer = (): Response => {
    const next = left.shift();
    const id = `call_${sent.length}`;
    if (kind === 'anthropic') {
      return Response.json({
        stop_reason: next ? 'tool_use' : 'end_turn', usage: { input_tokens: 10, output_tokens: 2 },
        content: [next ? { type: 'tool_use', id, name: next[0], input: next[1] } : { type: 'text', text: 'Done.' }],
      });
    }
    return Response.json({
      status: 'completed', usage: { input_tokens: 10, output_tokens: 2 },
      output: [next
        ? { type: 'function_call', id: `fc_${id}`, call_id: id, name: next[0], arguments: JSON.stringify(next[1]) }
        : { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }],
    });
  };
  const driver = new NativeAgentDriver({
    tools, maxRetries: 0, env: {},
    dnsLookupFn: async () => [{ address: '93.184.216.34' }],
    resolveEndpoint: () => ({ kind, baseUrl: kind === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1', apiKey: 'test-key' }),
    fetchImpl: async (_url, init) => {
      const body = String(init?.body);
      const why = refuses(body);
      if (why) return Response.json({ error: { type: 'invalid_request_error', message: why } }, { status: 400 });
      sent.push(JSON.parse(body) as Fields);
      return answer();
    },
  });
  const kept: ConversationMessage[] = [];
  const open = () => driver.startSession({ sessionId: 's', cwd: tmpdir(), model, systemPrompt: 'Help.', history: kept });
  let session = await open();
  const callbacks: NativeDriverTurnCallbacks = {
    onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async ({ toolName }) => { asked.push(toolName); return true; },
    onConversation: (news) => { kept.push(...news); },
  };
  return {
    sent, asked, tools,
    say: () => session.sendTurn('What is on today?', callbacks, new AbortController().signal),
    reopen: async () => { session = await open(); },
  };
}

const namesOf = (request: Fields | undefined, field = 'tools'): string[] => ((request?.[field] ?? []) as Array<{ readonly name: string }>).map(({ name }) => name);
const withoutMarks = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (key, part: unknown) => (key === 'cache_control' ? undefined : part)));

afterEach(() => {
  forgetRefusalsOfTools();
  ran.length = 0;
});

const LOAD_AND_CALL = [['find_tools', { tools: 'calendar_range' }], ['calendar_range', { day: 'today' }]] as const;

describe('A model gets the tools it asks for', () => {
  test('Claude, without a change to what it was sent before', async () => {
    const { sent, asked, tools, say, reopen } = await chat('anthropic/claude-opus-5-6', 'anthropic', LOAD_AND_CALL);
    await say();
    expect(ran).toEqual(['calendar_range']);
    // Loading a tool does nothing that the user would have to allow.
    expect(asked).toEqual(['calendar_range']);
    const offered = sent[0]!['tools'] as Array<{ readonly name: string; readonly defer_loading?: boolean; readonly cache_control?: unknown }>;
    expect(offered.filter((tool) => !tool.defer_loading).map(({ name }) => name)).toEqual(['read', 'exec', 'find_tools']);
    expect(offered.filter((tool) => tool.defer_loading && tool.cache_control)).toEqual([]);
    expect(sent.map(({ tools: list }) => withoutMarks(list))).toEqual(sent.map(() => withoutMarks(offered)));
    const messages = withoutMarks(sent[2]!['messages']) as Array<{ readonly content: unknown }>;
    expect(messages.slice(0, 3)).toEqual(withoutMarks(sent[1]!['messages']) as typeof messages);
    expect(messages[2]!.content).toEqual([{ type: 'tool_result', tool_use_id: 'call_1', content: [{ type: 'tool_reference', tool_name: 'calendar_range' }] }]);

    // A tool that comes later waits like the others, and the beginning of the request stays as it was.
    tools.register(toolOf('music_play', 'Plays music.'));
    await say();
    const later = sent.at(-1)!;
    expect((withoutMarks(later['tools']) as unknown[]).slice(0, offered.length)).toEqual(withoutMarks(offered) as unknown[]);
    expect(later['tools']).toContainEqual(expect.objectContaining({ name: 'music_play', defer_loading: true }));

    // One that is gone is not referred to.
    tools.unregister('calendar_range');
    await reopen();
    await say();
    expect(JSON.stringify(sent.at(-1))).not.toContain('tool_reference');
  });

  test('GPT, at the place of the conversation where it asked', async () => {
    const { sent, say } = await chat('openai/gpt-5.6', 'openai-responses', LOAD_AND_CALL);
    await say();
    expect(ran).toEqual(['calendar_range']);
    expect(sent.map((request) => namesOf(request))).toEqual(sent.map(() => ['read', 'exec', 'find_tools']));
    const input = sent[2]!['input'] as Fields[];
    const at = input.findIndex(({ type }) => type === 'additional_tools');
    expect(input[at - 1]).toMatchObject({ type: 'function_call_output', call_id: 'call_1' });
    expect(namesOf(input[at])).toEqual(['calendar_range']);
    expect(input.slice(0, at + 1)).toEqual(sent[1]!['input'] as Fields[]);
  });

  test('and all of them from the beginning where that is not possible', async () => {
    const all = TOOLS.map(({ name }) => (name === 'mcp:music:play' ? 'mcp__music__play' : name));
    const older = await chat('anthropic/claude-sonnet-4', 'anthropic', []);
    await older.say();
    expect(namesOf(older.sent[0])).toEqual(all);
    expect(JSON.stringify(older.sent[0])).not.toContain('defer_loading');

    const proxy = await chat('anthropic/claude-opus-5-6', 'anthropic', [], (body) => (body.includes('defer_loading') ? 'tools.3.defer_loading: Extra inputs are not permitted' : undefined));
    await proxy.say();
    expect(namesOf(proxy.sent[0])).toEqual(all);

    const gpt = await chat('openai/gpt-5.6', 'openai-responses', LOAD_AND_CALL, (body) => (body.includes('additional_tools') ? "Invalid value: 'additional_tools'." : undefined));
    await gpt.say();
    expect(ran).toEqual(['calendar_range']);
    expect(namesOf(gpt.sent[1])).toEqual(all);
  });

  test('by name or by what it needs', async () => {
    const finder = finderFor(TOOLS, () => TOOLS);
    const load = async (tools: string): Promise<string> => (await finder.execute({ tools }, { sessionId: 's', workspaceRoot: '/', signal: new AbortController().signal })).output;
    expect(finder.description).toContain('- calendar_range: Lists the appointments between two days.\n');
    expect(finder.description).not.toContain('- read:');
    expect(await load('`email_list`, mcp__music__play')).toBe('You can call these tools from now on: email_list, mcp__music__play.');
    expect(await load('the appointments of a day')).toContain('calendar_range');
    expect(await load('browser')).toBe('You can call these tools from now on: browser_open, browser_click.');
    expect(await load('zzz')).toBe('');
  });

  test('from Claude 4.5 and GPT-5.4 on', () => {
    const takes = (provider: string, model: string): boolean => takesToolsOnDemand(provider, model);
    for (const name of ['claude-haiku-4-5-20251001', 'claude-sonnet-5-6', 'claude-fable-5']) expect(takes('anthropic', name)).toBe(true);
    expect(takes('amazon-bedrock', 'amazon-bedrock/global.anthropic.claude-opus-4-6-v1:0')).toBe(true);
    for (const name of ['claude-opus-4-1', 'claude-sonnet-4-20250514', 'claude-3-7-sonnet']) expect(takes('anthropic', name)).toBe(false);
    for (const name of ['gpt-5.4', 'gpt-5.4-mini', 'gpt-6.3-astra']) expect(takes('openai-codex', name)).toBe(true);
    for (const name of ['gpt-5', 'gpt-5.3-codex', 'gpt-4.1']) expect(takes('openai', name)).toBe(false);
    expect(takes('openrouter', 'anthropic/claude-opus-5-6')).toBe(false);
  });
});
