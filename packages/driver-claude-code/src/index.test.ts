import { describe, expect, test } from 'bun:test';
import { buildClaudeCodeEnv, ClaudeCodeAgentDriver, type ClaudeSubprocessLike } from './index.ts';

function fakeClaudeProcess(
  onWrite: (msg: Record<string, unknown>, emit: (o: Record<string, unknown>) => void) => void,
): ClaudeSubprocessLike {
  let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
  const enc = new TextEncoder();
  const stdout = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
  const emit = (o: Record<string, unknown>): void => { ctrl?.enqueue(enc.encode(`${JSON.stringify(o)}\n`)); };
  return {
    stdin: {
      write(data: string | Uint8Array): number {
        const txt = typeof data === 'string' ? data : new TextDecoder().decode(data);
        for (const line of txt.split('\n')) {
          if (!line.trim()) continue;
          onWrite(JSON.parse(line) as Record<string, unknown>, emit);
        }
        return txt.length;
      },
    },
    stdout,
    exited: Promise.resolve(0),
    kill() { try { ctrl?.close(); } catch { /* closed */ } },
  };
}

describe('driver-claude-code', () => {
  test('sanitizes ambient API keys, streams deltas, bridges can_use_tool approvals, and tracks rate limits', async () => {
    const env = buildClaudeCodeEnv({ HOME: '/home/u', ANTHROPIC_API_KEY: 'sk-ant-bad', CLAUDECODE: '1' });
    expect(env['ANTHROPIC_API_KEY']).toBeUndefined();
    expect(env['CLAUDECODE']).toBeUndefined();
    expect(env['CLAUDE_CODE_ENTRYPOINT']).toBe('goodvibes');

    const controlReplies: string[] = [];
    const driver = new ClaudeCodeAgentDriver({
      spawnImpl: () => fakeClaudeProcess((msg, emit) => {
        if (msg['type'] === 'user') {
          emit({ type: 'rate_limit_event', rate_limit_info: { rateLimitType: '5h', utilization: 0.42 } });
          emit({
            type: 'control_request',
            request_id: 'req-1',
            request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'git status' } },
          });
          emit({ type: 'stream_event', event: { delta: { type: 'text_delta', text: 'Clean ' } } });
          emit({ type: 'stream_event', event: { delta: { type: 'text_delta', text: 'tree' } } });
          emit({ type: 'result', session_id: 'cl-1', is_error: false, usage: { input_tokens: 12, output_tokens: 4 } });
        } else if (msg['type'] === 'control_response') {
          const r = msg['response'] as { response: { behavior: string } };
          controlReplies.push(r.response.behavior);
        }
      }),
    });

    const session = await driver.startSession({ sessionId: 's1', cwd: '/tmp', model: 'anthropic/claude-sonnet-4' });
    const deltas: string[] = [];
    const res = await session.sendTurn(
      'Check status',
      {
        onDelta: (d) => deltas.push(d),
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
      },
      new AbortController().signal,
    );

    expect(res.content).toBe('Clean tree');
    expect(deltas).toEqual(['Clean ', 'tree']);
    expect(controlReplies).toEqual(['allow']);
    const usage = await driver.probeUsage();
    expect(usage.windows[0]?.usedPct).toBe(42);
    await session.stop();
  });
});
