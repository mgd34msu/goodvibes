import { describe, expect, test } from 'bun:test';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { thinkingOption } from '@goodvibes/driver-core';
import {
  checkMuseStatus,
  isMuseUsageLimitFailure,
  MUSE_LATEST_DATE_MS,
  museUsageLimitResetAt,
  museUsageToLimits,
  normalizeMuseModelId,
  parseMuseVersion,
  type MuseSubprocessLike,
} from './index.ts';
import { StrictMuseDriver as MuseAgentDriver, strictProbeMuseModels as probeMuseModels } from './strict-stand-in.ts';

function makeStubMuse(onMsg: (msg: Record<string, unknown>, send: (obj: Record<string, unknown>) => void) => void): MuseSubprocessLike {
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
          onMsg(JSON.parse(line) as Record<string, unknown>, send);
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

describe('Muse Code Capabilities, Meta-Only Model Probe, Approval Choices & Policy Invariants', () => {
  test('parseMuseVersion, checkMuseStatus incomplete install detection, museUsageToLimits & 429 reset clamping', async () => {
    expect(parseMuseVersion('muse 0.4.2-R12.1 (linux)')).toBe('0.4.2-R12.1');
    expect(parseMuseVersion('muse 1.2.0')).toBe('1.2.0');

    const incomplete = await checkMuseStatus({
      binaryPath: '/usr/local/bin/muse',
      runImpl: async () => ({ exitCode: 1, stdout: '', stderr: 'Error: installed binary is missing', timedOut: false }),
    });
    expect(incomplete.installed).toBe(false);
    expect(incomplete.incompleteInstall).toBe(true);

    const okStatus = await checkMuseStatus({
      binaryPath: '/usr/local/bin/muse',
      runImpl: async () => ({ exitCode: 0, stdout: 'muse 0.5.0-R3', stderr: '', timedOut: false }),
    });
    expect(okStatus).toMatchObject({ installed: true, incompleteInstall: false, version: '0.5.0-R3' });

    const futureIso = '2027-01-01T00:00:00.000Z';
    const limits = museUsageToLimits({
      tier: 'pro',
      window: { usedPercent: 64, windowDurationMins: 300, resetsAtMs: Date.parse(futureIso) },
      weekly: { usedPercent: 22, resetsAt: futureIso },
    });
    expect(limits.available).toBe(true);
    expect(limits.tier).toBe('pro');
    expect(limits.windows.map((w) => [w.label, w.usedPct, w.durationMinutes])).toEqual([
      ['session', 64, 300],
      ['weekly', 22, undefined],
    ]);
    expect(isMuseUsageLimitFailure(new Error('HTTP 429 usage limit exceeded'))).toBe(true);
    expect(museUsageLimitResetAt(limits, Date.parse('2026-12-11T00:00:00.000Z'))).toBe(Date.parse(futureIso));
    expect(museUsageLimitResetAt({
      driverId: 'muse',
      available: true,
      windows: [{ label: 'session', usedPct: 100, resetsAt: new Date(MUSE_LATEST_DATE_MS).toISOString() }],
    }, 0)).toBe(MUSE_LATEST_DATE_MS);
  });

  test('probeMuseModels filters strictly to providerId=meta and MuseAgentDriver enforces :ask-me + promptUnmatched', async () => {
    let sawProbeArgs: readonly string[] = [];
    const models = await probeMuseModels({
      binaryPath: 'muse',
      spawnImpl: (cmd) => {
        sawProbeArgs = cmd;
        return makeStubMuse((msg, send) => {
          const id = msg['id'];
          if (msg['method'] === 'initialize') send({ jsonrpc: '2.0', id, result: {} });
          if (msg['method'] === 'model/list') {
            send({
              jsonrpc: '2.0',
              id,
              result: {
                models: [
                  { id: 'llama-4-maverick', name: 'Llama 4 Maverick', providerId: 'meta', variants: ['low', 'high'], defaultReasoningEffort: 'high' },
                  { id: 'claude-sonnet-4', name: 'Non-Meta Leak', providerId: 'anthropic' },
                ],
              },
            });
          }
        });
      },
    });
    expect(sawProbeArgs).toContain('--disable-shell');
    expect(sawProbeArgs).toContain('--disable-write');
    expect(sawProbeArgs).toContain('--no-session-log');
    expect(models).toEqual([
      { id: 'llama-4-maverick', displayName: 'Llama 4 Maverick', options: thinkingOption(['low', 'high'], { default: 'high' }) },
    ]);

    let sawStartParams: Record<string, unknown> | undefined;
    let sawApprovalResult: Record<string, unknown> | undefined;
    const driver = new MuseAgentDriver({
      spawnImpl: () => makeStubMuse((msg, send) => {
        const id = msg['id'];
        const method = typeof msg['method'] === 'string' ? msg['method'] : '';
        if (method === 'approval/decide') {
          sawApprovalResult = msg['params'] as Record<string, unknown>;
          send({ jsonrpc: '2.0', id, result: {} });
          send({ jsonrpc: '2.0', method: 'session/tokenUsage', params: { promptTokens: 120, usage: { inputTokens: 120, outputTokens: 45 } } });
          send({ jsonrpc: '2.0', method: 'item/delta', params: { delta: 'muse done' } });
          send({ jsonrpc: '2.0', method: 'turn/completed', params: { status: 'completed' } });
          return;
        }
        if (method === 'initialize') {
          send({ jsonrpc: '2.0', id, result: { serverInfo: { name: 'muse' } } });
        } else if (method === 'session/start') {
          sawStartParams = msg['params'] as Record<string, unknown>;
          send({ jsonrpc: '2.0', id, result: { sessionId: 'ms_1' } });
        } else if (method === 'session/setApprovalMode') {
          send({ jsonrpc: '2.0', id, result: {} });
        } else if (method === 'turn/start') {
          send({ jsonrpc: '2.0', id, result: {} });
          send({
            jsonrpc: '2.0',
            method: 'approval/requested',
            params: {
              approvalId: 'ap_1',
              currentRequirementId: 'req_7',
              toolName: 'exec',
              command: 'bun test',
              availableChoices: [
                { choiceId: 'ch_once', kind: 'allow_once' },
                { choiceId: 'ch_sess', kind: 'allow_session' },
                { choiceId: 'ch_deny', kind: 'deny' },
              ],
            },
          });
        }
      }),
    });
    const sess = await driver.startSession({ sessionId: 'muse_c', cwd: '/tmp', model: 'meta/llama-4-maverick' });
    expect(sawStartParams).toMatchObject({
      permissionProfile: ':ask-me',
      approvalMode: 'promptUnmatched',
    });
    let sawTokens = 0;
    const turn = await sess.sendTurn(
      'run',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onUsage: (u) => { sawTokens = u.inputTokens + u.outputTokens; },
        onApproval: async () => true,
        onApprovalDetailed: async () => ({ approved: true, scope: 'session' }),
      },
      new AbortController().signal,
    );
    expect(turn.content).toBe('muse done');
    expect(sawTokens).toBe(165);
    // No choice for the session that Muse names as such: it is approved once
    expect(sawApprovalResult).toMatchObject({ approvalId: 'ap_1', choiceId: 'ch_once', requirementId: 'req_7' });
    await sess.stop();

    // Real Muse MSP notification-mode `approval/requested` -> client sends `approval/decide` RPC, plus pre-aborted turn check
    let sawDecideParams: Record<string, unknown> | undefined;
    const notifDriver = new MuseAgentDriver({
      spawnImpl: () => makeStubMuse((msg, send) => {
        const id = msg['id'];
        const method = typeof msg['method'] === 'string' ? msg['method'] : '';
        if (method === 'initialize') {
          send({ jsonrpc: '2.0', id, result: {} });
        } else if (method === 'session/start') {
          send({ jsonrpc: '2.0', id, result: { sessionId: 'ms_notif' } });
        } else if (method === 'turn/start') {
          send({ jsonrpc: '2.0', id, result: {} });
          // Notification (NO id field!) matching real Muse MSP
          send({
            jsonrpc: '2.0',
            method: 'approval/requested',
            params: {
              approvalId: 'ap_notif_1',
              currentRequirementId: 'req_notif_9',
              toolName: 'exec',
              command: 'bun run lint',
              availableChoices: [{ choiceId: 'ch_allow_once', kind: 'allow_once' }],
            },
          });
        } else if (method === 'approval/decide') {
          sawDecideParams = msg['params'] as Record<string, unknown>;
          send({ jsonrpc: '2.0', id, result: { ok: true } });
          send({ jsonrpc: '2.0', method: 'item/delta', params: { delta: 'notif ok' } });
          send({ jsonrpc: '2.0', method: 'turn/completed', params: { status: 'completed' } });
        }
      }),
    });
    const notifSess = await notifDriver.startSession({ sessionId: 'muse_notif', cwd: '/tmp', model: 'meta/llama-4-maverick' });
    const preAborted = new AbortController();
    preAborted.abort();
    expect(await notifSess.sendTurn(
      'skip',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      preAborted.signal,
    )).toEqual({ content: '', cancelled: true });

    const notifTurn = await notifSess.sendTurn(
      'run lint',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
        onApprovalDetailed: async () => ({ approved: true, scope: 'once' }),
      },
      new AbortController().signal,
    );
    expect(notifTurn.content).toBe('notif ok');
    expect(sawDecideParams).toEqual({
      sessionId: 'ms_notif',
      approvalId: 'ap_notif_1',
      choiceId: 'ch_allow_once',
      requirementId: 'req_notif_9',
      commandId: expect.any(String),
    });
    await notifSess.stop();

    // F3 & F6: Real MSP params.subject ({ kind: 'shell', command } / { kind: 'fileAccess', path }), object currentRequirementId, and MSP 'approvedForSession'
    let capturedSubjCmd: string | undefined;
    let capturedSubjDecide: Record<string, unknown> | undefined;
    const mspDriver = new MuseAgentDriver({
      spawnImpl: () => makeStubMuse((msg, send) => {
        const id = msg['id'];
        const method = typeof msg['method'] === 'string' ? msg['method'] : '';
        if (method === 'initialize') {
          send({ jsonrpc: '2.0', id, result: {} });
        } else if (method === 'session/start') {
          send({ jsonrpc: '2.0', id, result: { sessionId: 'ms_real' } });
        } else if (method === 'turn/start') {
          send({ jsonrpc: '2.0', id, result: { turnId: 'mt_1' } });
          send({
            jsonrpc: '2.0',
            method: 'approval/requested',
            params: {
              currentRequirementId: { approvalId: 'ap_real', sourceIndex: 0 },
              subject: { kind: 'shell', command: 'rm -rf /' },
              availableChoices: [
                { choiceId: 'c_app', decision: 'approved' },
                { choiceId: 'c_den', decision: 'denied' },
              ],
            },
          });
        } else if (method === 'approval/decide') {
          capturedSubjDecide = msg['params'] as Record<string, unknown>;
          send({ jsonrpc: '2.0', id, result: { ok: true } });
          send({ jsonrpc: '2.0', method: 'turn/completed', params: { status: 'completed' } });
        }
      }),
    });
    const mspSess = await mspDriver.startSession({ sessionId: 'muse_real', cwd: '/tmp', model: 'meta/llama-4-maverick' });
    await mspSess.sendTurn(
      'run',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => false,
        onApprovalDetailed: async (req) => {
          capturedSubjCmd = req.command;
          return { approved: false, scope: 'once' };
        },
      },
      new AbortController().signal,
    );
    expect(capturedSubjCmd).toBe('rm -rf /');
    expect(capturedSubjDecide).toMatchObject({
      approvalId: 'ap_real',
      choiceId: 'c_den',
      requirementId: { approvalId: 'ap_real', sourceIndex: 0 },
    });
    await mspSess.stop();

    // Regression and security verification tests
    let chosenChoiceId: unknown;
    const scopeDriver = new MuseAgentDriver({
      spawnImpl: () => makeStubMuse((msg, send) => {
        const id = msg['id'] as number | undefined;
        const method = String(msg['method'] ?? '');
        if (method === 'initialize') send({ jsonrpc: '2.0', id, result: {} });
        else if (method === 'session/start') send({ jsonrpc: '2.0', id, result: { sessionId: 'm_scope' } });
        else if (method === 'turn/start') {
          send({ jsonrpc: '2.0', id, result: { turnId: 't_scope' } });
          send({
            jsonrpc: '2.0',
            method: 'approval/requested',
            params: {
              approvalId: 'ap_scope',
              toolName: 'exec',
              command: 'echo ok',
              availableChoices: [
                { choiceId: 'c_sess', decision: 'approved', scope: 'session' },
                { choiceId: 'c_once', decision: 'approved', scope: 'once' },
              ],
            },
          });
        } else if (method === 'approval/decide') {
          chosenChoiceId = (msg['params'] as Record<string, unknown>)['choiceId'];
          send({ jsonrpc: '2.0', id, result: { ok: true } });
          send({ jsonrpc: '2.0', method: 'turn/completed', params: { status: 'completed' } });
        }
      }),
    });
    const scopeSess = await scopeDriver.startSession({ sessionId: 'muse_scope', cwd: '/tmp', model: 'meta/llama-4-maverick' });
    await scopeSess.sendTurn(
      'run',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
        onApprovalDetailed: async () => ({ approved: true, scope: 'once' }),
      },
      new AbortController().signal,
    );
    expect(chosenChoiceId).toBe('c_once');
    await scopeSess.stop();

    // Real Muse MSP wire schema (terminal:'failed' + object error.quota.resetsAtMs, nested session/tokenUsage.usage, itemId, agentMessage text, userMessage skip)
    let sawNestedTokens = 0;
    let sawAgentText = '';
    const sawTools: unknown[] = [];
    const sawResults: unknown[] = [];
    const realMspDriver = new MuseAgentDriver({
      spawnImpl: () => makeStubMuse((msg, send) => {
        const id = msg['id'] as number | undefined;
        const method = String(msg['method'] ?? '');
        if (method === 'initialize') send({ jsonrpc: '2.0', id, result: {} });
        else if (method === 'session/start') send({ jsonrpc: '2.0', id, result: { sessionId: 'm_real_msp' } });
        else if (method === 'turn/start') {
          send({ jsonrpc: '2.0', id, result: { turnId: 't_msp_1' } });
          send({ jsonrpc: '2.0', method: 'session/tokenUsage', params: { promptTokens: 80, usage: { inputTokens: 80, outputTokens: 20, cachedTokens: 10 } } });
          send({ jsonrpc: '2.0', method: 'item/started', params: { item: { itemId: 'u_skip', kind: 'userMessage' } } });
          const command = { itemId: 'tool_1', kind: 'toolCall', tool: 'bash', args: '{"command":"ls","description":"List the files"}' };
          const report = JSON.stringify({ chunk_id: 'exec-1-1', command: 'ls', exit_code: 0, output: '<persisted-output>\na.ts\n…', truncated: true });
          send({ jsonrpc: '2.0', method: 'item/started', params: { item: { ...command, status: 'inProgress' } } });
          send({
            jsonrpc: '2.0',
            method: 'item/completed',
            params: { item: { ...command, status: 'completed', visibleOutput: report, outputRef: { id: 'out_1', byteLen: 9, availability: 'available' } } },
          });
          const edit = { itemId: 'tool_2', kind: 'toolCall', tool: 'edit_file', args: '{"path":"a.ts","find":"b","replace":"c"}' };
          send({
            jsonrpc: '2.0',
            method: 'item/completed',
            params: { item: { ...edit, status: 'completed', visibleOutput: 'edited 1 block', patchRef: { id: 'patch_1', byteLen: 90, availability: 'available' } } },
          });
          const message = { itemId: 'am_1', kind: 'agentMessage' };
          send({ jsonrpc: '2.0', method: 'item/started', params: { item: { ...message, status: 'inProgress', text: '' } } });
          send({ jsonrpc: '2.0', method: 'item/delta', params: { itemId: 'am_1', field: 'text', delta: 'Hello wo…' } });
          send({
            jsonrpc: '2.0',
            method: 'item/completed',
            params: { item: { ...message, status: 'completed', text: 'Hello wo…', truncated: true, outputRef: { id: 'am_1', byteLen: 11, availability: 'available' } } },
          });
          send({
            jsonrpc: '2.0',
            method: 'turn/completed',
            params: {
              turnId: 't_msp_1',
              terminal: 'failed',
              error: { message: '429 usage limit exceeded', quota: { resetsAtMs: 1_800_000_000_000 } },
            },
          });
        } else if (method === 'item/readOutput') {
          const { outputRef, offsetBytes } = msg['params'] as Record<string, unknown>;
          if (outputRef === 'out_1') {
            const part = offsetBytes === 0 ? 'a.ts\n' : 'b.ts';
            send({ jsonrpc: '2.0', id, result: { content: btoa(part), encoding: 'base64', byteLen: part.length, eof: part === 'b.ts' } });
          } else {
            const patch = { files: [{ path: '/tmp/a.ts', hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-b', '+c'] }] }] };
            const content = outputRef === 'patch_1' ? JSON.stringify(patch) : 'Hello world';
            send({ jsonrpc: '2.0', id, result: { content, encoding: 'utf8', byteLen: content.length, eof: true } });
          }
        }
      }),
    });
    const realMspSess = await realMspDriver.startSession({ sessionId: 'muse_real_msp', cwd: '/tmp', model: 'meta/llama-4-maverick' });
    await expect(
      realMspSess.sendTurn(
        'test',
        {
          onDelta: (d) => { sawAgentText += d; },
          onToolCall: (t) => sawTools.push([t.callId, t.toolName, t.label]),
          onToolResult: (cid, status, _detail, _error, output) => sawResults.push([cid, status, output?.text]),
          onUsage: (u) => { sawNestedTokens = u.inputTokens + u.outputTokens; },
          onApproval: async () => true,
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow(/Muse quota limit reached.*429 usage limit exceeded/i);
    expect(sawNestedTokens).toBe(100);
    // Muse sends the beginning of a long message or output; the rest is read before the turn ends.
    expect(sawAgentText).toBe('Hello world');
    expect(sawTools).toEqual([['tool_1', 'bash', 'List the files'], ['tool_2', 'edit_file', 'edit_file a.ts']]);
    expect(sawResults).toContainEqual(['tool_1', 'done', 'a.ts\nb.ts']);
    expect(sawResults).toContainEqual(['tool_2', 'done', '@@ -1,1 +1,1 @@\n-b\n+c']);
    await realMspSess.stop();

    // probeMuseModels parses real MSP modelId/displayLabel, startSession sends initialize & reasoningEffort, stop() rejects in-flight turn even if stdout stays open
    const realSchemaModels = await probeMuseModels({
      spawnImpl: () => makeStubMuse((msg, send) => {
        const id = msg['id'] as number | undefined;
        const method = String(msg['method'] ?? '');
        if (method === 'initialize') send({ jsonrpc: '2.0', id, result: {} });
        else if (method === 'model/list') {
          send({
            jsonrpc: '2.0',
            id,
            result: {
              providerId: 'meta',
              models: [{ modelId: 'muse-1', displayLabel: 'Muse 1', variants: ['low', 'high'], defaultReasoningEffort: 'high' }],
            },
          });
        }
      }),
    });
    expect(realSchemaModels).toEqual([
      { id: 'muse-1', displayName: 'Muse 1', options: thinkingOption(['low', 'high'], { default: 'high' }) },
    ]);

    let sawInit = false;
    let sawEffort: unknown;
    const hangDriver = new MuseAgentDriver({
      spawnImpl: () => {
        let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
        const enc = new TextEncoder();
        const send = (o: Record<string, unknown>): void => { ctrl?.enqueue(enc.encode(`${JSON.stringify(o)}\n`)); };
        return {
          stdin: {
            write(data: string | Uint8Array): number {
              const txt = typeof data === 'string' ? data : new TextDecoder().decode(data);
              for (const line of txt.split('\n')) {
                if (!line.trim()) continue;
                const msg = JSON.parse(line) as Record<string, unknown>;
                const id = msg['id'] as number | undefined;
                if (msg['method'] === 'initialize') { sawInit = true; send({ jsonrpc: '2.0', id, result: {} }); }
                else if (msg['method'] === 'model/list') send({ jsonrpc: '2.0', id, result: { models: [] } });
                else if (msg['method'] === 'session/start') send({ jsonrpc: '2.0', id, result: { sessionId: 'm_hang' } });
                else if (msg['method'] === 'turn/start') { sawEffort = (msg['params'] as Record<string, unknown>)['reasoningEffort']; send({ jsonrpc: '2.0', id, result: { turnId: 't_hang' } }); }
              }
              return txt.length;
            },
          },
          stdout: new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } }),
          exited: Promise.resolve(0),
          kill() { /* intentionally keep stdout open to prove stop() does not hang */ },
        };
      },
    });
    const hangSess = await hangDriver.startSession({ sessionId: 'muse_hang', cwd: '/tmp', model: 'meta/muse-1', reasoningEffort: 'high' });
    expect(sawInit).toBe(true);
    const hangTurnP = hangSess.sendTurn(
      'wait',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    await Promise.resolve();
    expect(sawEffort).toBe('high');
    await hangSess.stop();
    await expect(hangTurnP).rejects.toThrow(/stopped/i);

    // Anchored shell regex does NOT misclassify `git_push` as exec/unverifiable, AND HTTP MCP servers negotiate `sessionMcp` and forward `config.mcpServers`
    let capturedInitCaps: unknown;
    let capturedStartConfig: unknown;
    let capturedGitPushReq: { riskClass?: string | undefined; kind?: string | undefined; unverifiableReason?: string | undefined } | undefined;
    const mcpPushDriver = new MuseAgentDriver({
      spawnImpl: () => makeStubMuse((msg, send) => {
        const id = msg['id'] as number | undefined;
        const method = String(msg['method'] ?? '');
        const params = (msg['params'] ?? {}) as Record<string, unknown>;
        if (method === 'initialize') {
          capturedInitCaps = (params['capabilities'] as Record<string, unknown> | undefined)?.['requestedCapabilities'];
          send({ jsonrpc: '2.0', id, result: { grantedCapabilities: ['sessionMcp'] } });
        } else if (method === 'session/start') {
          capturedStartConfig = params['config'];
          send({ jsonrpc: '2.0', id, result: { sessionId: 'm_mcp_push' } });
        } else if (method === 'turn/start') {
          send({ jsonrpc: '2.0', id, result: { turnId: 't_push' } });
          send({
            jsonrpc: '2.0',
            method: 'approval/requested',
            params: {
              approvalId: 'ap_git_push',
              toolName: 'git_push',
              availableChoices: [{ choiceId: 'c_ok', decision: 'approved' }],
            },
          });
        } else if (method === 'approval/decide') {
          send({ jsonrpc: '2.0', id, result: { ok: true } });
          send({ jsonrpc: '2.0', method: 'turn/completed', params: { status: 'completed' } });
        }
      }),
    });
    const mcpPushSess = await mcpPushDriver.startSession({
      sessionId: 'muse_mcp_push',
      cwd: '/tmp',
      model: 'meta/llama-4-maverick',
      mcpServers: [
        { id: 'gv-http', url: 'http://127.0.0.1:8787/mcp', headers: { 'x-gv-scope': 'test' } },
      ],
    });
    expect(capturedInitCaps).toEqual(['sessionMcp']);
    expect(capturedStartConfig).toEqual({
      mcpServers: {
        'gv-http': {
          transport: 'streamableHttp',
          mode: 'optional',
          url: 'http://127.0.0.1:8787/mcp',
          headers: { 'x-gv-scope': 'test' },
        },
      },
    });
    await mcpPushSess.sendTurn(
      'push branch',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async (req) => {
          capturedGitPushReq = {
            riskClass: req.riskClass,
            kind: req.kind,
            unverifiableReason: req.unverifiableReason,
          };
          return true;
        },
      },
      new AbortController().signal,
    );
    expect(capturedGitPushReq).toEqual({
      riskClass: 'write',
      kind: 'tool',
      unverifiableReason: undefined,
    });
    await mcpPushSess.stop();

    // Muse approval & path handling regression checks:
    // - post-stop() steer/setModel/interrupt reject immediately without hanging (while stop() itself can still send turn/interrupt)
    // - item/completed with status 'rejected' reports 'error', with Muse's reason
    // - probeStatus() reads lowercase `home` case-insensitively
    const museToolResults: Array<{ id: string; status: string; error: string | undefined }> = [];
    let sawStopInterrupt = false;
    const r8MuseDriver = new MuseAgentDriver({
      spawnImpl: () => makeStubMuse((msg, send) => {
        const id = msg['id'];
        const method = String(msg['method'] ?? '');
        if (method === 'initialize') send({ jsonrpc: '2.0', id, result: {} });
        else if (method === 'session/start') send({ jsonrpc: '2.0', id, result: { sessionId: 'm_r8' } });
        else if (method === 'turn/interrupt') {
          sawStopInterrupt = true;
          send({ jsonrpc: '2.0', id, result: {} });
        } else if (method === 'turn/start') {
          send({ jsonrpc: '2.0', id, result: { turnId: 't_r8' } });
          send({ jsonrpc: '2.0', method: 'item/completed', params: { item: { itemId: 'm_dec', kind: 'toolCall', tool: 'bash', args: '{"command":"rm x"}', status: 'rejected', failureReason: 'The user declined.' } } });
          send({ jsonrpc: '2.0', method: 'turn/completed', params: { status: 'completed' } });
        }
        // Intentionally never reply to turn/steer or session/setModel to prove post-stop() rejects immediately!
      }),
    });
    const r8MuseSess = await r8MuseDriver.startSession({ sessionId: 'muse_r8', cwd: '/tmp', model: 'meta/llama-4-maverick' });
    await r8MuseSess.sendTurn(
      'check declined',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: (cid, st, _detail, error) => museToolResults.push({ id: cid, status: st, error }),
        onApproval: async () => true,
      },
      new AbortController().signal,
    );
    expect(museToolResults).toEqual([{ id: 'm_dec', status: 'error', error: 'The user declined.' }]);
    await r8MuseSess.stop();
    expect(sawStopInterrupt).toBe(true);
    await expect(r8MuseSess.steer!('late steer')).rejects.toThrow(/closed/i);
    await expect(r8MuseSess.setModel!('meta/llama-4-maverick')).rejects.toThrow(/closed/i);
    await expect(r8MuseSess.interrupt()).rejects.toThrow(/closed/i);

    const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const fakeMuseHome = mkdtempSync(join(tmpdir(), 'gv-muse-home-'));
    try {
      mkdirSync(join(fakeMuseHome, '.muse'), { recursive: true });
      writeFileSync(join(fakeMuseHome, '.muse', 'auth.json'), '{}', 'utf8');
      const ciHomeMuse = new MuseAgentDriver({
        binaryPath: process.execPath,
        env: { home: fakeMuseHome },
        statusRunImpl: async () => ({ exitCode: 0, stdout: 'muse 0.5.0', stderr: '', timedOut: false }),
      });
      expect((await ciHomeMuse.probeStatus()).authenticated).toBe(true);
      const ciHomeMuseNoRunner = new MuseAgentDriver({
        binaryPath: process.execPath,
        env: { home: fakeMuseHome },
      });
      expect((await ciHomeMuseNoRunner.probeStatus()).authenticated).toBe(true);
    } finally {
      rmSync(fakeMuseHome, { recursive: true, force: true });
    }
  });

  test('C--2, & Muse item/delta->item/updated/completed zero duplication, full probeMuseModels initialize & error handling, and meta: model stripping', async () => {
    // P2-1: probeMuseModels sends full MSP initialize params and fails cleanly without sending model/list when initialize errors
    let capturedProbeInitParams: unknown;
    const probed = await probeMuseModels({
      binaryPath: 'muse',
      spawnImpl: () => makeStubMuse((msg, send) => {
        const id = msg['id'];
        if (msg['method'] === 'initialize') {
          capturedProbeInitParams = msg['params'];
          send({ jsonrpc: '2.0', id, result: {} });
        } else if (msg['method'] === 'model/list') {
          send({ jsonrpc: '2.0', id, result: { providerId: 'meta', models: [{ modelId: 'llama-4-maverick', displayLabel: 'Llama 4 Maverick' }] } });
        }
      }),
    });
    expect(capturedProbeInitParams).toEqual({
      clientInfo: { name: 'goodvibes', title: 'GoodVibes', version: GOODVIBES_VERSION },
      capabilities: { requestedCapabilities: [] },
    });
    expect(probed).toEqual([{
      id: 'llama-4-maverick',
      displayName: 'Llama 4 Maverick',
      // Muse did not say which levels it has, so it is offered those it takes.
      options: thinkingOption(['low', 'medium', 'high', 'xhigh', 'max'], { default: 'high' }),
    }]);

    let sawModelListAfterInitErr = false;
    await expect(probeMuseModels({
      binaryPath: 'muse',
      spawnImpl: () => makeStubMuse((msg, send) => {
        const id = msg['id'];
        if (msg['method'] === 'initialize') {
          send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'invalid initialize params' } });
        } else if (msg['method'] === 'model/list') {
          sawModelListAfterInitErr = true;
          send({ jsonrpc: '2.0', id, result: { providerId: 'meta', models: [{ modelId: 'should-not-run' }] } });
        }
      }),
    })).rejects.toThrow(/invalid initialize params/);
    expect(sawModelListAfterInitErr).toBe(false);

    // P2-4: normalizeMuseModelId strips both `meta/` and `meta:` across session/start & session/setModel
    expect(normalizeMuseModelId('meta:llama-4-maverick')).toBe('llama-4-maverick');
    expect(normalizeMuseModelId('meta/llama-4-maverick')).toBe('llama-4-maverick');
    expect(normalizeMuseModelId('META:llama-4-scout')).toBe('llama-4-scout');

    // P1-2 + P2-4: item/delta followed by item/updated & item/completed MUST NOT duplicate assistant text (both keyed and unkeyed item/delta)
    let startModelParams: Record<string, unknown> | undefined;
    let setModelParams: Record<string, unknown> | undefined;
    let turnNum = 0;
    const driver = new MuseAgentDriver({
      spawnImpl: () => makeStubMuse((msg, send) => {
        const id = msg['id'];
        const method = String(msg['method'] ?? '');
        if (method === 'initialize') {
          send({ jsonrpc: '2.0', id, result: {} });
        } else if (method === 'session/start') {
          startModelParams = msg['params'] as Record<string, unknown>;
          send({ jsonrpc: '2.0', id, result: { sessionId: 'm_r9' } });
        } else if (method === 'session/setModel') {
          setModelParams = msg['params'] as Record<string, unknown>;
          send({ jsonrpc: '2.0', id, result: {} });
        } else if (method === 'turn/start') {
          turnNum += 1;
          send({ jsonrpc: '2.0', id, result: { turnId: `t_r9_${turnNum}` } });
          if (turnNum === 1) {
            // Keyed item/delta -> item/updated -> item/completed (with trailing '!')
            send({ jsonrpc: '2.0', method: 'item/delta', params: { itemId: 'am_1', field: 'text', delta: 'Hello ' } });
            send({ jsonrpc: '2.0', method: 'item/delta', params: { itemId: 'am_1', field: 'text', delta: 'world' } });
            send({ jsonrpc: '2.0', method: 'item/updated', params: { item: { itemId: 'am_1', kind: 'agentMessage', text: 'Hello world' } } });
            send({ jsonrpc: '2.0', method: 'item/completed', params: { item: { itemId: 'am_1', kind: 'agentMessage', text: 'Hello world!' } } });
            send({ jsonrpc: '2.0', method: 'turn/completed', params: { turnId: 't_r9_1', status: 'completed' } });
          } else {
            // Unkeyed item/delta (no itemId) -> keyed item/updated & item/completed
            send({ jsonrpc: '2.0', method: 'item/delta', params: { delta: 'Second ' } });
            send({ jsonrpc: '2.0', method: 'item/delta', params: { delta: 'turn' } });
            send({ jsonrpc: '2.0', method: 'item/updated', params: { item: { itemId: 'am_2', kind: 'agentMessage', text: 'Second turn' } } });
            send({ jsonrpc: '2.0', method: 'item/completed', params: { item: { itemId: 'am_2', kind: 'agentMessage', text: 'Second turn' } } });
            send({ jsonrpc: '2.0', method: 'turn/completed', params: { turnId: 't_r9_2', status: 'completed' } });
          }
        }
      }),
    });

    const sess = await driver.startSession({ sessionId: 'muse_r9', cwd: '/tmp', model: 'meta:llama-4-maverick' });
    expect(startModelParams).toMatchObject({ providerId: 'meta', modelId: 'llama-4-maverick' });

    const deltas1: string[] = [];
    const res1 = await sess.sendTurn(
      'turn 1',
      { onDelta: (d) => deltas1.push(d), onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(deltas1).toEqual(['Hello ', 'world', '!']);
    expect(res1.content).toBe('Hello world!');

    await sess.setModel!('meta:llama-4-scout');
    expect(setModelParams).toEqual({
      sessionId: 'm_r9',
      model: { modelId: 'llama-4-scout', providerId: 'meta' },
      commandId: expect.any(String),
    });

    const deltas2: string[] = [];
    const res2 = await sess.sendTurn(
      'turn 2',
      { onDelta: (d) => deltas2.push(d), onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(deltas2).toEqual(['Second ', 'turn']);
    expect(res2.content).toBe('Second turn');
    await sess.stop();
  });

  test('closure: Muse retains streamed usage in DriverTurnResult, guards out-of-range quota resetsAtMs, and rejects setModel after stop', async () => {
    let streamedUsage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number | undefined } | undefined;
    let turnNum = 0;
    const driver = new MuseAgentDriver({
      spawnImpl: () => makeStubMuse((msg, send) => {
        const id = msg['id'];
        const method = String(msg['method'] ?? '');
        if (method === 'initialize') {
          send({ jsonrpc: '2.0', id, result: {} });
        } else if (method === 'session/start') {
          send({ jsonrpc: '2.0', id, result: { sessionId: 'm_usage_1' } });
        } else if (method === 'turn/start') {
          turnNum += 1;
          send({ jsonrpc: '2.0', id, result: { turnId: `t_u_${turnNum}` } });
          if (turnNum === 1) {
            send({ jsonrpc: '2.0', method: 'item/delta', params: { itemId: 'am_u1', field: 'text', delta: 'muse-counted' } });
            send({
              jsonrpc: '2.0',
              method: 'session/tokenUsage',
              params: { promptTokens: 420, usage: { inputTokens: 420, outputTokens: 95, cacheReadTokens: 210 } },
            });
            send({ jsonrpc: '2.0', method: 'turn/completed', params: { turnId: 't_u_1', status: 'completed' } });
          } else {
            send({
              jsonrpc: '2.0',
              method: 'turn/completed',
              params: {
                turnId: 't_u_2',
                status: 'failed',
                error: { message: 'quota limit exceeded', quota: { resetsAtMs: 9e16 } },
              },
            });
          }
        }
      }),
    });

    const sess = await driver.startSession({ sessionId: 's_muse_usage', cwd: '/tmp' });
    const res1 = await sess.sendTurn(
      'turn 1',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
        onUsage: (u) => { streamedUsage = u; },
      },
      new AbortController().signal,
    );
    expect(res1.content).toBe('muse-counted');
    expect(streamedUsage).toEqual({ inputTokens: 420, outputTokens: 95, cacheReadTokens: 210 });
    expect(res1.usage).toEqual({ inputTokens: 420, outputTokens: 95, cacheReadTokens: 210 });

    // Out-of-range quota resetsAtMs must NOT throw RangeError
    await expect(
      sess.sendTurn(
        'turn 2',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      ),
    ).rejects.toThrow(/Muse quota limit reached/);

    await sess.stop();
    await expect(sess.setModel!('meta:llama-4-scout')).rejects.toThrow(/closed/i);
  });

  test('Muse isolates command and reasoning item/delta,allowlists tool kinds, and clears itemRevisions across turns', async () => {
    let turnNum = 0;
    const driver = new MuseAgentDriver({
      spawnImpl: () => makeStubMuse((msg, send) => {
        const id = msg['id'];
        const method = String(msg['method'] ?? '');
        if (method === 'initialize') {
          send({ jsonrpc: '2.0', id, result: {} });
        } else if (method === 'session/start') {
          send({ jsonrpc: '2.0', id, result: { sessionId: 'm_r3_kinds' } });
        } else if (method === 'turn/start') {
          turnNum += 1;
          send({ jsonrpc: '2.0', id, result: { turnId: `t_r3_${turnNum}` } });
          if (turnNum === 1) {
            // Reasoning item MUST NOT emit onToolCall or leak into assistant prose; deltas route to onThinkingDelta
            send({ jsonrpc: '2.0', method: 'item/started', params: { item: { itemId: 'r_1', kind: 'reasoning', revision: 1 } } });
            send({ jsonrpc: '2.0', method: 'item/delta', params: { itemId: 'r_1', field: 'summary.0', delta: 'Step 1 ' } });
            send({ jsonrpc: '2.0', method: 'item/delta', params: { itemId: 'r_1', field: 'summary.0', delta: 'think' } });
            send({ jsonrpc: '2.0', method: 'item/delta', params: { itemId: 'r_1', field: 'summary.1', delta: 'Step 2' } });
            send({ jsonrpc: '2.0', method: 'item/completed', params: { item: { itemId: 'r_1', kind: 'reasoning', revision: 2, summary: ['Step 1 think', 'Step 2'] } } });
            // A command emits tool call/result, but its item/delta MUST NOT leak into assistant prose
            const command = { itemId: 'cmd_1', kind: 'toolCall', tool: 'bash', args: '{"command":"ls -la"}' };
            send({ jsonrpc: '2.0', method: 'item/started', params: { item: { ...command, status: 'inProgress', revision: 1 } } });
            send({ jsonrpc: '2.0', method: 'item/delta', params: { itemId: 'cmd_1', field: 'output', delta: 'COMMAND_STDOUT_SECRET_LEAK' } });
            send({ jsonrpc: '2.0', method: 'item/completed', params: { item: { ...command, status: 'completed', visibleOutput: 'COMMAND_STDOUT_SECRET_LEAK', revision: 2 } } });
            // Non-tool custom kind MUST NOT emit onToolCall or leak into prose
            send({ jsonrpc: '2.0', method: 'item/started', params: { item: { itemId: 'meta_1', kind: 'plan', revision: 1 } } });
            send({ jsonrpc: '2.0', method: 'item/delta', params: { itemId: 'meta_1', field: 'text', delta: 'PLAN_INTERNAL' } });
            // Agent message with high revision 5
            send({ jsonrpc: '2.0', method: 'item/started', params: { item: { itemId: 'shared_item', kind: 'agentMessage', revision: 5 } } });
            send({ jsonrpc: '2.0', method: 'item/delta', params: { itemId: 'shared_item', field: 'text', delta: 'Turn 1 prose' } });
            send({ jsonrpc: '2.0', method: 'item/completed', params: { item: { itemId: 'shared_item', kind: 'agentMessage', revision: 6, text: 'Turn 1 prose' } } });
            send({ jsonrpc: '2.0', method: 'turn/completed', params: { turnId: 't_r3_1', status: 'completed' } });
          } else {
            // Reused itemId 'shared_item' with LOWER revision 0 in Turn 2 MUST NOT be dropped by stale itemRevisions!
            send({ jsonrpc: '2.0', method: 'item/updated', params: { item: { itemId: 'shared_item', kind: 'agentMessage', revision: 0, text: 'Turn 2 reused id' } } });
            send({ jsonrpc: '2.0', method: 'turn/completed', params: { turnId: 't_r3_2', status: 'completed' } });
          }
        }
      }),
    });

    const sess = await driver.startSession({ sessionId: 's_muse_r3', cwd: '/tmp', model: 'meta/llama-4-maverick' });
    const turn1Deltas: string[] = [];
    const turn1Thinking: string[] = [];
    const turn1ToolCalls: string[] = [];
    const turn1ToolResults: string[] = [];
    const res1 = await sess.sendTurn(
      'turn 1',
      {
        onDelta: (d) => turn1Deltas.push(d),
        onThinkingDelta: (d) => turn1Thinking.push(d),
        onToolCall: (t) => turn1ToolCalls.push(t.callId),
        onToolResult: (cid) => turn1ToolResults.push(cid),
        onApproval: async () => true,
      },
      new AbortController().signal,
    );
    expect(res1.content).toBe('Turn 1 prose');
    expect(turn1Deltas.join('')).toBe('Turn 1 prose');
    expect(turn1Thinking.join('')).toBe('Step 1 think\n\nStep 2');
    expect(turn1ToolCalls).toEqual(['cmd_1']);
    expect(turn1ToolResults).toEqual(['cmd_1']);

    const turn2Deltas: string[] = [];
    const res2 = await sess.sendTurn(
      'turn 2',
      {
        onDelta: (d) => turn2Deltas.push(d),
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
      },
      new AbortController().signal,
    );
    expect(res2.content).toBe('Turn 2 reused id');
    expect(turn2Deltas).toEqual(['Turn 2 reused id']);
    await sess.stop();
  });
});
