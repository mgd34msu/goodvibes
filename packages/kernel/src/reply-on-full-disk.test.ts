/** A reply whose steps can't be stored: it ends with the reason, and nothing it did is lost. */
import { expect, test } from 'bun:test';
import { PolicyGate } from '@goodvibes/policy';
import { EventSink } from './event-sink.ts';
import { SessionEngine, type TurnExecutionContext } from './session-engine.ts';

test('what a command did while the disk was full is stored once there is room', async () => {
  const sink = new EventSink(':memory:');
  const engine = new SessionEngine(sink, new PolicyGate());
  const project = engine.upsertProject({ name: 'Test', path: '/tmp/test-full-disk' });
  const { id: sessionId } = engine.createSession({ projectId: project.id, title: 'Chat' });
  const begun = Promise.withResolvers<TurnExecutionContext>();
  const over = Promise.withResolvers<void>();
  engine.setTurnExecutor(async (ctx) => {
    begun.resolve(ctx);
    await over.promise;
  });
  engine.sendMessage(sessionId, 'Build it.');
  const { turnId, assistantMessageId, signal } = await begun.promise;
  engine.emitDelta(sessionId, turnId, assistantMessageId, 'I build it.');
  engine.emitToolCall(sessionId, turnId, { callId: 'call_1', toolName: 'exec', label: 'Build', status: 'running', startedAt: 1 });

  const pages = sink.db.query<{ page_count: number }, []>('PRAGMA page_count').get()!.page_count;
  sink.db.exec(`PRAGMA max_page_count = ${pages}`);
  const text = Array.from({ length: 20_000 }, (_, i) => `line ${i * 7919}`).join('\n');
  engine.emitToolResult(sessionId, turnId, 'call_1', 'done', 'built', undefined, { kind: 'text', text });
  expect(signal.aborted).toBe(true);
  expect(sink.getMessage(assistantMessageId)?.tools?.[0]?.status).toBe('running');

  sink.db.exec('PRAGMA max_page_count = 1000000');
  engine.settleTurnCancelled(sessionId, turnId, assistantMessageId, 'I build it.');
  over.resolve();
  const reply = sink.getMessage(assistantMessageId);
  expect(reply).toMatchObject({ deliveryState: 'failed', tools: [{ callId: 'call_1', status: 'done', detail: 'built' }] });
  expect(reply?.content).toStartWith('I build it.');
  expect(reply?.content).toContain('there is not enough space on the disk');
  expect(sink.getSession(sessionId)?.status).toBe('idle');
  engine.dispose();
  sink.close();
});
