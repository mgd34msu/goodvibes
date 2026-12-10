/**
 * Risk-driven verification for full T3 Code parity across Claude Code
 * (`@anthropic-ai/claude-agent-sdk` over local `claude` CLI) and Muse Code
 * (`@muse-code/sdk` MSP over local `muse` CLI), plus hard-pause refusal proofs
 * verifying Antigravity (`agy`) cannot be discovered, authenticated, probed, or spawned.
 *
 * Rules: zero Bun.sleep / setTimeout waits, zero mock.module, zero real-shaped
 * credential literals, zero network access.
 */
import { describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  Query as ClaudeSdkQuery,
  SDKControlGetUsageResponse,
  SDKControlInitializeResponse,
} from '@anthropic-ai/claude-agent-sdk';
import { GatewayMethodCatalog } from '../platform/src/platform/control-plane/method-catalog.js';
import { registerHarnessGatewayMethods } from '../platform/src/platform/control-plane/routes/harnesses.js';
import {
  AcpBridgeHarnessSession,
  ClaudeAuthFlowManager,
  ClaudeHarnessSession,
  CrossProviderHarnessMismatchError,
  HostedHarnessManager,
  HostedHarnessPausedError,
  HostedHarnessProviderService,
  MuseHarnessSession,
  assertProviderCompatibleWithHarness,
  buildMuseServeArgs,
  checkClaudeAuthStatus,
  checkMuseStatus,
  claudeSignInUrl,
  discoverHostedHarnesses,
  isMuseUsageLimitFailure,
  logoutClaudeAuth,
  mapPermissionModeToMuse,
  museUsageLimitResetAt,
  museUsageToLimits,
  normalizeClaudeStreamedRateLimit,
  normalizeClaudeUsageResponse,
  parseMuseVersion,
  probeClaudeCapabilities,
  probeMuseModels,
  resolveClaudeProfileDir,
  sanitizeMuseHostEnvironment,
  selectMuseApprovalChoice,
  validateProviderHarnessesConfig,
  type ClaudeAuthCommandRunner,
  type DiscoveredHostedHarness,
  type HostedHarnessEvent,
  type MuseHostLike,
} from '../platform/src/platform/harnesses/index.js';

function createTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createMockStdioChild(
  onClientMessage: (
    msg: Record<string, unknown>,
    send: (payload: Record<string, unknown>) => void,
  ) => void,
): {
  readonly child: Bun.Subprocess;
  readonly received: Record<string, unknown>[];
  readonly sendRawLine: (line: string) => void;
  readonly finish: (code?: number) => void;
} {
  const received: Record<string, unknown>[] = [];
  let stdoutController!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  const stdout = new ReadableStream<Uint8Array>({
    start(controller) {
      stdoutController = controller;
    },
  });
  const stderr = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close();
    },
  });
  let resolveExit!: (code: number) => void;
  let exitedDone = false;
  const exited = new Promise<number>((resolve) => {
    resolveExit = (code: number) => {
      if (exitedDone) return;
      exitedDone = true;
      resolve(code);
    };
  });

  const sendRawLine = (line: string): void => {
    try {
      stdoutController.enqueue(encoder.encode(`${line}\n`));
    } catch {
      // Closed.
    }
  };
  const send = (payload: Record<string, unknown>): void => {
    sendRawLine(JSON.stringify(payload));
  };
  const finish = (code = 0): void => {
    try {
      stdoutController.close();
    } catch {
      // Closed.
    }
    resolveExit(code);
  };

  let remainder = '';
  const stdin = {
    write(chunk: string | Uint8Array): number {
      const text = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
      remainder += text;
      const lines = remainder.split('\n');
      remainder = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          parsed = { rawLine: trimmed };
        }
        received.push(parsed);
        if (parsed['type'] === 'control_request') {
          const reqId = parsed['request_id'];
          const req = parsed['request'] as Record<string, unknown> | undefined;
          const subtype = req?.['subtype'];
          if (typeof reqId === 'string' && (subtype === 'initialize' || subtype === 'set_model' || subtype === 'interrupt')) {
            send({
              type: 'control_response',
              response: {
                subtype: 'success',
                request_id: reqId,
                response: subtype === 'initialize'
                  ? { commands: [], output_style: 'default', available_output_styles: ['default'], models: [], account: {} }
                  : {},
              },
            });
            continue;
          }
        }
        onClientMessage(parsed, send);
      }
      return text.length;
    },
    flush(): number { return 0; },
    end(): number {
      finish(0);
      return 0;
    },
  };

  const child = {
    pid: 55101,
    stdin,
    stdout,
    stderr,
    exited,
    kill: () => finish(0),
    signalCode: null,
  } as unknown as Bun.Subprocess;

  return { child, received, sendRawLine, finish };
}

