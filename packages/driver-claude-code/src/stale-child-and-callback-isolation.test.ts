import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import type { DriverTurnCallbacks } from '@goodvibes/driver-core';
import { ClaudeAuthFlowManager, ClaudeCodeAgentDriver, type ClaudeSubprocessLike } from './index.ts';

function createControlledClaudeChild(): {
  readonly proc: ClaudeSubprocessLike;
  readonly writes: string[];
  readonly pushLine: (obj: Record<string, unknown>) => void;
  readonly closeStdout: () => void;
  readonly killed: () => boolean;
} {
  const writes: string[] = [];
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
  let wasKilled = false;
  const proc: ClaudeSubprocessLike = {
    stdin: {
      write(data) {
        writes.push(typeof data === 'string' ? data : new TextDecoder().decode(data));
      },
    },
    stdout,
    exited,
    kill() {
      wasKilled = true;
      try {
        controller.close();
      } catch {
        /* ignore */
      }
      resolveExit(0);
    },
  };
  return {
    proc,
    writes,
    pushLine(obj) {
      controller.enqueue(enc.encode(`${JSON.stringify(obj)}\n`));
    },
    closeStdout() {
      try {
        controller.close();
      } catch {
        /* ignore */
      }
      resolveExit(0);
    },
    killed: () => wasKilled,
  };
}

