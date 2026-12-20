import { describe, expect, test } from 'bun:test';
import type { DriverApprovalRequest } from '@goodvibes/driver-core';
import { ClaudeCodeAgentDriver, type ClaudeSubprocessLike } from './index.ts';

function createFakeClaudeProc(
  onWrite: (line: Record<string, unknown>, emit: (obj: Record<string, unknown>) => void) => void,
): ClaudeSubprocessLike {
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
  const emit = (obj: Record<string, unknown>): void => {
    controller.enqueue(enc.encode(`${JSON.stringify(obj)}\n`));
  };
  return {
    stdout,
    exited,
    stdin: {
      write(data: string | Uint8Array) {
        const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
        for (const raw of text.split('\n')) {
          const t = raw.trim();
          if (!t) continue;
          onWrite(JSON.parse(t) as Record<string, unknown>, emit);
        }
      },
      end() {
        try { controller.close(); } catch { /* ignore */ }
        resolveExit(0);
      },
    },
    kill() {
      try { controller.close(); } catch { /* ignore */ }
      resolveExit(0);
    },
  };
}

describe('driver-claude-code shell tool classification and approval summary redaction', () => {
  test('MCP and compound write tools containing bash/shell are classified as write and hard-denied in plan mode', async () => {
    const controlResponses: Array<Record<string, unknown>> = [];
    const driver = new ClaudeCodeAgentDriver({
      spawnImpl: () =>
        createFakeClaudeProc((msg, emit) => {
          if (msg['type'] === 'user') {
            emit({
              type: 'control_request',
              request_id: 'req-mcp-shell',
              request: {
                subtype: 'can_use_tool',
                tool_name: 'mcp__ops__write_shell_script',
                input: { command: 'ls', path: '/tmp/ws/run.sh' },
              },
            });
            emit({
              type: 'control_request',
              request_id: 'req-write-bash',
              request: {
                subtype: 'can_use_tool',
                tool_name: 'write_bash_config',
                input: { command: 'echo ok' },
              },
            });
          } else if (msg['type'] === 'control_response') {
            controlResponses.push(msg);
            if (controlResponses.length === 2) {
              emit({ type: 'result', subtype: 'success', result: 'done' });
            }
          }
        }),
    });

    let approvalCalls = 0;
    const sess = await driver.startSession({
      sessionId: 's-claude-plan-shell',
      cwd: '/tmp/ws',
      permissionMode: 'plan',
    });
    await sess.sendTurn(
      'check plan mode',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => {
          approvalCalls += 1;
          return true;
        },
      },
      new AbortController().signal,
    );
    await sess.stop();

    expect(approvalCalls).toBe(0);
    expect(controlResponses).toHaveLength(2);
    for (const r of controlResponses) {
      const inner = (r['response'] as Record<string, unknown>)?.['response'] as Record<string, unknown>;
      expect(inner?.['behavior']).toBe('deny');
    }
  });

  test('can_use_tool redacts secrets and caps length of targetPaths[0] in approval summary', async () => {
    const seenReqs: DriverApprovalRequest[] = [];
    const secretUrl = `https://example.com/api?token=Bearer%20secret&Authorization=Bearer+super_secret_token_value_12345&pad=${'a'.repeat(300)}`;
    const driver = new ClaudeCodeAgentDriver({
      spawnImpl: () =>
        createFakeClaudeProc((msg, emit) => {
          if (msg['type'] === 'user') {
            emit({
              type: 'control_request',
              request_id: 'req-fetch',
              request: {
                subtype: 'can_use_tool',
                tool_name: 'WebFetch',
                input: { url: secretUrl },
              },
            });
          } else if (msg['type'] === 'control_response') {
            emit({ type: 'result', subtype: 'success', result: 'done' });
          }
        }),
    });

    const sess = await driver.startSession({
      sessionId: 's-claude-summary',
      cwd: '/tmp/ws',
      permissionMode: 'ask',
    });
    await sess.sendTurn(
      'fetch',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async (req) => {
          seenReqs.push(req);
          return false;
        },
      },
      new AbortController().signal,
    );
    await sess.stop();

    expect(seenReqs).toHaveLength(1);
    const summary = seenReqs[0]!.summary;
    expect(summary).not.toContain('super_secret_token_value_12345');
    expect(summary.length).toBeLessThanOrEqual(200);
  });
});
