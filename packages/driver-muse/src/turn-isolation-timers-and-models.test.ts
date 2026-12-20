import { describe, expect, test } from 'bun:test';
import { probeMuseModels } from './capabilities.ts';
import { MuseAgentDriver } from './index.ts';

describe('Muse provider isolation, stale untagged turn isolation & hard-cancel timer buckets', () => {
  test('probeMuseModels rejects mixed-case colon-prefixed foreign providers and meta/<foreign>:<model> IDs', async () => {
    const models = await probeMuseModels({
      binaryPath: 'fake-muse',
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
                else if (msg['method'] === 'model/list') {
                  emit({
                    jsonrpc: '2.0',
                    id: msg['id'],
                    result: {
                      providerId: 'meta',
                      models: [
                        { providerId: 'meta', modelId: 'OpenAI:gpt-5' },
                        { providerId: 'meta', modelId: 'XAI:grok-3' },
                        { providerId: 'meta', modelId: 'Anthropic:opus-4' },
                        { providerId: 'meta', modelId: 'meta/openai:gpt-5' },
                        { providerId: 'meta', modelId: 'meta/OpenAI:gpt-5' },
                        { providerId: 'meta', modelId: 'x:gpt-5' },
                        { providerId: 'meta', modelId: 'meta/llama-4' },
                        { providerId: 'meta', modelId: 'meta:llama-4-scout' },
                      ],
                    },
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

    expect(models.map((m) => m.id)).toEqual(['meta/llama-4', 'meta/llama-4-scout']);
  });

  test('stale untagged approvals and notifications from an unsettled aborted Turn 1 are blocked after Turn 2 gets activeTurnId, and timer buckets stay isolated', async () => {
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const armedFiveSecTimers: ReturnType<typeof setTimeout>[] = [];
    const clearedTimers = new Set<ReturnType<typeof setTimeout>>();
    const pendingTwoSecCallbacks: Array<() => void> = [];

    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      const handle = origSetTimeout(...args);
      if (args[1] === 5_000) armedFiveSecTimers.push(handle);
      if (args[1] === 2_000 && typeof args[0] === 'function') {
        pendingTwoSecCallbacks.push(args[0] as () => void);
      }
      return handle;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
      if (handle !== undefined) clearedTimers.add(handle);
      origClearTimeout(handle);
    }) as typeof clearTimeout;

    try {
      const rpcReplies = new Map<number, Record<string, unknown>>();
      const approvalDecides: Array<Record<string, unknown>> = [];
      let emitFn!: (obj: unknown) => void;
      let turn1RpcId: number | undefined;
      let turnCount = 0;
      let turn2Started!: () => void;
      const turn2StartedPromise = new Promise<void>((r) => { turn2Started = r; });
      let turn3Started!: () => void;
      const turn3StartedPromise = new Promise<void>((r) => { turn3Started = r; });

      const driver = new MuseAgentDriver({
        binaryPath: 'fake-muse',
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
                  if (typeof msg['id'] === 'number' && !msg['method']) {
                    rpcReplies.set(msg['id'], (msg['result'] ?? {}) as Record<string, unknown>);
                    continue;
                  }
                  if (msg['method'] === 'initialize') emitFn({ jsonrpc: '2.0', id: msg['id'], result: {} });
                  else if (msg['method'] === 'session/start') emitFn({ jsonrpc: '2.0', id: msg['id'], result: { sessionId: 'muse-s1' } });
                  else if (msg['method'] === 'turn/start') {
                    turnCount += 1;
                    if (turnCount === 1) {
                      turn1RpcId = msg['id'] as number; // stays pending while Turn 1 aborts
                    } else if (turnCount === 2) {
                      // Turn 2 settles WITHOUT a turnId
                      emitFn({ jsonrpc: '2.0', id: msg['id'], result: {} });
                      turn2Started();
                    } else if (turnCount === 3) {
                      emitFn({ jsonrpc: '2.0', id: msg['id'], result: { turnId: 'turn-3' } });
                      turn3Started();
                    }
                  } else if (msg['method'] === 'turn/interrupt') {
                    emitFn({ jsonrpc: '2.0', id: msg['id'], result: {} });
                  } else if (msg['method'] === 'approval/decide') {
                    approvalDecides.push((msg['params'] ?? {}) as Record<string, unknown>);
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

      const session = await driver.startSession({ sessionId: 's-muse-iso', cwd: '/tmp' });

      // Turn 1 aborts while turn/start is still pending; fire its 2s cancelFallback callback deterministically
      const ac1 = new AbortController();
      const p1 = session.sendTurn('t1', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, ac1.signal);
      ac1.abort();
      const fallback1 = pendingTwoSecCallbacks.pop();
      expect(fallback1).toBeDefined();
      fallback1!();
      expect((await p1).cancelled).toBe(true);
      expect(armedFiveSecTimers).toHaveLength(1);
      const timer1 = armedFiveSecTimers[0]!;

      // Turn 2 settles without a turnId, then aborts -> arms timer2 in untrackedHardCancelTimers
      const ac2 = new AbortController();
      const p2 = session.sendTurn('t2', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, ac2.signal);
      await turn2StartedPromise;
      ac2.abort();
      const fallback2 = pendingTwoSecCallbacks.pop();
      expect(fallback2).toBeDefined();
      fallback2!();
      expect((await p2).cancelled).toBe(true);
      expect(armedFiveSecTimers).toHaveLength(2);
      const timer2 = armedFiveSecTimers[1]!;

      // Start Turn 3 (receives activeTurnId = 'turn-3') while BOTH Turn 1 (pending-start) and Turn 2 (untracked) are unsettled
      let turn3Approvals = 0;
      const turn3Deltas: string[] = [];
      const p3 = session.sendTurn(
        't3',
        {
          onDelta: (d) => turn3Deltas.push(d),
          onToolCall: () => {},
          onToolResult: () => {},
          onApproval: async () => {
            turn3Approvals += 1;
            return true;
          },
        },
        new AbortController().signal,
      );
      await turn3StartedPromise;

      // Untagged approval request & untagged delta from unsettled aborted turns MUST be denied/dropped even though Turn 3 has activeTurnId!
      emitFn({
        jsonrpc: '2.0',
        id: 801,
        method: 'approval/requested',
        params: { sessionId: 'muse-s1', approvalId: 'ap-stale-1', toolName: 'bash', command: 'echo stale' },
      });
      emitFn({
        jsonrpc: '2.0',
        method: 'item/delta',
        params: { sessionId: 'muse-s1', delta: 'STALE_UNTAGGED_BLEED' },
      });
      // Drain Turn 2's untagged turn/completed -> MUST clear timer2 (NOT timer1!) and MUST NOT resolve Turn 3
      emitFn({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { sessionId: 'muse-s1', status: 'interrupted' },
      });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(clearedTimers.has(timer2)).toBe(true);
      expect(clearedTimers.has(timer1)).toBe(false);

      // Now reject Turn 1's pending turn/start -> MUST clear timer1
      emitFn({ jsonrpc: '2.0', id: turn1RpcId, error: { code: -32000, message: 'cancelled' } });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(clearedTimers.has(timer1)).toBe(true);

      // Complete Turn 3 with tagged delta & tagged turn/completed
      emitFn({
        jsonrpc: '2.0',
        method: 'item/delta',
        params: { sessionId: 'muse-s1', turnId: 'turn-3', delta: 'CLEAN_TURN_3' },
      });
      emitFn({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { sessionId: 'muse-s1', turn: { id: 'turn-3', status: 'completed' } },
      });

      const r3 = await p3;
      expect(r3.content).toBe('CLEAN_TURN_3');
      expect(turn3Deltas).toEqual(['CLEAN_TURN_3']);
      expect(turn3Approvals).toBe(0);
      expect(rpcReplies.get(801)?.['decision']).toBe('deny');
      expect(approvalDecides).toEqual([]);
      await session.stop();
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });
});
