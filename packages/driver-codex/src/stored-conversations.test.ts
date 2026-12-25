import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexAgentDriver, type CodexSubprocessLike } from './index.ts';

type Fields = Record<string, unknown>;

/** An app server that answers from `answers`, and refuses what is not there as Codex does. */
function appServer(answers: Readonly<Record<string, (params: Fields) => Fields>>, asked: Array<[string, unknown]>): CodexSubprocessLike {
  let out!: ReadableStreamDefaultController<Uint8Array>;
  const exit = Promise.withResolvers<number>();
  const send = (message: Fields): void => out.enqueue(new TextEncoder().encode(`${JSON.stringify(message)}\n`));
  return {
    stdout: new ReadableStream<Uint8Array>({ start(controller) { out = controller; } }),
    stdin: {
      write(data: string | Uint8Array): number {
        for (const line of String(typeof data === 'string' ? data : new TextDecoder().decode(data)).split('\n').filter(Boolean)) {
          const { id, method, params } = JSON.parse(line) as { id?: number; method: string; params?: Fields };
          if (id === undefined || method === 'initialize') {
            if (id !== undefined) send({ id, result: {} });
            continue;
          }
          asked.push([method, params]);
          const answer = answers[method];
          send(answer ? { id, result: answer(params ?? {}) } : { id, error: { code: -32600, message: `Invalid request: unknown variant \`${method}\`` } });
        }
        return data.length;
      },
    },
    exited: exit.promise,
    kill() {
      try { out.close(); } catch { /* closed */ }
      exit.resolve(0);
    },
  };
}

const cwd = '/work/shop';
const thread = { id: 'thr-1', cwd, preview: '# Context from my IDE setup:\n\n## My request for Codex:\nMake the lamp green', updatedAt: 1_793_000_000 };
const turns = [
  {
    id: 'turn-1', status: 'completed', startedAt: 1_793_000_000, completedAt: 1_793_000_009,
    items: [
      { id: 'i1', type: 'userMessage', content: [{ type: 'text', text: 'Make the lamp green' }] },
      { id: 'i2', type: 'reasoning', summary: ['It is in one place.'], content: [] },
      { id: 'i3', type: 'commandExecution', command: 'grep -rn colour .', status: 'completed', aggregatedOutput: 'lamp.ts:3', exitCode: 0, durationMs: 40 },
      { id: 'i7', type: 'commandExecution', command: 'make lamp', status: 'completed', aggregatedOutput: '', exitCode: 0, durationMs: 50 },
      { id: 'i4', type: 'agentMessage', text: 'The lamp is green now.' },
    ],
  },
  {
    id: 'turn-2', status: 'interrupted', startedAt: 1_793_000_020, completedAt: null,
    items: [
      { id: 'i5', type: 'userMessage', content: [{ type: 'text', text: 'And brighter' }] },
      { id: 'i6', type: 'commandExecution', command: 'sleep 100', status: 'declined' },
    ],
  },
];

test.each([
  ['whole', { 'thread/read': ({ includeTurns }: Fields) => ({ thread: { ...thread, turns: includeTurns ? turns : [] } }) }],
  ['in parts', {
    'thread/turns/list': ({ cursor }: Fields) => (cursor === 'two'
      ? { data: [{ ...turns[1], itemsView: 'full' }], nextCursor: null }
      : { data: [{ ...turns[0], itemsView: 'summary', items: [] }], nextCursor: 'two' }),
    'thread/items/list': () => ({ data: turns.flatMap(({ id, items }) => items.map((item) => ({ turnId: id, item }))), nextCursor: null }),
  }],
])('a thread of Codex that it gives %s is listed and read with what was said, thought and done', async (_how, answers) => {
  const record = join(mkdtempSync(join(tmpdir(), 'gv-codex-import-')), 'rollout.jsonl');
  writeFileSync(record, `${JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-old' } })}\n${JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-new' } })}\n`);
  const asked: Array<[string, unknown]> = [];
  const driver = new CodexAgentDriver({
    spawnImpl: () => appServer({
      'thread/read': () => ({ thread: { ...thread, path: record, turns: [] } }),
      'thread/list': () => ({ data: [thread, { ...thread, id: 'thr-helper', source: { subAgent: 'review' } }, { ...thread, id: 'thr-short', ephemeral: true }], nextCursor: 'more' }),
      ...answers,
    }, asked),
  });
  const conversations = await driver.openConversations();
  expect(await conversations.list({ cwd, limit: 50 })).toEqual({
    conversations: [{ id: 'thr-1', title: 'Make the lamp green', cwd, lastUsedAt: 1_793_000_000_000 }],
    cursor: 'more',
  });
  // Without the kinds Codex names only the threads of its own terminal app.
  expect(asked[0]).toEqual(['thread/list', { limit: 50, sortKey: 'updated_at', cwd, sourceKinds: ['cli', 'vscode', 'exec', 'appServer', 'unknown'], modelProviders: [] }]);

  const read = await conversations.read({ id: 'thr-1', cwd });
  await conversations.close();
  expect(read.messages.map(({ role, content, deliveryState }) => [role, content, deliveryState])).toEqual([
    ['user', 'Make the lamp green', 'sent'],
    ['assistant', 'The lamp is green now.', 'sent'],
    ['user', 'And brighter', 'sent'],
    ['assistant', '', 'cancelled'],
  ]);
  expect(read.messages[1]).toMatchObject({
    thinking: 'It is in one place.',
    tools: [{ toolName: 'commandExecution', status: 'done' }, { toolName: 'commandExecution', status: 'done' }],
    outputs: [{ text: 'lamp.ts:3' }],
    startedAt: 1_793_000_000_000,
    endedAt: 1_793_000_009_000,
  });
  expect(read.messages[1]!.tools.map(({ startedAt, finishedAt }) => finishedAt! - startedAt)).toEqual([40, 50]);
  expect(read.messages[3]!.tools).toMatchObject([{ status: 'cancelled' }]);
});
