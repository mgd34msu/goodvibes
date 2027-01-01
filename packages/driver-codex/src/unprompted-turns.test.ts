import { expect, test } from 'bun:test';
import type { DriverOwnTurn, DriverTurnCallbacks } from '@goodvibes/driver-core';
import { answerCodex } from './codex-stand-in.ts';
import { CodexAgentDriver, type CodexSubprocessLike } from './index.ts';

type Fields = Record<string, unknown>;

const quiet: DriverTurnCallbacks = { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true };
const never = new AbortController().signal;

/** A Codex that begins a turn for each message and leaves the rest of it to the test. */
function standIn(onTurn: (turnId: string, text: string, notice: (method: string, params: Fields) => void) => void) {
  const received: Array<{ readonly method: unknown; readonly params: Fields }> = [];
  let output: ReadableStreamDefaultController<Uint8Array> | undefined;
  const send = (message: Fields): void => { output?.enqueue(new TextEncoder().encode(`${JSON.stringify(message)}\n`)); };
  const notice = (method: string, params: Fields): void => { send({ method, params: { threadId: 'th', ...params } }); };
  const program: CodexSubprocessLike = {
    stdout: new ReadableStream<Uint8Array>({ start(controller) { output = controller; } }),
    exited: Promise.resolve(0),
    kill() { try { output?.close(); } catch { /* closed */ } },
    stdin: {
      write(data) {
        for (const line of String(data).split('\n').filter(Boolean)) {
          answerCodex(JSON.parse(line), send, ({ id, method, params }, answer) => {
            const asked = (params ?? {}) as Fields;
            received.push({ method, params: asked });
            if (method === 'thread/start') answer({ id, result: { thread: { id: 'th' } } });
            else if (method === 'turn/start') {
              const turnId = `turn-${received.filter((one) => one.method === 'turn/start').length}`;
              answer({ id, result: { turn: { id: turnId } } });
              const [first] = asked['input'] as readonly Fields[];
              onTurn(turnId, String(first?.['text']), notice);
            } else if (id !== undefined && method !== 'config/read' && method !== 'model/list') answer({ id, result: {} });
          });
        }
      },
    },
  };
  return { program, received, notice };
}

test('Codex is told once of a command and a helper that ended after its reply, and not of one that was stopped', async () => {
  const command = { type: 'commandExecution', id: 'c1', command: 'bun run build', processId: '7' };
  const codex = standIn((turnId, _text, notice) => {
    if (turnId === 'turn-1') {
      notice('item/started', { turnId, item: command });
      notice('item/started', { turnId, item: { ...command, id: 'server', command: 'bun run dev' } });
      notice('thread/started', { thread: { id: 'helper', parentThreadId: 'th', agentNickname: 'Ada' } });
      notice('turn/started', { threadId: 'helper', turn: { id: 'h1' } });
    }
    notice('turn/completed', { turn: { id: turnId, status: 'completed' } });
  });
  const driver = new CodexAgentDriver({ spawnImpl: () => codex.program });
  const asked: DriverOwnTurn[] = [];
  const { promise: isAsked, resolve } = Promise.withResolvers<void>();
  const session = await driver.startSession({ sessionId: 's', cwd: '/tmp', onOwnTurn: (turn) => { asked.push(turn); resolve(); } });
  await session.sendTurn('one', quiet, never);
  codex.notice('item/completed', { turnId: 'turn-1', item: { ...command, id: 'server', command: 'bun run dev', exitCode: 143 } });
  // Half a character at the end: Codex would never answer a message with it.
  codex.notice('item/completed', { turnId: 'turn-1', item: { ...command, exitCode: 1, aggregatedOutput: 'error: no entry \ud83d' } });
  codex.notice('item/completed', { threadId: 'helper', item: { type: 'agentMessage', id: 'm', text: 'Three uses.' } });
  codex.notice('turn/completed', { threadId: 'helper', turn: { id: 'h1', status: 'completed' } });
  await isAsked;
  // Answered after all that Codex has said before.
  await session.setTitle?.('Build');

  const content = asked[0]?.now();
  expect(content?.reason).toEqual({
    isHeld: false,
    causes: [{ kind: 'command', result: 'failed', name: 'bun run build', exitCode: 1 }, { kind: 'helper', result: 'finished', name: 'Ada' }],
  });
  expect(content?.text).toContain('error: no entry');
  expect(content?.text).toContain('Three uses.');
  expect(content?.text).not.toMatch(/\p{Surrogate}/u);
  await session.sendTurn(content?.text ?? '', quiet, never);
  asked[0]?.onDropped();
  expect(asked).toHaveLength(1);
  expect(asked[0]?.now()).toBeUndefined();
  await session.stop();
});

test('turns Codex begins for its goal are one reply, and one it begins with nobody there is stopped', async () => {
  const { promise: isStopped, resolve } = Promise.withResolvers<void>();
  const codex = standIn((turnId, _text, notice) => {
    const say = (id: string, delta: string): void => notice('item/agentMessage/delta', { turnId: id, delta });
    notice('thread/goal/updated', { goal: { objective: 'green', status: 'active' } });
    say(turnId, 'First.');
    notice('turn/completed', { turn: { id: turnId, status: 'completed' } });
    notice('turn/started', { turn: { id: 'next' } });
    say('next', 'Second.');
    notice('thread/goal/updated', { goal: { objective: 'green', status: 'complete' } });
    notice('turn/completed', { turn: { id: 'next', status: 'completed' } });
  });
  const driver = new CodexAgentDriver({ spawnImpl: () => codex.program });
  const session = await driver.startSession({ sessionId: 's', cwd: '/tmp', onUsageOutsideTurn: () => { resolve(); } });
  expect((await session.sendTurn('/goal green', quiet, never)).content).toBe('First.\n\nSecond.');

  codex.notice('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: 1, outputTokens: 1 } }, turnId: 'next' });
  codex.notice('thread/goal/updated', { goal: { objective: 'more', status: 'active' } });
  codex.notice('turn/started', { turn: { id: 'alone' } });
  codex.notice('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: 5, outputTokens: 2 } }, turnId: 'alone' });
  await isStopped;
  await session.setTitle?.('Green');
  const asked = codex.received.map(({ method }) => method);
  expect(asked.filter((method) => method === 'turn/start')).toHaveLength(1);
  expect(codex.received.find(({ method }) => method === 'thread/goal/set')?.params).toEqual({ threadId: 'th', status: 'paused' });
  expect(codex.received.find(({ method }) => method === 'turn/interrupt')?.params).toEqual({ threadId: 'th', turnId: 'alone' });
  await session.stop();
});
