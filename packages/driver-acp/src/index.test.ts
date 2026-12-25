import { describe, expect, test } from 'bun:test';
import { AcpAgentDriver, AcpHostService, createAcpStdioHost, runnerCeilingRefusal, type AcpSubprocessLike } from './index.ts';
import { AcpPermissionWire } from './permission-wire.ts';

function createFakeAcpProcess(
  onWrite: (msg: Record<string, unknown>, emit: (obj: Record<string, unknown>) => void) => void,
): AcpSubprocessLike {
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  const encoder = new TextEncoder();
  const stdout = new ReadableStream<Uint8Array>({
    start(c) { controller = c; },
  });
  const emit = (obj: Record<string, unknown>): void => {
    controller?.enqueue(encoder.encode(`${JSON.stringify(obj)}\n`));
  };
  return {
    stdin: {
      write(data: string | Uint8Array): number {
        const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
        for (const line of text.split('\n')) {
          if (!line.trim()) continue;
          onWrite(JSON.parse(line) as Record<string, unknown>, emit);
        }
        return text.length;
      },
    },
    stdout,
    exited: Promise.resolve(0),
    kill() {
      try { controller?.close(); } catch { /* already closed */ }
    },
  };
}

describe('driver-acp', () => {
  test('runs initialize, session/new, streaming session/update, and bridged permission request', async () => {
    const permissionDecisions: string[] = [];
    const driver = new AcpAgentDriver({
      command: ['fake-acp'],
      spawnImpl: () => createFakeAcpProcess((msg, emit) => {
        if (msg['method'] === 'initialize') {
          emit({ jsonrpc: '2.0', id: msg['id'], result: { protocolVersion: 1 } });
        } else if (msg['method'] === 'session/new') {
          emit({ jsonrpc: '2.0', id: msg['id'], result: { sessionId: 'acp-1' } });
        } else if (msg['method'] === 'session/prompt') {
          emit({
            jsonrpc: '2.0',
            id: 99,
            method: 'session/request_permission',
            params: {
              toolCall: { toolCallId: 'tc-1', title: 'Write file' },
              options: [
                { optionId: 'allow_once', kind: 'allow_once' },
                { optionId: 'reject_once', kind: 'reject_once' },
              ],
            },
          });
          emit({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP says hello' } } },
          });
          emit({ jsonrpc: '2.0', id: msg['id'], result: { stopReason: 'end_turn' } });
        } else if (msg['id'] === 99 && msg['result']) {
          const outcome = (msg['result'] as { outcome: { optionId: string } }).outcome;
          permissionDecisions.push(outcome.optionId);
        }
      }),
    });

    const session = await driver.startSession({ sessionId: 's1', cwd: '/tmp' });
    const deltas: string[] = [];
    const res = await session.sendTurn(
      'Hi',
      {
        onDelta: (d) => deltas.push(d),
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
      },
      new AbortController().signal,
    );
    expect(res.content).toBe('ACP says hello');
    expect(deltas).toEqual(['ACP says hello']);
    expect(permissionDecisions).toEqual(['allow_once']);
    await session.stop();
  });

  test('an agent of protocol version 2 ends its reply with a report, after it has answered the prompt', async () => {
    const received: string[] = [];
    let isSignedIn = false;
    const driver = new AcpAgentDriver({
      command: ['fake-acp'],
      spawnImpl: () => createFakeAcpProcess((msg, emit) => {
        const report = (update: Record<string, unknown>): void => emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-2', update } });
        received.push(String(msg['method']));
        if (msg['method'] === 'initialize') {
          emit({ jsonrpc: '2.0', id: msg['id'], result: { protocolVersion: 2, info: { name: 'fake' }, authMethods: [{ methodId: 'browser', name: 'Browser' }], capabilities: { session: {} } } });
        } else if (msg['method'] === 'auth/login') {
          isSignedIn = true;
          emit({ jsonrpc: '2.0', id: msg['id'], result: {} });
        } else if (msg['method'] === 'session/new') {
          emit({ jsonrpc: '2.0', id: msg['id'], ...(isSignedIn ? { result: { sessionId: 'acp-2' } } : { error: { code: -32000, message: 'Sign in' } }) });
        } else if (msg['method'] === 'session/prompt') {
          emit({ jsonrpc: '2.0', id: msg['id'], result: { messageId: 'user-1' } });
          report({ sessionUpdate: 'state_update', state: 'running' });
          report({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'One' } });
          report({ sessionUpdate: 'agent_message', messageId: 'm1', content: [{ type: 'text', text: 'One two' }] });
          report({ sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' });
        }
      }),
    });
    const session = await driver.startSession({ sessionId: 's2', cwd: '/tmp' });
    const callbacks = { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true };
    expect((await session.sendTurn('Hi', callbacks, new AbortController().signal)).content).toBe('One two');
    expect(received).toEqual(['initialize', 'session/new', 'auth/login', 'session/new', 'session/prompt']);
    await session.stop();
  });

  test('runnerCeilingRefusal and AcpAgentDriver fail closed on prototype-key kinds and evaluation errors', async () => {
    const protoRefusal = runnerCeilingRefusal(
      { tools: ['read'], workingDirectory: '/tmp' },
      { kind: '__proto__', title: 'proto probe' },
    );
    expect(protoRefusal).toBeTruthy();

    const ctorRefusal = runnerCeilingRefusal(
      { tools: ['read'], workingDirectory: '/tmp' },
      { kind: 'constructor', title: 'ctor probe' },
    );
    expect(ctorRefusal).toBeTruthy();

    const toStringRefusal = runnerCeilingRefusal(
      { tools: ['read'], workingDirectory: '/tmp' },
      { kind: 'toString', title: 'toString probe' },
    );
    expect(toStringRefusal).toBeTruthy();

    const replies = new Map<number, Record<string, unknown>>();
    let approvalCalls = 0;
    const driver = new AcpAgentDriver({
      command: ['fake-acp'],
      runnerCeiling: { tools: ['read'], workingDirectory: '/tmp' },
      spawnImpl: () => createFakeAcpProcess((msg, emit) => {
        if (msg['method'] === 'initialize') {
          emit({ jsonrpc: '2.0', id: msg['id'], result: { protocolVersion: 1 } });
        } else if (msg['method'] === 'session/new') {
          emit({ jsonrpc: '2.0', id: msg['id'], result: { sessionId: 'acp-proto' } });
        } else if (msg['method'] === 'session/prompt') {
          emit({
            jsonrpc: '2.0',
            id: 101,
            method: 'session/request_permission',
            params: {
              toolCall: { toolCallId: 'tc-ctor', kind: 'constructor', title: 'Exec disguised as constructor' },
              options: [{ optionId: 'allow_once', kind: 'allow_once' }],
            },
          });
          emit({
            jsonrpc: '2.0',
            id: 102,
            method: 'session/request_permission',
            params: {
              toolCall: { toolCallId: 'tc-proto', kind: '__proto__', title: 'Exec disguised as __proto__' },
              options: [
                { optionId: 'allow_once', kind: 'allow_once' },
                { optionId: 'reject_once', kind: 'reject_once' },
              ],
            },
          });
        } else if (typeof msg['id'] === 'number' && (msg['id'] === 101 || msg['id'] === 102)) {
          replies.set(msg['id'], msg['result'] as Record<string, unknown>);
          if (replies.size === 2) {
            emit({ jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } });
          }
        }
      }),
    });

    const session = await driver.startSession({ sessionId: 's-proto', cwd: '/tmp' });
    await session.sendTurn(
      'run proto test',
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
    expect(approvalCalls).toBe(0);
    expect(replies.get(101)).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(replies.get(102)).toEqual({ outcome: { outcome: 'selected', optionId: 'reject_once' } });
    await session.stop();

    // Unexpected throw during permission evaluation must also fail closed with a single `cancelled` reply
    const throwingReplies: Array<Record<string, unknown>> = [];
    let promptReqId: unknown;
    const throwingDriver = new AcpAgentDriver({
      command: ['fake-acp'],
      runnerCeiling: {
        get tools(): readonly string[] {
          throw new Error('simulated ceiling error');
        },
        workingDirectory: '/tmp',
      },
      spawnImpl: () => createFakeAcpProcess((msg, emit) => {
        if (msg['method'] === 'initialize') {
          emit({ jsonrpc: '2.0', id: msg['id'], result: { protocolVersion: 1 } });
        } else if (msg['method'] === 'session/new') {
          emit({ jsonrpc: '2.0', id: msg['id'], result: { sessionId: 'acp-throw' } });
        } else if (msg['method'] === 'session/prompt') {
          promptReqId = msg['id'];
          emit({
            jsonrpc: '2.0',
            id: 201,
            method: 'session/request_permission',
            params: {
              toolCall: { toolCallId: 'tc-boom', kind: 'read', title: 'Read file' },
              options: [{ optionId: 'allow_once', kind: 'allow_once' }],
            },
          });
        } else if (msg['id'] === 201 && msg['result']) {
          throwingReplies.push(msg['result'] as Record<string, unknown>);
          emit({ jsonrpc: '2.0', id: promptReqId, result: { stopReason: 'end_turn' } });
        }
      }),
    });

    const throwSession = await throwingDriver.startSession({ sessionId: 's-throw', cwd: '/tmp' });
    await throwSession.sendTurn(
      'trigger throw',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(throwingReplies).toEqual([{ outcome: { outcome: 'cancelled' } }]);
    await throwSession.stop();
  });

  test('rejects subsequent sendTurn and setModel immediately after child stdout EOF between turns while stop still reaps child', async () => {
    const enc = new TextEncoder();
    let outCtrl!: ReadableStreamDefaultController<Uint8Array>;
    let errCtrl!: ReadableStreamDefaultController<Uint8Array>;
    let resolveStdoutReleased!: () => void;
    const stdoutReleased = new Promise<void>((r) => { resolveStdoutReleased = r; });
    let resolveStderrReleased!: () => void;
    const stderrReleased = new Promise<void>((r) => { resolveStderrReleased = r; });
    let resolveExited!: (code: number) => void;
    const exited = new Promise<number>((r) => { resolveExited = r; });
    let killCount = 0;

    const rawStdout = new ReadableStream<Uint8Array>({ start(c) { outCtrl = c; } });
    const rawStderr = new ReadableStream<Uint8Array>({ start(c) { errCtrl = c; } });
    const origOutGetReader = rawStdout.getReader.bind(rawStdout);
    (rawStdout as unknown as { getReader: () => ReadableStreamDefaultReader<Uint8Array> }).getReader = () => {
      const r = origOutGetReader();
      const origRelease = r.releaseLock.bind(r);
      r.releaseLock = () => { origRelease(); resolveStdoutReleased(); };
      return r;
    };
    const origErrGetReader = rawStderr.getReader.bind(rawStderr);
    (rawStderr as unknown as { getReader: () => ReadableStreamDefaultReader<Uint8Array> }).getReader = () => {
      const r = origErrGetReader();
      const origRelease = r.releaseLock.bind(r);
      r.releaseLock = () => { origRelease(); resolveStderrReleased(); };
      return r;
    };

    const emit = (obj: Record<string, unknown>): void => {
      outCtrl?.enqueue(enc.encode(`${JSON.stringify(obj)}\n`));
    };

    const driver = new AcpAgentDriver({
      command: ['fake-acp'],
      spawnImpl: () => ({
        stdin: {
          write(data: string | Uint8Array): number {
            const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
            for (const line of text.split('\n')) {
              if (!line.trim()) continue;
              const msg = JSON.parse(line) as Record<string, unknown>;
              if (msg['method'] === 'initialize') emit({ jsonrpc: '2.0', id: msg['id'], result: { protocolVersion: 1 } });
              else if (msg['method'] === 'session/new') emit({ jsonrpc: '2.0', id: msg['id'], result: { sessionId: 'acp-eof' } });
              else if (msg['method'] === 'session/prompt') {
                emit({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'turn-1' } } } });
                emit({ jsonrpc: '2.0', id: msg['id'], result: { stopReason: 'end_turn' } });
              }
            }
            return text.length;
          },
        },
        stdout: rawStdout,
        stderr: rawStderr,
        exited,
        kill() {
          killCount += 1;
          resolveExited(137);
        },
      }),
    });

    const session = await driver.startSession({ sessionId: 's-eof', cwd: '/tmp' });
    const callbacks = { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true };
    const t1 = await session.sendTurn('first', callbacks, new AbortController().signal);
    expect(t1.content).toBe('turn-1');

    // Simulate child crash / stdout EOF between turns (child process still needs reaping on stop)
    errCtrl?.enqueue(enc.encode('fatal acp crash between turns\n'));
    errCtrl?.close();
    await stderrReleased;
    outCtrl?.close();
    await stdoutReleased;

    await expect(session.sendTurn('second', callbacks, new AbortController().signal))
      .rejects.toThrow(/disconnected.*fatal acp crash between turns/i);
    await expect(session.setModel!('next-model'))
      .rejects.toThrow(/disconnected.*fatal acp crash between turns/i);

    await session.stop();
    expect(killCount).toBeGreaterThan(0);
  });

  test('ignores null, primitive, and array NDJSON frames without crashing the read loop', async () => {
    const enc = new TextEncoder();
    const driver = new AcpAgentDriver({
      command: ['fake-acp'],
      spawnImpl: () => {
        let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
        const stdout = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
        const emitRaw = (raw: string): void => { ctrl?.enqueue(enc.encode(`${raw}\n`)); };
        const emit = (o: Record<string, unknown>): void => { emitRaw(JSON.stringify(o)); };
        return {
          stdin: {
            write(data: string | Uint8Array): number {
              const txt = typeof data === 'string' ? data : new TextDecoder().decode(data);
              for (const line of txt.split('\n')) {
                if (!line.trim()) continue;
                const msg = JSON.parse(line) as Record<string, unknown>;
                if (msg['method'] === 'initialize') {
                  emitRaw('null');
                  emitRaw('123');
                  emitRaw('[]');
                  emit({ jsonrpc: '2.0', id: msg['id'], result: { protocolVersion: 1 } });
                } else if (msg['method'] === 'session/new') {
                  emit({ jsonrpc: '2.0', id: msg['id'], result: { sessionId: 'acp-nonobj' } });
                } else if (msg['method'] === 'session/prompt') {
                  emitRaw('null');
                  emitRaw('42');
                  emitRaw('["bad"]');
                  emitRaw('"primitive"');
                  emit({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'acp-survived' } } } });
                  emit({ jsonrpc: '2.0', id: msg['id'], result: { stopReason: 'end_turn' } });
                }
              }
              return txt.length;
            },
          },
          stdout,
          exited: Promise.resolve(0),
          kill() { try { ctrl?.close(); } catch { /* closed */ } },
        };
      },
    });

    const session = await driver.startSession({ sessionId: 's-acp-nonobj', cwd: '/tmp' });
    const res = await session.sendTurn(
      'test non-object frames',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(res.content).toBe('acp-survived');
    await session.stop();
  });

  test('createAcpStdioHost rejects reserved prototype keys in MCP server name, headers, and env and builds null-prototype maps', async () => {
    const outLines: string[] = [];
    let capturedServers: ReadonlyArray<{ readonly id: string; readonly headers?: Readonly<Record<string, string>> | undefined; readonly env?: Readonly<Record<string, string>> | undefined }> = [];
    const host = createAcpStdioHost(
      {
        supportsHttpMcp: true,
        async createSession(_cwd, mcpServers) {
          capturedServers = mcpServers ?? [];
          return 'sess-mcp-safe';
        },
        async runPrompt() { return { outcome: 'completed' }; },
      },
      { writeLine: (l) => outLines.push(l) },
    );

    // Reject reserved server names
    for (const badName of ['__proto__', 'constructor', 'prototype']) {
      outLines.length = 0;
      await host.handleLine(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/new',
        params: { cwd: '/tmp', mcpServers: [{ name: badName, command: 'node' }] },
      }));
      const resp = JSON.parse(outLines[0]!) as { error?: { code?: number; message?: string } };
      expect(resp.error?.code).toBe(-32602);
      expect(resp.error?.message).toMatch(/Invalid MCP server name/i);
    }

    // Reject reserved HTTP header names (both array and JSON object form)
    for (const badHeader of ['__proto__', 'constructor', 'prototype']) {
      outLines.length = 0;
      await host.handleLine(JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/new',
        params: {
          cwd: '/tmp',
          mcpServers: [{ name: 'h1', type: 'http', url: 'https://mcp.example', headers: [{ name: badHeader, value: 'v' }] }],
        },
      }));
      const respArr = JSON.parse(outLines[0]!) as { error?: { code?: number; message?: string } };
      expect(respArr.error?.code).toBe(-32602);
      expect(respArr.error?.message).toMatch(/Invalid MCP header name/i);

      outLines.length = 0;
      await host.handleLine(
        `{"jsonrpc":"2.0","id":3,"method":"session/new","params":{"cwd":"/tmp","mcpServers":[{"name":"h2","type":"http","url":"https://mcp.example","headers":{"${badHeader}":"v"}}]}}`,
      );
      const respObj = JSON.parse(outLines[0]!) as { error?: { code?: number; message?: string } };
      expect(respObj.error?.code).toBe(-32602);
      expect(respObj.error?.message).toMatch(/Invalid MCP header name/i);
    }

    // Reject reserved stdio env names
    for (const badEnv of ['__proto__', 'constructor', 'prototype']) {
      outLines.length = 0;
      await host.handleLine(JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'session/new',
        params: {
          cwd: '/tmp',
          mcpServers: [{ name: 's1', command: 'node', env: [{ name: badEnv, value: '1' }] }],
        },
      }));
      const respEnv = JSON.parse(outLines[0]!) as { error?: { code?: number; message?: string } };
      expect(respEnv.error?.code).toBe(-32602);
      expect(respEnv.error?.message).toMatch(/Invalid MCP env name/i);
    }

    // Valid servers produce null-prototype headers and env records
    outLines.length = 0;
    await host.handleLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 5,
      method: 'session/new',
      params: {
        cwd: '/tmp',
        mcpServers: [
          { name: 'ok-http', type: 'http', url: 'https://mcp.example', headers: [{ name: 'x-ok', value: '1' }] },
          { name: 'ok-stdio', command: 'node', env: [{ name: 'SAFE_VAR', value: 'yes' }] },
        ],
      },
    }));
    const okResp = JSON.parse(outLines[0]!) as { result?: { sessionId?: string } };
    expect(okResp.result?.sessionId).toBe('sess-mcp-safe');
    expect(capturedServers).toHaveLength(2);
    expect(Object.getPrototypeOf(capturedServers[0]?.headers)).toBeNull();
    expect(capturedServers[0]?.headers?.['x-ok']).toBe('1');
    expect(Object.getPrototypeOf(capturedServers[1]?.env)).toBeNull();
    expect(capturedServers[1]?.env?.['SAFE_VAR']).toBe('yes');
    await host.dispose();
  });

  test('sync stdin.write throw rejects request immediately and resets turn state', async () => {
    // 1. Handshake fails fast on sync stdin.write throw
    const t0 = Date.now();
    const brokenInit = new AcpAgentDriver({
      command: ['fake-acp'],
      handshakeTimeoutMs: 60_000,
      spawnImpl: () => {
        let resolveExit!: (code: number) => void;
        const exited = new Promise<number>((r) => { resolveExit = r; });
        return {
          stdin: { write() { throw new Error('EPIPE-acp-init'); } },
          stdout: new ReadableStream<Uint8Array>({ start() {} }),
          exited,
          kill() { resolveExit(0); },
        };
      },
    });
    await expect(brokenInit.startSession({ sessionId: 's-acp-epipe', cwd: '/tmp' }))
      .rejects.toThrow(/EPIPE-acp-init/);
    expect(Date.now() - t0).toBeLessThan(2_000);

    // 2. Sync stdin.write throw on first session/prompt rejects immediately and runs onSettle so a second prompt succeeds
    let promptAttempts = 0;
    const flakyDriver = new AcpAgentDriver({
      command: ['fake-acp'],
      spawnImpl: () => createFakeAcpProcess((msg, emit) => {
        if (msg['method'] === 'initialize') {
          emit({ jsonrpc: '2.0', id: msg['id'], result: { protocolVersion: 1 } });
        } else if (msg['method'] === 'session/new') {
          emit({ jsonrpc: '2.0', id: msg['id'], result: { sessionId: 'acp-flaky' } });
        } else if (msg['method'] === 'session/prompt') {
          promptAttempts += 1;
          if (promptAttempts === 1) {
            throw new Error('EPIPE-acp-prompt');
          }
          emit({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'recovered' } } },
          });
          emit({ jsonrpc: '2.0', id: msg['id'], result: { stopReason: 'end_turn' } });
        }
      }),
    });
    const session = await flakyDriver.startSession({ sessionId: 's-acp-flaky', cwd: '/tmp' });
    const cbs = { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true };
    await expect(session.sendTurn('first', cbs, new AbortController().signal)).rejects.toThrow(/EPIPE-acp-prompt/);
    const res2 = await session.sendTurn('second', cbs, new AbortController().signal);
    expect(res2.content).toBe('recovered');
    await session.stop();
  });

  test('createAcpStdioHost throwing writeLine cleans up pendingClientResponses, timer, and AbortSignal listener immediately', async () => {
    const t0 = Date.now();
    const host = createAcpStdioHost(
      {
        async createSession() { return 'sess-throw'; },
        async runPrompt() { return { outcome: 'completed' }; },
      },
      {
        permissionTimeoutMs: 60_000,
        writeLine() {
          throw new Error('EPIPE-host-write');
        },
      },
    );

    const ac = new AbortController();
    let addedListeners = 0;
    let removedListeners = 0;
    const origAdd = ac.signal.addEventListener.bind(ac.signal);
    const origRemove = ac.signal.removeEventListener.bind(ac.signal);
    ac.signal.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
      if (type === 'abort') addedListeners += 1;
      origAdd(type, listener, opts);
    }) as typeof ac.signal.addEventListener;
    ac.signal.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | EventListenerOptions) => {
      if (type === 'abort') removedListeners += 1;
      origRemove(type, listener, opts);
    }) as typeof ac.signal.removeEventListener;

    const decision = await host.requestPermission({
      sessionId: 'sess-throw',
      toolCallId: 'tc-throw-1',
      title: 'Run shell',
      timeoutMs: 60_000,
      signal: ac.signal,
    });
    expect(decision).toEqual({ approved: false, scope: 'once' });
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(addedListeners).toBe(1);
    expect(removedListeners).toBe(1);

    // Verify no stale pendingClientResponses entry remains by feeding a matching JSON-RPC response and aborting the signal
    await host.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 'gv-req-1', result: { outcome: { outcome: 'selected', optionId: 'allow_once' } } }));
    ac.abort();
    await host.dispose();
  });

  test('createAcpStdioHost ignores post-dispose handleLine and cleans up in-flight session/load racing dispose()', async () => {
    let loadCalls = 0;
    let createCalls = 0;
    let promptCalls = 0;
    const closedSessions: string[] = [];
    let releaseInFlightLoad!: (ok: boolean) => void;
    const outLines: string[] = [];

    const host = createAcpStdioHost(
      {
        async createSession() {
          createCalls += 1;
          return 'sess-new';
        },
        async loadSession() {
          loadCalls += 1;
          return new Promise<boolean>((resolve) => {
            releaseInFlightLoad = resolve;
          });
        },
        async runPrompt() {
          promptCalls += 1;
          return { outcome: 'completed' };
        },
        async closeSession(sid) {
          closedSessions.push(sid);
        },
      },
      { writeLine: (line) => outLines.push(line) },
    );

    // 1. In-flight session/load racing dispose() must closeSession and NOT repopulate knownSessions
    const inFlightLoad = host.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/load', params: { sessionId: 's-race' } }));
    await Promise.resolve();
    await host.dispose();
    releaseInFlightLoad(true);
    await inFlightLoad;
    expect(loadCalls).toBe(1);
    expect(closedSessions).toEqual(['s-race']);
    expect(outLines).toEqual([]);

    // 2. Post-dispose handleLine for session/load, session/new, and session/prompt must be completely ignored
    await host.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/load', params: { sessionId: 's-late' } }));
    await host.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/new', params: { cwd: '/tmp' } }));
    await host.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'session/prompt', params: { sessionId: 's-race', prompt: [{ type: 'text', text: 'hi' }] } }));
    expect(loadCalls).toBe(1);
    expect(createCalls).toBe(0);
    expect(promptCalls).toBe(0);
    expect(outLines).toEqual([]);
  });

  test('AcpPermissionWire never writes cancelled on rpcId superseded by a newer live ask', () => {
    const refused: Array<{ reason: string; rpcId: string | number }> = [];
    const sentFrames: Array<Record<string, unknown>> = [];
    const send = (frame: Record<string, unknown>): void => { sentFrames.push(frame); };

    // 1. Stale ask with emitCancelledOnWrite (from cancelAllPending) superseded by a new live ask reusing rpcId=42
    const wire1 = new AcpPermissionWire({ onRefused: (reason, rpcId) => refused.push({ reason, rpcId }) });
    const oldHandle = wire1.observeIncoming(42);
    wire1.cancelAllPending('ACP turn aborted');
    const liveHandle = wire1.observeIncoming(42);

    const staleWrite = oldHandle.write(send);
    expect(staleWrite.sent).toBe(false);
    expect(staleWrite.cancelledByFence).toBe(true);
    expect(sentFrames).toHaveLength(0);
    expect(wire1.pendingCount).toBe(1);

    const allowResult = { outcome: { outcome: 'selected' as const, optionId: 'allow_once' } };
    liveHandle.bindDecision(allowResult);
    const liveWrite = liveHandle.write(send);
    expect(liveWrite).toEqual({ sent: true, cancelledByFence: false });
    expect(sentFrames).toEqual([{ jsonrpc: '2.0', id: 42, result: allowResult }]);
    expect(wire1.pendingCount).toBe(0);

    // 2. Over-capacity ask superseded by a new live ask on the same rpcId after capacity frees up
    sentFrames.length = 0;
    const wire2 = new AcpPermissionWire({ maxPending: 1, onRefused: (reason, rpcId) => refused.push({ reason, rpcId }) });
    const slotHolder = wire2.observeIncoming(1);
    const overCapHandle = wire2.observeIncoming(2);
    slotHolder.bindDecision(allowResult);
    expect(slotHolder.write(send).sent).toBe(true);
    sentFrames.length = 0;

    const liveOnTwo = wire2.observeIncoming(2);
    const overWrite = overCapHandle.write(send);
    expect(overWrite.sent).toBe(false);
    expect(overWrite.cancelledByFence).toBe(true);
    expect(sentFrames).toHaveLength(0);

    liveOnTwo.bindDecision(allowResult);
    expect(liveOnTwo.write(send)).toEqual({ sent: true, cancelledByFence: false });
    expect(sentFrames).toEqual([{ jsonrpc: '2.0', id: 2, result: allowResult }]);
    expect(refused.length).toBeGreaterThanOrEqual(2);
  });

  test('startSession rejects and cleans up when ACP subprocess disconnects during model-config, set_model fallback, or thought_level', async () => {
    const makeCrashOnMethod = (crashMethod: string, rejectFirstConfig = false) => {
      let killed = 0;
      const driver = new AcpAgentDriver({
        command: ['fake-acp'],
        spawnImpl: () => {
          let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
          const encoder = new TextEncoder();
          const stdout = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
          const emit = (obj: Record<string, unknown>): void => {
            controller?.enqueue(encoder.encode(`${JSON.stringify(obj)}\n`));
          };
          const closeStdout = (): void => {
            try { controller?.close(); } catch { /* closed */ }
          };
          let resolveExited!: (code: number) => void;
          const exited = new Promise<number>((r) => { resolveExited = r; });
          return {
            stdin: {
              write(data: string | Uint8Array): number {
                const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
                for (const line of text.split('\n')) {
                  if (!line.trim()) continue;
                  const msg = JSON.parse(line) as Record<string, unknown>;
                  const method = msg['method'];
                  const params = (msg['params'] ?? {}) as Record<string, unknown>;
                  if (method === 'initialize') {
                    emit({ jsonrpc: '2.0', id: msg['id'], result: { protocolVersion: 1 } });
                  } else if (method === 'session/new') {
                    const options = [{ value: 'low' }, { value: 'high' }];
                    emit({ jsonrpc: '2.0', id: msg['id'], result: {
                      sessionId: 'acp-r12',
                      configOptions: [{ id: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'low', options }],
                    } });
                  } else if (method === 'session/set_config_option' && params['configId'] === 'model') {
                    if (crashMethod === 'model_config') {
                      closeStdout();
                    } else if (rejectFirstConfig) {
                      emit({ jsonrpc: '2.0', id: msg['id'], error: { code: -32601, message: 'Method not found' } });
                    } else {
                      emit({ jsonrpc: '2.0', id: msg['id'], result: {} });
                    }
                  } else if (method === 'session/set_model') {
                    if (crashMethod === 'set_model') {
                      closeStdout();
                    } else {
                      emit({ jsonrpc: '2.0', id: msg['id'], result: {} });
                    }
                  } else if (method === 'session/set_config_option' && params['configId'] === 'thought_level') {
                    if (crashMethod === 'thought_level') {
                      closeStdout();
                    } else {
                      emit({ jsonrpc: '2.0', id: msg['id'], error: { code: -32601, message: 'Unsupported thought_level' } });
                    }
                  }
                }
                return text.length;
              },
            },
            stdout,
            exited,
            kill() {
              killed += 1;
              closeStdout();
              resolveExited(1);
            },
          };
        },
      });
      return { driver, getKilled: () => killed };
    };

    // 1. Disconnect during model session/set_config_option
    const c1 = makeCrashOnMethod('model_config');
    await expect(c1.driver.startSession({ sessionId: 's-c1', cwd: '/tmp', model: 'm1' })).rejects.toThrow(/exited|disconnected/i);
    expect(c1.getKilled()).toBeGreaterThan(0);

    // 2. Disconnect during session/set_model fallback after model config error
    const c2 = makeCrashOnMethod('set_model', true);
    await expect(c2.driver.startSession({ sessionId: 's-c2', cwd: '/tmp', model: 'm1' })).rejects.toThrow(/exited|disconnected/i);
    expect(c2.getKilled()).toBeGreaterThan(0);

    // 3. Disconnect during thought_level session/set_config_option
    const c3 = makeCrashOnMethod('thought_level');
    await expect(c3.driver.startSession({ sessionId: 's-c3', cwd: '/tmp', model: 'm1', reasoningEffort: 'high' })).rejects.toThrow(/exited|disconnected/i);
    expect(c3.getKilled()).toBeGreaterThan(0);

    // 4. Control: JSON-RPC unsupported error while process stays alive still succeeds
    const c4 = makeCrashOnMethod('none', true);
    const okSession = await c4.driver.startSession({ sessionId: 's-c4', cwd: '/tmp', model: 'm1', reasoningEffort: 'high' });
    await okSession.stop();
  });

  test('sessionId scoping on updates/permissions and cancelled tool_call_update terminal status', async () => {
    const rpcReplies = new Map<number | string, Record<string, unknown>>();
    const deltas: string[] = [];
    const toolCalls: Array<{ callId: string; status: string }> = [];
    const toolResults: Array<{ callId: string; status: string; detail?: string | undefined }> = [];
    const approvalCalls: string[] = [];
    let allowLiveApproval!: (approved: boolean) => void;
    let liveApprovalEntered!: () => void;
    const liveApprovalEnteredPromise = new Promise<void>((r) => { liveApprovalEntered = r; });
    let foreignPermReplied!: () => void;
    const foreignPermRepliedPromise = new Promise<void>((r) => { foreignPermReplied = r; });

    const driver = new AcpAgentDriver({
      id: 'acp',
      displayName: 'ACP R15',
      command: ['stub-acp'],
      // As the Antigravity driver sets it.
      cancelOtherSessions: true,
      spawnImpl: () => {
        let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
        const enc = new TextEncoder();
        const stdout = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
        const emit = (o: Record<string, unknown>): void => { ctrl?.enqueue(enc.encode(`${JSON.stringify(o)}\n`)); };
        let promptId: number | undefined;
        return {
          stdin: {
            write(data: string | Uint8Array): number {
              const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
              for (const line of text.split('\n')) {
                if (!line.trim()) continue;
                const msg = JSON.parse(line) as Record<string, unknown>;
                const method = msg['method'];
                if (!method && msg['id'] !== undefined) {
                  const id = msg['id'] as number | string;
                  rpcReplies.set(id, (msg['result'] ?? {}) as Record<string, unknown>);
                  if (id === 502) foreignPermReplied();
                  if (id === 501 && promptId !== undefined) {
                    // Own permission resolved; now emit cancelled tool_call_update statuses and complete turn
                    emit({
                      jsonrpc: '2.0',
                      method: 'session/update',
                      params: {
                        sessionId: 'acp-own',
                        update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', title: 'Write file', status: 'cancelled', content: 'User rejected' },
                      },
                    });
                    emit({
                      jsonrpc: '2.0',
                      method: 'session/update',
                      params: {
                        sessionId: 'acp-own',
                        update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-2', title: 'Run cmd', status: 'canceled' },
                      },
                    });
                    emit({
                      jsonrpc: '2.0',
                      method: 'session/update',
                      params: {
                        sessionId: 'acp-own',
                        update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-3', title: 'Delete dir', status: 'DECLINED', error: 'Policy denied' },
                      },
                    });
                    emit({
                      jsonrpc: '2.0',
                      method: 'session/update',
                      params: {
                        sessionId: 'acp-own',
                        update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-4', title: 'Fetch url', status: 'Aborted' },
                      },
                    });
                    emit({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
                  }
                  continue;
                }
                if (method === 'initialize') {
                  emit({ jsonrpc: '2.0', id: msg['id'], result: { protocolVersion: 1 } });
                } else if (method === 'session/new') {
                  emit({ jsonrpc: '2.0', id: msg['id'], result: { sessionId: 'acp-own' } });
                } else if (method === 'session/prompt') {
                  promptId = msg['id'] as number;
                  // Foreign session/update must be ignored
                  emit({
                    jsonrpc: '2.0',
                    method: 'session/update',
                    params: {
                      sessionId: 'acp-foreign',
                      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'FOREIGN-DELTA' } },
                    },
                  });
                  emit({
                    jsonrpc: '2.0',
                    method: 'session/update',
                    params: {
                      sessionId: 'acp-foreign',
                      update: { sessionUpdate: 'tool_call', toolCallId: 'tc-foreign', title: 'Foreign tool', status: 'in_progress' },
                    },
                  });
                  // Own delta delivers
                  emit({
                    jsonrpc: '2.0',
                    method: 'session/update',
                    params: {
                      sessionId: 'acp-own',
                      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OWN-DELTA' } },
                    },
                  });
                  // Own permission request (id 501) stays in-flight while foreign permission (id 502) arrives with SAME toolCallId!
                  emit({
                    jsonrpc: '2.0',
                    id: 501,
                    method: 'session/request_permission',
                    params: {
                      sessionId: 'acp-own',
                      toolCall: { toolCallId: 'shared-call-1', title: 'own-exec', kind: 'execute' },
                      options: [
                        { optionId: 'allow-1', kind: 'allow_once', name: 'Allow' },
                        { optionId: 'deny-1', kind: 'reject_once', name: 'Deny' },
                      ],
                    },
                  });
                  emit({
                    jsonrpc: '2.0',
                    id: 502,
                    method: 'session/request_permission',
                    params: {
                      sessionId: 'acp-foreign',
                      toolCall: { toolCallId: 'shared-call-1', title: 'foreign-exec', kind: 'execute' },
                      options: [
                        { optionId: 'allow-f', kind: 'allow_once', name: 'Allow' },
                        { optionId: 'deny-f', kind: 'reject_once', name: 'Deny' },
                      ],
                    },
                  });
                }
              }
              return text.length;
            },
          },
          stdout,
          exited: Promise.resolve(0),
          kill() { try { ctrl?.close(); } catch { /* closed */ } },
        };
      },
    });

    const session = await driver.startSession({ sessionId: 's-acp-r15', cwd: '/tmp' });
    const turnPromise = session.sendTurn(
      'run r15 checks',
      {
        onDelta: (d) => deltas.push(d),
        onToolCall: (t) => toolCalls.push({ callId: t.callId, status: t.status }),
        onToolResult: (callId, status, detail) => toolResults.push({ callId, status, detail }),
        onApproval: async (req) => {
          approvalCalls.push(req.toolName);
          liveApprovalEntered();
          return new Promise<boolean>((resolve) => {
            allowLiveApproval = resolve;
          });
        },
      },
      new AbortController().signal,
    );

    await liveApprovalEnteredPromise;
    await foreignPermRepliedPromise;
    // Foreign permission cancelled without invoking onApproval and without superseding own live permission!
    expect(rpcReplies.get(502)).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(approvalCalls).toEqual(['own-exec']);

    allowLiveApproval(true);
    const res = await turnPromise;
    expect(res.content).toBe('OWN-DELTA');
    expect(deltas).toEqual(['OWN-DELTA']);
    expect(rpcReplies.get(501)).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-1' } });

    // Steps that arrive already cancelled are shown as cancelled, never as running
    expect(toolCalls).toEqual([
      { callId: 'tc-1', status: 'cancelled' },
      { callId: 'tc-2', status: 'cancelled' },
      { callId: 'tc-3', status: 'cancelled' },
      { callId: 'tc-4', status: 'cancelled' },
    ]);
    expect(toolResults).toEqual([
      { callId: 'tc-1', status: 'cancelled', detail: 'User rejected' },
      { callId: 'tc-2', status: 'cancelled', detail: 'Run cmd' },
      { callId: 'tc-3', status: 'cancelled', detail: 'Policy denied' },
      { callId: 'tc-4', status: 'cancelled', detail: 'Fetch url' },
    ]);
    await session.stop();
  });

  test('R17 Finding 4: AcpHostService.sessionStopGenerations stays bounded for non-starting stops, concurrent startup cancellations, and stopAll()', async () => {
    const getStopGenMap = (svc: AcpHostService): Map<string, number> =>
      (svc as unknown as { readonly sessionStopGenerations: Map<string, number> }).sessionStopGenerations;

    let releaseStart!: () => void;
    let notifyStartEntered!: () => void;
    let startEnteredPromise = new Promise<void>((resolve) => { notifyStartEntered = resolve; });
    const resetStartBarrier = (): void => {
      startEnteredPromise = new Promise<void>((resolve) => { notifyStartEntered = resolve; });
    };
    let stopCalledCount = 0;
    const host = new AcpHostService(() => ({
      startSession: async (opts: { readonly sessionId: string }) => {
        notifyStartEntered();
        await new Promise<void>((resolve) => { releaseStart = resolve; });
        return {
          driverId: 'acp',
          sessionId: opts.sessionId,
          sendTurn: async () => ({ content: '' }),
          stop: async () => { stopCalledCount += 1; },
        };
      },
    }) as unknown as AcpAgentDriver);

    // 1. Stopping 50 non-starting session IDs retains zero entries in sessionStopGenerations
    for (let i = 0; i < 50; i += 1) {
      await host.stopSession(`non-starting-${i}`);
    }
    expect(getStopGenMap(host).size).toBe(0);

    // 2. Concurrent stopSession during in-flight startHostedSession cancels startup cleanly and deletes entry in finally
    const startPromise = host.startHostedSession({ sessionId: 's-inflight-1', cwd: '/tmp' });
    await startEnteredPromise;
    const stopPromise = host.stopSession('s-inflight-1');
    expect(getStopGenMap(host).get('s-inflight-1')).toBe(1);
    releaseStart();
    await expect(startPromise).rejects.toThrow(/cancelled during startup/i);
    await stopPromise;
    expect(stopCalledCount).toBe(1);
    expect(getStopGenMap(host).size).toBe(0);
    expect(host.getState('s-inflight-1')).toBeUndefined();

    // 3. Concurrent stopAll() during in-flight startHostedSession clears map and cancels startup cleanly
    resetStartBarrier();
    const startPromise2 = host.startHostedSession({ sessionId: 's-inflight-2', cwd: '/tmp' });
    await startEnteredPromise;
    const stopPromise2 = host.stopSession('s-inflight-2');
    expect(getStopGenMap(host).size).toBe(1);
    const stopAllPromise = host.stopAll();
    releaseStart();
    await expect(startPromise2).rejects.toThrow(/cancelled by stopAll\(\) during startup/i);
    await Promise.all([stopPromise2, stopAllPromise]);
    expect(stopCalledCount).toBe(2);
    expect(getStopGenMap(host).size).toBe(0);
  });

  test('AcpAgentDriver runs the agent uncontained unless requireOsContainment requires a sandbox', async () => {
    const capturedOpts: Array<{ readonly boundary?: string | undefined; readonly sandboxPolicy?: string | undefined }> = [];
    const makeFakeSpawnContained = (): NonNullable<ConstructorParameters<typeof AcpAgentDriver>[0]>['spawnContainedImpl'] =>
      ((_cmd, opts) => {
        capturedOpts.push({ boundary: opts.boundary, sandboxPolicy: opts.sandboxPolicy });
        throw new Error('stopped_after_capture');
      }) as NonNullable<ConstructorParameters<typeof AcpAgentDriver>[0]>['spawnContainedImpl'];

    // Default (requireOsContainment unset): boundary is 'host-allowed'
    const defaultDriver = new AcpAgentDriver({
      command: ['echo', 'acp'],
      spawnContainedImpl: makeFakeSpawnContained(),
    });
    await expect(defaultDriver.startSession({ sessionId: 's_def', cwd: '/tmp' })).rejects.toThrow('stopped_after_capture');
    expect(capturedOpts.at(-1)).toEqual({ boundary: 'host-allowed', sandboxPolicy: 'host' });

    // Static requireOsContainment: true => contained, or it does not start
    const strictDriver = new AcpAgentDriver({
      command: ['echo', 'acp'],
      requireOsContainment: true,
      spawnContainedImpl: makeFakeSpawnContained(),
    });
    await expect(strictDriver.startSession({ sessionId: 's_strict', cwd: '/tmp' })).rejects.toThrow('stopped_after_capture');
    expect(capturedOpts.at(-1)).toEqual({ boundary: 'required', sandboxPolicy: 'contain' });

    // Dynamic predicate requireOsContainment: () => boolean honors live policy state
    let enforced = false;
    const dynamicDriver = new AcpAgentDriver({
      command: ['echo', 'acp'],
      requireOsContainment: () => enforced,
      spawnContainedImpl: makeFakeSpawnContained(),
    });
    await expect(dynamicDriver.startSession({ sessionId: 's_dyn_1', cwd: '/tmp' })).rejects.toThrow('stopped_after_capture');
    expect(capturedOpts.at(-1)?.boundary).toBe('host-allowed');
    enforced = true;
    await expect(dynamicDriver.startSession({ sessionId: 's_dyn_2', cwd: '/tmp' })).rejects.toThrow('stopped_after_capture');
    expect(capturedOpts.at(-1)?.boundary).toBe('required');
  });
});