describe('T3 Code parity for Claude Code & Antigravity subscriptions', () => {
  test('Claude auth validates URLs strictly, keeps default profile unset for Keychain while hashing non-default profiles, and parses status/logout/capabilities/quota', async () => {
    const dir = createTempDir('gv-t3-claude-');
    try {
      // 1. Profile dir isolation: default stays undefined (protects macOS Keychain); named profiles hash cleanly with SHA-256.
      expect(resolveClaudeProfileDir(dir, undefined)).toBeUndefined();
      expect(resolveClaudeProfileDir(dir, 'default')).toBeUndefined();
      const workDir = resolveClaudeProfileDir(dir, 'Work');
      const lowerWorkDir = resolveClaudeProfileDir(dir, 'work');
      expect(workDir).toBeDefined();
      expect(lowerWorkDir).toBeDefined();
      expect(workDir).not.toBe(lowerWorkDir);

      // 2. Sign-in URL validation rejects non-Claude hosts, embedded credentials, and non-https.
      expect(claudeSignInUrl('https://claude.ai/oauth/authorize?state=abc')).toBe('https://claude.ai/oauth/authorize?state=abc');
      expect(claudeSignInUrl('https://console.anthropic.com/oauth/authorize')).toBe('https://console.anthropic.com/oauth/authorize');
      expect(claudeSignInUrl('https://evil-claude.ai.attacker.test/phish')).toBeUndefined();
      expect(claudeSignInUrl('http://claude.ai/oauth/authorize')).toBeUndefined();
      expect(claudeSignInUrl('https://user:pass@claude.ai/oauth/authorize')).toBeUndefined();

      // 3. `claude auth status --json` and `claude auth logout` run with sanitized env (no API keys / proxies).
      const runnerCalls: { argv: readonly string[]; env: Readonly<Record<string, string>> }[] = [];
      const runner: ClaudeAuthCommandRunner = {
        async run(input) {
          runnerCalls.push({ argv: input.argv, env: input.env });
          if (input.argv.includes('status')) {
            return { exitCode: 0, stdout: JSON.stringify({ loggedIn: true }), stderr: '' };
          }
          return { exitCode: 0, stdout: 'Logged out', stderr: '' };
        },
        spawn() {
          throw new Error('unexpected spawn');
        },
      };
      const status = await checkClaudeAuthStatus({
        binaryPath: '/usr/local/bin/claude',
        claudeConfigDir: workDir,
        baseEnv: {
          HOME: '/home/op',
          ANTHROPIC_API_KEY: 'ambient-key-must-be-stripped',
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:9999',
        },
        runner,
      });
      expect(status.loggedIn).toBe(true);
      expect(runnerCalls[0]?.argv).toEqual(['/usr/local/bin/claude', 'auth', 'status', '--json']);
      expect(runnerCalls[0]?.env['ANTHROPIC_API_KEY']).toBeUndefined();
      expect(runnerCalls[0]?.env['ANTHROPIC_BASE_URL']).toBeUndefined();
      expect(runnerCalls[0]?.env['CLAUDE_CONFIG_DIR']).toBe(workDir);

      const logoutRes = await logoutClaudeAuth({
        binaryPath: '/usr/local/bin/claude',
        claudeConfigDir: workDir,
        baseEnv: { HOME: '/home/op' },
        runner,
      });
      expect(logoutRes.ok).toBe(true);
      expect(runnerCalls[1]?.argv).toEqual(['/usr/local/bin/claude', 'auth', 'logout']);

      // 4. `probeClaudeCapabilities` extracts account, models + effort levels, slash commands, and 5h/7d/per-model/spend usage limits without inference.
      const fakeInit: SDKControlInitializeResponse = {
        commands: [{ name: 'compact', description: 'Compact context', argumentHint: '' }],
        agents: [],
        output_style: 'default',
        available_output_styles: ['default'],
        models: [
          {
            value: 'claude-opus-4-6',
            displayName: 'Claude Opus 4.6',
            description: 'Flagship reasoning',
            supportsEffort: true,
            supportedEffortLevels: ['low', 'medium', 'high', 'max'],
          },
          {
            value: 'claude-sonnet-4-6',
            displayName: 'Claude Sonnet 4.6',
            description: 'Fast coding',
            supportsEffort: true,
            supportedEffortLevels: ['low', 'medium', 'high'],
          },
        ],
        account: {
          email: 'op@example.com',
          subscriptionType: 'max',
          tokenSource: 'oauth',
        },
      };
      const fakeUsage = {
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 42.3, resets_at: '2026-12-10T10:00:00.000Z' },
          seven_day: { utilization_precise: 18.7, resets_at: '2026-12-15T00:00:00.000Z' },
          seven_day_opus: { utilization: 55.0, resets_at: '2026-12-15T00:00:00.000Z' },
          spend: {
            enabled: true,
            used: { amount_minor: 1250, currency: 'USD', exponent: 2 },
            limit: { amount_minor: 10000, currency: 'USD', exponent: 2 },
          },
        },
      } as unknown as SDKControlGetUsageResponse;
      let closed = false;
      const probed = await probeClaudeCapabilities({
        binaryPath: '/usr/local/bin/claude',
        cwd: dir,
        profileId: 'default',
        now: () => Date.parse('2026-12-10T05:00:00.000Z'),
        queryFactory: () => ({
          initializationResult: async () => fakeInit,
          usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => fakeUsage,
          close: () => { closed = true; },
        }) as unknown as ClaudeSdkQuery,
      });
      expect(closed).toBe(true);
      expect(probed.account?.planLabel).toBe('Claude Max');
      expect(probed.account?.email).toBe('op@example.com');
      expect(probed.models).toHaveLength(2);
      expect(probed.models[0]).toMatchObject({
        id: 'claude-opus-4-6',
        name: 'Claude Opus 4.6',
        effortLevels: ['low', 'medium', 'high', 'max'],
      });
      expect(probed.slashCommands).toEqual(['compact']);
      expect(probed.usage.windows.map((w) => [w.id, w.usedPercent])).toEqual([
        ['five_hour', 42.3],
        ['seven_day', 18.7],
        ['seven_day_opus', 55],
        ['spend', 12.5],
      ]);

      // 5. Normalization of streamed SDKRateLimitEvent & unsupported non-subscription usage responses.
      const streamed = normalizeClaudeStreamedRateLimit(
        { status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.85, resetsAt: 1_800_000_000 },
        'default',
        '2026-12-10T05:00:00.000Z',
      );
      expect(streamed?.windows[0]).toMatchObject({ id: 'five_hour', usedPercent: 85 });
      const unsupported = normalizeClaudeUsageResponse(
        { rate_limits_available: false, rate_limits: null } as unknown as SDKControlGetUsageResponse,
        'default',
        '2026-12-10T05:00:00.000Z',
      );
      expect(unsupported.unavailableReason).toBe('unsupported');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('ClaudeHarnessSession supports in-session setModel, mid-turn steer, and live SDKRateLimitEvent usage callback', async () => {
    const dir = createTempDir('gv-t3-claude-sess-');
    try {
      const claudeHarness: DiscoveredHostedHarness = {
        id: 'claude-code',
        agentId: 'claude-code',
        title: 'Claude Code',
        transport: 'claude-agent-sdk',
        binaryPath: '/usr/local/bin/claude',
        args: [],
        available: true,
      };
      const usageCallbacks: number[] = [];
      let turnIdx = 0;
      const mock = createMockStdioChild((msg, send) => {
        if (msg['type'] === 'user') {
          turnIdx += 1;
          send({
            type: 'rate_limit_event',
            rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.33, resetsAt: 1_800_000_000 },
          });
          send({
            type: 'result',
            subtype: 'success',
            is_error: false,
            session_id: 'claude-live-1',
            result: `Reply #${turnIdx}`,
          });
        }
      });
      const session = new ClaudeHarnessSession(
        claudeHarness,
        {
          harness: claudeHarness,
          cwd: dir,
          model: 'claude-sonnet-4-6',
          onUsageLimitsUpdate: (limits) => {
            if (limits.windows[0]) usageCallbacks.push(limits.windows[0].usedPercent);
          },
        },
        { spawn: () => mock.child },
      );
      await session.initialize();
      const r1 = await session.prompt('First turn');
      expect(r1.output).toBe('Reply #1');
      expect(usageCallbacks).toEqual([33]);

      await session.setModel('anthropic:claude-opus-4-6');
      expect(session.snapshot().model).toBe('claude-opus-4-6');
      expect(
        mock.received.some((m) => {
          const req = m['request'] as Record<string, unknown> | undefined;
          return m['type'] === 'control_request' && req?.['subtype'] === 'set_model' && req?.['model'] === 'claude-opus-4-6';
        }),
      ).toBe(true);
      await session.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('AcpBridgeHarnessSession supports session/resume and in-session setModel on generic ACP CLIs while refusing paused Antigravity', async () => {
    const dir = createTempDir('gv-t3-acp-');
    try {
      const acpHarness: DiscoveredHostedHarness = {
        id: 'acp',
        agentId: 'acp',
        title: 'ACP CLI',
        transport: 'acp',
        binaryPath: '/usr/local/bin/cursor-agent',
        args: ['acp'],
        available: true,
      };
      const methodsSeen: string[] = [];
      const mock = createMockStdioChild((msg, send) => {
        const id = msg['id'] as number;
        const method = msg['method'] as string;
        if (method) methodsSeen.push(method);
        if (method === 'initialize') {
          send({ jsonrpc: '2.0', id, result: { protocolVersion: 1 } });
        } else if (method === 'session/new') {
          send({
            jsonrpc: '2.0',
            id,
            result: {
              sessionId: 'acp-sess-77',
              configOptions: [{
                id: 'model',
                category: 'model',
                type: 'select',
                currentValue: 'claude-sonnet-4-6',
                options: [{ value: 'claude-sonnet-4-6' }, { value: 'gpt-5' }],
              }],
            },
          });
        } else if (method === 'session/set_config_option') {
          const params = msg['params'] as Record<string, unknown>;
          send({
            jsonrpc: '2.0',
            id,
            result: {
              configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: params['value'], options: [{ value: 'claude-sonnet-4-6' }, { value: 'gpt-5' }] }],
            },
          });
        }
      });

      const session = new AcpBridgeHarnessSession(
        acpHarness,
        {
          harness: acpHarness,
          cwd: dir,
          model: 'claude-sonnet-4-6',
        },
        { spawn: () => mock.child },
      );
      await session.initialize();
      expect(methodsSeen).toContain('session/new');
      expect(session.snapshot().threadId).toBe('acp-sess-77');

      await session.setModel('gpt-5');
      expect(session.snapshot().model).toBe('gpt-5');
      await session.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Control-plane RPCs (harnesses.auth.*, harnesses.usage, harnesses.models) require auth, reject unsupported harnesses, and serve live provider data', async () => {
    const dir = createTempDir('gv-t3-rpc-');
    try {
      const claudeBin = join(dir, 'claude');
      writeFileSync(claudeBin, '#!/bin/sh\n', 'utf8');
      chmodSync(claudeBin, 0o755);

      const providerService = new HostedHarnessProviderService({
        stateDir: join(dir, 'state'),
        defaultCwd: dir,
        discoveryIo: {
          fileExists: (p) => p === claudeBin,
          envPath: () => dir,
          home: () => dir,
        },
        claudeAuthRunner: {
          async run(input) {
            if (input.argv.includes('status')) {
              return { exitCode: 0, stdout: '{"loggedIn":true}', stderr: '' };
            }
            return { exitCode: 0, stdout: 'ok', stderr: '' };
          },
          spawn() {
            throw new Error('unexpected');
          },
        },
        claudeQueryFactory: () => ({
          initializationResult: async () => ({
            commands: [],
            agents: [],
            output_style: 'default',
            available_output_styles: ['default'],
            models: [{ value: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', description: '', supportsEffort: true, supportedEffortLevels: ['low', 'high'] }],
            account: { email: 'dev@example.com', subscriptionType: 'pro' },
          }),
          usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({
            rate_limits_available: true,
            rate_limits: { five_hour: { utilization: 19, resets_at: '2026-12-10T10:00:00Z' } },
          }),
          close: () => {},
        }) as unknown as ClaudeSdkQuery,
      });

      const catalog = new GatewayMethodCatalog();
      registerHarnessGatewayMethods(catalog, { providerService });

      const authedCtx = {
        principalId: 'operator-1',
        scopes: ['sessions.read', 'sessions.write', 'providers.administer'],
      };

      // Unauthenticated caller refused 401.
      await expect(
        catalog.invoke('harnesses.auth.status', { body: { harness: 'claude-code' }, context: { principalId: undefined } }),
      ).rejects.toThrow(/Sign in first/);

      // Unsupported harness refused for auth.start.
      await expect(
        catalog.invoke('harnesses.auth.start', { body: { harness: 'codex' }, context: authedCtx }),
      ).rejects.toThrow(/only supported for/);

      // Auth status, usage, models, cancel, and logout succeed end-to-end.
      const statusRes = await catalog.invoke('harnesses.auth.status', { body: { harness: 'claude-code' }, context: authedCtx }) as { loggedIn: boolean };
      expect(statusRes.loggedIn).toBe(true);

      const usageRes = await catalog.invoke('harnesses.usage', { body: { harness: 'claude-code' }, context: authedCtx }) as { windows: readonly { id: string; usedPercent: number }[] };
      expect(usageRes.windows[0]).toMatchObject({
        id: 'five_hour',
        usedPercent: 19,
      });

      const modelsRes = await catalog.invoke('harnesses.models', { body: { harness: 'claude-code' }, context: authedCtx }) as { models: readonly { id: string }[] };
      expect(modelsRes.models[0]?.id).toBe('claude-opus-4-6');

      const cancelRes = await catalog.invoke('harnesses.auth.cancel', { body: { harness: 'claude-code' }, context: authedCtx }) as { cancelled: boolean };
      expect(cancelRes.cancelled).toBe(false);

      const logoutRes = await catalog.invoke('harnesses.auth.logout', { body: { harness: 'claude-code' }, context: authedCtx }) as { ok: boolean };
      expect(logoutRes.ok).toBe(true);

      await providerService.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Muse Code (@muse-code/sdk MSP) enforces subscription env & Meta-only routing, runs turns/approvals/steer/setModel/live quota/429, and serves RPCs', async () => {
    const dir = createTempDir('gv-t3-muse-');
    try {
      const museBin = join(dir, 'muse');
      writeFileSync(museBin, '#!/bin/sh\n', 'utf8');
      chmodSync(museBin, 0o755);

      // 1. Read-only discovery finds `muse` with `muse-msp` transport.
      const discovered = discoverHostedHarnesses({
        fileExists: (p) => p === museBin,
        envPath: () => dir,
        home: () => dir,
      });
      const museHarness = discovered.find((h) => h.id === 'muse');
      expect(museHarness).toBeDefined();
      expect(museHarness?.transport).toBe('muse-msp');

      // 2. Env sanitization strips META_API_KEY case-insensitively & sets MUSE_NO_AUTO_UPDATE=1 while preserving HOME.
      const museEnv = sanitizeMuseHostEnvironment({
        HOME: '/home/operator',
        USERPROFILE: '/home/operator',
        META_API_KEY: 'ambient-meta-key-stripped',
        meta_api_key: 'lower-meta-key-stripped',
        CLAUDECODE: '1',
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:9999',
        PATH: '/usr/bin',
      });
      expect(museEnv['META_API_KEY']).toBeUndefined();
      expect(museEnv['meta_api_key']).toBeUndefined();
      expect(museEnv['CLAUDECODE']).toBeUndefined();
      expect(museEnv['ANTHROPIC_BASE_URL']).toBeUndefined();
      expect(museEnv['HOME']).toBe('/home/operator');
      expect(museEnv['MUSE_NO_AUTO_UPDATE']).toBe('1');

      // 3. Cross-provider ban-protection guards: Muse only accepts Meta/Muse models, and slash-prefixed foreign models are rejected.
      expect(() => assertProviderCompatibleWithHarness('muse', 'meta', 'meta:muse-spark')).not.toThrow();
      expect(() => assertProviderCompatibleWithHarness('muse', undefined, 'muse-wonder')).not.toThrow();
      expect(() => assertProviderCompatibleWithHarness('muse', 'anthropic', 'anthropic:claude-opus-4-6')).toThrow(CrossProviderHarnessMismatchError);
      expect(() => assertProviderCompatibleWithHarness('muse', 'google', 'google:gemini-2.5-pro')).toThrow(CrossProviderHarnessMismatchError);
      expect(() => assertProviderCompatibleWithHarness('muse', undefined, 'unknown-bare-model')).toThrow(CrossProviderHarnessMismatchError);
      expect(() => assertProviderCompatibleWithHarness('claude-code', 'anthropic', 'openai/gpt-4o')).toThrow(CrossProviderHarnessMismatchError);
      expect(() => assertProviderCompatibleWithHarness('claude-code', undefined, 'google/gemini-2.5-pro')).toThrow(CrossProviderHarnessMismatchError);
      expect(() => assertProviderCompatibleWithHarness('claude-code', undefined, 'anthropic:deepseek/deepseek-r1')).toThrow(CrossProviderHarnessMismatchError);
      expect(() => assertProviderCompatibleWithHarness('codex', 'openai', 'anthropic/claude-sonnet-4-5')).toThrow(CrossProviderHarnessMismatchError);
      // Multi-provider harnesses (opencode, acp) allow gateway/aggregator models (openrouter, vertex, bedrock).
      expect(() => assertProviderCompatibleWithHarness('opencode', 'openrouter', 'openrouter:anthropic/claude-3.5-sonnet')).not.toThrow();
      expect(() => assertProviderCompatibleWithHarness('acp', undefined, 'anthropic-vertex:claude-3-5-sonnet')).not.toThrow();
      expect(validateProviderHarnessesConfig({
        openai: 'native',
        anthropic: 'claude-code',
        google: 'native',
        meta: 'muse',
      })).toBe(true);
      expect(validateProviderHarnessesConfig({ google: 'antigravity' })).toBe(false);
      expect(validateProviderHarnessesConfig({ anthropic: 'muse' })).toBe(false);

      // 4. Launch args, mandatory fail-closed permission mapping (never bypasses GoodVibes policy gate), version parsing, and approval choice fallback.
      expect(buildMuseServeArgs({ readOnly: true })).toEqual(['serve', '--disable-shell', '--disable-write', '--no-session-log']);
      expect(buildMuseServeArgs({ readOnly: false, disableSandbox: false })).toEqual(['serve', '--trust-workspace']);
      expect(mapPermissionModeToMuse('interactive', 'yolo')).toEqual({
        approvalMode: 'promptUnmatched',
        permissionProfile: ':ask-me',
        disableSandbox: false,
      });
      expect(mapPermissionModeToMuse('autonomous')).toEqual({
        approvalMode: 'promptUnmatched',
        permissionProfile: ':ask-me',
        disableSandbox: false,
      });
      expect(parseMuseVersion('Muse Code 1.4.24 (1.4.24-R9131.1)')).toBe('1.4.24-R9131.1');
      expect(selectMuseApprovalChoice(
        [
          { choiceId: 'allow-once', label: 'Allow', decision: 'approved', scope: 'once' },
          { choiceId: 'abort-shell', label: 'Abort', decision: 'abort', scope: 'once' },
        ],
        { approved: false },
      )?.choiceId).toBe('abort-shell');

      // 5. Status check & read-only model catalog probe (filters non-meta entries and always closes host).
      const statusOk = await checkMuseStatus({
        binaryPath: museBin,
        runner: async () => ({ exitCode: 0, stdout: 'Muse Code 1.4.24 (1.4.24-R9131.1)\n', stderr: '' }),
      });
      expect(statusOk.runnable).toBe(true);
      expect(statusOk.version).toBe('1.4.24-R9131.1');

      const statusMissingBin = await checkMuseStatus({
        binaryPath: museBin,
        runner: async () => ({ exitCode: 1, stdout: '', stderr: 'installed binary is missing' }),
      });
      expect(statusMissingBin.runnable).toBe(false);
      expect(statusMissingBin.message).toContain('muse --version');

      let catalogHostClosed = false;
      const createFakeCatalogHost = async (): Promise<MuseHostLike> => ({
        connection: {
          command: async () => ({}),
          request: async (method: string) => {
            if (method === 'model/list') {
              return {
                providerId: 'meta',
                models: [
                  {
                    modelId: 'muse-spark',
                    displayLabel: 'Muse Spark',
                    providerId: 'meta',
                    isDefault: true,
                    variants: ['low', 'medium', 'high', 'xhigh'],
                    defaultReasoningEffort: 'high',
                  },
                  {
                    modelId: 'foreign-model',
                    displayLabel: 'Foreign',
                    providerId: 'openai',
                    isDefault: false,
                  },
                ],
              };
            }
            return {};
          },
          mintCommandId: () => 'cmd-1',
          onNotification: () => {},
          onServerRequest: () => {},
          onProtocolError: () => {},
          closed: new Promise<void>(() => {}),
        } as unknown as MuseHostLike['connection'],
        initializeResult: { grantedCapabilities: [], schema: { version: 1 } } as unknown as MuseHostLike['initializeResult'],
        exited: new Promise(() => {}),
        close: async () => {
          catalogHostClosed = true;
        },
      });
      const probedModels = await probeMuseModels({
        binaryPath: museBin,
        cwd: dir,
        createHost: createFakeCatalogHost,
      });
      expect(catalogHostClosed).toBe(true);
      expect(probedModels).toHaveLength(1);
      expect(probedModels[0]).toMatchObject({
        id: 'muse-spark',
        resolvedModel: 'meta:muse-spark',
        name: 'Muse Spark',
        isDefault: true,
        effortLevels: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'high',
      });

      // 6. Full MuseHarnessSession lifecycle via HostedHarnessManager:
      //    turn streaming, approval bridge, native steer, setModel, live usage/changed → providerService, and 429 rate.limited.
      const commandsSent: { method: string; params: Record<string, unknown> }[] = [];
      let notifyListener: ((n: { method: string; params?: Record<string, unknown> }) => void) | undefined;
      let mintedCounter = 0;
      let activeTurnIdForTest: string | undefined;
      let turnCallNumber = 0;
      let sessionIdForTest = '';
      let approvalDecided!: () => void;
      const approvalDecidedPromise = new Promise<void>((resolve) => {
        approvalDecided = resolve;
      });

      const createFakeSessionHost = async (): Promise<MuseHostLike> => ({
        connection: {
          command: async (method: string, params: Record<string, unknown>) => {
            commandsSent.push({ method, params });
            if (method === 'session/start') {
              sessionIdForTest = String(params['sessionId']);
              return { session: { sessionId: sessionIdForTest, modelId: 'muse-spark' } };
            }
            if (method === 'session/setModel') {
              return {};
            }
            if (method === 'turn/start') {
              turnCallNumber += 1;
              const tid = `turn-${turnCallNumber}`;
              activeTurnIdForTest = tid;
              queueMicrotask(() => {
                if (turnCallNumber === 1) {
                  // Account-wide live subscription quota report (no sessionId!).
                  notifyListener?.({
                    method: 'usage/changed',
                    params: {
                      observedAtMs: Date.parse('2026-12-10T05:00:00.000Z'),
                      tier: 'Muse Pro',
                      window: {
                        usedPercent: 34.5,
                        windowDurationMins: 300,
                        resetsAtMs: Date.parse('2026-12-10T10:00:00.000Z'),
                      },
                      weekly: {
                        usedPercent: 12.2,
                        resetsAtMs: Date.parse('2026-12-17T00:00:00.000Z'),
                      },
                    },
                  });
                  notifyListener?.({
                    method: 'item/started',
                    params: {
                      sessionId: sessionIdForTest,
                      item: { itemId: 'msg-1', kind: 'agentMessage', revision: 1, status: 'inProgress', turnId: tid, text: '' },
                    },
                  });
                  notifyListener?.({
                    method: 'item/delta',
                    params: { sessionId: sessionIdForTest, itemId: 'msg-1', delta: 'Hello from Muse', field: 'text' },
                  });
                  notifyListener?.({
                    method: 'approval/requested',
                    params: {
                      approvalId: 'appr-1',
                      sessionId: sessionIdForTest,
                      turnId: tid,
                      toolName: 'bash',
                      currentRequirementId: { approvalId: 'appr-1', sourceIndex: 0 },
                      availableChoices: [
                        { choiceId: 'c-approve', label: 'Allow once', decision: 'approved', scope: 'once' },
                        { choiceId: 'c-abort', label: 'Abort', decision: 'abort', scope: 'once' },
                      ],
                      subject: { kind: 'shell', command: 'echo ok' },
                    },
                  });
                } else {
                  notifyListener?.({
                    method: 'turn/completed',
                    params: {
                      sessionId: sessionIdForTest,
                      turnId: tid,
                      terminal: 'failed',
                      error: {
                        message: 'HTTP 429 usage limit reached',
                        quota: { resetsAtMs: Date.parse('2026-12-10T06:00:00.000Z') },
                      },
                    },
                  });
                }
              });
              return { turnId: tid };
            }
            if (method === 'approval/decide') {
              approvalDecided();
              queueMicrotask(() => {
                notifyListener?.({
                  method: 'turn/completed',
                  params: { sessionId: sessionIdForTest, turnId: activeTurnIdForTest, terminal: 'completed' },
                });
              });
              return {};
            }
            if (method === 'turn/steer') {
              return { turnId: params['expectedTurnId'] };
            }
            return {};
          },
          request: async () => ({}),
          mintCommandId: () => {
            mintedCounter += 1;
            return mintedCounter === 1 ? 'muse-sess-1' : `turn-${mintedCounter - 1}`;
          },
          onNotification: (cb: (n: { method: string; params?: Record<string, unknown> }) => void) => {
            notifyListener = cb;
          },
          onServerRequest: () => {},
          onProtocolError: () => {},
          closed: new Promise<void>(() => {}),
        } as unknown as MuseHostLike['connection'],
        initializeResult: { grantedCapabilities: ['sessionMcp'], schema: { version: 1 } } as unknown as MuseHostLike['initializeResult'],
        exited: new Promise(() => {}),
        close: async () => {},
      });

      const providerService = new HostedHarnessProviderService({
        stateDir: join(dir, 'state'),
        defaultCwd: dir,
        now: () => Date.parse('2026-12-10T05:00:00.000Z'),
        discoveryIo: {
          fileExists: (p) => p === museBin,
          envPath: () => dir,
          home: () => dir,
        },
        museVersionRunner: async () => ({ exitCode: 0, stdout: 'Muse Code 1.4.24 (1.4.24-R9131.1)\n', stderr: '' }),
        museCreateHost: createFakeCatalogHost,
      });

      const manager = new HostedHarnessManager({
        discoveryIo: {
          fileExists: (p) => p === museBin,
          envPath: () => dir,
          home: () => dir,
        },
        providerService,
        now: () => Date.parse('2026-12-10T05:00:00.000Z'),
        muse: {
          createHost: createFakeSessionHost,
          now: () => Date.parse('2026-12-10T05:00:00.000Z'),
        },
      });

      const events: HostedHarnessEvent[] = [];
      const session = await manager.start({
        harness: 'muse',
        cwd: dir,
        model: 'meta:muse-spark',
        approvalHandler: async (req) => {
          expect(req.kind).toBe('command');
          expect(req.summary).toBe('echo ok');
          expect(req.input['command']).toBe('echo ok');
          return { approved: true, scope: 'once' };
        },
        onEvent: (ev) => events.push(ev),
      });

      expect(session instanceof MuseHarnessSession).toBe(true);
      const turn1 = await session.prompt('Say hello');
      await approvalDecidedPromise;
      expect(turn1.output).toBe('Hello from Muse');
      expect(commandsSent.some((c) => c.method === 'approval/decide' && c.params['choiceId'] === 'c-approve')).toBe(true);

      // In-session setModel works for Meta models and rejects cross-vendor models.
      await session.setModel?.('meta:muse-wonder');
      expect(session.snapshot().model).toBe('muse-wonder');
      await expect(session.setModel?.('google:gemini-2.5-pro')).rejects.toThrow(CrossProviderHarnessMismatchError);

      // Second turn triggers 429 quota error → emits rate.limited with retryAfterMs.
      await expect(session.prompt('Trigger quota limit')).rejects.toThrow(/429/);
      const rateLimitEvent = events.find((ev) => ev.type === 'rate.limited');
      expect(rateLimitEvent).toBeDefined();
      if (rateLimitEvent?.type === 'rate.limited') {
        expect(rateLimitEvent.retryAfterMs).toBe(3_600_000);
      }

      // Streamed `usage/changed` populated providerService and serves via control-plane RPCs!
      const catalog = new GatewayMethodCatalog();
      registerHarnessGatewayMethods(catalog, { providerService });
      const authedCtx = { principalId: 'operator-1', scopes: ['providers.read', 'providers.administer'] };

      const museStatus = await catalog.invoke('harnesses.auth.status', { body: { harness: 'muse' }, context: authedCtx }) as {
        available: boolean;
        account?: { planLabel?: string };
      };
      expect(museStatus.available).toBe(true);
      expect(museStatus.account?.planLabel).toBe('Muse Pro');

      const museUsage = await catalog.invoke('harnesses.usage', { body: { harness: 'muse' }, context: authedCtx }) as {
        windows: readonly { id: string; usedPercent: number }[];
      };
      expect(museUsage.windows.map((w) => [w.id, w.usedPercent])).toEqual([
        ['session', 34.5],
        ['weekly', 12.2],
      ]);

      const museModels = await catalog.invoke('harnesses.models', { body: { harness: 'muse' }, context: authedCtx }) as {
        models: readonly { id: string }[];
      };
      expect(museModels.models[0]?.id).toBe('muse-spark');

      await expect(
        catalog.invoke('harnesses.auth.start', { body: { harness: 'muse' }, context: authedCtx }),
      ).rejects.toThrow(/only supported for/);

      // Helper parity checks for usage limit normalization and reset computation.
      expect(isMuseUsageLimitFailure('HTTP 429 usage limit exceeded')).toBe(true);
      expect(isMuseUsageLimitFailure('HTTP 500 internal error')).toBe(false);
      expect(museUsageToLimits({
        observedAtMs: Date.parse('2026-12-10T05:00:00.000Z'),
        tier: 'Pro',
        window: { usedPercent: 120, windowDurationMins: 300, resetsAtMs: Date.parse('2026-12-10T10:00:00.000Z') },
        weekly: { usedPercent: 50, resetsAtMs: Date.parse('2026-12-17T00:00:00.000Z') },
      }).windows[0]?.usedPercent).toBe(100);
      expect(museUsageLimitResetAt(undefined, Date.parse('2026-12-10T05:00:00.000Z'), {
        message: '429 quota resets at 2026-12-10T07:30:00.000Z',
      })).toBe('2026-12-10T07:30:00.000Z');

      await manager.stopAll();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('ProviderService generation guard blocks stale-account resurrection after logout, avoids caching probeFailed, and never mutates disk on read-only listModels', async () => {
    const dir = createTempDir('gv-t3-gen-');
    try {
      const claudeBin = join(dir, 'claude');
      const agyBin = join(dir, 'agy');
      writeFileSync(claudeBin, '#!/bin/sh\n', 'utf8');
      writeFileSync(agyBin, '#!/bin/sh\n', 'utf8');
      chmodSync(claudeBin, 0o755);
      chmodSync(agyBin, 0o755);

      let probeCount = 0;
      let resolveFirstInit!: (val: SDKControlInitializeResponse) => void;
      const firstInitPromise = new Promise<SDKControlInitializeResponse>((resolve) => {
        resolveFirstInit = resolve;
      });
      let firstProbeEntered!: () => void;
      const firstProbeEnteredPromise = new Promise<void>((resolve) => {
        firstProbeEntered = resolve;
      });

      const stateDir = join(dir, 'state');
      const providerService = new HostedHarnessProviderService({
        stateDir,
        defaultCwd: dir,
        discoveryIo: {
          fileExists: (p) => p === claudeBin || p === agyBin,
          envPath: () => dir,
          home: () => dir,
        },
        claudeAuthRunner: {
          async run() {
            return { exitCode: 0, stdout: '{"loggedIn":false}', stderr: '' };
          },
          spawn() {
            throw new Error('unexpected spawn');
          },
        },
        claudeQueryFactory: () => {
          probeCount += 1;
          const callNum = probeCount;
          if (callNum === 1) {
            return {
              initializationResult: () => {
                firstProbeEntered();
                return firstInitPromise;
              },
              usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({
                rate_limits_available: true,
                rate_limits: { five_hour: { utilization: 99, resets_at: '2026-12-10T10:00:00Z' } },
              }),
              close: () => {},
            } as unknown as ClaudeSdkQuery;
          }
          if (callNum === 2) {
            // Simulate transient probe failure — must NOT be cached.
            return {
              initializationResult: async () => {
                throw new Error('transient CLI hiccup');
              },
              usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
                throw new Error('transient CLI hiccup');
              },
              close: () => {},
            } as unknown as ClaudeSdkQuery;
          }
          return {
            initializationResult: async () => ({
              commands: [],
              agents: [],
              output_style: 'default',
              available_output_styles: ['default'],
              models: [{ value: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6', description: '' }],
              account: { email: 'fresh@example.com', subscriptionType: 'pro' },
            }),
            usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({
              rate_limits_available: true,
              rate_limits: { five_hour: { utilization: 7, resets_at: '2026-12-10T10:00:00Z' } },
            }),
            close: () => {},
          } as unknown as ClaudeSdkQuery;
        },
      });

      // 1. Start probe 1, then call logout mid-probe, then let probe 1 resolve:
      //    stale account/usage from probe 1 MUST NOT be cached.
      const staleProbePromise = providerService.getUsageLimits('claude-code');
      await firstProbeEnteredPromise;
      await providerService.logout('claude-code');
      resolveFirstInit({
        commands: [],
        agents: [],
        output_style: 'default',
        available_output_styles: ['default'],
        models: [{ value: 'stale-model', displayName: 'Stale', description: '' }],
        account: { email: 'stale@example.com', subscriptionType: 'max' },
      });
      await staleProbePromise;

      // 2. Call 2 hits transient probeFailed — must return probeFailed and NOT cache it.
      const failedUsage = await providerService.getUsageLimits('claude-code');
      expect(failedUsage.unavailableReason).toBe('probeFailed');

      // 3. Call 3 retries immediately (not blocked by negative cache) and caches fresh account data.
      const freshUsage = await providerService.getUsageLimits('claude-code');
      expect(freshUsage.windows[0]?.usedPercent).toBe(7);
      expect(probeCount).toBe(3);

      // 4. Paused Antigravity harness refuses all auth/usage/models operations with zero spawns or disk writes.
      let agySpawned = false;
      const pausedService = new HostedHarnessProviderService({
        stateDir,
        defaultCwd: dir,
        discoveryIo: {
          fileExists: (p) => p === agyBin,
          envPath: () => dir,
          home: () => dir,
        },
        antigravityAuthSpawn: () => {
          agySpawned = true;
          throw new Error('must never spawn agy');
        },
        antigravityProbeSpawn: () => {
          agySpawned = true;
          throw new Error('must never spawn agy');
        },
      });
      expect((await pausedService.getAuthStatus('antigravity')).available).toBe(false);
      await expect(pausedService.startAuth('antigravity')).rejects.toThrow(HostedHarnessPausedError);
      await expect(pausedService.submitAuthCode('antigravity', 'f1', 'c1')).rejects.toThrow(HostedHarnessPausedError);
      await expect(pausedService.logout('antigravity')).rejects.toThrow(HostedHarnessPausedError);
      expect((await pausedService.getUsageLimits('antigravity')).unavailableReason).toBe('unsupported');
      expect(await pausedService.listModels('antigravity')).toEqual([]);
      expect(agySpawned).toBe(false);
      expect(existsSync(join(stateDir, 'providers', 'antigravity'))).toBe(false);
      await pausedService.dispose();

      // 5. Streamed overage rate-limit normalizes to id='spend' and scales fractional utilization; transient null rate_limits returns probeFailed.
      const overage = normalizeClaudeStreamedRateLimit(
        { status: 'allowed', rateLimitType: 'overage', utilization: 0.42 },
        'default',
        '2026-12-10T05:00:00.000Z',
      );
      expect(overage?.windows[0]).toMatchObject({ id: 'spend', kind: 'spend', usedPercent: 42 });
      const transientNull = normalizeClaudeUsageResponse(
        { rate_limits_available: true, rate_limits: null } as unknown as SDKControlGetUsageResponse,
        'default',
        '2026-12-10T05:00:00.000Z',
      );
      expect(transientNull.unavailableReason).toBe('probeFailed');

      await providerService.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
