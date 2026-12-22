import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolActivitySummary } from '@goodvibes/contracts';
import { AntigravityAgentDriver, type AntigravityDriverOptions } from './index.ts';

type SpawnContainedFn = NonNullable<AntigravityDriverOptions['spawnContainedImpl']>;
type ContainedHandle = ReturnType<SpawnContainedFn>;

function makeStubAcpProcess(): {
  readonly stdin: NonNullable<ContainedHandle['stdin']>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  readonly kill: () => void;
} {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let stdoutCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;
  const stdout = new ReadableStream<Uint8Array>({
    start(ctrl) { stdoutCtrl = ctrl; },
  });
  const stderr = new ReadableStream<Uint8Array>({
    start(ctrl) { ctrl.close(); },
  });
  let resolveExit: (code: number) => void = () => {};
  const exited = new Promise<number>((resolve) => { resolveExit = resolve; });

  const send = (payload: Record<string, unknown>): void => {
    try { stdoutCtrl?.enqueue(encoder.encode(`${JSON.stringify(payload)}\n`)); } catch { /* closed */ }
  };

  let buf = '';
  const stdin: NonNullable<ContainedHandle['stdin']> = {
    write(data: string | Uint8Array) {
      buf += typeof data === 'string' ? data : decoder.decode(data);
      let nl = buf.indexOf('\n');
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          const msg = JSON.parse(line) as Record<string, unknown>;
          const id = msg['id'];
          const method = msg['method'];
          if (method === 'initialize') {
            send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (method === 'session/new') {
            send({ jsonrpc: '2.0', id, result: { sessionId: 'stub-sess-1' } });
          } else if (method === 'session/set_model' || method === 'session/set_config_option') {
            send({ jsonrpc: '2.0', id, result: {} });
          } else if (method === 'session/prompt') {
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'stub-sess-1',
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'stub-ok' } },
              },
            });
            send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
          }
        }
        nl = buf.indexOf('\n');
      }
      return 0;
    },
    end() {
      try { stdoutCtrl?.close(); } catch { /* ignore */ }
      resolveExit(0);
    },
  };

  return {
    stdin,
    stdout,
    stderr,
    exited,
    kill: () => {
      try { stdoutCtrl?.close(); } catch { /* ignore */ }
      resolveExit(0);
    },
  };
}

describe('AntigravityAgentDriver unconfined fallback warning (stubbed, zero live spawns)', () => {
  test('forwards onContainmentFallback and emits visible session warning on unconfined fallback', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-ag-warn-'));
    const ws = join(root, 'ws');
    mkdirSync(ws, { recursive: true });
    const baseHome = join(root, 'home');
    const fallbackWarnings: string[] = [];
    const seenToolCalls: ToolActivitySummary[] = [];

    const stubSpawnContained: SpawnContainedFn = (_argv, opts) => {
      const warning = 'OS containment unavailable for antigravity stub; running unconfined.';
      opts.onContainmentFallback?.(warning);
      const mockProc = makeStubAcpProcess();
      return {
        pid: 42429,
        stdin: mockProc.stdin,
        stdout: mockProc.stdout,
        stderr: mockProc.stderr,
        exited: mockProc.exited,
        sandboxBackend: 'none',
        sandboxedWithBwrap: false,
        wrappedCmd: ['stub-bin', 'acp'],
        containmentStatus: 'unavailable',
        containmentWarning: warning,
        kill: mockProc.kill,
      };
    };

    try {
      const driver = new AntigravityAgentDriver({
        binaryPath: 'stub-bin',
        baseHome,
        spawnImpl: undefined,
        spawnContainedImpl: stubSpawnContained,
        onContainmentFallback: (w) => { fallbackWarnings.push(w); },
      });

      const session = await driver.startSession({
        sessionId: 's-ag-stub',
        cwd: ws,
        model: 'google/gemini-2.5-pro',
      });
      expect(fallbackWarnings).toHaveLength(1);
      expect(fallbackWarnings[0]).toContain('OS containment unavailable for antigravity stub');

      const res = await session.sendTurn(
        'hi',
        {
          onDelta: () => {},
          onToolCall: (t) => { seenToolCalls.push(t); },
          onToolResult: () => {},
          onApproval: async () => false,
        },
        new AbortController().signal,
      );
      expect(res.content).toBe('stub-ok');
      expect(seenToolCalls.some((t) => t.toolName === 'sandbox_warning' && t.detail?.includes('OS containment unavailable for antigravity stub'))).toBe(true);
      await session.stop();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
