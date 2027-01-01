import { expect, test } from 'bun:test';
import type { DriverOwnTurn, DriverTurnCallbacks } from '@goodvibes/driver-core';
import { AcpAgentDriver } from './index.ts';

type Json = Record<string, unknown>;

/** An agent that says only what the test has it say, and what it was sent. */
function standIn(initialized: Json) {
  const sent: Json[] = [];
  let output!: ReadableStreamDefaultController<string>;
  const emit = (message: Json): void => { output.enqueue(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`); };
  const asked: DriverOwnTurn[] = [];
  const waiting: Array<() => void> = [];
  let isRead = Promise.withResolvers<void>();
  const driver = new AcpAgentDriver({
    command: ['stand-in'],
    spawnImpl: () => ({
      stdin: {
        write(data: string | Uint8Array) {
          const message = JSON.parse(String(data)) as Json;
          sent.push(message);
          if (message['method'] === 'initialize') emit({ id: message['id'], result: initialized });
          if (message['method'] === 'session/new') emit({ id: message['id'], result: { sessionId: 'acp_1' } });
          if (message['id'] === 'read') isRead.resolve();
        },
      },
      stdout: new ReadableStream<string>({ start(controller) { output = controller; } }).pipeThrough(new TextEncoderStream()),
      exited: Promise.resolve(0),
      kill() { try { output.close(); } catch { /* closed */ } },
    }),
  });
  return {
    sent,
    emit,
    report: (update: Json): void => emit({ method: 'session/update', params: { sessionId: 'acp_1', update } }),
    answerPrompt: (result: Json): void => emit({ id: sent.findLast(({ method }) => method === 'session/prompt')?.['id'], result }),
    /** Comes back once all that was said has been read: a request nobody knows is answered in its order. */
    read: async (): Promise<void> => {
      isRead = Promise.withResolvers();
      emit({ id: 'read', method: 'stand-in/unknown' });
      await isRead.promise;
    },
    asked: async (count: number): Promise<DriverOwnTurn> => {
      while (asked.length < count) await new Promise<void>((resolve) => { waiting.push(resolve); });
      return asked[count - 1]!;
    },
    start: () => driver.startSession({
      sessionId: 'gv_1',
      cwd: '/tmp',
      onOwnTurn: (turn) => {
        asked.push(turn);
        for (const wake of waiting.splice(0)) wake();
      },
    }),
  };
}

const text = (said: string, messageId = 'm1'): Json => (
  { sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text: said } }
);

test('a reply an agent of version 2 begins by itself waits with its request for its turn, and the agent is sent nothing for it', async () => {
  const agent = standIn({ protocolVersion: 2, info: { name: 'stand-in' }, capabilities: { session: {} } });
  const session = await agent.start();
  const cards: string[] = [];
  const steps: string[] = [];
  const callbacks: DriverTurnCallbacks = {
    onDelta: () => {},
    onToolCall: ({ label, status }) => { steps.push(`${label}: ${status}`); },
    onToolResult: () => {},
    onApproval: async ({ summary }) => {
      cards.push(summary);
      return true;
    },
  };
  const { signal } = new AbortController();
  const typed = session.sendTurn('Watch the build', callbacks, signal);
  agent.answerPrompt({ messageId: 'user_1' });
  agent.report({ sessionUpdate: 'state_update', state: 'running' });
  agent.report(text('Watching.'));
  agent.report({ sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' });
  expect((await typed).content).toBe('Watching.');

  agent.report({ sessionUpdate: 'state_update', state: 'running' });
  agent.report({ sessionUpdate: 'tool_call_update', toolCallId: 'call_1', title: 'Read the log', kind: 'read', status: 'completed' });
  agent.emit({
    id: 7,
    method: 'session/request_permission',
    params: {
      sessionId: 'acp_1',
      title: 'Start the build again',
      subject: { type: 'command', command: 'make' },
      options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }, { optionId: 'no', name: 'No', kind: 'reject_once' }],
    },
  });
  const turn = await agent.asked(1);
  expect(turn.now()?.reason).toEqual({ isHeld: true, causes: [{ kind: 'program', result: 'unknown' }] });
  expect(await session.hasBackgroundWork?.()).toBe(true);
  expect(cards).toEqual([]);
  const before = agent.sent.length;
  const own = session.showOwnTurn?.(callbacks, signal);
  agent.report(text('The build has failed.', 'm2'));
  agent.report({ sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' });
  expect(await own).toEqual({ content: 'The build has failed.', cancelled: false });
  expect(steps).toEqual(['Read the log: done']);
  expect(cards).toEqual(['Start the build again']);
  expect(agent.sent.slice(before)).toEqual([{ jsonrpc: '2.0', id: 7, result: { outcome: { outcome: 'selected', optionId: 'yes' } } }]);
  await session.stop();
});

test('what a version 1 agent has begun to say by itself is still shown when a typed message goes first', async () => {
  const agent = standIn({ protocolVersion: 1, agentInfo: { name: 'copilot-stand-in' } });
  const session = await agent.start();
  const callbacks: DriverTurnCallbacks = { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true };
  const { signal } = new AbortController();
  const first = session.sendTurn('Run the tests in the background', callbacks, signal);
  agent.report({ sessionUpdate: 'tool_call', toolCallId: 'call_1', title: '`make test`', kind: 'execute', status: 'in_progress' });
  agent.answerPrompt({ stopReason: 'end_turn' });
  await first;

  agent.report({ sessionUpdate: 'tool_call_update', toolCallId: 'call_1', status: 'failed', rawOutput: { exitCode: 2 } });
  agent.report(text('The tests have '));
  await agent.read();
  const turn = await agent.asked(1);
  expect(turn.now()?.reason).toEqual({ isHeld: true, causes: [{ kind: 'command', result: 'failed', name: 'make test', exitCode: 2 }] });

  const typed = session.sendTurn('And the docs?', callbacks, signal);
  agent.report(text('failed. The docs are fine.'));
  agent.answerPrompt({ stopReason: 'end_turn' });
  expect((await typed).content).toBe('failed. The docs are fine.');
  expect(await session.showOwnTurn?.(callbacks, signal)).toEqual({ content: 'The tests have ', cancelled: false });
  expect(turn.now()).toBeUndefined();
  await session.stop();
});
