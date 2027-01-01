import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startDaemon, type RunningDaemon } from './server.ts';

interface SentMessage {
  readonly role: string;
  readonly content: string | null;
  readonly tool_calls?: ReadonlyArray<{ readonly function: { readonly name: string; readonly arguments: string } }>;
}
interface Said {
  readonly text?: string;
  readonly reads?: string;
  readonly fails?: boolean;
}

/** What the model was asked, and what it answers next. */
const asked: SentMessage[][] = [];
let onAsked: (() => void) | undefined;
let answers: Array<Said | Promise<Said>> = [];
const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  async fetch(req) {
    const { messages } = await req.json() as { messages: SentMessage[] };
    asked.push(messages.filter((m) => m.role !== 'system'));
    onAsked?.();
    const said = await (answers.shift() ?? { text: 'ok' });
    if (said.fails) return new Response('{"error":{"message":"bad request"}}', { status: 400 });
    return Response.json({
      choices: [{
        finish_reason: said.reads ? 'tool_calls' : 'stop',
        message: {
          content: said.text ?? '',
          ...(said.reads ? { tool_calls: [{ id: `call_${asked.length}`, type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: said.reads }) } }] } : {}),
        },
      }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    });
  },
});

const dir = mkdtempSync(join(tmpdir(), 'gv-model-conversation-'));
const before = { url: process.env['OPENAI_BASE_URL'], key: process.env['OPENAI_API_KEY'] };
let daemon: RunningDaemon;
const start = async (): Promise<void> => {
  daemon = await startDaemon({ port: 0, dataDir: join(dir, 'data'), dbPath: join(dir, 'goodvibes.db'), writeDiscoveryFile: false, managedPolicy: null });
};

beforeAll(async () => {
  process.env['OPENAI_BASE_URL'] = `http://127.0.0.1:${server.port}/v1`;
  process.env['OPENAI_API_KEY'] = 'stand-in-key';
  await start();
});
afterAll(async () => {
  await daemon.stop();
  void server.stop(true);
  for (const [name, value] of [['OPENAI_BASE_URL', before.url], ['OPENAI_API_KEY', before.key]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

const ended = (sessionId: string): Promise<string> => new Promise((resolve) => {
  const off = daemon.sink.subscribe(({ event }) => {
    if ((event.type === 'turn.completed' || event.type === 'turn.failed' || event.type === 'turn.cancelled') && event.sessionId === sessionId) {
      off();
      resolve(event.type);
    }
  });
});
const say = async (sessionId: string, content: string, ...next: Said[]): Promise<string> => {
  answers = next;
  const done = ended(sessionId);
  daemon.engine.sendMessage(sessionId, content);
  return done;
};
/** Without the line with the time that stands above each message. */
const brief = (messages: readonly SentMessage[]): string[] =>
  messages.map((m) => `${m.role}: ${(m.content ?? '').replace(/^\[Now\] .*\n\n/gm, '')}${(m.tool_calls ?? []).map((c) => ` ${c.function.name} ${c.function.arguments}`).join('')}`);

describe("the conversation of GoodVibes' own model", () => {
  test('a stopped and a failed message, the calls and their output are still there after a restart', async () => {
    writeFileSync(join(dir, 'note.txt'), 'the number is 4711');
    const project = daemon.engine.upsertProject({ name: 'p', path: dir });
    const { id } = daemon.engine.createSession({ projectId: project.id, title: 't', model: 'openai/gpt-5.4', driverId: 'native' });

    expect(await say(id, 'read the note', { text: 'Reading.', reads: 'note.txt' }, { text: 'I read it.' })).toBe('turn.completed');
    const wasAsked = new Promise<void>((resolve) => { onAsked = resolve; });
    answers = [new Promise<Said>(() => undefined)];
    const stopped = ended(id);
    daemon.engine.sendMessage(id, 'to be stopped');
    await wasAsked;
    onAsked = undefined;
    daemon.engine.cancelTurn(id);
    expect(await stopped).toBe('turn.cancelled');
    expect(await say(id, 'to fail', { fails: true })).toBe('turn.failed');

    await say(id, 'go on', { text: 'Going on.' });
    const running = asked.at(-1)!;
    expect(brief(running)).toEqual([
      'user: read the note',
      'assistant: Reading. read {"path":"note.txt"}',
      expect.stringContaining('the number is 4711'),
      'assistant: I read it.',
      'user: to be stopped\n\nto fail\n\ngo on',
    ]);

    await daemon.stop();
    await start();
    await say(id, 'after a restart', { text: 'Fine.' });
    expect(asked.at(-1)!.slice(0, running.length)).toEqual(running);
  });

  test('a message sent again takes the place of the earlier one once, with its files, and in a copy leaves the chat as it is', async () => {
    const project = daemon.engine.upsertProject({ name: 'p', path: dir });
    const { id } = daemon.engine.createSession({ projectId: project.id, title: 't', model: 'openai/gpt-5.4', driverId: 'native' });
    const resend = async (params: Record<string, unknown>, idempotencyKey: string) => {
      const res = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${daemon.token}`, 'x-idempotency-key': idempotencyKey },
        body: JSON.stringify({ method: 'turn.resend', params: { sessionId: id, ...params } }),
      });
      return await res.json() as { readonly ok: boolean; readonly result?: { readonly session?: { readonly id: string } } };
    };
    const chat = (sessionId: string): string[] =>
      daemon.sink.listMessages(sessionId).map(({ content, attachments = [] }) => [content, ...attachments.map(({ name }) => name)].join(' + '));

    await say(id, 'one', { text: 'first reply' });
    answers = [{ fails: true }];
    const failed = ended(id);
    daemon.engine.sendMessage(id, 'two', { attachments: [{ id: 'f', name: 'two.txt', mimeType: 'text/plain', sizeBytes: 3, dataBase64: 'YWJj' }] });
    expect(await failed).toBe('turn.failed');
    const [one, , two] = daemon.sink.listMessages(id);

    const timesAsked = asked.length;
    answers = [{ text: 'second reply' }];
    const answered = ended(id);
    const [sent, sentAgain] = await Promise.all([resend({ messageId: two!.id, content: 'two' }, 'k'), resend({ messageId: two!.id, content: 'two' }, 'k')]);
    expect(await answered).toBe('turn.completed');
    expect(sent.ok).toBe(true);
    expect(sentAgain).toEqual(sent);
    expect(asked).toHaveLength(timesAsked + 1);
    const all = ['one', 'first reply', 'two + two.txt', 'second reply'];
    expect(chat(id)).toEqual(all);

    expect((await resend({ messageId: two!.id, content: 'two' }, 'other')).ok).toBe(false);
    let reply: (said: Said) => void = () => undefined;
    answers = [new Promise<Said>((resolve) => { reply = resolve; })];
    const { result } = await resend({ messageId: one!.id, content: 'another one', inCopy: true }, 'copy');
    const copy = result!.session!.id;
    const answeredThere = ended(copy);
    reply({ text: 'another reply' });
    expect(await answeredThere).toBe('turn.completed');
    expect(chat(copy)).toEqual(['another one', 'another reply']);
    expect(brief(asked.at(-1)!)).toEqual(['user: another one']);
    expect(chat(id)).toEqual(all);
  });
});
