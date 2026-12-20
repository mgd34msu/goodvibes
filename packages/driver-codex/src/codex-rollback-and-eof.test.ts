import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexAgentDriver, type CodexSubprocessLike } from './index.ts';

describe('driver-codex rollback & clean EOF reaping guards', () => {
  test('rollback() decrements completedTurns and clean stdout EOF reaps child', async () => {
    const work = mkdtempSync(join(tmpdir(), 'gv-codex-rb-'));
    const enc = new TextEncoder();
    let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
    let closeStdout: (() => void) | undefined;
    let resolveExit!: (code: number) => void;
    let killed = false;
    let turnCounter = 0;
    const emit = (obj: unknown): void => { ctrl?.enqueue(enc.encode(`${JSON.stringify(obj)}\n`)); };

    const driver = new CodexAgentDriver({
      binaryPath: 'codex',
      spawnImpl: () => {
        const proc: CodexSubprocessLike = {
          pid: 91001,
          stdin: {
            write(chunk: string | Uint8Array): number {
              const txt = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
              for (const line of txt.split('\n').filter(Boolean)) {
                const msg = JSON.parse(line) as { id?: number; method?: string };
                if (msg.method === 'initialize') emit({ jsonrpc: '2.0', id: msg.id, result: {} });
                else if (msg.method === 'thread/start') emit({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_1' } } });
                else if (msg.method === 'thread/rollback') emit({ jsonrpc: '2.0', id: msg.id, result: {} });
                else if (msg.method === 'turn/start') {
                  turnCounter += 1;
                  const tid = `turn_${turnCounter}`;
                  emit({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: tid } } });
                  emit({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: tid, status: 'completed' } } });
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
      const sess = await driver.startSession({ sessionId: 's-cx-rb', cwd: work, maxTurns: 1 });
      const cb = { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true };

      // Complete 1 turn -> maxTurns(1) reached -> rollback(1) decrements completedTurns -> next turn succeeds!
      await sess.sendTurn('turn 1', cb, new AbortController().signal);
      expect(await sess.rollback?.(1)).toBe(true);
      await sess.sendTurn('turn 2 after rollback', cb, new AbortController().signal);
      await expect(sess.sendTurn('turn 3 exceeds maxTurns', cb, new AbortController().signal)).rejects.toThrow(/maxTurns/i);

      // Clean stdout EOF without process exit MUST reap child gracefully
      closeStdout?.();
      for (let i = 0; i < 20 && !killed; i += 1) {
        await Promise.resolve();
      }
      expect(killed).toBe(true);
      await sess.stop();
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
