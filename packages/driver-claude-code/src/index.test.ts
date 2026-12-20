import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'bun:test';
import { buildClaudeCodeEnv, ClaudeAuthFlowManager, ClaudeCodeAgentDriver, probeClaudeCapabilities, type ClaudeSubprocessLike } from './index.ts';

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

  test('ignores null, primitive, and array NDJSON frames in session readLoop and probeClaudeCapabilities', async () => {
    const enc = new TextEncoder();
    const driver = new ClaudeCodeAgentDriver({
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
                if (msg['type'] === 'user') {
                  emitRaw('null');
                  emitRaw('123');
                  emitRaw('[]');
                  emitRaw('"primitive"');
                  emit({ type: 'stream_event', event: { delta: { type: 'text_delta', text: 'claude-survived' } } });
                  emit({ type: 'result', session_id: 'cl-nonobj', is_error: false });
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

    const session = await driver.startSession({ sessionId: 's-cl-nonobj', cwd: '/tmp', model: 'anthropic/claude-sonnet-4' });
    const res = await session.sendTurn(
      'test non-object frames',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(res.content).toBe('claude-survived');
    await session.stop();

    // Probe also skips null/primitive/array NDJSON frames
    const cap = await probeClaudeCapabilities({
      env: { HOME: '/home/u' },
      spawnImpl: () => {
        let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
        const stdout = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
        const emitRaw = (raw: string): void => { ctrl?.enqueue(enc.encode(`${raw}\n`)); };
        return {
          stdin: {
            write(data: string | Uint8Array): number {
              const txt = typeof data === 'string' ? data : new TextDecoder().decode(data);
              for (const line of txt.split('\n')) {
                if (!line.trim()) continue;
                const msg = JSON.parse(line) as Record<string, unknown>;
                if (msg['type'] === 'control_request') {
                  const reqId = String(msg['request_id'] ?? '');
                  const sub = String((msg['request'] as Record<string, unknown> | undefined)?.['subtype'] ?? '');
                  emitRaw('null');
                  emitRaw('456');
                  emitRaw('[]');
                  if (sub === 'initialize') {
                    emitRaw(JSON.stringify({
                      type: 'control_response',
                      response: {
                        request_id: reqId,
                        response: {
                          models: [{ id: 'claude-sonnet-4', display_name: 'Claude Sonnet 4' }],
                          commands: ['/compact'],
                          usage: { five_hour: { utilization: 0.25 } },
                        },
                      },
                    }));
                  }
                }
              }
              return txt.length;
            },
            flush() {},
            end() {},
          },
          stdout,
          stderr: undefined,
          exited: Promise.resolve(0),
          kill() { try { ctrl?.close(); } catch { /* closed */ } },
        };
      },
    });
    expect(cap.models.some((m) => m.id === 'anthropic/claude-sonnet-4')).toBe(true);
    expect(cap.slashCommands).toContain('/compact');
  });

  test('probeClaudeCapabilities fast-fails immediately on missing stdin/stdout or sync stdin.write throw', async () => {
    // 1. Missing stdin with never-closing stdout
    let kill1 = 0;
    let resolveExit1!: (code: number) => void;
    const exit1 = new Promise<number>((r) => { resolveExit1 = r; });
    const t1 = Date.now();
    const snap1 = await probeClaudeCapabilities({
      env: { HOME: '/home/u' },
      timeoutMs: 60_000,
      spawnImpl: () => ({
        stdin: undefined,
        stdout: new ReadableStream<Uint8Array>({ start() {} }),
        stderr: undefined,
        exited: exit1,
        kill() { kill1 += 1; resolveExit1(0); },
      }),
    });
    expect(snap1.models).toEqual([]);
    expect(kill1).toBeGreaterThan(0);
    expect(Date.now() - t1).toBeLessThan(2_000);

    // 2. Missing stdout
    let kill2 = 0;
    let writeCalls2 = 0;
    let resolveExit2!: (code: number) => void;
    const exit2 = new Promise<number>((r) => { resolveExit2 = r; });
    const t2 = Date.now();
    const snap2 = await probeClaudeCapabilities({
      env: { HOME: '/home/u' },
      timeoutMs: 60_000,
      spawnImpl: () => ({
        stdin: {
          write() { writeCalls2 += 1; return 0; },
          flush() {},
          end() {},
        },
        stdout: undefined,
        stderr: undefined,
        exited: exit2,
        kill() { kill2 += 1; resolveExit2(0); },
      }),
    });
    expect(snap2.models).toEqual([]);
    expect(writeCalls2).toBe(0);
    expect(kill2).toBeGreaterThan(0);
    expect(Date.now() - t2).toBeLessThan(2_000);

    // 3. Sync stdin.write throw with never-closing stdout
    let kill3 = 0;
    let resolveExit3!: (code: number) => void;
    const exit3 = new Promise<number>((r) => { resolveExit3 = r; });
    const t3 = Date.now();
    const snap3 = await probeClaudeCapabilities({
      env: { HOME: '/home/u' },
      timeoutMs: 60_000,
      spawnImpl: () => ({
        stdin: {
          write() { throw new Error('EPIPE'); },
          flush() {},
          end() {},
        },
        stdout: new ReadableStream<Uint8Array>({ start() {} }),
        stderr: undefined,
        exited: exit3,
        kill() { kill3 += 1; resolveExit3(0); },
      }),
    });
    expect(snap3.models).toEqual([]);
    expect(kill3).toBeGreaterThan(0);
    expect(Date.now() - t3).toBeLessThan(2_000);
  });

  test('MCP config builder uses null-prototype map and rejects reserved prototype keys', async () => {
    let mcpConfigJson = '';
    const driver = new ClaudeCodeAgentDriver({
      spawnImpl: (cmd) => {
        const idx = cmd.indexOf('--mcp-config');
        if (idx >= 0 && cmd[idx + 1]) {
          mcpConfigJson = readFileSync(cmd[idx + 1]!, 'utf8');
        }
        return fakeClaudeProcess((msg, emit) => {
          if (msg['type'] === 'user') {
            emit({ type: 'result', session_id: 'cl-mcp', is_error: false });
          }
        });
      },
    });

    const session = await driver.startSession({
      sessionId: 's-cl-mcp',
      cwd: '/tmp',
      model: 'anthropic/claude-sonnet-4',
      mcpServers: [
        { id: '__proto__', url: 'http://127.0.0.1:9991/mcp' },
        { id: 'constructor', url: 'http://127.0.0.1:9992/mcp' },
        { id: 'prototype', url: 'http://127.0.0.1:9993/mcp' },
        { id: 'legit-claude', url: 'http://127.0.0.1:9994/mcp' },
      ],
    });
    await session.sendTurn(
      'hi',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );

    expect(mcpConfigJson).toContain('"legit-claude"');
    expect(mcpConfigJson).not.toContain('"__proto__"');
    expect(mcpConfigJson).not.toContain('"constructor"');
    expect(mcpConfigJson).not.toContain('"prototype"');
    expect(({} as Record<string, unknown>)['url']).toBeUndefined();
    await session.stop();
  });

  test('sync stdin.write throw in sendTurn rejects immediately, clears activeTurn, and detaches abort listener', async () => {
    let writeCalls = 0;
    let interruptWrites = 0;
    const driver = new ClaudeCodeAgentDriver({
      spawnImpl: () => fakeClaudeProcess((msg, emit) => {
        if (msg['type'] === 'control_request') {
          const req = msg['request'] as Record<string, unknown> | undefined;
          if (req?.['subtype'] === 'interrupt') interruptWrites += 1;
          return;
        }
        if (msg['type'] === 'user') {
          writeCalls += 1;
          if (writeCalls === 1) {
            throw new Error('EPIPE-claude-turn');
          }
          emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'turn-2-ok' } } });
          emit({ type: 'result', session_id: 'cl-epipe', is_error: false });
        }
      }),
    });

    const session = await driver.startSession({ sessionId: 's-cl-epipe', cwd: '/tmp', model: 'anthropic/claude-sonnet-4' });
    const cbs = { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true };
    const ac1 = new AbortController();
    await expect(session.sendTurn('first prompt', cbs, ac1.signal)).rejects.toThrow(/EPIPE-claude-turn/);
    // Aborting the failed turn's signal must NOT fire stale onAbort or send an interrupt
    ac1.abort();
    expect(interruptWrites).toBe(0);
    // activeTurn must be cleared so a subsequent turn succeeds cleanly
    const res2 = await session.sendTurn('second prompt', cbs, new AbortController().signal);
    expect(res2.content).toBe('turn-2-ok');
    await session.stop();
  });

  test('ClaudeAuthFlowManager.submitCode rejects without locking state on missing stdin or write throw, and probeClaudeCapabilities handles spawn throw', async () => {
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

    // 3. probeClaudeCapabilities gracefully returns empty snapshot when spawnImpl throws synchronously
    const emptySnap = await probeClaudeCapabilities({
      env: { HOME: '/home/u' },
      spawnImpl: () => {
        throw new Error('ENOENT-claude-missing');
      },
    });
    expect(emptySnap.models).toEqual([]);
    expect(emptySnap.slashCommands).toEqual([]);
    expect(emptySnap.usage.windows).toEqual([]);
  });

  test('steer() and setModel() reject on sync stdin.write throw and setModel does not mutate activeModel on failure', async () => {
    const spawnedCmds: string[][] = [];
    const closeStreams: Array<() => void> = [];
    let throwOnSteer = false;
    let throwOnSetModel = false;
    let holdResult = false;
    const heldState: { finish: (() => void) | null } = { finish: null };

    const getModelArg = (cmd: readonly string[]): string | undefined => {
      const idx = cmd.indexOf('--model');
      return idx >= 0 ? cmd[idx + 1] : undefined;
    };

    const driver = new ClaudeCodeAgentDriver({
      spawnImpl: (cmd) => {
        spawnedCmds.push([...cmd]);
        let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
        const enc = new TextEncoder();
        const stdout = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
        const emit = (o: Record<string, unknown>): void => { ctrl?.enqueue(enc.encode(`${JSON.stringify(o)}\n`)); };
        closeStreams.push(() => { try { ctrl?.close(); } catch { /* closed */ } });
        return {
          stdin: {
            write(data: string | Uint8Array): number {
              const txt = typeof data === 'string' ? data : new TextDecoder().decode(data);
              for (const line of txt.split('\n')) {
                if (!line.trim()) continue;
                const msg = JSON.parse(line) as Record<string, unknown>;
                if (msg['type'] === 'control_request') {
                  const req = msg['request'] as Record<string, unknown> | undefined;
                  if (req?.['subtype'] === 'set_model' && throwOnSetModel) {
                    throw new Error('EPIPE-claude-set-model');
                  }
                } else if (msg['type'] === 'user') {
                  if (throwOnSteer) {
                    throw new Error('EPIPE-claude-steer');
                  }
                  const emitDone = (): void => {
                    emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'ok' } } });
                    emit({ type: 'result', session_id: 'cl-r10', is_error: false });
                  };
                  if (holdResult) {
                    heldState.finish = emitDone;
                  } else {
                    emitDone();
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

    const session = await driver.startSession({ sessionId: 's-cl-r10', cwd: '/tmp', model: 'anthropic/claude-sonnet-4' });
    const cbs = { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true };
    expect(session.setModel).toBeDefined();
    expect(session.steer).toBeDefined();

    // Before first spawn (!proc), setModel commits activeModel for the initial spawn
    await session.setModel!('anthropic/claude-sonnet-4-5');
    const res1 = await session.sendTurn('turn 1', cbs, new AbortController().signal);
    expect(res1.content).toBe('ok');
    expect(spawnedCmds).toHaveLength(1);
    expect(getModelArg(spawnedCmds[0]!)).toBe('claude-sonnet-4-5');

    // steer() rejects when no turn is in flight
    await expect(session.steer!('orphan nudge')).rejects.toThrow(/no active turn/i);

    // steer() rejects when stdin.write throws synchronously during an active turn
    holdResult = true;
    const heldTurnPromise = session.sendTurn('turn held', cbs, new AbortController().signal);
    throwOnSteer = true;
    await expect(session.steer!('nudge')).rejects.toThrow(/EPIPE-claude-steer/);
    throwOnSteer = false;
    holdResult = false;
    heldState.finish?.();
    await heldTurnPromise;

    // setModel() rejects when stdin.write throws synchronously AND does not mutate activeModel
    throwOnSetModel = true;
    await expect(session.setModel!('anthropic/claude-opus-4-1')).rejects.toThrow(/EPIPE-claude-set-model/);
    throwOnSetModel = false;

    // Close child 1 so readLoop exits and clears proc; next turn respawns with activeModel
    closeStreams[0]!();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    const res2 = await session.sendTurn('turn 2', cbs, new AbortController().signal);
    expect(res2.content).toBe('ok');
    expect(spawnedCmds).toHaveLength(2);
    expect(getModelArg(spawnedCmds[1]!)).toBe('claude-sonnet-4-5');

    // Successful setModel() while proc is live commits activeModel for subsequent spawns
    await session.setModel!('anthropic/claude-opus-4-1');
    closeStreams[1]!();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    const res3 = await session.sendTurn('turn 3', cbs, new AbortController().signal);
    expect(res3.content).toBe('ok');
    expect(spawnedCmds).toHaveLength(3);
    expect(getModelArg(spawnedCmds[2]!)).toBe('claude-opus-4-1');

    await session.stop();
  });
});
