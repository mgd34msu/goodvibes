import { describe, expect, test } from 'bun:test';
import type { DriverAuthFlowSnapshot } from '@goodvibes/driver-core';
import { answerCodex } from './codex-stand-in.ts';
import { CodexAgentDriver, normalizeCodexModelId, type CodexSubprocessLike } from './index.ts';

function makeStubCodex(onReq: (msg: Record<string, unknown>, send: (obj: Record<string, unknown>) => void) => void): CodexSubprocessLike {
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  const enc = new TextEncoder();
  const stdout = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
  let resolveExit!: (code: number) => void;
  const exited = new Promise<number>((r) => { resolveExit = r; });
  let closed = false;
  const send = (obj: Record<string, unknown>): void => {
    if (!closed) {
      try { ctrl.enqueue(enc.encode(`${JSON.stringify(obj)}\n`)); } catch { /* closed */ }
    }
  };
  return {
    stdin: {
      write(data: string | Uint8Array) {
        const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
        for (const line of text.split('\n')) {
          if (!line.trim()) continue;
          answerCodex(JSON.parse(line) as Record<string, unknown>, send, onReq);
        }
        return text.length;
      },
      end() {
        if (!closed) { closed = true; try { ctrl.close(); } catch { /* ignore */ } resolveExit(0); }
      },
    },
    stdout,
    exited,
    kill() {
      if (!closed) { closed = true; try { ctrl.close(); } catch { /* ignore */ } resolveExit(0); }
    },
  };
}

