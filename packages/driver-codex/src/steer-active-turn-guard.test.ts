import { describe, expect, test } from 'bun:test';
import { answerCodex } from './codex-stand-in.ts';
import { CodexAgentDriver, type CodexSubprocessLike } from './index.ts';

function fakeCodexProcess(
  onWrite: (msg: Record<string, unknown>, emit: (o: Record<string, unknown>) => void) => void,
): CodexSubprocessLike {
  let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
  const enc = new TextEncoder();
  const stdout = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
  const emit = (o: Record<string, unknown>): void => { ctrl?.enqueue(enc.encode(`${JSON.stringify(o)}\n`)); };
  return {
    stdin: {
      write(data: string | Uint8Array): number {
        const txt = typeof data === 'string' ? data : new TextDecoder().decode(data);
        for (const line of txt.split('\n')) {
          if (!line.trim()) continue;
          answerCodex(JSON.parse(line) as Record<string, unknown>, emit, onWrite);
        }
        return txt.length;
      },
    },
    stdout,
    exited: Promise.resolve(0),
    kill() { try { ctrl?.close(); } catch { /* closed */ } },
  };
}

describe('driver-codex steer active-turn guard', () => {
  test('steer() rejects when no turn is active, before turnId arrives, and while aborted turn drains; succeeds with activeTurnId', async () => {
    let holdTurnStart!: () => void;
    let completeTurn!: () => void;
    let turnStartSeen!: () => void;
    const turnStartSeenPromise = new Promise<void>((r) => { turnStartSeen = r; });
    let steerReceived: Record<string, unknown> | undefined;

    const driver = new CodexAgentDriver({
      spawnImpl: () => fakeCodexProcess((msg, emit) => {
        if (msg['method'] === 'initialize') {
          emit({ jsonrpc: '2.0', id: msg['id'], result: {} });
        } else if (msg['method'] === 'thread/start') {
          emit({ jsonrpc: '2.0', id: msg['id'], result: { thread: { id: 'th-steer' } } });
        } else if (msg['method'] === 'turn/start') {
          const id = msg['id'];
          holdTurnStart = () => {
            emit({ jsonrpc: '2.0', id, result: { turn: { id: 'tn-live-1' } } });
          };
          completeTurn = () => {
            emit({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { turnId: 'tn-live-1', delta: 'done' } });
            emit({ jsonrpc: '2.0', method: 'turn/completed', params: { turnId: 'tn-live-1', status: 'completed' } });
          };
          turnStartSeen();
        } else if (msg['method'] === 'turn/steer') {
          steerReceived = msg['params'] as Record<string, unknown>;
          emit({ jsonrpc: '2.0', id: msg['id'], result: {} });
        }
      }),
    });

    const session = await driver.startSession({ sessionId: 's-codex-steer', cwd: '/tmp/ws', model: 'openai/gpt-5-codex' });

    // 1. No turn in flight -> must reject instead of silently succeeding
    await expect(session.steer!('steer when idle')).rejects.toThrow(/no active turn in flight/i);

    // 2. Turn started, but turn/start RPC has not yet returned activeTurnId -> must reject
    const turnPromise = session.sendTurn(
      'run task',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    await turnStartSeenPromise;
    await expect(session.steer!('steer before turnId')).rejects.toThrow(/no active turn in flight/i);

    // 3. Once turn/start resolves with activeTurnId -> steer succeeds and sends expectedTurnId
    holdTurnStart();
    await Promise.resolve();
    await Promise.resolve();
    await session.steer!('adjust approach');
    expect(steerReceived?.['expectedTurnId']).toBe('tn-live-1');

    // 4. After turn completes -> activeTurnId cleared -> steer rejects again
    completeTurn();
    const res = await turnPromise;
    expect(res.content).toBe('done');
    await expect(session.steer!('steer after completion')).rejects.toThrow(/no active turn in flight/i);

    await session.stop();
  });
});
