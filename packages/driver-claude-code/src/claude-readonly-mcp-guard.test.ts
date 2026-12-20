import { describe, expect, test } from 'bun:test';
import { ClaudeCodeAgentDriver, type ClaudeSubprocessLike } from './index.ts';

function makeStubClaudeDriver(
  onSpawn: (cmd: readonly string[]) => void,
): ClaudeCodeAgentDriver {
  return new ClaudeCodeAgentDriver({
    spawnImpl: (cmd): ClaudeSubprocessLike => {
      onSpawn(cmd);
      let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
      const enc = new TextEncoder();
      const stdout = new ReadableStream<Uint8Array>({
        start(c) {
          ctrl = c;
        },
      });
      let buf = '';
      return {
        pid: 7171,
        stdin: {
          write(chunk: string | Uint8Array): number {
            const text = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
            buf += text;
            const lines = buf.split('\n');
            buf = lines.pop() ?? '';
            for (const line of lines) {
              if (!line.trim()) continue;
              const msg = JSON.parse(line) as Record<string, unknown>;
              if (msg['type'] === 'user') {
                ctrl?.enqueue(enc.encode(`${JSON.stringify({ type: 'result', subtype: 'success', result: 'ok', is_error: false })}\n`));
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

describe('Claude Code read-only MCP suppression', () => {
  test('omits --mcp-config and MCP IDs from append system prompt in plan and non-owner sessions', async () => {
    const spawnedCmds: Array<readonly string[]> = [];
    const driver = makeStubClaudeDriver((cmd) => spawnedCmds.push(cmd));
    const mcpServers = [
      { id: 'owner-http', url: 'https://mcp.example.com', headers: { 'x-api-key': 'dummy-header-val' } },
      { id: 'owner-stdio', command: ['node', 'mcp-server.js'] },
    ];
    const cb = {
      onDelta: () => {},
      onToolCall: () => {},
      onToolResult: () => {},
      onApproval: async () => true,
    };

    const planSess = await driver.startSession({
      sessionId: 's-claude-plan',
      cwd: '/tmp',
      permissionMode: 'plan',
      mcpServers,
    });
    await planSess.sendTurn('hello', cb, new AbortController().signal);
    await planSess.stop();

    const nonOwnerSess = await driver.startSession({
      sessionId: 's-claude-nonowner',
      cwd: '/tmp',
      permissionMode: 'ask',
      turnInputParty: { party: 'other', who: 'peer' },
      mcpServers,
    });
    await nonOwnerSess.sendTurn('hello', cb, new AbortController().signal);
    await nonOwnerSess.stop();

    const ownerSess = await driver.startSession({
      sessionId: 's-claude-owner',
      cwd: '/tmp',
      permissionMode: 'ask',
      mcpServers,
    });
    await ownerSess.sendTurn('hello', cb, new AbortController().signal);
    await ownerSess.stop();

    expect(spawnedCmds).toHaveLength(3);

    const getAppendPrompt = (cmd: readonly string[]): string => {
      const idx = cmd.indexOf('--append-system-prompt');
      return idx >= 0 ? (cmd[idx + 1] ?? '') : '';
    };

    // Plan and non-owner sessions must NEVER attach --mcp-config or list MCP server IDs
    expect(spawnedCmds[0]).not.toContain('--mcp-config');
    expect(getAppendPrompt(spawnedCmds[0]!)).not.toContain('owner-http');
    expect(spawnedCmds[1]).not.toContain('--mcp-config');
    expect(getAppendPrompt(spawnedCmds[1]!)).not.toContain('owner-http');

    // Owner ask session attaches --mcp-config and lists MCP server IDs
    expect(spawnedCmds[2]).toContain('--mcp-config');
    expect(getAppendPrompt(spawnedCmds[2]!)).toContain('owner-http');
  });
});
