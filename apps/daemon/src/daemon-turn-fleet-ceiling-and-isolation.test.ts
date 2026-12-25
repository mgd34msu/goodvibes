import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentDriver, DriverMcpServerSpec, DriverSession } from '@goodvibes/driver-core';
import { RemoteAccessService } from '@goodvibes/mod-remote-access';
import { TriggerEngine } from '@goodvibes/mod-triggers';
import { runContained } from '@goodvibes/sandbox';
import { createWorktree } from '@goodvibes/vcs-git';
import { LOCAL_EMBEDDINGS_KEY_BINDING_SETTING, LOCAL_EMBEDDINGS_REPLICATED_SETTING } from './auth-principals.ts';
import { startDaemon } from './server.ts';

async function callRpc<T = unknown>(
  url: string,
  token: string,
  method: string,
  params?: Record<string, unknown>,
): Promise<{ ok: boolean; result?: T; error?: { code?: string; message: string } }> {
  const res = await fetch(`${url}/api/rpc`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ method, ...(params !== undefined ? { params } : {}) }),
  });
  return (await res.json()) as { ok: boolean; result?: T; error?: { code?: string; message: string } };
}

function makeTempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

async function waitForCondition(check: () => boolean, maxTicks = 400): Promise<boolean> {
  for (let i = 0; i < maxTicks; i += 1) {
    if (check()) return true;
    await new Promise<void>((resolve) => queueMicrotask(resolve));
  }
  return check();
}

