import { describe, expect, test } from 'bun:test';
import { claudeStandIn } from './claude-stand-in.ts';
import { buildClaudeCodeEnv, ClaudeAuthFlowManager, ClaudeCodeAgentDriver } from './index.ts';

describe('driver-claude-code', () => {
  test('keeps the user\'s API key, streams deltas, bridges can_use_tool approvals, and tracks rate limits', async () => {
    const env = buildClaudeCodeEnv({ HOME: '/home/u', ANTHROPIC_API_KEY: 'anthropic-key-placeholder', CLAUDECODE: '1' });
    expect(env['ANTHROPIC_API_KEY']).toBe('anthropic-key-placeholder');
    expect(env['CLAUDECODE']).toBeUndefined();
    expect(env['CLAUDE_CODE_ENTRYPOINT']).toBe('goodvibes');

    const controlReplies: unknown[] = [];
    const driver = new ClaudeCodeAgentDriver({
      spawnImpl: () => claudeStandIn({
        onMessage: (message, claude) => {
          if (message.type === 'user') {
            claude.send({ type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'five_hour', utilization: 0.42 } });
            claude.send({
              type: 'control_request',
              request_id: 'req-1',
              request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'git status' }, tool_use_id: 'bash-1' },
            });
          } else if (message.type === 'control_response') {
            controlReplies.push(message.response?.response?.['behavior']);
            claude.send({ type: 'stream_event', event: { delta: { type: 'text_delta', text: 'Clean ' } } });
            claude.send({ type: 'stream_event', event: { delta: { type: 'text_delta', text: 'tree' } } });
            claude.send({ type: 'result', session_id: 'cl-1', is_error: false, usage: { input_tokens: 12, output_tokens: 4 } });
          }
        },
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

  test('ClaudeAuthFlowManager.submitCode rejects without locking state on missing stdin or write throw', async () => {
    // 1. Missing stdin rejects without setting codeSubmitted or status: 'pending'
    let resolveExit1!: (code: number) => void;
    const missingStdinMgr = new ClaudeAuthFlowManager({
      binaryPath: 'claude',
      runImpl: async () => ({ exitCode: 0, stdout: JSON.stringify({ loggedIn: false }), stderr: '', timedOut: false }),
      spawnImpl: () => {
        const enc = new TextEncoder();
        const stdout = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(enc.encode('Open https://claude.ai/oauth/authorize?state=r9_missing in your browser\n'));
          },
        });
        const exited = new Promise<number>((r) => { resolveExit1 = r; });
        return {
          stdin: undefined,
          stdout,
          exited,
          kill() { resolveExit1(1); },
        };
      },
    });
    const flow1 = await missingStdinMgr.startLogin({ method: 'claudeai', remote: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(missingStdinMgr.getFlow(flow1.flowId)?.status).toBe('awaiting_code');
    await expect(missingStdinMgr.submitCode(flow1.flowId, 'CODE-1')).rejects.toThrow(/stdin pipe is unavailable/i);
    expect(missingStdinMgr.getFlow(flow1.flowId)?.status).toBe('awaiting_code');
    // Still rejects with unavailable stdin (not "Code already submitted")
    await expect(missingStdinMgr.submitCode(flow1.flowId, 'CODE-2')).rejects.toThrow(/stdin pipe is unavailable/i);
    await missingStdinMgr.dispose();

    // 2. Throwing stdin.write on first attempt does NOT lock codeSubmitted or status, so a retry succeeds
    let writeAttempts = 0;
    const written: string[] = [];
    let resolveExit2!: (code: number) => void;
    const flakyStdinMgr = new ClaudeAuthFlowManager({
      binaryPath: 'claude',
      runImpl: async () => ({ exitCode: 0, stdout: JSON.stringify({ loggedIn: true }), stderr: '', timedOut: false }),
      spawnImpl: () => {
        let ctrl!: ReadableStreamDefaultController<Uint8Array>;
        const enc = new TextEncoder();
        const stdout = new ReadableStream<Uint8Array>({
          start(c) {
            ctrl = c;
            c.enqueue(enc.encode('Open https://claude.ai/oauth/authorize?state=r9_flaky in your browser\n'));
          },
        });
        const exited = new Promise<number>((r) => { resolveExit2 = r; });
        return {
          stdin: {
            write(d: string | Uint8Array) {
              writeAttempts += 1;
              if (writeAttempts === 1) throw new Error('EPIPE-auth-stdin');
              written.push(typeof d === 'string' ? d : new TextDecoder().decode(d));
              try { ctrl.close(); } catch { /* closed */ }
              resolveExit2(0);
              return 1;
            },
          },
          stdout,
          exited,
          kill() { try { ctrl.close(); } catch { /* closed */ } resolveExit2(1); },
        };
      },
    });
    const flow2 = await flakyStdinMgr.startLogin({ method: 'claudeai', remote: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(flakyStdinMgr.getFlow(flow2.flowId)?.status).toBe('awaiting_code');
    await expect(flakyStdinMgr.submitCode(flow2.flowId, 'CODE-FIRST')).rejects.toThrow(/EPIPE-auth-stdin/);
    expect(flakyStdinMgr.getFlow(flow2.flowId)?.status).toBe('awaiting_code');
    const retrySnap = await flakyStdinMgr.submitCode(flow2.flowId, 'CODE-RETRY');
    expect(retrySnap.status).toBe('pending');
    expect(written).toEqual(['CODE-RETRY\n']);
    await flakyStdinMgr.dispose();
  });
});
