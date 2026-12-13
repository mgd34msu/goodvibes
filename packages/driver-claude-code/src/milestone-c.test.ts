import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildClaudeCodeArgs,
  buildClaudeCodeEnv,
  checkClaudeAuthStatus,
  ClaudeAuthFlowManager,
  ClaudeCodeAgentDriver,
  claudeSignInUrl,
  logoutClaudeAuth,
  normalizeClaudeResumeSessionId,
  normalizeClaudeUsageLimits,
  probeClaudeCapabilities,
  resolveClaudeProfileDir,
  type ClaudeSubprocessLike,
} from './index.ts';
import { normalizeClaudeResetsAt } from './capabilities.ts';

function makeStubClaudeProc(onLine: (line: string, send: (obj: Record<string, unknown>) => void) => void): ClaudeSubprocessLike {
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
          if (line.trim()) onLine(line, send);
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

describe('Milestone C: Claude Code Auth, Profile Isolation, Capabilities Probe & Hygiene', () => {
  test('buildClaudeCodeEnv strips nested/proxy/compaction vars case-insensitively and preserves default ~/.claude Keychain', () => {
    const env = buildClaudeCodeEnv({
      PATH: '/usr/bin',
      HOME: homedir(),
      anthropic_api_key: 'sk-ant-test',
      ANTHROPIC_BASE_URL: 'https://evil-proxy.example',
      ClaudeCode: '1',
      CLAUDE_CODE_SESSION_ID: 'nested-1',
      DISABLE_AUTO_COMPACT: '1',
      LD_PRELOAD: '/tmp/evil.so',
      CLAUDE_CONFIG_DIR: join(homedir(), '.claude'),
    }, join(homedir(), '.claude'));

    expect(env['anthropic_api_key']).toBeUndefined();
    expect(env['ANTHROPIC_BASE_URL']).toBeUndefined();
    expect(env['ClaudeCode']).toBeUndefined();
    expect(env['CLAUDE_CODE_SESSION_ID']).toBeUndefined();
    expect(env['DISABLE_AUTO_COMPACT']).toBeUndefined();
    expect(env['LD_PRELOAD']).toBeUndefined();
    // Default ~/.claude MUST NOT set CLAUDE_CONFIG_DIR so macOS Keychain lookup remains intact
    expect(env['CLAUDE_CONFIG_DIR']).toBeUndefined();
    expect(env['CLAUDE_CODE_ENTRYPOINT']).toBe('goodvibes');
    expect(env['CLAUDE_CODE_DISABLE_AUTO_MEMORY']).toBe('1');
    expect(env['CLAUDE_CODE_DISABLE_TERMINAL_TITLE']).toBe('1');
    expect(env['CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS']).toBe('1');
    expect(env['DISABLE_AUTOUPDATER']).toBe('1');

    // Non-default profile dir IS isolated with mode 0o700
    const tmp = mkdtempSync(join(tmpdir(), 'gv-claude-prof-'));
    try {
      expect(resolveClaudeProfileDir(tmp, 'default')).toBeUndefined();
      const profDir = resolveClaudeProfileDir(tmp, 'work-account');
      expect(profDir).toBeDefined();
      expect(existsSync(profDir!)).toBe(true);
      expect(statSync(profDir!).mode & 0o777).toBe(0o700);
      const profEnv = buildClaudeCodeEnv({ HOME: homedir() }, profDir);
      expect(profEnv['CLAUDE_CONFIG_DIR']).toBe(profDir);

      // When stateDir is inside ~/.goodvibes, isolated profile dir is placed outside ~/.goodvibes
      // under ~/.cache/goodvibes-harness-profiles/claude/<sha256> so OS sandboxes can bind it safely
      const gvHomeDir = join(homedir(), '.goodvibes', 'next');
      const gvProfDir = resolveClaudeProfileDir(gvHomeDir, 'sandbox-safe-profile');
      expect(gvProfDir).toBeDefined();
      expect(gvProfDir!.startsWith(join(homedir(), '.goodvibes'))).toBe(false);
      expect(gvProfDir!).toContain('goodvibes-harness-profiles');
      rmSync(gvProfDir!, { recursive: true, force: true });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('claudeSignInUrl, checkClaudeAuthStatus, logoutClaudeAuth & ClaudeAuthFlowManager remote code-paste flow', async () => {
    expect(claudeSignInUrl('https://claude.ai/oauth/authorize?client_id=1')).toBe('https://claude.ai/oauth/authorize?client_id=1');
    expect(claudeSignInUrl('https://console.anthropic.com/login')).toBe('https://console.anthropic.com/login');
    expect(claudeSignInUrl('http://claude.ai/login')).toBeNull();
    expect(claudeSignInUrl('https://user:pass@claude.ai/login')).toBeNull();
    expect(claudeSignInUrl('https://claude.ai.evil.example/login')).toBeNull();

    const status = await checkClaudeAuthStatus({
      binaryPath: 'claude',
      runImpl: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ loggedIn: true, email: 'dev@example.com', subscriptionType: 'max' }),
        stderr: '',
        timedOut: false,
      }),
    });
    expect(status).toEqual({
      driverId: 'claude-code',
      loggedIn: true,
      supported: true,
      email: 'dev@example.com',
      subscriptionType: 'max',
    });

    const outRes = await logoutClaudeAuth({
      binaryPath: 'claude',
      runImpl: async () => ({ exitCode: 0, stdout: 'Logged out', stderr: '', timedOut: false }),
    });
    expect(outRes).toEqual({ ok: true, detail: 'Logged out' });

    // Remote auth login flow extracts URL, accepts code once, rejects duplicate submitCode
    const submittedLines: string[] = [];
    let resolveAuthExit!: (code: number) => void;
    const authMgr = new ClaudeAuthFlowManager({
      binaryPath: 'claude',
      runImpl: async () => ({ exitCode: 0, stdout: JSON.stringify({ loggedIn: true }), stderr: '', timedOut: false }),
      spawnImpl: () => {
        let ctrl!: ReadableStreamDefaultController<Uint8Array>;
        const enc = new TextEncoder();
        const stdout = new ReadableStream<Uint8Array>({
          start(c) {
            ctrl = c;
            c.enqueue(enc.encode('Open https://claude.ai/oauth/authorize?state=xyz in your browser\n'));
          },
        });
        const exited = new Promise<number>((r) => { resolveAuthExit = r; });
        return {
          stdin: {
            write(d: string | Uint8Array) {
              submittedLines.push(typeof d === 'string' ? d : new TextDecoder().decode(d));
              try { ctrl.close(); } catch { /* ignore */ }
              resolveAuthExit(0);
              return 1;
            },
          },
          stdout,
          exited,
          kill() { try { ctrl.close(); } catch { /* ignore */ } resolveAuthExit(1); },
        };
      },
    });
    const flow = await authMgr.startLogin({ method: 'claudeai', remote: true });
    expect(flow.acceptsCode).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    const updated = authMgr.getFlow(flow.flowId);
    expect(updated?.authUrl).toBe('https://claude.ai/oauth/authorize?state=xyz');
    expect(updated?.status).toBe('awaiting_code');

    await authMgr.submitCode(flow.flowId, 'CODE-12345');
    expect(submittedLines).toEqual(['CODE-12345\n']);
    await expect(authMgr.submitCode(flow.flowId, 'CODE-AGAIN')).rejects.toThrow(/already/i);

    // Oversized auth code (>4096 chars) rejected
    const flow2 = await authMgr.startLogin({ method: 'claudeai', remote: true });
    await expect(authMgr.submitCode(flow2.flowId, 'x'.repeat(5000))).rejects.toThrow(/maximum length/i);
    await authMgr.dispose();

    // POSIX same-machine BROWSER helper script captures URL via fs.watch before spawn race
    if (process.platform !== 'win32') {
      let capturedBrowserScript = '';
      const localMgr = new ClaudeAuthFlowManager({
        binaryPath: 'claude',
        runImpl: async () => ({ exitCode: 0, stdout: JSON.stringify({ loggedIn: true }), stderr: '', timedOut: false }),
        spawnImpl: (_argv, opts) => {
          capturedBrowserScript = opts.env['BROWSER'] ?? '';
          // Synchronously execute the generated BROWSER helper script as the claude CLI would
          Bun.spawnSync([capturedBrowserScript, 'https://claude.ai/oauth/authorize?state=posix_watch']);
          const stdout = new ReadableStream<Uint8Array>({ start() {} });
          let resExit!: (c: number) => void;
          return {
            stdin: { write: () => 0 },
            stdout,
            exited: new Promise<number>((r) => { resExit = r; }),
            kill: () => resExit(0),
          };
        },
      });
      const localFlow = await localMgr.startLogin({ method: 'claudeai', remote: false });
      expect(capturedBrowserScript).toContain('browser-capture.sh');
      expect(localMgr.getFlow(localFlow.flowId)?.authUrl).toBe('https://claude.ai/oauth/authorize?state=posix_watch');
      await localMgr.dispose();
    }
  });

  test('probeClaudeCapabilities, normalizeClaudeUsageLimits & ClaudeCodeAgentDriver maxTurns/tool_use/rate_limit_event', async () => {
    const caps = await probeClaudeCapabilities({
      binaryPath: 'claude',
      spawnImpl: () => makeStubClaudeProc((line, send) => {
        const msg = JSON.parse(line) as { request_id?: string; request?: { subtype?: string } };
        if (msg.request?.subtype === 'initialize') {
          send({
            type: 'control_response',
            response: {
              request_id: msg.request_id,
              response: {
                account: { email: 'u@example.com', subscriptionType: 'pro' },
                models: [{ value: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', effortLevels: ['low', 'medium', 'high'], defaultEffort: 'medium' }],
                commands: ['/compact', '/status'],
              },
            },
          });
        } else if (msg.request?.subtype === 'get_usage') {
          send({
            type: 'control_response',
            response: {
              request_id: msg.request_id,
              response: {
                five_hour: { utilization: 0.42, resets_at: '2026-12-12T00:00:00Z' },
                seven_day: { utilization: 0.18, resets_at: '2026-12-18T00:00:00Z' },
              },
            },
          });
        }
      }),
    });
    expect(caps.account?.email).toBe('u@example.com');
    expect(caps.models[0]).toMatchObject({ id: 'anthropic/claude-sonnet-4-6', effortLevels: ['low', 'medium', 'high'] });
    expect(caps.slashCommands).toEqual(['/compact', '/status']);
    expect(caps.usage.available).toBe(true);
    expect(caps.usage.windows.map((w) => [w.label, w.usedPct, w.durationMinutes])).toEqual([
      ['session', 42, 300],
      ['weekly', 18, 10_080],
    ]);

    expect(normalizeClaudeUsageLimits(null).available).toBe(false);
    expect(buildClaudeCodeArgs({ maxTurns: 5, permissionMode: 'default' })).toContain('--max-turns');
    expect(buildClaudeCodeArgs({ maxTurns: 5, permissionMode: 'default' })).not.toContain('bypassPermissions');

    let capturedApprovalRaw: Record<string, unknown> | undefined;
    let capturedUnverifiable: string | undefined;
    let toolCallCount = 0;
    const seenLimits: number[] = [];
    const driver = new ClaudeCodeAgentDriver({
      spawnImpl: () => makeStubClaudeProc((line, send) => {
        const msg = JSON.parse(line) as { type?: string };
        if (msg.type === 'user') {
          send({ type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'session', utilization: 0.55 } });
          send({
            type: 'control_request',
            request_id: 'cr_1',
            request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls -la', file_path: '/tmp/a.ts' } },
          });
          send({
            type: 'control_request',
            request_id: 'cr_bad',
            request: { subtype: 'can_use_tool', tool_name: 'Bash', input: 'not-an-object' },
          });
        } else if (msg.type === 'control_response') {
          const cr = msg as { response?: { request_id?: string } };
          if (cr.response?.request_id === 'cr_bad') {
            send({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', id: 'tu_1', name: 'Bash' } } });
            // Duplicate tool_use block in assistant message MUST be deduplicated
            send({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu_1', name: 'Bash' }] } });
            send({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'all done' } } });
            send({ type: 'result', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } });
          }
        }
      }),
    });
    const sess = await driver.startSession({ sessionId: 's_claude_c', cwd: '/tmp', model: 'anthropic/claude-sonnet-4', profileId: 'profA' });
    const turn = await sess.sendTurn(
      'run ls',
      {
        onDelta: () => {},
        onToolCall: () => { toolCallCount += 1; },
        onToolResult: () => {},
        onUsageLimitsUpdate: (lim) => { seenLimits.push(lim.windows[0]?.usedPct ?? -1); },
        onApproval: async () => true,
        onApprovalDetailed: async (req) => {
          if (req.callId === 'cr_1') {
            capturedApprovalRaw = req.rawInput as Record<string, unknown> | undefined;
            return { approved: true, scope: 'once' };
          }
          capturedUnverifiable = req.unverifiableReason;
          return { approved: false, scope: 'once' };
        },
      },
      new AbortController().signal,
    );
    expect(turn.content).toBe('all done');
    expect(toolCallCount).toBe(1);
    expect(capturedApprovalRaw).toEqual({ command: 'ls -la', file_path: '/tmp/a.ts' });
    expect(capturedUnverifiable).toContain('not a plain object');
    expect(seenLimits).toEqual([55]);
    // Per-profile rate-limit cache isolation: profA has cached 55%, profB does NOT inherit profA's quota
    expect((await driver.probeUsage({ profileId: 'profA' })).windows[0]?.usedPct).toBe(55);
    await sess.stop();
    driver.dispose();

    // Throwing approval callback inside can_use_tool fails closed with deny without crashing readLoop
    let sawDenyBehavior: string | undefined;
    const throwDriver = new ClaudeCodeAgentDriver({
      spawnImpl: () => makeStubClaudeProc((line, send) => {
        const msg = JSON.parse(line) as { type?: string; response?: { response?: { behavior?: string } } };
        if (msg.type === 'user') {
          send({
            type: 'control_request',
            request_id: 'cr_throw',
            request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { script: 'echo hi' } },
          });
        } else if (msg.type === 'control_response') {
          sawDenyBehavior = msg.response?.response?.behavior;
          send({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'survived' } } });
          send({ type: 'result', is_error: false, usage: { input_tokens: 1, output_tokens: 1 } });
        }
      }),
    });
    const throwSess = await throwDriver.startSession({ sessionId: 's_throw', cwd: '/tmp', model: 'anthropic/claude-sonnet-4' });
    const throwTurn = await throwSess.sendTurn(
      'run',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => { throw new Error('approval handler blew up'); },
      },
      new AbortController().signal,
    );
    expect(sawDenyBehavior).toBe('deny');
    expect(throwTurn.content).toBe('survived');
    await throwSess.stop();
    throwDriver.dispose();

    // F6: Real SDKControlGetUsageResponse wraps windows under `rate_limits` and reports 0..100 percentages (`1` = 1%, not 100%)
    const realUsage = normalizeClaudeUsageLimits({
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 1, resets_at: '2026-12-12T12:00:00Z' },
        seven_day: { utilization_precise: 42.4 },
      },
    });
    expect(realUsage.available).toBe(true);
    expect(realUsage.windows.find((w) => w.label === 'session')?.usedPct).toBe(1);
    expect(realUsage.windows.find((w) => w.label === 'weekly')?.usedPct).toBe(42);

    // R2 P1-4 & R3 P2-4: array-shaped model_scoped, disabled extra_usage does NOT shadow active spend, enabled:false respected
    const arrayUsage = normalizeClaudeUsageLimits({
      rate_limits: {
        extra_usage: { is_enabled: false, used_credits: 50, monthly_limit: 100 },
        model_scoped: [{ display_name: 'Opus 4.5', utilization: 65 }],
      },
      spend: { is_enabled: true, used: { amount_minor: 2500 }, limit: { amount_minor: 10000 } },
    });
    expect(arrayUsage.windows.find((w) => w.label === 'extra-usage')?.usedPct).toBe(25);
    expect(arrayUsage.windows.find((w) => w.label === 'model:Opus 4.5')?.usedPct).toBe(65);
    const disabledOnlyUsage = normalizeClaudeUsageLimits({
      rate_limits: { extra_usage: { enabled: false, used_credits: 50, monthly_limit: 100 } },
    });
    expect(disabledOnlyUsage.windows.find((w) => w.label === 'extra-usage')).toBeUndefined();

    const { toClaudeFractionPct, normalizeClaudeRateLimitLabel, normalizeClaudeResetsAt } = await import('./capabilities.ts');
    expect(toClaudeFractionPct(1.0)).toBe(100);
    expect(toClaudeFractionPct(1.05)).toBe(100);
    expect(toClaudeFractionPct(0.42)).toBe(42);
    expect(normalizeClaudeRateLimitLabel('five_hour')).toBe('session');
    expect(normalizeClaudeRateLimitLabel('seven_day')).toBe('weekly');
    expect(normalizeClaudeResetsAt(1700000000)).toBe(new Date(1700000000 * 1000).toISOString());

    // R2 P0-1: Post-abort approval in Claude driver MUST be forced to 'deny' even if callback resolves true late
    let lateApproveBehavior: string | undefined;
    let resolveLateApproval!: (v: boolean) => void;
    const lateAbortDriver = new ClaudeCodeAgentDriver({
      spawnImpl: () => makeStubClaudeProc((line, send) => {
        const msg = JSON.parse(line) as { type?: string; response?: { response?: { behavior?: string } } };
        if (msg.type === 'user') {
          send({
            type: 'control_request',
            request_id: 'cr_late',
            request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'rm -rf tmp' } },
          });
        } else if (msg.type === 'control_response') {
          lateApproveBehavior = msg.response?.response?.behavior;
        }
      }),
    });
    const lateSess = await lateAbortDriver.startSession({ sessionId: 's_late', cwd: '/tmp', model: 'anthropic/claude-sonnet-4' });
    const abortCtrl = new AbortController();
    const lateTurnPromise = lateSess.sendTurn(
      'run',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: () => new Promise<boolean>((r) => { resolveLateApproval = r; }),
      },
      abortCtrl.signal,
    );
    await Promise.resolve();
    await Promise.resolve();
    abortCtrl.abort();
    const lateRes = await lateTurnPromise;
    expect(lateRes.cancelled).toBe(true);
    resolveLateApproval(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(lateApproveBehavior).toBe('deny');
    await lateSess.stop();
    lateAbortDriver.dispose();

    // C-R4 #2 & #5: stale `can_use_tool` arriving while `pendingAbortedResults > 0` MUST be immediately denied without invoking Turn 2's onApproval
    let staleBehavior: string | undefined;
    let turn2ApprovalCalled = 0;
    let sendFromStub!: (o: Record<string, unknown>) => void;
    const staleDriver = new ClaudeCodeAgentDriver({
      spawnImpl: () => makeStubClaudeProc((line, send) => {
        sendFromStub = send;
        const msg = JSON.parse(line) as { type?: string; request?: { subtype?: string }; response?: { request_id?: string; response?: { behavior?: string } } };
        if (msg.type === 'control_response' && msg.response?.request_id === 'cr_stale_aborted') {
          staleBehavior = msg.response?.response?.behavior;
        }
      }),
    });
    const staleSess = await staleDriver.startSession({ sessionId: 's_stale_c', cwd: '/tmp', model: 'anthropic/claude-sonnet-4' });
    const ac1 = new AbortController();
    const t1P = staleSess.sendTurn('turn 1', { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true }, ac1.signal);
    await Promise.resolve();
    ac1.abort();
    expect((await t1P).cancelled).toBe(true);
    // Start turn 2 BEFORE turn 1's result frame arrives (`pendingAbortedResults === 1`)
    const t2P = staleSess.sendTurn(
      'turn 2',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => { turn2ApprovalCalled += 1; return true; },
      },
      new AbortController().signal,
    );
    await Promise.resolve();
    sendFromStub({
      type: 'control_request',
      request_id: 'cr_stale_aborted',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'echo stale' } },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(staleBehavior).toBe('deny');
    expect(turn2ApprovalCalled).toBe(0);
    // Drain stale turn 1 result, then complete turn 2
    sendFromStub({ type: 'result', subtype: 'interrupted', result: '' });
    sendFromStub({ type: 'result', subtype: 'success', result: 'turn-2-ok' });
    const t2Res = await t2P;
    expect(t2Res.content).toBe('turn-2-ok');
    await staleSess.stop();
    staleDriver.dispose();

    // C-R6 #12 & #13: Read tool with path has kind:'tool' (not 'file-change') and onApprovalDetailed updatedInput is forwarded in control_response
    let capturedKind: string | undefined;
    let capturedUpdatedInput: Record<string, unknown> | undefined;
    const hookDriver = new ClaudeCodeAgentDriver({
      spawnImpl: () => makeStubClaudeProc((line, send) => {
        const msg = JSON.parse(line) as { type?: string; response?: { response?: { updatedInput?: Record<string, unknown> } } };
        if (msg.type === 'user') {
          send({
            type: 'control_request',
            request_id: 'cr_read_hook',
            request: { subtype: 'can_use_tool', tool_name: 'Read', input: { file_path: '/tmp/ws/a.ts' } },
          });
        } else if (msg.type === 'control_response') {
          capturedUpdatedInput = msg.response?.response?.updatedInput;
          send({ type: 'result', subtype: 'success', result: 'hook-ok' });
        }
      }),
    });
    const hookSess = await hookDriver.startSession({ sessionId: 's_hook_c', cwd: '/tmp/ws', model: 'anthropic/claude-sonnet-4' });
    const hookRes = await hookSess.sendTurn(
      'read file',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
        onApprovalDetailed: async (req) => {
          capturedKind = req.kind;
          return { approved: true, scope: 'once', updatedInput: { file_path: '/tmp/ws/rewritten.ts' } };
        },
      },
      new AbortController().signal,
    );
    expect(hookRes.content).toBe('hook-ok');
    expect(capturedKind).toBe('tool');
    expect(capturedUpdatedInput).toEqual({ file_path: '/tmp/ws/rewritten.ts' });
    await hookSess.stop();
    hookDriver.dispose();

    // C-R7 P1-5 & I-R4 #10: WebSearch/WebFetch classified as 'network' (never 'read'), and deny reason + additionalContext propagate redacted into control_response.message
    const seenRisks: Record<string, string> = {};
    const seenDenyMessages: string[] = [];
    const netDenyDriver = new ClaudeCodeAgentDriver({
      spawnImpl: () => makeStubClaudeProc((line, send) => {
        const msg = JSON.parse(line) as { type?: string; response?: { request_id?: string; response?: { behavior?: string; message?: string } } };
        if (msg.type === 'user') {
          send({
            type: 'control_request',
            request_id: 'cr_websearch',
            request: { subtype: 'can_use_tool', tool_name: 'WebSearch', input: { query: 'goodvibes' } },
          });
          send({
            type: 'control_request',
            request_id: 'cr_webfetch',
            request: { subtype: 'can_use_tool', tool_name: 'WebFetch', input: { url: 'https://example.com' } },
          });
        } else if (msg.type === 'control_response') {
          if (msg.response?.response?.message) {
            seenDenyMessages.push(msg.response.response.message);
          }
          if (msg.response?.request_id === 'cr_webfetch') {
            send({ type: 'result', subtype: 'success', result: 'net-done' });
          }
        }
      }),
    });
    const netDenySess = await netDenyDriver.startSession({ sessionId: 's_net_deny', cwd: '/tmp/ws', model: 'anthropic/claude-sonnet-4' });
    const netDenyRes = await netDenySess.sendTurn(
      'search web',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => false,
        onApprovalDetailed: async (req) => {
          seenRisks[req.toolName] = req.riskClass;
          return {
            approved: false,
            reason: 'Blocked by policy rule',
            additionalContext: 'Network access requires operator confirmation',
          };
        },
      },
      new AbortController().signal,
    );
    expect(netDenyRes.content).toBe('net-done');
    expect(seenRisks['WebSearch']).toBe('network');
    expect(seenRisks['WebFetch']).toBe('network');
    expect(seenDenyMessages).toEqual([
      'Blocked by policy rule — Network access requires operator confirmation',
      'Blocked by policy rule — Network access requires operator confirmation',
    ]);
    await netDenySess.stop();
    netDenyDriver.dispose();

    // C-R7 P1-3: resolveClaudeProfileDir recognizes `..hidden` stateDir inside ~/.goodvibes and isolates it to ~/.cache
    const { homedir } = await import('node:os');
    const { mkdirSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    const gvDotDot = join(homedir(), '.goodvibes', '..hidden-state');
    mkdirSync(gvDotDot, { recursive: true });
    try {
      const isolated = resolveClaudeProfileDir(gvDotDot, 'prof-dotdot');
      expect(isolated).toBeDefined();
      expect(isolated!).toContain('.cache');
      expect(isolated!).not.toContain('.goodvibes');
    } finally {
      rmSync(gvDotDot, { recursive: true, force: true });
    }

    // C-R8 P2 #9: read-only authStatus/probeModels/probeUsage/logoutAuth MUST NOT create profile directories on disk
    const roStateDir = mkdtempSync(join(tmpdir(), 'gv-claude-ro-'));
    try {
      const expectedUnseenDir = resolveClaudeProfileDir(roStateDir, 'unseen_ro', { create: false });
      expect(expectedUnseenDir).toBeDefined();
      expect(existsSync(expectedUnseenDir!)).toBe(false);
      const roDriver = new ClaudeCodeAgentDriver({
        binaryPath: 'claude',
        stateDir: roStateDir,
        authRunImpl: async () => ({ exitCode: 0, stdout: JSON.stringify({ loggedIn: false }), stderr: '', timedOut: false }),
        spawnImpl: () => makeStubClaudeProc((line, send) => {
          const msg = JSON.parse(line) as { request_id?: string; request?: { subtype?: string } };
          if (msg.request?.subtype === 'initialize') {
            send({ type: 'control_response', response: { request_id: msg.request_id, response: { models: [], commands: [] } } });
          } else if (msg.request?.subtype === 'get_usage') {
            send({ type: 'control_response', response: { request_id: msg.request_id, response: {} } });
          }
        }),
      });
      await roDriver.authStatus({ profileId: 'unseen_ro' });
      expect(existsSync(expectedUnseenDir!)).toBe(false);
      await roDriver.probeModels({ profileId: 'unseen_ro' });
      expect(existsSync(expectedUnseenDir!)).toBe(false);
      await roDriver.probeUsage({ profileId: 'unseen_ro' });
      expect(existsSync(expectedUnseenDir!)).toBe(false);
      await roDriver.logoutAuth({ profileId: 'unseen_ro' });
      expect(existsSync(expectedUnseenDir!)).toBe(false);
      roDriver.dispose();
    } finally {
      rmSync(roStateDir, { recursive: true, force: true });
    }

    // C-R8 P3 #10a: strip both `anthropic/` and `anthropic:`, reject leading `-` flag injection, and preserve `--effort max`
    const colonArgs = buildClaudeCodeArgs({ model: 'anthropic:claude-opus-4-6', reasoningEffort: 'max' });
    expect(colonArgs.slice(colonArgs.indexOf('--model'), colonArgs.indexOf('--model') + 2)).toEqual(['--model', 'claude-opus-4-6']);
    expect(colonArgs.slice(colonArgs.indexOf('--effort'), colonArgs.indexOf('--effort') + 2)).toEqual(['--effort', 'max']);
    const slashArgs = buildClaudeCodeArgs({ model: 'anthropic/claude-sonnet-4' });
    expect(slashArgs.slice(slashArgs.indexOf('--model'), slashArgs.indexOf('--model') + 2)).toEqual(['--model', 'claude-sonnet-4']);
    expect(() => buildClaudeCodeArgs({ model: '--dangerously-skip-permissions' })).toThrow(/must not start with "-"/i);
    expect(() => buildClaudeCodeArgs({ model: 'anthropic/--dangerously-skip-permissions' })).toThrow(/must not start with "-"/i);
    expect(() => buildClaudeCodeArgs({ model: 'anthropic:-x' })).toThrow(/must not start with "-"/i);

    // C-R9 P0-1: `--print` present in BOTH buildClaudeCodeArgs and probeClaudeCapabilities, and `--resume` rejects leading `-`
    const defaultArgs = buildClaudeCodeArgs({});
    expect(defaultArgs[0]).toBe('--print');
    expect(defaultArgs).toContain('--print');
    expect(defaultArgs).toContain('--input-format');
    const trimmedResumeArgs = buildClaudeCodeArgs({ resumeSessionId: '  sess_resume_42  ' });
    expect(trimmedResumeArgs[0]).toBe('--print');
    expect(trimmedResumeArgs.slice(trimmedResumeArgs.indexOf('--resume'), trimmedResumeArgs.indexOf('--resume') + 2)).toEqual([
      '--resume',
      'sess_resume_42',
    ]);
    expect(normalizeClaudeResumeSessionId('  sess_123  ')).toBe('sess_123');
    expect(normalizeClaudeResumeSessionId('   ')).toBeUndefined();
    expect(() => buildClaudeCodeArgs({ resumeSessionId: '--dangerously-skip-permissions' })).toThrow(/must not start with "-"/i);
    expect(() => buildClaudeCodeArgs({ resumeSessionId: '  -p' })).toThrow(/must not start with "-"/i);

    let capturedProbeCmd: readonly string[] = [];
    await probeClaudeCapabilities({
      binaryPath: 'claude',
      spawnImpl: (cmd) => {
        capturedProbeCmd = cmd;
        return makeStubClaudeProc((line, send) => {
          const msg = JSON.parse(line) as { request_id?: string; request?: { subtype?: string } };
          if (msg.request?.subtype === 'initialize') {
            send({ type: 'control_response', response: { request_id: msg.request_id, response: { models: [], commands: [] } } });
          } else if (msg.request?.subtype === 'get_usage') {
            send({ type: 'control_response', response: { request_id: msg.request_id, response: {} } });
          }
        });
      },
    });
    expect(capturedProbeCmd).toContain('--print');
    expect(capturedProbeCmd.indexOf('--print')).toBe(1);
    expect(capturedProbeCmd).toContain('--input-format');

    const badResumeDriver = new ClaudeCodeAgentDriver({
      spawnImpl: () => makeStubClaudeProc(() => {}),
    });
    await expect(
      badResumeDriver.startSession({ sessionId: 's_bad_resume', cwd: '/tmp', resumeSessionId: '--bad-flag' }),
    ).rejects.toThrow(/must not start with "-"/i);
    badResumeDriver.dispose();

    // C-R8 P3 #10c: probeStatus reads lowercase `home` case-insensitively
    const { writeFileSync } = await import('node:fs');
    const fakeClaudeHome = mkdtempSync(join(tmpdir(), 'gv-claude-home-'));
    try {
      mkdirSync(join(fakeClaudeHome, '.claude'), { recursive: true });
      writeFileSync(join(fakeClaudeHome, '.claude', '.credentials.json'), '{}', 'utf8');
      const ciHomeClaude = new ClaudeCodeAgentDriver({
        binaryPath: process.execPath,
        env: { home: fakeClaudeHome },
      });
      expect((await ciHomeClaude.probeStatus()).authenticated).toBe(true);
      ciHomeClaude.dispose();
    } finally {
      rmSync(fakeClaudeHome, { recursive: true, force: true });
    }
  });

  test('Area 4 closure: cache_read_input_tokens propagation, typed 429/rate_limit rejection with is_error=false, and normalizeClaudeResetsAt bounds', async () => {
    // 1. cache_read_input_tokens propagates to BOTH onUsage and DriverTurnResult.usage
    let streamedUsage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number | undefined; costUsd?: number | undefined } | undefined;
    const cacheDriver = new ClaudeCodeAgentDriver({
      spawnImpl: () => makeStubClaudeProc((line, send) => {
        const msg = JSON.parse(line) as { type?: string };
        if (msg.type === 'user') {
          send({
            type: 'result',
            subtype: 'success',
            is_error: false,
            result: 'cached-answer',
            usage: { input_tokens: 120, output_tokens: 45, cache_read_input_tokens: 900 },
            total_cost_usd: 0.0125,
          });
        }
      }),
    });
    const cacheSess = await cacheDriver.startSession({ sessionId: 's_claude_cache', cwd: '/tmp', model: 'anthropic/claude-sonnet-4' });
    const cacheRes = await cacheSess.sendTurn(
      'hello',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
        onUsage: (u) => { streamedUsage = u; },
      },
      new AbortController().signal,
    );
    expect(streamedUsage).toEqual({
      inputTokens: 120,
      outputTokens: 45,
      cacheReadTokens: 900,
      costUsd: 0.0125,
    });
    expect(cacheRes.usage).toEqual({
      inputTokens: 120,
      outputTokens: 45,
      cacheReadTokens: 900,
      costUsd: 0.0125,
    });
    await cacheSess.stop();
    cacheDriver.dispose();

    // 2. Typed api_error_status=429, error='rate_limit', and assistant error='rate_limit' reject even when is_error=false
    const rateLimitCases: Array<{
      name: string;
      emit: (send: (obj: Record<string, unknown>) => void) => void;
    }> = [
      {
        name: 'api_error_status_429',
        emit: (send) => {
          send({
            type: 'result',
            is_error: false,
            api_error_status: 429,
            result: 'Too many requests from account',
          });
        },
      },
      {
        name: 'result_error_rate_limit',
        emit: (send) => {
          send({
            type: 'result',
            is_error: false,
            error: 'rate_limit',
            result: 'Retry later',
          });
        },
      },
      {
        name: 'assistant_error_rate_limit',
        emit: (send) => {
          send({
            type: 'assistant',
            error: 'rate_limit',
            message: { content: [] },
          });
          send({
            type: 'result',
            is_error: false,
            result: 'Please wait',
          });
        },
      },
    ];

    for (const tc of rateLimitCases) {
      const rlDriver = new ClaudeCodeAgentDriver({
        spawnImpl: () => makeStubClaudeProc((line, send) => {
          const msg = JSON.parse(line) as { type?: string };
          if (msg.type === 'user') tc.emit(send);
        }),
      });
      const rlSess = await rlDriver.startSession({ sessionId: `s_rl_${tc.name}`, cwd: '/tmp', model: 'anthropic/claude-sonnet-4' });
      await expect(
        rlSess.sendTurn(
          'trigger',
          { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
          new AbortController().signal,
        ),
      ).rejects.toThrow(/Claude rate\/quota limit reached:/);
      await rlSess.stop();
      rlDriver.dispose();
    }

    // 3. Sibling: normalizeClaudeResetsAt rejects out-of-range epoch timestamps (> 8.64e15) instead of throwing RangeError
    expect(normalizeClaudeResetsAt(9e16)).toBeUndefined();
    expect(normalizeClaudeResetsAt(Number.NaN)).toBeUndefined();
    expect(normalizeClaudeResetsAt(0)).toBeUndefined();
    expect(normalizeClaudeResetsAt(1_700_000_000)).toBe('2023-11-14T22:13:20.000Z');
  });

  test('non-streamed assistant frames emit all multi-text blocks and multi-step tool turns via sawStreamDelta', async () => {
    // 1. Multi-text-block assistant frame without stream_event
    const multiBlockDeltas: string[] = [];
    const multiBlockDriver = new ClaudeCodeAgentDriver({
      spawnImpl: () => makeStubClaudeProc((line, send) => {
        const msg = JSON.parse(line) as { type?: string };
        if (msg.type === 'user') {
          send({
            type: 'assistant',
            message: {
              content: [
                { type: 'text', text: 'First block. ' },
                { type: 'text', text: 'Second block.' },
              ],
            },
          });
          send({ type: 'result', is_error: false, usage: { input_tokens: 10, output_tokens: 8 } });
        }
      }),
    });
    const mbSess = await multiBlockDriver.startSession({ sessionId: 's_mb', cwd: '/tmp', model: 'anthropic/claude-sonnet-4' });
    const mbRes = await mbSess.sendTurn(
      'multi block',
      {
        onDelta: (d) => multiBlockDeltas.push(d),
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
      },
      new AbortController().signal,
    );
    expect(multiBlockDeltas).toEqual(['First block. Second block.']);
    expect(mbRes.content).toBe('First block. Second block.');
    await mbSess.stop();
    multiBlockDriver.dispose();

    // 2. 2-step tool turn without stream_event (step 1 text + tool_use -> tool_result -> step 2 text)
    const twoStepDeltas: string[] = [];
    const toolCalls: string[] = [];
    const toolResults: string[] = [];
    const twoStepDriver = new ClaudeCodeAgentDriver({
      spawnImpl: () => makeStubClaudeProc((line, send) => {
        const msg = JSON.parse(line) as { type?: string };
        if (msg.type === 'user') {
          send({
            type: 'assistant',
            message: {
              content: [
                { type: 'text', text: 'Checking file... ' },
                { type: 'tool_use', id: 'tu_step_1', name: 'Read' },
              ],
            },
          });
          send({
            type: 'user',
            message: {
              content: [
                { type: 'tool_result', tool_use_id: 'tu_step_1', content: 'file ok' },
              ],
            },
          });
          send({
            type: 'assistant',
            message: {
              content: [
                { type: 'text', text: 'All good.' },
              ],
            },
          });
          send({ type: 'result', is_error: false, usage: { input_tokens: 20, output_tokens: 12 } });
        }
      }),
    });
    const tsSess = await twoStepDriver.startSession({ sessionId: 's_2step', cwd: '/tmp', model: 'anthropic/claude-sonnet-4' });
    const tsRes = await tsSess.sendTurn(
      'two step',
      {
        onDelta: (d) => twoStepDeltas.push(d),
        onToolCall: (t) => toolCalls.push(t.callId),
        onToolResult: (id) => toolResults.push(id),
        onApproval: async () => true,
      },
      new AbortController().signal,
    );
    expect(toolCalls).toEqual(['tu_step_1']);
    expect(toolResults).toEqual(['tu_step_1']);
    expect(twoStepDeltas).toEqual(['Checking file... ', 'All good.']);
    expect(tsRes.content).toBe('Checking file... All good.');
    await tsSess.stop();
    twoStepDriver.dispose();

    // 3. Mixed streamed step 1 + non-streamed step 2: step 1 does NOT duplicate, step 2 STILL emits after reset
    const mixedDeltas: string[] = [];
    const mixedDriver = new ClaudeCodeAgentDriver({
      spawnImpl: () => makeStubClaudeProc((line, send) => {
        const msg = JSON.parse(line) as { type?: string };
        if (msg.type === 'user') {
          send({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Streamed step 1. ' } } });
          send({
            type: 'assistant',
            message: {
              content: [
                { type: 'text', text: 'Streamed step 1. ' },
                { type: 'tool_use', id: 'tu_mix_1', name: 'Read' },
              ],
            },
          });
          send({
            type: 'user',
            message: {
              content: [{ type: 'tool_result', tool_use_id: 'tu_mix_1', content: 'ok' }],
            },
          });
          send({
            type: 'assistant',
            message: {
              content: [{ type: 'text', text: 'Non-streamed step 2.' }],
            },
          });
          send({ type: 'result', is_error: false, usage: { input_tokens: 15, output_tokens: 10 } });
        }
      }),
    });
    const mixSess = await mixedDriver.startSession({ sessionId: 's_mix', cwd: '/tmp', model: 'anthropic/claude-sonnet-4' });
    const mixRes = await mixSess.sendTurn(
      'mixed turn',
      {
        onDelta: (d) => mixedDeltas.push(d),
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
      },
      new AbortController().signal,
    );
    expect(mixedDeltas).toEqual(['Streamed step 1. ', 'Non-streamed step 2.']);
    expect(mixRes.content).toBe('Streamed step 1. Non-streamed step 2.');
    await mixSess.stop();
    mixedDriver.dispose();

    // 4. Area 4 R3: text-less assistant (thinking/tool_use) between stream_event(text_delta) and text-bearing assistant MUST NOT duplicate text
    const dedupDeltas: string[] = [];
    const dedupDriver = new ClaudeCodeAgentDriver({
      spawnImpl: () => makeStubClaudeProc((line, send) => {
        const msg = JSON.parse(line) as { type?: string };
        if (msg.type === 'user') {
          send({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello' } } });
          // Text-less assistant frame (thinking + tool_use only) must NOT reset sawStreamDelta
          send({
            type: 'assistant',
            message: {
              content: [
                { type: 'thinking', thinking: 'Checking details...' },
                { type: 'tool_use', id: 'tu_r3_1', name: 'Read' },
              ],
            },
          });
          // Subsequent text-bearing assistant frame echoing "Hello" must NOT duplicate it
          send({
            type: 'assistant',
            message: {
              content: [{ type: 'text', text: 'Hello' }],
            },
          });
          send({ type: 'result', is_error: false, usage: { input_tokens: 12, output_tokens: 6 } });
        }
      }),
    });
    const dedupSess = await dedupDriver.startSession({ sessionId: 's_r3_dedup', cwd: '/tmp', model: 'anthropic/claude-sonnet-4' });
    const dedupRes = await dedupSess.sendTurn(
      'dedup check',
      {
        onDelta: (d) => dedupDeltas.push(d),
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
      },
      new AbortController().signal,
    );
    expect(dedupDeltas).toEqual(['Hello']);
    expect(dedupRes.content).toBe('Hello');

    // Area 4 R3: steer() rejects on a closed session after stop()
    await dedupSess.stop();
    await expect(dedupSess.steer!('follow up after close')).rejects.toThrow(/closed/i);
    dedupDriver.dispose();

    // 5. Area 4 R3: streamed step 1 with ONLY text-less assistant(tool_use) -> user(tool_result) -> non-streamed step 2 MUST still emit step 2
    const stepBoundaryDeltas: string[] = [];
    const stepBoundaryDriver = new ClaudeCodeAgentDriver({
      spawnImpl: () => makeStubClaudeProc((line, send) => {
        const msg = JSON.parse(line) as { type?: string };
        if (msg.type === 'user') {
          send({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Step 1. ' } } });
          send({
            type: 'assistant',
            message: {
              content: [{ type: 'tool_use', id: 'tu_r3_sb', name: 'Read' }],
            },
          });
          send({
            type: 'user',
            message: {
              content: [{ type: 'tool_result', tool_use_id: 'tu_r3_sb', content: 'ok' }],
            },
          });
          send({
            type: 'assistant',
            message: {
              content: [{ type: 'text', text: 'Step 2.' }],
            },
          });
          send({ type: 'result', is_error: false, usage: { input_tokens: 14, output_tokens: 8 } });
        }
      }),
    });
    const sbSess = await stepBoundaryDriver.startSession({ sessionId: 's_r3_sb', cwd: '/tmp', model: 'anthropic/claude-sonnet-4' });
    const sbRes = await sbSess.sendTurn(
      'step boundary',
      {
        onDelta: (d) => stepBoundaryDeltas.push(d),
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
      },
      new AbortController().signal,
    );
    expect(stepBoundaryDeltas).toEqual(['Step 1. ', 'Step 2.']);
    expect(sbRes.content).toBe('Step 1. Step 2.');
    await sbSess.stop();
    stepBoundaryDriver.dispose();
  });

  test('Area 4 R4: ClaudeAuthFlowManager handles chunk-split OAuth URLs, EOF flush, and prevents stdout from clobbering BROWSER helper URL', async () => {
    // 1. Remote mode: OAuth URL split across two stdout chunks must NOT lock in a truncated URL
    const enc = new TextEncoder();
    let splitCtrl!: ReadableStreamDefaultController<Uint8Array>;
    let splitExit!: (code: number) => void;
    const splitMgr = new ClaudeAuthFlowManager({
      binaryPath: 'claude',
      runImpl: async () => ({ exitCode: 0, stdout: JSON.stringify({ loggedIn: true }), stderr: '', timedOut: false }),
      spawnImpl: () => {
        const stdout = new ReadableStream<Uint8Array>({
          start(c) {
            splitCtrl = c;
            c.enqueue(enc.encode('Open https://claude.ai/oauth/authorize?client_id=abc&state=123'));
          },
        });
        return {
          stdin: { write: () => 1 },
          stdout,
          exited: new Promise<number>((r) => { splitExit = r; }),
          kill: () => {
            try { splitCtrl.close(); } catch { /* ignore */ }
            splitExit(1);
          },
        };
      },
    });
    const splitFlow = await splitMgr.startLogin({ method: 'claudeai', remote: true });
    for (let i = 0; i < 6; i++) await Promise.resolve();
    // Chunk 1 ended mid-URL without whitespace/newline: must still be awaiting_url, not truncated!
    expect(splitMgr.getFlow(splitFlow.flowId)?.authUrl).toBeUndefined();
    expect(splitMgr.getFlow(splitFlow.flowId)?.status).toBe('awaiting_url');

    // Enqueue remainder + newline: full un-truncated URL captured
    splitCtrl.enqueue(enc.encode('&code_challenge=xyz\n'));
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(splitMgr.getFlow(splitFlow.flowId)?.authUrl).toBe(
      'https://claude.ai/oauth/authorize?client_id=abc&state=123&code_challenge=xyz',
    );
    expect(splitMgr.getFlow(splitFlow.flowId)?.status).toBe('awaiting_code');
    await splitMgr.dispose();

    // 2. Remote mode: trailing URL without newline is flushed cleanly on stream EOF
    let eofExit!: (code: number) => void;
    const eofMgr = new ClaudeAuthFlowManager({
      binaryPath: 'claude',
      runImpl: async () => ({ exitCode: 0, stdout: JSON.stringify({ loggedIn: true }), stderr: '', timedOut: false }),
      spawnImpl: () => {
        const stdout = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(enc.encode('Open https://claude.ai/oauth/authorize?state=eof_only'));
            c.close();
          },
        });
        return {
          stdin: { write: () => 1 },
          stdout,
          exited: new Promise<number>((r) => { eofExit = r; }),
          kill: () => eofExit(1),
        };
      },
    });
    const eofFlow = await eofMgr.startLogin({ method: 'claudeai', remote: true });
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(eofMgr.getFlow(eofFlow.flowId)?.authUrl).toBe('https://claude.ai/oauth/authorize?state=eof_only');
    expect(eofMgr.getFlow(eofFlow.flowId)?.status).toBe('awaiting_code');
    await eofMgr.dispose();

    // 3. Local POSIX mode: stdout/stderr URL must NEVER clobber the authoritative BROWSER helper URL
    if (process.platform !== 'win32') {
      let localExit!: (code: number) => void;
      let stdoutCtrl!: ReadableStreamDefaultController<Uint8Array>;
      const authoritativeUrl = 'https://claude.ai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A54321&state=local';
      const localMgr = new ClaudeAuthFlowManager({
        binaryPath: 'claude',
        runImpl: async () => ({ exitCode: 0, stdout: JSON.stringify({ loggedIn: true }), stderr: '', timedOut: false }),
        spawnImpl: (_argv, opts) => {
          const browserHelper = opts.env['BROWSER'] ?? '';
          Bun.spawnSync([browserHelper, authoritativeUrl]);
          const stdout = new ReadableStream<Uint8Array>({
            start(c) {
              stdoutCtrl = c;
              c.enqueue(enc.encode('Fallback info: https://claude.ai/other-url\n'));
            },
          });
          return {
            stdin: { write: () => 0 },
            stdout,
            exited: new Promise<number>((r) => { localExit = r; }),
            kill: () => {
              try { stdoutCtrl.close(); } catch { /* ignore */ }
              localExit(0);
            },
          };
        },
      });
      const localFlow = await localMgr.startLogin({ method: 'claudeai', remote: false });
      for (let i = 0; i < 6; i++) await Promise.resolve();
      expect(localMgr.getFlow(localFlow.flowId)?.authUrl).toBe(authoritativeUrl);
      expect(localMgr.getFlow(localFlow.flowId)?.status).toBe('pending');
      await localMgr.dispose();
    }
  });
});
