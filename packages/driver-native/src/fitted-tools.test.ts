import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import type { CoreToolDefinition } from '@goodvibes/tools-core';
import { callWithFittedTools, fittedInContext, fitTools, tokensOfTools, ToolFits } from './fitted-tools.ts';
import { finderFor } from './tools-on-demand.ts';
import type { ParsedLlmResponse, WireMessage } from './wire-shared.ts';

const tool = (name: string, words = 60): CoreToolDefinition => ({
  name,
  riskClass: 'read',
  description: `Does what ${name} is for. ${'More about it. '.repeat(words)}`,
  inputSchema: z.object({ path: z.string().describe(`Where ${name} works`) }),
  describeActivity: () => ({ label: name }),
  execute: async () => ({ ok: true, output: '' }),
});
const MAIN = ['read', 'write', 'edit', 'exec', 'grep', 'glob', 'web_search', 'fetch', 'todo', 'delegate', 'delegate_wait', 'delegate_manage', 'multi_edit', 'bg_exec'];
const OTHERS = Array.from({ length: 30 }, (_, i) => `other_${i}`);
const TOOLS = [...MAIN, ...OTHERS].map((name) => tool(name));
const FILES_AND_COMMANDS = ['read', 'write', 'edit', 'exec'];
const NONE = new Map<string, number>();

