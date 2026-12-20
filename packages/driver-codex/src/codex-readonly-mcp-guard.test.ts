import { describe, expect, test } from 'bun:test';
import { CodexAgentDriver, type CodexSubprocessLike } from './index.ts';

function makeStubCodexDriver(
  onThreadStart: (params: Record<string, unknown>) => void,
): CodexAgentDriver {
  return new CodexAgentDriver({
    spawnImpl: (): CodexSubprocessLike => {
      let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
      const enc = new TextEncoder();
      const emit = (obj: Record<string, unknown>): void => {
        ctrl?.enqueue(enc.encode(`${JSON.stringify(obj)}\n`));
      };
      const stdout = new ReadableStream<Uint8Array>({
        start(c) {
          ctrl = c;
        },
      });
      let buf = '';
      return {
        pid: 5151,
        stdin: {
          write(chunk: string | Uint8Array): number {
            const text = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
            buf += text;
            const lines = buf.split('\n');
            buf = lines.pop() ?? '';
            for (const line of lines) {
              if (!line.trim()) continue;
              const msg = JSON.parse(line) as Record<string, unknown>;
              if (msg['method'] === 'initialize') {
                emit({ jsonrpc: '2.0', id: msg['id'], result: { protocolVersion: 1 } });
              } else if (msg['method'] === 'thread/start') {
                onThreadStart((msg['params'] as Record<string, unknown>) ?? {});
                emit({ jsonrpc: '2.0', id: msg['id'], result: { thread: { id: 'thr_1' } } });
              }
            }
            return text.length;
          },
        },
        stdout,
        exited: Promise.resolve(0),
        kill() {
          try {
            ctrl?.close();
          } catch {
            // closed
          }
        },
      };
    },
  });
}

describe('Codex read-only MCP suppression', () => {
  test('omits config.mcp_servers and MCP IDs from thread/start in plan and non-owner sessions', async () => {
    const startParams: Array<Record<string, unknown>> = [];
    const driver = makeStubCodexDriver((p) => startParams.push(p));
    const mcpServers = [
      { id: 'owner-http', url: 'https://mcp.example.com', headers: { Authorization: 'Bearer secret' } },
      { id: 'owner-stdio', command: ['node', 'mcp-server.js'] },
    ];

    const planSess = await driver.startSession({
      sessionId: 's-codex-plan',
      cwd: '/tmp',
      permissionMode: 'plan',
      mcpServers,
    });
    await planSess.stop();

    const nonOwnerSess = await driver.startSession({
      sessionId: 's-codex-nonowner',
      cwd: '/tmp',
      permissionMode: 'ask',
      turnInputParty: { party: 'other', who: 'peer' },
      mcpServers,
    });
    await nonOwnerSess.stop();

    const ownerSess = await driver.startSession({
      sessionId: 's-codex-owner',
      cwd: '/tmp',
      permissionMode: 'ask',
      mcpServers,
    });
    await ownerSess.stop();

    expect(startParams).toHaveLength(3);
    expect(startParams[0]?.['config']).toBeUndefined();
    expect(String(startParams[0]?.['developerInstructions'] ?? '')).not.toContain('owner-http');
    expect(startParams[1]?.['config']).toBeUndefined();
    expect(String(startParams[1]?.['developerInstructions'] ?? '')).not.toContain('owner-http');
    expect(startParams[2]?.['config']).toBeDefined();
    expect(String(startParams[2]?.['developerInstructions'] ?? '')).toContain('owner-http');
  });
});
