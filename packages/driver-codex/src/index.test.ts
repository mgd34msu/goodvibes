import { describe, expect, test } from 'bun:test';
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
          onWrite(JSON.parse(line) as Record<string, unknown>, emit);
        }
        return txt.length;
      },
    },
    stdout,
    exited: Promise.resolve(0),
    kill() { try { ctrl?.close(); } catch { /* closed */ } },
  };
}

describe('driver-codex', () => {
  test('speaks codex app-server JSON-RPC with streaming deltas, approval bridging, and rollback', async () => {
    const seenMethods: string[] = [];
    const driver = new CodexAgentDriver({
      spawnImpl: () => fakeCodexProcess((msg, emit) => {
        if (typeof msg['method'] === 'string') seenMethods.push(msg['method']);
        if (msg['method'] === 'initialize') {
          emit({ jsonrpc: '2.0', id: msg['id'], result: {} });
        } else if (msg['method'] === 'thread/start') {
          emit({ jsonrpc: '2.0', id: msg['id'], result: { thread: { id: 'th-1' } } });
        } else if (msg['method'] === 'turn/start') {
          emit({ jsonrpc: '2.0', id: msg['id'], result: { turn: { id: 'tn-1' } } });
          emit({
            jsonrpc: '2.0',
            id: 77,
            method: 'item/commandExecution/requestApproval',
            params: { itemId: 'i1', command: 'bun test' },
          });
          emit({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: 'All tests passed' } });
          emit({ jsonrpc: '2.0', method: 'turn/completed', params: { status: 'completed' } });
        } else if (msg['method'] === 'thread/rollback') {
          emit({ jsonrpc: '2.0', id: msg['id'], result: {} });
        }
      }),
    });

    const session = await driver.startSession({ sessionId: 's1', cwd: '/tmp', model: 'openai/gpt-5-codex' });
    const res = await session.sendTurn(
      'Run tests',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(res.content).toBe('All tests passed');
    expect(await session.rollback?.(1)).toBe(true);
    expect(seenMethods).toContain('thread/rollback');
    await session.stop();
  });
});
