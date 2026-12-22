import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolActivitySummary } from '@goodvibes/contracts';
import type { ContainedProcessHandle, spawnContainedProcess } from '@goodvibes/sandbox';
import { AcpAgentDriver } from './index.ts';

function makeMockAcpProcess(
  onMessage: (msg: Record<string, unknown>, send: (payload: Record<string, unknown>) => void) => void,
): {
  readonly stdin: NonNullable<ContainedProcessHandle['stdin']>;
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
    try {
      stdoutCtrl?.enqueue(encoder.encode(`${JSON.stringify(payload)}\n`));
    } catch { /* closed */ }
  };

  let buf = '';
  const stdin: NonNullable<ContainedProcessHandle['stdin']> = {
    write(data: string | Uint8Array) {
      buf += typeof data === 'string' ? data : decoder.decode(data);
      let nl = buf.indexOf('\n');
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          onMessage(JSON.parse(line) as Record<string, unknown>, send);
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

describe('AcpAgentDriver unconfined fallback warning', () => {
  test('surfaces unconfined launch warning via callback and visible session tool activity on first turn', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'gv-acp-warn-'));
    const fallbackWarnings: string[] = [];
    const seenToolCalls: ToolActivitySummary[] = [];

    const stubSpawnContained: typeof spawnContainedProcess = (_argv, opts) => {
      const warning = 'OS containment unavailable on test host; running unconfined.';
      opts.onContainmentFallback?.(warning);
      const mockProc = makeMockAcpProcess((msg, send) => {
        const id = msg['id'];
        const method = msg['method'];
        if (method === 'initialize') {
          send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: {} } });
        } else if (method === 'session/new') {
          send({ jsonrpc: '2.0', id, result: { sessionId: 'acp-sess-1' } });
        } else if (method === 'session/prompt') {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'acp-sess-1',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } },
            },
          });
          send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
        }
      });
      return {
        pid: 42424,
        stdin: mockProc.stdin,
        stdout: mockProc.stdout,
        stderr: mockProc.stderr,
        exited: mockProc.exited,
        sandboxBackend: 'none',
        sandboxedWithBwrap: false,
        wrappedCmd: ['acp'],
        containmentStatus: 'unavailable',
        containmentWarning: warning,
        kill: mockProc.kill,
      };
    };

    try {
      const driver = new AcpAgentDriver({
        id: 'acp',
        command: ['acp'],
        spawnContainedImpl: stubSpawnContained,
        onContainmentFallback: (w) => { fallbackWarnings.push(w); },
      });

      const session = await driver.startSession({ sessionId: 's1', cwd: ws });
      expect(fallbackWarnings).toHaveLength(1);
      expect(fallbackWarnings[0]).toContain('OS containment unavailable');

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
      expect(res.content).toBe('hello');
      expect(seenToolCalls.some((t) => t.toolName === 'sandbox_warning' && t.detail?.includes('OS containment unavailable'))).toBe(true);
      await session.stop();
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
