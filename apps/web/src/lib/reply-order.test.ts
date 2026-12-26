import { expect, test } from 'bun:test';
import type { MessagePart, ToolActivitySummary } from '@goodvibes/contracts';
import { inOrder } from './reply-order.ts';

const tool = (callId: string): ToolActivitySummary => ({ callId, toolName: 'bash', label: callId, status: 'done', startedAt: 1 });
const shown = (content: string, parts?: readonly MessagePart[]): readonly string[] =>
  inOrder({ content, tools: [tool('one'), tool('two')], ...(parts ? { parts: [...parts] } : {}) }, content)
    .map((item) => (item.kind === 'text' ? item.text : item.key));
const called = (callId: string): MessagePart => ({ kind: 'tool', callId });

test('a reply is shown in the order it came in, and no word of it is lost when it ends with another text than was written', () => {
  const live: readonly MessagePart[] = [{ kind: 'text', at: 0 }, called('one'), { kind: 'text', at: 6 }, called('two')];
  const ended: readonly MessagePart[] = [{ kind: 'text', at: 0, text: 'First.' }, called('one'), { kind: 'text', at: 6, text: 'Then more.' }, called('two')];

  expect(shown('First.Then', live)).toEqual(['First.', 'one', 'Then', 'two']);
  expect(shown('First.', live)).toEqual(['First.', 'one', 'two']);
  // An agent that gives its last words only, or puts them apart
  expect(shown('Then more.', ended)).toEqual(['First.', 'one', 'Then more.', 'two']);
  expect(shown('First.\n\nThen more.', ended)).toEqual(['First.', 'one', 'Then more.', 'two']);
  // Text that was added or changed at the end of the turn
  expect(shown('First.Then more.\n\n> **Error:** gone', ended)).toEqual(['First.', 'one', 'Then more.', 'two', '\n\n> **Error:** gone']);
  expect(shown('First.Then much more.', ended)).toEqual(['First.', 'one', 'Then much more.', 'two']);
  expect(shown('Something else', ended).filter((text) => !['one', 'two'].includes(text)).join('')).toBe('Something else');
  // A reply without any text ends with why it failed, and one of an earlier version has no order
  expect(shown('Error: gone', [called('one'), called('two')])).toEqual(['one', 'two', 'Error: gone']);
  expect(shown('All of it', undefined)).toEqual(['one', 'two', 'All of it']);
});
