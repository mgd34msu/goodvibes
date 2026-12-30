/** A message that takes the place of an earlier one while what was there before stays in the chat. */
import { expect, test } from 'bun:test';
import { PolicyGate } from '@goodvibes/policy';
import { EventSink } from './event-sink.ts';
import { SessionEngine } from './session-engine.ts';

test('a message in the place of the first one waits its turn before the others, and nothing of the old line is lost', async () => {
  const sink = new EventSink(':memory:');
  const engine = new SessionEngine(sink, new PolicyGate());
  const project = engine.upsertProject({ name: 'Test', path: '/tmp/test-new-branch' });
  const { id: sessionId } = engine.createSession({ projectId: project.id, title: 'Chat' });
  const first = Promise.withResolvers<void>();
  engine.setTurnExecutor(async ({ turnId, assistantMessageId, prompt }) => {
    if (prompt === 'one') await first.promise;
    engine.settleTurnCompleted(sessionId, turnId, assistantMessageId, `answer to ${prompt}`);
  });
  const shown = (): string[] => sink.listMessages(sessionId).map(({ content }) => content);
  const idle = (): Promise<void> => new Promise((resolve) => {
    const stop = sink.subscribe(() => {
      if (sink.getSession(sessionId)?.status !== 'idle' || sink.listQueued(sessionId).length > 0) return;
      stop();
      resolve();
    });
  });

  engine.sendMessage(sessionId, 'one');
  engine.sendMessage(sessionId, 'later');
  engine.sendMessage(sessionId, 'uno', { beginsBranch: {} });
  expect(sink.listQueued(sessionId).map(({ content, position }) => [content, position])).toEqual([['uno', 0], ['later', 1]]);
  const answered = idle();
  first.resolve();
  await answered;

  expect(shown()).toEqual(['uno', 'answer to uno', 'later', 'answer to later']);
  const { nodes, leaves } = sink.getSessionTree(sessionId);
  expect(nodes).toHaveLength(6);
  const old = nodes.find(({ message }) => message.content === 'answer to one')!.message.id;
  expect(leaves).toContain(old);
  sink.switchSessionBranch(sessionId, old);
  expect(shown()).toEqual(['one', 'answer to one']);
  engine.dispose();
  sink.close();
});
