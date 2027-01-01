import { expect, test } from 'bun:test';
import type { DriverOwnTurn, DriverTurnCallbacks, DriverTurnUsage } from '@goodvibes/driver-core';
import { StrictMuseDriver } from './strict-stand-in.ts';

test('a turn Muse begins by itself is shown with its request, and one nobody wants to see is stopped and still counted', async () => {
  const sent: Array<{ readonly method: unknown; readonly params: Record<string, unknown> }> = [];
  const asked: DriverOwnTurn[] = [];
  const uncounted: DriverTurnUsage[] = [];
  let isAsked = Promise.withResolvers<void>();
  const isStopped = Promise.withResolvers<void>();
  let output!: ReadableStreamDefaultController<string>;
  const say = (message: Record<string, unknown>): void => { output.enqueue(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`); };
  const notice = (method: string, params: Record<string, unknown>): void => { say({ method, params: { sessionId: 'muse_1', ...params } }); };
  const driver = new StrictMuseDriver({
    env: { HOME: '/home/u' },
    spawnImpl: () => ({
      stdin: {
        write(data: string | Uint8Array) {
          const message = JSON.parse(String(data)) as { id?: number; method?: string; params?: Record<string, unknown> };
          if (message.id === undefined) return;
          sent.push({ method: message.method, params: message.params ?? {} });
          say({ id: message.id, result: message.method === 'session/start' ? { sessionId: 'muse_1' } : message.method === 'turn/start' ? { turnId: 'typed' } : {} });
          if (message.method === 'turn/start') {
            notice('item/started', { turnId: 'typed', item: { itemId: 'helper_1', kind: 'subagent', status: 'inProgress', objective: 'Read the logs' } });
            notice('turn/completed', { turnId: 'typed', status: 'completed' });
          }
          if (message.method === 'turn/interrupt') isStopped.resolve();
        },
      },
      stdout: new ReadableStream<string>({ start(controller) { output = controller; } }).pipeThrough(new TextEncoderStream()),
      exited: Promise.resolve(0),
      kill() { try { output.close(); } catch { /* closed */ } },
    }),
  });
  const session = await driver.startSession({
    sessionId: 'gv_1',
    cwd: '/tmp',
    onOwnTurn: (turn) => {
      asked.push(turn);
      isAsked.resolve();
    },
    onUsageOutsideTurn: (usage) => { uncounted.push(usage); },
  });
  const cards: string[] = [];
  const callbacks: DriverTurnCallbacks = {
    onDelta: () => {},
    onToolCall: () => {},
    onToolResult: () => {},
    onApproval: async ({ callId }) => {
      cards.push(callId);
      return true;
    },
  };
  const { signal } = new AbortController();
  await session.sendTurn('Have the logs read', callbacks, signal);

  notice('item/completed', { turnId: 'typed', item: { itemId: 'helper_1', kind: 'subagent', status: 'failed', objective: 'Read the logs' } });
  notice('turn/started', { turn: { id: 'own_1' } });
  notice('approval/requested', { turnId: 'own_1', approvalId: 'ask_1', command: 'ls', availableChoices: [{ choiceId: 'yes', kind: 'allow' }] });
  notice('item/delta', { turnId: 'own_1', delta: 'No logs ' });
  await isAsked.promise;
  expect(asked[0]?.now()?.reason).toEqual({
    isHeld: true,
    causes: [{ kind: 'helper', result: 'failed', name: 'Read the logs', callId: 'helper_1' }],
  });
  const before = sent.length;
  const own = session.showOwnTurn?.(callbacks, signal);
  notice('item/delta', { turnId: 'own_1', delta: 'there.' });
  notice('turn/completed', { turnId: 'own_1', status: 'completed' });
  expect(await own).toEqual({ content: 'No logs there.', cancelled: false });
  expect(cards).toEqual(['ask_1']);
  expect(sent.slice(before).map(({ method }) => method)).toEqual(['approval/decide']);

  isAsked = Promise.withResolvers();
  notice('turn/started', { turn: { id: 'own_2' } });
  notice('session/tokenUsage', { turnId: 'own_2', promptTokens: 7, usage: { outputTokens: 2 } });
  await isAsked.promise;
  await session.setModel?.('meta/muse');
  asked[1]?.onDropped();
  await isStopped.promise;
  expect(sent.at(-1)).toMatchObject({ method: 'turn/interrupt', params: { turnId: 'own_2' } });
  expect(uncounted).toEqual([{ inputTokens: 7, outputTokens: 2 }]);
  await session.stop();
});
