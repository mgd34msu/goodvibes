import { expect, test } from 'bun:test';
import { openCodeConversations } from './stored-conversations.ts';

const cwd = '/work/shop';
const DIFF = '--- a/lamp.ts\n+++ b/lamp.ts\n@@ -3,1 +3,1 @@\n-colour = "red"\n+colour = "green"\n';
const session = { id: 'ses_1', title: 'The lamp', time: { created: 1_000, updated: 9_000 } };
const input = { filePath: `${cwd}/lamp.ts` };

/** OpenCode 1 gives a conversation from its end, a page at a time. */
const firstPages: Readonly<Record<string, unknown>> = {
  newest: [
    { info: { id: 'm3', role: 'user', time: { created: 5_000 } }, parts: [{ id: 'p5', type: 'text', text: 'And brighter' }] },
    { info: { id: 'm4', role: 'assistant', summary: true, time: { created: 5_500 } }, parts: [{ id: 'p6', type: 'text', text: 'A summary for the model' }] },
    { info: { id: 'm5', role: 'assistant', providerID: 'acme', modelID: 'small', error: { name: 'MessageAbortedError' }, time: { created: 6_000 } }, parts: [{ id: 'p7', type: 'text', text: 'I will' }] },
  ],
  before: [
    { info: { id: 'm1', role: 'user', time: { created: 1_000 } }, parts: [
      { id: 'p1', type: 'text', text: 'Make the lamp green @lamp.ts' },
      { id: 'p2', type: 'text', synthetic: true, text: 'Called the Read tool' },
    ] },
    { info: { id: 'm2', role: 'assistant', providerID: 'acme', modelID: 'big', time: { created: 2_000, completed: 4_000 } }, parts: [
      { id: 'p3', type: 'reasoning', text: 'It is in one place.', time: { start: 2_000, end: 2_500 } },
      { id: 'p4', type: 'tool', callID: 'c1', tool: 'edit', state: { status: 'completed', input, title: 'lamp.ts', output: 'Edited', metadata: { diff: DIFF }, time: { start: 2_500, end: 3_000 } } },
      { id: 'p5', type: 'text', text: 'The lamp is green now.', time: { start: 3_000, end: 4_000 } },
    ] },
  ],
};
const second = [
  { id: 'm1', type: 'user', text: 'Make the lamp green @lamp.ts', time: { created: 1_000 } },
  { id: 'm2', type: 'assistant', model: { id: 'big', providerID: 'acme' }, time: { created: 2_000, completed: 4_000 }, content: [
    { type: 'reasoning', id: '0', text: 'It is in one place.' },
    { type: 'tool', id: 'c1', name: 'edit', state: { status: 'completed', input: { path: input.filePath }, content: [{ type: 'text', text: 'Edited' }], structured: { diff: DIFF } }, time: { created: 2_500, completed: 3_000 } },
    { type: 'text', id: '1', text: 'The lamp is green now.', time: { completed: 4_000 } },
  ] },
  { id: 'r1', type: 'synthetic', text: 'A reminder', time: { created: 4_500 } },
  { id: 'm3', type: 'user', text: 'And brighter', time: { created: 5_000 } },
  { id: 'm5', type: 'assistant', model: { id: 'small', providerID: 'acme' }, error: { type: 'aborted' }, time: { created: 6_000 }, content: [{ type: 'text', id: '0', text: 'I will' }] },
];

const answers = {
  v1: (url: URL): Response => {
    if (url.pathname === '/experimental/session') {
      return Response.json([{ ...session, directory: cwd }, { ...session, id: 'ses_2', directory: cwd, parentID: 'ses_1' }], { headers: { 'x-next-cursor': '9000' } });
    }
    if (url.pathname === '/session/ses_1') return Response.json({ ...session, directory: cwd });
    return url.searchParams.get('before') === 'm3'
      ? Response.json(firstPages['before'])
      : Response.json(firstPages['newest'], { headers: { 'x-next-cursor': 'm3' } });
  },
  v2: (url: URL): Response => {
    const location = { directory: cwd };
    if (url.pathname === '/api/session') {
      // It sorts by when they began.
      return Response.json({ data: [
        { ...session, id: 'ses_0', title: 'New session - 2026-11-03T09:00:00.000Z', location, time: { created: 2_000, updated: 2_000 } },
        { ...session, location },
      ], cursor: {} });
    }
    if (url.pathname === '/api/session/ses_1') return Response.json({ data: { ...session, location } });
    if (url.searchParams.has('cursor') === url.searchParams.has('order')) return Response.json({ message: 'Cursor cannot be combined with order' }, { status: 400 });
    const from = Number(url.searchParams.get('cursor') ?? 0);
    return Response.json({ data: second.slice(from, from + 3), cursor: { next: String(from + 3) } });
  },
} as const;

test.each(['v1', 'v2'] as const)('a conversation of OpenCode (%s) is listed and read with what was said, thought and done', async (generation) => {
  const conversations = openCodeConversations({
    server: { baseClean: 'http://127.0.0.1:41903', headers: {}, fetchImpl: async (address) => answers[generation](new URL(String(address))) },
    generation,
    hasEnded: () => false,
    close: async () => {},
  });
  const listed = await conversations.list({ cwd, limit: 50 });
  const row = { id: 'ses_1', title: 'The lamp', cwd, lastUsedAt: 9_000 };
  expect(listed).toEqual(generation === 'v1'
    ? { conversations: [row], cursor: '9000' }
    : { conversations: [row, { id: 'ses_0', title: '', cwd, lastUsedAt: 2_000 }] });

  const read = await conversations.read({ id: 'ses_1', cwd });
  expect(read).toMatchObject({ title: 'The lamp', cwd, model: 'acme/small', leftOut: 0 });
  expect(read.messages.map(({ role, content, deliveryState }) => [role, content, deliveryState])).toEqual([
    ['user', 'Make the lamp green @lamp.ts', 'sent'],
    ['assistant', 'The lamp is green now.', 'sent'],
    ['user', 'And brighter', 'sent'],
    ['assistant', 'I will', 'cancelled'],
  ]);
  expect(read.messages[1]).toMatchObject({
    thinking: 'It is in one place.',
    parts: [{ kind: 'thinking' }, { kind: 'tool' }, { kind: 'text' }],
    tools: [{ toolName: 'edit', status: 'done', output: { kind: 'diff', added: 1, removed: 1 } }],
    startedAt: 2_000,
    endedAt: 4_000,
  });
});
