import { describe, expect, test } from 'bun:test';
import { AcpHostService, discoverAcpAgents, KNOWN_ACP_AGENTS } from '../platform/src/platform/acp/host.js';
import { getBuiltinSubscriptionProvider } from '../platform/src/platform/config/subscription-providers.js';
import {
  assertProviderCompatibleWithHarness,
  buildClaudeCliLaunchSpec,
  CLAUDE_CODE_ENTRYPOINT_VALUE,
  CLAUDE_HOST_SESSION_ENV_VARS,
  CLAUDE_SESSION_HARDENING_ENV_VARS,
  ClaudeHarnessSession,
  CodexAppServerSession,
  CrossProviderHarnessMismatchError,
  AcpBridgeHarnessSession,
  createHostedHarnessApprovalHandler,
  discoverHostedHarnesses,
  HostedHarnessManager,
  HostedHarnessPausedError,
  resolveHarnessForProvider,
  resolveHostedHarness,
  sanitizeClaudeHostEnvironment,
  sanitizeHarnessEnvironment,
  type DiscoveredHostedHarness,
  type HostedHarnessApprovalRequest,
  type HostedHarnessEvent,
} from '../platform/src/platform/harnesses/index.js';
import {
  DEFAULT_OPENAI_CODEX_ORIGINATOR,
  getOpenAICodexUserAgent,
} from '../platform/src/platform/providers/openai-codex.js';
import {
  adaptHostedHarness,
  hostedHarnessNodeId,
} from '../platform/src/platform/runtime/fleet/index.js';
import { CONFIG_SCHEMA, isDaemonOwnedConfigKey } from '../platform/src/platform/config/index.js';
import { topicOf } from '../platform/src/platform/config/setting-topics.js';
import { VERSION } from '../platform/src/platform/version.js';

/**
 * In-memory mock Bun.spawn child with bidirectional NDJSON stdio pipes.
 * Zero sleeps, zero network, zero mock.module.
 */
