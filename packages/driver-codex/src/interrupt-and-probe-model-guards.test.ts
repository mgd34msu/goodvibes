import { describe, expect, test } from 'bun:test';
import { assertDriverModelCompatible } from '@goodvibes/driver-core';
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

describe('CodexAgentDriver interrupt approval abort, probeModels filtering, and callback isolation', () => {
  test('probeModels filters out non-OpenAI, Bedrock, and colon-prefixed malformed model IDs', async () => {
    const driver = new CodexAgentDriver({
      binaryPath: '/usr/bin/codex',
      spawnImpl: () =>
        createCodexStub((msg, send) => {
          if (msg['method'] === 'initialize') {
            send({ jsonrpc: '2.0', id: msg['id'], result: {} });
          } else if (msg['method'] === 'model/list') {
            send({
              jsonrpc: '2.0',
              id: msg['id'],
              result: {
                data: [
                  { id: 'gpt-5.4', displayName: 'GPT-5.4' },
                  { id: 'openai/o3', displayName: 'o3' },
                  { id: 'anthropic/claude-sonnet-4-6', displayName: 'Claude' },
                  { id: 'anthropic.claude-3-5-sonnet-20241022-v2:0', displayName: 'Bedrock Claude' },
                  { id: 'openrouter:qwen-72b', displayName: 'OpenRouter Qwen' },
                  { id: 'openai:gpt-4o', displayName: 'Colon OpenAI' },
                  { id: 'claude-sonnet-4-6', displayName: 'Bare Claude' },
                ],
              },
            });
          }
        }).proc,
    });

    const models = await driver.probeModels();
    expect(models.map((m) => m.id)).toEqual(['openai/gpt-5.4', 'openai/o3']);
    for (const m of models) {
      expect(() => assertDriverModelCompatible('codex', m.id)).not.toThrow();
    }
  });

  test('direct session.interrupt() immediately aborts in-flight approvals and denies post-interrupt approvals', async () => {
    let stub!: ReturnType<typeof createCodexStub>;
    let interruptSeen!: () => void;
    const waitInterruptSeen = new Promise<void>((r) => {
      interruptSeen = r;
    });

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

    // Wait for turn/start to settle so activeTurnId is populated
    await Promise.resolve();
    await Promise.resolve();

    // Send an in-flight command approval request
    stub.send({
      jsonrpc: '2.0',
      id: 901,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 'thr_1', turnId: 'turn_1', command: 'echo hi' },
    });
    await waitApprovalEntered;

    // Call public session.interrupt() WITHOUT aborting the outer AbortSignal
    await session.interrupt!();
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

    const resp901 = stub.received.find((m) => m['id'] === 901);
    const resp902 = stub.received.find((m) => m['id'] === 902);
    expect((resp901?.['result'] as Record<string, unknown> | undefined)?.['decision']).toBe('decline');
    expect((resp902?.['result'] as Record<string, unknown> | undefined)?.['decision']).toBe('decline');

    await session.stop();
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
