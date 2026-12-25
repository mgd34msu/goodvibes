import { describe, expect, test } from 'bun:test';
import { claudeSignInLink, ClaudeAuthFlowManager } from './auth.ts';

describe('driver-claude-code OAuth URL guards', () => {
  test('claudeSignInLink rejects control chars and ClaudeAuthManager strips ANSI/OSC-8 escapes cleanly', async () => {
    expect(claudeSignInLink('https://claude.ai/oauth/authorize?state=abc\x1b[0m')).toBeNull();
    expect(claudeSignInLink('https://claude.ai/oauth/authorize?state=abc\x07')).toBeNull();
    expect(claudeSignInLink('https://claude.ai/oauth/authorize?state=abc')).toBe('https://claude.ai/oauth/authorize?state=abc');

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
    for (let i = 0; i < 10 && !mgr.getFlow(started.flowId)?.step; i += 1) {
      await Promise.resolve();
    }
    const snap = mgr.getFlow(started.flowId);
    expect(snap?.step).toMatchObject({ kind: 'page', url: 'https://claude.ai/oauth/authorize?code=1&state=clean' });
    await mgr.cancel(started.flowId);
  });
});