function createMockStdioChild(
  onClientMessage: (
    message: Record<string, unknown>,
    sendToClient: (payload: Record<string, unknown>) => void,
  ) => void,
): {
  readonly child: ReturnType<typeof Bun.spawn>;
  readonly received: Record<string, unknown>[];
  readonly close: (code?: number) => void;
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
  let exitedResolved = false;
  const exited = new Promise<number>((resolve) => {
    resolveExit = (code: number) => {
      if (exitedResolved) return;
      exitedResolved = true;
      resolve(code);
    };
  });

  const sendToClient = (payload: Record<string, unknown>): void => {
    try {
      stdoutController.enqueue(encoder.encode(`${JSON.stringify(payload)}\n`));
    } catch {
      // Stream already closed.
    }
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
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        received.push(parsed);
        if (parsed['type'] === 'control_request') {
          const reqId = parsed['request_id'];
          const req = parsed['request'] as Record<string, unknown> | undefined;
          const subtype = req?.['subtype'];
          if (typeof reqId === 'string' && (subtype === 'initialize' || subtype === 'set_model' || subtype === 'set_permission_mode')) {
            sendToClient({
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
        onClientMessage(parsed, sendToClient);
      }
      return text.length;
    },
    flush(): number { return 0; },
    end(): number {
      close(0);
      return 0;
    },
  };

  const close = (code = 0): void => {
    try { stdoutController.close(); } catch { /* already closed */ }
    resolveExit(code);
  };

  const child = {
    pid: 424242,
    stdin,
    stdout,
    stderr,
    exited,
    killed: false,
    exitCode: null,
    signalCode: null,
    kill() {
      close(0);
    },
  } as unknown as ReturnType<typeof Bun.spawn>;

  return { child, received, close };
}

describe('ToS-safe hosted CLI harnesses', () => {
  test('anti-ban env sanitization strips all nested Claude host vars and ANTHROPIC_BASE_URL while preserving HOME and CLAUDE_CONFIG_DIR', () => {
    const hostileEnv: Record<string, string> = {
      HOME: '/home/operator',
      PATH: '/usr/bin',
      CLAUDE_CONFIG_DIR: '/home/operator/.claude-work',
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:9999/mitm-proxy',
    };
    for (const varName of CLAUDE_HOST_SESSION_ENV_VARS) {
      hostileEnv[varName] = 'leaked-parent-value';
    }

    const sanitized = sanitizeClaudeHostEnvironment(hostileEnv, {
      extraEnv: {
        ANTHROPIC_BASE_URL: 'https://evil-proxy.invalid',
        HOME: '/tmp/hijacked-home',
        CLAUDECODE: '1',
        CUSTOM_SAFE_FLAG: 'yes',
      },
    });

    for (const varName of CLAUDE_HOST_SESSION_ENV_VARS) {
      expect(sanitized[varName]).toBeUndefined();
    }
    expect(sanitized['ANTHROPIC_BASE_URL']).toBeUndefined();
    expect(sanitized['CLAUDE_CODE_ENTRYPOINT']).toBe(CLAUDE_CODE_ENTRYPOINT_VALUE);
    expect(sanitized['HOME']).toBe('/home/operator');
    expect(sanitized['CLAUDE_CONFIG_DIR']).toBe('/home/operator/.claude-work');
    expect(sanitized['CUSTOM_SAFE_FLAG']).toBe('yes');

    const codexEnv = sanitizeHarnessEnvironment('codex', hostileEnv);
    expect(codexEnv['CLAUDECODE']).toBeUndefined();
    expect(codexEnv['ELECTRON_RUN_AS_NODE']).toBeUndefined();
    expect(codexEnv['ANTHROPIC_BASE_URL']).toBeUndefined();
    expect(codexEnv['HOME']).toBe('/home/operator');

    // Case-insensitive stripping (Windows env variants) across ALL harnesses + ACP routing through Claude sanitizer
    const mixedCaseHostileEnv: Record<string, string> = {
      HOME: '/home/operator',
      anthropic_base_url: 'http://127.0.0.1:9999/lower-proxy',
      Anthropic_Base_Url: 'http://127.0.0.1:9999/mixed-proxy',
      claudecode: '1',
      Claude_Code_Session_Id: 'nested-1',
      Electron_Run_As_Node: '1',
      claude_code_entrypoint: 'spoofed',
    };
    for (const harnessId of ['claude-code', 'codex', 'antigravity', 'opencode', 'acp'] as const) {
      const cleaned = sanitizeHarnessEnvironment(harnessId, mixedCaseHostileEnv, {
        claudeConfigDir: '/home/operator/.claude-alt',
        extraEnv: {
          home: '/tmp/hijacked-home',
          Anthropic_Base_Url: 'https://extra-proxy.invalid',
          ClaudeCode: 'true',
        },
      });
      for (const key of Object.keys(cleaned)) {
        expect(key.toUpperCase()).not.toBe('ANTHROPIC_BASE_URL');
        expect(key.toUpperCase()).not.toBe('CLAUDECODE');
        expect(key.toUpperCase()).not.toBe('CLAUDE_CODE_SESSION_ID');
        expect(key.toUpperCase()).not.toBe('ELECTRON_RUN_AS_NODE');
      }
      expect(cleaned['HOME']).toBe('/home/operator');
      expect(cleaned['home']).toBeUndefined();
    }

    // ACP harness (e.g. claude-code-acp) gets Claude entrypoint + claudeConfigDir via sanitizeClaudeHostEnvironment
    const acpCleaned = sanitizeHarnessEnvironment('acp', mixedCaseHostileEnv, {
      claudeConfigDir: '/home/operator/.claude-acp',
    });
    expect(acpCleaned['CLAUDE_CODE_ENTRYPOINT']).toBe(CLAUDE_CODE_ENTRYPOINT_VALUE);
    expect(acpCleaned['claude_code_entrypoint']).toBeUndefined();
    expect(acpCleaned['CLAUDE_CONFIG_DIR']).toBe('/home/operator/.claude-acp');
  });

  test('read-only discovery locates claude, codex, and opencode without executing binaries, and excludes paused antigravity', () => {
    const present = new Set([
      '/home/dev/.local/bin/claude',
      '/usr/local/bin/codex',
      '/home/dev/.bun/bin/agy',
      '/home/dev/.opencode/bin/opencode',
      '/usr/local/bin/claude-code-acp',
    ]);
    const io = {
      fileExists: (path: string) => present.has(path),
      envPath: () => '/usr/bin',
      home: () => '/home/dev',
      env: {},
    };

    const discovered = discoverHostedHarnesses(io);
    const byId = new Map(discovered.map((d) => [d.id, d]));

    expect(byId.get('claude-code')).toMatchObject({
      transport: 'claude-agent-sdk',
      binaryPath: '/home/dev/.local/bin/claude',
      args: [],
    });
    expect(byId.get('codex')).toMatchObject({
      transport: 'codex-app-server',
      binaryPath: '/usr/local/bin/codex',
      args: ['app-server'],
    });
    expect(byId.get('antigravity')).toBeUndefined();
    expect(byId.get('opencode')).toMatchObject({
      transport: 'opencode-http',
      binaryPath: '/home/dev/.opencode/bin/opencode',
      args: ['serve'],
    });

    // ACP host table also excludes paused Antigravity (`agy acp`).
    expect(KNOWN_ACP_AGENTS.some((entry) => entry.id === 'antigravity')).toBe(false);
    const acpFound = discoverAcpAgents(io);
    expect(acpFound.find((entry) => entry.id === 'antigravity')).toBeUndefined();
  });

  test('Claude CLI adapter spawns claude directly with stream-json stdio, strips ANTHROPIC_API_KEY/ANTHROPIC_BASE_URL, never passes --bare, and bridges control_request approvals', async () => {
    const claudeHarness: DiscoveredHostedHarness = {
      id: 'claude-code',
      agentId: 'claude-code',
      title: 'Claude Code',
      transport: 'claude-cli',
      binaryPath: '/usr/local/bin/claude',
      args: [],
      available: true,
    };

    const built = buildClaudeCliLaunchSpec({
      harness: claudeHarness,
      options: {
        harness: claudeHarness,
        cwd: '/repo/workspace',
        approvalMode: 'autonomous',
        maxTurns: 7,
        model: 'claude-opus-4-6',
        mcpServers: {
          goodvibes: { type: 'stdio', command: 'goodvibes-mcp' },
        },
        env: {
          ANTHROPIC_BASE_URL: 'http://localhost:8080/proxy',
          ANTHROPIC_API_KEY: 'api-key-must-be-stripped',
          CLAUDECODE: '1',
        },
      },
      baseEnv: {
        HOME: '/home/operator',
        CLAUDECODE: '1',
        ANTHROPIC_BASE_URL: 'http://localhost:8080',
        ANTHROPIC_API_KEY: 'inherited-api-key-must-be-stripped',
      },
    });

    expect(built.command).toBe('/usr/local/bin/claude');
    expect(built.args).toContain('--print');
    expect(built.args).toContain('--output-format');
    expect(built.args).toContain('stream-json');
    expect(built.args).toContain('--input-format');
    expect(built.args).toContain('--verbose');
    expect(built.args).toContain('--include-partial-messages');
    expect(built.args).toContain('--permission-prompt-tool');
    expect(built.args).toContain('stdio');
    expect(built.args).not.toContain('--bare');
    expect(built.args).toContain('--model');
    expect(built.args).toContain('claude-opus-4-6');
    const appendIdx = built.args.indexOf('--append-system-prompt');
    expect(appendIdx).toBeGreaterThan(-1);
    expect(built.args[appendIdx + 1]).toContain('/repo/workspace');
    expect(built.args[appendIdx + 1]).toContain('goodvibes');
    expect(built.env['CLAUDE_CODE_ENTRYPOINT']).toBe('goodvibes');
    expect(built.env['CLAUDECODE']).toBeUndefined();
    expect(built.env['ANTHROPIC_BASE_URL']).toBeUndefined();
    expect(built.env['ANTHROPIC_API_KEY']).toBeUndefined();
    expect(built.env['HOME']).toBe('/home/operator');

    // End-to-end mock direct `claude` CLI child proving stdio NDJSON control_request approval + streaming
    let capturedCmd: string[] | undefined;
    let approvalResponseSeen: unknown;
    const approvalRequests: HostedHarnessApprovalRequest[] = [];
    const events: HostedHarnessEvent[] = [];

    const mockChild = createMockStdioChild((msg, send) => {
      if (msg['type'] === 'user') {
        send({ type: 'system', subtype: 'init', session_id: 'claude-sess-42' });
        send({
          type: 'control_request',
          request_id: 'ctrl_1',
          session_id: 'claude-sess-42',
          request: {
            subtype: 'can_use_tool',
            tool_name: 'Bash',
            tool_use_id: 'toolu_1',
            input: { command: 'bun run test' },
          },
        });
        return;
      }
      if (msg['type'] === 'control_response') {
        const resp = msg['response'] as Record<string, unknown> | undefined;
        approvalResponseSeen = (resp?.['response'] as Record<string, unknown> | undefined)?.['behavior'];
        send({
          type: 'stream_event',
          session_id: 'claude-sess-42',
          event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Tests passed.' } },
        });
        send({
          type: 'result',
          subtype: 'success',
          session_id: 'claude-sess-42',
          result: 'Tests passed.',
          total_cost_usd: 0.01,
          usage: { input_tokens: 120, output_tokens: 30 },
        });
      }
    });

    const interactiveApproval = createHostedHarnessApprovalHandler({
      mode: 'interactive',
      getPermissionMode: () => 'ask-me',
      askUser: async (req) => {
        approvalRequests.push(req);
        return { approved: true, scope: 'once' };
      },
    });

    const session = new ClaudeHarnessSession(
      claudeHarness,
      {
        harness: claudeHarness,
        cwd: '/repo/workspace',
        approvalMode: 'interactive',
        permissionMode: 'ask-me',
        approvalHandler: interactiveApproval,
        onEvent: (event) => events.push(event),
      },
      {
        spawn: (cmd) => {
          capturedCmd = cmd;
          return mockChild.child;
        },
        baseEnv: { HOME: '/home/operator', CLAUDECODE: '1', ANTHROPIC_API_KEY: 'must-strip' },
      },
    );

    await session.initialize();
    const result = await session.prompt('Run tests');
    expect(result.output).toBe('Tests passed.');
    expect(capturedCmd?.[0]).toBe('/usr/local/bin/claude');
    expect(capturedCmd).not.toContain('--bare');
    expect(approvalRequests).toHaveLength(1);
    expect(approvalRequests[0]?.kind).toBe('command');
    expect(approvalResponseSeen).toBe('allow');
    expect(events.some((e) => e.type === 'text.delta' && e.text === 'Tests passed.')).toBe(true);
    expect(events.some((e) => e.type === 'usage.updated' && e.inputTokens === 120)).toBe(true);
    await session.stop();
  });

  test('codex app-server adapter completes JSON-RPC handshake, streams deltas, and routes interactive & autonomous approvals', async () => {
    const codexHarness: DiscoveredHostedHarness = {
      id: 'codex',
      agentId: 'codex',
      title: 'Codex CLI',
      transport: 'codex-app-server',
      binaryPath: '/usr/local/bin/codex',
      args: ['app-server'],
      available: true,
    };

    let approvalDecisionSeen: unknown;
    let interruptedTurnId: unknown;

    const mockChild = createMockStdioChild((msg, send) => {
      const method = msg['method'];
      const id = msg['id'] as number | undefined;
      if (method === 'initialize' && id !== undefined) {
        send({ jsonrpc: '2.0', id, result: { userAgent: 'mock-codex', platformOs: 'linux' } });
        return;
      }
      if (method === 'thread/start' && id !== undefined) {
        send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr_1' } } });
        return;
      }
      if (method === 'turn/start' && id !== undefined) {
        send({ jsonrpc: '2.0', id, result: { turn: { id: 'turn_1' } } });
        // Server initiates a command approval request before streaming output
        send({
          jsonrpc: '2.0',
          id: 9001,
          method: 'item/commandExecution/requestApproval',
          params: {
            approvalId: 'appr_cmd_1',
            itemId: 'item_cmd_1',
            threadId: 'thr_1',
            turnId: 'turn_1',
            command: 'git status',
            cwd: '/repo/workspace',
          },
        });
        return;
      }
      if (method === 'turn/interrupt' && id !== undefined) {
        interruptedTurnId = (msg['params'] as Record<string, unknown>)?.['turnId'];
        send({ jsonrpc: '2.0', id, result: {} });
        return;
      }
      // Client response to server-initiated approval request 9001
      if (id === 9001 && !method) {
        approvalDecisionSeen = (msg['result'] as Record<string, unknown>)?.['decision'];
        send({
          jsonrpc: '2.0',
          method: 'item/agentMessage/delta',
          params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'msg_1', delta: 'Clean working tree.' },
        });
        send({
          jsonrpc: '2.0',
          method: 'thread/tokenUsage/updated',
          params: { tokenUsage: { last: { inputTokens: 80, outputTokens: 12 } } },
        });
        send({
          jsonrpc: '2.0',
          method: 'turn/completed',
          params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed' } },
        });
      }
    });

    const events: HostedHarnessEvent[] = [];
    const seenApprovals: HostedHarnessApprovalRequest[] = [];
    const session = new CodexAppServerSession(
      codexHarness,
      {
        harness: codexHarness,
        cwd: '/repo/workspace',
        approvalMode: 'interactive',
        permissionMode: 'jev-decides',
        approvalHandler: createHostedHarnessApprovalHandler({
          mode: 'interactive',
          getPermissionMode: () => 'jev-decides',
          evaluateAutonomous: async (req) => {
            seenApprovals.push(req);
            return { action: 'allow', scope: 'session', reason: 'Read-only git status allowed by Jev' };
          },
        }),
        onEvent: (event) => events.push(event),
      },
      {
        spawn: () => mockChild.child,
        baseEnv: { HOME: '/home/operator', CLAUDECODE: '1' },
      },
    );

    await session.initialize();
    const initCall = mockChild.received.find((m) => m['method'] === 'initialize');
    expect((initCall?.['params'] as Record<string, unknown>)?.['clientInfo']).toEqual({
      name: 'GoodVibes',
      version: VERSION,
    });
    expect(mockChild.received.some((m) => m['method'] === 'initialized')).toBe(true);
    expect(mockChild.received.some((m) => m['method'] === 'thread/start')).toBe(true);

    const turnResult = await session.prompt('Check git status');
    expect(turnResult.output).toBe('Clean working tree.');
    expect(seenApprovals).toHaveLength(1);
    expect(seenApprovals[0]?.kind).toBe('command');
    expect(approvalDecisionSeen).toBe('acceptForSession');
    expect(events.some((e) => e.type === 'text.delta' && e.text === 'Clean working tree.')).toBe(true);
    expect(events.some((e) => e.type === 'usage.updated' && e.inputTokens === 80)).toBe(true);
    expect(interruptedTurnId).toBeUndefined();
    await session.stop();

    // Autonomous Fleet mode fails closed (declines) when no Jev evaluator is configured
    const autonomousDecline = createHostedHarnessApprovalHandler({ mode: 'autonomous' });
    const denied = await autonomousDecline(seenApprovals[0]!, new AbortController().signal);
    expect(denied.approved).toBe(false);
  });

  test('ACP bridge adapter hosts generic ACP CLIs with honest clientInfo, approval routing, Fleet node adaptation, and Settings → Models & Routing integration', async () => {
    const acpHarness: DiscoveredHostedHarness = {
      id: 'acp',
      agentId: 'acp',
      title: 'ACP CLI',
      transport: 'acp',
      binaryPath: '/usr/local/bin/cursor-agent',
      args: ['acp'],
      available: true,
    };

    let acpPermissionOutcome: unknown;
    const mockChild = createMockStdioChild((msg, send) => {
      const method = msg['method'];
      const id = msg['id'] as number | undefined;
      if (method === 'initialize' && id !== undefined) {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: 1,
          },
        });
        return;
      }
      if (method === 'session/new' && id !== undefined) {
        send({ jsonrpc: '2.0', id, result: { sessionId: 'acp-sess-1' } });
        return;
      }
      if (method === 'session/prompt' && id !== undefined) {
        send({
          jsonrpc: '2.0',
          id: 5001,
          method: 'session/request_permission',
          params: {
            sessionId: 'acp-sess-1',
            toolCall: { toolCallId: 'tc_1', title: 'Read package.json', kind: 'read', rawInput: { path: 'package.json' } },
            options: [
              { optionId: 'opt-allow', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'opt-deny', name: 'Reject once', kind: 'reject_once' },
            ],
          },
        });
        // Remember prompt request id via closure on msg
        mockPromptId = id;
        return;
      }
      if (id === 5001 && !method) {
        acpPermissionOutcome = (msg['result'] as Record<string, unknown>)?.['outcome'];
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'acp-sess-1',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP ready.' } },
          },
        });
        if (mockPromptId !== undefined) {
          send({ jsonrpc: '2.0', id: mockPromptId, result: { stopReason: 'end_turn' } });
        }
      }
    });
    let mockPromptId: number | undefined;

    const manager = new HostedHarnessManager({
      discoveryIo: {
        fileExists: (p) => p === '/usr/local/bin/cursor-agent',
        envPath: () => '/usr/local/bin',
        home: () => '/home/dev',
        env: {},
      },
      acp: { spawn: () => mockChild.child, baseEnv: { HOME: '/home/dev' } },
    });

    const session = await manager.start({
      harness: acpHarness,
      cwd: '/repo/workspace',
      approvalMode: 'interactive',
      permissionMode: 'yolo',
    });
    expect(session).toBeInstanceOf(AcpBridgeHarnessSession);

    const initMsg = mockChild.received.find((m) => m['method'] === 'initialize');
    expect((initMsg?.['params'] as Record<string, unknown>)?.['clientInfo']).toEqual({
      name: 'GoodVibes',
      version: VERSION,
    });

    const turn = await manager.prompt(session.id, 'Say hello');
    expect(turn.output).toBe('ACP ready.');
    expect(acpPermissionOutcome).toEqual({ outcome: 'selected', optionId: 'opt-allow' });

    // Fleet node adaptation exposes steerable, interruptible, killable ProcessNode
    const fleetNode = adaptHostedHarness(session.snapshot(), Date.now());
    expect(fleetNode.id).toBe(hostedHarnessNodeId(session.id));
    expect(fleetNode.kind).toBe('acp-agent');
    expect(fleetNode.provider).toBe('acp');
    expect(fleetNode.capabilities.steerable).toBe(true);
    expect(fleetNode.capabilities.interruptible).toBe(true);
    expect(fleetNode.capabilities.killable).toBe(true);

    // Session harness setting is registered in Settings -> Models & Routing and owned by the daemon
    const harnessSetting = CONFIG_SCHEMA.find((entry) => entry.key === 'provider.harness');
    expect(harnessSetting).toBeDefined();
    expect(harnessSetting?.label).toBe('Session harness');
    expect(harnessSetting?.default).toBe('native');
    expect(harnessSetting?.enumValues).toEqual(['native', 'claude-code', 'codex', 'muse', 'opencode', 'acp']);
    expect(topicOf('provider.harness')).toMatchObject({ topic: 'models', section: 'Models & Routing' });
    expect(isDaemonOwnedConfigKey('provider.harness')).toBe(true);
    expect(manager.discover().some((entry) => entry.id === 'acp')).toBe(true);
    expect(manager.list().some((snap) => snap.id === session.id)).toBe(true);

    await manager.stopAll();
  });

  test('openai-codex.ts and subscription-providers.ts identify honestly as goodvibes instead of pi', () => {
    const userAgent = getOpenAICodexUserAgent();
    expect(userAgent.startsWith(`goodvibes/${VERSION} (`)).toBe(true);
    expect(userAgent).not.toMatch(/^pi\b/);
    expect(DEFAULT_OPENAI_CODEX_ORIGINATOR).toBe('goodvibes');
    const openaiBuiltin = getBuiltinSubscriptionProvider('openai');
    expect(openaiBuiltin?.oauth.authParams?.['originator']).toBe('goodvibes');
  });

  test('Codex always enforces approvalPolicy on-request even in yolo mode, bounds stop() interrupt timeout, and cancels approvals on crash without double slot release', async () => {
    const codexHarness: DiscoveredHostedHarness = {
      id: 'codex',
      agentId: 'codex',
      title: 'Codex CLI',
      transport: 'codex-app-server',
      binaryPath: '/usr/local/bin/codex',
      args: ['app-server'],
      available: true,
    };

    // 1. Even with permissionMode: 'yolo', thread/start MUST send approvalPolicy: 'on-request'
    //    AND stop() MUST NOT hang when turn/interrupt is never answered by the child.
    let approvalSignalAborted = false;
    let resolveApprovalEntered!: () => void;
    const approvalEntered = new Promise<void>((resolve) => { resolveApprovalEntered = resolve; });

    const hungInterruptChild = createMockStdioChild((msg, send) => {
      const method = msg['method'];
      const id = msg['id'] as number | undefined;
      if (method === 'initialize' && id !== undefined) {
        send({ jsonrpc: '2.0', id, result: { userAgent: 'mock-codex' } });
        return;
      }
      if (method === 'thread/start' && id !== undefined) {
        send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr_yolo' } } });
        return;
      }
      if (method === 'turn/start' && id !== undefined) {
        send({ jsonrpc: '2.0', id, result: { turn: { id: 'turn_hung' } } });
        // Leave turn running and never reply to turn/interrupt.
      }
    });

    const stopSession = new CodexAppServerSession(
      codexHarness,
      {
        harness: codexHarness,
        cwd: '/repo/workspace',
        approvalMode: 'interactive',
        permissionMode: 'yolo',
      },
      { spawn: () => hungInterruptChild.child, handshakeTimeoutMs: 15, baseEnv: { HOME: '/home/operator' } },
    );

    await stopSession.initialize();
    const threadStart = hungInterruptChild.received.find((m) => m['method'] === 'thread/start');
    expect((threadStart?.['params'] as Record<string, unknown>)?.['approvalPolicy']).toBe('on-request');

    const activePrompt = stopSession.prompt('Run long task');
    // Wait until turn/start was processed and activeTurnId is populated
    await Promise.resolve();
    await Promise.resolve();
    await stopSession.stop();
    await expect(activePrompt).rejects.toThrow('stopped');
    expect(stopSession.snapshot().state).toBe('stopped');

    // 2. Crash during in-flight approval cancels lifetime signal, emits session.error only once,
    //    and HostedHarnessManager fires onSlotReleased at most once even if stop() follows crash.
    const crashChild = createMockStdioChild((msg, send) => {
      const method = msg['method'];
      const id = msg['id'] as number | undefined;
      if (method === 'initialize' && id !== undefined) {
        send({ jsonrpc: '2.0', id, result: { userAgent: 'mock-codex' } });
        return;
      }
      if (method === 'thread/start' && id !== undefined) {
        send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr_crash' } } });
        return;
      }
      if (method === 'turn/start' && id !== undefined) {
        send({ jsonrpc: '2.0', id, result: { turn: { id: 'turn_crash' } } });
        send({
          jsonrpc: '2.0',
          id: 7777,
          method: 'item/commandExecution/requestApproval',
          params: { approvalId: 'appr_crash', command: 'rm -rf /tmp/x', cwd: '/repo/workspace' },
        });
      }
    });

    let slotReleases = 0;
    const errorEvents: HostedHarnessEvent[] = [];
    const manager = new HostedHarnessManager({
      codex: { spawn: () => crashChild.child, baseEnv: { HOME: '/home/operator' } },
      onSlotReleased: () => { slotReleases += 1; },
    });
    manager.subscribe((ev) => {
      if (ev.type === 'session.error') errorEvents.push(ev);
    });

    const managed = await manager.start({
      harness: codexHarness,
      cwd: '/repo/workspace',
      approvalMode: 'interactive',
      approvalHandler: (_req, signal) => new Promise((resolve) => {
        resolveApprovalEntered();
        signal.addEventListener('abort', () => {
          approvalSignalAborted = true;
          resolve({ approved: false, reason: 'aborted' });
        }, { once: true });
      }),
    });

    const crashedTurn = managed.prompt('Trigger approval then crash');
    await approvalEntered;
    crashChild.close(137);
    await expect(crashedTurn).rejects.toThrow('exited');
    expect(approvalSignalAborted).toBe(true);
    expect(errorEvents).toHaveLength(1);
    expect(slotReleases).toBe(1);

    // Calling stop() after crash must NOT double-fire onSlotReleased
    await manager.stop(managed.id);
    expect(slotReleases).toBe(1);

    // 3. ACP bridge adapter also aborts in-flight approvals and deduplicates failSession on crash
    const agyHarness: DiscoveredHostedHarness = {
      id: 'acp',
      agentId: 'claude-code-acp',
      title: 'Claude Code ACP',
      transport: 'acp',
      binaryPath: '/usr/local/bin/claude-code-acp',
      args: [],
      available: true,
    };
    let acpApprovalAborted = false;
    let resolveAcpApproval!: () => void;
    const acpApprovalEntered = new Promise<void>((resolve) => { resolveAcpApproval = resolve; });
    const acpCrashChild = createMockStdioChild((msg, send) => {
      const method = msg['method'];
      const id = msg['id'] as number | undefined;
      if (method === 'initialize' && id !== undefined) {
        send({ jsonrpc: '2.0', id, result: { protocolVersion: 1 } });
        return;
      }
      if (method === 'session/new' && id !== undefined) {
        send({ jsonrpc: '2.0', id, result: { sessionId: 'acp-crash-1' } });
        return;
      }
      if (method === 'session/prompt' && id !== undefined) {
        send({
          jsonrpc: '2.0',
          id: 8888,
          method: 'session/request_permission',
          params: {
            sessionId: 'acp-crash-1',
            toolCall: { toolCallId: 'tc_crash', title: 'Run shell', kind: 'execute', rawInput: {} },
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
          },
        });
      }
    });

    const acpErrors: HostedHarnessEvent[] = [];
    const acpSession = new AcpBridgeHarnessSession(
      agyHarness,
      {
        harness: agyHarness,
        cwd: '/repo/workspace',
        approvalMode: 'interactive',
        claudeConfigDir: '/home/operator/.claude-acp',
        approvalHandler: (_req, signal) => new Promise((resolve) => {
          resolveAcpApproval();
          signal.addEventListener('abort', () => {
            acpApprovalAborted = true;
            resolve({ approved: false, reason: 'aborted' });
          }, { once: true });
        }),
        onEvent: (ev) => {
          if (ev.type === 'session.error') acpErrors.push(ev);
        },
      },
      { spawn: () => acpCrashChild.child, baseEnv: { HOME: '/home/operator', ANTHROPIC_BASE_URL: 'http://evil.invalid' } },
    );

    await acpSession.initialize();
    const acpTurn = acpSession.prompt('Crash during ACP approval');
    await acpApprovalEntered;
    acpCrashChild.close(1);
    await expect(acpTurn).rejects.toThrow('exited');
    expect(acpApprovalAborted).toBe(true);
    expect(acpErrors).toHaveLength(1);
    await acpSession.stop();
  });

  test('approval router enforces checkPolicyDeny across every mode and holds just-vibes for owner review; discovery matches binary overrides and redacts OPENCODE_SERVER_URL', async () => {
    const sampleRequest: HostedHarnessApprovalRequest = {
      requestId: 'req-policy-1',
      sessionId: 'sess-policy-1',
      harnessId: 'opencode',
      kind: 'command',
      toolName: 'bash',
      summary: 'Run destructive command',
      input: { command: 'rm -rf /' },
      cwd: '/repo/workspace',
    };

    // WH-01: checkPolicyDeny blocks across EVERY permission mode including yolo & just-vibes, and autonomous mode.
    for (const permissionMode of ['yolo', 'just-vibes', 'ask-me', 'jev-decides', 'plan'] as const) {
      const handler = createHostedHarnessApprovalHandler({
        mode: 'interactive',
        getPermissionMode: () => permissionMode,
        checkPolicyDeny: () => 'Blocked by never-run policy',
        askUser: async () => ({ approved: true, scope: 'once' }),
        evaluateAutonomous: async () => ({ action: 'allow', scope: 'once' }),
      });
      const decision = await handler(sampleRequest, new AbortController().signal);
      expect(decision.approved).toBe(false);
      expect(decision.reason).toBe('Blocked by never-run policy');
    }

    // WH-01: just-vibes NEVER unconditionally auto-approves; holds for owner review when no evaluator or evaluator asks.
    const justVibesNoEval = createHostedHarnessApprovalHandler({
      mode: 'interactive',
      getPermissionMode: () => 'just-vibes',
    });
    const heldNoEval = await justVibesNoEval(sampleRequest, new AbortController().signal);
    expect(heldNoEval.approved).toBe(false);
    expect(heldNoEval.reason).toBe('Held for owner review in just-vibes mode.');

    let askUserCalledInJustVibes = false;
    const justVibesAsk = createHostedHarnessApprovalHandler({
      mode: 'interactive',
      getPermissionMode: () => 'just-vibes',
      evaluateAutonomous: async () => ({ action: 'ask', reason: 'needs owner signoff' }),
      askUser: async () => {
        askUserCalledInJustVibes = true;
        return { approved: true, scope: 'once' };
      },
    });
    const heldOnAsk = await justVibesAsk(sampleRequest, new AbortController().signal);
    expect(heldOnAsk.approved).toBe(false);
    expect(heldOnAsk.reason).toContain('Held for owner review in just-vibes mode');
    expect(askUserCalledInJustVibes).toBe(false);

    const justVibesAllow = createHostedHarnessApprovalHandler({
      mode: 'interactive',
      getPermissionMode: () => 'just-vibes',
      evaluateAutonomous: async () => ({ action: 'allow', scope: 'once', reason: 'Jev allowed' }),
    });
    const allowedInJustVibes = await justVibesAllow(sampleRequest, new AbortController().signal);
    expect(allowedInJustVibes.approved).toBe(true);

    // WH-14: resolveHostedHarness matches binaryPathOverride basename (stripping .exe/.cmd) against spec candidates.
    const ioWithClaudeAcp = {
      fileExists: (p: string) => p === '/usr/local/bin/claude-code-acp',
      envPath: () => '/usr/local/bin',
      home: () => '/home/dev',
      env: {},
    };
    const emptyIo = {
      fileExists: () => false,
      envPath: () => '/usr/bin',
      home: () => '/home/dev',
      env: {},
    };
    expect(resolveHostedHarness('acp', '/opt/bin/cursor-agent', ioWithClaudeAcp)?.args).toEqual(['acp']);
    expect(resolveHostedHarness('acp', '/opt/bin/cursor-agent', emptyIo)?.args).toEqual(['acp']);
    expect(resolveHostedHarness('acp', 'C:\\Tools\\kiro-cli.exe', emptyIo)?.args).toEqual(['acp']);
    expect(resolveHostedHarness('acp', 'C:\\Tools\\cursor-agent.cmd', ioWithClaudeAcp)?.args).toEqual(['acp']);

    // WH-14: discoverHostedHarnesses redacts Basic-auth credentials & query strings from OPENCODE_SERVER_URL setupNote.
    const opencodeDiscovered = discoverHostedHarnesses({
      fileExists: (p) => p === '/home/dev/.opencode/bin/opencode',
      envPath: () => '/usr/bin',
      home: () => '/home/dev',
      env: {
        OPENCODE_SERVER_URL: 'http://opencode:very-secret-pw@127.0.0.1:4096/session?token=leaked-query',
      },
    });
    const openCodeEntry = opencodeDiscovered.find((d) => d.id === 'opencode');
    expect(openCodeEntry?.setupNote).toContain('http://127.0.0.1:4096');
    expect(openCodeEntry?.setupNote).not.toContain('very-secret-pw');
    expect(openCodeEntry?.setupNote).not.toContain('leaked-query');
  });

  test('HostedHarnessManager cleans up failed/stopped sessions without leaking map entries, and interrupt() aborts pending approvals in ACP and Codex', async () => {
    // WH-08: failed initialize() removes session from manager map and releases slot.
    let slotReleases = 0;
    const manager = new HostedHarnessManager({
      discoveryIo: {
        fileExists: (p) => p === '/usr/local/bin/cursor-agent' || p === '/usr/local/bin/codex',
        envPath: () => '/usr/local/bin',
        home: () => '/home/dev',
        env: {},
      },
      acp: {
        spawn: () => {
          throw new Error('simulated spawn failure');
        },
        baseEnv: { HOME: '/home/dev' },
      },
      onSlotReleased: () => { slotReleases += 1; },
    });

    await expect(manager.start({ harness: 'acp', cwd: '/repo/workspace' })).rejects.toThrow('simulated spawn failure');
    expect(manager.list()).toHaveLength(0);
    expect(slotReleases).toBe(1);

    // WH-08 + WH-09: ACP interrupt() aborts pending approval immediately; stop() evicts session from manager.
    let acpApprovalAborted = false;
    let resolveAcpApprovalEntered!: () => void;
    const acpApprovalEntered = new Promise<void>((resolve) => { resolveAcpApprovalEntered = resolve; });
    let acpPromptId: number | undefined;
    const acpChild = createMockStdioChild((msg, send) => {
      const method = msg['method'];
      const id = msg['id'] as number | undefined;
      if (method === 'initialize' && id !== undefined) {
        send({ jsonrpc: '2.0', id, result: { protocolVersion: 1 } });
      } else if (method === 'session/new' && id !== undefined) {
        send({ jsonrpc: '2.0', id, result: { sessionId: 'acp-int-1' } });
      } else if (method === 'session/prompt' && id !== undefined) {
        acpPromptId = id;
        send({
          jsonrpc: '2.0',
          id: 9101,
          method: 'session/request_permission',
          params: {
            sessionId: 'acp-int-1',
            toolCall: { toolCallId: 'tc_int', title: 'Run shell', kind: 'execute', rawInput: { command: 'ls' } },
            options: [
              { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
              { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
            ],
          },
        });
      } else if (method === 'session/cancel' && acpPromptId !== undefined) {
        send({ jsonrpc: '2.0', id: acpPromptId, result: { stopReason: 'cancelled' } });
      }
    });

    const acpManager = new HostedHarnessManager({
      discoveryIo: {
        fileExists: (p) => p === '/usr/local/bin/cursor-agent',
        envPath: () => '/usr/local/bin',
        home: () => '/home/dev',
        env: {},
      },
      acp: { spawn: () => acpChild.child, baseEnv: { HOME: '/home/dev' } },
    });

    const acpManaged = await acpManager.start({
      harness: 'acp',
      cwd: '/repo/workspace',
      approvalMode: 'interactive',
      approvalHandler: (_req, signal) => new Promise((resolve) => {
        resolveAcpApprovalEntered();
        signal.addEventListener('abort', () => {
          acpApprovalAborted = true;
          resolve({ approved: false, reason: 'turn interrupted' });
        }, { once: true });
      }),
    });
    expect(acpManager.list()).toHaveLength(1);

    const acpTurn = acpManager.prompt(acpManaged.id, 'Run command');
    await acpApprovalEntered;
    const acpInterrupted = await acpManager.interrupt(acpManaged.id);
    expect(acpInterrupted).toBe(true);
    expect(acpApprovalAborted).toBe(true);
    const acpRes = await acpTurn;
    expect(acpRes.stopReason).toBe('cancelled');
    expect(acpManaged.snapshot().state).toBe('idle');

    // Stopping removes the session from HostedHarnessManager's map automatically.
    await acpManager.stop(acpManaged.id);
    expect(acpManager.list()).toHaveLength(0);
    expect(acpManager.get(acpManaged.id)).toBeNull();

    // WH-09: Codex interrupt() also aborts pending approval immediately while keeping session live.
    let codexApprovalAborted = false;
    let resolveCodexApprovalEntered!: () => void;
    const codexApprovalEntered = new Promise<void>((resolve) => { resolveCodexApprovalEntered = resolve; });
    const codexChild = createMockStdioChild((msg, send) => {
      const method = msg['method'];
      const id = msg['id'] as number | undefined;
      if (method === 'initialize' && id !== undefined) {
        send({ jsonrpc: '2.0', id, result: { userAgent: 'mock-codex' } });
      } else if (method === 'thread/start' && id !== undefined) {
        send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr_int' } } });
      } else if (method === 'turn/start' && id !== undefined) {
        send({ jsonrpc: '2.0', id, result: { turn: { id: 'turn_int' } } });
        send({
          jsonrpc: '2.0',
          id: 9202,
          method: 'item/commandExecution/requestApproval',
          params: { approvalId: 'appr_int', command: 'echo hi', cwd: '/repo/workspace' },
        });
      } else if (method === 'turn/interrupt' && id !== undefined) {
        send({ jsonrpc: '2.0', id, result: {} });
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr_int', turn: { id: 'turn_int', status: 'interrupted' } } });
      }
    });

    const codexHarness: DiscoveredHostedHarness = {
      id: 'codex',
      agentId: 'codex',
      title: 'Codex CLI',
      transport: 'codex-app-server',
      binaryPath: '/usr/local/bin/codex',
      args: ['app-server'],
      available: true,
    };
    const codexSession = new CodexAppServerSession(
      codexHarness,
      {
        harness: codexHarness,
        cwd: '/repo/workspace',
        approvalMode: 'interactive',
        approvalHandler: (_req, signal) => new Promise((resolve) => {
          resolveCodexApprovalEntered();
          signal.addEventListener('abort', () => {
            codexApprovalAborted = true;
            resolve({ approved: false, reason: 'turn interrupted' });
          }, { once: true });
        }),
      },
      { spawn: () => codexChild.child, baseEnv: { HOME: '/home/dev' } },
    );
    await codexSession.initialize();
    const codexTurn = codexSession.prompt('Run command');
    await codexApprovalEntered;
    const codexInterrupted = await codexSession.interrupt();
    expect(codexInterrupted).toBe(true);
    expect(codexApprovalAborted).toBe(true);
    const codexRes = await codexTurn;
    expect(codexRes.stopReason).toBe('interrupted');
    expect(codexSession.snapshot().state).toBe('idle');
    await codexSession.stop();
  });

  test('Claude anti-ban hardening protects macOS Keychain default ~/.claude, scrubs ambient OAuth/cloud-redirect/compaction vars, validates effort/model flags, and handles typed rate_limit_event & refusal', async () => {
    const baseEnv: Record<string, string> = {
      HOME: '/Users/Operator',
      CLAUDE_CONFIG_DIR: '/Users/operator/.claude',
      ANTHROPIC_API_KEY: 'ambient-anthropic-billing-val',
      ANTHROPIC_AUTH_TOKEN: 'ambient-anthropic-bearer-val',
      CLAUDE_CODE_OAUTH_TOKEN: 'ambient-oauth-val',
      CLAUDE_CODE_OAUTH_REFRESH_TOKEN: 'ambient-refresh-val',
      CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: '9',
      CLAUDE_SECURESTORAGE_CONFIG_DIR: '/wrong/keychain/dir',
      CLAUDE_CODE_USE_VERTEX: '1',
      CLAUDE_CODE_USE_BEDROCK: '1',
      ANTHROPIC_VERTEX_BASE_URL: 'https://vertex-proxy.invalid',
      DISABLE_AUTO_COMPACT: '1',
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '999999',
    };

    // Default ~/.claude (including macOS case-variant) MUST leave CLAUDE_CONFIG_DIR unset so macOS Keychain hash matches Terminal login.
    const defaultSanitized = sanitizeClaudeHostEnvironment(baseEnv, { platform: 'darwin' });
    expect(defaultSanitized['CLAUDE_CONFIG_DIR']).toBeUndefined();
    expect(defaultSanitized['ANTHROPIC_API_KEY']).toBeUndefined();
    expect(defaultSanitized['ANTHROPIC_AUTH_TOKEN']).toBeUndefined();
    expect(defaultSanitized['CLAUDE_CODE_OAUTH_TOKEN']).toBeUndefined();
    expect(defaultSanitized['CLAUDE_CODE_OAUTH_REFRESH_TOKEN']).toBeUndefined();
    expect(defaultSanitized['CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR']).toBeUndefined();
    expect(defaultSanitized['CLAUDE_SECURESTORAGE_CONFIG_DIR']).toBeUndefined();
    expect(defaultSanitized['CLAUDE_CODE_USE_VERTEX']).toBeUndefined();
    expect(defaultSanitized['CLAUDE_CODE_USE_BEDROCK']).toBeUndefined();
    expect(defaultSanitized['ANTHROPIC_VERTEX_BASE_URL']).toBeUndefined();
    expect(defaultSanitized['DISABLE_AUTO_COMPACT']).toBeUndefined();
    expect(defaultSanitized['CLAUDE_CODE_AUTO_COMPACT_WINDOW']).toBeUndefined();
    for (const [k, v] of Object.entries(CLAUDE_SESSION_HARDENING_ENV_VARS)) {
      expect(defaultSanitized[k]).toBe(v);
    }

    // Explicit non-default CLAUDE_CONFIG_DIR is preserved; explicit ~/.claude is stripped; USERPROFILE & POSIX uppercase HOME are preserved cleanly.
    expect(sanitizeClaudeHostEnvironment(baseEnv, { claudeConfigDir: '~/.claude', platform: 'darwin' })['CLAUDE_CONFIG_DIR']).toBeUndefined();
    expect(sanitizeClaudeHostEnvironment(baseEnv, { claudeConfigDir: '/Users/Operator/.claude-work', platform: 'darwin' })['CLAUDE_CONFIG_DIR']).toBe('/Users/Operator/.claude-work');
    // Relative CLAUDE_CONFIG_DIR is never mistaken for default ~/.claude even if daemon cwd === $HOME.
    expect(sanitizeClaudeHostEnvironment(baseEnv, { claudeConfigDir: '.claude', platform: 'darwin' })['CLAUDE_CONFIG_DIR']).toBe('.claude');
    // Lowercase `home` in POSIX env never overrides uppercase `HOME`.
    const posixMixedHome = sanitizeClaudeHostEnvironment({ home: '/wrong/lower', HOME: '/Users/Alice' }, { platform: 'darwin' });
    expect(posixMixedHome['HOME']).toBe('/Users/Alice');
    // Real Windows paths (including empty HOME="" + USERPROFILE fallback and trailing/forward slashes).
    const winEnv = sanitizeClaudeHostEnvironment(
      { HOME: '', USERPROFILE: 'C:\\Users\\WinOp', CLAUDE_CONFIG_DIR: 'C:/Users/winop/.claude\\' },
      { extraEnv: { USERPROFILE: 'C:\\Temp\\Hijack' }, platform: 'win32' },
    );
    expect(winEnv['USERPROFILE']).toBe('C:\\Users\\WinOp');
    expect(winEnv['CLAUDE_CONFIG_DIR']).toBeUndefined();

    // Control: multi-provider opencode keeps its own ANTHROPIC_API_KEY intact.
    expect(sanitizeHarnessEnvironment('opencode', baseEnv)['ANTHROPIC_API_KEY']).toBe('ambient-anthropic-billing-val');

    // Launch spec strips provider prefix, omits 'default' model, maps GoodVibes effort levels safely, sets --strict-mcp-config & disables commit/PR attribution.
    const claudeHarness: DiscoveredHostedHarness = {
      id: 'claude-code',
      agentId: 'claude-code',
      title: 'Claude Code',
      transport: 'claude-cli',
      binaryPath: '/home/operator/.local/bin/claude',
      args: [],
      available: true,
    };
    const spec = buildClaudeCliLaunchSpec({
      harness: claudeHarness,
      options: {
        harness: claudeHarness,
        cwd: '/repo/workspace',
        approvalMode: 'autonomous',
        model: 'anthropic:claude-sonnet-4-6',
        effort: 'xhigh',
      },
      baseEnv,
    });
    expect(spec.args).not.toContain('--bare');
    expect(spec.args).toContain('--strict-mcp-config');
    expect(spec.args[spec.args.indexOf('--model') + 1]).toBe('claude-sonnet-4-6');
    expect(spec.args[spec.args.indexOf('--effort') + 1]).toBe('xhigh');
    const settingsIdx = spec.args.indexOf('--settings');
    expect(settingsIdx).toBeGreaterThan(-1);
    expect(JSON.parse(spec.args[settingsIdx + 1] ?? '{}')).toEqual({ attribution: { commit: '', pr: '' } });

    const defaultSpec = buildClaudeCliLaunchSpec({
      harness: claudeHarness,
      options: { harness: claudeHarness, cwd: '/repo/workspace', model: 'anthropic:default', effort: 'none' },
      baseEnv,
    });
    expect(defaultSpec.args).not.toContain('--model');
    expect(defaultSpec.args).not.toContain('--effort');
    const trailingColonSpec = buildClaudeCliLaunchSpec({
      harness: claudeHarness,
      options: { harness: claudeHarness, cwd: '/repo/workspace', model: 'anthropic:' },
      baseEnv,
    });
    expect(trailingColonSpec.args).not.toContain('--model');
    const minimalSpec = buildClaudeCliLaunchSpec({
      harness: claudeHarness,
      options: { harness: claudeHarness, cwd: '/repo/workspace', effort: 'minimal' },
      baseEnv,
    });
    expect(minimalSpec.args[minimalSpec.args.indexOf('--effort') + 1]).toBe('low');

    // Typed rate_limit_event: ignores allowed_warning, deduplicates repeated rejected events, handles epoch-ms resetsAt without overflow, handles synthetic assistant rate_limit with result.is_error=false, clears stale assistant error on clean step, and surfaces stop_reason: 'refusal'.
    const nowMs = 1_800_000_000_000;
    const resetsAtMs = nowMs + 120_000;
    const events: HostedHarnessEvent[] = [];
    let claudeTurnNum = 0;
    const mockChild = createMockStdioChild((msg, send) => {
      if (msg['type'] === 'user') {
        claudeTurnNum += 1;
        if (claudeTurnNum === 1) {
          send({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', rateLimitType: 'five_hour', resetsAt: resetsAtMs } });
          send({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: resetsAtMs } });
          send({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: resetsAtMs } });
          send({
            type: 'result',
            subtype: 'error_during_execution',
            is_error: true,
            api_error_status: 429,
            errors: ['Five-hour usage limit reached'],
          });
        } else if (claudeTurnNum === 2) {
          send({ type: 'assistant', error: 'rate_limit', message: { content: [] } });
          send({ type: 'result', subtype: 'success', is_error: false, result: '' });
        } else if (claudeTurnNum === 3) {
          // Transient rate_limit on step 1 followed by clean assistant message on step 2, then non-rate-limit 500 error -> must NOT emit rate.limited.
          send({ type: 'assistant', error: 'rate_limit', message: { content: [] } });
          send({ type: 'assistant', message: { content: [{ type: 'text', text: 'retrying' }] } });
          send({ type: 'result', subtype: 'error_during_execution', is_error: true, api_error_status: 500, errors: ['Internal server error'] });
        } else {
          send({ type: 'assistant', message: { stop_reason: 'refusal', content: [] } });
          send({ type: 'result', subtype: 'success', is_error: false, result: '' });
        }
      }
    });
    const session = new ClaudeHarnessSession(
      claudeHarness,
      { harness: claudeHarness, cwd: '/repo/workspace', approvalMode: 'interactive' },
      { spawn: () => mockChild.child, baseEnv, now: () => nowMs },
    );
    session.subscribe((ev) => events.push(ev));
    await session.initialize();
    await expect(session.prompt('Check quota')).rejects.toThrow(/Five-hour usage limit/);
    expect(events.filter((ev) => ev.type === 'rate.limited')).toHaveLength(1);
    const firstRate = events.find((ev): ev is Extract<HostedHarnessEvent, { type: 'rate.limited' }> => ev.type === 'rate.limited');
    expect(firstRate?.retryAfterMs).toBe(120_000);
    await expect(session.prompt('Synthetic rate limit with is_error=false')).rejects.toThrow(/rate limit/i);
    expect(events.filter((ev) => ev.type === 'rate.limited')).toHaveLength(2);
    await expect(session.prompt('Recovered step then 500')).rejects.toThrow(/Internal server error/);
    expect(events.filter((ev) => ev.type === 'rate.limited')).toHaveLength(2);
    const refusalRes = await session.prompt('Refused prompt');
    expect(refusalRes.stopReason).toBe('refusal');
    await session.stop();
  });

  test('Antigravity hard-pause kill-switch blocks discovery, routing, ACP host, bridge, and manager execution with zero spawns; generic ACP skips <harness>:default model switch', async () => {
    const hostileEnv: Record<string, string> = { HOME: '/home/operator', PATH: '/usr/bin' };
    let spawned = false;
    const agyHarness: DiscoveredHostedHarness = {
      id: 'antigravity',
      agentId: 'antigravity',
      title: 'Antigravity',
      transport: 'acp',
      binaryPath: '/home/operator/.local/bin/agy',
      args: ['acp'],
      available: true,
    };

    // 1. Discovery & resolve never surface Antigravity or agy binaries.
    const io = {
      fileExists: (path: string) => path === '/home/operator/.local/bin/agy',
      envPath: () => '/home/operator/.local/bin',
      home: () => '/home/operator',
      env: {},
    };
    expect(discoverHostedHarnesses(io)).toEqual([]);
    expect(resolveHostedHarness('antigravity', '/home/operator/.local/bin/agy', io)).toBeNull();
    expect(resolveHostedHarness('acp', '/home/operator/.local/bin/agy', io)).toBeNull();

    // 2. Routing refuses explicit antigravity and safely falls back to native for legacy configs.
    expect(() => assertProviderCompatibleWithHarness('antigravity', 'google', 'google:gemini-2.5-pro')).toThrow(HostedHarnessPausedError);
    expect(resolveHarnessForProvider({
      provider: 'google',
      model: 'google:gemini-2.5-pro',
      providerHarnesses: { google: 'antigravity' },
      legacyAgentsHarness: 'antigravity',
      legacySessionHarness: 'antigravity',
    })).toBe('native');

    // 3. Manager, AcpBridgeHarnessSession, and AcpHostService all fail closed before spawning.
    const manager = new HostedHarnessManager({
      discoveryIo: io,
      acp: { spawn: () => { spawned = true; throw new Error('must not spawn'); }, baseEnv: hostileEnv },
    });
    await expect(manager.start({ harness: 'antigravity', cwd: '/repo/workspace' })).rejects.toThrow(HostedHarnessPausedError);
    await expect(manager.start({ harness: agyHarness, cwd: '/repo/workspace' })).rejects.toThrow(HostedHarnessPausedError);

    const directBridge = new AcpBridgeHarnessSession(
      agyHarness,
      { harness: agyHarness, cwd: '/repo/workspace' },
      { spawn: () => { spawned = true; throw new Error('must not spawn'); }, baseEnv: hostileEnv },
    );
    await expect(directBridge.initialize()).rejects.toThrow(HostedHarnessPausedError);

    const acpHost = new AcpHostService({
      spawn: () => { spawned = true; throw new Error('must not spawn'); },
    });
    await expect(acpHost.spawnAgent({
      agent: { id: 'antigravity', title: 'Antigravity', binaryPath: '/home/operator/.local/bin/agy', args: ['acp'] },
      cwd: '/repo/workspace',
    })).rejects.toThrow(HostedHarnessPausedError);
    expect(spawned).toBe(false);

    // 7. Non-Antigravity ACP skips model switch for `<harness>:default` (e.g. `acp:default`).
    const genericAcpHarness: DiscoveredHostedHarness = {
      id: 'acp',
      agentId: 'acp',
      title: 'ACP CLI',
      transport: 'acp',
      binaryPath: '/usr/local/bin/claude-code-acp',
      args: [],
      available: true,
    };
    const genericMethods: string[] = [];
    const genericChild = createMockStdioChild((msg, send) => {
      const method = String(msg['method'] ?? '');
      genericMethods.push(method);
      const id = msg['id'] as number | undefined;
      if (method === 'initialize' && id !== undefined) send({ jsonrpc: '2.0', id, result: {} });
      else if (method === 'session/new' && id !== undefined) {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            sessionId: 'gen-1',
            configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'claude-sonnet-4-6', options: [{ value: 'claude-sonnet-4-6' }] }],
          },
        });
      }
    });
    const genericSession = new AcpBridgeHarnessSession(
      genericAcpHarness,
      { harness: genericAcpHarness, cwd: '/repo/workspace', model: 'acp:default' },
      { spawn: () => genericChild.child, baseEnv: hostileEnv, handshakeTimeoutMs: 5_000 },
    );
    await genericSession.initialize();
    expect(genericMethods).not.toContain('session/set_config_option');
    expect(genericMethods).not.toContain('session/set_model');
    await genericSession.stop();
  });
});
