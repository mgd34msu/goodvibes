/** The user writes to GoodVibes' own agent while it works. */
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import type { SteeredMessage } from '@goodvibes/driver-core';
import { ToolRegistry } from '@goodvibes/tools-core';
import { CompactionManager, NativeAgentDriver, type ConversationMessage, type NativeDriverSession, type NativeDriverTurnCallbacks } from './index.ts';

interface SentMessage {
  readonly role: string;
  readonly content: unknown;
}

/** One request to the model, answered piece by piece. */
class ModelRequest {
  private readonly encoder = new TextEncoder();
  private readonly body = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  readonly response: Response;
  isDropped = false;

  constructor(readonly messages: readonly SentMessage[], signal: AbortSignal | null | undefined) {
    const stream = new ReadableStream<Uint8Array>({ start: (controller) => { this.body.resolve(controller); } });
    signal?.addEventListener('abort', () => {
      this.isDropped = true;
      void this.body.promise.then((controller) => controller.error(signal.reason));
    });
    this.response = new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
  }

  get last(): string {
    return String(this.messages.at(-1)?.content);
  }

  private async send(delta: object, finishReason: string | null = null): Promise<void> {
    const line = `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
    (await this.body.promise).enqueue(this.encoder.encode(line));
  }

  async say(content: string): Promise<void> {
    for (const word of content.split(/(?<= )/)) await this.send({ content: word });
  }

  call(id: string, name: string): Promise<void> {
    return this.send({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: '{}' } }] });
  }

  async end(reason: 'stop' | 'tool_calls' = 'stop'): Promise<void> {
    await this.send({}, reason);
    const controller = await this.body.promise;
    controller.enqueue(this.encoder.encode('data: [DONE]\n\n'));
    controller.close();
  }
}

async function chat(tool: () => Promise<string>) {
  const sent: ModelRequest[] = [];
  const waiting: Array<(request: ModelRequest) => void> = [];
  const next = async (): Promise<ModelRequest> => sent.shift() ?? new Promise((resolve) => { waiting.push(resolve); });
  const begun = Promise.withResolvers<void>();
  const tools = new ToolRegistry();
  tools.register({
    name: 'build',
    riskClass: 'read',
    description: 'Builds the project',
    inputSchema: z.object({}),
    describeActivity: () => ({ label: 'Build the project' }),
    execute: async () => {
      begun.resolve();
      return { ok: true, output: await tool() };
    },
  });
  const driver = new NativeAgentDriver({
    tools,
    maxRetries: 0,
    dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.example.test/v1', apiKey: 'test-key-not-real' }),
    fetchImpl: async (_url, init) => {
      const { messages } = JSON.parse(String(init?.body)) as { messages: SentMessage[] };
      const request = new ModelRequest(messages, init?.signal);
      const taker = waiting.shift();
      if (taker) taker(request);
      else sent.push(request);
      return request.response;
    },
  });
  const session: NativeDriverSession = await driver.startSession({ sessionId: 'talk', cwd: process.cwd(), model: 'openai/gpt-4.1' });
  /** What the reply shows, with a line where it goes on below a message. */
  let shown = '';
  const kept: ConversationMessage[] = [];
  const unanswered = Promise.withResolvers<string>();
  const callbacks: NativeDriverTurnCallbacks = {
    userMessageId: 'first',
    assistantMessageId: 'reply',
    onDelta: (delta) => { shown += delta; },
    onToolCall: () => {},
    onToolResult: () => {},
    onApproval: async () => true,
    onConversation: (news) => { kept.push(...news); },
    onTakenIn: () => {
      shown += '\n---\n';
      return 'below';
    },
    onUnanswered: (error) => {
      unanswered.resolve(String(error));
      return 'after';
    },
  };
  const reply = session.sendTurn('Build it.', callbacks, new AbortController().signal);
  const write = (messageId: string, written: string, more: Partial<SteeredMessage> = {}): Promise<void> | undefined =>
    session.steer?.(written, undefined, true, undefined, { messageId, written, onAccepted: () => {}, ...more });
  return { next, begun: begun.promise, reply, write, kept, unanswered: unanswered.promise, shown: () => shown, dispose: async () => {
    await session.stop();
    driver.dispose();
  } };
}

describe('talking to the agent while it works', () => {
  test('a tool that runs goes on beside the conversation, and its result comes when it is there', async () => {
    const built = Promise.withResolvers<string>();
    const { next, begun, reply, write, kept, shown, dispose } = await chat(() => built.promise);
    const first = await next();
    await first.say('I build it.');
    await first.call('call_1', 'build');
    await first.end('tool_calls');
    await begun;

    await write('question', 'How far are you?');
    const second = await next();
    expect(second.last).toStartWith('How far are you?');
    expect(second.last).toContain('Build the project');
    expect(second.messages.at(-2)?.role).toBe('tool');
    await second.say('Still at it.');
    await second.end();

    built.resolve('no errors');
    const third = await next();
    expect(third.last).toContain('no errors');
    await third.say('It is built.');
    await third.end();

    expect(await reply).toMatchObject({ content: 'I build it.\n\nStill at it.\n\nIt is built.', cancelled: false });
    expect(shown()).toBe('I build it.\n---\nStill at it.\n\nIt is built.');
    expect(kept.find(({ id }) => id === 'question')).toMatchObject({ role: 'user', written: 'How far are you?', takenIn: 'to-answer' });
    expect(kept.find(({ endsCall }) => endsCall)).toMatchObject({ endsCall: 'call_1', turnMessageId: 'reply' });
    await dispose();

    // Shortened by hand, it stays whole as the last reply. Later the summary tells what was said, and what came of the call.
    const others = Array.from({ length: 6 }, (_, i): ConversationMessage => (i % 2 === 0 ? { role: 'user', content: `Question ${i}` } : { role: 'assistant', content: 'detail '.repeat(300) }));
    const shorten = (messages: ConversationMessage[]) =>
      new CompactionManager({ sessionId: 'talk', contextWindow: 128_000 }).run({ messages, strategy: 'autocompact', trigger: 'manual' });
    expect((await shorten([...others, ...kept])).messages.slice(-kept.length)).toEqual(kept);
    const summary = (await shorten([...kept, ...others])).messages[0]?.content;
    expect(summary).toContain('- [user] How far are you?\n');
    expect(summary).toContain('- [build] no errors');
    expect(summary).not.toMatch(/while you were at work|not over yet/);
  });

  test('what the agent wrote by itself meanwhile interrupts nothing, and it knows of it before the user answers to it', async () => {
    const built = Promise.withResolvers<string>();
    const { next, begun, reply, write, kept, dispose } = await chat(() => built.promise);
    const first = await next();
    await first.call('call_1', 'build');
    await first.end('tool_calls');
    await begun;

    await write('own', 'Your flight is cancelled. Shall I book the next one?', { written: '', isOwn: true });
    await write('answer', 'Yes, that one.');
    const second = await next();
    expect(second.last).toMatch(/Your flight is cancelled[^]*Yes, that one\./);
    built.resolve('no errors');
    await second.say('I book it.');
    await second.end();
    const third = await next();
    await third.say('It is built.');
    await write('own-2', 'It rains at ten.', { written: '', isOwn: true });
    await third.end();

    // Nobody has to answer the second one, so the reply is over.
    expect(await reply).toMatchObject({ content: 'I book it.\n\nIt is built.', cancelled: false });
    expect(kept.flatMap(({ id, takenIn }) => (takenIn ? [`${id} ${takenIn}`] : []))).toEqual(['own answered', 'answer to-answer', 'own-2 answered']);
    await dispose();
  });

  test('a question that gets no answer ends nothing: the tool goes on, and the model is asked again with its result', async () => {
    const built = Promise.withResolvers<string>();
    const { next, begun, reply, write, unanswered, dispose } = await chat(() => built.promise);
    const first = await next();
    await first.call('call_1', 'build');
    await first.end('tool_calls');
    await begun;

    await write('question', 'How far are you?');
    await (await next()).end();
    expect(await unanswered).toContain('nothing in it');

    built.resolve('no errors');
    const third = await next();
    expect(third.last).toContain('How far are you?');
    expect(third.last).toContain('no errors');
    await third.say('It is built.');
    await third.end();
    expect(await reply).toMatchObject({ content: 'It is built.', cancelled: false });
    await dispose();
  });

  test('while the model thinks, a second request answers, and the step goes on', async () => {
    const { next, reply, write, kept, shown, dispose } = await chat(async () => 'no errors');
    const step = await next();
    await write('wish', 'Tell me when it is done.');
    const beside = await next();
    expect(beside.last).toStartWith('Build it.\n\nTell me when it is done.');
    await beside.say('I will.');
    await beside.end();

    await step.call('call_1', 'build');
    await step.end('tool_calls');
    const after = await next();
    expect(step.isDropped).toBe(false);
    expect(after.last).toStartWith('Tell me when it is done.');
    expect(after.last).toContain('"""\nI will.\n"""');
    await after.say('It is done.');
    await after.end();

    expect(await reply).toMatchObject({ content: 'I will.\n\nIt is done.' });
    expect(shown()).toBe('\n---\nI will.\n\nIt is done.');
    expect(kept.find(({ id }) => id === 'wish')?.takenIn).toBe('answered');
    await dispose();
  });

  test('an answer can give up the step that is under way', async () => {
    const { next, reply, write, shown, dispose } = await chat(async () => 'no errors');
    const step = await next();
    await write('stop', 'Leave the build, what is 2 + 2?');
    const beside = await next();
    await beside.say('I leave it. [give up');
    await beside.say(' this step]');
    await beside.end();

    const after = await next();
    expect(step.isDropped).toBe(true);
    await after.say('It is 4.');
    await after.end();
    expect(await reply).toMatchObject({ content: 'I leave it. \n\nIt is 4.' });
    expect(shown()).toBe('\n---\nI leave it. \n\nIt is 4.');
    await dispose();
  });
});
