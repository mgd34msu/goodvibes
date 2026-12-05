import { describe, expect, test } from 'bun:test';
import { discoverAcpAgents, KNOWN_ACP_AGENTS } from '../platform/src/platform/acp/host.js';
import { getBuiltinSubscriptionProvider } from '../platform/src/platform/config/subscription-providers.js';
import {
  buildClaudeQueryOptions,
  CLAUDE_CODE_ENTRYPOINT_VALUE,
  CLAUDE_HOST_SESSION_ENV_VARS,
  ClaudeHarnessSession,
  ClaudeSdkUnavailableError,
  CodexAppServerSession,
  AcpBridgeHarnessSession,
  createHostedHarnessApprovalHandler,
  discoverHostedHarnesses,
  HostedHarnessManager,
  loadClaudeAgentSdk,
  sanitizeClaudeHostEnvironment,
  sanitizeHarnessEnvironment,
  type ClaudeAgentSdkModule,
  type ClaudeSdkMessage,
  type ClaudeSdkQueryOptions,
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
import { VERSION } from '../platform/src/platform/version.js';
import { createHarnessCommand } from '../terminal-shell/src/harness-command.js';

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

  test('read-only discovery locates claude, codex, agy, and opencode without executing binaries', () => {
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
    expect(byId.get('antigravity')).toMatchObject({
      transport: 'acp',
      binaryPath: '/home/dev/.bun/bin/agy',
      args: ['acp'],
    });
    expect(byId.get('opencode')).toMatchObject({
      transport: 'acp',
      binaryPath: '/home/dev/.opencode/bin/opencode',
      args: ['acp'],
    });

    // ACP host table also includes Antigravity (`agy acp`)
    expect(KNOWN_ACP_AGENTS.some((entry) => entry.id === 'antigravity')).toBe(true);
    const acpFound = discoverAcpAgents(io);
    expect(acpFound.find((entry) => entry.id === 'antigravity')).toMatchObject({
      binaryPath: '/home/dev/.bun/bin/agy',
      args: ['acp'],
    });
  });

  test('Claude adapter preserves claude_code preset, honest entrypoint, canUseTool approval bridge, and crisp missing-SDK setup error', async () => {
    const claudeHarness: DiscoveredHostedHarness = {
      id: 'claude-code',
      agentId: 'claude-code',
      title: 'Claude Code',
      transport: 'claude-agent-sdk',
      binaryPath: '/usr/local/bin/claude',
      args: [],
      available: true,
    };

    const built = buildClaudeQueryOptions({
      harness: claudeHarness,
      options: {
        harness: claudeHarness,
        cwd: '/repo/workspace',
        approvalMode: 'autonomous',
        maxTurns: 7,
        mcpServers: {
          goodvibes: { type: 'stdio', command: 'goodvibes-mcp' },
        },
        env: { ANTHROPIC_BASE_URL: 'http://localhost:8080/proxy', CLAUDECODE: '1' },
      },
      baseEnv: { HOME: '/home/operator', CLAUDECODE: '1', ANTHROPIC_BASE_URL: 'http://localhost:8080' },
    });

    expect(built.pathToClaudeCodeExecutable).toBe('/usr/local/bin/claude');
    expect(built.systemPrompt.type).toBe('preset');
    expect(built.systemPrompt.preset).toBe('claude_code');
    expect(built.systemPrompt.append).toContain('/repo/workspace');
    expect(built.systemPrompt.append).toContain('goodvibes');
    expect(built.env['CLAUDE_CODE_ENTRYPOINT']).toBe('goodvibes');
    expect(built.env['CLAUDECODE']).toBeUndefined();
    expect(built.env['ANTHROPIC_BASE_URL']).toBeUndefined();
    expect(built.includePartialMessages).toBe(true);
    expect(built.maxTurns).toBe(7);

    // End-to-end mock SDK proving canUseTool approval routing + streaming
    let capturedOptions: ClaudeSdkQueryOptions | undefined;
    const approvalRequests: HostedHarnessApprovalRequest[] = [];
    const events: HostedHarnessEvent[] = [];

    const mockSdk: ClaudeAgentSdkModule = {
      query({ options }) {
        capturedOptions = options;
        async function* generate(): AsyncGenerator<ClaudeSdkMessage> {
          const decision = await options.canUseTool?.(
            'Bash',
            { command: 'bun run test' },
            { signal: new AbortController().signal, toolUseID: 'toolu_1' },
          );
          if (decision?.behavior !== 'allow') {
            throw new Error('Expected approval to allow Bash');
          }
          yield {
            type: 'stream_event',
            session_id: 'claude-sess-42',
            event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Tests passed.' } },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'claude-sess-42',
            result: 'Tests passed.',
            total_cost_usd: 0.01,
            usage: { input_tokens: 120, output_tokens: 30 },
          };
        }
        return generate();
      },
    };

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
      { loadSdk: async () => mockSdk, baseEnv: { HOME: '/home/operator', CLAUDECODE: '1' } },
    );

    await session.initialize();
    const result = await session.prompt('Run tests');
    expect(result.output).toBe('Tests passed.');
    expect(capturedOptions?.systemPrompt.preset).toBe('claude_code');
    expect(approvalRequests).toHaveLength(1);
    expect(approvalRequests[0]?.kind).toBe('command');
    expect(events.some((e) => e.type === 'text.delta' && e.text === 'Tests passed.')).toBe(true);
    expect(events.some((e) => e.type === 'usage.updated' && e.inputTokens === 120)).toBe(true);
    await session.stop();

    // Missing optional SDK surfaces a crisp structured install error (never a proxy fallback)
    await expect(loadClaudeAgentSdk()).rejects.toThrow(ClaudeSdkUnavailableError);
    await expect(loadClaudeAgentSdk()).rejects.toThrow('npm install @anthropic-ai/claude-agent-sdk');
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

  test('ACP bridge adapter hosts Antigravity (agy acp) with honest clientInfo, approval routing, Fleet node adaptation, and /harness command', async () => {
    const agyHarness: DiscoveredHostedHarness = {
      id: 'antigravity',
      agentId: 'antigravity',
      title: 'Antigravity',
      transport: 'acp',
      binaryPath: '/usr/local/bin/agy',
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
            agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
          },
        });
        return;
      }
      if (method === 'session/new' && id !== undefined) {
        send({ jsonrpc: '2.0', id, result: { sessionId: 'agy-sess-1' } });
        return;
      }
      if (method === 'session/prompt' && id !== undefined) {
        send({
          jsonrpc: '2.0',
          id: 5001,
          method: 'session/request_permission',
          params: {
            sessionId: 'agy-sess-1',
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
            sessionId: 'agy-sess-1',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Antigravity ready.' } },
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
        fileExists: (p) => p === '/usr/local/bin/agy',
        envPath: () => '/usr/local/bin',
        home: () => '/home/dev',
        env: {},
      },
      acp: { spawn: () => mockChild.child, baseEnv: { HOME: '/home/dev' } },
    });

    const session = await manager.start({
      harness: agyHarness,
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
    const newSessMsg = mockChild.received.find((m) => m['method'] === 'session/new');
    expect((newSessMsg?.['params'] as Record<string, unknown>)?.['_meta']).toBeDefined();

    const turn = await manager.prompt(session.id, 'Say hello');
    expect(turn.output).toBe('Antigravity ready.');
    expect(acpPermissionOutcome).toEqual({ outcome: 'selected', optionId: 'opt-allow' });

    // Fleet node adaptation exposes steerable, interruptible, killable ProcessNode
    const fleetNode = adaptHostedHarness(session.snapshot(), Date.now());
    expect(fleetNode.id).toBe(hostedHarnessNodeId(session.id));
    expect(fleetNode.kind).toBe('acp-agent');
    expect(fleetNode.provider).toBe('antigravity');
    expect(fleetNode.capabilities.steerable).toBe(true);
    expect(fleetNode.capabilities.interruptible).toBe(true);
    expect(fleetNode.capabilities.killable).toBe(true);

    // `/harness list` reports discovered harnesses and active session cleanly
    const printed: string[] = [];
    const cmd = createHarnessCommand(manager);
    await cmd.handler(['list'], {
      print: (line) => printed.push(line),
      workingDirectory: '/repo/workspace',
    });
    const combined = printed.join('\n');
    expect(combined).toContain('antigravity');
    expect(combined).toContain(session.id);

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
});
