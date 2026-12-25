import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildClaudeCodeEnv,
  checkClaudeAuthStatus,
  ClaudeAuthFlowManager,
  ClaudeCodeAgentDriver,
  claudeSignInLink,
  logoutClaudeAuth,
  normalizeClaudeModelId,
  normalizeClaudeResumeSessionId,
  resolveClaudeProfileDir,
  type ClaudeSubprocessLike,
} from './index.ts';
import { ProgramSignInNeededError, thinkingLevels } from '@goodvibes/driver-core';
import { claudeStandIn } from './claude-stand-in.ts';
import { normalizeClaudeResetsAt } from './capabilities.ts';

function makeStubClaudeProc(onLine: (line: string, send: (obj: Record<string, unknown>) => void) => void): ClaudeSubprocessLike {
  return claudeStandIn({ onMessage: (message, claude) => onLine(JSON.stringify(message), claude.send) });
}

describe('Claude Code Auth, Profile Isolation, Capabilities Probe & Hygiene', () => {
  test('buildClaudeCodeEnv keeps the user\'s variables, strips the host session\'s case-insensitively and preserves default ~/.claude Keychain', () => {
    const env = buildClaudeCodeEnv({
      PATH: '/usr/bin',
      HOME: homedir(),
      anthropic_api_key: 'anthropic-key-placeholder',
      ANTHROPIC_BASE_URL: 'https://proxy.example',
      ClaudeCode: '1',
      CLAUDE_CODE_SESSION_ID: 'nested-1',
      DISABLE_AUTO_COMPACT: '1',
      LD_PRELOAD: '/tmp/preload.so',
      CLAUDE_CONFIG_DIR: join(homedir(), '.claude'),
    }, join(homedir(), '.claude'));

    expect(env['anthropic_api_key']).toBe('anthropic-key-placeholder');
    expect(env['ANTHROPIC_BASE_URL']).toBe('https://proxy.example');
    expect(env['ClaudeCode']).toBeUndefined();
    expect(env['CLAUDE_CODE_SESSION_ID']).toBeUndefined();
    expect(env['DISABLE_AUTO_COMPACT']).toBe('1');
    expect(env['LD_PRELOAD']).toBe('/tmp/preload.so');
    // Default ~/.claude MUST NOT set CLAUDE_CONFIG_DIR so macOS Keychain lookup remains intact
    expect(env['CLAUDE_CONFIG_DIR']).toBeUndefined();
    expect(env['CLAUDE_CODE_ENTRYPOINT']).toBe('goodvibes');

    // Non-default profile dir IS isolated with mode 0o700
    const tmp = mkdtempSync(join(tmpdir(), 'gv-claude-prof-'));
    try {
      // An entrypoint named in the user's settings replaces GoodVibes' own
      mkdirSync(join(tmp, '.claude'));
      writeFileSync(join(tmp, '.claude', 'settings.json'), JSON.stringify({ env: { CLAUDE_CODE_ENTRYPOINT: 'mine' } }));
      expect(buildClaudeCodeEnv({ HOME: tmp })['CLAUDE_CODE_ENTRYPOINT']).toBe('mine');

      expect(resolveClaudeProfileDir(tmp, 'default')).toBeUndefined();
      const profDir = resolveClaudeProfileDir(tmp, 'work-account');
      expect(profDir).toBeDefined();
      expect(existsSync(profDir!)).toBe(true);
      expect(statSync(profDir!).mode & 0o777).toBe(0o700);
      const profEnv = buildClaudeCodeEnv({ HOME: homedir() }, profDir);
      expect(profEnv['CLAUDE_CONFIG_DIR']).toBe(profDir);

      // When stateDir is inside ~/.goodvibes, isolated profile dir is placed outside ~/.goodvibes
      // under ~/.cache/goodvibes-harness-profiles/claude/<sha256> so OS sandboxes can bind it safely
      const gvHomeDir = join(homedir(), '.goodvibes', 'v4');
      const gvProfDir = resolveClaudeProfileDir(gvHomeDir, 'sandbox-safe-profile');
      expect(gvProfDir).toBeDefined();
      expect(gvProfDir!.startsWith(join(homedir(), '.goodvibes'))).toBe(false);
      expect(gvProfDir!).toContain('goodvibes-harness-profiles');
      rmSync(gvProfDir!, { recursive: true, force: true });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('claudeSignInLink, checkClaudeAuthStatus, logoutClaudeAuth & ClaudeAuthFlowManager remote code-paste flow', async () => {
    expect(claudeSignInLink('https://claude.ai/oauth/authorize?client_id=1')).toBe('https://claude.ai/oauth/authorize?client_id=1');
    expect(claudeSignInLink('https://console.anthropic.com/login')).toBe('https://console.anthropic.com/login');
    expect(claudeSignInLink('http://claude.ai/login')).toBeNull();
    expect(claudeSignInLink('https://user:pass@claude.ai/login')).toBeNull();
    expect(claudeSignInLink('https://claude.ai.evil.example/login')).toBeNull();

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
    expect(outRes).toEqual({ ok: true, detail: 'Claude Code is signed out.' });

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
    await Promise.resolve();
    await Promise.resolve();
    const updated = authMgr.getFlow(flow.flowId);
    expect(updated?.step).toEqual({ kind: 'page', url: 'https://claude.ai/oauth/authorize?state=xyz', bringsBack: 'code' });
    expect(updated?.status).toBe('waiting');

    await authMgr.submitCode(flow.flowId, 'CODE-12345');
    expect(submittedLines).toEqual(['CODE-12345\n']);
    await expect(authMgr.submitCode(flow.flowId, 'CODE-AGAIN')).rejects.toThrow(/already/i);

    // Something that cannot be the page's code is not sent.
    const flow2 = await authMgr.startLogin({ method: 'claudeai', remote: true });
    await Promise.resolve();
    await Promise.resolve();
    await expect(authMgr.submitCode(flow2.flowId, 'x'.repeat(5000))).rejects.toThrow(/Paste the code/);
    await authMgr.dispose();

    // POSIX same-machine BROWSER helper script captures URL via fs.watch before spawn race
    if (process.platform !== 'win32') {
      const changed: Array<string | undefined> = [];
      const localMgr = new ClaudeAuthFlowManager({
        binaryPath: 'claude',
        onChanged: (profileId) => { changed.push(profileId); },
        runImpl: async () => ({ exitCode: 0, stdout: JSON.stringify({ loggedIn: true }), stderr: '', timedOut: false }),
        spawnImpl: (_argv, opts) => {
          // Synchronously execute the generated BROWSER helper script as the claude CLI would
          Bun.spawnSync([opts.env['BROWSER'] ?? '', 'https://claude.ai/oauth/authorize?state=posix_watch']);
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
      const localFlow = await localMgr.startLogin({ method: 'claudeai', profileId: 'work', remote: false });
      // The link Claude Code opened leads to a page with a code, so a code is taken.
      expect(localMgr.getFlow(localFlow.flowId)).toMatchObject({
        step: { kind: 'page', url: 'https://claude.ai/oauth/authorize?state=posix_watch', bringsBack: 'code' },
        status: 'waiting',
      });
      // Claude Code can have saved an account although the sign-in was cancelled.
      expect(changed).toEqual([]);
      await localMgr.cancel(localFlow.flowId);
      expect(changed).toEqual(['work']);
      await localMgr.dispose();
    }
  });

  test('Claude Code answers for its models, thinking levels, commands and limits without being sent a message', async () => {
    const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];
    const claude = claudeStandIn({
      answers: {
        initialize: {
          commands: [
            { name: 'compact', description: 'Shorten the conversation', argumentHint: '<what to keep>' },
            { name: 'review', description: '', argumentHint: ['[pr]'] },
          ],
          agents: [],
          account: { email: 'u@example.com', subscriptionType: 'Claude Max Subscription', tokenSource: 'claude.ai', apiProvider: 'firstParty' },
          models: [
            { value: 'default', resolvedModel: 'claude-sonnet-5-6', displayName: 'Default (recommended)', description: 'Sonnet' },
            { value: 'opus[1m]', resolvedModel: 'claude-opus-5-6[1m]', displayName: 'Opus (1M context)', description: '', supportsEffort: true, supportedEffortLevels: efforts, supportsFastMode: true },
            { value: 'sonnet', resolvedModel: 'claude-sonnet-5-6', displayName: 'Sonnet', description: '', supportsEffort: true, supportedEffortLevels: efforts },
            { value: 'sonnet[1m]', resolvedModel: 'claude-sonnet-5-6[1m]', displayName: 'Sonnet (1M context)', description: '', supportsEffort: true, supportedEffortLevels: efforts },
            { value: 'haiku', displayName: 'Haiku', description: '' },
          ],
        },
        get_settings: {
          effective: {},
          sources: [
            { source: 'user', settings: { maxEffortLevel: 'high' } },
            { source: 'project', settings: { modelSettings: { sonnet: { maxEffortLevel: 'medium' }, 'claude-opus-5-6-20260901': { maxEffortLevel: 'max' } } } },
          ],
        },
        get_usage: {
          rate_limits_available: true,
          rate_limits: {
            five_hour: { utilization: 0.6, resets_at: '2026-12-12T00:00:00Z' },
            seven_day: { utilization: 18, resets_at: '2026-12-18T00:00:00Z' },
            model_scoped: [{ display_name: 'Opus', utilization: 65, resets_at: null }],
            extra_usage: { is_enabled: true, used_credits: 2500, monthly_limit: 10_000, utilization: null },
          },
        },
      },
    });
    const driver = new ClaudeCodeAgentDriver({ binaryPath: 'claude', spawnImpl: () => claude });
    const [list, usage] = await Promise.all([driver.probeModels(), driver.probeUsage()]);
    expect(list.models.map(({ answersAs }) => answersAs)).toEqual(['claude-opus-5-6[1m]', 'claude-sonnet-5-6', undefined]);
    expect(list.account).toBe('u@example.com');
    // A window of a million tokens is an option of the model, unless the model only comes with it.
    expect(list.models.map(({ id, options = [] }) => [id, ...options.map((option) => option.id)])).toEqual([
      ['opus[1m]', 'thinking', 'speed', 'ultracode'],
      ['sonnet', 'thinking', 'contextWindow', 'ultracode'],
      ['haiku', 'thinks'],
    ]);
    expect(list.options?.map(({ id }) => id)).toEqual(['thinking', 'ultracode']);
    expect(list.models.map(({ options }) => thinkingLevels(options)?.cap)).toEqual(['high', 'medium', undefined]);
    expect(usage.windows).toEqual([
      { label: 'session', usedPct: 1, durationMinutes: 300, resetsAt: '2026-12-12T00:00:00.000Z' },
      { label: 'weekly', usedPct: 18, durationMinutes: 10_080, resetsAt: '2026-12-18T00:00:00.000Z' },
      { label: 'model:Opus', usedPct: 65, durationMinutes: 10_080 },
      { label: 'extra-usage', usedPct: 25 },
    ]);
    expect(claude.received.filter((message) => message.type === 'user')).toEqual([]);
    expect(claude.received.filter((message) => message.request?.subtype === 'initialize')).toHaveLength(1);
    driver.dispose();

    const signedOut = new ClaudeCodeAgentDriver({
      binaryPath: 'claude',
      spawnImpl: () => claudeStandIn({
        answers: { initialize: { commands: [], agents: [], models: [{ value: 'sonnet', displayName: 'Sonnet' }], account: { tokenSource: 'none' } } },
      }),
    });
    await expect(signedOut.probeModels()).rejects.toBeInstanceOf(ProgramSignInNeededError);
    signedOut.dispose();

    const ended = new ClaudeCodeAgentDriver({
      binaryPath: 'claude',
      spawnImpl: () => claudeStandIn({ answers: { initialize: undefined }, onMessage: (_message, broken) => broken.end(1) }),
    });
    await expect(ended.probeModels()).rejects.toThrow();
    ended.dispose();
  });

  test('ClaudeCodeAgentDriver maxTurns/tool_use/rate_limit_event', async () => {
    let capturedApprovalRaw: Record<string, unknown> | undefined;
    let capturedUnverifiable: string | undefined;
    let toolCallCount = 0;
    const seenLimits: number[] = [];
    const driver = new ClaudeCodeAgentDriver({
      spawnImpl: () => makeStubClaudeProc((line, send) => {
        const msg = JSON.parse(line) as { type?: string };
        if (msg.type === 'user') {
          send({ type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'five_hour', utilization: 0.55 } });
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

    // Read tool with path has kind:'tool' (not 'file-change') and onApprovalDetailed updatedInput is forwarded in control_response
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

    // WebSearch/WebFetch classified as 'network' (never 'read'), and deny reason + additionalContext go into control_response.message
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

    // resolveClaudeProfileDir recognizes `..hidden` stateDir inside ~/.goodvibes and isolates it to ~/.cache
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

    // Read-only authStatus/probeModels/probeUsage/logoutAuth MUST NOT create profile directories on disk
    const roStateDir = mkdtempSync(join(tmpdir(), 'gv-claude-ro-'));
    try {
      const expectedUnseenDir = resolveClaudeProfileDir(roStateDir, 'unseen_ro', { create: false });
      expect(expectedUnseenDir).toBeDefined();
      expect(existsSync(expectedUnseenDir!)).toBe(false);
      const roDriver = new ClaudeCodeAgentDriver({
        binaryPath: 'claude',
        stateDir: roStateDir,
        authRunImpl: async () => ({ exitCode: 0, stdout: JSON.stringify({ loggedIn: false }), stderr: '', timedOut: false }),
        spawnImpl: () => claudeStandIn(),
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

    // Neither a model nor a conversation id can pass for an option of `claude`
    expect(normalizeClaudeModelId('anthropic:claude-opus-4-6')).toBe('claude-opus-4-6');
    expect(normalizeClaudeModelId('anthropic/claude-sonnet-4')).toBe('claude-sonnet-4');
    expect(() => normalizeClaudeModelId('anthropic/--dangerously-skip-permissions')).toThrow(/must not start with "-"/i);
    expect(normalizeClaudeResumeSessionId('  sess_123  ')).toBe('sess_123');
    expect(normalizeClaudeResumeSessionId('   ')).toBeUndefined();

    const badResumeDriver = new ClaudeCodeAgentDriver({
      spawnImpl: () => makeStubClaudeProc(() => {}),
    });
    await expect(
      badResumeDriver.startSession({ sessionId: 's_bad_resume', cwd: '/tmp', resumeSessionId: '--bad-flag' }),
    ).rejects.toThrow(/must not start with "-"/i);
    badResumeDriver.dispose();

    // probeStatus reports what `claude auth status` answers
    const signedInClaude = new ClaudeCodeAgentDriver({
      binaryPath: process.execPath,
      authRunImpl: async () => ({ exitCode: 0, stdout: JSON.stringify({ loggedIn: true }), stderr: '', timedOut: false }),
    });
    expect((await signedInClaude.probeStatus()).authenticated).toBe(true);
    signedInClaude.dispose();
  });

  test('closure: cache_read_input_tokens propagation, typed 429/rate_limit rejection with is_error=false, and normalizeClaudeResetsAt bounds', async () => {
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

  test('ClaudeAuthFlowManager handles chunk-split OAuth URLs, EOF flush, and prevents stdout from clobbering BROWSER helper URL', async () => {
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
    // Chunk 1 ended mid-URL without whitespace/newline: must still be starting, not truncated!
    expect(splitMgr.getFlow(splitFlow.flowId)?.step).toBeUndefined();
    expect(splitMgr.getFlow(splitFlow.flowId)?.status).toBe('starting');

    // Enqueue remainder + newline: full un-truncated URL captured
    splitCtrl.enqueue(enc.encode('&code_challenge=xyz\n'));
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(splitMgr.getFlow(splitFlow.flowId)?.step).toMatchObject({
      url: 'https://claude.ai/oauth/authorize?client_id=abc&state=123&code_challenge=xyz',
    });
    expect(splitMgr.getFlow(splitFlow.flowId)?.status).toBe('waiting');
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
    expect(eofMgr.getFlow(eofFlow.flowId)?.step).toMatchObject({ url: 'https://claude.ai/oauth/authorize?state=eof_only' });
    expect(eofMgr.getFlow(eofFlow.flowId)?.status).toBe('waiting');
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
      expect(localMgr.getFlow(localFlow.flowId)?.step).toEqual({ kind: 'page', url: authoritativeUrl });
      expect(localMgr.getFlow(localFlow.flowId)?.status).toBe('waiting');
      await localMgr.dispose();
    }
  });
});