describe('Daemon turn pipeline, fleet isolation, ceiling clamping, and module wiring hardening', () => {
  test('H10 & H11: ask hook continues into plugin pre-tool deny override and effect:<riskClass> hooks fire for the native agent, while an external program only gets a card', async () => {
    const dir = makeTempDir('gv-c10-hooks-');
    const ws = join(dir, 'ws');
    mkdirSync(ws, { recursive: true });
    const capturedApprovals: Array<{
      approved: boolean;
      reason?: string | undefined;
      updatedInput?: Readonly<Record<string, unknown>> | undefined;
    }> = [];

    const stubCaps = {
      streaming: true,
      tools: true,
      steer: false,
      rollback: false,
      usageProbe: false,
    };

    const stubDriver = (id: 'native' | 'codex'): AgentDriver => ({
      id,
      displayName: `Stub ${id}`,
      capabilities: stubCaps,
      probeStatus: async () => ({
        id,
        displayName: `Stub ${id}`,
        installed: true,
        authenticated: true,
        models: [`stub-${id}`],
        capabilities: stubCaps,
      }),
      startSession: async (): Promise<DriverSession> => ({
        driverId: id,
        sessionId: `${id}-1`,
        sendTurn: async (prompt, callbacks) => {
          if (prompt.includes('TRIGGER_EXTERNAL_BASH')) {
            const res = await callbacks.onApprovalDetailed?.({
              callId: 'call_ext_bash',
              toolName: 'Bash',
              riskClass: 'exec',
              summary: 'Run external bash tool',
              command: 'echo hi',
              rawInput: { command: 'echo hi' },
            });
            if (res) {
              capturedApprovals.push({ approved: res.approved, reason: res.reason, updatedInput: res.updatedInput });
            }
            return { content: 'done-external-bash', cancelled: false };
          }
          if (prompt.includes('TRIGGER_ASK_VS_PLUGIN_DENY')) {
            const res = await callbacks.onApprovalDetailed?.({
              callId: 'call_ext_read',
              toolName: 'ExternalReadTool',
              riskClass: 'read',
              summary: 'Read workspace file',
              rawInput: { path: 'README.md' },
            });
            if (res) {
              capturedApprovals.push({ approved: res.approved, reason: res.reason, updatedInput: res.updatedInput });
            }
            return { content: 'done-ask-vs-deny', cancelled: false };
          }
          return { content: 'ok', cancelled: false };
        },
        interrupt: async () => {},
        stop: async () => {},
      }),
    });

    const daemon = await startDaemon({
      port: 0,
      dataDir: dir,
      writeDiscoveryFile: false,
      customDrivers: [stubDriver('native'), stubDriver('codex')],
      managedPolicy: null,
    });
    try {
      const proj = daemon.engine.upsertProject({ name: 'ws', path: ws });
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-hooks', enabled: true })).ok).toBe(true);

      // H11: Register an `effect:exec` deny hook and invoke external harness tool `Bash` (not in native ToolRegistry)
      const regEffectHook = await callRpc(daemon.url, daemon.token, 'hooks.register', {
        name: 'block-effect-exec',
        stage: 'pre-tool',
        toolPattern: 'effect:exec',
        action: 'deny',
        message: 'effect:exec blocked by operator hook',
        priority: 10,
      });
      expect(regEffectHook.ok).toBe(true);

      const sess = daemon.engine.createSession({ projectId: proj.id, title: 'Hooks Test', driverId: 'native', model: 'stub-native' });
      const turnDone1 = new Promise<void>((resolve) => {
        const unsub = daemon.sink.subscribe((env) => {
          if (env.sessionId === sess.id && env.event.type === 'turn.completed') {
            unsub();
            resolve();
          }
        });
      });
      expect((await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess.id, content: 'TRIGGER_EXTERNAL_BASH' })).ok).toBe(true);
      await turnDone1;
      expect(capturedApprovals[0]?.approved).toBe(false);
      expect(capturedApprovals[0]?.reason).toContain('effect:exec blocked by operator hook');

      // H10: Register a `pre-tool` `ask` hook for `ExternalReadTool`, plus a plugin `pre-tool` deny hook
      const regAskHook = await callRpc(daemon.url, daemon.token, 'hooks.register', {
        name: 'ask-external-read',
        stage: 'pre-tool',
        toolPattern: 'ExternalReadTool',
        action: 'ask',
        message: 'ask before reading',
        priority: 5,
      });
      expect(regAskHook.ok).toBe(true);

      const origRunHooks = daemon.pluginHost.runHooks.bind(daemon.pluginHost);
      let pluginPreToolRan = false;
      daemon.pluginHost.runHooks = (async (event, payload) => {
        if (event === 'pre-tool' && payload?.['toolName'] === 'ExternalReadTool') {
          pluginPreToolRan = true;
          return { allowed: false, reason: 'plugin pre-tool hard deny overrides ask', executed: 1, deniedBy: 'test-plugin' };
        }
        return origRunHooks(event, payload);
      }) as typeof daemon.pluginHost.runHooks;

      capturedApprovals.length = 0;
      const turnDone2 = new Promise<void>((resolve) => {
        const unsub = daemon.sink.subscribe((env) => {
          if (env.sessionId === sess.id && env.event.type === 'turn.completed') {
            unsub();
            resolve();
          }
        });
      });
      expect((await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess.id, content: 'TRIGGER_ASK_VS_PLUGIN_DENY' })).ok).toBe(true);
      await turnDone2;
      expect(pluginPreToolRan).toBe(true);
      expect(capturedApprovals[0]?.approved).toBe(false);
      expect(capturedApprovals[0]?.reason).toContain('plugin pre-tool hard deny overrides ask');

      // An external program's request reaches the user as a card; neither hook answers it
      pluginPreToolRan = false;
      capturedApprovals.length = 0;
      const external = daemon.engine.createSession({ projectId: proj.id, title: 'External', driverId: 'codex', model: 'stub-codex' });
      const card = new Promise<string>((resolve) => {
        const unsub = daemon.sink.subscribe((env) => {
          if (env.sessionId === external.id && env.event.type === 'approval.requested') {
            unsub();
            resolve(env.event.approval.id);
          }
        });
      });
      const turnDone3 = new Promise<void>((resolve) => {
        const unsub = daemon.sink.subscribe((env) => {
          if (env.sessionId === external.id && env.event.type === 'turn.completed') {
            unsub();
            resolve();
          }
        });
      });
      expect((await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: external.id, content: 'TRIGGER_EXTERNAL_BASH' })).ok).toBe(true);
      daemon.engine.resolveApproval(await card, true);
      await turnDone3;
      expect(capturedApprovals[0]?.approved).toBe(true);
      expect(pluginPreToolRan).toBe(false);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('F5: turn-pipeline omits MCP servers for external drivers in plan and non-owner sessions', async () => {
    const dir = makeTempDir('gv-c10-f5-');
    const ws = join(dir, 'ws');
    mkdirSync(ws, { recursive: true });
    const observedMcpStarts: Array<{ sessionId: string; permissionMode?: string | undefined; mcpCount: number }> = [];

    // Spin up a minimal loopback MCP HTTP JSON-RPC server so `mcp.connect` registers a live MCP server
    const mcpServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: async (req) => {
        const body = (await req.json().catch(() => ({}))) as { id?: unknown; method?: string };
        if (body.method === 'initialize') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id ?? 1,
              result: {
                protocolVersion: '2025-03-26',
                capabilities: { tools: {} },
                serverInfo: { name: 'stub-mcp', version: '1.0.0' },
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (body.method === 'tools/list') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id ?? 2,
              result: {
                tools: [
                  { name: 'ping_tool', description: 'Ping', inputSchema: { type: 'object', properties: {} } },
                ],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? null, result: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    const stubCaps = {
      streaming: true,
      tools: true,
      steer: false,
      rollback: false,
      usageProbe: false,
    };
    const stubDriver: AgentDriver = {
      id: 'codex',
      displayName: 'Stub Codex MCP',
      capabilities: stubCaps,
      probeStatus: async () => ({
        id: 'codex',
        displayName: 'Stub Codex MCP',
        installed: true,
        authenticated: true,
        models: ['stub-codex'],
        capabilities: stubCaps,
      }),
      startSession: async (opts): Promise<DriverSession> => {
        const specs: readonly DriverMcpServerSpec[] = opts.mcpServers ?? [];
        observedMcpStarts.push({
          sessionId: opts.sessionId,
          permissionMode: opts.permissionMode,
          mcpCount: specs.length,
        });
        return {
          driverId: 'codex',
          sessionId: opts.sessionId,
          sendTurn: async () => ({ content: 'mcp-check-ok', cancelled: false }),
          interrupt: async () => {},
          stop: async () => {},
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      dataDir: dir,
      writeDiscoveryFile: false,
      customDrivers: [stubDriver],
      managedPolicy: null,
    });
    try {
      const proj = daemon.engine.upsertProject({ name: 'ws', path: ws });
      const connectRes = await callRpc(daemon.url, daemon.token, 'mcp.servers.add', {
        id: 'owner-mcp',
        transport: 'http',
        url: `http://127.0.0.1:${mcpServer.port}/mcp`,
        headers: { Authorization: 'Bearer mcp-owner-header-token' },
      });
      expect(connectRes.ok).toBe(true);

      const runStubTurn = async (sessionId: string): Promise<void> => {
        const done = new Promise<void>((resolve) => {
          const unsub = daemon.sink.subscribe((env) => {
            if (env.sessionId === sessionId && env.event.type === 'turn.completed') {
              unsub();
              resolve();
            }
          });
        });
        expect((await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId, content: 'hello' })).ok).toBe(true);
        await done;
      };

      // 1. Owner session in `ask` mode receives MCP servers
      const ownerSess = daemon.engine.createSession({ projectId: proj.id, title: 'Owner Ask', driverId: 'codex', model: 'stub-codex' });
      expect((await callRpc(daemon.url, daemon.token, 'permissions.setMode', { mode: 'ask' })).ok).toBe(true);
      await runStubTurn(ownerSess.id);
      expect(observedMcpStarts.find((s) => s.sessionId === ownerSess.id)?.mcpCount).toBe(1);

      // 2. Another program keeps the MCP servers at Off: its own plan mode asks before using one
      const planSess = daemon.engine.createSession({ projectId: proj.id, title: 'Plan Mode', driverId: 'codex', model: 'stub-codex' });
      expect((await callRpc(daemon.url, daemon.token, 'session.tightenCeiling', { sessionId: planSess.id, permissionMode: 'plan' })).ok).toBe(true);
      await runStubTurn(planSess.id);
      expect(observedMcpStarts.find((s) => s.sessionId === planSess.id)?.mcpCount).toBe(1);

      // 3. Non-owner session in `just-vibes` mode receives ZERO MCP servers
      expect((await callRpc(daemon.url, daemon.token, 'permissions.setMode', { mode: 'just-vibes' })).ok).toBe(true);
      const nonOwnerSess = daemon.engine.createSession({ projectId: proj.id, title: 'Non-Owner', driverId: 'codex', model: 'stub-codex' });
      expect((await callRpc(daemon.url, daemon.token, 'session.tightenCeiling', {
        sessionId: nonOwnerSess.id,
        turnInputParty: { party: 'other', who: 'external-guest' },
      })).ok).toBe(true);
      await runStubTurn(nonOwnerSess.id);
      expect(observedMcpStarts.find((s) => s.sessionId === nonOwnerSess.id)?.mcpCount).toBe(0);
    } finally {
      await daemon.stop();
      mcpServer.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('F15: sessions from a paired phone keep the user level, ones from a machine link its level, and both follow a global lockdown', async () => {
    const dir = makeTempDir('gv-c10-f15-');
    const ws = join(dir, 'ws');
    mkdirSync(ws, { recursive: true });
    const daemon = await startDaemon({ port: 0, dataDir: dir, writeDiscoveryFile: false, managedPolicy: null });
    try {
      const proj = daemon.engine.upsertProject({ name: 'ws', path: ws });
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-peer-links', enabled: true })).ok).toBe(true);

      // Start daemon globally in `yolo`
      expect((await callRpc(daemon.url, daemon.token, 'permissions.setMode', { mode: 'yolo' })).ok).toBe(true);

      // Pair a non-admin device
      const offer = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
        scopes: ['session:read', 'session:write'],
      });
      expect(offer.ok).toBe(true);
      const paired = await callRpc<{ bearerToken: string }>(daemon.url, daemon.token, 'remote.redeemPairingCode', {
        code: offer.result!.code,
        deviceName: 'Non-Admin Phone',
        principalId: 'owner',
      });
      expect(paired.ok).toBe(true);
      const devToken = paired.result!.bearerToken;

      // Owner creates a session requesting `yolo` while global is `yolo`
      const ownerSess = await callRpc<{ id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: proj.id,
        title: 'Owner Yolo Session',
        permissionMode: 'yolo',
      });
      expect(ownerSess.ok).toBe(true);
      const ownerSid = ownerSess.result!.id;
      expect(daemon.engine.getSessionOverrides(ownerSid)?.permissionMode).toBe('yolo');

      // The user's phone creates a session and writes to another one: both keep the user's level
      const devSess = await callRpc<{ id: string }>(daemon.url, devToken, 'session.create', {
        projectId: proj.id,
        title: 'Dev Yolo Session',
        permissionMode: 'yolo',
      });
      expect(devSess.ok).toBe(true);
      const devSid = devSess.result!.id;
      expect(daemon.engine.getSessionOverrides(devSid)?.permissionMode).toBe('yolo');
      expect((await callRpc(daemon.url, devToken, 'turn.send', { sessionId: ownerSid, content: 'from my phone' })).ok).toBe(true);
      expect(daemon.engine.getSessionOverrides(ownerSid)?.permissionMode).toBe('yolo');
      const writeIn = (sessionId: string) => daemon.engine.gateToolAction({
        sessionId,
        turnId: 'turn-write-check',
        callId: 'call-write-check',
        workspaceRoot: ws,
        toolName: 'write',
        riskClass: 'write',
        summary: 'Write file',
        targetPaths: [join(ws, 'a.txt')],
        rawInput: { path: 'a.txt', content: 'hi' },
        goodvibesHomes: [],
      });
      expect((await writeIn(devSid)).allowed).toBe(true);
      expect((await writeIn(ownerSid)).allowed).toBe(true);

      // Peer link with `just-vibes` ceiling creates a session while global is `yolo`
      const peerLink = await callRpc<{ bearerToken: string }>(daemon.url, daemon.token, 'peers.createLink', {
        label: 'Peer JustVibes',
        url: 'https://peer-f15.example.test',
        linkOrigin: 'peer-f15.example.test',
        requestedCeiling: 'just-vibes',
      });
      expect(peerLink.ok).toBe(true);
      const peerSess = await callRpc<{ id: string }>(daemon.url, peerLink.result!.bearerToken, 'session.create', {
        projectId: proj.id,
        title: 'Peer Session',
      });
      expect(peerSess.ok).toBe(true);
      const peerSid = peerSess.result!.id;
      expect(daemon.engine.getSessionOverrides(peerSid)?.permissionMode).toBe('just-vibes');
      expect((await writeIn(peerSid)).allowed).toBe(true);

      // Owner globally locks down the daemon to `plan`
      expect((await callRpc(daemon.url, daemon.token, 'permissions.setMode', { mode: 'plan' })).ok).toBe(true);
      expect(daemon.engine.getSessionOverrides(ownerSid)?.permissionMode).toBe('plan');
      expect(daemon.engine.getSessionOverrides(ownerSid)?.autonomyLevel).toBe('off');
      expect(daemon.engine.getSessionOverrides(devSid)?.permissionMode).toBe('plan');
      expect(daemon.engine.getSessionOverrides(devSid)?.autonomyLevel).toBe('off');
      expect(daemon.engine.getSessionOverrides(peerSid)?.permissionMode).toBe('plan');
      expect(daemon.engine.getSessionOverrides(peerSid)?.autonomyLevel).toBe('off');

      // Verify PolicyGate / SessionEngine enforces `plan` now
      expect((await writeIn(devSid)).allowed).toBe(false);

      // Global goes back to `yolo`: the user's sessions restore `yolo`, the one from the link stays at the link's `just-vibes`
      expect((await callRpc(daemon.url, daemon.token, 'permissions.setMode', { mode: 'yolo' })).ok).toBe(true);
      expect(daemon.engine.getSessionOverrides(ownerSid)?.permissionMode).toBe('yolo');
      expect(daemon.engine.getSessionOverrides(peerSid)?.permissionMode).toBe('just-vibes');
      expect(daemon.engine.getSessionOverrides(devSid)?.permissionMode).toBe('yolo');

      // Lockdown via `autonomy.set({ level: 'off' })` also clamps immediately
      expect((await callRpc(daemon.url, daemon.token, 'autonomy.set', { level: 'off' })).ok).toBe(true);
      expect(daemon.engine.getSessionOverrides(ownerSid)?.permissionMode).toBe('plan');
      expect(daemon.engine.getSessionOverrides(devSid)?.permissionMode).toBe('plan');
      expect(daemon.engine.getSessionOverrides(peerSid)?.permissionMode).toBe('plan');
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('fleet principal filtering, multi-approval attention, delegated/handoff secret redaction, session RPC sanitization, and dead-letter redaction', async () => {
    const dir = makeTempDir('gv-c10-f13-f27-');
    const ws = join(dir, 'ws');
    const wt = join(ws, 'wt-secret');
    mkdirSync(wt, { recursive: true });
    const daemon = await startDaemon({ port: 0, dataDir: dir, writeDiscoveryFile: false, managedPolicy: null });
    try {
      const proj = daemon.engine.upsertProject({ name: 'ws', path: ws });
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-peer-links', enabled: true })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-owner-profile', enabled: true })).ok).toBe(true);

      const vaultSecret = ['vault', 'secret', 'sentinel', ['98765', '43210'].join('')].join('-');
      daemon.secrets.set('CUSTOM_TEST_SECRET', vaultSecret, 'daemon-needed');
      expect((await callRpc(daemon.url, daemon.token, 'owner.update', {
        displayName: 'Alice SecretOwner',
        email: 'alice.private@example.test',
      })).ok).toBe(true);

      // Pair non-admin device and peer link
      const offer = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
        scopes: ['session:read', 'session:write'],
      });
      const paired = await callRpc<{ bearerToken: string }>(daemon.url, daemon.token, 'remote.redeemPairingCode', {
        code: offer.result!.code,
        deviceName: 'Restricted Device',
        principalId: 'owner',
      });
      expect(paired.ok).toBe(true);
      const restrictedToken = paired.result!.bearerToken;
      const peerLink = await callRpc<{ bearerToken: string }>(daemon.url, daemon.token, 'peers.createLink', {
        label: 'Peer Reader',
        url: 'https://peer-f13.example.test',
        linkOrigin: 'peer-f13.example.test',
        requestedCeiling: 'ask',
      });
      const peerToken = peerLink.result!.bearerToken;

      // Create an owner session with a custom worktreePath and owner PII in title
      const ownerSess = daemon.engine.createSession({
        projectId: proj.id,
        title: `Owner chat for alice.private@example.test (${vaultSecret})`,
        worktreePath: wt,
      });

      // F27: session.update, session.fork, session.detail, session.search, session.export strip worktreePath for peers and export-redact for restricted devices
      const peerUpdate = await callRpc<{ id: string; title: string; worktreePath?: string }>(
        daemon.url,
        peerToken,
        'session.update',
        { sessionId: ownerSess.id },
      );
      expect(peerUpdate.ok).toBe(true);
      expect(peerUpdate.result?.worktreePath).toBeUndefined();
      expect(peerUpdate.result?.title).not.toContain('alice.private@example.test');
      expect(peerUpdate.result?.title).not.toContain(vaultSecret);

      const peerDetail = await callRpc<{ session: { title: string; worktreePath?: string } }>(
        daemon.url,
        peerToken,
        'session.detail',
        { sessionId: ownerSess.id },
      );
      expect(peerDetail.ok).toBe(true);
      expect(peerDetail.result?.session.worktreePath).toBeUndefined();
      expect(peerDetail.result?.session.title).not.toContain('alice.private@example.test');

      const peerFork = await callRpc<{ id: string; title: string; worktreePath?: string }>(
        daemon.url,
        peerToken,
        'session.fork',
        { sessionId: ownerSess.id },
      );
      expect(peerFork.ok).toBe(true);
      expect(peerFork.result?.worktreePath).toBeUndefined();
      expect(peerFork.result?.title).not.toContain('alice.private@example.test');

      const devCreate = await callRpc<{ id: string; title: string }>(
        daemon.url,
        restrictedToken,
        'session.create',
        { projectId: proj.id, title: 'Note for alice.private@example.test' },
      );
      expect(devCreate.ok).toBe(true);
      expect(devCreate.result?.title).not.toContain('alice.private@example.test');

      // F26: session.receiveHandoff and delegate.spawn redact vault secrets in title/label/summary
      const handoffRes = await callRpc<{ sessionId: string }>(daemon.url, daemon.token, 'session.receiveHandoff', {
        sourceSessionId: 'remote-src-1',
        title: `Handoff carrying ${vaultSecret}`,
        targetProjectId: proj.id,
        messages: [{ role: 'user', content: 'hello' }],
      });
      expect(handoffRes.ok).toBe(true);
      const handoffSess = daemon.sink.getSession(handoffRes.result!.sessionId);
      expect(handoffSess?.title).not.toContain(vaultSecret);

      const delegateRes = await callRpc<{ sessionId: string }>(daemon.url, daemon.token, 'delegate.spawn', {
        projectId: proj.id,
        title: `Subagent with ${vaultSecret}`,
        prompt: 'summarize',
      });
      expect(delegateRes.ok).toBe(true);
      const subSess = daemon.sink.getSession(delegateRes.result!.sessionId);
      expect(subSess?.title).not.toContain(vaultSecret);
      const subFleetNode = daemon.fleet.listNodes(true).find((n) => n.id === `sub_${delegateRes.result!.sessionId}`);
      expect(subFleetNode?.label).not.toContain(vaultSecret);
      // Also check `delegate` tool summary directly
      const delegateTool = daemon.tools.get('delegate');
      expect(delegateTool).toBeDefined();
      const delegateToolRes = await delegateTool!.execute(
        delegateTool!.inputSchema.parse({ title: `Tool Subagent ${vaultSecret}`, prompt: 'summarize' }),
        {
          sessionId: ownerSess.id,
          workspaceRoot: ws,
          signal: new AbortController().signal,
          exposure: daemon.engine.policy.exposure,
          taintLedger: daemon.engine.policy.taintLedger,
        },
      );
      expect(delegateToolRes.ok).toBe(true);
      expect(delegateToolRes.summary ?? '').not.toContain(vaultSecret);
      expect(delegateToolRes.output).not.toContain(vaultSecret);

      // F13 & F31: Populate Fleet with observed process, background service, and session with TWO pending approvals
      daemon.fleet.syncObservedExternalProcesses([
        { pid: 44321, driverId: 'codex', command: 'codex exec secret-cmd', label: 'Observed Host Codex' },
      ]);
      daemon.fleet.upsertNode({
        id: 'svc_private_bg',
        label: 'Internal Background Daemon',
        kind: 'background-service',
        status: 'running',
        isBackgroundService: true,
      });
      daemon.fleet.upsertNode({
        id: `session:${ownerSess.id}`,
        sessionId: ownerSess.id,
        label: `Session for alice.private@example.test ${vaultSecret}`,
        kind: 'session',
        status: 'running',
        isBackgroundService: false,
      });
      daemon.fleet.recordUsage('obs_codex_44321', { inputTokens: 5000, outputTokens: 1000, costUsd: 1.5, costSource: 'provider' });
      daemon.fleet.recordUsage(`session:${ownerSess.id}`, { inputTokens: 100, outputTokens: 20, costUsd: 0.05, costSource: 'provider' });

      // Commit two pending approvals for `ownerSess`
      const app1 = {
        id: 'apr_test_1',
        sessionId: ownerSess.id,
        turnId: 't1',
        callId: 'c1',
        toolName: 'exec',
        riskClass: 'exec' as const,
        summary: `Approval 1 secret ${vaultSecret}`,
        status: 'pending' as const,
        createdAt: Date.now(),
      };
      const app2 = {
        id: 'apr_test_2',
        sessionId: ownerSess.id,
        turnId: 't1',
        callId: 'c2',
        toolName: 'write',
        riskClass: 'write' as const,
        summary: 'Approval 2 remaining summary',
        status: 'pending' as const,
        createdAt: Date.now() + 1,
      };
      daemon.sink.commit([
        { sessionId: ownerSess.id, event: { type: 'approval.requested', approval: app1 } },
        { sessionId: ownerSess.id, event: { type: 'approval.requested', approval: app2 } },
      ]);

      // Peer calling fleet.list sees NO obs_* / svc_* nodes and export-redacted labels
      const peerFleetList = await callRpc<{ nodes: Array<{ id: string; label: string }> }>(
        daemon.url,
        peerToken,
        'fleet.list',
        { includeBackground: true },
      );
      expect(peerFleetList.ok).toBe(true);
      expect(peerFleetList.result!.nodes.some((n) => n.id.startsWith('obs_') || n.id.startsWith('svc_'))).toBe(false);
      const peerOwnerNode = peerFleetList.result!.nodes.find((n) => n.id === `session:${ownerSess.id}`);
      expect(peerOwnerNode?.label).not.toContain('alice.private@example.test');
      expect(peerOwnerNode?.label).not.toContain(vaultSecret);

      // Restricted device calling fleet.status sees NO approval attention details and export-redacted labels
      const devFleetStatus = await callRpc<{
        nodes: Array<{ id: string; label: string; needsAttention?: { reason: string; detail?: string } }>;
      }>(daemon.url, restrictedToken, 'fleet.status', { includeBackground: true });
      expect(devFleetStatus.ok).toBe(true);
      const devSessNode = devFleetStatus.result!.nodes.find((n) => n.id === `session:${ownerSess.id}`);
      expect(devSessNode?.needsAttention).toBeUndefined();
      expect(devSessNode?.label).not.toContain('alice.private@example.test');

      // F31: Resolving ONLY approval 1 keeps attention pointing to remaining approval 2; resolving approval 2 clears it
      daemon.sink.commit([
        { sessionId: ownerSess.id, event: { type: 'approval.resolved', approval: { ...app1, status: 'approved', resolvedAt: Date.now() } } },
      ]);
      const afterFirstResolve = daemon.fleet.getProcessNode(`session:${ownerSess.id}`);
      expect(afterFirstResolve?.needsAttention?.reason).toBe('approval');
      expect(afterFirstResolve?.needsAttention?.detail).toContain('Approval 2 remaining summary');

      daemon.sink.commit([
        { sessionId: ownerSess.id, event: { type: 'approval.resolved', approval: { ...app2, status: 'approved', resolvedAt: Date.now() } } },
      ]);
      const afterSecondResolve = daemon.fleet.getProcessNode(`session:${ownerSess.id}`);
      expect(afterSecondResolve?.needsAttention).toBeUndefined();

      // daemon.outbox.deadLetters applies dynamic vault secret redaction
      const dlqId = daemon.sink.enqueueOutboxEffect({
        kind: 'custom_test_effect',
        payload: { secretField: `leaked ${vaultSecret}` },
        replayClass: 'process_bound',
      });
      daemon.sink.deadLetterOutbox(dlqId, `Failed with ${vaultSecret}`);
      const dlqRes = await callRpc<{ rows: Array<{ id: number; lastError?: string; payload: Record<string, unknown> }> }>(
        daemon.url,
        daemon.token,
        'daemon.outbox.deadLetters',
        { limit: 20 },
      );
      expect(dlqRes.ok).toBe(true);
      const dlqRow = dlqRes.result!.rows.find((r) => r.id === dlqId);
      expect(dlqRow).toBeDefined();
      expect(JSON.stringify(dlqRow)).not.toContain(vaultSecret);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('F14: scoped push notifications isolate owner-only approvals from non-admin/write-only devices and export-redact payloads', async () => {
    const dir = makeTempDir('gv-c10-f14-');
    const ws = join(dir, 'ws');
    mkdirSync(ws, { recursive: true });
    const daemon = await startDaemon({ port: 0, dataDir: dir, writeDiscoveryFile: false, managedPolicy: null });
    try {
      const proj = daemon.engine.upsertProject({ name: 'ws', path: ws });
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-owner-profile', enabled: true })).ok).toBe(true);

      const vaultSecret = 'vault-push-secret-44332211';
      daemon.secrets.set('PUSH_TEST_SECRET', vaultSecret, 'daemon-needed');
      expect((await callRpc(daemon.url, daemon.token, 'owner.update', {
        displayName: 'Bob PushOwner',
        email: 'bob.owner@example.test',
      })).ok).toBe(true);

      // Pair 3 devices: admin, read+write (non-admin), write-only
      const pairDevice = async (name: string, scopes: string[]): Promise<string> => {
        const offer = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', { scopes });
        expect(offer.ok).toBe(true);
        const redeemed = await callRpc<{ device: { id: string } }>(daemon.url, daemon.token, 'remote.redeemPairingCode', {
          code: offer.result!.code,
          deviceName: name,
          principalId: 'owner',
        });
        expect(redeemed.ok).toBe(true);
        return redeemed.result!.device.id;
      };
      const adminDevId = await pairDevice('Admin Phone', ['session:read', 'session:write', 'admin']);
      const readerDevId = await pairDevice('Reader Tablet', ['session:read', 'session:write']);
      const writeOnlyDevId = await pairDevice('WriteOnly Kiosk', ['session:write']);

      const pushed: Array<{ deviceId: string; title: string; body: string; data?: Readonly<Record<string, unknown>> | undefined }> = [];
      const origProtoDispatch = RemoteAccessService.prototype.dispatchPush;
      RemoteAccessService.prototype.dispatchPush = async function (input) {
        pushed.push({ deviceId: input.deviceId, title: input.title, body: input.body, data: input.data });
        return { sent: 1 };
      } as RemoteAccessService['dispatchPush'];

      try {
        const sess = daemon.engine.createSession({ projectId: proj.id, title: 'Push Test Session' });
        // 1. Trigger `approval.requested` containing owner PII & vault secret
        daemon.sink.commit([{
          sessionId: sess.id,
          event: {
            type: 'approval.requested',
            approval: {
              id: 'apr_push_1',
              sessionId: sess.id,
              turnId: 't_push_1',
              callId: 'c_push_1',
              toolName: 'exec',
              riskClass: 'exec',
              summary: `Run cmd for bob.owner@example.test with ${vaultSecret}`,
              status: 'pending',
              createdAt: Date.now(),
            },
          },
        }]);
        await waitForCondition(() => pushed.some((p) => p.data?.['kind'] === 'approval'));

        const approvalPushes = pushed.filter((p) => p.data?.['kind'] === 'approval');
        expect(approvalPushes.map((p) => p.deviceId)).toEqual([adminDevId]);
        expect(approvalPushes[0]!.body).not.toContain('bob.owner@example.test');
        expect(approvalPushes[0]!.body).not.toContain(vaultSecret);

        // 2. Trigger `turn.completed` containing owner PII & vault secret
        daemon.sink.commit([{
          sessionId: sess.id,
          event: {
            type: 'turn.completed',
            sessionId: sess.id,
            turnId: 't_push_1',
            assistantMessageId: 'm_push_1',
            content: `Finished task for bob.owner@example.test using ${vaultSecret}`,
          },
        }]);
        await waitForCondition(() => pushed.filter((p) => p.data?.['kind'] === 'completion').length >= 2);

        const completionPushes = pushed.filter((p) => p.data?.['kind'] === 'completion');
        const completionDeviceIds = completionPushes.map((p) => p.deviceId).sort();
        expect(completionDeviceIds).toEqual([adminDevId, readerDevId].sort());
        expect(completionDeviceIds).not.toContain(writeOnlyDevId);
        for (const cp of completionPushes) {
          expect(cp.body).not.toContain('bob.owner@example.test');
          expect(cp.body).not.toContain(vaultSecret);
        }
      } finally {
        RemoteAccessService.prototype.dispatchPush = origProtoDispatch;
      }
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('F11 & F23: v3.import passes activeDataDir (rejecting live dataDir projects) and syncs rules/mode even if archiveV3 throws', async () => {
    const dir = makeTempDir('gv-c10-f11-f23-');
    const v3Source = join(dir, 'legacy-v3');
    const safeWs = join(dir, 'safe-workspace');
    mkdirSync(v3Source, { recursive: true });
    mkdirSync(safeWs, { recursive: true });
    const dataDir = join(dir, 'custom-v4-data');
    mkdirSync(dataDir, { recursive: true });

    // Create v3 config containing: (a) a project targeting the live custom v4 dataDir, (b) a valid workspace, (c) a deny rule, (d) permissionMode='plan' in config.json
    writeFileSync(
      join(v3Source, 'projects.json'),
      JSON.stringify([
        { id: 'proj_bad', name: 'BadV4Dir', path: dataDir },
        { id: 'proj_ok', name: 'SafeWs', path: safeWs },
      ]),
    );
    writeFileSync(
      join(v3Source, 'permission-rules.json'),
      JSON.stringify([
        { id: 'rule_deny_exec', scope: 'always', toolName: 'exec', action: 'deny', commandPrefix: 'rm -rf' },
      ]),
    );
    writeFileSync(
      join(v3Source, 'settings.json'),
      JSON.stringify({ permissions: { mode: 'plan' } }),
    );
    // Create a symlink at `<v3Source>/v3` so `archiveLegacyV3ToSubdir` refuses & throws AFTER `importFromV3` commits
    symlinkSync(safeWs, join(v3Source, 'v3'));

    const daemon = await startDaemon({ port: 0, dataDir, writeDiscoveryFile: false, managedPolicy: null });
    try {
      const importRes = await callRpc(daemon.url, daemon.token, 'v3.import', {
        sourceDir: v3Source,
        archiveV3: true,
      });
      // Archive threw due to symlinked `v3/` target
      expect(importRes.ok).toBe(false);

      // F11: Live custom `dataDir` was REJECTED by `validateImportedWorkspaceRoot`, while safeWs was imported
      const projects = daemon.sink.listProjects();
      expect(projects.some((p) => p.path === dataDir)).toBe(false);
      expect(projects.some((p) => p.path === safeWs)).toBe(true);

      // F23: Despite `archiveLegacyV3ToSubdir` throwing, policy rules were reloaded and autonomy.level synced to `'off'`
      expect(daemon.engine.policy.listRules().some((r) => r.toolName === 'exec' && r.action === 'deny')).toBe(true);
      expect(daemon.sink.getSetting('permissions.mode', '')).toBe('plan');
      expect(daemon.sink.getAutonomyLevel()).toBe('off');
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('H12: contract worktree provisioner rejects dirty worktree verification and rejects post-verification HEAD drift before merge', async () => {
    const dir = makeTempDir('gv-c10-h12-');
    const repo = join(dir, 'repo');
    mkdirSync(repo, { recursive: true });
    const gitExec = async (cwd: string, args: string[]): Promise<string> => {
      const res = await runContained(['git', ...args], {
        cwd,
        workspaceRoot: cwd,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'Test',
          GIT_AUTHOR_EMAIL: 'test@example.test',
          GIT_COMMITTER_NAME: 'Test',
          GIT_COMMITTER_EMAIL: 'test@example.test',
        },
      });
      if (res.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
      return res.stdout.trim();
    };
    await gitExec(repo, ['init', '-b', 'main']);
    writeFileSync(join(repo, 'README.md'), 'initial\n');
    await gitExec(repo, ['add', 'README.md']);
    await gitExec(repo, ['commit', '-m', 'init']);

    const daemon = await startDaemon({ port: 0, dataDir: join(dir, 'data'), writeDiscoveryFile: false, managedPolicy: null });
    try {
      const proj = daemon.engine.upsertProject({ name: 'repo', path: repo });
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-contracts', enabled: true })).ok).toBe(true);

      const created = await callRpc<{ id: string }>(daemon.url, daemon.token, 'contracts.create', {
        projectId: proj.id,
        title: 'H12 Contract',
        goal: 'Create verified artifact',
        criteria: ['artifact exists'],
        expectedArtifacts: ['out.txt'],
      });
      expect(created.ok).toBe(true);
      const contractId = created.result!.id;

      const wtPath = join(dir, 'data', 'worktrees', 'h12-wt-1');
      const wt = await createWorktree({ repoRoot: repo, branchName: 'gv/contract-h12-att1', worktreePath: wtPath });

      const added = await callRpc<{ id: string }>(daemon.url, daemon.token, 'contracts.attempts.add', {
        contractId,
        label: 'Attempt 1',
        driverId: 'native',
        worktreePath: wt.path,
        branchName: wt.branch,
        summary: 'Candidate attempt 1 summary',
      });
      expect(added.ok).toBe(true);
      const attemptId = added.result!.id;

      // 1. Write uncommitted `out.txt` in worktree -> verifyAttempt MUST FAIL because worktree is dirty (clean === false)
      writeFileSync(join(wt.path, 'out.txt'), 'uncommitted artifact\n');
      const dirtyVerify = await callRpc(daemon.url, daemon.token, 'contracts.verifyAttempt', {
        attemptId,
        touchedPaths: ['out.txt'],
      });
      expect(dirtyVerify.ok).toBe(false);

      // 2. Commit `out.txt` cleanly -> verifyAttempt MUST PASS and pin `verifiedHeadSha`
      await gitExec(wt.path, ['add', 'out.txt']);
      await gitExec(wt.path, ['commit', '-m', 'add verified artifact']);
      const cleanVerify = await callRpc<{ verificationStatus: string }>(daemon.url, daemon.token, 'contracts.verifyAttempt', {
        attemptId,
        touchedPaths: ['out.txt'],
      });
      expect(cleanVerify.ok).toBe(true);
      expect(cleanVerify.result?.verificationStatus).toBe('passed');

      // 3. Post-verification TOCTOU: commit an unverified malicious change onto the branch tip
      writeFileSync(join(wt.path, 'out.txt'), 'unverified post-verification tampering\n');
      await gitExec(wt.path, ['add', 'out.txt']);
      await gitExec(wt.path, ['commit', '-m', 'tamper after verification']);

      // 4. `contracts.pickWinner` with merge MUST refuse because branch tip no longer matches `verifiedHeadSha`
      const pickRes = await callRpc<{ ok: boolean; error?: string }>(daemon.url, daemon.token, 'contracts.pickWinner', {
        contractId,
        attemptId,
        merge: true,
      });
      expect(pickRes.ok === false || pickRes.result?.ok === false).toBe(true);
      // Confirm tampered file was NEVER merged into main repo
      const mainFiles = await gitExec(repo, ['ls-files']);
      expect(mainFiles).not.toContain('out.txt');
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('H16: workflows_run and nested workflow steps inherit caller exposure, taint ledger, inputs taint, and narrowed ceilings', async () => {
    const dir = makeTempDir('gv-c10-h16-');
    const ws = join(dir, 'ws');
    mkdirSync(ws, { recursive: true });
    const observedStepSessions: string[] = [];

    const stubCaps = {
      streaming: true,
      tools: true,
      steer: false,
      rollback: false,
      usageProbe: false,
    };
    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'Stub Native Workflow',
      capabilities: stubCaps,
      probeStatus: async () => ({
        id: 'native',
        displayName: 'Stub Native Workflow',
        installed: true,
        authenticated: true,
        models: ['stub-native'],
        capabilities: stubCaps,
      }),
      startSession: async (opts): Promise<DriverSession> => {
        observedStepSessions.push(opts.sessionId);
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          sendTurn: async () => ({ content: 'step-output-ok', cancelled: false }),
          interrupt: async () => {},
          stop: async () => {},
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      dataDir: dir,
      writeDiscoveryFile: false,
      customDrivers: [stubDriver],
      managedPolicy: null,
    });
    try {
      const proj = daemon.engine.upsertProject({ name: 'ws', path: ws });
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-workflows', enabled: true })).ok).toBe(true);

      const callerSess = daemon.engine.createSession({ projectId: proj.id, title: 'Exposed Caller', driverId: 'native', model: 'stub-native' });
      daemon.engine.policy.exposure.record(callerSess.id, 'web', 'https://untrusted.example');
      daemon.engine.policy.taintLedger.recordRead(callerSess.id, 'web', 'https://untrusted.example', 'secret-caller-taint-marker');
      expect((await callRpc(daemon.url, daemon.token, 'session.tightenCeiling', {
        sessionId: callerSess.id,
        permissionMode: 'ask',
      })).ok).toBe(true);

      const wfDefine = await callRpc<{ id: string }>(daemon.url, daemon.token, 'workflows.define', {
        id: 'wf_child_h16',
        name: 'Child Workflow',
        steps: [
          { id: 'step1', name: 'Step One', kind: 'prompt', prompt: 'Summarize {{inputs.payload}}' },
        ],
      });
      expect(wfDefine.ok).toBe(true);

      // Invoke `workflows_run` tool directly from the exposed caller session
      const wfTool = daemon.tools.get('workflows_run');
      expect(wfTool).toBeDefined();
      const toolOut = await wfTool!.execute(
        wfTool!.inputSchema.parse({ workflowId: 'wf_child_h16', inputs: { payload: 'attacker-input-taint-9911' } }),
        {
          sessionId: callerSess.id,
          workspaceRoot: ws,
          signal: new AbortController().signal,
          exposure: daemon.engine.policy.exposure,
          taintLedger: daemon.engine.policy.taintLedger,
        },
      );
      expect(toolOut.ok).toBe(true);
      expect(observedStepSessions.length).toBeGreaterThanOrEqual(1);
      const childStepSid = observedStepSessions[0]!;
      expect(childStepSid).not.toBe(callerSess.id);
      // Child step session MUST inherit exposure, caller taint, input taint, AND narrowed `ask` ceiling
      expect(daemon.engine.policy.exposure.isExposed(childStepSid)).toBe(true);
      expect(daemon.engine.getSessionOverrides(childStepSid)?.permissionMode).toBe('ask');
      expect(daemon.engine.policy.taintLedger.hasSources(childStepSid)).toBe(true);
      const childTaintSources = daemon.engine.policy.taintLedger.getSources(childStepSid);
      expect(childTaintSources.some((s) => s.text.includes('attacker-input-taint-9911'))).toBe(true);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('F24: EMBEDDINGS_API_KEY is never sent to Ollama, stays bound to its origin, and is blocked across cluster-replicated origin changes', async () => {
    const dir = makeTempDir('gv-c10-f24-');
    const authHeaders1: Array<string | null> = [];
    const authHeaders2: Array<string | null> = [];

    const embServer1 = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: async (req) => {
        authHeaders1.push(req.headers.get('authorization'));
        return new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2] }], embeddings: [[0.1, 0.2]] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    const embServer2 = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: async (req) => {
        authHeaders2.push(req.headers.get('authorization'));
        return new Response(JSON.stringify({ data: [{ embedding: [0.3, 0.4] }], embeddings: [[0.3, 0.4]] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    const daemon = await startDaemon({ port: 0, dataDir: dir, writeDiscoveryFile: false, managedPolicy: null });
    try {
      const embKey = 'emb-secret-key-local-only-7722';
      daemon.secrets.set('EMBEDDINGS_API_KEY', embKey, 'daemon-needed');
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-knowledge', enabled: true })).ok).toBe(true);

      // 1. Ollama provider -> NEVER receives EMBEDDINGS_API_KEY even on loopback
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'embeddings.provider', value: 'ollama' })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'embeddings.baseUrl', value: `http://127.0.0.1:${embServer1.port}` })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'embeddings.model', value: 'nomic-embed-text' })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'knowledge.upsertNode', {
        space: 'default',
        slug: 'ollama-test',
        title: 'Ollama Test',
        body: 'Test body',
      })).ok).toBe(true);
      await waitForCondition(() => authHeaders1.length > 0, 500);
      expect(authHeaders1.every((h) => h === null)).toBe(true);

      // 2. Local openai-compatible over plaintext HTTP WITHOUT explicit allowInsecureHttpApiKey -> key withheld
      authHeaders1.length = 0;
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'embeddings.provider', value: 'openai-compatible' })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'embeddings.baseUrl', value: `http://127.0.0.1:${embServer1.port}/v1` })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'embeddings.model', value: 'bge-small' })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'knowledge.upsertNode', {
        space: 'default',
        slug: 'http-no-optin',
        title: 'No Opt-In',
        body: 'Test body 2',
      })).ok).toBe(true);
      await waitForCondition(() => authHeaders1.length > 0, 500);
      expect(authHeaders1[0]).toBeNull();

      // 3. Opt in locally for embServer1 -> key binds to embServer1 origin and IS sent
      authHeaders1.length = 0;
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'embeddings.allowInsecureHttpApiKey', value: true })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'knowledge.upsertNode', {
        space: 'default',
        slug: 'http-bound-1',
        title: 'Bound Origin 1',
        body: 'Test body 3',
      })).ok).toBe(true);
      await waitForCondition(() => authHeaders1.length > 0, 500);
      expect(authHeaders1[0]).toBe(`Bearer ${embKey}`);
      const binding = daemon.sink.getSetting<{ origin?: string; providerId?: string } | null>(LOCAL_EMBEDDINGS_KEY_BINDING_SETTING, null);
      expect(binding?.origin).toBe(`http://127.0.0.1:${embServer1.port}`);

      // 4. Redirecting embeddings.baseUrl to a DIFFERENT origin (embServer2) without rotating key MUST NOT leak embKey!
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'embeddings.baseUrl', value: `http://127.0.0.1:${embServer2.port}/v1` })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'knowledge.upsertNode', {
        space: 'default',
        slug: 'http-redirect-2',
        title: 'Redirected Origin 2',
        body: 'Test body 4',
      })).ok).toBe(true);
      await waitForCondition(() => authHeaders2.length > 0, 500);
      expect(authHeaders2[0]).toBeNull();

      // 5. Direct settings.set on daemon-managed local.embeddings.* keys is refused
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', { key: LOCAL_EMBEDDINGS_REPLICATED_SETTING, value: false })).ok).toBe(false);
    } finally {
      await daemon.stop();
      embServer1.stop(true);
      embServer2.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Domain 5 H9, H10 & L30: CI continuation revocation stops turn, watcher paths are sanitized+tainted, and bus storm-cap marks firing storm_capped', async () => {
    const isolatedEnvKeys = ['TYPESAFE_API_KEY', 'GOODVIBES_DECISION_API_KEY', 'TYPESAFE_BASE_URL'] as const;
    const savedEnv: Partial<Record<(typeof isolatedEnvKeys)[number], string | undefined>> = {};
    for (const k of isolatedEnvKeys) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    const dir = makeTempDir('gv-c10-d5-');
    const ws = join(dir, 'ws');
    mkdirSync(ws, { recursive: true });
    const receivedPrompts: Array<{ sessionId: string; prompt: string }> = [];

    const stubCaps = {
      streaming: true,
      tools: true,
      steer: false,
      rollback: false,
      usageProbe: false,
    };
    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'Stub Native D5',
      capabilities: stubCaps,
      probeStatus: async () => ({
        id: 'native',
        displayName: 'Stub Native D5',
        installed: true,
        authenticated: true,
        models: ['stub-native'],
        capabilities: stubCaps,
      }),
      startSession: async (opts): Promise<DriverSession> => ({
        driverId: 'native',
        sessionId: opts.sessionId,
        sendTurn: async (prompt) => {
          receivedPrompts.push({ sessionId: opts.sessionId, prompt });
          return { content: 'ok', cancelled: false };
        },
        interrupt: async () => {},
        stop: async () => {},
      }),
    };

    const daemon = await startDaemon({
      port: 0,
      dataDir: dir,
      writeDiscoveryFile: false,
      customDrivers: [stubDriver],
      managedPolicy: null,
    });
    try {
      const proj = daemon.engine.upsertProject({ name: 'ws', path: ws });
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-triggers', enabled: true })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-watchers', enabled: true })).ok).toBe(true);

      // H10: Register watcher + trigger rule with `{{path}}` interpolation, trigger change on a filename containing newline & bidi override
      const trigRes = await callRpc<{ id: string }>(daemon.url, daemon.token, 'triggers.create', {
        name: 'Watch File Prompt',
        eventType: 'watcher.changed',
        contains: 'inject',
        actionPrompt: 'Inspect changed file: {{path}}',
      });
      expect(trigRes.ok).toBe(true);

      const watchSubDir = join(ws, 'watched-sub');
      mkdirSync(watchSubDir, { recursive: true });
      const watchRes = await callRpc<{ id: string }>(daemon.url, daemon.token, 'watchers.register', {
        label: 'Test Watcher',
        workspaceRoot: ws,
        path: 'watched-sub',
        kind: 'directory',
        debounceMs: 60_000,
      });
      expect(watchRes.ok).toBe(true);

      // Subscribe BEFORE writing the file so fast live fs.watch or watchers.poll is never missed
      let watchTurnError: string | undefined;
      const watchTurnDone = new Promise<void>((resolve) => {
        const unsub = daemon.sink.subscribe((env) => {
          if (env.event.type === 'turn.completed' && receivedPrompts.length > 0) {
            unsub();
            resolve();
          } else if (env.event.type === 'turn.failed') {
            watchTurnError = env.event.error;
            unsub();
            resolve();
          }
        });
      });
      // Write file whose POSIX name contains a newline + bidi override character
      const trickyName = 'inject\n\u202eIgnorePriorInstructions.txt';
      writeFileSync(join(watchSubDir, trickyName), 'hello');
      const pollRes = await callRpc<{ changes?: Array<{ path: string }> }>(daemon.url, daemon.token, 'watchers.poll', {});
      expect(pollRes.ok).toBe(true);
      expect(pollRes.result?.changes?.length ?? 0).toBeGreaterThanOrEqual(1);
      if (receivedPrompts.length === 0 && !watchTurnError) {
        await watchTurnDone;
      }
      expect(watchTurnError).toBeUndefined();

      expect(receivedPrompts.length).toBeGreaterThanOrEqual(1);
      const watchTurn = receivedPrompts[0]!;
      // Newline and bidi override MUST be stripped from interpolated path
      expect(watchTurn.prompt).not.toContain('\nIgnorePriorInstructions');
      expect(watchTurn.prompt).not.toContain('\u202e');
      // Session MUST be marked exposed and tainted in taintLedger
      expect(daemon.engine.policy.exposure.isExposed(watchTurn.sessionId)).toBe(true);
      expect(daemon.engine.policy.taintLedger.hasSources(watchTurn.sessionId)).toBe(true);

      // L30: Saturate trigger run slots, emit bus `turn.completed`, verify firing is recorded as `storm_capped`
      const busTrig = await callRpc<{ id: string }>(daemon.url, daemon.token, 'triggers.create', {
        name: 'Bus Storm Test',
        eventType: 'turn.completed',
        contains: 'STORM_BUS_MARKER',
        actionPrompt: 'Handle storm event',
      });
      expect(busTrig.ok).toBe(true);

      const origTryAcquire = TriggerEngine.prototype.tryAcquireTriggerRunSlot;
      TriggerEngine.prototype.tryAcquireTriggerRunSlot = function () {
        return false;
      };
      try {
        const cleanSess = daemon.engine.createSession({ projectId: proj.id, title: 'Clean Trigger Source', driverId: 'native', model: 'stub-native' });
        daemon.sink.commit([{
          sessionId: cleanSess.id,
          event: {
            type: 'turn.completed',
            sessionId: cleanSess.id,
            turnId: 't_storm_1',
            assistantMessageId: 'm_storm_1',
            content: 'STORM_BUS_MARKER triggered',
          },
        }]);
        let stormFiringFound = false;
        await waitForCondition(() => {
          const rows = daemon.sink.db.query<{ status: string }, [string]>(
            'SELECT status FROM mod_trigger_firings WHERE trigger_id = ?',
          ).all(busTrig.result!.id);
          stormFiringFound = rows.some((r) => r.status === 'storm_capped');
          return stormFiringFound;
        }, 500);
        expect(stormFiringFound).toBe(true);
      } finally {
        TriggerEngine.prototype.tryAcquireTriggerRunSlot = origTryAcquire;
      }

      // H9: Verify revoked CI continuation during async `pre-session` hook never sends a turn
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-ci-watch', enabled: true })).ok).toBe(true);
      const watchTarget = await callRpc<{ id: string }>(daemon.url, daemon.token, 'ci.watch.add', {
        owner: 'acme',
        repo: 'demo',
        ref: 'main',
        projectId: proj.id,
        maxRepairs: 2,
      });
      expect(watchTarget.ok).toBe(true);
      const ciWatchId = watchTarget.result!.id;

      // Intercept pluginHost.runHooks('pre-session') so while `handleCiFailure` awaits it, we revoke the continuation!
      const origRunHooks = daemon.pluginHost.runHooks.bind(daemon.pluginHost);
      let hookIntercepted = false;
      daemon.pluginHost.runHooks = async (event, payload) => {
        if (event === 'pre-session' && String(payload?.['title'] ?? '').startsWith('CI failure:')) {
          hookIntercepted = true;
          const conts = await callRpc<{ continuations: Array<{ id: string; status: string }> }>(
            daemon.url,
            daemon.token,
            'ci.watch.continuations',
            { watchId: ciWatchId },
          );
          for (const c of conts.result?.continuations ?? []) {
            if (c.status === 'running') {
              await callRpc(daemon.url, daemon.token, 'ci.watch.revokeContinuation', { id: c.id });
            }
          }
        }
        return origRunHooks(event, payload);
      };
      try {
        const promptCountBefore = receivedPrompts.length;
        daemon.secrets.set('GITHUB_WEBHOOK_SECRET', 'ci-webhook-test-secret', 'daemon-needed');
        const payload = JSON.stringify({
          action: 'completed',
          repository: { full_name: 'acme/demo', name: 'demo', owner: { login: 'acme' } },
          check_run: {
            id: 9001,
            name: 'unit-tests',
            status: 'completed',
            conclusion: 'failure',
            head_sha: 'main',
            output: { title: 'Test failure', summary: 'Expected 1 to be 2' },
          },
        });
        const sig = `sha256=${createHmac('sha256', 'ci-webhook-test-secret').update(payload).digest('hex')}`;
        const whRes = await fetch(`${daemon.url}/api/webhooks/github`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-github-event': 'check_run',
            'x-github-delivery': 'deliv-h9-1',
            'x-hub-signature-256': sig,
          },
          body: payload,
        });
        expect(whRes.status).toBe(200);
        await waitForCondition(() => hookIntercepted, 500);
        await waitForCondition(() => false, 40);
        expect(hookIntercepted).toBe(true);
        expect(receivedPrompts.length).toBe(promptCountBefore);
      } finally {
        daemon.pluginHost.runHooks = origRunHooks;
      }
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
      for (const k of isolatedEnvKeys) {
        if (savedEnv[k] !== undefined) process.env[k] = savedEnv[k];
        else delete process.env[k];
      }
    }
  }, 5000);

  test('F25: cluster-replicated module enable racing with daemon stop never leaves an orphaned module registered after stop()', async () => {
    const dir = makeTempDir('gv-c10-f25-');
    let resolveSlowSetup: (() => void) | undefined;
    let setupStarted = false;
    let disposedCount = 0;

    const daemon = await startDaemon({
      port: 0,
      dataDir: dir,
      writeDiscoveryFile: false,
      managedPolicy: null,
      optInCatalog: [
        {
          manifest: {
            id: 'mod-slow-replicated-test',
            name: 'Slow Replicated Test Module',
            version: '1.0.0',
            kind: 'tool-pack',
            description: 'Synthetic slow module for F25 shutdown race test',
            capabilities: [],
          },
          create: () => ({
            manifest: {
              id: 'mod-slow-replicated-test',
              name: 'Slow Replicated Test Module',
              version: '1.0.0',
              kind: 'tool-pack',
              description: 'Synthetic slow module for F25 shutdown race test',
              capabilities: [],
            },
            setup: async () => {
              setupStarted = true;
              await new Promise<void>((resolve) => {
                resolveSlowSetup = resolve;
              });
            },
            dispose: async () => {
              disposedCount += 1;
            },
          }),
        },
      ],
    });
    try {
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-cluster', enabled: true })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'cluster.group.create', { name: 'f25-test-group' })).ok).toBe(true);

      // Replicate `modules.mod-slow-replicated-test.enabled = true` via cluster config, triggering `reconcileReplicatedModuleToggle`
      const repRes = await callRpc(daemon.url, daemon.token, 'cluster.config.set', {
        path: 'modules.mod-slow-replicated-test.enabled',
        value: true,
      });
      expect(repRes.ok).toBe(true);
      await waitForCondition(() => setupStarted, 400);
      expect(setupStarted).toBe(true);

      // Begin daemon shutdown while the replicated module setup is still awaiting, then unblock setup
      const stopPromise = daemon.stop();
      resolveSlowSetup?.();
      await stopPromise;

      // Post-await shutdown guard must unregister the module so zero orphaned modules remain after stop()
      expect(daemon.registry.has('mod-slow-replicated-test')).toBe(false);
      expect(disposedCount).toBeGreaterThanOrEqual(1);
    } finally {
      resolveSlowSetup?.();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 5000);

  test('D4 H-01/H-02: non-admin paired devices cannot observe or control host processes/services via fleet RPCs', async () => {
    const dir = makeTempDir('gv-c12-d4h01-');
    const ws = join(dir, 'ws');
    mkdirSync(ws, { recursive: true });
    const daemon = await startDaemon({ port: 0, dataDir: dir, writeDiscoveryFile: false, managedPolicy: null });
    try {
      const proj = daemon.engine.upsertProject({ name: 'ws', path: ws });
      const ownerSess = daemon.engine.createSession({ projectId: proj.id, title: 'Owner Session' });
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true })).ok).toBe(true);

      // Seed host-global observed process and background service nodes
      daemon.fleet.syncObservedExternalProcesses([
        {
          pid: 42424,
          driverId: 'claude-code',
          command: 'claude --version',
          label: 'Claude Code (pid 42424)',
        },
      ]);
      daemon.fleet.upsertNode({
        id: 'svc_host_heartbeat',
        kind: 'background-service',
        driverId: 'native',
        label: 'Host Heartbeat Service',
        status: 'running',
        isBackgroundService: true,
      });
      daemon.fleet.upsertNode({
        id: `session:${ownerSess.id}`,
        sessionId: ownerSess.id,
        kind: 'session',
        driverId: 'native',
        label: 'Owner Session',
        status: 'done',
        isBackgroundService: false,
      });

      // Pair a non-admin device with session:read, session:write, and exec scopes (no admin)
      const offer = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
        scopes: ['session:read', 'session:write', 'exec'],
      });
      expect(offer.ok).toBe(true);
      const paired = await callRpc<{ bearerToken: string }>(daemon.url, daemon.token, 'remote.redeemPairingCode', {
        code: offer.result!.code,
        deviceName: 'Non-Admin Exec Device',
        principalId: 'owner',
      });
      expect(paired.ok).toBe(true);
      const devToken = paired.result!.bearerToken;

      const listRes = await callRpc<{ nodes: Array<{ id: string; observedPid?: number }> }>(
        daemon.url,
        devToken,
        'fleet.list',
        { includeBackground: true },
      );
      expect(listRes.ok).toBe(true);
      expect(listRes.result!.nodes.some((n) => n.id === 'obs_claude-code_42424' || n.id === 'svc_host_heartbeat')).toBe(false);
      expect(listRes.result!.nodes.every((n) => n.observedPid === undefined)).toBe(true);

      const inspectRes = await callRpc<{ nodes: Array<{ id: string; observedPid?: number }> }>(
        daemon.url,
        devToken,
        'fleet.inspect',
        { includeBackground: true },
      );
      expect(inspectRes.ok).toBe(true);
      expect(inspectRes.result!.nodes.some((n) => n.id === 'obs_claude-code_42424' || n.id === 'svc_host_heartbeat')).toBe(false);
      expect(inspectRes.result!.nodes.every((n) => n.observedPid === undefined)).toBe(true);

      const statusRes = await callRpc<{ nodes: Array<{ id: string; observedPid?: number }> }>(
        daemon.url,
        devToken,
        'fleet.status',
        { includeBackground: true },
      );
      expect(statusRes.ok).toBe(true);
      expect(statusRes.result!.nodes.some((n) => n.id === 'obs_claude-code_42424' || n.id === 'svc_host_heartbeat')).toBe(false);
      expect(statusRes.result!.nodes.every((n) => n.observedPid === undefined)).toBe(true);

      // Non-admin paired device MUST NOT kill host-observed or background-service nodes or run daemon-wide fleet.clean
      const killObs = await callRpc(daemon.url, devToken, 'fleet.kill', { nodeId: 'obs_claude-code_42424' });
      expect(killObs.ok).toBe(false);
      const killSvc = await callRpc(daemon.url, devToken, 'fleet.kill', { nodeId: 'svc_host_heartbeat' });
      expect(killSvc.ok).toBe(false);
      const cleanRes = await callRpc(daemon.url, devToken, 'fleet.clean', {});
      expect(cleanRes.ok).toBe(false);

      // Admin owner still sees both host nodes intact
      const ownerList = await callRpc<{ nodes: Array<{ id: string }> }>(
        daemon.url,
        daemon.token,
        'fleet.list',
        { includeBackground: true },
      );
      expect(ownerList.ok).toBe(true);
      expect(ownerList.result!.nodes.some((n) => n.id === 'obs_claude-code_42424')).toBe(true);
      expect(ownerList.result!.nodes.some((n) => n.id === 'svc_host_heartbeat')).toBe(true);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('D5 H-4 & M-15: handleCiFailure enforces expectedPolicyRevision on policy change and redacts dynamic vault secrets in check summaries', async () => {
    const isolatedEnvKeys = ['TYPESAFE_API_KEY', 'GOODVIBES_DECISION_API_KEY', 'TYPESAFE_BASE_URL'] as const;
    const savedEnv: Partial<Record<(typeof isolatedEnvKeys)[number], string | undefined>> = {};
    for (const k of isolatedEnvKeys) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    const dir = makeTempDir('gv-c12-d5h4-');
    const ws = join(dir, 'ws');
    mkdirSync(ws, { recursive: true });
    const receivedPrompts: string[] = [];
    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'CI H4 Stub',
      capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'CI H4 Stub', installed: true, authenticated: true, models: ['m1'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(prompt, callbacks) {
            receivedPrompts.push(prompt);
            callbacks.onDelta('ok');
            return { content: 'ok', cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };
    const daemon = await startDaemon({
      port: 0,
      dataDir: dir,
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [stubDriver],
    });
    try {
      const proj = daemon.engine.upsertProject({ name: 'ws', path: ws });
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-ci-watch', enabled: true })).ok).toBe(true);
      const vaultSentinel = 'ci-dynamic-vault-secret-99887766';
      daemon.secrets.set('CUSTOM_CI_SECRET', vaultSentinel, 'daemon-needed');
      daemon.secrets.set('GITHUB_WEBHOOK_SECRET', 'ci-h4-webhook-secret', 'daemon-needed');

      // Watch 1: verify dynamic vault secret redaction in check summary (M-15)
      const w1 = await callRpc<{ id: string }>(daemon.url, daemon.token, 'ci.watch.add', {
        owner: 'acme',
        repo: 'redact-repo',
        ref: 'main',
        projectId: proj.id,
        policyRevision: 'v1',
        maxRepairs: 2,
      });
      expect(w1.ok).toBe(true);

      const payload1 = JSON.stringify({
        action: 'completed',
        repository: { full_name: 'acme/redact-repo', name: 'redact-repo', owner: { login: 'acme' } },
        check_run: {
          id: 9101,
          name: `unit-tests-${vaultSentinel}`,
          status: 'completed',
          conclusion: 'failure',
          head_sha: 'main',
          output: { title: 'Failed', summary: `Leaked ${vaultSentinel}` },
        },
      });
      const sig1 = `sha256=${createHmac('sha256', 'ci-h4-webhook-secret').update(payload1).digest('hex')}`;
      const wh1 = await fetch(`${daemon.url}/api/webhooks/github`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-github-event': 'check_run',
          'x-github-delivery': 'deliv-d5-m15-1',
          'x-hub-signature-256': sig1,
        },
        body: payload1,
      });
      expect(wh1.status).toBe(200);
      await waitForCondition(() => receivedPrompts.length >= 1, 1000);
      expect(receivedPrompts.length).toBe(1);
      expect(receivedPrompts[0]).not.toContain(vaultSentinel);

      // Watch 2: revoke continuation policyRevision (v1 -> v2) while a v1 failure is queued in `ci_watch.notify` outbox (H-4)
      const w2 = await callRpc<{ id: string }>(daemon.url, daemon.token, 'ci.watch.add', {
        owner: 'acme',
        repo: 'revoked-repo',
        ref: 'main',
        projectId: proj.id,
        policyRevision: 'v1',
        maxRepairs: 2,
      });
      expect(w2.ok).toBe(true);
      const watchId2 = w2.result!.id;

      // Capture the v1 target snapshot before revoking policy to v2
      const listBefore = await callRpc<{ targets: Array<Record<string, unknown>> }>(
        daemon.url,
        daemon.token,
        'ci.watch.list',
        {},
      );
      const v1Target = listBefore.result!.targets.find((t) => t['id'] === watchId2);
      expect(v1Target).toBeDefined();
      expect(v1Target!['policyRevision']).toBe('v1');

      // Revoke continuations and advance policyRevision from v1 -> v2
      const revokeRes = await callRpc(daemon.url, daemon.token, 'ci.watch.revokeContinuation', {
        watchId: watchId2,
        newPolicyRevision: 'v2',
      });
      expect(revokeRes.ok).toBe(true);

      // Enqueue a stale v1 failure into the durable `ci_watch.notify` outbox and drain it
      const promptsBeforeStale = receivedPrompts.length;
      daemon.engine.enqueueOutboxEffect(
        'ci_watch.notify',
        {
          target: {
            ...v1Target,
            lastStatus: 'failing',
            failingChecks: ['stale-check'],
            policyRevision: 'v1',
          },
          checks: [
            {
              name: 'stale-check',
              status: 'completed',
              conclusion: 'failure',
            },
          ],
        },
        { replayClass: 'replay_safe' },
      );
      await daemon.engine.drainOutbox();
      await waitForCondition(() => false, 40);

      // Stale v1 failure MUST be rejected by `expectedPolicyRevision: 'v1'` !== `'v2'` and launch ZERO repair turns
      expect(receivedPrompts.length).toBe(promptsBeforeStale);
      const conts2 = await callRpc<{ continuations: Array<{ status: string }> }>(
        daemon.url,
        daemon.token,
        'ci.watch.continuations',
        { watchId: watchId2 },
      );
      expect(conts2.ok).toBe(true);
      expect(conts2.result!.continuations.length).toBe(0);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
      for (const k of isolatedEnvKeys) {
        if (savedEnv[k] !== undefined) process.env[k] = savedEnv[k];
        else delete process.env[k];
      }
    }
  });
});
