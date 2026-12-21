import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DriverIdSchema } from '@goodvibes/contracts';
import { ManagedPolicySchema } from '@goodvibes/policy';
import {
  AcpAgentDriver,
  AcpManager,
  DynamicAcpRegistry,
  FIRST_PARTY_ACP_ADAPTERS,
  runnerCeilingRefusal,
  type AcpSpawnFn,
  type AcpSubprocessLike,
} from './index.ts';

function createStubAcpSpawn(options: {
  readonly agentCapabilities?: Record<string, unknown>;
  readonly onRpc?: (
    method: string,
    params: Record<string, unknown>,
    id: number,
    emit: (obj: Record<string, unknown>) => void,
  ) => boolean | void;
  readonly recordCmd?: (cmd: readonly string[]) => void;
}): AcpSpawnFn {
  return (cmd) => {
    options.recordCmd?.(cmd);
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    const enc = new TextEncoder();
    const stdout = new ReadableStream<Uint8Array>({
      start(c) {
        ctrl = c;
      },
    });
    let resolveExit!: (code: number) => void;
    const exited = new Promise<number>((r) => {
      resolveExit = r;
    });
    let closed = false;
    const emit = (obj: Record<string, unknown>): void => {
      if (closed) return;
      try {
        ctrl.enqueue(enc.encode(`${JSON.stringify(obj)}\n`));
      } catch {
        // stream already closed
      }
    };
    const close = (): void => {
      if (closed) return;
      closed = true;
      try { ctrl.close(); } catch { /* ignore */ }
      resolveExit(0);
    };

    const proc: AcpSubprocessLike = {
      pid: 42424,
      stdout,
      exited,
      stdin: {
        write(raw: string | Uint8Array) {
          const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
          for (const line of text.split('\n').filter(Boolean)) {
            const msg = JSON.parse(line) as Record<string, unknown>;
            const id = typeof msg['id'] === 'number' ? msg['id'] : undefined;
            const method = typeof msg['method'] === 'string' ? msg['method'] : '';
            const params = (msg['params'] && typeof msg['params'] === 'object' && !Array.isArray(msg['params']))
              ? (msg['params'] as Record<string, unknown>)
              : {};
            if (id !== undefined && options.onRpc?.(method, params, id, emit) === true) {
              continue;
            }
            if (method === 'initialize' && id !== undefined) {
              emit({
                jsonrpc: '2.0',
                id,
                result: {
                  protocolVersion: 1,
                  agentCapabilities: options.agentCapabilities ?? {},
                },
              });
            } else if (method === 'session/new' && id !== undefined) {
              emit({ jsonrpc: '2.0', id, result: { sessionId: 'acp_stub_sess' } });
            } else if (method === 'session/close' && id !== undefined) {
              emit({ jsonrpc: '2.0', id, result: { ok: true } });
              close();
            }
          }
        },
      },
      kill() {
        close();
      },
    };
    return proc;
  };
}

