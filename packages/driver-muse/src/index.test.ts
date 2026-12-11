import { describe, expect, test } from 'bun:test';
import { MuseAgentDriver, type MuseSubprocessLike } from './index.ts';

function fakeMuseProcess(
  onWrite: (msg: Record<string, unknown>, emit: (o: Record<string, unknown>) => void) => void,
): MuseSubprocessLike {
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

describe('driver-muse', () => {
  test('speaks MSP JSON-RPC, bridges approvals, strips META_API_KEY, and tracks subscription usage', async () => {
    let sawEnv: Record<string, string> = {};
    const driver = new MuseAgentDriver({
      env: { HOME: '/home/u', META_API_KEY: 'meta-secret-bad' },
      spawnImpl: (_cmd, opts) => {
        sawEnv = opts.env;
        return fakeMuseProcess((msg, emit) => {
          if (msg['method'] === 'session/start') {
            emit({ jsonrpc: '2.0', id: msg['id'], result: { sessionId: 'm-1' } });
          } else if (msg['method'] === 'turn/start') {
            emit({ jsonrpc: '2.0', id: msg['id'], result: {} });
            emit({ jsonrpc: '2.0', method: 'usage/changed', params: { session: { usedPct: 21 } } });
            emit({ jsonrpc: '2.0', id: 55, method: 'approval/requested', params: { approvalId: 'a1', command: 'ls' } });
            emit({ jsonrpc: '2.0', method: 'item/delta', params: { delta: 'Muse reply' } });
            emit({ jsonrpc: '2.0', method: 'turn/completed', params: { status: 'completed' } });
          }
        });
      },
    });

    const session = await driver.startSession({ sessionId: 's1', cwd: '/tmp', model: 'meta/llama-4-maverick' });
    expect(sawEnv['META_API_KEY']).toBeUndefined();
    expect(sawEnv['MUSE_NO_AUTO_UPDATE']).toBe('1');
    const res = await session.sendTurn(
      'Hi',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(res.content).toBe('Muse reply');
    const usage = await driver.probeUsage();
    expect(usage.windows[0]?.usedPct).toBe(21);
    await session.stop();
  });
});