describe('Codex CLI approvalPolicy, requestUserInput, acceptForSession & live probes', () => {
  test('thread/start sends the approvalPolicy of the Low level,bridges requestUserInput & acceptForSession, and probes models/account/rateLimits', async () => {
    let sawInitCaps: Record<string, unknown> | undefined;
    let sawThreadStartParams: Record<string, unknown> | undefined;
    const serverResponses: Array<Record<string, unknown>> = [];

    const driver = new CodexAgentDriver({
      spawnImpl: () => makeStubCodex((msg, send) => {
        const id = msg['id'];
        const method = typeof msg['method'] === 'string' ? msg['method'] : '';
        const params = (msg['params'] ?? {}) as Record<string, unknown>;
        if (!method && id !== undefined) {
          serverResponses.push(msg);
          if (serverResponses.length === 2) {
            send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: 'codex ok' } });
            send({ jsonrpc: '2.0', method: 'turn/completed', params: { status: 'completed' } });
          }
          return;
        }
        if (method === 'initialize') {
          sawInitCaps = params['capabilities'] as Record<string, unknown>;
          send({ jsonrpc: '2.0', id, result: {} });
        } else if (method === 'thread/start') {
          sawThreadStartParams = params;
          send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr_1' } } });
        } else if (method === 'turn/start') {
          send({ jsonrpc: '2.0', id, result: { turn: { id: 'turn_1' } } });
          send({
            jsonrpc: '2.0',
            id: 'srv_1',
            method: 'item/commandExecution/requestApproval',
            params: { itemId: 'i1', command: 'bun test' },
          });
          send({
            jsonrpc: '2.0',
            id: 'srv_2',
            method: 'item/tool/requestUserInput',
            params: { itemId: 'i2', toolName: 'confirm_tool', questions: [{ id: 'q_confirm', question: 'Proceed?' }] },
          });
        } else if (method === 'model/list') {
          send({ jsonrpc: '2.0', id, result: { data: [{ id: 'gpt-5-codex', displayName: 'GPT-5 Codex' }] } });
        } else if (method === 'account/read') {
          send({ jsonrpc: '2.0', id, result: { account: { type: 'chatgpt', email: 'c@example.com', planType: 'plus' }, requiresOpenaiAuth: true } });
        } else if (method === 'account/rateLimits/read') {
          send({ jsonrpc: '2.0', id, result: { rateLimits: { primary: { usedPercent: 31 }, secondary: { usedPercent: 12 } } } });
        }
      }),
    });

    const sess = await driver.startSession({
      sessionId: 'codex_c',
      cwd: '/tmp',
      model: 'openai/gpt-5-codex',
      mcpServers: [{ id: 'docs', url: 'https://mcp.example', headers: { Authorization: 'Bearer tok' } }],
    });

    expect(sawInitCaps).toEqual({ experimentalApi: true });
    expect(sawThreadStartParams?.['approvalPolicy']).toBe('untrusted');
    expect(String(sawThreadStartParams?.['developerInstructions'] ?? '')).toContain('Workspace directory: /tmp');
    const mcpCfg = (sawThreadStartParams?.['config'] as { mcp_servers?: Record<string, unknown> })?.mcp_servers;
    expect(mcpCfg?.['docs']).toEqual({
      url: 'https://mcp.example', http_headers: { Authorization: 'Bearer tok' }, startup_timeout_sec: 31_536_000, tool_timeout_sec: 31_536_000,
    });

    const res = await sess.sendTurn(
      'run tests',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
        onApprovalDetailed: async (req) => ({
          approved: req.toolName === 'exec',
          scope: req.toolName === 'exec' ? 'session' : 'once',
        }),
      },
      new AbortController().signal,
    );
    expect(res.content).toBe('codex ok');
    // Approving for the session is Codex's own `acceptForSession`.
    expect(serverResponses[0]).toEqual({ jsonrpc: '2.0', id: 'srv_1', result: { decision: 'acceptForSession' } });
    // A declined question sends no answers, never a "no".
    expect(serverResponses[1]).toEqual({ jsonrpc: '2.0', id: 'srv_2', result: { answers: {} } });
    await sess.stop();

    // Live probes
    expect(await driver.probeModels()).toMatchObject({ models: [{ id: 'gpt-5-codex' }], account: 'c@example.com' });
    expect(await driver.authStatus()).toMatchObject({ loggedIn: true, email: 'c@example.com', subscriptionType: 'plus' });
    const usage = await driver.probeUsage();
    expect(usage.available).toBe(true);
    expect(usage.windows.map((w) => [w.label, w.usedPct])).toEqual([['session', 31], ['weekly', 12]]);

    // Array command validation: valid string[] joins cleanly, malformed array sets unverifiableReason, pre-aborted signal returns cancelled immediately
    const seenApprovalReqs: Array<{ command?: string | undefined; unverifiableReason?: string | undefined }> = [];
    const driver2 = new CodexAgentDriver({
      spawnImpl: () => makeStubCodex((msg, send) => {
        const id = msg['id'];
        const method = typeof msg['method'] === 'string' ? msg['method'] : '';
        if (!method && id !== undefined) {
          if (id === 'cmd_bad') {
            send({ jsonrpc: '2.0', method: 'turn/completed', params: { status: 'completed' } });
          }
          return;
        }
        if (method === 'initialize') send({ jsonrpc: '2.0', id, result: {} });
        else if (method === 'thread/start') send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr_2' } } });
        else if (method === 'turn/start') {
          send({ jsonrpc: '2.0', id, result: { turn: { id: 'turn_2' } } });
          send({
            jsonrpc: '2.0',
            id: 'cmd_ok',
            method: 'item/commandExecution/requestApproval',
            params: { itemId: 'c_ok', command: ['bun', 'test'] },
          });
          send({
            jsonrpc: '2.0',
            id: 'cmd_bad',
            method: 'item/commandExecution/requestApproval',
            params: { itemId: 'c_bad', command: ['bun', 123] },
          });
        }
      }),
    });
    const sess2 = await driver2.startSession({ sessionId: 'codex_c2', cwd: '/tmp', model: 'openai/gpt-5-codex' });
    const preAborted = new AbortController();
    preAborted.abort();
    const cancelledRes = await sess2.sendTurn(
      'skip',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      preAborted.signal,
    );
    expect(cancelledRes).toEqual({ content: '', cancelled: true });

    await sess2.sendTurn(
      'check arrays',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => false,
        onApprovalDetailed: async (req) => {
          seenApprovalReqs.push({ command: req.command, unverifiableReason: req.unverifiableReason });
          return { approved: false, scope: 'once' };
        },
      },
      new AbortController().signal,
    );
    expect(seenApprovalReqs[0]).toEqual({ command: 'bun test', unverifiableReason: undefined });
    expect(seenApprovalReqs[1]?.command).toBeUndefined();
    expect(seenApprovalReqs[1]?.unverifiableReason).toMatch(/is no command in "command"/);
    await sess2.stop();

    // F6: Real Codex wire schema: params.tokenUsage.last, params.turn.{status,error:{message}}, setModel activeModel, and grantRoot/permissions.fileSystem extraction
    let sawRealTokens = 0;
    let sawModelOnTurn: string | undefined;
    let sawGrantPaths: readonly string[] | undefined;
    const realDriver = new CodexAgentDriver({
      spawnImpl: () => makeStubCodex((msg, send) => {
        const id = msg['id'];
        const method = typeof msg['method'] === 'string' ? msg['method'] : '';
        if (method === 'initialize') send({ jsonrpc: '2.0', id, result: {} });
        else if (method === 'thread/start') send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr_real' } } });
        else if (method === 'thread/setModel') send({ jsonrpc: '2.0', id, result: {} });
        else if (method === 'turn/start') {
          sawModelOnTurn = (msg['params'] as Record<string, unknown>)['model'] as string | undefined;
          send({ jsonrpc: '2.0', id, result: { turn: { id: 'trn_1' } } });
          send({
            jsonrpc: '2.0',
            id: 'perm_fs',
            method: 'item/permissions/requestApproval',
            params: {
              itemId: 'p1',
              grantRoot: '/home/dev/.goodvibes/v4',
              permissions: { fileSystem: { write: ['/home/dev/.goodvibes/v4/goodvibes.db'] } },
            },
          });
        } else if (id === 'perm_fs') {
          send({
            jsonrpc: '2.0',
            method: 'thread/tokenUsage/updated',
            params: {
              tokenUsage: {
                total: { inputTokens: 120, outputTokens: 30, cachedInputTokens: 50 },
                last: { inputTokens: 120, outputTokens: 30, cachedInputTokens: 50 },
              },
            },
          });
          send({
            jsonrpc: '2.0',
            method: 'turn/completed',
            params: { turn: { id: 'trn_1', status: 'failed', error: { message: '429 rate limit exceeded' } } },
          });
        }
      }),
    });
    const realSess = await realDriver.startSession({ sessionId: 'codex_real', cwd: '/tmp', model: 'openai/gpt-5-codex' });
    await realSess.setModel?.('openai/gpt-5.4');
    await expect(
      realSess.sendTurn(
        'test',
        {
          onDelta: () => {},
          onToolCall: () => {},
          onToolResult: () => {},
          onUsage: (u) => { sawRealTokens = u.inputTokens + u.outputTokens; },
          onApproval: async () => false,
          onApprovalDetailed: async (req) => {
            sawGrantPaths = req.targetPaths;
            return { approved: false, scope: 'once' };
          },
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow(/rate\/quota limit reached: 429 rate limit exceeded/i);
    expect(sawModelOnTurn).toBe('gpt-5.4');
    expect(sawRealTokens).toBe(150);
    expect(sawGrantPaths).toContain('/home/dev/.goodvibes/v4');
    await realSess.stop();

    // What an ended turn still sends is ignored or declined, also while the next one has no id yet.
    let turnStartCount = 0;
    let sendCodex!: (o: Record<string, unknown>) => void;
    let resolveSecondTurnStart!: () => void;
    let onSecondTurnStart!: () => void;
    const secondTurnStart = new Promise<void>((resolve) => { onSecondTurnStart = resolve; });
    let staleApprovalDeclined = false;
    let turn2ApprovalCalled = 0;
    const staleCodexDriver = new CodexAgentDriver({
      spawnImpl: () => makeStubCodex((msg, send) => {
        sendCodex = send;
        const id = msg['id'] as number | string | undefined;
        const method = msg['method'] as string | undefined;
        if (!method && id === 'stale_req_1') {
          const res = msg['result'] as Record<string, unknown> | undefined;
          if (res?.['decision'] === 'decline') staleApprovalDeclined = true;
          return;
        }
        if (method === 'initialize') send({ jsonrpc: '2.0', id, result: {} });
        else if (method === 'thread/start') send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr_stale' } } });
        else if (method === 'turn/start') {
          turnStartCount += 1;
          if (turnStartCount === 1) {
            send({ jsonrpc: '2.0', id, result: { turn: { id: 'trn_ended_1' } } });
            send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: 'trn_ended_1', status: 'interrupted' } } });
          } else {
            resolveSecondTurnStart = () => send({ jsonrpc: '2.0', id, result: { turn: { id: 'trn_live_2' } } });
            onSecondTurnStart();
          }
        }
      }),
    });
    const staleCodexSess = await staleCodexDriver.startSession({ sessionId: 'codex_stale', cwd: '/tmp', model: 'openai/gpt-5-codex' });
    const p1 = staleCodexSess.sendTurn('first', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, new AbortController().signal);
    expect((await p1).cancelled).toBe(true);
    const p2 = staleCodexSess.sendTurn(
      'second',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => {
          turn2ApprovalCalled += 1;
          return true;
        },
      },
      new AbortController().signal,
    );
    await secondTurnStart;
    sendCodex({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { turnId: 'trn_ended_1', delta: 'STALE' } });
    sendCodex({ jsonrpc: '2.0', id: 'stale_req_1', method: 'item/commandExecution/requestApproval', params: { turnId: 'trn_ended_1', itemId: 'i_stale', command: 'rm -rf /tmp/bad' } });
    sendCodex({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: 'trn_ended_1', status: 'interrupted' } } });
    // Now Turn 2's turn/start resolves and completes cleanly!
    resolveSecondTurnStart();
    await Promise.resolve();
    sendCodex({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { turnId: 'trn_live_2', delta: 'turn-2-ok' } });
    sendCodex({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: 'trn_live_2', status: 'completed' } } });
    const p2Res = await p2;
    expect(p2Res).toEqual({ content: 'turn-2-ok', cancelled: false });
    expect(turn2ApprovalCalled).toBe(0);
    expect(staleApprovalDeclined).toBe(true);
    await staleCodexSess.stop();

    // Codex approval and session-control regression checks:
    // - item/completed with status 'failed' emits 'error', and with 'declined' 'cancelled' (not 'done')
    // - post-stop() rollback/setModel/steer reject immediately without hanging
    // - probeStatus() and authStatus() read lowercase `home` case-insensitively
    const toolResultStatuses: Array<{ id: string; status: string }> = [];
    const r8CodexDriver = new CodexAgentDriver({
      spawnImpl: () => makeStubCodex((msg, send) => {
        const id = msg['id'];
        const method = typeof msg['method'] === 'string' ? msg['method'] : '';
        if (method === 'initialize') send({ jsonrpc: '2.0', id, result: {} });
        else if (method === 'thread/start') send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr_r8' } } });
        else if (method === 'turn/start') {
          send({ jsonrpc: '2.0', id, result: { turn: { id: 'trn_r8' } } });
          send({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'tc_dec', type: 'commandExecution', status: 'declined' } } });
          send({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'tc_fail', type: 'commandExecution', status: 'failed' } } });
          send({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'tc_ok', type: 'commandExecution', status: 'completed' } } });
          send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: 'trn_r8', status: 'completed' } } });
        }
        // Intentionally never reply to rollback/setModel/steer to prove post-stop() rejects immediately!
      }),
    });
    const r8CodexSess = await r8CodexDriver.startSession({ sessionId: 'codex_r8', cwd: '/tmp', model: 'openai/gpt-5-codex' });
    await r8CodexSess.sendTurn(
      'check declined status',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: (cid, st) => toolResultStatuses.push({ id: cid, status: st }),
        onApproval: async () => true,
      },
      new AbortController().signal,
    );
    expect(toolResultStatuses).toEqual([
      { id: 'tc_dec', status: 'cancelled' },
      { id: 'tc_fail', status: 'error' },
      { id: 'tc_ok', status: 'done' },
    ]);
    await r8CodexSess.stop();
    await expect(r8CodexSess.setModel!('openai/gpt-5.4')).rejects.toThrow(/closed/i);
    await expect(r8CodexSess.steer!('late steer')).rejects.toThrow(/closed/i);

    const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const fakeHome = mkdtempSync(join(tmpdir(), 'gv-codex-home-'));
    try {
      const ciHomeDriver = new CodexAgentDriver({
        binaryPath: process.execPath,
        env: { home: fakeHome },
      });
      expect(await ciHomeDriver.probeStatus()).toMatchObject({ authenticated: false, signInUnknown: true });
      mkdirSync(join(fakeHome, '.codex'), { recursive: true });
      writeFileSync(join(fakeHome, '.codex', 'auth.json'), '{}', 'utf8');
      const st = await ciHomeDriver.probeStatus();
      expect(st.authenticated).toBe(true);
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  test('signs in in the browser, with a code when the browser is elsewhere, and with a key that no error repeats', async () => {
    const asked: Array<Record<string, unknown>> = [];
    let account: Record<string, unknown> | null = null;
    let changes = 0;
    let notify: (message: Record<string, unknown>) => void = () => {};
    const driver = new CodexAgentDriver({
      onAuthChanged: () => { changes += 1; },
      spawnImpl: () => makeStubCodex((msg, send) => {
        notify = send;
        const { id, method } = msg;
        const params = (msg['params'] ?? {}) as Record<string, unknown>;
        if (method === 'initialize') send({ id, result: {} });
        else if (method === 'account/read') send({ id, result: { account, requiresOpenaiAuth: true } });
        else if (method === 'account/login/start') {
          asked.push(params);
          if (params['type'] === 'chatgpt') {
            // Codex can say that a sign-in is over before it has said which one it began.
            account = { type: 'chatgpt', email: 'c@example.com', planType: 'plus' };
            send({ method: 'account/login/completed', params: { loginId: 'login_1', success: true, error: null } });
            send({ id, result: { type: 'chatgpt', loginId: 'login_1', authUrl: 'https://auth.example.com/start' } });
          } else if (params['type'] === 'chatgptDeviceCode') {
            send({ id, result: { type: 'chatgptDeviceCode', loginId: 'login_2', verificationUrl: 'https://auth.example.com/device', userCode: 'ABCD-1234' } });
          } else if (params['apiKey'] === 'key-that-works') {
            account = { type: 'apiKey' };
            send({ id, result: { type: 'apiKey' } });
          } else send({ id, error: { code: -32600, message: `Incorrect API key provided: ${String(params['apiKey'])}` } });
        } else if (method === 'account/login/cancel') {
          asked.push(params);
          send({ id, result: { status: 'canceled' } });
        }
      }),
    });
    const until = async (flowId: string, status: string): Promise<DriverAuthFlowSnapshot> => {
      for (;;) {
        const flow = driver.getAuthFlow(flowId);
        if (flow?.status === status) return flow;
        await new Promise((resolve) => { setImmediate(resolve); });
      }
    };

    await until((await driver.startAuthLogin({ method: 'chatgpt' })).flowId, 'signed-in');
    expect(changes).toBe(1);
    expect(await driver.authStatus()).toMatchObject({ loggedIn: true, email: 'c@example.com', subscriptionType: 'plus' });

    const withCode = await driver.startAuthLogin({ method: 'chatgpt', remote: true });
    expect((await until(withCode.flowId, 'waiting')).step).toEqual({ kind: 'code', url: 'https://auth.example.com/device', code: 'ABCD-1234' });
    notify({ method: 'account/login/completed', params: { loginId: 'login_1', success: true, error: null } });
    expect(await driver.cancelAuthLogin(withCode.flowId)).toBe(true);
    expect(asked.at(-1)).toEqual({ loginId: 'login_2' });

    const withKey = await driver.startAuthLogin({ method: 'api-key' });
    await until(withKey.flowId, 'waiting');
    const refused = driver.answerAuthLogin(withKey.flowId, { kind: 'form', values: { apiKey: 'key-that-is-wrong' } });
    await expect(refused).rejects.toThrow(/^Codex did not take this API key\.$/);
    await driver.answerAuthLogin(withKey.flowId, { kind: 'form', values: { apiKey: 'key-that-works' } });
    await until(withKey.flowId, 'signed-in');
    expect(changes).toBe(2);
    expect(await driver.authStatus()).toMatchObject({ loggedIn: true, detail: 'with an API key' });
  });

  test('C--4: normalizeCodexModelId strips openai-codex/, openai:, openai-codex: across thread/start and turn/start, and after setModel', async () => {
    expect(normalizeCodexModelId('openai-codex/gpt-5-codex')).toBe('gpt-5-codex');
    expect(normalizeCodexModelId('openai:gpt-5-codex')).toBe('gpt-5-codex');
    expect(normalizeCodexModelId('openai-codex:gpt-5-codex')).toBe('gpt-5-codex');
    expect(normalizeCodexModelId('openai/gpt-5-codex')).toBe('gpt-5-codex');
    expect(normalizeCodexModelId('gpt-5-codex')).toBe('gpt-5-codex');

    let threadStartModel: unknown;
    const turnStartModels: unknown[] = [];
    const setModels: unknown[] = [];
    let turnSeq = 0;

    const driver = new CodexAgentDriver({
      spawnImpl: () => makeStubCodex((msg, send) => {
        const id = msg['id'];
        const method = typeof msg['method'] === 'string' ? msg['method'] : '';
        const params = (msg['params'] ?? {}) as Record<string, unknown>;
        if (method === 'initialize') send({ jsonrpc: '2.0', id, result: {} });
        else if (method === 'thread/start') {
          threadStartModel = params['model'];
          send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr_r9_model' } } });
        } else if (method === 'thread/setModel') {
          setModels.push(params['model']);
          send({ jsonrpc: '2.0', id, result: {} });
        } else if (method === 'turn/start') {
          turnSeq += 1;
          turnStartModels.push(params['model']);
          send({ jsonrpc: '2.0', id, result: { turn: { id: `trn_r9_${turnSeq}` } } });
          send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { turnId: `trn_r9_${turnSeq}`, delta: 'ok' } });
          send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: `trn_r9_${turnSeq}`, status: 'completed' } } });
        }
      }),
    });

    const sess = await driver.startSession({
      sessionId: 'codex_r9_models',
      cwd: '/tmp',
      model: 'openai-codex/gpt-5-codex',
    });
    expect(threadStartModel).toBe('gpt-5-codex');

    await sess.sendTurn(
      't1',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    await sess.setModel!('openai:gpt-5-codex');
    await sess.sendTurn(
      't2',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    await sess.setModel!('openai-codex:gpt-5-codex');
    await sess.sendTurn(
      't3',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );

    expect(turnStartModels).toEqual(['gpt-5-codex', 'gpt-5-codex', 'gpt-5-codex']);
    expect(setModels).toEqual([]);
    await sess.stop();
  });

  test('closure: probeUsage clamps used_percent, validates resetsAt/resets_at bounds, and sendTurn retains usage in DriverTurnResult', async () => {
    // 1. probeUsage clamps out-of-range used_percent, handles snake_case resets_at, and ignores invalid/non-finite resetsAt
    const usageProbeDriver1 = new CodexAgentDriver({
      spawnImpl: () => makeStubCodex((msg, send) => {
        const id = msg['id'];
        const method = typeof msg['method'] === 'string' ? msg['method'] : '';
        if (method === 'initialize') {
          send({ jsonrpc: '2.0', id, result: {} });
        } else if (method === 'account/rateLimits/read') {
          send({
            jsonrpc: '2.0',
            id,
            result: {
              rateLimits: {
                primary: { used_percent: 145, resets_at: 1_700_000_000 },
                secondary: { usedPercent: -12, resetsAt: 9e16 },
              },
            },
          });
        }
      }),
    });
    const limits1 = await usageProbeDriver1.probeUsage();
    expect(limits1.available).toBe(true);
    expect(limits1.windows).toEqual([
      { label: 'session', usedPct: 100, resetsAt: '2023-11-14T22:13:20.000Z' },
      { label: 'weekly', usedPct: 0 },
    ]);

    // 2. probeUsage skips NaN/Infinity used_percent and omits 0/NaN/Infinity resetsAt without throwing
    const usageProbeDriver2 = new CodexAgentDriver({
      spawnImpl: () => makeStubCodex((msg, send) => {
        const id = msg['id'];
        const method = typeof msg['method'] === 'string' ? msg['method'] : '';
        if (method === 'initialize') {
          send({ jsonrpc: '2.0', id, result: {} });
        } else if (method === 'account/rateLimits/read') {
          send({
            jsonrpc: '2.0',
            id,
            result: {
              rateLimits: {
                primary: { used_percent: 42, resetsAt: 0 },
                secondary: { used_percent: 'not-a-number', resetsAt: -50 },
              },
            },
          });
        }
      }),
    });
    const limits2 = await usageProbeDriver2.probeUsage();
    expect(limits2.windows).toEqual([{ label: 'session', usedPct: 42 }]);

    // 3. Direct NaN/Infinity in JSON-equivalent object (e.g. non-finite values cannot serialize through JSON, test overflow 1e309 -> null & 9e16 -> omitted)
    const usageProbeDriver3 = new CodexAgentDriver({
      spawnImpl: () => makeStubCodex((msg, send) => {
        const id = msg['id'];
        const method = typeof msg['method'] === 'string' ? msg['method'] : '';
        if (method === 'initialize') {
          send({ jsonrpc: '2.0', id, result: {} });
        } else if (method === 'account/rateLimits/read') {
          send({
            jsonrpc: '2.0',
            id,
            result: {
              rateLimits: {
                primary: { usedPercent: 55.6, resets_at: 9e16 },
                secondary: { used_percent: null, resetsAt: 0 },
              },
            },
          });
        }
      }),
    });
    const limits3 = await usageProbeDriver3.probeUsage();
    expect(limits3.windows).toEqual([{ label: 'session', usedPct: 56 }]);

    // 4. sendTurn retains streamed token usage in DriverTurnResult.usage
    let streamedUsage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number | undefined } | undefined;
    const turnDriver = new CodexAgentDriver({
      spawnImpl: () => makeStubCodex((msg, send) => {
        const id = msg['id'];
        const method = typeof msg['method'] === 'string' ? msg['method'] : '';
        if (method === 'initialize') {
          send({ jsonrpc: '2.0', id, result: {} });
        } else if (method === 'thread/start') {
          send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr_usage' } } });
        } else if (method === 'turn/start') {
          send({ jsonrpc: '2.0', id, result: { turn: { id: 'turn_usage_1' } } });
          send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: 'counted' } });
          send({
            jsonrpc: '2.0',
            method: 'thread/tokenUsage/updated',
            params: {
              tokenUsage: {
                total: { inputTokens: 310, outputTokens: 88, cachedInputTokens: 150 },
                last: { inputTokens: 310, outputTokens: 88, cachedInputTokens: 150 },
              },
            },
          });
          send({ jsonrpc: '2.0', method: 'turn/completed', params: { turnId: 'turn_usage_1', status: 'completed' } });
        }
      }),
    });
    const sess = await turnDriver.startSession({ sessionId: 's_codex_usage', cwd: '/tmp' });
    const res = await sess.sendTurn(
      'count tokens',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
        onUsage: (u) => { streamedUsage = u; },
      },
      new AbortController().signal,
    );
    expect(res.content).toBe('counted');
    expect(streamedUsage).toEqual({ inputTokens: 310, outputTokens: 88, cacheReadTokens: 150 });
    expect(res.usage).toEqual({ inputTokens: 310, outputTokens: 88, cacheReadTokens: 150 });
    await sess.stop();
  });

  test('binds additionalWorkspaceRoots, splits readOnlyWorkspaceRoots into extraRoBinds, and sets readOnlyCwd for plan, non-owner, and read-only cwd', async () => {
    const capturedOpts: Array<{
      readonly extraRoBinds?: readonly string[] | undefined;
      readonly extraRwBinds?: readonly string[] | undefined;
      readonly readOnlyCwd?: boolean | undefined;
    }> = [];
    const driver = new CodexAgentDriver({
      binaryPath: 'codex',
      requireOsContainment: true,
      spawnContainedImpl: (argv, opts) => {
        capturedOpts.push({
          extraRoBinds: opts.extraRoBinds,
          extraRwBinds: opts.extraRwBinds,
          readOnlyCwd: opts.readOnlyCwd,
        });
        const proc = makeStubCodex((msg, send) => {
          const id = msg['id'];
          const method = typeof msg['method'] === 'string' ? msg['method'] : '';
          if (method === 'initialize') send({ jsonrpc: '2.0', id, result: {} });
          else if (method === 'thread/start') send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr_binds' } } });
        });
        return {
          pid: proc.pid ?? 54001,
          stdin: proc.stdin,
          stdout: proc.stdout,
          stderr: proc.stderr,
          exited: proc.exited,
          kill: (sig) => proc.kill(sig),
          wrappedCmd: [...argv],
          containmentStatus: 'host',
          sandboxedWithBwrap: false,
          sandboxBackend: 'none',
        };
      },
    });
    const session = await driver.startSession({
      sessionId: 'codex_ro_binds',
      cwd: '/workspace/primary',
      additionalWorkspaceRoots: ['/workspace/rw-repo', '/workspace/ro-repo'],
      readOnlyWorkspaceRoots: ['/workspace/ro-repo'],
    });
    expect(capturedOpts).toHaveLength(1);
    expect(capturedOpts[0]!.readOnlyCwd).toBeUndefined();
    expect(capturedOpts[0]!.extraRwBinds).toContain('/workspace/rw-repo');
    expect(capturedOpts[0]!.extraRwBinds).not.toContain('/workspace/ro-repo');
    expect(capturedOpts[0]!.extraRoBinds).toContain('/workspace/ro-repo');
    await session.stop();

    for (const opts of [
      { sessionId: 'codex_ro_plan', cwd: '/workspace/primary', permissionMode: 'plan' as const },
      { sessionId: 'codex_ro_nonowner', cwd: '/workspace/primary', turnInputParty: { party: 'other' as const, who: 'peer' } },
      { sessionId: 'codex_ro_cwd', cwd: '/workspace/ro-repo', readOnlyWorkspaceRoots: ['/workspace/ro-repo'] },
    ]) {
      const prevLen = capturedOpts.length;
      const s = await driver.startSession(opts);
      expect(capturedOpts.length).toBe(prevLen + 1);
      expect(capturedOpts[prevLen]!.readOnlyCwd).toBe(true);
      await s.stop();
    }
  });
});
