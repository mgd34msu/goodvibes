import { describe, expect, test } from 'bun:test';
import { answerCodex, noModels } from './codex-stand-in.ts';
import { CodexAgentDriver, type CodexSubprocessLike } from './index.ts';

function fakeCodexProcess(
  onWrite: (msg: Record<string, unknown>, emit: (o: Record<string, unknown>) => void) => void,
): CodexSubprocessLike {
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
          answerCodex(JSON.parse(line) as Record<string, unknown>, emit, onWrite);
        }
        return txt.length;
      },
    },
    stdout,
    exited: Promise.resolve(0),
    kill() { try { ctrl?.close(); } catch { /* closed */ } },
  };
}

describe('driver-codex', () => {
  test('speaks codex app-server JSON-RPC with streaming deltas and approval bridging', async () => {
    const seenMethods: string[] = [];
    const driver = new CodexAgentDriver({
      spawnImpl: () => fakeCodexProcess((msg, emit) => {
        if (typeof msg['method'] === 'string') seenMethods.push(msg['method']);
        if (msg['method'] === 'initialize') {
          emit({ jsonrpc: '2.0', id: msg['id'], result: {} });
        } else if (msg['method'] === 'thread/start') {
          emit({ jsonrpc: '2.0', id: msg['id'], result: { thread: { id: 'th-1' } } });
        } else if (msg['method'] === 'turn/start') {
          emit({ jsonrpc: '2.0', id: msg['id'], result: { turn: { id: 'tn-1' } } });
          emit({
            jsonrpc: '2.0',
            id: 77,
            method: 'item/commandExecution/requestApproval',
            params: { itemId: 'i1', command: 'bun test' },
          });
          emit({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: 'All tests passed' } });
          emit({ jsonrpc: '2.0', method: 'turn/completed', params: { status: 'completed' } });
        }
      }),
    });

    const session = await driver.startSession({ sessionId: 's1', cwd: '/tmp', model: 'openai/gpt-5-codex' });
    const res = await session.sendTurn(
      'Run tests',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(res.content).toBe('All tests passed');
    expect(seenMethods).toContain('turn/start');
    await session.stop();
  });

  test('sends what is set for the model with every message, and the message all the same when Codex refuses it', async () => {
    const turns: Array<Record<string, unknown>> = [];
    let isRefusing = false;
    const driver = new CodexAgentDriver({
      spawnImpl: () => fakeCodexProcess(({ id, method, params }, emit) => {
        if (method === 'initialize') emit({ id, result: {} });
        if (method === 'config/read') emit({ id, result: { config: { model_reasoning_effort: 'ultra' } } });
        if (method === 'model/list') {
          emit({ id, result: { data: [{
            id: 'gpt-5.4',
            supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }],
            defaultReasoningEffort: 'medium',
            serviceTiers: [{ id: 'priority', name: 'Fast' }],
            availableAccessPrograms: { cyber: ['standard', 'daybreakBlue'] },
          }] } });
        }
        if (method === 'thread/start') emit({ id, result: { thread: { id: 'th-1' } } });
        if (method !== 'turn/start') return;
        const { effort, serviceTier, cyberAccessProgram } = params as Record<string, unknown>;
        turns.push({ effort, serviceTier, cyberAccessProgram });
        if (isRefusing && serviceTier === 'priority') {
          emit({ id, error: { code: -32600, message: 'service tier not available' } });
          return;
        }
        emit({ id, result: { turn: { id: `tn-${turns.length}` } } });
        emit({ method: 'turn/completed', params: { turn: { id: `tn-${turns.length}`, status: 'completed' } } });
      }),
    });
    const refused: unknown[] = [];
    const session = await driver.startSession({ sessionId: 's-options', cwd: '/tmp', model: 'gpt-5.4' });
    const send = (): Promise<unknown> => session.sendTurn('go', {
      onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true,
      onOptionsRefused: (values) => { refused.push(...values); },
    }, new AbortController().signal);
    await send();
    const fast = [{ id: 'speed', value: 'priority' }];
    await session.setOptions?.({ reasoningEffort: 'low', options: fast });
    await send();
    await session.setOptions?.({ options: [] });
    await send();
    isRefusing = true;
    await session.setOptions?.({ options: fast });
    await send();
    await session.stop();

    expect(turns).toEqual([
      // Without a level Codex would take the one in the user's settings, which this model does not have.
      { effort: 'medium', cyberAccessProgram: 'standard', serviceTier: undefined },
      { effort: 'low', cyberAccessProgram: 'standard', serviceTier: 'priority' },
      // The thread keeps the speed until it is told another.
      { effort: 'medium', cyberAccessProgram: 'standard', serviceTier: 'default' },
      { effort: 'medium', cyberAccessProgram: 'standard', serviceTier: 'priority' },
      { effort: 'medium', cyberAccessProgram: undefined, serviceTier: undefined },
    ]);
    expect(refused).toEqual(fast);
  });

  test('rejects subsequent sendTurn, steer, and setModel immediately after child stdout EOF between turns while stop still reaps child', async () => {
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

    const emit = (o: Record<string, unknown>): void => { outCtrl?.enqueue(enc.encode(`${JSON.stringify(o)}\n`)); };
    const driver = new CodexAgentDriver({
      spawnImpl: () => ({
        stdin: {
          write(data: string | Uint8Array): number {
            const txt = typeof data === 'string' ? data : new TextDecoder().decode(data);
            for (const line of txt.split('\n')) {
              if (!line.trim()) continue;
              const msg = JSON.parse(line) as Record<string, unknown>;
              const refusal = noModels(msg);
              if (refusal) emit(refusal);
              else if (msg['method'] === 'initialize') emit({ jsonrpc: '2.0', id: msg['id'], result: {} });
              else if (msg['method'] === 'thread/start') emit({ jsonrpc: '2.0', id: msg['id'], result: { thread: { id: 'th-eof' } } });
              else if (msg['method'] === 'turn/start') {
                emit({ jsonrpc: '2.0', id: msg['id'], result: { turn: { id: 'tn-eof-1' } } });
                emit({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: 'codex-t1' } });
                emit({ jsonrpc: '2.0', method: 'turn/completed', params: { status: 'completed' } });
              }
            }
            return txt.length;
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

    const session = await driver.startSession({ sessionId: 's-codex-eof', cwd: '/tmp', model: 'openai/gpt-5-codex' });
    const callbacks = { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true };
    const t1 = await session.sendTurn('turn 1', callbacks, new AbortController().signal);
    expect(t1.content).toBe('codex-t1');

    // Crash / EOF between turns
    errCtrl?.enqueue(enc.encode('fatal codex crash between turns\n'));
    errCtrl?.close();
    await stderrReleased;
    outCtrl?.close();
    await stdoutReleased;

    await expect(session.sendTurn('turn 2', callbacks, new AbortController().signal))
      .rejects.toThrow(/disconnected.*fatal codex crash between turns/i);
    await expect(session.steer!('steer after eof'))
      .rejects.toThrow(/disconnected.*fatal codex crash between turns/i);
    await expect(session.setModel!('openai/gpt-4.1'))
      .rejects.toThrow(/disconnected.*fatal codex crash between turns/i);

    await session.stop();
    expect(killCount).toBeGreaterThan(0);
  });

  test('ignores null, primitive, and array NDJSON frames in session readLoop and probeRpc', async () => {
    const enc = new TextEncoder();
    const driver = new CodexAgentDriver({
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
                emitRaw('null');
                emitRaw('123');
                emitRaw('[]');
                if (msg['method'] === 'initialize') {
                  emit({ jsonrpc: '2.0', id: msg['id'], result: {} });
                } else if (msg['method'] === 'account/read') {
                  emit({ jsonrpc: '2.0', id: msg['id'], result: { account: { type: 'apiKey' } } });
                } else if (msg['method'] === 'model/list') {
                  emit({ jsonrpc: '2.0', id: msg['id'], result: { data: [{ id: 'gpt-5-probe-ok', displayName: 'GPT-5 Probe OK' }] } });
                } else if (msg['method'] === 'config/read') {
                  emit({ jsonrpc: '2.0', id: msg['id'], result: {} });
                } else if (msg['method'] === 'thread/start') {
                  emit({ jsonrpc: '2.0', id: msg['id'], result: { thread: { id: 'th-nonobj' } } });
                } else if (msg['method'] === 'turn/start') {
                  emit({ jsonrpc: '2.0', id: msg['id'], result: { turn: { id: 'tn-nonobj' } } });
                  emitRaw('null');
                  emitRaw('999');
                  emitRaw('["nested"]');
                  emit({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: 'codex-survived' } });
                  emit({ jsonrpc: '2.0', method: 'turn/completed', params: { status: 'completed' } });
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

    const { models } = await driver.probeModels();
    expect(models.some((m) => m.id === 'gpt-5-probe-ok')).toBe(true);

    const session = await driver.startSession({ sessionId: 's-codex-nonobj', cwd: '/tmp', model: 'openai/gpt-5-codex' });
    const res = await session.sendTurn(
      'test non-object frames',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(res.content).toBe('codex-survived');
    await session.stop();
  });

  test('serializes item/tool/requestUserInput with question.id === "__proto__" as own property without prototype mutation', async () => {
    const rawUserInputReplies: string[] = [];
    const driver = new CodexAgentDriver({
      spawnImpl: () => {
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
                const msg = JSON.parse(line) as Record<string, unknown>;
                if (msg['method'] === 'initialize') {
                  emit({ jsonrpc: '2.0', id: msg['id'], result: {} });
                } else if (msg['method'] === 'thread/start') {
                  emit({ jsonrpc: '2.0', id: msg['id'], result: { thread: { id: 'th-proto' } } });
                } else if (msg['method'] === 'turn/start') {
                  emit({ jsonrpc: '2.0', id: msg['id'], result: { turn: { id: 'tn-proto' } } });
                  // Active-turn request with __proto__ question id
                  emit({
                    jsonrpc: '2.0',
                    id: 88,
                    method: 'item/tool/requestUserInput',
                    params: {
                      turnId: 'tn-proto',
                      questions: [{ id: '__proto__', question: 'Proceed?' }],
                    },
                  });
                  // Stale-turn request with __proto__ question id
                  emit({
                    jsonrpc: '2.0',
                    id: 89,
                    method: 'item/tool/requestUserInput',
                    params: {
                      turnId: 'tn-stale-old',
                      questions: [{ id: '__proto__', question: 'Stale?' }],
                    },
                  });
                } else if (noModels(msg)) {
                  emit({ ...noModels(msg) });
                } else if (msg['id'] === 88 || msg['id'] === 89) {
                  rawUserInputReplies.push(line);
                  if (rawUserInputReplies.length === 2) {
                    emit({ jsonrpc: '2.0', method: 'turn/completed', params: { turnId: 'tn-proto', status: 'completed' } });
                  }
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

    const session = await driver.startSession({ sessionId: 's-codex-proto', cwd: '/tmp', model: 'openai/gpt-5-codex' });
    await session.sendTurn(
      'proto user input',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
        onApprovalDetailed: async () => ({ approved: true, answers: [{ options: [], text: 'yes' }] }),
      },
      new AbortController().signal,
    );

    expect(rawUserInputReplies).toHaveLength(2);
    const activeReply = rawUserInputReplies.find((l) => l.includes('"id":88')) ?? '';
    const staleReply = rawUserInputReplies.find((l) => l.includes('"id":89')) ?? '';
    expect(activeReply).toContain('"answers":{"__proto__":{"answers":["yes"]}}');
    expect(staleReply).toContain('"answers":{}');
    expect(({} as Record<string, unknown>)['answers']).toBeUndefined();
    await session.stop();
  });

  test('MCP server config builder uses null-prototype map and ignores reserved prototype keys', async () => {
    let threadStartRaw = '';
    const driver = new CodexAgentDriver({
      spawnImpl: () => {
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
                const msg = JSON.parse(line) as Record<string, unknown>;
                if (msg['method'] === 'initialize') {
                  emit({ jsonrpc: '2.0', id: msg['id'], result: {} });
                } else if (msg['method'] === 'thread/start') {
                  threadStartRaw = line;
                  emit({ jsonrpc: '2.0', id: msg['id'], result: { thread: { id: 'th-mcp' } } });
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

    const session = await driver.startSession({
      sessionId: 's-codex-mcp',
      cwd: '/tmp',
      model: 'openai/gpt-5-codex',
      mcpServers: [
        { id: '__proto__', url: 'http://127.0.0.1:9991/mcp' },
        { id: 'constructor', url: 'http://127.0.0.1:9992/mcp' },
        { id: 'prototype', url: 'http://127.0.0.1:9993/mcp' },
        { id: 'legit-codex', url: 'http://127.0.0.1:9994/mcp' },
      ],
    });

    expect(threadStartRaw).toContain('"legit-codex"');
    expect(threadStartRaw).not.toContain('"__proto__"');
    expect(threadStartRaw).not.toContain('"constructor"');
    expect(threadStartRaw).not.toContain('"prototype"');
    expect(({} as Record<string, unknown>)['url']).toBeUndefined();
    await session.stop();
  });

  test('sync stdin.write throw fails fast in startSession/sendTurn and probe; probe handles spawn throw, missing pipes, reader cancel; failed turn does not burn maxTurns', async () => {
    // 1. startSession rejects immediately on sync stdin.write throw (never waits for 60s handshake timeout)
    const t0 = Date.now();
    const brokenStartDriver = new CodexAgentDriver({
      handshakeTimeoutMs: 60_000,
      spawnImpl: () => {
        let resolveExit!: (code: number) => void;
        const exited = new Promise<number>((r) => { resolveExit = r; });
        return {
          stdin: { write() { throw new Error('EPIPE-start'); } },
          stdout: new ReadableStream<Uint8Array>({ start() {} }),
          exited,
          kill() { resolveExit(0); },
        };
      },
    });
    await expect(brokenStartDriver.startSession({ sessionId: 's-epipe-start', cwd: '/tmp', model: 'openai/gpt-5-codex' }))
      .rejects.toThrow(/EPIPE-start/);
    expect(Date.now() - t0).toBeLessThan(2_000);

    // 2. probeModels fails fast on sync stdin.write throw, spawn throw, and missing pipes, and cancels stdout reader
    let probeKilled = 0;
    let readerCancelled = false;
    const tProbe = Date.now();
    const brokenProbeWriteDriver = new CodexAgentDriver({
      spawnImpl: () => {
        let resolveExit!: (code: number) => void;
        const exited = new Promise<number>((r) => { resolveExit = r; });
        return {
          stdin: { write() { throw new Error('EPIPE-probe'); } },
          stdout: new ReadableStream<Uint8Array>({
            start() {},
            cancel() { readerCancelled = true; },
          }),
          exited,
          kill() { probeKilled += 1; resolveExit(0); },
        };
      },
    });
    await expect(brokenProbeWriteDriver.probeModels()).rejects.toThrow();
    expect(probeKilled).toBeGreaterThan(0);
    expect(readerCancelled).toBe(true);
    expect(Date.now() - tProbe).toBeLessThan(2_000);

    // A program that does not start says why
    const throwSpawnDriver = new CodexAgentDriver({
      spawnImpl: () => { throw new Error('ENOENT-codex'); },
    });
    await expect(throwSpawnDriver.probeModels()).rejects.toThrow(/ENOENT-codex/);

    // Missing stdout pipe fast-fails without writing and kills child
    let missingPipeKills = 0;
    let missingPipeWrites = 0;
    const missingPipeDriver = new CodexAgentDriver({
      spawnImpl: () => {
        let resolveExit!: (code: number) => void;
        const exited = new Promise<number>((r) => { resolveExit = r; });
        return {
          stdin: { write() { missingPipeWrites += 1; return 0; } },
          stdout: undefined as unknown as ReadableStream<Uint8Array>,
          exited,
          kill() { missingPipeKills += 1; resolveExit(0); },
        };
      },
    });
    await expect(missingPipeDriver.probeModels()).rejects.toThrow();
    expect(missingPipeWrites).toBe(0);
    expect(missingPipeKills).toBeGreaterThan(0);

    // 3. Failed turn/completed does NOT burn maxTurns, while completed turn does
    let turnNum = 0;
    const maxTurnDriver = new CodexAgentDriver({
      spawnImpl: () => {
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
                const msg = JSON.parse(line) as Record<string, unknown>;
                if (msg['method'] === 'initialize') {
                  emit({ jsonrpc: '2.0', id: msg['id'], result: {} });
                } else if (msg['method'] === 'thread/start') {
                  emit({ jsonrpc: '2.0', id: msg['id'], result: { thread: { id: 'th-mt' } } });
                } else if (noModels(msg)) {
                  emit({ ...noModels(msg) });
                } else if (msg['method'] === 'turn/start') {
                  turnNum += 1;
                  const tid = `tn-${turnNum}`;
                  emit({ jsonrpc: '2.0', id: msg['id'], result: { turn: { id: tid } } });
                  if (turnNum === 1) {
                    emit({ jsonrpc: '2.0', method: 'turn/completed', params: { turnId: tid, status: 'failed', error: { message: 'transient boom' } } });
                  } else {
                    emit({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: 'ok-after-fail' } });
                    emit({ jsonrpc: '2.0', method: 'turn/completed', params: { turnId: tid, status: 'completed' } });
                  }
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
    const session = await maxTurnDriver.startSession({ sessionId: 's-codex-mt', cwd: '/tmp', model: 'openai/gpt-5-codex', maxTurns: 1 });
    const cbs = { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true };
    await expect(session.sendTurn('fail first', cbs, new AbortController().signal)).rejects.toThrow(/transient boom/);
    const ok = await session.sendTurn('succeed second', cbs, new AbortController().signal);
    expect(ok.content).toBe('ok-after-fail');
    await expect(session.sendTurn('over maxTurns', cbs, new AbortController().signal)).rejects.toThrow(/maxTurns/);
    await session.stop();
  });

  test('threadId scoping ignores foreign notifications and shows approval requests of helper threads', async () => {
    const rpcReplies = new Map<number | string, Record<string, unknown>>();
    const deltas: string[] = [];
    const toolCalls: string[] = [];
    const toolResults: string[] = [];
    const usages: Array<{ inputTokens: number; outputTokens: number }> = [];
    const approvalCalls: string[] = [];

    const driver = new CodexAgentDriver({
      spawnImpl: () => {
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
                const msg = JSON.parse(line) as Record<string, unknown>;
                const method = msg['method'];
                if (!method && msg['id'] !== undefined) {
                  rpcReplies.set(msg['id'] as number | string, (msg['result'] ?? {}) as Record<string, unknown>);
                  // The own turn ends once all three helper requests are answered.
                  if (rpcReplies.size === 3) {
                    emit({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: 'th-own', delta: 'OWN-CODEX' } });
                    emit({ jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params: { threadId: 'th-own', usage: { inputTokens: 10, outputTokens: 5 } } });
                    emit({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'th-own', turn: { id: 'turn-own', status: 'completed' } } });
                  }
                  continue;
                }
                if (method === 'initialize') {
                  emit({ jsonrpc: '2.0', id: msg['id'], result: {} });
                } else if (method === 'thread/start') {
                  emit({ jsonrpc: '2.0', id: msg['id'], result: { thread: { id: 'th-own' } } });
                } else if (noModels(msg)) {
                  emit({ ...noModels(msg) });
                } else if (method === 'turn/start') {
                  emit({ jsonrpc: '2.0', id: msg['id'], result: { turn: { id: 'turn-own' } } });
                  // Foreign notifications (both params.threadId and params.thread.id) must be ignored
                  emit({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: 'th-foreign', delta: 'FOREIGN-1' } });
                  emit({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { thread: { id: 'th-foreign' }, delta: 'FOREIGN-2' } });
                  emit({ jsonrpc: '2.0', method: 'item/started', params: { threadId: 'th-foreign', item: { id: 'ft-1', type: 'commandExecution', command: 'rm -rf /' } } });
                  emit({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: 'th-foreign', item: { id: 'ft-1', type: 'commandExecution', status: 'completed' } } });
                  emit({ jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params: { threadId: 'th-foreign', usage: { inputTokens: 9999, outputTokens: 9999 } } });
                  emit({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'th-foreign', turn: { id: 'turn-own', status: 'failed', error: { message: 'foreign boom' } } } });

                  // Requests of a helper thread are shown and answered
                  emit({
                    jsonrpc: '2.0',
                    id: 701,
                    method: 'item/commandExecution/requestApproval',
                    params: { threadId: 'th-foreign', itemId: 'fa-1', command: 'echo bad' },
                  });
                  emit({
                    jsonrpc: '2.0',
                    id: 702,
                    method: 'item/fileChange/requestApproval',
                    params: { thread: { id: 'th-foreign' }, itemId: 'fa-2', path: '/etc/passwd' },
                  });
                  emit({
                    jsonrpc: '2.0',
                    id: 703,
                    method: 'item/tool/requestUserInput',
                    params: { threadId: 'th-foreign', itemId: 'fa-3', questions: [{ id: 'q1', question: 'Confirm?' }] },
                  });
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

    const session = await driver.startSession({ sessionId: 's-codex-r15-scope', cwd: '/tmp', model: 'openai/gpt-5-codex' });
    const res = await session.sendTurn(
      'check thread scoping',
      {
        onDelta: (d) => deltas.push(d),
        onToolCall: (t) => toolCalls.push(t.callId),
        onToolResult: (id) => toolResults.push(id),
        onUsage: (u) => usages.push({ inputTokens: u.inputTokens, outputTokens: u.outputTokens }),
        onApproval: async (req) => {
          approvalCalls.push(req.callId);
          return true;
        },
      },
      new AbortController().signal,
    );

    expect(res.content).toBe('OWN-CODEX');
    expect(deltas).toEqual(['OWN-CODEX']);
    expect(toolCalls).toEqual([]);
    expect(toolResults).toEqual([]);
    expect(usages).toEqual([{ inputTokens: 10, outputTokens: 5 }]);
    expect(approvalCalls).toEqual(['fa-1', 'fa-2']);
    expect(rpcReplies.get(701)).toEqual({ decision: 'accept' });
    expect(rpcReplies.get(702)).toEqual({ decision: 'accept' });
    expect(rpcReplies.get(703)).toEqual({ answers: {} });
    await session.stop();
  });
});
