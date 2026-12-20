import { describe, expect, test } from 'bun:test';
import { CodexAgentDriver } from './index.ts';

describe('Codex turn isolation, hard-cancel timer buckets & cancelled maxTurns accounting', () => {
  test('stale untagged approvals and notifications from an unsettled aborted Turn 1 are blocked even after Turn 2 gets activeTurnId', async () => {
    const rpcReplies = new Map<number, Record<string, unknown>>();
    let turnStartCount = 0;
    let emitFn!: (obj: unknown) => void;
    let turn2Started!: () => void;
    const turn2StartedPromise = new Promise<void>((r) => { turn2Started = r; });

    const driver = new CodexAgentDriver({
      binaryPath: 'fake-codex',
      spawnImpl: () => {
        let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
        const enc = new TextEncoder();
        emitFn = (obj: unknown): void => {
          ctrl?.enqueue(enc.encode(`${JSON.stringify(obj)}\n`));
        };
        const stdout = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
        let buf = '';
        return {
          stdin: {
            write(chunk: string | Uint8Array): number {
              const text = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
              buf += text;
              for (;;) {
                const nl = buf.indexOf('\n');
                if (nl === -1) break;
                const line = buf.slice(0, nl).trim();
                buf = buf.slice(nl + 1);
                if (!line) continue;
                const msg = JSON.parse(line) as Record<string, unknown>;
                if (typeof msg['id'] === 'number' && !msg['method']) {
                  rpcReplies.set(msg['id'], (msg['result'] ?? {}) as Record<string, unknown>);
                  continue;
                }
                if (msg['method'] === 'initialize') {
                  emitFn({ jsonrpc: '2.0', id: msg['id'], result: {} });
                } else if (msg['method'] === 'thread/start') {
                  emitFn({ jsonrpc: '2.0', id: msg['id'], result: { thread: { id: 'th-1' } } });
                } else if (msg['method'] === 'turn/start') {
                  turnStartCount += 1;
                  if (turnStartCount === 1) {
                    // Leave Turn 1's turn/start unsettled while Turn 1 aborts!
                  } else if (turnStartCount === 2) {
                    emitFn({ jsonrpc: '2.0', id: msg['id'], result: { turn: { id: 'turn-2' } } });
                    turn2Started();
                  }
                } else if (msg['method'] === 'turn/interrupt') {
                  emitFn({ jsonrpc: '2.0', id: msg['id'], result: {} });
                }
              }
              return text.length;
            },
          },
          stdout,
          exited: Promise.resolve(0),
          kill() { try { ctrl?.close(); } catch { /* closed */ } },
        };
      },
    });

    const session = await driver.startSession({ sessionId: 's-codex-iso', cwd: '/tmp' });
    const ac1 = new AbortController();
    const p1 = session.sendTurn(
      'turn 1',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      ac1.signal,
    );
    ac1.abort();
    const r1 = await p1;
    expect(r1.cancelled).toBe(true);

    // Start Turn 2 and wait until Turn 2 receives activeTurnId = 'turn-2'
    const turn2Deltas: string[] = [];
    let turn2Approvals = 0;
    const p2 = session.sendTurn(
      'turn 2',
      {
        onDelta: (d) => turn2Deltas.push(d),
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => {
          turn2Approvals += 1;
          return true;
        },
      },
      new AbortController().signal,
    );
    await turn2StartedPromise;

    // Now emit an UNTAGGED approval request and UNTAGGED delta/turn-completed from unsettled Turn 1
    emitFn({
      jsonrpc: '2.0',
      id: 901,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 'th-1', command: 'echo stale-turn-1' },
    });
    emitFn({
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: { threadId: 'th-1', delta: 'STALE_TURN_1_BLEED' },
    });
    emitFn({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId: 'th-1', status: 'completed' },
    });

    // Tagged delta & completion for Turn 2 MUST succeed without bleeding or approving Turn 1
    emitFn({
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: { threadId: 'th-1', turnId: 'turn-2', delta: 'CLEAN_TURN_2' },
    });
    emitFn({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId: 'th-1', turn: { id: 'turn-2', status: 'completed' } },
    });

    const r2 = await p2;
    expect(r2.content).toBe('CLEAN_TURN_2');
    expect(turn2Deltas).toEqual(['CLEAN_TURN_2']);
    expect(turn2Approvals).toBe(0);
    expect(rpcReplies.get(901)).toEqual({ decision: 'decline' });
    await session.stop();
  });

  test('pending-start and settled-untagged hard-cancel timers use separate buckets so untagged turn/completed never orphans a live timer', async () => {
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const armedFiveSecTimers: ReturnType<typeof setTimeout>[] = [];
    const clearedTimers = new Set<ReturnType<typeof setTimeout>>();

    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      const handle = origSetTimeout(...args);
      if (args[1] === 5_000) armedFiveSecTimers.push(handle);
      return handle;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
      if (handle !== undefined) clearedTimers.add(handle);
      origClearTimeout(handle);
    }) as typeof clearTimeout;

    try {
      let emitFn!: (obj: unknown) => void;
      let turn1RpcId: number | undefined;
      let turn2Settled!: () => void;
      const turn2SettledPromise = new Promise<void>((r) => { turn2Settled = r; });
      let turnCount = 0;

      const driver = new CodexAgentDriver({
        binaryPath: 'fake-codex',
        spawnImpl: () => {
          let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
          const enc = new TextEncoder();
          emitFn = (obj: unknown): void => { ctrl?.enqueue(enc.encode(`${JSON.stringify(obj)}\n`)); };
          const stdout = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
          let buf = '';
          return {
            stdin: {
              write(chunk: string | Uint8Array): number {
                const text = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
                buf += text;
                for (;;) {
                  const nl = buf.indexOf('\n');
                  if (nl === -1) break;
                  const line = buf.slice(0, nl).trim();
                  buf = buf.slice(nl + 1);
                  if (!line) continue;
                  const msg = JSON.parse(line) as Record<string, unknown>;
                  if (msg['method'] === 'initialize') emitFn({ jsonrpc: '2.0', id: msg['id'], result: {} });
                  else if (msg['method'] === 'thread/start') emitFn({ jsonrpc: '2.0', id: msg['id'], result: { thread: { id: 'th-t' } } });
                  else if (msg['method'] === 'turn/start') {
                    turnCount += 1;
                    if (turnCount === 1) {
                      turn1RpcId = msg['id'] as number; // stays pending while Turn 1 aborts
                    } else if (turnCount === 2) {
                      // Turn 2 settles WITHOUT a turnId!
                      emitFn({ jsonrpc: '2.0', id: msg['id'], result: {} });
                      turn2Settled();
                    } else if (turnCount === 3) {
                      emitFn({ jsonrpc: '2.0', id: msg['id'], result: { turn: { id: 'turn-3' } } });
                      emitFn({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'th-t', turn: { id: 'turn-3', status: 'completed' } } });
                    }
                  } else if (msg['method'] === 'turn/interrupt') {
                    emitFn({ jsonrpc: '2.0', id: msg['id'], result: {} });
                  }
                }
                return text.length;
              },
            },
            stdout,
            exited: Promise.resolve(0),
            kill() { try { ctrl?.close(); } catch { /* closed */ } },
          };
        },
      });

      const session = await driver.startSession({ sessionId: 's-codex-timers', cwd: '/tmp' });

      // Turn 1 aborts while turn/start is pending -> arms timer1 in pendingStartHardCancelTimers
      const ac1 = new AbortController();
      const p1 = session.sendTurn('t1', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, ac1.signal);
      ac1.abort();
      await p1;
      expect(armedFiveSecTimers).toHaveLength(1);
      const timer1 = armedFiveSecTimers[0]!;

      // Turn 2's turn/start settles without turnId, then aborts -> arms timer2 in untrackedHardCancelTimers
      const ac2 = new AbortController();
      const p2 = session.sendTurn('t2', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, ac2.signal);
      await turn2SettledPromise;
      ac2.abort();
      await p2;
      expect(armedFiveSecTimers).toHaveLength(2);
      const timer2 = armedFiveSecTimers[1]!;

      // Turn 2's untagged turn/completed MUST clear timer2 (NOT timer1!)
      emitFn({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'th-t', status: 'interrupted' } });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(clearedTimers.has(timer2)).toBe(true);
      expect(clearedTimers.has(timer1)).toBe(false);

      // Now Turn 1's turn/start rejects -> MUST clear timer1, leaving ZERO orphaned timers!
      emitFn({ jsonrpc: '2.0', id: turn1RpcId, error: { code: -32000, message: 'cancelled' } });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(clearedTimers.has(timer1)).toBe(true);

      // Turn 3 runs cleanly
      const r3 = await session.sendTurn('t3', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
      expect(r3.cancelled).toBe(false);
      await session.stop();
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  test('cancelled Codex turn does not count toward maxTurns', async () => {
    let turnCount = 0;
    const driver = new CodexAgentDriver({
      binaryPath: 'fake-codex',
      spawnImpl: () => {
        let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
        const enc = new TextEncoder();
        const emit = (obj: unknown): void => { ctrl?.enqueue(enc.encode(`${JSON.stringify(obj)}\n`)); };
        const stdout = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
        let buf = '';
        return {
          stdin: {
            write(chunk: string | Uint8Array): number {
              const text = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
              buf += text;
              for (;;) {
                const nl = buf.indexOf('\n');
                if (nl === -1) break;
                const line = buf.slice(0, nl).trim();
                buf = buf.slice(nl + 1);
                if (!line) continue;
                const msg = JSON.parse(line) as Record<string, unknown>;
                if (msg['method'] === 'initialize') emit({ jsonrpc: '2.0', id: msg['id'], result: {} });
                else if (msg['method'] === 'thread/start') emit({ jsonrpc: '2.0', id: msg['id'], result: { thread: { id: 'th-m' } } });
                else if (msg['method'] === 'turn/start') {
                  turnCount += 1;
                  const tid = `t-${turnCount}`;
                  emit({ jsonrpc: '2.0', id: msg['id'], result: { turn: { id: tid } } });
                  emit({
                    jsonrpc: '2.0',
                    method: 'turn/completed',
                    params: { threadId: 'th-m', turn: { id: tid, status: turnCount === 1 ? 'interrupted' : 'completed' } },
                  });
                }
              }
              return text.length;
            },
          },
          stdout,
          exited: Promise.resolve(0),
          kill() { try { ctrl?.close(); } catch { /* closed */ } },
        };
      },
    });

    const session = await driver.startSession({ sessionId: 's-codex-max', cwd: '/tmp', maxTurns: 1 });
    const r1 = await session.sendTurn('t1', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
    expect(r1.cancelled).toBe(true);

    const r2 = await session.sendTurn('t2', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
    expect(r2.cancelled).toBe(false);

    await expect(
      session.sendTurn('t3', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal),
    ).rejects.toThrow(/maxTurns/i);
    await session.stop();
  });
});
