import { describe, expect, test } from 'bun:test';
import { OpenCodeAgentDriver, type OpenCodeFetchLike } from './index.ts';

describe('driver-opencode', () => {
  test('communicates over loopback HTTP with Basic auth header', async () => {
    let sawAuth = '';
    const fakeFetch: OpenCodeFetchLike = async (input, init) => {
      const url = String(input);
      sawAuth = (init?.headers as Record<string, string>)['authorization'] ?? '';
      if (url.endsWith('/session')) {
        return new Response(JSON.stringify({ id: 'oc-1' }), { status: 200 });
      }
      return new Response(JSON.stringify({ parts: [{ type: 'text', text: 'OpenCode reply' }] }), { status: 200 });
    };

    const driver = new OpenCodeAgentDriver({
      baseUrl: 'http://127.0.0.1:41234',
      password: 'opencode-test-password-16',
      fetchImpl: fakeFetch,
    });
    const session = await driver.startSession({ sessionId: 's1', cwd: '/tmp' });
    const res = await session.sendTurn(
      'Hello',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(res.content).toBe('OpenCode reply');
    expect(sawAuth).toStartWith('Basic ');
    await session.stop();
  });
});