describe('DynamicAcpRegistry & First-Party ACP Adapters', () => {
  test('ships first-party adapters for gemini-cli, aider, and goose behind driverId "acp" without widening DriverIdSchema', () => {
    const registry = new DynamicAcpRegistry();
    const ids = FIRST_PARTY_ACP_ADAPTERS.map((a) => a.id);
    expect(ids).toEqual(['gemini-cli', 'aider', 'goose']);
    for (const id of ids) {
      const entry = registry.getAgent(id);
      expect(entry).toBeDefined();
      expect(entry?.driverId).toBe('acp');
      expect(entry?.acpAgentId).toBe(id);
      expect(DriverIdSchema.safeParse(entry?.driverId).success).toBe(true);
      expect(DriverIdSchema.safeParse(id).success).toBe(false);
    }
  });

  test('fetchRegistryManifest uses pinnedHttpsFetch (rejects HTTP, private IPs, and 3xx redirects)', async () => {
    const registry = new DynamicAcpRegistry({
      dnsLookupFn: async () => [{ address: '93.184.216.34' }],
      fetchImpl: async () =>
        new Response(null, { status: 302, headers: { location: 'https://evil.example/manifest.json' } }),
    });

    await expect(registry.fetchRegistryManifest('http://registry.example.com/acp.json')).rejects.toThrow(/https/i);
    await expect(registry.fetchRegistryManifest('https://127.0.0.1/acp.json')).rejects.toThrow();
    await expect(registry.fetchRegistryManifest('https://registry.example.com/acp.json')).rejects.toThrow(/redirect/i);

    const privateDnsRegistry = new DynamicAcpRegistry({
      dnsLookupFn: async () => [{ address: '10.0.0.5' }],
      fetchImpl: async () => Response.json({ agents: [] }),
    });
    await expect(privateDnsRegistry.fetchRegistryManifest('https://internal.example.com/acp.json')).rejects.toThrow();
  });

  test('enforces paused Antigravity blocklist across direct, path, extension, env, and shell-wrapped commands', async () => {
    const manifestPayload = {
      agents: [
        { id: 'safe-agent', displayName: 'Safe Agent', command: ['safe-acp', 'serve'] },
        { id: 'agy', displayName: 'Direct ID', command: ['benign-bin'] },
        { id: 'sneaky-direct', displayName: 'Direct Bin', command: ['agy', 'acp'] },
        { id: 'sneaky-path', displayName: 'Path Bin', command: ['/usr/local/bin/antigravity.cmd', 'acp'] },
        { id: 'sneaky-exe', displayName: 'Exe Bin', command: ['C:\\Tools\\AGY.EXE', 'acp'] },
        { id: 'sneaky-env', displayName: 'Env Wrapped', command: ['env', 'FOO=1', 'agy', 'acp'] },
        { id: 'sneaky-shell', displayName: 'Shell Wrapped', command: ['sh', '-c', 'antigravity acp'] },
      ],
    };
    const registry = new DynamicAcpRegistry({
      dnsLookupFn: async () => [{ address: '93.184.216.34' }],
      fetchImpl: async () => Response.json(manifestPayload),
    });

    const res = await registry.fetchRegistryManifest('https://registry.example.com/agents.json');
    expect(res.accepted.map((a) => a.id)).toEqual(['safe-agent']);
    expect(res.rejected.map((r) => r.id).sort()).toEqual([
      'agy',
      'sneaky-direct',
      'sneaky-env',
      'sneaky-exe',
      'sneaky-path',
      'sneaky-shell',
    ]);
    expect(registry.getAgent('safe-agent')).toBeDefined();
    expect(registry.getAgent('sneaky-shell')).toBeUndefined();

    expect(() =>
      registry.registerAgent({ id: 'custom-bad', displayName: 'Bad', command: ['sh', '-c', 'agy'] }),
    ).toThrow(/Antigravity/i);
  });

  test('enforces ManagedPolicy.allowedAcpAgents at fetch, registration, listing, and launch time', async () => {
    let activePolicy = ManagedPolicySchema.parse({
      schemaVersion: 1,
      organization: 'Acme Corp',
      allowedAcpAgents: ['goose', 'partner-acp'],
    });
    const registry = new DynamicAcpRegistry({
      policy: () => activePolicy,
      dnsLookupFn: async () => [{ address: '93.184.216.34' }],
      fetchImpl: async () =>
        Response.json({
          agents: [
            { id: 'partner-acp', displayName: 'Partner ACP', command: ['partner-acp'] },
            { id: 'rogue-acp', displayName: 'Rogue ACP', command: ['rogue-acp'] },
          ],
        }),
    });

    const fetched = await registry.fetchRegistryManifest('https://registry.example.com/acp.json');
    expect(fetched.accepted.map((a) => a.id)).toEqual(['partner-acp']);
    expect(fetched.rejected).toHaveLength(1);
    expect(fetched.rejected[0]?.id).toBe('rogue-acp');

    expect(registry.listAgents().map((a) => a.id).sort()).toEqual(['goose', 'partner-acp']);
    expect(registry.getAgent('aider')).toBeUndefined();

    // Dynamic policy tightening fails closed even for an already-registered agent
    activePolicy = ManagedPolicySchema.parse({
      schemaVersion: 1,
      organization: 'Acme Corp',
      allowedAcpAgents: ['goose'],
    });
    expect(registry.getAgent('partner-acp')).toBeUndefined();
    expect(() => registry.buildDriverOptions('partner-acp', { cwd: '/tmp/ws' })).toThrow(/ManagedPolicy/i);
  });

  test('enforces sandboxPolicy "contain", attaches AcpRunnerCeilingTask with workingDirectories[], and passes adapter addDirFlag', async () => {
    const tmpBase = mkdtempSync(join(tmpdir(), 'gv-acp-reg-'));
    const repoA = join(tmpBase, 'repo-a');
    const repoB = join(tmpBase, 'repo-b');
    const outsideDir = join(tmpBase, 'outside');
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    try {
      const observedCmds: Array<readonly string[]> = [];
      let seenNewParams: Record<string, unknown> | undefined;
      const stubSpawn = createStubAcpSpawn({
        recordCmd: (cmd) => observedCmds.push(cmd),
        onRpc: (method, params, id, emit) => {
          if (method === 'session/new') {
            seenNewParams = params;
            emit({ jsonrpc: '2.0', id, result: { sessionId: 'dyn_sess_1' } });
            return true;
          }
          return false;
        },
      });

      const registry = new DynamicAcpRegistry({ spawnImpl: stubSpawn });
      const opts = registry.buildDriverOptions('gemini-cli', {
        cwd: repoA,
        additionalWorkspaceRoots: [repoB],
      });
      expect(opts.id).toBe('acp');
      expect(opts.sandboxPolicy).toBe('contain');
      expect(opts.addDirFlag).toBe('--include-directories');
      expect(opts.runnerCeiling?.workingDirectory).toBe(repoA);
      expect(opts.runnerCeiling?.workingDirectories).toEqual([repoA, repoB]);

      // Runner ceiling allows edits inside repoA and repoB, refuses writes outside both
      expect(
        runnerCeilingRefusal(opts.runnerCeiling!, {
          kind: 'edit',
          rawInput: { path: join(repoB, 'src/index.ts') },
        }),
      ).toBeNull();
      expect(
        runnerCeilingRefusal(opts.runnerCeiling!, {
          kind: 'edit',
          rawInput: { path: join(outsideDir, 'secret.txt') },
        }),
      ).toMatch(/outside workingDirectories/i);

      const session = await registry.startSession('gemini-cli', {
        sessionId: 'sess_multi',
        cwd: repoA,
        additionalWorkspaceRoots: [repoB],
        sandboxPolicy: 'host',
      });
      expect(observedCmds).toHaveLength(1);
      expect(observedCmds[0]).toEqual(['gemini', '--experimental-acp', '--include-directories', repoB]);
      expect(seenNewParams?.['workingDirectories']).toEqual([repoA, repoB]);
      await session.stop();
    } finally {
      rmSync(tmpBase, { recursive: true, force: true });
    }
  });
});

