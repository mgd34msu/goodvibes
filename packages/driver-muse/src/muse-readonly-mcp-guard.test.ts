import { describe, expect, test } from 'bun:test';
import type { MuseSubprocessLike } from './index.ts';
import { StrictMuseDriver as MuseAgentDriver } from './strict-stand-in.ts';

function makeStubMuseDriver(
  onRpc: (method: string, params: Record<string, unknown>) => void,
): MuseAgentDriver {
  return new MuseAgentDriver({
    spawnImpl: (): MuseSubprocessLike => {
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
        pid: 6161,
        stdin: {
          write(chunk: string | Uint8Array): number {
            const text = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
            buf += text;
            const lines = buf.split('\n');
            buf = lines.pop() ?? '';
            for (const line of lines) {
              if (!line.trim()) continue;
              const msg = JSON.parse(line) as Record<string, unknown>;
              const method = String(msg['method'] ?? '');
              const params = (msg['params'] as Record<string, unknown>) ?? {};
              onRpc(method, params);
              if (method === 'initialize') {
                emit({ jsonrpc: '2.0', id: msg['id'], result: { grantedCapabilities: ['sessionMcp'] } });
              } else if (method === 'session/start' || method === 'session/resume') {
                emit({ jsonrpc: '2.0', id: msg['id'], result: { sessionId: 'muse-1' } });
              } else if (method === 'session/setApprovalMode') {
                emit({ jsonrpc: '2.0', id: msg['id'], result: { ok: true } });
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

describe('Muse read-only MCP suppression', () => {
  test('omits sessionMcp capability and config.mcpServers only in non-owner sessions', async () => {
    const calls: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = [];
    const driver = makeStubMuseDriver((method, params) => calls.push({ method, params }));
    const mcpServers = [
      { id: 'owner-http', url: 'https://mcp.example.com', headers: { 'x-api-key': 'dummy-header-val' } },
      { id: 'owner-stdio', command: ['node', 'mcp-server.js'] },
    ];

    const planSess = await driver.startSession({
      sessionId: 's-muse-plan',
      cwd: '/tmp',
      permissionMode: 'plan',
      mcpServers,
    });
    await planSess.stop();

    const nonOwnerSess = await driver.startSession({
      sessionId: 's-muse-nonowner',
      cwd: '/tmp',
      permissionMode: 'ask',
      turnInputParty: { party: 'other', who: 'peer' },
      resumeSessionId: 'prev-muse-1',
      mcpServers,
    });
    await nonOwnerSess.stop();

    const ownerSess = await driver.startSession({
      sessionId: 's-muse-owner',
      cwd: '/tmp',
      permissionMode: 'ask',
      mcpServers,
    });
    await ownerSess.stop();

    const inits = calls.filter((c) => c.method === 'initialize');
    const starts = calls.filter((c) => c.method === 'session/start' || c.method === 'session/resume');
    expect(inits).toHaveLength(3);
    expect(starts).toHaveLength(3);

    // Plan keeps the servers; non-owner: zero sessionMcp capability and zero config.mcpServers
    expect((inits[0]?.params['capabilities'] as Record<string, unknown>)['requestedCapabilities']).toEqual(['sessionMcp']);
    expect(starts[0]?.params['config']).toBeDefined();
    expect((inits[1]?.params['capabilities'] as Record<string, unknown>)['requestedCapabilities']).toEqual([]);
    expect(starts[1]?.params['config']).toBeUndefined();

    // Owner ask mode: sessionMcp capability requested and config.mcpServers forwarded
    expect((inits[2]?.params['capabilities'] as Record<string, unknown>)['requestedCapabilities']).toEqual(['sessionMcp']);
    expect(starts[2]?.params['config']).toBeDefined();
  });
});
