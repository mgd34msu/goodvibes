import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeSignInUrl, ClaudeAuthFlowManager } from './auth.ts';
import { ClaudeCodeAgentDriver, type ClaudeSubprocessLike } from './index.ts';

describe('driver-claude-code lifecycle, interrupt, handoff, MCP cleanup & OAuth URL guards', () => {
  test('claudeSignInUrl rejects control chars and ClaudeAuthManager strips ANSI/OSC-8 escapes cleanly', async () => {
    expect(claudeSignInUrl('https://claude.ai/oauth/authorize?state=abc\x1b[0m')).toBeNull();
    expect(claudeSignInUrl('https://claude.ai/oauth/authorize?state=abc\x07')).toBeNull();
    expect(claudeSignInUrl('https://claude.ai/oauth/authorize?state=abc')).toBe('https://claude.ai/oauth/authorize?state=abc');

    let finishExit!: (code: number) => void;
    const enc = new TextEncoder();
    const mgr = new ClaudeAuthFlowManager({
      binaryPath: 'claude',
      runImpl: async () => ({ exitCode: 1, stdout: '{}', stderr: '', timedOut: false }),
      spawnImpl: () => ({
        stdin: undefined,
        stdout: new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(enc.encode('Open \x1b[4mhttps://claude.ai/oauth/authorize?code=1&state=clean\x1b[0m\n'));
            c.close();
          },
        }),
        stderr: undefined,
        exited: new Promise<number>((r) => { finishExit = r; }),
        kill: () => { finishExit(0); },
      }),
    });
    const started = await mgr.startLogin({ remote: true });
    // Yield microtasks for stream reader to process
    for (let i = 0; i < 10 && !mgr.getFlow(started.flowId)?.authUrl; i += 1) {
      await Promise.resolve();
    }
    const snap = mgr.getFlow(started.flowId);
    expect(snap?.authUrl).toBe('https://claude.ai/oauth/authorize?code=1&state=clean');
    await mgr.cancel(started.flowId);
  });

  test('interrupt() is idempotent/tracked, handoffPrefix survives child crash before session_id, and clean stdout EOF reaps child & cleans mcp.json', async () => {
    const work = mkdtempSync(join(tmpdir(), 'gv-cc-guards-'));
    const enc = new TextEncoder();
    const spawned: Array<{
      readonly mcpConfigPath?: string | undefined;
      readonly writes: Array<Record<string, unknown>>;
      killed: boolean;
      closeStdout: () => void;
      emit: (obj: unknown) => void;
    }> = [];

    const driver = new ClaudeCodeAgentDriver({
      binaryPath: 'claude',
      spawnImpl: (argv) => {
        const mcpIdx = argv.indexOf('--mcp-config');
        const mcpConfigPath = mcpIdx >= 0 ? argv[mcpIdx + 1] : undefined;
        let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
        let resolveExit!: (code: number) => void;
        const exited = new Promise<number>((r) => { resolveExit = r; });
        const writes: Array<Record<string, unknown>> = [];
        const rec = {
          mcpConfigPath,
          writes,
          killed: false,
          closeStdout: () => { try { ctrl?.close(); } catch { /* closed */ } },
          emit: (obj: unknown) => { ctrl?.enqueue(enc.encode(`${JSON.stringify(obj)}\n`)); },
        };
        spawned.push(rec);
        const proc: ClaudeSubprocessLike = {
          pid: 90000 + spawned.length,
          stdin: {
            write(chunk: string | Uint8Array): number {
              const txt = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
              for (const line of txt.split('\n').filter(Boolean)) {
                writes.push(JSON.parse(line) as Record<string, unknown>);
              }
              return txt.length;
            },
          },
          stdout: new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } }),
          stderr: undefined,
          exited,
          kill() {
            rec.killed = true;
            rec.closeStdout();
            resolveExit(0);
          },
        };
        return proc;
      },
    });

    try {
      const sess = await driver.startSession({
        sessionId: 's-cc-1',
        cwd: work,
        systemPrompt: 'SYSTEM-CONTEXT-MARKER',
        mcpServers: [{ id: 'srv1', command: ['echo', 'hi'], env: { FOO: 'bar' } }],
      });

      const cb = {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
      };

      // Turn 1: direct interrupt() resolves with cancelled: true and sends exactly ONE interrupt (second call is no-op)
      const t1 = sess.sendTurn('first prompt', cb, new AbortController().signal);
      expect(spawned.length).toBe(1);
      const child1 = spawned[0]!;
      expect(child1.mcpConfigPath).toBeDefined();
      expect(JSON.stringify(child1.writes[0])).toContain('SYSTEM-CONTEXT-MARKER');

      await sess.interrupt();
      await sess.interrupt();
      const t1Res = await t1;
      expect(t1Res.cancelled).toBe(true);
      const interruptsSent = child1.writes.filter(
        (w) => w['type'] === 'control_request' && (w['request'] as { subtype?: string })?.subtype === 'interrupt',
      );
      expect(interruptsSent.length).toBe(1);

      // Clean stdout EOF on child1 without process exit MUST reap child1 and delete mcp.json
      child1.closeStdout();
      for (let i = 0; i < 20 && !child1.killed; i += 1) {
        await Promise.resolve();
      }
      expect(child1.killed).toBe(true);
      expect(existsSync(child1.mcpConfigPath!)).toBe(false);

      // Turn 2 spawns child2: since child1 never emitted session_id, handoffPrefix MUST still be delivered!
      const t2 = sess.sendTurn('second prompt', cb, new AbortController().signal);
      expect(spawned.length).toBe(2);
      const child2 = spawned[1]!;
      expect(JSON.stringify(child2.writes[0])).toContain('SYSTEM-CONTEXT-MARKER');
      child2.emit({ type: 'system', session_id: 'claude-sid-1' });
      child2.emit({ type: 'result', subtype: 'success', result: 'ok-2', is_error: false });
      const t2Res = await t2;
      expect(t2Res.content).toBe('ok-2');

      // Idle interrupt after turn completes sends ZERO interrupt frames
      const beforeIdleInt = child2.writes.length;
      await sess.interrupt();
      expect(child2.writes.length).toBe(beforeIdleInt);

      await sess.stop();
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
