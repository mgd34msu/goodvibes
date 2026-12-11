import { describe, expect, test } from 'bun:test';
import { AcpAgentDriver, type AcpSubprocessLike } from './index.ts';

function createFakeAcpProcess(
  onWrite: (msg: Record<string, unknown>, emit: (obj: Record<string, unknown>) => void) => void,
): AcpSubprocessLike {
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  const encoder = new TextEncoder();
  const stdout = new ReadableStream<Uint8Array>({
    start(c) { controller = c; },
  });
  const emit = (obj: Record<string, unknown>): void => {
    controller?.enqueue(encoder.encode(`${JSON.stringify(obj)}\n`));
  };
  return {
    stdin: {
      write(data: string | Uint8Array): number {
        const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
        for (const line of text.split('\n')) {
          if (!line.trim()) continue;
          onWrite(JSON.parse(line) as Record<string, unknown>, emit);
        }
        return text.length;
      },
    },
    stdout,
    exited: Promise.resolve(0),
    kill() {
      try { controller?.close(); } catch { /* already closed */ }
    },
  };
}

describe('driver-acp', () => {
  test('runs initialize, session/new, streaming session/update, and bridged permission request', async () => {
    const permissionDecisions: string[] = [];
    const driver = new AcpAgentDriver({
      command: ['fake-acp'],
      spawnImpl: () => createFakeAcpProcess((msg, emit) => {
        if (msg['method'] === 'initialize') {
          emit({ jsonrpc: '2.0', id: msg['id'], result: { protocolVersion: 1 } });
        } else if (msg['method'] === 'session/new') {
          emit({ jsonrpc: '2.0', id: msg['id'], result: { sessionId: 'acp-1' } });
        } else if (msg['method'] === 'session/prompt') {
          emit({
            jsonrpc: '2.0',
            id: 99,
            method: 'session/request_permission',
            params: {
              toolCall: { toolCallId: 'tc-1', title: 'Write file' },
              options: [
                { optionId: 'allow_once', kind: 'allow_once' },
                { optionId: 'reject_once', kind: 'reject_once' },
              ],
            },
          });
          emit({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP says hello' } } },
          });
          emit({ jsonrpc: '2.0', id: msg['id'], result: { stopReason: 'end_turn' } });
        } else if (msg['id'] === 99 && msg['result']) {
          const outcome = (msg['result'] as { outcome: { optionId: string } }).outcome;
          permissionDecisions.push(outcome.optionId);
        }
      }),
    });

    const session = await driver.startSession({ sessionId: 's1', cwd: '/tmp' });
    const deltas: string[] = [];
    const res = await session.sendTurn(
      'Hi',
      {
        onDelta: (d) => deltas.push(d),
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
      },
      new AbortController().signal,
    );
    expect(res.content).toBe('ACP says hello');
    expect(deltas).toEqual(['ACP says hello']);
    expect(permissionDecisions).toEqual(['allow_once']);
    await session.stop();
  });
});