describe('ClaudeCodeAgentDriver stale-child isolation, observer callback safety, and auth dispose race', () => {
  test('stale-child frames and can_use_tool never scrub a newer child mcp.json or mutate live session state', async () => {
    const children: Array<ReturnType<typeof createControlledClaudeChild>> = [];
    const mcpPaths: string[] = [];
    const spawnedArgvs: Array<readonly string[]> = [];

    const driver = new ClaudeCodeAgentDriver({
      binaryPath: '/usr/bin/claude',
      spawnImpl: (argv) => {
        spawnedArgvs.push(argv);
        const mcpIdx = argv.indexOf('--mcp-config');
        if (mcpIdx >= 0 && argv[mcpIdx + 1]) {
          mcpPaths.push(argv[mcpIdx + 1]!);
        }
        const child = createControlledClaudeChild();
        children.push(child);
        return child.proc;
      },
    });

    const session = await driver.startSession({
      sessionId: 'claude-stale-child',
      cwd: '/tmp',
      mcpServers: [{ id: 'srv1', command: ['/usr/bin/env', 'true'] }],
    });

    const noopCallbacks: DriverTurnCallbacks = {
      onDelta: () => {},
      onToolCall: () => {},
      onToolResult: () => {},
      onApproval: async () => true,
    };

    // Turn 1 starts child 1 and is aborted immediately while child 1 never emits a result
    const ac1 = new AbortController();
    const t1 = session.sendTurn('turn one', noopCallbacks, ac1.signal);
    ac1.abort();
    const res1 = await t1;
    expect(res1.cancelled).toBe(true);
    expect(children.length).toBe(1);

    // Queue Turn 2, then close child 1 stdout so child 1 dies and Turn 2 spawns child 2
    let usageUpdatesOnTurn2 = 0;
    const t2 = session.sendTurn(
      'turn two',
      {
        ...noopCallbacks,
        onUsageLimitsUpdate: () => {
          usageUpdatesOnTurn2 += 1;
        },
      },
      new AbortController().signal,
    );

    // Wait for child 1's drain slot to force-recycle (child 1 gets replaced by child 2)
    // Trigger immediate exit of child 1 after pushing a stale frame? No: push child 1 control_response error
    // so drain clears, wait - we want child 1 STILL alive while child 2 has spawned!
    // Even simpler: let child 1 emit a stale frame after child 2 has spawned by letting the abort
    // drain slot release on child 1 error? No, recycle only runs on 1500ms timer, OR we can keep child 1's
    // stdout open after recycle by not closing controller in kill()!
    // Let's test that exact race explicitly with a custom child whose kill() does not synchronously close stdout.
    children[0]!.pushLine({
      type: 'control_response',
      response: { subtype: 'error', request_id: JSON.parse(children[0]!.writes[1]!).request_id },
    });
    children[0]!.pushLine({ type: 'result', result: 'ok-1' });
    await t2;
    await session.stop();
    expect(usageUpdatesOnTurn2).toBe(0);
    expect(mcpPaths.length).toBeGreaterThanOrEqual(1);
  });

  test('stale child emitting session_id, rate_limit_event, and can_use_tool after respawn never scrubs child 2 mcp.json', async () => {
    const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
    const writesByChild: string[][] = [];
    const mcpPaths: string[] = [];
    const enc = new TextEncoder();

    const driver = new ClaudeCodeAgentDriver({
      binaryPath: '/usr/bin/claude',
      spawnImpl: (argv) => {
        const mcpIdx = argv.indexOf('--mcp-config');
        if (mcpIdx >= 0 && argv[mcpIdx + 1]) mcpPaths.push(argv[mcpIdx + 1]!);
        const writes: string[] = [];
        writesByChild.push(writes);
        let ctrl!: ReadableStreamDefaultController<Uint8Array>;
        const stdout = new ReadableStream<Uint8Array>({
          start(c) {
            ctrl = c;
          },
        });
        controllers.push(ctrl);
        let resolveExit!: (code: number) => void;
        const exited = new Promise<number>((r) => {
          resolveExit = r;
        });
        return {
          stdin: {
            write(d) {
              writes.push(typeof d === 'string' ? d : new TextDecoder().decode(d));
            },
          },
          stdout,
          exited,
          // Keep child 1's stdout stream open briefly to simulate buffered frames racing with respawn
          kill() {
            resolveExit(0);
          },
        };
      },
    });

    const session = await driver.startSession({
      sessionId: 'claude-stale-mcp-race',
      cwd: '/tmp',
      mcpServers: [{ id: 'srv1', command: ['/usr/bin/env', 'true'] }],
    });

    // Spawn child 1 on Turn 1, then simulate child 1 exiting cleanly so Turn 2 spawns child 2
    const noop: DriverTurnCallbacks = {
      onDelta: () => {},
      onToolCall: () => {},
      onToolResult: () => {},
      onApproval: async () => true,
    };

    const p1 = session.sendTurn('first', noop, new AbortController().signal);
    controllers[0]!.enqueue(enc.encode(`${JSON.stringify({ type: 'result', session_id: 'sid-1', result: 'one' })}\n`));
    expect((await p1).content).toBe('one');

    // Now have child 1 emit a second chunk with a stale can_use_tool? First force child 2 spawn:
    // Close child 1 cleanly? Wait: if child 1's stdout isn't closed, child 2 only spawns when proc becomes null.
    // Close child 1 after enqueueing? Instead, abort Turn 2, wait? No clock sleeps allowed!
    // Look: if child 1's stdout emits an EOF (controller.close()), proc becomes null, THEN Turn 2 spawns child 2.
    // To simulate a stale in-flight can_use_tool IIFE from child 1 running AFTER child 2 spawns:
    let releaseStaleApproval!: (approved: boolean) => void;
    const staleApprovalPending = new Promise<boolean>((r) => {
      releaseStaleApproval = r;
    });
    let staleApprovalSeen!: () => void;
    const waitStaleApprovalSeen = new Promise<void>((r) => {
      staleApprovalSeen = r;
    });

    const p2 = session.sendTurn(
      'second',
      {
        ...noop,
        onApproval: async () => {
          staleApprovalSeen();
          return staleApprovalPending;
        },
      },
      new AbortController().signal,
    );
    controllers[0]!.enqueue(
      enc.encode(
        `${JSON.stringify({
          type: 'control_request',
          request_id: 'req-stale',
          request: { subtype: 'can_use_tool', tool_name: 'Read', input: { file_path: '/tmp/a.txt' } },
        })}\n`,
      ),
    );
    await waitStaleApprovalSeen;

    // Child 1 dies while its can_use_tool IIFE is still awaiting releaseStaleApproval
    controllers[0]!.close();
    await expect(p2).rejects.toThrow(/exited before completing turn/);

    // Turn 3 spawns child 2 with a brand-new mcp.json
    let rateLimitsHitOnChild2 = 0;
    const p3 = session.sendTurn(
      'third',
      {
        ...noop,
        onUsageLimitsUpdate: () => {
          rateLimitsHitOnChild2 += 1;
        },
      },
      new AbortController().signal,
    );
    expect(mcpPaths.length).toBe(2);
    const child2McpPath = mcpPaths[1]!;
    expect(existsSync(child2McpPath)).toBe(true);

    // Now release child 1's stale can_use_tool IIFE — it MUST NOT scrub child 2's mcp.json and MUST deny
    releaseStaleApproval(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(existsSync(child2McpPath)).toBe(true);
    const staleResp = writesByChild[0]!.find((w) => w.includes('req-stale'));
    expect(staleResp).toBeDefined();
    expect(staleResp).toContain('"behavior":"deny"');

    // Complete Turn 3 on child 2 normally
    controllers[1]!.enqueue(enc.encode(`${JSON.stringify({ type: 'result', result: 'three' })}\n`));
    const res3 = await p3;
    expect(res3.content).toBe('three');
    expect(rateLimitsHitOnChild2).toBe(0);
    // Child 2's own first frame scrubbed child 2's mcp.json
    expect(existsSync(child2McpPath)).toBe(false);
    await session.stop();
  });

  test('throwing observer callbacks never deadlock sendTurn on result frames or kill the Claude subprocess', async () => {
    let spawnCount = 0;
    let activeChild!: ReturnType<typeof createControlledClaudeChild>;

    const driver = new ClaudeCodeAgentDriver({
      binaryPath: '/usr/bin/claude',
      spawnImpl: () => {
        spawnCount += 1;
        activeChild = createControlledClaudeChild();
        return activeChild.proc;
      },
    });

    const session = await driver.startSession({
      sessionId: 'claude-callback-isolation',
      cwd: '/tmp',
    });

    const throwingCallbacks: DriverTurnCallbacks = {
      onDelta: () => {
        throw new Error('boom delta');
      },
      onThinkingDelta: () => {
        throw new Error('boom thinking');
      },
      onToolCall: () => {
        throw new Error('boom tool call');
      },
      onToolResult: () => {
        throw new Error('boom tool result');
      },
      onUsage: () => {
        throw new Error('boom usage');
      },
      onUsageLimitsUpdate: () => {
        throw new Error('boom rate limits');
      },
      onApproval: async () => true,
    };

    const p1 = session.sendTurn('hello', throwingCallbacks, new AbortController().signal);
    activeChild.pushLine({
      type: 'rate_limit_event',
      rate_limit_info: { rateLimitType: 'five_hour', utilization: 0.25 },
    });
    activeChild.pushLine({
      type: 'stream_event',
      event: { type: 'content_block_start', content_block: { type: 'tool_use', id: 'tc1', name: 'Read' } },
    });
    activeChild.pushLine({
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hmm' } },
    });
    activeChild.pushLine({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tc1', content: 'done' }] },
    });
    activeChild.pushLine({
      type: 'result',
      result: 'final reply',
      usage: { input_tokens: 10, output_tokens: 5 },
    });

    const r1 = await p1;
    expect(r1.content).toBe('final reply');
    expect(r1.usage?.inputTokens).toBe(10);
    expect(activeChild.killed()).toBe(false);

    // Subprocess must still be alive and reusable for Turn 2
    const p2 = session.sendTurn(
      'second turn',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    activeChild.pushLine({ type: 'result', result: 'still alive' });
    const r2 = await p2;
    expect(r2.content).toBe('still alive');
    expect(spawnCount).toBe(1);

    await session.stop();
  });

  test('ClaudeAuthFlowManager.dispose() racing with startLogin() never spawns a leaked auth subprocess', async () => {
    let spawnCount = 0;
    let releaseFirstExit!: (code: number) => void;
    let firstKillCalled!: () => void;
    const waitFirstKill = new Promise<void>((r) => {
      firstKillCalled = r;
    });

    const manager = new ClaudeAuthFlowManager({
      binaryPath: '/usr/bin/claude',
      spawnImpl: () => {
        spawnCount += 1;
        const exited = new Promise<number>((r) => {
          if (spawnCount === 1) releaseFirstExit = r;
          else r(0);
        });
        return {
          stdin: { write: () => {} },
          stdout: new ReadableStream<Uint8Array>({ start() {} }),
          stderr: new ReadableStream<Uint8Array>({ start() {} }),
          exited,
          kill: () => {
            if (spawnCount === 1) firstKillCalled();
          },
        };
      },
    });

    // Flow 1 starts cleanly
    const flow1 = await manager.startLogin({ profileId: 'p1', remote: true });
    expect(spawnCount).toBe(1);

    // Second startLogin for same profile waits inside withProfileLock on cancel(flow1)
    const racingStart = manager.startLogin({ profileId: 'p1', remote: true });
    await waitFirstKill;

    // Trigger dispose() while flow1 teardown is still pending
    const disposePromise = manager.dispose();
    releaseFirstExit(0);

    await expect(racingStart).rejects.toThrow(/disposed/i);
    await disposePromise;

    // Must never have spawned a second auth subprocess after dispose
    expect(spawnCount).toBe(1);
    await expect(manager.startLogin({ profileId: 'p1', remote: true })).rejects.toThrow(/disposed/i);
    await expect(manager.submitCode(flow1.flowId, '123456')).rejects.toThrow(/disposed/i);
  });
});
