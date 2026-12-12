import { describe, expect, test } from 'bun:test';
import {
  checkMuseStatus,
  isMuseUsageLimitFailure,
  MUSE_LATEST_DATE_MS,
  MuseAgentDriver,
  museUsageLimitResetAt,
  museUsageToLimits,
  parseMuseVersion,
  probeMuseModels,
  type MuseSubprocessLike,
} from './index.ts';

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

describe('Milestone C: Muse Code Capabilities, Meta-Only Model Probe, Approval Choices & Policy Invariants', () => {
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

  test('probeMuseModels filters strictly to providerId=meta and MuseAgentDriver enforces :ask-me + promptUnmatched + disableSandbox=false', async () => {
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
      { id: 'meta/llama-4-maverick', displayName: 'Llama 4 Maverick', providerId: 'meta', effortLevels: ['low', 'high'], defaultEffort: 'high' },
    ]);

    let sawStartParams: Record<string, unknown> | undefined;
    let sawApprovalResult: Record<string, unknown> | undefined;
    const driver = new MuseAgentDriver({
      spawnImpl: () => makeStubMuse((msg, send) => {
        const id = msg['id'];
        const method = typeof msg['method'] === 'string' ? msg['method'] : '';
        if (!method && id !== undefined) {
          sawApprovalResult = msg['result'] as Record<string, unknown>;
          send({ jsonrpc: '2.0', method: 'session/tokenUsage', params: { inputTokens: 120, outputTokens: 45 } });
          send({ jsonrpc: '2.0', method: 'item/delta', params: { delta: 'muse done' } });
          send({ jsonrpc: '2.0', method: 'turn/completed', params: { status: 'completed' } });
          return;
        }
        if (method === 'session/start') {
          sawStartParams = msg['params'] as Record<string, unknown>;
          send({ jsonrpc: '2.0', id, result: { sessionId: 'ms_1' } });
        } else if (method === 'session/setApprovalMode') {
          send({ jsonrpc: '2.0', id, result: {} });
        } else if (method === 'turn/start') {
          send({ jsonrpc: '2.0', id, result: {} });
          send({
            jsonrpc: '2.0',
            id: 'ap_1',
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
      disableSandbox: false,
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
    expect(sawApprovalResult).toEqual({ decision: 'allow', choiceId: 'ch_sess', requirementId: 'req_7' });
    await sess.stop();

    // Real Muse MSP notification-mode `approval/requested` -> client sends `approval/decide` RPC, plus pre-aborted turn check
    let sawDecideParams: Record<string, unknown> | undefined;
    const notifDriver = new MuseAgentDriver({
      spawnImpl: () => makeStubMuse((msg, send) => {
        const id = msg['id'];
        const method = typeof msg['method'] === 'string' ? msg['method'] : '';
        if (method === 'session/start') {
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
      decision: 'allow',
      choiceId: 'ch_allow_once',
      requirementId: 'req_notif_9',
    });
    await notifSess.stop();
  });
});
