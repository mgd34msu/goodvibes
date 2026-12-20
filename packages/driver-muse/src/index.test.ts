import { describe, expect, test } from 'bun:test';
import { MuseAgentDriver, probeMuseModels, type MuseSubprocessLike } from './index.ts';

function fakeMuseProcess(
  onWrite: (msg: Record<string, unknown>, emit: (o: Record<string, unknown>) => void) => void,
): MuseSubprocessLike {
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

describe('driver-muse', () => {
  test('speaks MSP JSON-RPC, bridges approvals, strips META_API_KEY, and tracks subscription usage', async () => {
    let sawEnv: Record<string, string> = {};
    const driver = new MuseAgentDriver({
      env: { HOME: '/home/u', META_API_KEY: 'meta-secret-bad' },
      spawnImpl: (_cmd, opts) => {
        sawEnv = opts.env;
        return fakeMuseProcess((msg, emit) => {
          if (msg['method'] === 'initialize') {
            emit({ jsonrpc: '2.0', id: msg['id'], result: { serverInfo: { name: 'muse' } } });
          } else if (msg['method'] === 'session/start') {
            emit({ jsonrpc: '2.0', id: msg['id'], result: { sessionId: 'm-1' } });
          } else if (msg['method'] === 'turn/start') {
            emit({ jsonrpc: '2.0', id: msg['id'], result: {} });
            emit({ jsonrpc: '2.0', method: 'usage/changed', params: { session: { usedPct: 21 } } });
            emit({ jsonrpc: '2.0', id: 55, method: 'approval/requested', params: { approvalId: 'a1', command: 'ls' } });
            emit({ jsonrpc: '2.0', method: 'item/delta', params: { delta: 'Muse reply' } });
            emit({ jsonrpc: '2.0', method: 'turn/completed', params: { status: 'completed' } });
          }
        });
      },
    });

    const session = await driver.startSession({ sessionId: 's1', cwd: '/tmp', model: 'meta/llama-4-maverick' });
    expect(sawEnv['META_API_KEY']).toBeUndefined();
    expect(sawEnv['MUSE_NO_AUTO_UPDATE']).toBe('1');
    const res = await session.sendTurn(
      'Hi',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(res.content).toBe('Muse reply');
    const usage = await driver.probeUsage();
    expect(usage.windows[0]?.usedPct).toBe(21);
    await session.stop();
  });

  test('one-shot scope:once approval never widens to session/persistent choices and fails closed to deny choiceId', async () => {
    const rpcReplies = new Map<number, Record<string, unknown>>();
    const decideCalls: Array<Record<string, unknown>> = [];

    const driver = new MuseAgentDriver({
      env: { HOME: '/home/u' },
      spawnImpl: () => fakeMuseProcess((msg, emit) => {
        if (msg['method'] === 'initialize') {
          emit({ jsonrpc: '2.0', id: msg['id'], result: { serverInfo: { name: 'muse' } } });
        } else if (msg['method'] === 'session/start') {
          emit({ jsonrpc: '2.0', id: msg['id'], result: { sessionId: 'm-scope' } });
        } else if (msg['method'] === 'turn/start') {
          emit({ jsonrpc: '2.0', id: msg['id'], result: { turnId: 't-scope' } });
          // 1. Server RPC request with only session-scoped + localPersistent approval choices and a deny choice
          emit({
            jsonrpc: '2.0',
            id: 201,
            method: 'approval/requested',
            params: {
              approvalId: 'ap-1',
              command: 'rm -rf dist',
              availableChoices: [
                { choiceId: 'c-session', decision: 'approved', scope: 'session' },
                { choiceId: 'c-persist', decision: 'approved', scope: 'localPersistent' },
                { choiceId: 'c-deny', decision: 'denied' },
              ],
            },
          });
          // 2. Notification flow with only approvedForSession + deny choice (would previously fall through without choiceId!)
          emit({
            jsonrpc: '2.0',
            method: 'approval/requested',
            params: {
              approvalId: 'ap-2',
              command: 'git push',
              availableChoices: [
                { choiceId: 'c-session-2', decision: 'approvedForSession' },
                { choiceId: 'c-deny-2', decision: 'denied' },
              ],
            },
          });
        } else if (msg['id'] === 201 && msg['result']) {
          rpcReplies.set(201, msg['result'] as Record<string, unknown>);
          if (rpcReplies.size === 1 && decideCalls.length === 1) {
            emit({ jsonrpc: '2.0', method: 'turn/completed', params: { turnId: 't-scope', status: 'completed' } });
          }
        } else if (msg['method'] === 'approval/decide') {
          decideCalls.push((msg['params'] ?? {}) as Record<string, unknown>);
          emit({ jsonrpc: '2.0', id: msg['id'], result: {} });
          if (rpcReplies.size === 1 && decideCalls.length === 1) {
            emit({ jsonrpc: '2.0', method: 'turn/completed', params: { turnId: 't-scope', status: 'completed' } });
          }
        }
      }),
    });

    const session = await driver.startSession({ sessionId: 's-scope', cwd: '/tmp', model: 'meta/llama-4-maverick' });
    await session.sendTurn(
      'run guarded actions',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
        onApprovalDetailed: async () => ({ approved: true, scope: 'once' }),
      },
      new AbortController().signal,
    );

    expect(rpcReplies.get(201)).toEqual({ decision: 'denied', choiceId: 'c-deny' });
    expect(decideCalls).toHaveLength(1);
    expect(decideCalls[0]).toMatchObject({
      approvalId: 'ap-2',
      decision: 'denied',
      choiceId: 'c-deny-2',
    });
    await session.stop();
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
    const driver = new MuseAgentDriver({
      env: { HOME: '/home/u' },
      spawnImpl: () => ({
        stdin: {
          write(data: string | Uint8Array): number {
            const txt = typeof data === 'string' ? data : new TextDecoder().decode(data);
            for (const line of txt.split('\n')) {
              if (!line.trim()) continue;
              const msg = JSON.parse(line) as Record<string, unknown>;
              if (msg['method'] === 'initialize') emit({ jsonrpc: '2.0', id: msg['id'], result: { serverInfo: { name: 'muse' } } });
              else if (msg['method'] === 'session/start') emit({ jsonrpc: '2.0', id: msg['id'], result: { sessionId: 'm-eof' } });
              else if (msg['method'] === 'turn/start') {
                emit({ jsonrpc: '2.0', id: msg['id'], result: { turnId: 'tm-1' } });
                emit({ jsonrpc: '2.0', method: 'item/delta', params: { delta: 'muse-t1' } });
                emit({ jsonrpc: '2.0', method: 'turn/completed', params: { turnId: 'tm-1', status: 'completed' } });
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

    const session = await driver.startSession({ sessionId: 's-muse-eof', cwd: '/tmp', model: 'meta/llama-4-maverick' });
    const callbacks = { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true };
    const t1 = await session.sendTurn('turn 1', callbacks, new AbortController().signal);
    expect(t1.content).toBe('muse-t1');

    // Crash / EOF between turns
    errCtrl?.enqueue(enc.encode('fatal muse crash between turns\n'));
    errCtrl?.close();
    await stderrReleased;
    outCtrl?.close();
    await stdoutReleased;

    await expect(session.sendTurn('turn 2', callbacks, new AbortController().signal))
      .rejects.toThrow(/disconnected.*fatal muse crash between turns/i);
    await expect(session.steer!('steer after eof'))
      .rejects.toThrow(/disconnected.*fatal muse crash between turns/i);
    await expect(session.setModel!('meta/llama-4-scout'))
      .rejects.toThrow(/disconnected.*fatal muse crash between turns/i);

    await session.stop();
    expect(killCount).toBeGreaterThan(0);
  });

  test('enforces monotonic non-widening approval scope allowlists and skips blank choiceIds', async () => {
    const rpcReplies = new Map<number, Record<string, unknown>>();
    const scopeByApprovalId = new Map<string, 'once' | 'session' | 'workspace' | 'always'>([
      ['ap-sess-once', 'session'],
      ['ap-sess-only-lp', 'session'],
      ['ap-sess-ws-always', 'session'],
      ['ap-once-unknown', 'once'],
      ['ap-once-blank', 'once'],
      ['ap-ws-rank', 'workspace'],
      ['ap-ws-lp-only', 'workspace'],
    ]);
    let expectedReplies = 0;

    const driver = new MuseAgentDriver({
      env: { HOME: '/home/u' },
      spawnImpl: () => fakeMuseProcess((msg, emit) => {
        if (msg['method'] === 'initialize') {
          emit({ jsonrpc: '2.0', id: msg['id'], result: { serverInfo: { name: 'muse' } } });
        } else if (msg['method'] === 'session/start') {
          emit({ jsonrpc: '2.0', id: msg['id'], result: { sessionId: 'm-mono' } });
        } else if (msg['method'] === 'turn/start') {
          emit({ jsonrpc: '2.0', id: msg['id'], result: { turnId: 't-mono' } });
          const reqs: Array<{ id: number; approvalId: string; availableChoices: Array<Record<string, unknown>> }> = [
            // 1. scope: 'session' with localPersistent + once MUST choose once (never localPersistent)
            {
              id: 301,
              approvalId: 'ap-sess-once',
              availableChoices: [
                { choiceId: 'c-lp', decision: 'approvedPolicyAmendment', scope: 'localPersistent' },
                { choiceId: 'c-once', decision: 'approved', scope: 'once' },
                { choiceId: 'c-deny', decision: 'denied' },
              ],
            },
            // 2. scope: 'session' with ONLY localPersistent + deny MUST fail closed to deny
            {
              id: 302,
              approvalId: 'ap-sess-only-lp',
              availableChoices: [
                { choiceId: 'c-lp-only', decision: 'approvedPolicyAmendment', scope: 'localPersistent' },
                { choiceId: 'c-deny-only', decision: 'denied' },
              ],
            },
            // 3. scope: 'session' with workspace + allow_always + unscoped approvedPolicyAmendment + deny MUST fail closed to deny
            {
              id: 303,
              approvalId: 'ap-sess-ws-always',
              availableChoices: [
                { choiceId: 'c-ws', decision: 'approved', scope: 'workspace' },
                { choiceId: 'c-always', kind: 'allow_always', scope: 'session' },
                { choiceId: 'c-unscoped-pa', decision: 'approvedPolicyAmendment' },
                { choiceId: 'c-deny-3', decision: 'denied' },
              ],
            },
            // 4. scope: 'once' with unknown scopes ('project', 'local_persistent') MUST fail closed to deny
            {
              id: 304,
              approvalId: 'ap-once-unknown',
              availableChoices: [
                { choiceId: 'c-proj', decision: 'approved', scope: 'project' },
                { choiceId: 'c-lp-snake', decision: 'approved', scope: 'local_persistent' },
                { choiceId: 'c-deny-4', decision: 'denied' },
              ],
            },
            // 5. Empty/whitespace choiceId MUST NOT shadow valid choiceId 'c-once'
            {
              id: 305,
              approvalId: 'ap-once-blank',
              availableChoices: [
                { choiceId: '', decision: 'approved', scope: 'once' },
                { choiceId: '   ', decision: 'approved', scope: 'once' },
                { choiceId: ' c-once ', decision: 'approved', scope: 'once' },
                { choiceId: 'c-deny-5', decision: 'denied' },
              ],
            },
            // 6. scope: 'workspace' ranks workspace < session < once and skips persistent
            {
              id: 306,
              approvalId: 'ap-ws-rank',
              availableChoices: [
                { choiceId: 'c-always-6', decision: 'approved', scope: 'always' },
                { choiceId: 'c-sess-6', decision: 'approvedForSession', scope: 'session' },
                { choiceId: 'c-ws-6', decision: 'approvedForSession', scope: 'workspace' },
              ],
            },
            // 7. scope: 'workspace' with ONLY localPersistent + deny MUST fail closed to deny
            {
              id: 307,
              approvalId: 'ap-ws-lp-only',
              availableChoices: [
                { choiceId: 'c-lp-7', decision: 'approvedPolicyAmendment', scope: 'localPersistent' },
                { choiceId: 'c-deny-7', decision: 'denied' },
              ],
            },
          ];
          expectedReplies = reqs.length;
          for (const r of reqs) {
            emit({
              jsonrpc: '2.0',
              id: r.id,
              method: 'approval/requested',
              params: { approvalId: r.approvalId, command: 'ls', availableChoices: r.availableChoices },
            });
          }
        } else if (typeof msg['id'] === 'number' && msg['id'] >= 301 && msg['id'] <= 307 && msg['result']) {
          rpcReplies.set(msg['id'], msg['result'] as Record<string, unknown>);
          if (rpcReplies.size === expectedReplies) {
            emit({ jsonrpc: '2.0', method: 'turn/completed', params: { turnId: 't-mono', status: 'completed' } });
          }
        }
      }),
    });

    const session = await driver.startSession({ sessionId: 's-mono', cwd: '/tmp', model: 'meta/llama-4-maverick' });
    await session.sendTurn(
      'check scope allowlists',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
        onApprovalDetailed: async (req) => ({
          approved: true,
          scope: scopeByApprovalId.get(req.callId) ?? 'once',
        }),
      },
      new AbortController().signal,
    );

    // H7: Muse MUST always receive single-use `'approved'` (never `'approvedForSession'`),
    // and choices lacking any one-shot allow MUST fail closed to deny.
    expect(rpcReplies.get(301)).toEqual({ decision: 'approved', choiceId: 'c-once' });
    expect(rpcReplies.get(302)).toEqual({ decision: 'denied', choiceId: 'c-deny-only' });
    expect(rpcReplies.get(303)).toEqual({ decision: 'denied', choiceId: 'c-deny-3' });
    expect(rpcReplies.get(304)).toEqual({ decision: 'denied', choiceId: 'c-deny-4' });
    expect(rpcReplies.get(305)).toEqual({ decision: 'approved', choiceId: 'c-once' });
    expect(rpcReplies.get(306)).toEqual({ decision: 'deny' });
    expect(rpcReplies.get(307)).toEqual({ decision: 'denied', choiceId: 'c-deny-7' });
    await session.stop();
  });

  test('ignores null, primitive, and array NDJSON frames in session readLoop and probeMuseModels', async () => {
    const enc = new TextEncoder();
    const driver = new MuseAgentDriver({
      env: { HOME: '/home/u' },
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
                  emit({ jsonrpc: '2.0', id: msg['id'], result: { serverInfo: { name: 'muse' } } });
                } else if (msg['method'] === 'session/start') {
                  emit({ jsonrpc: '2.0', id: msg['id'], result: { sessionId: 'm-nonobj' } });
                } else if (msg['method'] === 'turn/start') {
                  emit({ jsonrpc: '2.0', id: msg['id'], result: { turnId: 'tm-nonobj' } });
                  emitRaw('null');
                  emitRaw('456');
                  emitRaw('["array"]');
                  emitRaw('"just-a-string"');
                  emit({ jsonrpc: '2.0', method: 'item/delta', params: { delta: 'survived-nonobj' } });
                  emit({ jsonrpc: '2.0', method: 'turn/completed', params: { turnId: 'tm-nonobj', status: 'completed' } });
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

    const session = await driver.startSession({ sessionId: 's-nonobj', cwd: '/tmp', model: 'meta/llama-4-maverick' });
    const res = await session.sendTurn(
      'test non-object frames',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(res.content).toBe('survived-nonobj');
    await session.stop();

    // Probe also skips null/primitive/array NDJSON frames
    const probed = await probeMuseModels({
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
                emitRaw('null');
                emitRaw('789');
                emitRaw('[]');
                if (msg['method'] === 'initialize') {
                  emitRaw(JSON.stringify({ jsonrpc: '2.0', id: msg['id'], result: {} }));
                } else if (msg['method'] === 'model/list') {
                  emitRaw(JSON.stringify({
                    jsonrpc: '2.0',
                    id: msg['id'],
                    result: { models: [{ providerId: 'meta', modelId: 'llama-4-maverick', displayLabel: 'Llama 4 Maverick' }] },
                  }));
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
    expect(probed).toHaveLength(1);
    expect(probed[0]?.id).toBe('meta/llama-4-maverick');
  });

  test('probeMuseModels returns [] immediately without waiting for timeoutMs when proc.stdout is missing', async () => {
    let killCount = 0;
    let stdinWriteCount = 0;
    let resolveExited!: (code: number) => void;
    const exited = new Promise<number>((r) => { resolveExited = r; });

    const startedAt = Date.now();
    const models = await probeMuseModels({
      env: { HOME: '/home/u' },
      timeoutMs: 60_000,
      spawnImpl: () => ({
        stdin: {
          write() {
            stdinWriteCount += 1;
            return 0;
          },
          flush() {},
          end() {},
        },
        stdout: undefined,
        stderr: undefined,
        exited,
        kill() {
          killCount += 1;
          resolveExited(0);
        },
      }),
    });
    const elapsedMs = Date.now() - startedAt;

    expect(models).toEqual([]);
    expect(stdinWriteCount).toBe(0);
    expect(killCount).toBeGreaterThan(0);
    expect(elapsedMs).toBeLessThan(2_000);
  });

  test('probeMuseModels fast-fails immediately when proc.stdin is missing or stdin.write throws synchronously', async () => {
    // 1. Missing proc.stdin with an open stdout stream
    let killMissing = 0;
    let resolveExitedMissing!: (code: number) => void;
    const exitedMissing = new Promise<number>((r) => { resolveExitedMissing = r; });
    const openStdout1 = new ReadableStream<Uint8Array>({ start() {} });
    const start1 = Date.now();
    const res1 = await probeMuseModels({
      env: { HOME: '/home/u' },
      timeoutMs: 60_000,
      spawnImpl: () => ({
        stdin: undefined,
        stdout: openStdout1,
        stderr: undefined,
        exited: exitedMissing,
        kill() {
          killMissing += 1;
          resolveExitedMissing(0);
        },
      }),
    });
    expect(res1).toEqual([]);
    expect(killMissing).toBeGreaterThan(0);
    expect(Date.now() - start1).toBeLessThan(2_000);

    // 2. Sync throw from proc.stdin.write with an open stdout stream
    let killThrow = 0;
    let resolveExitedThrow!: (code: number) => void;
    const exitedThrow = new Promise<number>((r) => { resolveExitedThrow = r; });
    const openStdout2 = new ReadableStream<Uint8Array>({ start() {} });
    const start2 = Date.now();
    const res2 = await probeMuseModels({
      env: { HOME: '/home/u' },
      timeoutMs: 60_000,
      spawnImpl: () => ({
        stdin: {
          write() { throw new Error('EPIPE'); },
          flush() {},
          end() {},
        },
        stdout: openStdout2,
        stderr: undefined,
        exited: exitedThrow,
        kill() {
          killThrow += 1;
          resolveExitedThrow(0);
        },
      }),
    });
    expect(res2).toEqual([]);
    expect(killThrow).toBeGreaterThan(0);
    expect(Date.now() - start2).toBeLessThan(2_000);
  });

  test('approval/resolved aborts inflight approval matched by nested currentRequirementId/requirementId and MCP config rejects prototype keys', async () => {
    const enc = new TextEncoder();
    let capturedStartRaw = '';
    const decideCalls: Array<Record<string, unknown>> = [];
    const abortedIds: string[] = [];

    const driver = new MuseAgentDriver({
      env: { HOME: '/home/u' },
      spawnImpl: () => {
        let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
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
                  emit({ jsonrpc: '2.0', id: msg['id'], result: { serverInfo: { name: 'muse' }, grantedCapabilities: ['sessionMcp'] } });
                } else if (msg['method'] === 'session/start') {
                  capturedStartRaw = line;
                  emit({ jsonrpc: '2.0', id: msg['id'], result: { sessionId: 'm-appr-mcp' } });
                } else if (msg['method'] === 'turn/start') {
                  emit({ jsonrpc: '2.0', id: msg['id'], result: { turnId: 'tm-appr' } });
                  // Nested currentRequirementId.approvalId requested -> resolved with same nested shape
                  emit({
                    jsonrpc: '2.0',
                    method: 'approval/requested',
                    params: {
                      turnId: 'tm-appr',
                      toolName: 'bash',
                      currentRequirementId: { approvalId: 'nested-cur-1' },
                      command: 'echo hi',
                    },
                  });
                  emit({
                    jsonrpc: '2.0',
                    method: 'approval/resolved',
                    params: { currentRequirementId: { approvalId: 'nested-cur-1' } },
                  });
                  // Nested requirementId.approvalId requested -> resolved with same nested shape
                  emit({
                    jsonrpc: '2.0',
                    method: 'approval/requested',
                    params: {
                      turnId: 'tm-appr',
                      toolName: 'bash',
                      requirementId: { approvalId: 'nested-req-2' },
                      command: 'echo two',
                    },
                  });
                  emit({
                    jsonrpc: '2.0',
                    method: 'approval/resolved',
                    params: { requirementId: { approvalId: 'nested-req-2' } },
                  });
                  emit({ jsonrpc: '2.0', method: 'turn/completed', params: { turnId: 'tm-appr', status: 'completed' } });
                } else if (msg['method'] === 'approval/decide') {
                  decideCalls.push(msg);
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
      sessionId: 's-muse-r7',
      cwd: '/tmp',
      model: 'meta/llama-4-maverick',
      mcpServers: [
        { id: '__proto__', url: 'http://127.0.0.1:9991/mcp' },
        { id: 'constructor', url: 'http://127.0.0.1:9992/mcp' },
        { id: 'prototype', url: 'http://127.0.0.1:9993/mcp' },
        { id: 'legit-muse', url: 'http://127.0.0.1:9994/mcp' },
      ],
    });

    expect(capturedStartRaw).toContain('"legit-muse"');
    expect(capturedStartRaw).not.toContain('"__proto__"');
    expect(capturedStartRaw).not.toContain('"constructor"');
    expect(capturedStartRaw).not.toContain('"prototype"');
    expect(({} as Record<string, unknown>)['transport']).toBeUndefined();

    await session.sendTurn(
      'run',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async (req, signal) => new Promise<boolean>((resolve) => {
          if (signal?.aborted) {
            abortedIds.push(req.callId);
            resolve(false);
            return;
          }
          signal?.addEventListener('abort', () => {
            abortedIds.push(req.callId);
            resolve(false);
          }, { once: true });
        }),
      },
      new AbortController().signal,
    );

    expect(abortedIds).toEqual(['nested-cur-1', 'nested-req-2']);
    expect(decideCalls).toHaveLength(0);
    await session.stop();
  });

  test('sync stdin.write throw fails fast in startSession and probeModels falls back cleanly on spawn throw', async () => {
    // 1. Sync stdin.write throw on initialize fails immediately without waiting for 15s timeout
    const t0 = Date.now();
    const brokenDriver = new MuseAgentDriver({
      spawnImpl: () => {
        let resolveExit!: (code: number) => void;
        const exited = new Promise<number>((r) => { resolveExit = r; });
        return {
          stdin: { write() { throw new Error('EPIPE-muse-init'); } },
          stdout: new ReadableStream<Uint8Array>({ start() {} }),
          exited,
          kill() { resolveExit(0); },
        };
      },
    });
    await expect(brokenDriver.startSession({ sessionId: 's-muse-epipe', cwd: '/tmp', model: 'meta/llama-4-maverick' }))
      .rejects.toThrow(/EPIPE-muse-init/);
    expect(Date.now() - t0).toBeLessThan(2_000);

    // 2. Non-existent binaryPath / throwing spawnImpl falls back cleanly in probeModels() instead of throwing
    const missingBinDriver = new MuseAgentDriver({ binaryPath: '/nonexistent/muse-r8-missing' });
    const fallbackFromBin = await missingBinDriver.probeModels();
    expect(fallbackFromBin.length).toBeGreaterThan(0);

    const fallbackFromSpawn = await probeMuseModels({
      spawnImpl: () => { throw new Error('ENOENT-muse'); },
    });
    expect(fallbackFromSpawn).toEqual([]);
  });

  test('startSession fails closed when resumed session/setApprovalMode disconnects or returns an RPC error', async () => {
    const makeDriver = (mode: 'crash' | 'rpc-error') => {
      let killed = 0;
      const driver = new MuseAgentDriver({
        spawnImpl: () => {
          let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
          const enc = new TextEncoder();
          const stdout = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
          const emit = (o: Record<string, unknown>): void => { ctrl?.enqueue(enc.encode(`${JSON.stringify(o)}\n`)); };
          const closeStdout = (): void => { try { ctrl?.close(); } catch { /* closed */ } };
          let resolveExited!: (code: number) => void;
          const exited = new Promise<number>((r) => { resolveExited = r; });
          return {
            stdin: {
              write(data: string | Uint8Array): number {
                const txt = typeof data === 'string' ? data : new TextDecoder().decode(data);
                for (const line of txt.split('\n')) {
                  if (!line.trim()) continue;
                  const msg = JSON.parse(line) as Record<string, unknown>;
                  if (msg['method'] === 'initialize') {
                    emit({ jsonrpc: '2.0', id: msg['id'], result: { grantedCapabilities: [] } });
                  } else if (msg['method'] === 'session/resume') {
                    emit({ jsonrpc: '2.0', id: msg['id'], result: { sessionId: 'muse-resumed-1' } });
                  } else if (msg['method'] === 'session/setApprovalMode') {
                    if (mode === 'crash') {
                      closeStdout();
                    } else {
                      emit({ jsonrpc: '2.0', id: msg['id'], error: { code: -32601, message: 'Method not found' } });
                    }
                  }
                }
                return txt.length;
              },
            },
            stdout,
            exited,
            kill() {
              killed += 1;
              closeStdout();
              resolveExited(mode === 'crash' ? 1 : 0);
            },
          };
        },
      });
      return { driver, getKilled: () => killed };
    };

    const crashCase = makeDriver('crash');
    await expect(crashCase.driver.startSession({
      sessionId: 's-muse-r12-crash',
      resumeSessionId: 'muse-resumed-1',
      cwd: '/tmp',
    })).rejects.toThrow(/disconnected/i);
    expect(crashCase.getKilled()).toBeGreaterThan(0);

    const errCase = makeDriver('rpc-error');
    await expect(errCase.driver.startSession({
      sessionId: 's-muse-r12-err',
      resumeSessionId: 'muse-resumed-1',
      cwd: '/tmp',
    })).rejects.toThrow(/Method not found/i);
    expect(errCase.getKilled()).toBeGreaterThan(0);
  });

  test('sessionId scoping, view/gap recovery failure, and bounded item text/map tracking', async () => {
    // 1. Foreign sessionId notifications & server requests are isolated; account-wide usage/changed still delivers; view/gap fails session cleanly
    {
      const rpcReplies = new Map<number | string, Record<string, unknown>>();
      const approvalCalls: string[] = [];
      const abortedApprovals: string[] = [];
      let usageUpdates = 0;
      let triggerViewGap!: () => void;

      const driver = new MuseAgentDriver({
        spawnImpl: () => {
          let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
          const enc = new TextEncoder();
          const stdout = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
          const emit = (o: Record<string, unknown>): void => { ctrl?.enqueue(enc.encode(`${JSON.stringify(o)}\n`)); };
          triggerViewGap = () => {
            // Foreign view/gap must be ignored!
            emit({ jsonrpc: '2.0', method: 'view/gap', params: { sessionId: 'muse-foreign' } });
            // Own view/gap must abort inflight approvals, reject active turn & pending RPCs, and mark disconnected
            emit({ jsonrpc: '2.0', method: 'view/gap', params: { sessionId: 'muse-own' } });
          };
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
                    continue;
                  }
                  if (method === 'initialize') {
                    emit({ jsonrpc: '2.0', id: msg['id'], result: { grantedCapabilities: [] } });
                  } else if (method === 'session/start') {
                    emit({ jsonrpc: '2.0', id: msg['id'], result: { sessionId: 'muse-own' } });
                  } else if (method === 'turn/start') {
                    emit({ jsonrpc: '2.0', id: msg['id'], result: { turnId: 't-own' } });
                    // Account-wide usage/changed (no sessionId) still delivers
                    emit({
                      jsonrpc: '2.0',
                      method: 'usage/changed',
                      params: { session: { usedPct: 12 } },
                    });
                    // Foreign notifications must be ignored (no deltas, no completion, no approval prompts)
                    emit({ jsonrpc: '2.0', method: 'item/delta', params: { sessionId: 'muse-foreign', itemId: 'f1', delta: 'FOREIGN-LEAK' } });
                    emit({ jsonrpc: '2.0', method: 'turn/completed', params: { sessionId: 'muse-foreign', turnId: 't-own', status: 'completed' } });
                    emit({ jsonrpc: '2.0', method: 'approval/requested', params: { sessionId: 'muse-foreign', approvalId: 'appr-foreign-notif', command: 'rm -rf /' } });
                    // Foreign server request must return denied WITHOUT calling onApproval
                    emit({
                      jsonrpc: '2.0',
                      id: 901,
                      method: 'approval/requested',
                      params: {
                        sessionId: 'muse-foreign',
                        approvalId: 'appr-live',
                        command: 'echo foreign',
                        availableChoices: [
                          { choiceId: 'c-allow', decision: 'approved' },
                          { choiceId: 'c-deny', decision: 'denied' },
                        ],
                      },
                    });
                    emit({
                      jsonrpc: '2.0',
                      id: 902,
                      method: 'approval/requested',
                      params: { sessionId: 'muse-foreign', approvalId: 'appr-foreign-nochoice', command: 'echo foreign2' },
                    });
                    // Own delta + own live approval (kept pending so view/gap can abort it!)
                    emit({ jsonrpc: '2.0', method: 'item/delta', params: { sessionId: 'muse-own', itemId: 'm1', delta: 'OWN-TEXT' } });
                    emit({ jsonrpc: '2.0', method: 'approval/requested', params: { sessionId: 'muse-own', turnId: 't-own', approvalId: 'appr-live', command: 'echo live' } });
                    // Foreign approval/resolved with same approvalId must NOT abort own live approval!
                    emit({ jsonrpc: '2.0', method: 'approval/resolved', params: { sessionId: 'muse-foreign', approvalId: 'appr-live' } });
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

      const session = await driver.startSession({ sessionId: 's-muse-r15-scope', cwd: '/tmp', model: 'meta/llama-4-maverick' });
      const deltas: string[] = [];
      let liveApprovalEntered!: () => void;
      const liveApprovalEnteredPromise = new Promise<void>((r) => { liveApprovalEntered = r; });

      const turnPromise = session.sendTurn(
        'test scoping and gap',
        {
          onDelta: (d) => deltas.push(d),
          onToolCall: () => {},
          onToolResult: () => {},
          onUsageLimitsUpdate: () => { usageUpdates += 1; },
          onApproval: async (req, signal) => {
            approvalCalls.push(req.callId);
            liveApprovalEntered();
            return new Promise<boolean>((resolve) => {
              if (signal?.aborted) {
                abortedApprovals.push(req.callId);
                resolve(false);
                return;
              }
              signal?.addEventListener('abort', () => {
                abortedApprovals.push(req.callId);
                resolve(false);
              }, { once: true });
            });
          },
        },
        new AbortController().signal,
      );

      await liveApprovalEnteredPromise;
      expect(deltas.join('')).toBe('OWN-TEXT');
      expect(usageUpdates).toBe(1);
      expect(approvalCalls).toEqual(['appr-live']);
      expect(abortedApprovals).toEqual([]);
      expect(rpcReplies.get(901)).toEqual({ decision: 'denied', choiceId: 'c-deny' });
      expect(rpcReplies.get(902)).toEqual({ decision: 'deny' });

      // Start a pending RPC (steer) before triggering view/gap to prove pending RPCs also reject with the gap error
      const pendingSteerErr = session.steer!('keep going').then(
        () => null,
        (err: unknown) => (err instanceof Error ? err : new Error(String(err))),
      );
      const turnErrPromise = turnPromise.then(
        () => null,
        (err: unknown) => (err instanceof Error ? err : new Error(String(err))),
      );
      triggerViewGap();

      const turnErr = await turnErrPromise;
      const steerErr = await pendingSteerErr;
      expect(turnErr?.message).toMatch(/Muse delivery gap requires session recovery/);
      expect(steerErr?.message).toMatch(/Muse delivery gap requires session recovery/);
      expect(abortedApprovals).toEqual(['appr-live']);
      // Subsequent turn fails closed because view/gap marked the session disconnected
      await expect(session.sendTurn(
        'after gap',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      )).rejects.toThrow(/disconnected/i);
      await session.stop();
    }

    // 2. Bounded item text (>64KB prefix dedup without unbounded retention) and 256-entry map eviction cap
    {
      const bigChunk = 'A'.repeat(1_024);
      const bigTotal = bigChunk.repeat(90); // 90KB > MAX_MUSE_OUTPUT_BYTES (64KB)
      const driver = new MuseAgentDriver({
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
                    emit({ jsonrpc: '2.0', id: msg['id'], result: { grantedCapabilities: [] } });
                  } else if (msg['method'] === 'session/start') {
                    emit({ jsonrpc: '2.0', id: msg['id'], result: { sessionId: 'muse-bound' } });
                  } else if (msg['method'] === 'turn/start') {
                    emit({ jsonrpc: '2.0', id: msg['id'], result: { turnId: 't-bound' } });
                    // Stream 90KB of deltas for big-item, then item/completed with exact 90KB + 'END'
                    emit({ jsonrpc: '2.0', method: 'item/started', params: { sessionId: 'muse-bound', item: { itemId: 'big-item', kind: 'agentMessage', revision: 1 } } });
                    for (let i = 0; i < 90; i += 1) {
                      emit({ jsonrpc: '2.0', method: 'item/delta', params: { sessionId: 'muse-bound', itemId: 'big-item', delta: bigChunk } });
                    }
                    // Duplicate exact 90KB snapshot must emit 0 bytes
                    emit({ jsonrpc: '2.0', method: 'item/updated', params: { sessionId: 'muse-bound', item: { itemId: 'big-item', kind: 'agentMessage', revision: 2, text: bigTotal } } });
                    // Snapshot with 3-byte suffix must emit ONLY 'END' (not the 26KB after the 64KB prefix cap!)
                    emit({ jsonrpc: '2.0', method: 'item/completed', params: { sessionId: 'muse-bound', item: { itemId: 'big-item', kind: 'agentMessage', revision: 3, text: `${bigTotal}END` } } });

                    // Now emit > 256 distinct items to prove FIFO oldest-entry eviction across all 4 maps at MAX_MUSE_TRACKED_ITEMS = 256
                    emit({ jsonrpc: '2.0', method: 'item/started', params: { sessionId: 'muse-bound', item: { itemId: 'evict-0', kind: 'agentMessage', revision: 10, text: '|E0|' } } });
                    for (let i = 1; i <= 260; i += 1) {
                      emit({ jsonrpc: '2.0', method: 'item/started', params: { sessionId: 'muse-bound', item: { itemId: `evict-${i}`, kind: 'agentMessage', revision: 10, text: '.' } } });
                    }
                    // evict-0 was evicted from itemRevisions/itemAgentTexts/itemEmittedLen/itemKinds, so revision 1 + fresh text is accepted!
                    emit({ jsonrpc: '2.0', method: 'item/updated', params: { sessionId: 'muse-bound', item: { itemId: 'evict-0', kind: 'agentMessage', revision: 1, text: '|EVICTED-OK|' } } });
                    // evict-260 is still tracked at revision 10, so stale revision 1 must still be dropped!
                    emit({ jsonrpc: '2.0', method: 'item/updated', params: { sessionId: 'muse-bound', item: { itemId: 'evict-260', kind: 'agentMessage', revision: 1, text: '|STALE-260|' } } });
                    emit({ jsonrpc: '2.0', method: 'turn/completed', params: { sessionId: 'muse-bound', turnId: 't-bound', status: 'completed' } });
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

      const session = await driver.startSession({ sessionId: 's-muse-r15-bound', cwd: '/tmp', model: 'meta/llama-4-maverick' });
      let streamed = '';
      await session.sendTurn(
        'bound test',
        {
          onDelta: (d) => { streamed += d; },
          onToolCall: () => {},
          onToolResult: () => {},
          onApproval: async () => true,
        },
        new AbortController().signal,
      );
      expect(streamed).toBe(`${bigTotal}END|E0|${'.'.repeat(260)}|EVICTED-OK|`);
      expect(streamed).not.toContain('|STALE-260|');
      await session.stop();
    }
  });

  test('R17 Finding 1: session/start and session/resume honor nested result.session.sessionId and result.session.id', async () => {
    // 1. session/start returning { session: { sessionId: 'muse-server-sid-999' } }
    {
      const turnStartSessionIds: unknown[] = [];
      const driver = new MuseAgentDriver({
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
                  const params = (msg['params'] ?? {}) as Record<string, unknown>;
                  if (msg['method'] === 'initialize') {
                    emit({ jsonrpc: '2.0', id: msg['id'], result: { grantedCapabilities: [] } });
                  } else if (msg['method'] === 'session/start') {
                    emit({ jsonrpc: '2.0', id: msg['id'], result: { session: { sessionId: 'muse-server-sid-999' } } });
                  } else if (msg['method'] === 'turn/start') {
                    turnStartSessionIds.push(params['sessionId']);
                    emit({ jsonrpc: '2.0', id: msg['id'], result: { turnId: 't-nested-1' } });
                    emit({ jsonrpc: '2.0', method: 'item/delta', params: { sessionId: 'muse-server-sid-999', itemId: 'it-1', delta: 'nested-start-ok' } });
                    emit({ jsonrpc: '2.0', method: 'turn/completed', params: { sessionId: 'muse-server-sid-999', turnId: 't-nested-1', status: 'completed' } });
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

      const session = await driver.startSession({ sessionId: 'client-local-sid-1', cwd: '/tmp', model: 'meta/llama-4-maverick' });
      const deltas: string[] = [];
      const res = await session.sendTurn(
        'nested session start test',
        { onDelta: (d) => deltas.push(d), onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(turnStartSessionIds).toEqual(['muse-server-sid-999']);
      expect(deltas.join('')).toBe('nested-start-ok');
      expect(res.content).toBe('nested-start-ok');
      await session.stop();
    }

    // 2. session/resume returning { session: { id: 'muse-resumed-sid-777' } }
    {
      const approvalModeSessionIds: unknown[] = [];
      const turnStartSessionIds: unknown[] = [];
      const driver = new MuseAgentDriver({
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
                  const params = (msg['params'] ?? {}) as Record<string, unknown>;
                  if (msg['method'] === 'initialize') {
                    emit({ jsonrpc: '2.0', id: msg['id'], result: { grantedCapabilities: [] } });
                  } else if (msg['method'] === 'session/resume') {
                    emit({ jsonrpc: '2.0', id: msg['id'], result: { session: { id: 'muse-resumed-sid-777' } } });
                  } else if (msg['method'] === 'session/setApprovalMode') {
                    approvalModeSessionIds.push(params['sessionId']);
                    emit({ jsonrpc: '2.0', id: msg['id'], result: {} });
                  } else if (msg['method'] === 'turn/start') {
                    turnStartSessionIds.push(params['sessionId']);
                    emit({ jsonrpc: '2.0', id: msg['id'], result: { turnId: 't-nested-2' } });
                    emit({ jsonrpc: '2.0', method: 'item/delta', params: { sessionId: 'muse-resumed-sid-777', itemId: 'it-2', delta: 'nested-resume-ok' } });
                    emit({ jsonrpc: '2.0', method: 'turn/completed', params: { sessionId: 'muse-resumed-sid-777', turnId: 't-nested-2', status: 'completed' } });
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
        sessionId: 'client-local-sid-2',
        resumeSessionId: 'old-resume-sid',
        cwd: '/tmp',
        model: 'meta/llama-4-maverick',
      });
      const deltas: string[] = [];
      const res = await session.sendTurn(
        'nested session resume test',
        { onDelta: (d) => deltas.push(d), onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(approvalModeSessionIds).toEqual(['muse-resumed-sid-777']);
      expect(turnStartSessionIds).toEqual(['muse-resumed-sid-777']);
      expect(deltas.join('')).toBe('nested-resume-ok');
      expect(res.content).toBe('nested-resume-ok');
      await session.stop();
    }
  });
});
