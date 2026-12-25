import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MuseSubprocessLike } from './index.ts';
import { StrictMuseDriver as MuseAgentDriver } from './strict-stand-in.ts';

describe('driver-muse guarded interrupt & clean EOF reaping', () => {
  test('interrupt() is idempotent when idle or already aborted, passes turnId, and clean stdout EOF reaps child', async () => {
    const work = mkdtempSync(join(tmpdir(), 'gv-muse-int-'));
    const enc = new TextEncoder();
    let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
    let closeStdout: (() => void) | undefined;
    let resolveExit!: (code: number) => void;
    let killed = false;
    const interruptCalls: Array<Record<string, unknown>> = [];
    const emit = (obj: unknown): void => { ctrl?.enqueue(enc.encode(`${JSON.stringify(obj)}\n`)); };

    const driver = new MuseAgentDriver({
      binaryPath: 'muse',
      spawnImpl: () => {
        const proc: MuseSubprocessLike = {
          pid: 92001,
          stdin: {
            write(chunk: string | Uint8Array): number {
              const txt = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
              for (const line of txt.split('\n').filter(Boolean)) {
                const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
                if (msg.method === 'initialize') emit({ jsonrpc: '2.0', id: msg.id, result: {} });
                else if (msg.method === 'session/start') emit({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'm_1' } });
                else if (msg.method === 'turn/start') {
                  emit({ jsonrpc: '2.0', id: msg.id, result: { turnId: 'mt_1' } });
                } else if (msg.method === 'turn/interrupt') {
                  interruptCalls.push(msg.params ?? {});
                  emit({ jsonrpc: '2.0', id: msg.id, result: {} });
                  emit({ jsonrpc: '2.0', method: 'turn/completed', params: { sessionId: 'm_1', turnId: 'mt_1', status: 'cancelled' } });
                }
              }
              return txt.length;
            },
          },
          stdout: new ReadableStream<Uint8Array>({ start(c) { ctrl = c; closeStdout = () => { try { c.close(); } catch { /* closed */ } }; } }),
          stderr: undefined,
          exited: new Promise<number>((r) => { resolveExit = r; }),
          kill() {
            killed = true;
            try { ctrl?.close(); } catch { /* closed */ }
            resolveExit(0);
          },
        };
        return proc;
      },
    });

    try {
      const sess = await driver.startSession({ sessionId: 's-muse-int', cwd: work });
      // Idle interrupt is a no-op (sends zero frames)
      await sess.interrupt();
      expect(interruptCalls.length).toBe(0);

      const ac = new AbortController();
      const cb = { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true };
      const t1 = sess.sendTurn('hello', cb, ac.signal);
      // Let turn/start resolve so activeTurnId === 'mt_1'
      for (let i = 0; i < 10; i += 1) await Promise.resolve();

      // Abort + redundant interrupt() MUST send only ONE turn/interrupt carrying turnId
      ac.abort();
      await sess.interrupt();
      const res = await t1;
      expect(res.cancelled).toBe(true);
      expect(interruptCalls.length).toBe(1);
      expect(interruptCalls[0]?.['turnId']).toBe('mt_1');

      // Clean stdout EOF without exit reaps child
      closeStdout?.();
      for (let i = 0; i < 20 && !killed; i += 1) await Promise.resolve();
      expect(killed).toBe(true);
      await sess.stop();
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
