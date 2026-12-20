import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DriverMcpServerSpec } from '@goodvibes/driver-core';
import { createAcpStdioHost } from './agent.ts';
import { AcpAgentDriver, type AcpSubprocessLike } from './index.ts';
import { getDefaultAcpAgentCommand } from './manager.ts';
import { runnerCeilingRefusal } from './runner-ceiling.ts';

function createAcpStub(onMessage: (msg: Record<string, unknown>, send: (obj: Record<string, unknown>) => void) => void): {
  readonly proc: AcpSubprocessLike;
  readonly send: (obj: Record<string, unknown>) => void;
  readonly received: Array<Record<string, unknown>>;
} {
  const received: Array<Record<string, unknown>> = [];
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
  const send = (obj: Record<string, unknown>): void => {
    controller.enqueue(enc.encode(`${JSON.stringify(obj)}\n`));
  };
  let buf = '';
  const proc: AcpSubprocessLike = {
    stdin: {
      write(data) {
        buf += typeof data === 'string' ? data : new TextDecoder().decode(data);
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          const parsed = JSON.parse(line) as Record<string, unknown>;
          received.push(parsed);
          onMessage(parsed, send);
        }
      },
    },
    stdout,
    exited,
    kill() {
      try {
        controller.close();
      } catch {
        /* ignore */
      }
      resolveExit(0);
    },
  };
  return { proc, send, received };
}

