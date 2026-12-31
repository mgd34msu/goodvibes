/** A reply that takes in what the user writes while it runs, and goes on below that. */
import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import type { MessageRecord } from '@goodvibes/contracts';
import { PolicyGate } from '@goodvibes/policy';
import { EventSink } from './event-sink.ts';
import { SessionEngine, type TurnExecutionContext } from './session-engine.ts';

async function running(sink: EventSink) {
  const engine = new SessionEngine(sink, new PolicyGate());
  const project = engine.upsertProject({ name: 'Test', path: '/tmp/test-below' });
  const { id: sessionId } = engine.createSession({ projectId: project.id, title: 'Chat' });
  const begun = Promise.withResolvers<TurnExecutionContext>();
  const over = Promise.withResolvers<void>();
  engine.setTurnExecutor(async (ctx) => {
    begun.resolve(ctx);
    await over.promise;
  });
  engine.sendMessage(sessionId, 'Build it.');
  const { turnId, assistantMessageId } = await begun.promise;
  const write = (id: string, content: string): void => {
    const now = Date.now();
    sink.commit(sink.asNewestMessage({ id, sessionId, turnId, role: 'user', content, deliveryState: 'sent', createdAt: now, updatedAt: now }));
  };
  return { engine, sessionId, turnId, first: assistantMessageId, write, end: () => over.resolve() };
}

const lines = (messages: readonly MessageRecord[]): string[] => messages.map(({ role, content }) => `${role}: ${content}`);

afterEach(() => { setSystemTime(); });

describe('a reply that goes on below a message', () => {
  test('what it had said stays above, and a tool that still runs gets its result there', async () => {
    const sink = new EventSink(':memory:');
    const { engine, sessionId, turnId, first, write, end } = await running(sink);
    engine.emitDelta(sessionId, turnId, first, 'I build it.');
    engine.emitToolCall(sessionId, turnId, { callId: 'call_1', toolName: 'exec', label: 'Build', status: 'running', startedAt: 1 });
    write('question', 'How far are you?');
    const below = engine.goOnBelow(sessionId, turnId);
    expect(engine.goOnBelow(sessionId, turnId)).toBeUndefined();
    engine.emitDelta(sessionId, turnId, first, 'Half way.');
    engine.emitToolCall(sessionId, turnId, { callId: 'call_2', toolName: 'read', label: 'Read the log', status: 'done', startedAt: 2, finishedAt: 3 });
    expect(sink.getMessage(first)).toMatchObject({ deliveryState: 'sent', tools: [{ callId: 'call_1', status: 'running', goesOn: true }] });
    engine.emitToolResult(sessionId, turnId, 'call_1', 'done', 'built');
    engine.emitUsage(sessionId, turnId, { inputTokens: 5, outputTokens: 7 });
    engine.settleTurnCompleted(sessionId, turnId, first, 'Half way.');
    end();

    const messages = sink.listMessages(sessionId);
    expect(lines(messages)).toEqual(['user: Build it.', 'assistant: I build it.', 'user: How far are you?', 'assistant: Half way.']);
    expect(messages[1]).toMatchObject({ id: first, tools: [{ callId: 'call_1', status: 'done' }] });
    expect(messages[1]?.usage).toBeUndefined();
    expect(messages[3]).toMatchObject({ id: below?.id ?? '', turnId, deliveryState: 'sent', tools: [{ callId: 'call_2' }], usage: { outputTokens: 7 } });
    expect(sink.getSession(sessionId)?.status).toBe('idle');
    engine.dispose();
    sink.close();
  });

  test('below what the assistant writes beside it, each of its words stands once, whatever its program takes for its message', async () => {
    const sink = new EventSink(':memory:');
    const { engine, sessionId, turnId, first, end } = await running(sink);
    const writeBeside = (id: string, content: string): void => {
      const now = Date.now();
      engine.addBeside({ id, sessionId, role: 'assistant', content, deliveryState: 'sent', unasked: { source: 'mail' }, createdAt: now, updatedAt: now });
    };
    writeBeside('rain', 'It rains in.');
    engine.emitDelta(sessionId, turnId, first, 'I build');
    writeBeside('bank', 'The bank wants an answer.');
    engine.emitDelta(sessionId, turnId, first, ' it.');
    engine.emitToolCall(sessionId, turnId, { callId: 'call_1', toolName: 'exec', label: 'Build', status: 'running', startedAt: 1 });
    writeBeside('door', 'The door is open.');
    engine.emitToolResult(sessionId, turnId, 'call_1', 'done', 'built');
    for (const word of ['\n\n', 'It is', ' built.']) engine.emitDelta(sessionId, turnId, first, word);
    engine.settleTurnCompleted(sessionId, turnId, first, 'I build it.\n\nIt is built.');
    end();
    expect(lines(sink.listMessages(sessionId))).toEqual([
      'user: Build it.', 'assistant: It rains in.', 'assistant: I build it.', 'assistant: The bank wants an answer.', 'assistant: The door is open.', 'assistant: It is built.',
    ]);
    engine.dispose();
    sink.close();
  });

  test('one that has said nothing yet moves below the message, and a stop ends what still runs', async () => {
    const sink = new EventSink(':memory:');
    const { engine, sessionId, turnId, first, write, end } = await running(sink);
    write('more', 'With tests.');
    expect(engine.goOnBelow(sessionId, turnId)?.id).toBe(first);
    engine.emitDelta(sessionId, turnId, first, 'I do both.');
    engine.emitToolCall(sessionId, turnId, { callId: 'call_1', toolName: 'exec', label: 'Build', status: 'running', startedAt: 1 });
    write('stop', 'What is 2 + 2?');
    engine.goOnBelow(sessionId, turnId);
    engine.settleTurnCancelled(sessionId, turnId, first, '');
    end();
    const messages = sink.listMessages(sessionId);
    expect(lines(messages)).toEqual(['user: Build it.', 'user: With tests.', 'assistant: I do both.', 'user: What is 2 + 2?', 'assistant: ']);
    expect(messages.map(({ parentId }) => parentId)).toEqual([undefined, ...messages.slice(0, -1).map(({ id }) => id)]);
    expect(messages[2]?.tools).toMatchObject([{ callId: 'call_1', status: 'cancelled' }]);
    engine.dispose();
    sink.close();
  });

  test('all stands in the order it was written in, also when the clock is set back meanwhile', async () => {
    const start = Date.now();
    setSystemTime(start);
    const sink = new EventSink(':memory:');
    const { engine, sessionId, turnId, first, write, end } = await running(sink);
    write('more', 'With tests.');
    engine.goOnBelow(sessionId, turnId);
    engine.emitDelta(sessionId, turnId, first, 'I do both.');
    write('sum', 'What is 2 + 2?');
    engine.goOnBelow(sessionId, turnId);
    engine.settleTurnCompleted(sessionId, turnId, first, '4.');
    setSystemTime(start - 3_600_000);
    engine.sendMessage(sessionId, 'Thanks.');
    end();
    expect(lines(sink.listMessages(sessionId))).toEqual([
      'user: Build it.', 'user: With tests.', 'assistant: I do both.', 'user: What is 2 + 2?', 'assistant: 4.', 'user: Thanks.', 'assistant: ',
    ]);
    engine.dispose();
    sink.close();
  });
});
