import { describe, expect, test } from 'bun:test';
import type { DriverApprovalRequest } from '@goodvibes/driver-core';
import type { MuseSubprocessLike } from './index.ts';
import { StrictMuseDriver as MuseAgentDriver } from './strict-stand-in.ts';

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

describe('driver-muse steer active-turn guard and strict shell tool classification', () => {
  test('steer() rejects when idle and succeeds during an active turn; MCP shell-named tools classify as write', async () => {
    const seenApprovals: DriverApprovalRequest[] = [];
    let steerSent = false;
    let completeTurn!: () => void;
    let turnActive!: () => void;
    const turnActivePromise = new Promise<void>((r) => { turnActive = r; });

    const driver = new MuseAgentDriver({
      spawnImpl: () => fakeMuseProcess((msg, emit) => {
        if (msg['method'] === 'initialize') {
          emit({ jsonrpc: '2.0', id: msg['id'], result: { serverInfo: { name: 'muse' } } });
        } else if (msg['method'] === 'session/start') {
          emit({ jsonrpc: '2.0', id: msg['id'], result: { sessionId: 'm-steer' } });
        } else if (msg['method'] === 'turn/start') {
          emit({ jsonrpc: '2.0', id: msg['id'], result: { turnId: 'mt-1' } });
          emit({
            jsonrpc: '2.0',
            method: 'approval/requested',
            params: {
              approvalId: 'ap-mcp-shell',
              toolName: 'mcp__ops__write_shell_script',
              command: 'ls',
              availableChoices: [{ choiceId: 'c-deny', decision: 'denied' }],
            },
          });
          completeTurn = () => {
            emit({ jsonrpc: '2.0', method: 'item/delta', params: { turnId: 'mt-1', delta: 'ok' } });
            emit({ jsonrpc: '2.0', method: 'turn/completed', params: { turnId: 'mt-1', status: 'completed' } });
          };
        } else if (msg['method'] === 'turn/steer') {
          steerSent = true;
          emit({ jsonrpc: '2.0', id: msg['id'], result: {} });
        }
      }),
    });

    const session = await driver.startSession({ sessionId: 's-muse-steer', cwd: '/tmp/ws', model: 'meta/llama-4-maverick' });
    await expect(session.steer!('steer while idle')).rejects.toThrow(/no active turn in flight/i);

    const turnPromise = session.sendTurn(
      'run',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async (req) => {
          seenApprovals.push(req);
          turnActive();
          return false;
        },
      },
      new AbortController().signal,
    );
    await turnActivePromise;
    await session.steer!('steer mid-turn');
    expect(steerSent).toBe(true);

    completeTurn();
    await turnPromise;
    expect(seenApprovals.find((a) => a.callId === 'ap-mcp-shell')?.riskClass).toBe('write');
    await expect(session.steer!('steer after turn')).rejects.toThrow(/no active turn in flight/i);
    await session.stop();
  });
});
