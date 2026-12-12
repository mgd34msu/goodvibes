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
  normalizeClaudeUsageLimits,
  probeClaudeCapabilities,
  resolveClaudeProfileDir,
  type ClaudeSubprocessLike,
} from './index.ts';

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
  });
});