describe('the tools of a model that takes in little at once', () => {
  test('are in a short form where they do not fit in full, and with very little room the others are only named', () => {
    expect(fitTools(TOOLS, 100_000, NONE)).toBeUndefined();
    const all = fitTools(TOOLS, 4_000, NONE)!;
    expect([...all.direct].sort()).toEqual(TOOLS.map(({ name }) => name).sort());
    expect(all.helpers).toEqual([]);
    expect(FILES_AND_COMMANDS.filter((name) => all.short.has(name))).toEqual([]);
    expect(all.short.has('other_29')).toBe(true);
    expect(tokensOfTools(fittedInContext(all, TOOLS, []))).toBeLessThan(4_100);

    const few = fitTools(TOOLS, 1_200, NONE)!;
    expect([...few.direct]).toEqual(expect.arrayContaining(FILES_AND_COMMANDS));
    expect(few.direct.has('other_29')).toBe(false);
    for (const { name } of TOOLS) expect(few.direct.has(name) || few.helpers[0]!.description.includes(name)).toBe(true);
    expect(tokensOfTools(fittedInContext(few, TOOLS, []))).toBeLessThan(1_300);
    expect(fitTools(TOOLS, 1_200, new Map([['other_29', 3]]))!.direct.has('other_29')).toBe(true);
  });

  test('keep in the short form what they take, and a wrong call is answered with the explanations', async () => {
    const own: CoreToolDefinition = {
      ...tool('other_29'),
      rawJsonSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'In a few words' },
          labels: { type: 'object', additionalProperties: { type: 'string', description: 'Its color' } },
          due: { $ref: '#/$defs/format' },
        },
        $defs: { format: { type: 'string', format: 'date', description: 'The day' } },
        required: ['title'],
        additionalProperties: false,
      },
    };
    const tools = [...TOOLS.filter(({ name }) => name !== own.name), own];
    const fitted = fitTools(tools, 4_000, NONE)!;
    const answers: WireMessage[] = ['1', '2'].map((toolCallId) =>
      ({ role: 'tool', toolCallId, toolName: own.name, isError: true, content: 'MCP error -32602: Invalid arguments for tool other_29' }));
    await callWithFittedTools(fitted, answers, tools, async (messages, offered) => {
      expect(offered.find(({ name }) => name === own.name)).toMatchObject({ description: 'Does what other_29 is for.' });
      expect(offered.find(({ name }) => name === own.name)!.rawJsonSchema).toEqual({
        type: 'object',
        properties: { title: { type: 'string' }, labels: { type: 'object', additionalProperties: { type: 'string' } }, due: { $ref: '#/$defs/format' } },
        $defs: { format: { type: 'string' } },
        required: ['title'],
      });
      expect(messages[0]).toMatchObject({ toolName: own.name, content: expect.stringContaining('- title (string, needed): In a few words') });
      expect(messages[1]!.content).toBe(answers[1]!.content);
      return { text: '', toolCalls: [] } as unknown as ParsedLlmResponse;
    });
  });

  test('stay the same for a chat until it is shortened, whatever was used meanwhile', () => {
    const used = new Map<string, number>();
    const fits = new ToolFits(() => used);
    const before = fits.of('m', 24_000, TOOLS)!;
    expect(before.short.has('other_29')).toBe(true);
    used.set('other_29', 9);
    expect(fits.of('m', 24_000, TOOLS)).toBe(before);
    // One that has come since must not be out of its reach.
    expect(fits.of('m', 24_000, [...TOOLS, tool('new')])!.direct.has('new')).toBe(true);
    expect(fits.hasToLookUp('m')).toBe(false);
    fits.forget();
    expect(fits.of('m', 24_000, TOOLS)!.short.has('other_29')).toBe(false);
    fits.of('small', 6_000, TOOLS);
    expect(fits.hasToLookUp('small')).toBe(true);
  });

  test('are looked up and called through two of its own, while the chat keeps their real names', async () => {
    const fitted = fitTools(TOOLS, 1_200, NONE)!;
    const found = await finderFor([], () => TOOLS).execute({ tools: 'other_23' }, {} as never);
    const chat: WireMessage[] = [
      { role: 'user', content: 'do it' },
      { role: 'assistant', content: '', toolCalls: [{ id: '1', name: 'find_tools', arguments: '{"tools":"other_23"}' }] },
      { role: 'tool', toolCallId: '1', toolName: 'find_tools', content: found.output },
      { role: 'assistant', content: '', toolCalls: [{ id: '2', name: 'other_23', arguments: '{"path":"a"}' }, { id: '3', name: 'read', arguments: '{"path":"b"}' }] },
      { role: 'tool', toolCallId: '2', toolName: 'other_23', content: 'done' },
      { role: 'tool', toolCallId: '3', toolName: 'read', content: 'text' },
    ];
    let sent: readonly WireMessage[] = [];
    let offered: readonly string[] = [];
    const answer = (...calls: Array<{ name: string; args: Record<string, unknown> }>): ParsedLlmResponse =>
      ({ text: '', toolCalls: calls.map((call, i) => ({ id: `c${i}`, ...call })) } as unknown as ParsedLlmResponse);
    const { toolCalls } = await callWithFittedTools(fitted, chat, TOOLS, async (messages, tools) => {
      sent = messages;
      offered = tools.map(({ name }) => name);
      return answer(
        { name: 'describe_tools', args: { tools: 'other_24' } },
        { name: 'call_tool', args: { name: 'other_24', arguments: { path: 'c' } } },
        // As small models do it.
        { name: 'call_tool', args: { name: 'other_24', arguments: '{"path":"d"}' } },
        { name: 'call_tool', args: { name: 'other_24', path: 'e' } },
        { name: 'call_tool', args: { name: 'other_24', arguments: { path: { path: 'g' } } } },
        { name: 'read', args: { path: 'f' } },
      );
    });
    expect(offered).toEqual([...TOOLS.map(({ name }) => name).filter((name) => fitted.direct.has(name)), 'describe_tools', 'call_tool']);
    expect(sent[1]!.toolCalls).toEqual([{ id: '1', name: 'describe_tools', arguments: '{"tools":"other_23"}' }]);
    expect(sent[2]).toMatchObject({ toolName: 'describe_tools', content: expect.stringContaining('Where other_23 works') });
    expect(sent[3]!.toolCalls).toEqual([
      { id: '2', name: 'call_tool', arguments: '{"name":"other_23","arguments":{"path":"a"}}' },
      { id: '3', name: 'read', arguments: '{"path":"b"}' },
    ]);
    expect(sent[4]!.toolName).toBe('call_tool');
    expect(toolCalls.map(({ name, args }) => [name, args])).toEqual([
      ['find_tools', { tools: 'other_24' }], ['other_24', { path: 'c' }], ['other_24', { path: 'd' }], ['other_24', { path: 'e' }], ['other_24', { path: 'g' }], ['read', { path: 'f' }],
    ]);
  });
});
