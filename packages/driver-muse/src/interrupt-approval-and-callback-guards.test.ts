import { describe, expect, test } from 'bun:test';
import type { MuseSubprocessLike } from './index.ts';
import { StrictMuseDriver as MuseAgentDriver } from './strict-stand-in.ts';

function createMuseStub(onMessage: (msg: Record<string, unknown>, send: (obj: Record<string, unknown>) => void) => void): {
  readonly proc: MuseSubprocessLike;
  readonly send: (obj: Record<string, unknown>) => void;
  readonly received: Array<Record<string, unknown>>;
} {
  const received: Array<Record<string, unknown>> = [];
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const enc = new TextEncoder();
  const stdout = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  let resolveExit!: (code: number) => void;
  const exited = new Promise<number>((r) => {
    resolveExit = r;
  });
  const send = (obj: Record<string, unknown>): void => {
    controller.enqueue(enc.encode(`${JSON.stringify(obj)}\n`));
  };
  let buf = '';
  const proc: MuseSubprocessLike = {
    stdin: {
      write(data) {
        buf += typeof data === 'string' ? data : new TextDecoder().decode(data);
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          const parsed = JSON.parse(line) as Record<string, unknown>;
          received.push(parsed);
          onMessage(parsed, send);
        }
      },
    },
    stdout,
    exited,
    kill() {
      try {
        controller.close();
      } catch {
        /* ignore */
      }
      resolveExit(0);
    },
  };
  return { proc, send, received };
}

describe('MuseAgentDriver interrupt approval abort and callback isolation', () => {
  test('direct session.interrupt() aborts in-flight approvals and denies post-interrupt approval/requested notifications', async () => {
    let stub!: ReturnType<typeof createMuseStub>;
    const decisions: Array<{ approvalId: string; choiceId: string }> = [];
    const availableChoices = [
      { choiceId: 'c-allow', decision: 'approved' },
      { choiceId: 'c-deny', decision: 'denied' },
    ];
    let decideCount = 0;
    let resolveBothDecided!: () => void;
    const waitBothDecided = new Promise<void>((r) => {
      resolveBothDecided = r;
    });

    const driver = new MuseAgentDriver({
      binaryPath: '/usr/bin/muse',
      spawnImpl: () => {
        stub = createMuseStub((msg, send) => {
          if (msg['method'] === 'initialize') {
            send({ jsonrpc: '2.0', id: msg['id'], result: { protocolVersion: '1.0' } });
          } else if (msg['method'] === 'session/start') {
            send({ jsonrpc: '2.0', id: msg['id'], result: { sessionId: 'ms_1' } });
          } else if (msg['method'] === 'turn/start') {
            send({ jsonrpc: '2.0', id: msg['id'], result: { turnId: 'mt_1' } });
          } else if (msg['method'] === 'turn/interrupt') {
            send({ jsonrpc: '2.0', id: msg['id'], result: {} });
          } else if (msg['method'] === 'approval/decide') {
            const p = msg['params'] as Record<string, unknown>;
            decisions.push({
              approvalId: String(p['approvalId'] ?? ''),
              choiceId: String(p['choiceId'] ?? ''),
            });
            send({ jsonrpc: '2.0', id: msg['id'], result: {} });
            decideCount += 1;
            if (decideCount >= 2) resolveBothDecided();
          }
        });
        return stub.proc;
      },
    });

    const session = await driver.startSession({ sessionId: 'muse-int', cwd: '/tmp' });

    let firstSignalAborted = false;
    let lateApprovalInvoked = false;
    let firstEntered!: () => void;
    const waitFirstEntered = new Promise<void>((r) => {
      firstEntered = r;
    });
    let releaseFirst!: () => void;
    const holdFirst = new Promise<void>((r) => {
      releaseFirst = r;
    });

    const turnPromise = session.sendTurn(
      'run tool',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async (req, sig) => {
          if (req.callId === 'appr-late') {
            lateApprovalInvoked = true;
            return true;
          }
          sig?.addEventListener('abort', () => {
            firstSignalAborted = true;
          });
          firstEntered();
          await holdFirst;
          return true;
        },
      },
      new AbortController().signal,
    );

    await Promise.resolve();
    await Promise.resolve();

    // Send first approval while turn is active
    stub.send({
      jsonrpc: '2.0',
      method: 'approval/requested',
      params: { sessionId: 'ms_1', turnId: 'mt_1', approvalId: 'appr-1', toolName: 'bash', command: 'echo 1', availableChoices },
    });
    await waitFirstEntered;

    // Call direct session.interrupt() without aborting outer signal
    await session.interrupt!();
    expect(firstSignalAborted).toBe(true);
    releaseFirst();

    // Send a new approval/requested during the interrupt drain window
    stub.send({
      jsonrpc: '2.0',
      method: 'approval/requested',
      params: { sessionId: 'ms_1', turnId: 'mt_1', approvalId: 'appr-late', toolName: 'bash', command: 'echo 2', availableChoices },
    });

    await waitBothDecided;
    expect(lateApprovalInvoked).toBe(false);
    expect(decisions).toEqual(
      expect.arrayContaining([
        { approvalId: 'appr-1', choiceId: 'c-deny' },
        { approvalId: 'appr-late', choiceId: 'c-deny' },
      ]),
    );

    stub.send({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { sessionId: 'ms_1', turnId: 'mt_1', status: 'interrupted' },
    });
    const res = await turnPromise;
    expect(res.cancelled).toBe(true);
    await session.stop();
  });

  test('throwing observer callbacks do not break MuseAgentDriver turn resolution', async () => {
    let stub!: ReturnType<typeof createMuseStub>;
    const driver = new MuseAgentDriver({
      binaryPath: '/usr/bin/muse',
      spawnImpl: () => {
        stub = createMuseStub((msg, send) => {
          if (msg['method'] === 'initialize') {
            send({ jsonrpc: '2.0', id: msg['id'], result: { protocolVersion: '1.0' } });
          } else if (msg['method'] === 'session/start') {
            send({ jsonrpc: '2.0', id: msg['id'], result: { sessionId: 'ms_cb' } });
          } else if (msg['method'] === 'turn/start') {
            send({ jsonrpc: '2.0', id: msg['id'], result: { turnId: 'mt_cb' } });
            send({ jsonrpc: '2.0', method: 'item/delta', params: { sessionId: 'ms_cb', turnId: 'mt_cb', delta: 'muse-ok' } });
            send({ jsonrpc: '2.0', method: 'session/tokenUsage', params: { sessionId: 'ms_cb', turnId: 'mt_cb', usage: { inputTokens: 7, outputTokens: 3 } } });
            send({ jsonrpc: '2.0', method: 'turn/completed', params: { sessionId: 'ms_cb', turnId: 'mt_cb', status: 'completed' } });
          }
        });
        return stub.proc;
      },
    });

    const session = await driver.startSession({ sessionId: 'muse-cb', cwd: '/tmp' });
    const res = await session.sendTurn(
      'hello',
      {
        onDelta: () => { throw new Error('delta boom'); },
        onThinkingDelta: () => { throw new Error('thinking boom'); },
        onToolCall: () => { throw new Error('tool boom'); },
        onToolResult: () => { throw new Error('result boom'); },
        onUsage: () => { throw new Error('usage boom'); },
        onApproval: async () => true,
      },
      new AbortController().signal,
    );
    expect(res.content).toBe('muse-ok');
    expect(res.usage?.inputTokens).toBe(7);
    await session.stop();
  });
});
