import { describe, expect, test } from 'bun:test';
import { answerCodex } from './codex-stand-in.ts';
import { CodexAgentDriver, type CodexSubprocessLike } from './index.ts';

function createCodexStub(onMessage: (msg: Record<string, unknown>, send: (obj: Record<string, unknown>) => void) => void): {
  readonly proc: CodexSubprocessLike;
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
  const proc: CodexSubprocessLike = {
    stdin: {
      write(data) {
        buf += typeof data === 'string' ? data : new TextDecoder().decode(data);
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          const parsed = JSON.parse(line) as Record<string, unknown>;
          received.push(parsed);
          answerCodex(parsed, send, onMessage);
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

describe('CodexAgentDriver interrupt approval abort, the model list, and callback isolation', () => {
  test('the model list is every page Codex has for the account, and nothing else', async () => {
    const driver = new CodexAgentDriver({
      binaryPath: '/usr/bin/codex',
      spawnImpl: () =>
        createCodexStub((msg, send) => {
          if (msg['method'] === 'initialize') {
            send({ jsonrpc: '2.0', id: msg['id'], result: {} });
          } else if (msg['method'] === 'account/read') {
            send({ jsonrpc: '2.0', id: msg['id'], result: { account: { type: 'apiKey' } } });
          } else if (msg['method'] === 'model/list') {
            const isSecondPage = (msg['params'] as Record<string, unknown>)['cursor'] === 'page-2';
            send({
              jsonrpc: '2.0',
              id: msg['id'],
              result: isSecondPage
                ? { data: [{ id: 'o3', displayName: 'o3' }], nextCursor: null }
                : { data: [{ id: 'gpt-5.4', displayName: 'GPT-5.4' }], nextCursor: 'page-2' },
            });
          }
        }).proc,
    });

    expect((await driver.probeModels()).models.map((m) => m.id)).toEqual(['gpt-5.4', 'o3']);
  });

  test('direct session.interrupt() immediately aborts in-flight approvals and denies post-interrupt approvals', async () => {
    let stub!: ReturnType<typeof createCodexStub>;
    let interruptSeen!: () => void;
    const waitInterruptSeen = new Promise<void>((r) => {
      interruptSeen = r;
    });
    let onTurnStart!: () => void;
    const turnStarted = new Promise<void>((resolve) => { onTurnStart = resolve; });

    const driver = new CodexAgentDriver({
      binaryPath: '/usr/bin/codex',
      spawnImpl: () => {
        stub = createCodexStub((msg, send) => {
          if (msg['method'] === 'initialize') {
            send({ jsonrpc: '2.0', id: msg['id'], result: {} });
          } else if (msg['method'] === 'thread/start') {
            send({ jsonrpc: '2.0', id: msg['id'], result: { thread: { id: 'thr_1' } } });
          } else if (msg['method'] === 'turn/start') {
            send({ jsonrpc: '2.0', id: msg['id'], result: { turn: { id: 'turn_1' } } });
            onTurnStart();
          } else if (msg['method'] === 'turn/interrupt') {
            send({ jsonrpc: '2.0', id: msg['id'], result: {} });
            interruptSeen();
          }
        });
        return stub.proc;
      },
    });

    const session = await driver.startSession({ sessionId: 'codex-int', cwd: '/tmp' });

    let approvalSignalAborted = false;
    let approvalEntered!: () => void;
    const waitApprovalEntered = new Promise<void>((r) => {
      approvalEntered = r;
    });
    let releaseApproval!: () => void;
    const holdApproval = new Promise<void>((r) => {
      releaseApproval = r;
    });
    let secondApprovalCalled = false;

    const turnPromise = session.sendTurn(
      'run something',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async (req, sig) => {
          if (req.callId === 'req-after-interrupt') {
            secondApprovalCalled = true;
            return true;
          }
          sig?.addEventListener('abort', () => {
            approvalSignalAborted = true;
          });
          approvalEntered();
          await holdApproval;
          return true;
        },
      },
      new AbortController().signal,
    );

    await turnStarted;

    // Send an in-flight command approval request
    stub.send({
      jsonrpc: '2.0',
      id: 901,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 'thr_1', turnId: 'turn_1', command: 'echo hi' },
    });
    await waitApprovalEntered;

    // Call public session.interrupt() WITHOUT aborting the outer AbortSignal
    const stopped = session.interrupt!();
    await waitInterruptSeen;
    expect(approvalSignalAborted).toBe(true);

    // Release the hung approval callback returning `true` — post-await fence MUST still decline!
    releaseApproval();
    await Promise.resolve();
    await Promise.resolve();

    // Also send a brand-new approval request during the drain window — MUST decline without invoking onApproval
    stub.send({
      jsonrpc: '2.0',
      id: 902,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'req-after-interrupt', command: 'echo late' },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(secondApprovalCalled).toBe(false);

    // Complete the interrupted turn cleanly
    stub.send({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'interrupted' } },
    });
    const res = await turnPromise;
    expect(res.cancelled).toBe(true);
    await stopped;

    const resp901 = stub.received.find((m) => m['id'] === 901);
    const resp902 = stub.received.find((m) => m['id'] === 902);
    expect((resp901?.['result'] as Record<string, unknown> | undefined)?.['decision']).toBe('decline');
    expect((resp902?.['result'] as Record<string, unknown> | undefined)?.['decision']).toBe('decline');

    await session.stop();
  });

  test('a stopped reply ends when Codex has ended it, and a second press ends Codex', async () => {
    const callbacks = { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true };
    let stub!: ReturnType<typeof createCodexStub>;
    let turns = 0;
    let interrupts = 0;
    let onInterrupt = (): void => {};
    let onTurnStart = (): void => {};
    const driver = new CodexAgentDriver({
      binaryPath: '/usr/bin/codex',
      spawnImpl: () => {
        stub = createCodexStub(({ id, method, params }, send) => {
          if (method === 'initialize') send({ id, result: {} });
          else if (method === 'thread/start') send({ id, result: { thread: { id: 'thr_1' } } });
          else if (method === 'turn/start') {
            turns += 1;
            // The first one is stopped before Codex has given it an id.
            if (turns > 1) send({ id, result: { turn: { id: `turn_${turns}` } } });
            onTurnStart();
          } else if (method === 'turn/interrupt') {
            interrupts += 1;
            expect((params as Record<string, unknown>)['turnId']).toBe(`turn_${turns}`);
            if (interrupts === 1) send({ id, error: { code: -32600, message: 'no active turn to interrupt' } });
            else {
              send({ id, result: {} });
              onInterrupt();
            }
          }
        });
        return stub.proc;
      },
    });
    const session = await driver.startSession({ sessionId: 'codex-stop', cwd: '/tmp', maxTurns: 1 });

    let isSettled = false;
    const taken = new Promise<void>((resolve) => { onInterrupt = resolve; });
    const press = new AbortController();
    const begun = new Promise<void>((resolve) => { onTurnStart = resolve; });
    const first = session.sendTurn('one', callbacks, press.signal).finally(() => { isSettled = true; });
    await begun;
    press.abort();
    const started = stub.received.find(({ method }) => method === 'turn/start');
    stub.send({ id: started?.['id'], result: { turn: { id: 'turn_1' } } });
    await taken;
    expect(isSettled).toBe(false);
    stub.send({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'interrupted' } } });
    expect((await first).cancelled).toBe(true);
    expect(session.isAlive?.()).toBe(true);

    const takenAgain = new Promise<void>((resolve) => { onInterrupt = resolve; });
    // A stopped reply does not count toward maxTurns.
    const begunAgain = new Promise<void>((resolve) => { onTurnStart = resolve; });
    const second = session.sendTurn('two', callbacks, new AbortController().signal);
    await begunAgain;
    const stopped = session.interrupt!();
    await takenAgain;
    await session.interrupt!({ isForced: true });
    await stopped;
    expect((await second).cancelled).toBe(true);
    expect(session.isAlive?.()).toBe(false);
  });

  test('throwing observer callbacks do not kill the Codex app-server transport loop', async () => {
    let stub!: ReturnType<typeof createCodexStub>;
    const driver = new CodexAgentDriver({
      binaryPath: '/usr/bin/codex',
      spawnImpl: () => {
        stub = createCodexStub((msg, send) => {
          if (msg['method'] === 'initialize') {
            send({ jsonrpc: '2.0', id: msg['id'], result: {} });
          } else if (msg['method'] === 'thread/start') {
            send({ jsonrpc: '2.0', id: msg['id'], result: { thread: { id: 'thr_cb' } } });
          } else if (msg['method'] === 'turn/start') {
            send({ jsonrpc: '2.0', id: msg['id'], result: { turn: { id: 'turn_cb' } } });
            send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: 'thr_cb', turnId: 'turn_cb', delta: 'ok' } });
            send({ jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params: { threadId: 'thr_cb', turnId: 'turn_cb', usage: { inputTokens: 4, outputTokens: 2 } } });
            send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr_cb', turn: { id: 'turn_cb', status: 'completed' } } });
          }
        });
        return stub.proc;
      },
    });

    const session = await driver.startSession({ sessionId: 'codex-cb', cwd: '/tmp' });
    const res = await session.sendTurn(
      'hi',
      {
        onDelta: () => { throw new Error('delta throw'); },
        onToolCall: () => { throw new Error('tool throw'); },
        onToolResult: () => { throw new Error('result throw'); },
        onUsage: () => { throw new Error('usage throw'); },
        onApproval: async () => true,
      },
      new AbortController().signal,
    );
    expect(res.content).toBe('ok');
    expect(res.usage?.inputTokens).toBe(4);
    await session.stop();
  });
});