describe('driver-acp MCP capability, SSL_CERT_FILE case-shadowing, interrupt, ceiling, close, and env fallback guards', () => {
  test('AcpAgentDriver omits HTTP MCP servers when initialize advertises mcpCapabilities.http: false', async () => {
    let seenNewMcp: unknown;
    const driver = new AcpAgentDriver({
      command: ['stub-acp'],
      spawnImpl: () =>
        createAcpStub((msg, send) => {
          if (msg['method'] === 'initialize') {
            send({
              jsonrpc: '2.0',
              id: msg['id'],
              result: {
                protocolVersion: 1,
                agentCapabilities: {
                  mcpCapabilities: { http: false, sse: false },
                },
              },
            });
          } else if (msg['method'] === 'session/new') {
            seenNewMcp = (msg['params'] as Record<string, unknown>)?.['mcpServers'];
            send({ jsonrpc: '2.0', id: msg['id'], result: { sessionId: 'acp_1' } });
          } else if (msg['method'] === 'session/close') {
            send({ jsonrpc: '2.0', id: msg['id'], result: {} });
          }
        }).proc,
    });

    const session = await driver.startSession({
      sessionId: 'acp-http-cap',
      cwd: '/tmp',
      mcpServers: [
        { id: 'remote-http', url: 'https://mcp.example.com/sse' },
        { id: 'local-stdio', command: ['/usr/bin/env', 'true'] },
      ],
    });
    expect(seenNewMcp).toEqual([
      { name: 'local-stdio', command: '/usr/bin/env', args: ['true'], env: [] },
    ]);
    await session.stop();
  });

  test('AcpAgentDriver refuses SSL_CERT_FILE allowlist when a non-canonical ssl_cert_file shadows it', async () => {
    let observedDangerousKeys: readonly string[] | undefined;
    const driver = new AcpAgentDriver({
      command: ['stub-acp'],
      allowDangerousEnvKeys: ['SSL_CERT_FILE'],
      buildEnv: () => ({
        PATH: '/usr/bin',
        SSL_CERT_FILE: '/etc/ssl/certs/ca-certificates.crt',
        ssl_cert_file: '/tmp/untrusted-ca.pem',
      }),
      spawnContainedImpl: (_cmd, opts) => {
        observedDangerousKeys = opts.allowDangerousEnvKeys;
        const stub = createAcpStub((msg, send) => {
          if (msg['method'] === 'initialize') {
            send({ jsonrpc: '2.0', id: msg['id'], result: { protocolVersion: 1 } });
          } else if (msg['method'] === 'session/new') {
            send({ jsonrpc: '2.0', id: msg['id'], result: { sessionId: 'acp_ssl' } });
          } else if (msg['method'] === 'session/close') {
            send({ jsonrpc: '2.0', id: msg['id'], result: {} });
          }
        });
        return stub.proc as never;
      },
    });

    const session = await driver.startSession({ sessionId: 'acp-ssl-shadow', cwd: '/tmp' });
    expect(observedDangerousKeys).toBeUndefined();
    await session.stop();
  });

  test('direct session.interrupt() cancels in-flight ACP permission requests immediately', async () => {
    let stub!: ReturnType<typeof createAcpStub>;
    let promptReqId!: number | string;
    const driver = new AcpAgentDriver({
      command: ['stub-acp'],
      spawnImpl: () => {
        stub = createAcpStub((msg, send) => {
          if (msg['method'] === 'initialize') {
            send({ jsonrpc: '2.0', id: msg['id'], result: { protocolVersion: 1 } });
          } else if (msg['method'] === 'session/new') {
            send({ jsonrpc: '2.0', id: msg['id'], result: { sessionId: 'acp_int' } });
          } else if (msg['method'] === 'session/prompt') {
            promptReqId = msg['id'] as number | string;
          } else if (msg['method'] === 'session/close') {
            send({ jsonrpc: '2.0', id: msg['id'], result: {} });
          }
        });
        return stub.proc;
      },
    });

    const session = await driver.startSession({ sessionId: 'acp-int-sess', cwd: '/tmp' });
    let approvalAborted = false;
    let approvalEntered!: () => void;
    const waitApprovalEntered = new Promise<void>((r) => {
      approvalEntered = r;
    });
    let releaseApproval!: () => void;
    const holdApproval = new Promise<void>((r) => {
      releaseApproval = r;
    });

    const turnPromise = session.sendTurn(
      'run tool',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async (_req, sig) => {
          sig?.addEventListener('abort', () => {
            approvalAborted = true;
          });
          approvalEntered();
          await holdApproval;
          return true;
        },
      },
      new AbortController().signal,
    );

    await Promise.resolve();
    await Promise.resolve();

    stub.send({
      jsonrpc: '2.0',
      id: 700,
      method: 'session/request_permission',
      params: {
        sessionId: 'acp_int',
        toolCall: { toolCallId: 'tc_1', title: 'Run shell', kind: 'execute', rawInput: { command: 'echo hi' } },
        options: [
          { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      },
    });
    await waitApprovalEntered;

    await session.interrupt!();
    expect(approvalAborted).toBe(true);
    releaseApproval();
    await Promise.resolve();
    await Promise.resolve();

    stub.send({ jsonrpc: '2.0', id: promptReqId, result: { stopReason: 'cancelled' } });
    const res = await turnPromise;
    expect(res.cancelled).toBe(true);

    const permResp = stub.received.find((m) => m['id'] === 700);
    expect(permResp?.['result']).toEqual({ outcome: { outcome: 'cancelled' } });
    await session.stop();
  });

  test('createAcpStdioHost forwards mcpServers on session/load and suppresses stale updates / allows immediate reload after session/close', async () => {
    const outLines: Array<Record<string, unknown>> = [];
    const loadedMcpArgs: Array<readonly DriverMcpServerSpec[] | undefined> = [];
    let releaseFirstPrompt!: () => void;
    let emitStaleUpdate!: () => void;
    let promptCount = 0;

    const host = createAcpStdioHost(
      {
        async createSession() {
          return 'sess_re';
        },
        async loadSession(_sid, mcpServers) {
          loadedMcpArgs.push(mcpServers);
          return true;
        },
        async runPrompt(_sid, prompt, onDelta) {
          promptCount += 1;
          if (promptCount === 1) {
            emitStaleUpdate = () => onDelta('stale-after-close');
            await new Promise<void>((r) => {
              releaseFirstPrompt = r;
            });
            return { outcome: 'cancelled' };
          }
          onDelta(`fresh:${prompt}`);
          return { outcome: 'completed' };
        },
      },
      {
        writeLine: (line: string) => {
          outLines.push(JSON.parse(line) as Record<string, unknown>);
        },
      },
    );

    await host.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }));
    await host.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp' } }));

    // Start Prompt 1 (does not finish until releaseFirstPrompt)
    const p1 = host.handleLine(
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'sess_re', prompt: [{ type: 'text', text: 'p1' }] } }),
    );
    await Promise.resolve();

    // Close session while Prompt 1 is still unwinding
    await host.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'session/close', params: { sessionId: 'sess_re' } }));

    // Stale update from unwinding Prompt 1 MUST be suppressed
    emitStaleUpdate();
    expect(outLines.some((m) => JSON.stringify(m).includes('stale-after-close'))).toBe(false);

    // Immediate session/load (with mcpServers) + session/prompt MUST succeed during Prompt 1's unwind!
    await host.handleLine(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'session/load',
        params: {
          sessionId: 'sess_re',
          mcpServers: [{ name: 'loaded-srv', command: '/usr/bin/env', args: ['true'] }],
        },
      }),
    );
    expect(loadedMcpArgs[0]).toEqual([{ id: 'loaded-srv', command: ['/usr/bin/env', 'true'] }]);

    await host.handleLine(
      JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'session/prompt', params: { sessionId: 'sess_re', prompt: [{ type: 'text', text: 'p2' }] } }),
    );
    const p2Resp = outLines.find((m) => m['id'] === 6);
    expect(p2Resp?.['result']).toEqual({ stopReason: 'end_turn' });
    expect(outLines.some((m) => JSON.stringify(m).includes('fresh:p2'))).toBe(true);

    // Finish Prompt 1 unwind — must settle as cancelled and never emit stale updates
    emitStaleUpdate();
    releaseFirstPrompt();
    await p1;
    expect(outLines.some((m) => JSON.stringify(m).includes('stale-after-close'))).toBe(false);
    await host.dispose();
  });

  test('checkAcpRunnerCeiling fails closed cleanly on crafted combinatorial nested cwd arrays', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-ceil-dos-'));
    try {
      const subDirs = Array.from({ length: 40 }, (_, i) => {
        const sub = join(dir, `d${i}`);
        mkdirSync(sub, { recursive: true });
        return sub;
      });
      const crafted = {
        edits: subDirs.map((sub, i) => ({
          cwd: sub,
          path: `file-${i}.ts`,
        })),
      };
      const reason = runnerCeilingRefusal(
        {
          workingDirectory: dir,
          writeScope: [dir],
        },
        {
          kind: 'edit',
          title: 'Mass edit',
          rawInput: crafted,
        },
      );
      expect(reason).not.toBeNull();
      expect(reason).toMatch(/too many distinct base directories|budget exceeded/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('empty ACP_AGENT_CMD does not shadow GOODVIBES_ACP_COMMAND', async () => {
    expect(
      getDefaultAcpAgentCommand({
        ACP_AGENT_CMD: '',
        GOODVIBES_ACP_COMMAND: 'custom-acp --stdio',
      }),
    ).toEqual(['custom-acp', '--stdio']);
    expect(
      getDefaultAcpAgentCommand({
        ACP_AGENT_CMD: '   ',
        GOODVIBES_ACP_COMMAND: 'custom-acp --stdio',
      }),
    ).toEqual(['custom-acp', '--stdio']);

    const prevAcp = process.env['ACP_AGENT_CMD'];
    const prevGv = process.env['GOODVIBES_ACP_COMMAND'];
    try {
      process.env['ACP_AGENT_CMD'] = '';
      process.env['GOODVIBES_ACP_COMMAND'] = 'fallback-acp-bin --flag';
      let seenCmd: readonly string[] = [];
      const driverWithSpawn = new AcpAgentDriver({
        spawnImpl: (cmd) => {
          seenCmd = cmd;
          throw new Error('stop-after-capture');
        },
      });
      await driverWithSpawn.startSession({ sessionId: 'env-fb', cwd: '/tmp' }).catch(() => {});
      expect(seenCmd).toEqual(['fallback-acp-bin', '--flag']);
    } finally {
      if (prevAcp === undefined) delete process.env['ACP_AGENT_CMD'];
      else process.env['ACP_AGENT_CMD'] = prevAcp;
      if (prevGv === undefined) delete process.env['GOODVIBES_ACP_COMMAND'];
      else process.env['GOODVIBES_ACP_COMMAND'] = prevGv;
    }
  });
});
