import { describe, expect, test } from 'bun:test';
import { CodexAgentDriver, type CodexSubprocessLike } from './index.ts';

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
          onReq(JSON.parse(line) as Record<string, unknown>, send);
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

describe('Milestone C: Codex CLI approvalPolicy, requestUserInput, acceptForSession & live probes', () => {
  test('thread/start enforces approvalPolicy=on-request, bridges requestUserInput & acceptForSession, and probes models/account/rateLimits', async () => {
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
          send({ jsonrpc: '2.0', id, result: { account: { loggedIn: true, email: 'c@example.com', planType: 'plus' } } });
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
    expect(sawThreadStartParams?.['approvalPolicy']).toBe('on-request');
    expect(String(sawThreadStartParams?.['developerInstructions'] ?? '')).toContain('Workspace directory: /tmp');
    const mcpCfg = (sawThreadStartParams?.['config'] as { mcp_servers?: Record<string, unknown> })?.mcp_servers;
    expect(mcpCfg?.['docs']).toEqual({ url: 'https://mcp.example', http_headers: { Authorization: 'Bearer tok' } });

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
    expect(serverResponses[0]).toEqual({ jsonrpc: '2.0', id: 'srv_1', result: { decision: 'acceptForSession' } });
    expect(serverResponses[1]).toEqual({ jsonrpc: '2.0', id: 'srv_2', result: { answers: { q_confirm: { answers: ['no'] } } } });
    await sess.stop();

    // Live probes
    expect((await driver.probeModels())[0]?.id).toBe('openai/gpt-5-codex');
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
    expect(seenApprovalReqs[1]?.unverifiableReason).toContain('non-string');
    await sess2.stop();
  });
});
