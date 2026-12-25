import { expect, test } from 'bun:test';
import { Replay } from './stored-conversations.ts';

const cwd = '/work/shop';
const text = (value: string) => ({ type: 'text', text: value });

test('what an ACP agent replays of a conversation becomes the messages it was made of', () => {
  const replay = new Replay(cwd, 9_000, undefined);
  for (const update of [
    { sessionUpdate: 'user_message_chunk', messageId: 'u1', content: text('<system-reminder>The date is known.</system-reminder>Make the ') },
    { sessionUpdate: 'user_message_chunk', messageId: 'u1', content: text('lamp green ') },
    { sessionUpdate: 'user_message_chunk', messageId: 'u1', content: { type: 'resource_link', uri: 'file:///work/shop/lamp.ts', name: 'lamp.ts' } },
    { sessionUpdate: 'agent_thought_chunk', content: text('It is in ') },
    { sessionUpdate: 'agent_thought_chunk', content: text('one place.') },
    { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'Edit lamp.ts', kind: 'edit', status: 'pending' },
    { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', content: [{ type: 'diff', path: `${cwd}/lamp.ts`, oldText: 'red\n', newText: 'green\n' }] },
    { sessionUpdate: 'agent_message_chunk', content: text('The lamp is ') },
    { sessionUpdate: 'agent_message_chunk', content: text('green now.') },
    { sessionUpdate: 'session_info_update', title: 'The lamp' },
    { sessionUpdate: 'user_message_chunk', messageId: 'u2', content: text('And brighter') },
    // Another message, although nothing was said in between.
    { sessionUpdate: 'user_message_chunk', messageId: 'u3', content: text('Please') },
  ]) replay.take(update);

  const read = replay.finish('acme/big');
  expect(read).toMatchObject({ title: 'The lamp', firstRequest: 'Make the lamp green @lamp.ts', model: 'acme/big' });
  expect(read.messages.map(({ role, content }) => [role, content])).toEqual([
    ['user', 'Make the lamp green @lamp.ts'],
    ['assistant', 'The lamp is green now.'],
    ['user', 'And brighter'],
    ['user', 'Please'],
  ]);
  expect(read.messages[1]).toMatchObject({
    thinking: 'It is in one place.',
    parts: [{ kind: 'thinking' }, { kind: 'tool', callId: 'c1' }, { kind: 'text' }],
    tools: [{ callId: 'c1', label: 'Edit lamp.ts', status: 'done', output: { kind: 'diff', added: 1, removed: 1 } }],
  });
});