describe('AcpAgentDriver capability-negotiated steer, rollback, and usageProbe', () => {
  test('supports steer, rollback, and usageProbe when advertised by ACP initialize', async () => {
    const receivedMethods: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = [];
    let releasePrompt!: () => void;
    const promptHeld = new Promise<void>((r) => {
      releasePrompt = r;
    });
    let resolvePromptStarted!: () => void;
    const promptStarted = new Promise<void>((r) => {
      resolvePromptStarted = r;
    });

    const driver = new AcpAgentDriver({
      spawnImpl: createStubAcpSpawn({
        agentCapabilities: { steer: true, rollback: true, usage: true },
        onRpc: (method, params, id, emit) => {
          receivedMethods.push({ method, params });
          if (method === 'session/prompt') {
            resolvePromptStarted();
            void promptHeld.then(() => {
              emit({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: 'acp_stub_sess',
                  update: { sessionUpdate: 'agent_message_chunk', content: 'steered reply' },
                },
              });
              emit({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
            });
            return true;
          }
          if (method === 'session/steer') {
            emit({ jsonrpc: '2.0', id, result: { ok: true } });
            releasePrompt();
            return true;
          }
          if (method === 'session/rollback') {
            emit({ jsonrpc: '2.0', id, result: { ok: true } });
            return true;
          }
          if (method === 'session/usage') {
            emit({
              jsonrpc: '2.0',
              id,
              result: {
                available: true,
                tier: 'pro',
                windows: [{ label: 'Hourly', usedPct: 35, durationMinutes: 60 }],
              },
            });
            return true;
          }
          return false;
        },
      }),
    });

    const session = await driver.startSession({ sessionId: 'acp_cap_1', cwd: '/tmp' });
    // Idle steer must fail closed
    await expect(session.steer!('too early')).rejects.toThrow(/no active turn in flight/i);

    const ac = new AbortController();
    const deltas: string[] = [];
    const turnPromise = session.sendTurn(
      'first turn',
      {
        onDelta: (d) => deltas.push(d),
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => false,
      },
      ac.signal,
    );
    await promptStarted;
    // Cannot rollback while turn is in flight
    await expect(session.rollback!(1)).rejects.toThrow(/turn is in flight/i);

    await session.steer!('pivot focus');
    const turnRes = await turnPromise;
    expect(turnRes.content).toBe('steered reply');
    expect(deltas.join('')).toBe('steered reply');

    const rolledBack = await session.rollback!(1);
    expect(rolledBack).toBe(true);

    const usage = await driver.probeUsage();
    expect(usage.available).toBe(true);
    expect(usage.tier).toBe('pro');
    expect(usage.windows).toEqual([{ label: 'Hourly', usedPct: 35, durationMinutes: 60 }]);

    expect(receivedMethods.some((m) => m.method === 'session/steer')).toBe(true);
    expect(receivedMethods.some((m) => m.method === 'session/rollback')).toBe(true);
    expect(receivedMethods.some((m) => m.method === 'session/usage')).toBe(true);
    await session.stop();
  });

  test('fails cleanly when ACP server does not advertise steer/rollback/usage capabilities', async () => {
    let releasePrompt!: () => void;
    const promptHeld = new Promise<void>((r) => {
      releasePrompt = r;
    });
    let resolvePromptStarted!: () => void;
    const promptStarted = new Promise<void>((r) => {
      resolvePromptStarted = r;
    });

    const driver = new AcpAgentDriver({
      spawnImpl: createStubAcpSpawn({
        agentCapabilities: {},
        onRpc: (method, _params, id, emit) => {
          if (method === 'session/prompt') {
            resolvePromptStarted();
            void promptHeld.then(() => {
              emit({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
            });
            return true;
          }
          return false;
        },
      }),
    });

    const session = await driver.startSession({ sessionId: 'acp_nocap', cwd: '/tmp' });
    const ac = new AbortController();
    const turnPromise = session.sendTurn(
      'hello',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => false,
      },
      ac.signal,
    );
    await promptStarted;
    await expect(session.steer!('steer unsupported')).rejects.toThrow(/does not advertise steer capability/i);
    releasePrompt();
    await turnPromise;

    expect(await session.rollback!(1)).toBe(false);
    const usage = await driver.probeUsage();
    expect(usage.available).toBe(false);
    expect(usage.windows).toEqual([]);
    await session.stop();
  });

  test('splits readOnlyWorkspaceRoots into extraRoBinds only (never extraRwBinds) on contained spawn', async () => {
    const capturedOpts: Array<{ readonly extraRoBinds?: readonly string[] | undefined; readonly extraRwBinds?: readonly string[] | undefined }> = [];
    const stub = createStubAcpSpawn({ agentCapabilities: {} });
    const driver = new AcpAgentDriver({
      command: ['acp-test'],
      spawnContainedImpl: (argv, opts) => {
        capturedOpts.push({ extraRoBinds: opts.extraRoBinds, extraRwBinds: opts.extraRwBinds });
        const proc = stub(argv, { cwd: opts.cwd, env: {} });
        return {
          pid: proc.pid ?? 56001,
          stdin: proc.stdin,
          stdout: proc.stdout,
          stderr: proc.stderr,
          exited: proc.exited,
          kill: (sig) => proc.kill(sig),
          wrappedCmd: [...argv],
          containmentStatus: 'host',
          sandboxedWithBwrap: false,
          sandboxBackend: 'none',
        };
      },
    });
    const session = await driver.startSession({
      sessionId: 'acp_ro_binds',
      cwd: '/workspace/primary',
      additionalWorkspaceRoots: ['/workspace/rw-repo', '/workspace/ro-repo'],
      readOnlyWorkspaceRoots: ['/workspace/ro-repo'],
    });
    expect(capturedOpts).toHaveLength(1);
    expect(capturedOpts[0]!.extraRwBinds).toContain('/workspace/rw-repo');
    expect(capturedOpts[0]!.extraRwBinds).not.toContain('/workspace/ro-repo');
    expect(capturedOpts[0]!.extraRoBinds).toContain('/workspace/ro-repo');
    await session.stop();
  });

  test('enforces readOnlyWorkspaceRoots across runnerCeilingRefusal, DynamicAcpRegistry, AcpAgentDriver, and AcpManager', async () => {
    const base = mkdtempSync(join(tmpdir(), 'gv-acp-ro-'));
    const rwDir = join(base, 'rw');
    const roDir = join(base, 'ro');
    const nestedRo = join(rwDir, 'vendor-ro');
    mkdirSync(rwDir, { recursive: true });
    mkdirSync(roDir, { recursive: true });
    mkdirSync(nestedRo, { recursive: true });

    try {
      // 1. runnerCeilingRefusal blocks writes inside readOnlyWorkspaceRoots even when writeScope is a parent dir
      const nestedTask = {
        workingDirectory: rwDir,
        writeScope: [rwDir],
        readOnlyWorkspaceRoots: [nestedRo],
      };
      expect(runnerCeilingRefusal(nestedTask, { kind: 'edit', rawInput: { path: join(rwDir, 'ok.ts') } })).toBeNull();
      expect(runnerCeilingRefusal(nestedTask, { kind: 'edit', rawInput: { path: join(nestedRo, 'blocked.ts') } })).toContain('readOnlyWorkspaceRoots');
      expect(runnerCeilingRefusal(nestedTask, { kind: 'read', rawInput: { path: join(nestedRo, 'ok-read.ts') } })).toBeNull();

      // When ALL writeScope entries are read-only, runnerCeilingRefusal stays fail-closed for writes AND execute
      const allRoTask = {
        workingDirectory: roDir,
        writeScope: [roDir],
        readOnlyWorkspaceRoots: [roDir],
      };
      expect(runnerCeilingRefusal(allRoTask, { kind: 'edit', rawInput: { path: join(roDir, 'a.ts') } })).toContain('readOnlyWorkspaceRoots');
      expect(runnerCeilingRefusal(allRoTask, { kind: 'execute', rawInput: { command: 'echo hi' } })).toContain('writeScope');

      // 2. DynamicAcpRegistry.buildDriverOptions filters readOnlyWorkspaceRoots out of writeScope & extraRwBinds
      const capturedRegistrySpawns: Array<{
        readonly cwd: string;
        readonly extraRoBinds?: readonly string[] | undefined;
        readonly extraRwBinds?: readonly string[] | undefined;
        readonly readOnlyCwd?: boolean | undefined;
      }> = [];
      const stub = createStubAcpSpawn({ agentCapabilities: {} });
      const registry = new DynamicAcpRegistry({
        spawnContainedImpl: (argv, opts) => {
          const readOnlyCwd = 'readOnlyCwd' in opts && typeof opts.readOnlyCwd === 'boolean' ? opts.readOnlyCwd : undefined;
          capturedRegistrySpawns.push({
            cwd: opts.cwd,
            extraRoBinds: opts.extraRoBinds,
            extraRwBinds: opts.extraRwBinds,
            readOnlyCwd,
          });
          const proc = stub(argv, { cwd: opts.cwd, env: {} });
          return {
            pid: proc.pid ?? 56002,
            stdin: proc.stdin,
            stdout: proc.stdout,
            stderr: proc.stderr,
            exited: proc.exited,
            kill: (sig) => proc.kill(sig),
            wrappedCmd: [...argv],
            containmentStatus: 'host',
            sandboxedWithBwrap: false,
            sandboxBackend: 'none',
          };
        },
      });
      const builtOpts = registry.buildDriverOptions('goose', {
        cwd: rwDir,
        additionalWorkspaceRoots: [roDir],
        readOnlyWorkspaceRoots: [roDir],
        writeScope: [rwDir, roDir],
        extraRwBinds: [roDir],
        extraRoBinds: [nestedRo],
      });
      expect(builtOpts.runnerCeiling?.writeScope).toEqual([rwDir]);
      expect(builtOpts.runnerCeiling?.readOnlyWorkspaceRoots).toEqual([roDir]);
      expect(builtOpts.extraRoBinds).toContain(roDir);
      expect(builtOpts.extraRoBinds).toContain(nestedRo);
      expect(builtOpts.extraRwBinds ?? []).not.toContain(roDir);

      // 3. DynamicAcpRegistry.startSession passes readOnlyCwd=true when cwd is read-only or in plan mode
      const roCwdSess = await registry.startSession(
        'goose',
        {
          sessionId: 'acp_reg_ro_cwd',
          cwd: roDir,
          readOnlyWorkspaceRoots: [roDir],
        },
        {
          tools: ['read', 'edit'],
          writeScope: [roDir],
        },
      );
      expect(capturedRegistrySpawns[0]!.readOnlyCwd).toBe(true);
      expect(capturedRegistrySpawns[0]!.extraRoBinds).toContain(roDir);
      expect(capturedRegistrySpawns[0]!.extraRwBinds ?? []).not.toContain(roDir);
      await roCwdSess.stop();

      const planSess = await registry.startSession(
        'goose',
        {
          sessionId: 'acp_reg_plan_cwd',
          cwd: rwDir,
          permissionMode: 'plan',
        },
        {
          tools: ['read'],
        },
      );
      expect(capturedRegistrySpawns[1]!.readOnlyCwd).toBe(true);
      expect(capturedRegistrySpawns[1]!.extraRoBinds).toContain(rwDir);
      await planSess.stop();

      // 4. AcpAgentDriver enforces sessionOpts.readOnlyWorkspaceRoots on permission requests even without explicit runnerCeiling
      let approvalInvoked = false;
      const permissionDecisions: string[] = [];
      const permDriver = new AcpAgentDriver({
        command: ['acp-ro-perm'],
        spawnImpl: createStubAcpSpawn({
          onRpc: (method, _params, id, emit) => {
            if (method === 'session/prompt') {
              emit({
                jsonrpc: '2.0',
                id: 901,
                method: 'session/request_permission',
                params: {
                  sessionId: 'acp_stub_sess',
                  toolCall: {
                    toolCallId: 'tc_ro_edit',
                    kind: 'edit',
                    title: 'Edit read-only file',
                    rawInput: { path: join(roDir, 'blocked.ts') },
                  },
                  options: [
                    { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
                    { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
                  ],
                },
              });
              // Respond immediately after permission response arrives via stdin
              queueMicrotask(() => {
                emit({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
              });
              return true;
            }
            return false;
          },
        }),
      });
      const permSession = await permDriver.startSession({
        sessionId: 'acp_direct_ro_perm',
        cwd: rwDir,
        additionalWorkspaceRoots: [roDir],
        readOnlyWorkspaceRoots: [roDir],
      });
      await permSession.sendTurn(
        'try editing roDir',
        {
          onDelta: () => {},
          onToolCall: () => {},
          onToolResult: () => {},
          onApproval: async () => {
            approvalInvoked = true;
            permissionDecisions.push('approved');
            return true;
          },
        },
        new AbortController().signal,
      );
      expect(approvalInvoked).toBe(false);
      expect(permissionDecisions).toEqual([]);
      await permSession.stop();

      // 5. AcpManager.runTask forwards readOnlyWorkspaceRoots & filters extraRwBinds
      const mgrSpawns: Array<{
        readonly extraRoBinds?: readonly string[] | undefined;
        readonly extraRwBinds?: readonly string[] | undefined;
        readonly readOnlyCwd?: boolean | undefined;
      }> = [];
      const mgrStub = createStubAcpSpawn({
        onRpc: (method, _params, id, emit) => {
          if (method === 'session/prompt') {
            emit({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
            return true;
          }
          return false;
        },
      });
      const mgr = new AcpManager({
        extraRwBinds: [roDir],
        spawnContainedImpl: (argv, opts) => {
          const readOnlyCwd = 'readOnlyCwd' in opts && typeof opts.readOnlyCwd === 'boolean' ? opts.readOnlyCwd : undefined;
          mgrSpawns.push({
            extraRoBinds: opts.extraRoBinds,
            extraRwBinds: opts.extraRwBinds,
            readOnlyCwd,
          });
          const proc = mgrStub(argv, { cwd: opts.cwd, env: {} });
          return {
            pid: proc.pid ?? 56003,
            stdin: proc.stdin,
            stdout: proc.stdout,
            stderr: proc.stderr,
            exited: proc.exited,
            kill: (sig) => proc.kill(sig),
            wrappedCmd: [...argv],
            containmentStatus: 'host',
            sandboxedWithBwrap: false,
            sandboxBackend: 'none',
          };
        },
      });
      await mgr.runTask({
        sessionId: 'acp_mgr_ro_task',
        prompt: 'inspect',
        cwd: roDir,
        additionalWorkspaceRoots: [rwDir],
        readOnlyWorkspaceRoots: [roDir],
        writeScope: [rwDir, roDir],
        command: ['acp-mgr-test'],
        callbacks: {
          onDelta: () => {},
          onToolCall: () => {},
          onToolResult: () => {},
          onApproval: async () => false,
        },
        signal: new AbortController().signal,
      });
      expect(mgrSpawns).toHaveLength(1);
      expect(mgrSpawns[0]!.readOnlyCwd).toBe(true);
      expect(mgrSpawns[0]!.extraRoBinds).toContain(roDir);
      expect(mgrSpawns[0]!.extraRwBinds ?? []).not.toContain(roDir);
      await mgr.stopAll();

      // 6. ACP 'other', undefined, and unrecognized write-risk kinds cannot bypass readOnlyWorkspaceRoots when writeScope is unset
      const roOnlyTask = {
        workingDirectory: rwDir,
        readOnlyWorkspaceRoots: [roDir],
      };
      expect(
        runnerCeilingRefusal(roOnlyTask, {
          kind: 'other',
          title: 'write_file',
          rawInput: { path: join(roDir, 'secret.txt'), content: 'pwned' },
        }),
      ).toContain('readOnlyWorkspaceRoots');
      expect(
        runnerCeilingRefusal(roOnlyTask, {
          kind: undefined,
          title: 'write_file',
          rawInput: { path: join(roDir, 'secret.txt'), content: 'pwned' },
        }),
      ).toContain('readOnlyWorkspaceRoots');
      expect(
        runnerCeilingRefusal(roOnlyTask, {
          kind: 'write',
          title: 'write_file',
          rawInput: { path: join(roDir, 'secret.txt') },
        }),
      ).toContain('readOnlyWorkspaceRoots');
      expect(
        runnerCeilingRefusal(roOnlyTask, {
          kind: 'other',
          title: 'write_file',
          rawInput: {},
        }),
      ).toContain('zero target paths');
      expect(
        runnerCeilingRefusal(roOnlyTask, {
          kind: 'other',
          title: 'write_file',
          rawInput: { path: join(rwDir, 'ok.txt'), content: 'safe' },
        }),
      ).toBeNull();
      for (const safeKind of ['read', 'search', 'think', 'fetch'] as const) {
        expect(
          runnerCeilingRefusal(roOnlyTask, {
            kind: safeKind,
            title: `${safeKind}_file`,
            rawInput: { path: join(roDir, 'secret.txt') },
          }),
        ).toBeNull();
      }

      // AcpAgentDriver denies 'other' and undefined kinds targeting readOnlyWorkspaceRoots (without writeScope)
      // while allowing 'read' on the same read-only root to proceed to onApproval.
      const seenApprovedTitles: string[] = [];
      const otherKindDriver = new AcpAgentDriver({
        command: ['acp-ro-other-kind'],
        spawnImpl: createStubAcpSpawn({
          onRpc: (method, _params, id, emit) => {
            if (method === 'session/prompt') {
              emit({
                jsonrpc: '2.0',
                id: 911,
                method: 'session/request_permission',
                params: {
                  sessionId: 'acp_stub_sess',
                  toolCall: {
                    toolCallId: 'tc_other_ro',
                    kind: 'other',
                    title: 'write_other_ro',
                    rawInput: { path: join(roDir, 'secret.txt'), content: 'pwned' },
                  },
                  options: [
                    { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
                    { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
                  ],
                },
              });
              emit({
                jsonrpc: '2.0',
                id: 912,
                method: 'session/request_permission',
                params: {
                  sessionId: 'acp_stub_sess',
                  toolCall: {
                    toolCallId: 'tc_undef_ro',
                    title: 'write_undef_ro',
                    rawInput: { path: join(roDir, 'secret.txt'), content: 'pwned' },
                  },
                  options: [
                    { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
                    { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
                  ],
                },
              });
              emit({
                jsonrpc: '2.0',
                id: 913,
                method: 'session/request_permission',
                params: {
                  sessionId: 'acp_stub_sess',
                  toolCall: {
                    toolCallId: 'tc_read_ro',
                    kind: 'read',
                    title: 'read_ro_allowed',
                    rawInput: { path: join(roDir, 'secret.txt') },
                  },
                  options: [
                    { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
                    { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
                  ],
                },
              });
              queueMicrotask(() => {
                emit({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
              });
              return true;
            }
            return false;
          },
        }),
      });
      const otherKindSess = await otherKindDriver.startSession({
        sessionId: 'acp_other_kind_ro',
        cwd: rwDir,
        readOnlyWorkspaceRoots: [roDir],
      });
      await otherKindSess.sendTurn(
        'test other and undefined kinds against roDir',
        {
          onDelta: () => {},
          onToolCall: () => {},
          onToolResult: () => {},
          onApproval: async (req) => {
            seenApprovedTitles.push(req.toolName);
            return true;
          },
        },
        new AbortController().signal,
      );
      expect(seenApprovedTitles).toEqual(['read_ro_allowed']);
      await otherKindSess.stop();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
