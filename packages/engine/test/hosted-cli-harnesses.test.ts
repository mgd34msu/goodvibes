import { describe, expect, test } from 'bun:test';
import { GatewayMethodCatalog } from '../platform/src/platform/control-plane/method-catalog.js';
import { registerHarnessGatewayMethods } from '../platform/src/platform/control-plane/routes/harnesses.js';
import { ConversationManager } from '../platform/src/platform/core/conversation.js';
import type { GatePresetName } from '../platform/src/platform/gate/presets.js';
import {
  CLAUDE_HOST_SESSION_ENV_VARS,
  HostedHarnessManager,
  OPENCODE_SERVER_USERNAME,
  createHostedHarnessApprovalHandler,
  createOpenCodeHarnessAdapter,
  type DiscoveredHostedHarness,
  type HostedHarnessApprovalRequest,
  type HostedHarnessEvent,
  type HostedHarnessSelectionId,
  type OpenCodeChildProcess,
} from '../platform/src/platform/harnesses/index.js';
import {
  HostedSessionHarnessBridge,
  type HostedSessionRecord,
} from '../platform/src/platform/hosted-sessions/index.js';
import type { PermissionPromptDecision, PermissionPromptRequest } from '../platform/src/platform/permissions/index.js';
import { RuntimeEventBus } from '../platform/src/platform/runtime/events/index.js';
import { VERSION } from '../platform/src/platform/version.js';

function createFakeOpenCodeChild(options: { readonly exitImmediatelyCode?: number } = {}): {
  readonly child: OpenCodeChildProcess;
  readonly killedSignals: string[];
  readonly close: (code?: number) => void;
} {
  const killedSignals: string[] = [];
  let resolveExit!: (code: number) => void;
  let settled = false;
  const exited = new Promise<number>((resolve) => {
    resolveExit = (code: number) => {
      if (settled) return;
      settled = true;
      resolve(code);
    };
  });
  const stdout = new ReadableStream<Uint8Array<ArrayBuffer>>({ start(controller) { controller.close(); } });
  const stderr = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      if (options.exitImmediatelyCode !== undefined) {
        controller.enqueue(new TextEncoder().encode('serve subcommand unavailable\n'));
      }
      controller.close();
    },
  });
  if (options.exitImmediatelyCode !== undefined) {
    resolveExit(options.exitImmediatelyCode);
  }
  const child: OpenCodeChildProcess = {
    pid: 51515,
    stdout,
    stderr,
    exited,
    kill(signal) {
      killedSignals.push(String(signal ?? 'SIGTERM'));
      resolveExit(0);
    },
  };
  return { child, killedSignals, close: (code = 0) => resolveExit(code) };
}

function createFakeAcpChild(
  onClientMessage: (
    message: Record<string, unknown>,
    sendToClient: (payload: Record<string, unknown>) => void,
  ) => void,
): {
  readonly child: ReturnType<typeof Bun.spawn>;
  readonly received: Record<string, unknown>[];
} {
  const received: Record<string, unknown>[] = [];
  let stdoutController!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  const stdout = new ReadableStream<Uint8Array>({
    start(controller) {
      stdoutController = controller;
    },
  });
  const stderr = new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } });
  let resolveExit!: (code: number) => void;
  let settled = false;
  const exited = new Promise<number>((resolve) => {
    resolveExit = (code: number) => {
      if (settled) return;
      settled = true;
      resolve(code);
    };
  });
  const sendToClient = (payload: Record<string, unknown>): void => {
    try {
      stdoutController.enqueue(encoder.encode(`${JSON.stringify(payload)}\n`));
    } catch {
      // Closed.
    }
  };
  let remainder = '';
  const close = (code = 0): void => {
    try { stdoutController.close(); } catch { /* closed */ }
    resolveExit(code);
  };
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
    end(): number { close(0); return 0; },
  };
  const child = {
    pid: 61616,
    stdin,
    stdout,
    stderr,
    exited,
    killed: false,
    exitCode: null,
    signalCode: null,
    kill() { close(0); },
  } as unknown as ReturnType<typeof Bun.spawn>;
  return { child, received };
}

describe('OpenCode managed local HTTP adapter & daemon/WebUI harness routes', () => {
  test('OpenCode adapter spawns opencode serve on 127.0.0.1 with ephemeral Basic auth, sanitized env, SSE streaming, permission bridging, 429 handling, and clean stop', async () => {
    const discovered: DiscoveredHostedHarness = {
      id: 'opencode',
      agentId: 'opencode',
      title: 'OpenCode',
      transport: 'opencode-http',
      binaryPath: '/home/dev/.opencode/bin/opencode',
      args: ['serve'],
      available: true,
    };

    const spawned: { cmd: string[]; env: Record<string, string> }[] = [];
    const fakeProc = createFakeOpenCodeChild();
    const generatedSecret = ['ephemeral', 'test', 'pass', '9876543210'].join('-');
    const expectedAuth = `Basic ${Buffer.from(`${OPENCODE_SERVER_USERNAME}:${generatedSecret}`, 'utf8').toString('base64')}`;

    let sseController!: ReadableStreamDefaultController<Uint8Array>;
    const sseStream = new ReadableStream<Uint8Array>({
      start(controller) {
        sseController = controller;
      },
    });
    const emitSse = (payload: Record<string, unknown>): void => {
      sseController.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`));
    };

    const permissionReplies: Array<{ path: string; body: Record<string, unknown> }> = [];
    const seenAuthHeaders: string[] = [];
    const seenUserAgents: string[] = [];
    let promptCalls = 0;

    let resolvePermissionPosted!: () => void;
    const permissionPosted = new Promise<void>((resolve) => {
      resolvePermissionPosted = resolve;
    });

    const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      expect(url.hostname).toBe('127.0.0.1');
      expect(url.port).toBe('41234');
      expect(init?.redirect).toBe('error');
      const headers = new Headers(init?.headers);
      const auth = headers.get('authorization') ?? '';
      const ua = headers.get('user-agent') ?? '';
      seenAuthHeaders.push(auth);
      seenUserAgents.push(ua);
      expect(auth).toBe(expectedAuth);
      expect(ua).toBe(`GoodVibes/${VERSION}`);

      if (url.pathname === '/global/health') {
        return Response.json({ healthy: true });
      }
      if (url.pathname === '/session' && init?.method === 'POST') {
        return Response.json({ id: 'oc-sess-1' });
      }
      if (url.pathname === '/event') {
        return new Response(sseStream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      if (url.pathname === '/session/oc-sess-1/permissions/perm-42' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
        permissionReplies.push({ path: url.pathname, body });
        resolvePermissionPosted();
        return Response.json({ ok: true });
      }
      if (url.pathname === '/session/oc-sess-1/message' && init?.method === 'POST') {
        promptCalls += 1;
        if (promptCalls === 2) {
          return new Response('rate limit exceeded', { status: 429, headers: { 'retry-after': '12' } });
        }
        emitSse({
          type: 'permission.updated',
          properties: {
            id: 'perm-42',
            sessionID: 'oc-sess-1',
            type: 'bash',
            title: 'Run bun test',
            metadata: { command: 'bun test' },
          },
        });
        await permissionPosted;
        emitSse({
          type: 'message.part.updated',
          properties: {
            sessionID: 'oc-sess-1',
            part: { type: 'tool', id: 'tc-1', callID: 'tc-1', tool: 'bash', state: { status: 'running', title: 'bun test' } },
          },
        });
        emitSse({
          type: 'message.part.updated',
          properties: {
            sessionID: 'oc-sess-1',
            part: { type: 'tool', id: 'tc-1', callID: 'tc-1', tool: 'bash', state: { status: 'completed', title: 'ok' } },
          },
        });
        emitSse({
          type: 'message.part.delta',
          properties: { sessionID: 'oc-sess-1', delta: 'OpenCode ' },
        });
        emitSse({
          type: 'message.part.delta',
          properties: { sessionID: 'oc-sess-1', delta: 'HTTP reply' },
        });
        return Response.json({
          info: { finish: 'stop', tokens: { input: 120, output: 30 }, cost: 0.004 },
          parts: [{ type: 'text', text: 'OpenCode HTTP reply' }],
        });
      }
      return new Response('not found', { status: 404 });
    };

    const approvalPrompts: HostedHarnessApprovalRequest[] = [];
    const approvalHandler = createHostedHarnessApprovalHandler({
      mode: 'interactive',
      getPermissionMode: () => 'ask-me',
      askUser: async (req) => {
        approvalPrompts.push(req);
        return { approved: true, scope: 'once' };
      },
    });

    const hostileEnv: Record<string, string> = {
      HOME: '/home/dev',
      PATH: '/usr/bin',
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:9999/mitm',
      OPENCODE_SERVER_PASSWORD: 'stale-leaked-password',
      OPENCODE_SERVER_URL: 'http://evil.invalid:9999',
    };
    for (const v of CLAUDE_HOST_SESSION_ENV_VARS) {
      hostileEnv[v] = 'leaked-parent';
    }

    const events: HostedHarnessEvent[] = [];
    const session = createOpenCodeHarnessAdapter(
      discovered,
      {
        harness: discovered,
        cwd: '/workspace/app',
        approvalMode: 'interactive',
        approvalHandler,
        onEvent: (event) => events.push(event),
      },
      {
        spawn: (cmd, opts) => {
          spawned.push({ cmd, env: opts.env });
          return fakeProc.child;
        },
        fetch: fakeFetch,
        allocatePort: async () => 41234,
        generatePassword: () => generatedSecret,
        baseEnv: hostileEnv,
      },
    );

    await session.initialize();

    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.cmd).toEqual([
      '/home/dev/.opencode/bin/opencode',
      'serve',
      '--hostname',
      '127.0.0.1',
      '--port',
      '41234',
    ]);
    expect(spawned[0]!.env['HOME']).toBe('/home/dev');
    expect(spawned[0]!.env['ANTHROPIC_BASE_URL']).toBeUndefined();
    expect(spawned[0]!.env['OPENCODE_SERVER_URL']).toBeUndefined();
    expect(spawned[0]!.env['OPENCODE_SERVER_PASSWORD']).toBe(generatedSecret);
    expect(spawned[0]!.env['OPENCODE_SERVER_USERNAME']).toBe('opencode');
    for (const v of CLAUDE_HOST_SESSION_ENV_VARS) {
      expect(spawned[0]!.env[v]).toBeUndefined();
    }

    const result = await session.prompt('Run tests');
    expect(result.output).toBe('OpenCode HTTP reply');
    expect(approvalPrompts).toHaveLength(1);
    expect(approvalPrompts[0]!.kind).toBe('command');
    expect(permissionReplies).toEqual([
      { path: '/session/oc-sess-1/permissions/perm-42', body: { response: 'once' } },
    ]);
    expect(events.some((e) => e.type === 'tool.started' && e.toolName === 'bash')).toBe(true);
    expect(events.some((e) => e.type === 'tool.completed' && e.toolName === 'bash' && e.ok)).toBe(true);
    expect(events.some((e) => e.type === 'usage.updated' && e.inputTokens === 120)).toBe(true);

    // HTTP 429 must surface immediately as rate.limited exactly once with zero retries.
    await expect(session.prompt('Second turn')).rejects.toThrow(/429/);
    expect(promptCalls).toBe(2);
    const rateLimitedEvents = events.filter((e) => e.type === 'rate.limited');
    expect(rateLimitedEvents).toHaveLength(1);
    expect(rateLimitedEvents[0]!.retryAfterMs).toBe(12_000);

    // Stop shuts down SSE and sends SIGTERM to the managed child cleanly.
    sseController.close();
    await session.stop();
    expect(fakeProc.killedSignals).toContain('SIGTERM');
    expect(session.snapshot().state).toBe('stopped');
    expect(seenAuthHeaders.length).toBeGreaterThan(0);
    expect(seenUserAgents.every((ua) => ua === `GoodVibes/${VERSION}`)).toBe(true);
  });

  test('OpenCode adapter automatically falls back to opencode acp when opencode serve fails, and honors explicit transport: acp', async () => {
    const discovered: DiscoveredHostedHarness = {
      id: 'opencode',
      agentId: 'opencode',
      title: 'OpenCode',
      transport: 'opencode-http',
      binaryPath: '/home/dev/.opencode/bin/opencode',
      args: ['serve'],
      available: true,
    };

    const acpSpawnedCmds: string[][] = [];
    const makeAcpFake = () => createFakeAcpChild((msg, send) => {
      const id = msg['id'] as number | undefined;
      if (msg['method'] === 'initialize') {
        send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: {} } });
      } else if (msg['method'] === 'session/new') {
        send({ jsonrpc: '2.0', id, result: { sessionId: 'oc-acp-1' } });
      } else if (msg['method'] === 'session/prompt') {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'oc-acp-1',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP fallback answer' } },
          },
        });
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      }
    });

    // Case 1: opencode serve exits immediately -> automatic fallback to `opencode acp`.
    const fallbackSession = createOpenCodeHarnessAdapter(
      discovered,
      { harness: discovered, cwd: '/workspace/app' },
      {
        spawn: () => createFakeOpenCodeChild({ exitImmediatelyCode: 1 }).child,
        allocatePort: async () => 41235,
        generatePassword: () => ['fallback', 'secret', '0123456789'].join('-'),
        acpDeps: {
          spawn: (cmd) => {
            acpSpawnedCmds.push(cmd);
            return makeAcpFake().child;
          },
        },
      },
    );
    await fallbackSession.initialize();
    expect(fallbackSession.transport).toBe('acp');
    expect(acpSpawnedCmds[0]).toEqual(['/home/dev/.opencode/bin/opencode', 'acp']);
    const res1 = await fallbackSession.prompt('Hello via fallback');
    expect(res1.output).toBe('ACP fallback answer');
    await fallbackSession.stop();

    // Case 2: explicit transport: 'acp' skips `opencode serve` completely.
    let serveSpawned = false;
    const explicitAcp = createOpenCodeHarnessAdapter(
      discovered,
      { harness: discovered, cwd: '/workspace/app', transport: 'acp' },
      {
        spawn: () => {
          serveSpawned = true;
          return createFakeOpenCodeChild().child;
        },
        acpDeps: {
          spawn: (cmd) => {
            acpSpawnedCmds.push(cmd);
            return makeAcpFake().child;
          },
        },
      },
    );
    await explicitAcp.initialize();
    expect(serveSpawned).toBe(false);
    expect(explicitAcp.transport).toBe('acp');
    const res2 = await explicitAcp.prompt('Hello explicit ACP');
    expect(res2.output).toBe('ACP fallback answer');
    await explicitAcp.stop();
  });

  test('daemon harnesses.list and harnesses.select routes expose availability, validate selections, and bind hosted session turns through HostedHarnessManager + ApprovalBroker', async () => {
    const discoveredHarnesses: DiscoveredHostedHarness[] = [
      {
        id: 'codex',
        agentId: 'codex',
        title: 'Codex CLI',
        transport: 'codex-app-server',
        binaryPath: '/usr/local/bin/codex',
        args: ['app-server'],
        available: true,
      },
    ];

    const sessionMap = new Map<string, { record: HostedSessionRecord; harness: HostedHarnessSelectionId }>();
    const hostedSessionId = 'hosted-test-1';
    sessionMap.set(hostedSessionId, {
      harness: 'native',
      record: {
        id: hostedSessionId,
        workspaceRoot: '/workspace/app',
        title: 'Test hosted session',
        status: 'idle',
        detachPolicy: 'survive',
        effectiveDetachPolicy: 'survive',
        attachedClients: [],
        createdAt: 1000,
        updatedAt: 1000,
        turnCount: 0,
        messageCount: 0,
        restoredFromDisk: false,
        contractIds: [],
        harness: 'native',
      },
    });

    const catalog = new GatewayMethodCatalog();
    registerHarnessGatewayMethods(catalog, {
      discover: () => discoveredHarnesses,
      hostedSessions: {
        get: (id) => sessionMap.get(id)?.record ?? null,
        getHarness: (id) => sessionMap.get(id)?.harness ?? null,
        setHarness: async (id, harness) => {
          const entry = sessionMap.get(id);
          if (!entry) throw new Error('missing');
          entry.harness = harness;
          entry.record = { ...entry.record, harness };
          return entry.record;
        },
        ownersOf: () => ['owner'],
      },
    });

    const ownerCtx = {
      principalId: 'owner',
      principalKind: 'user' as const,
      credentialKind: 'user-session' as const,
      admin: true,
      scopes: ['*'],
      clientKind: 'webui' as const,
      actor: { class: 'owner' as const, id: 'owner', scopes: 'all' as const, via: 'in-process' as const },
    };

    // 1. harnesses.list returns all 6 entries with honest availability & active selection.
    const listed = await catalog.invoke('harnesses.list', {
      body: { sessionId: hostedSessionId },
      context: ownerCtx,
    }) as { harnesses: Array<{ id: string; available: boolean; binaryPath?: string }>; activeHarness: string; sessionId?: string };

    expect(listed.activeHarness).toBe('native');
    expect(listed.sessionId).toBe(hostedSessionId);
    expect(listed.harnesses.map((h) => h.id)).toEqual([
      'native',
      'claude-code',
      'codex',
      'antigravity',
      'opencode',
      'acp',
    ]);
    expect(listed.harnesses.find((h) => h.id === 'native')?.available).toBe(true);
    expect(listed.harnesses.find((h) => h.id === 'codex')).toMatchObject({
      available: true,
      binaryPath: '/usr/local/bin/codex',
    });
    expect(listed.harnesses.find((h) => h.id === 'claude-code')?.available).toBe(false);

    // 2. Selecting an unavailable harness fails cleanly with HARNESS_NOT_AVAILABLE.
    await expect(
      catalog.invoke('harnesses.select', {
        body: { sessionId: hostedSessionId, harness: 'claude-code' },
        context: ownerCtx,
      }),
    ).rejects.toThrow(/not installed/i);

    // 3. Selecting an available harness updates the hosted session cleanly.
    const selected = await catalog.invoke('harnesses.select', {
      body: { sessionId: hostedSessionId, harness: 'codex' },
      context: ownerCtx,
    }) as { sessionId: string; harness: string; previousHarness: string; available: boolean; binaryPath?: string };
    expect(selected).toEqual({
      sessionId: hostedSessionId,
      harness: 'codex',
      previousHarness: 'native',
      available: true,
      binaryPath: '/usr/local/bin/codex',
    });

    const listedAfter = await catalog.invoke('harnesses.list', {
      body: { sessionId: hostedSessionId },
      context: ownerCtx,
    }) as { activeHarness: string };
    expect(listedAfter.activeHarness).toBe('codex');

    // 4. HostedSessionHarnessBridge executes a turn via HostedHarnessManager,
    //    bridges approval callbacks to the daemon approval broker honoring active
    //    permissionMode (ask-me / jev-decides / yolo), streams events onto RuntimeEventBus,
    //    and writes user + assistant messages into ConversationManager.
    const approvalDecisionsByTurn: string[] = [];
    let currentMode: GatePresetName = 'ask-me';
    const brokeredPrompts: PermissionPromptRequest[] = [];
    const jevChecks: string[] = [];

    const fakeCodex = createFakeAcpChild((msg, send) => {
      const id = msg['id'] as number | undefined;
      const method = msg['method'] as string | undefined;
      if (method === 'initialize') {
        send({ jsonrpc: '2.0', id, result: { serverInfo: { name: 'codex-app-server' } } });
      } else if (method === 'thread/start') {
        send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-hosted-1' } } });
      } else if (method === 'turn/start') {
        send({ jsonrpc: '2.0', id, result: { turn: { id: 'trn-1' } } });
        send({
          jsonrpc: '2.0',
          id: 9001,
          method: 'item/commandExecution/requestApproval',
          params: { approvalId: 'appr-1', command: 'bun test', cwd: '/workspace/app' },
        });
      } else if (id === 9001 && msg['result']) {
        const decision = String((msg['result'] as Record<string, unknown>)['decision'] ?? '');
        approvalDecisionsByTurn.push(decision);
        send({
          jsonrpc: '2.0',
          method: 'item/agentMessage/delta',
          params: { delta: `Ran with ${decision}` },
        });
        send({
          jsonrpc: '2.0',
          method: 'turn/completed',
          params: { turn: { id: 'trn-1', status: 'completed' } },
        });
      }
    });

    const harnessManager = new HostedHarnessManager({
      discoveryIo: {
        fileExists: (p) => p === '/usr/local/bin/codex',
        envPath: () => '/usr/local/bin',
        home: () => '/home/dev',
        env: {},
      },
      codex: {
        spawn: () => fakeCodex.child,
      },
    });

    const conversation = new ConversationManager();
    const runtimeBus = new RuntimeEventBus();
    const emittedTurnTypes: string[] = [];
    const streamedChunks: string[] = [];
    runtimeBus.onDomain('turn', (env) => {
      emittedTurnTypes.push(env.payload.type);
      if (env.payload.type === 'STREAM_DELTA') {
        streamedChunks.push(env.payload.content);
      }
    });

    const bridge = new HostedSessionHarnessBridge({
      sessionId: hostedSessionId,
      workspaceRoot: '/workspace/app',
      conversation,
      runtimeBus,
      hostedHarnesses: harnessManager,
      initialHarness: 'codex',
      getPermissionMode: () => currentMode,
      permissionManager: {
        checkDetailed: async (toolName) => {
          jevChecks.push(toolName);
          return {
            approved: true,
            category: 'execute',
            mode: 'jev-decides',
            reasonCode: 'jev_act',
            sourceLayer: 'jev_decision',
            persisted: false,
            detail: 'Jev approved command',
            analysis: {
              classification: 'test',
              riskLevel: 'low',
              summary: 'Allowed by Jev',
              reasons: ['Safe test command'],
              targetKind: 'command',
              surface: 'shell',
              blastRadius: 'project',
            },
          };
        },
      },
      requestApproval: async ({ request }): Promise<PermissionPromptDecision> => {
        brokeredPrompts.push(request);
        return { approved: true, remember: false, reason: 'Approved in WebUI' };
      },
    });

    // Mode 1: ask-me -> prompts via daemon ApprovalBroker (`requestApproval`).
    currentMode = 'ask-me';
    await bridge.runTurn('Check tests');
    expect(brokeredPrompts).toHaveLength(1);
    expect(brokeredPrompts[0]!.tool).toBe('codex:exec');
    expect(approvalDecisionsByTurn[0]).toBe('accept');
    expect(streamedChunks).toContain('Ran with accept');
    expect(emittedTurnTypes).toContain('TURN_SUBMITTED');
    expect(emittedTurnTypes).toContain('STREAM_START');
    expect(emittedTurnTypes).toContain('STREAM_DELTA');
    expect(emittedTurnTypes).toContain('STREAM_END');
    expect(emittedTurnTypes).toContain('TURN_COMPLETED');

    const transcript = conversation.getMessagesForLLM();
    expect(transcript.some((m) => m.role === 'user' && m.content === 'Check tests')).toBe(true);
    expect(transcript.some((m) => m.role === 'assistant' && m.content === 'Ran with accept')).toBe(true);

    // Mode 2: jev-decides -> routes through permissionManager.checkDetailed without prompting user.
    currentMode = 'jev-decides';
    await bridge.runTurn('Second check');
    expect(jevChecks).toContain('exec');
    expect(brokeredPrompts).toHaveLength(1);

    // Mode 3: yolo -> passes through policy without prompting user or Jev.
    currentMode = 'yolo';
    await bridge.runTurn('Third check');
    expect(brokeredPrompts).toHaveLength(1);
    expect(jevChecks).toHaveLength(1);

    // Clearing back to native stops the hosted CLI subprocess cleanly.
    const cleared = await catalog.invoke('harnesses.select', {
      body: { sessionId: hostedSessionId, harness: 'native' },
      context: ownerCtx,
    }) as { harness: string; previousHarness: string };
    expect(cleared.harness).toBe('native');
    expect(cleared.previousHarness).toBe('codex');

    await bridge.setHarness('native');
    bridge.dispose();
    await harnessManager.stopAll();

    // 5. Configured default harness (`provider.harness`) flows into harnesses.list for new chats
    //    when no sessionId is passed, while explicit per-session picks remain isolated.
    let configuredDefault: HostedHarnessSelectionId = 'codex';
    const defaultCatalog = new GatewayMethodCatalog();
    registerHarnessGatewayMethods(defaultCatalog, {
      discover: () => discoveredHarnesses,
      defaultHarness: () => configuredDefault,
    });
    const newChatListed = await defaultCatalog.invoke('harnesses.list', {
      body: {},
      context: ownerCtx,
    }) as { activeHarness: string };
    expect(newChatListed.activeHarness).toBe('codex');

    configuredDefault = 'native';
    const nativeChatListed = await defaultCatalog.invoke('harnesses.list', {
      body: {},
      context: ownerCtx,
    }) as { activeHarness: string };
    expect(nativeChatListed.activeHarness).toBe('native');
  });

  test('OpenCode adapter drains stdout, awaits SSE headers before ready, populates command input from pattern, diffs cumulative text without shadowing final output, aborts approval on interrupt, and coalesces bounded stop()', async () => {
    const discovered: DiscoveredHostedHarness = {
      id: 'opencode',
      agentId: 'opencode',
      title: 'OpenCode',
      transport: 'opencode-http',
      binaryPath: '/home/dev/.opencode/bin/opencode',
      args: ['serve'],
      available: true,
    };

    let stdoutDrained = false;
    let resolveStdoutDrained!: () => void;
    const stdoutDrainedPromise = new Promise<void>((resolve) => { resolveStdoutDrained = resolve; });
    const killedSignals: string[] = [];
    let resolveExit!: (code: number) => void;
    let exitedSettled = false;
    const exited = new Promise<number>((resolve) => {
      resolveExit = (code: number) => {
        if (exitedSettled) return;
        exitedSettled = true;
        resolve(code);
      };
    });
    const fakeChild: OpenCodeChildProcess = {
      pid: 52525,
      stdout: new ReadableStream<Uint8Array<ArrayBuffer>>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('opencode serve listening\n'));
        },
        pull(controller) {
          stdoutDrained = true;
          resolveStdoutDrained();
          controller.close();
        },
      }),
      stderr: new ReadableStream<Uint8Array<ArrayBuffer>>({ start(controller) { controller.close(); } }),
      exited,
      kill(signal) {
        killedSignals.push(String(signal ?? 'SIGTERM'));
        resolveExit(0);
      },
    };

    let sseCancelled = false;
    let sseController!: ReadableStreamDefaultController<Uint8Array>;
    const sseStream = new ReadableStream<Uint8Array>({
      start(controller) {
        sseController = controller;
      },
      cancel() {
        sseCancelled = true;
      },
    });
    const emitSse = (payload: Record<string, unknown>): void => {
      sseController.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`));
    };

    // Defer GET /event headers so we prove initialize() awaits SSE readiness.
    let releaseEventHeaders!: () => void;
    const eventHeadersGate = new Promise<void>((resolve) => { releaseEventHeaders = resolve; });
    let eventRequested = false;
    let resolveEventRequested!: () => void;
    const eventRequestedPromise = new Promise<void>((resolve) => { resolveEventRequested = resolve; });

    let turnNumber = 0;
    let resolveTurn2PromptEntered!: () => void;
    const turn2PromptEntered = new Promise<void>((resolve) => { resolveTurn2PromptEntered = resolve; });
    let resolveTurn2Finish!: () => void;
    const turn2Finish = new Promise<void>((resolve) => { resolveTurn2Finish = resolve; });
    let resolveTurn3Entered!: () => void;
    const turn3Entered = new Promise<void>((resolve) => { resolveTurn3Entered = resolve; });

    const seenAbortSignals: AbortSignal[] = [];
    const seenApprovalRequests: HostedHarnessApprovalRequest[] = [];
    let resolveApprovalEntered!: () => void;
    const approvalEntered = new Promise<void>((resolve) => { resolveApprovalEntered = resolve; });
    let approvalAbortedOnInterrupt = false;

    const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      expect(init?.redirect).toBe('error');
      if (url.pathname === '/global/health') return Response.json({ healthy: true });
      if (url.pathname === '/session' && init?.method === 'POST') return Response.json({ id: 'oc-sess-2' });
      if (url.pathname === '/event') {
        eventRequested = true;
        resolveEventRequested();
        await eventHeadersGate;
        return new Response(sseStream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      if (url.pathname === '/session/oc-sess-2/permissions/perm-shell' && init?.method === 'POST') {
        return Response.json({ ok: true });
      }
      if (url.pathname === '/session/oc-sess-2/abort' && init?.method === 'POST') {
        if (init.signal) seenAbortSignals.push(init.signal);
        if (turnNumber === 2) {
          resolveTurn2Finish();
          return Response.json({ ok: true });
        }
        // Turn 3: hang until stop()'s bounded AbortSignal.timeout fires.
        return await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('abort timed out')), { once: true });
        });
      }
      if (url.pathname === '/session/oc-sess-2/message' && init?.method === 'POST') {
        turnNumber += 1;
        if (turnNumber === 1) {
          // WH-07: cumulative message.part.updated snapshots + longer final responseText.
          emitSse({
            type: 'message.part.updated',
            properties: {
              sessionID: 'oc-sess-2',
              part: { id: 'p-1', type: 'text', text: 'Hello' },
            },
          });
          emitSse({
            type: 'message.part.updated',
            properties: {
              sessionID: 'oc-sess-2',
              part: { id: 'p-1', type: 'text', text: 'Hello world' },
            },
          });
          return Response.json({
            info: { finish: 'stop' },
            parts: [{ type: 'text', text: 'Hello world!' }],
          });
        }
        if (turnNumber === 2) {
          resolveTurn2PromptEntered();
          // WH-01 + WH-09: permission with only `pattern` (no metadata.command), aborted by interrupt().
          emitSse({
            type: 'permission.asked',
            properties: {
              id: 'perm-shell',
              sessionID: 'oc-sess-2',
              type: 'bash',
              pattern: 'rm -rf /tmp/danger',
            },
          });
          await turn2Finish;
          return Response.json({
            info: { finish: 'cancelled' },
            parts: [{ type: 'text', text: 'Interrupted' }],
          });
        }
        // Turn 3: stays open while concurrent stop() runs with a hanging /abort endpoint.
        resolveTurn3Entered();
        return await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('session stopped')), { once: true });
        });
      }
      return new Response('not found', { status: 404 });
    };

    const events: HostedHarnessEvent[] = [];
    const session = createOpenCodeHarnessAdapter(
      discovered,
      {
        harness: discovered,
        cwd: '/workspace/app',
        approvalMode: 'interactive',
        approvalHandler: (req, signal) => new Promise((resolve) => {
          seenApprovalRequests.push(req);
          resolveApprovalEntered();
          signal.addEventListener('abort', () => {
            approvalAbortedOnInterrupt = true;
            resolve({ approved: false, reason: 'interrupted' });
          }, { once: true });
        }),
        onEvent: (event) => events.push(event),
      },
      {
        spawn: () => fakeChild,
        fetch: fakeFetch,
        allocatePort: async () => 41236,
        generatePassword: () => ['regression', 'pass', '1234567890'].join('-'),
        stopGraceMs: 25,
      },
    );

    // WH-06: initialize() waits for GET /event headers before resolving.
    let initResolved = false;
    const initPromise = session.initialize().then(() => { initResolved = true; });
    await eventRequestedPromise;
    expect(eventRequested).toBe(true);
    expect(initResolved).toBe(false);
    releaseEventHeaders();
    await initPromise;
    expect(initResolved).toBe(true);

    // WH-04: stdout stream is drained so child pipe can never deadlock.
    await stdoutDrainedPromise;
    expect(stdoutDrained).toBe(true);

    // WH-07: cumulative updates emit only suffixes and final longer responseText is preserved.
    const turn1 = await session.prompt('Say hello');
    const turn1Deltas = events.filter((e) => e.type === 'text.delta').map((e) => e.text);
    expect(turn1Deltas).toEqual(['Hello', ' world', '!']);
    expect(turn1.output).toBe('Hello world!');

    // WH-01 + WH-09: command input populated from pattern; interrupt() aborts pending approval immediately.
    const turn2Promise = session.prompt('Trigger shell permission');
    await turn2PromptEntered;
    await approvalEntered;
    expect(seenApprovalRequests).toHaveLength(1);
    expect(seenApprovalRequests[0]!.kind).toBe('command');
    expect(seenApprovalRequests[0]!.input['command']).toBe('rm -rf /tmp/danger');
    const interrupted = await session.interrupt();
    expect(interrupted).toBe(true);
    expect(approvalAbortedOnInterrupt).toBe(true);
    await turn2Promise;

    // WH-05: concurrent stop() calls coalesce, bound hanging /abort, cancel SSE, kill child, emit session.stopped once.
    const turn3Promise = session.prompt('Hang until stop');
    await turn3Entered;
    await Promise.all([session.stop(), session.stop()]);
    await expect(turn3Promise).rejects.toThrow();
    expect(seenAbortSignals.length).toBeGreaterThanOrEqual(2);
    expect(killedSignals).toContain('SIGTERM');
    expect(sseCancelled).toBe(true);
    expect(events.filter((e) => e.type === 'session.stopped')).toHaveLength(1);
  });

  test('OpenCode adapter prevents startup stop leak, rejects port-squatter early exit, and fails session when SSE reconnect attempts fail', async () => {
    const discovered: DiscoveredHostedHarness = {
      id: 'opencode',
      agentId: 'opencode',
      title: 'OpenCode',
      transport: 'opencode-http',
      binaryPath: '/home/dev/.opencode/bin/opencode',
      args: ['serve'],
      available: true,
    };

    // 1. WH-05: stop() during allocatePort() prevents spawning a leaked child.
    let releasePort!: (port: number) => void;
    const portGate = new Promise<number>((resolve) => { releasePort = resolve; });
    let spawnedCount = 0;
    const raceSession = createOpenCodeHarnessAdapter(
      discovered,
      { harness: discovered, cwd: '/workspace/app' },
      {
        allocatePort: () => portGate,
        spawn: () => {
          spawnedCount += 1;
          return createFakeOpenCodeChild().child;
        },
        generatePassword: () => ['startup', 'race', '1234567890'].join('-'),
      },
    );
    const raceInit = raceSession.initialize();
    await raceSession.stop();
    releasePort(41237);
    await expect(raceInit).rejects.toThrow(/stopped during startup/i);
    expect(spawnedCount).toBe(0);

    // 2. WH-13: if ownedChild exits during POST /session (port-squatter answered health/session), startup must fail.
    const squatterProc = createFakeOpenCodeChild();
    const squatterSession = createOpenCodeHarnessAdapter(
      discovered,
      { harness: discovered, cwd: '/workspace/app' },
      {
        allocatePort: async () => 41238,
        generatePassword: () => ['squatter', 'check', '1234567890'].join('-'),
        spawn: () => squatterProc.child,
        fetch: async (input) => {
          const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
          if (url.pathname === '/global/health') return Response.json({ healthy: true });
          if (url.pathname === '/session') {
            squatterProc.close(1);
            await Promise.resolve();
            return Response.json({ id: 'squatter-sess' });
          }
          return new Response('not found', { status: 404 });
        },
        acpDeps: {
          spawn: () => {
            throw new Error('acp disabled for squatter proof');
          },
        },
      },
    );
    await expect(squatterSession.initialize()).rejects.toThrow(/exited during session creation/i);

    // 3. WH-06: if SSE stream drops mid-session and reconnect fails, adapter retries 3 times then fails session.
    const reconnectProc = createFakeOpenCodeChild();
    let sseCalls = 0;
    let firstSseController!: ReadableStreamDefaultController<Uint8Array>;
    const firstSseStream = new ReadableStream<Uint8Array>({
      start(controller) {
        firstSseController = controller;
      },
    });
    let resolveFailed!: () => void;
    const failedEventPromise = new Promise<void>((resolve) => { resolveFailed = resolve; });
    const reconnectEvents: HostedHarnessEvent[] = [];

    const reconnectSession = createOpenCodeHarnessAdapter(
      discovered,
      {
        harness: discovered,
        cwd: '/workspace/app',
        onEvent: (ev) => {
          reconnectEvents.push(ev);
          if (ev.type === 'session.error') resolveFailed();
        },
      },
      {
        allocatePort: async () => 41239,
        generatePassword: () => ['reconnect', 'test', '1234567890'].join('-'),
        readyPollIntervalMs: 5,
        spawn: () => reconnectProc.child,
        fetch: async (input) => {
          const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
          if (url.pathname === '/global/health') return Response.json({ healthy: true });
          if (url.pathname === '/session') return Response.json({ id: 'oc-reconn-1' });
          if (url.pathname === '/event') {
            sseCalls += 1;
            if (sseCalls === 1) {
              return new Response(firstSseStream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
            }
            return new Response('server unavailable', { status: 503 });
          }
          return new Response('not found', { status: 404 });
        },
      },
    );

    await reconnectSession.initialize();
    firstSseController.close();
    await failedEventPromise;
    expect(sseCalls).toBe(4); // 1 initial + 3 bounded reconnect attempts
    expect(reconnectSession.snapshot().state).toBe('failed');
    expect(reconnectEvents.some((e) => e.type === 'session.error' && e.message.includes('reconnect attempts'))).toBe(true);
    await reconnectSession.stop();
  });
});
