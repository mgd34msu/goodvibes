import { describe, expect, test } from 'bun:test';
import { createHash, createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { defineModule } from '@goodvibes/contracts';
import type { AgentDriver } from '@goodvibes/driver-core';
import {
  buildUstarTar,
  installVerifiedBundle,
  McpToolPinStore,
  PluginTrustStore,
  unpackBundleArchive,
  type BundleCapabilities,
} from '@goodvibes/tools-core';
import { startDaemon } from './server.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function callRpc<T = unknown>(
  url: string,
  token: string,
  method: string,
  params?: unknown,
): Promise<{ readonly ok: boolean; readonly status: number; readonly result?: T; readonly code?: string; readonly message?: string }> {
  const res = await fetch(`${url}/api/rpc`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ method, params }),
  });
  const body = (await res.json()) as { ok: boolean; result?: T; code?: string; message?: string };
  return { ...body, status: res.status };
}

function installTestPluginBundle(params: {
  readonly ecosystemDir: string;
  readonly id: string;
  readonly version: string;
  readonly capabilities: Partial<BundleCapabilities>;
  readonly code: string;
}): ReturnType<typeof installVerifiedBundle> {
  const manifest = {
    schemaVersion: 1,
    id: params.id,
    name: params.id,
    version: params.version,
    description: `Test plugin ${params.id}`,
    kind: 'plugin',
    author: 'goodvibes-test',
    capabilities: {
      runtime: params.capabilities.runtime ?? [],
      tools: params.capabilities.tools ?? [],
      hooks: params.capabilities.hooks ?? [],
      configDomains: params.capabilities.configDomains ?? [],
      channels: params.capabilities.channels ?? [],
    },
  };
  const tarBytes = buildUstarTar([
    { path: 'goodvibes-bundle.json', content: `${JSON.stringify(manifest, null, 2)}\n` },
    { path: 'index.js', content: params.code },
  ]);
  const sha256 = createHash('sha256').update(tarBytes).digest('hex');
  const unpacked = unpackBundleArchive(tarBytes);
  return installVerifiedBundle({
    unpacked,
    source: { kind: 'file', location: `/tmp/${params.id}-${params.version}.tar`, sha256 },
    sha256,
    ecosystemDir: params.ecosystemDir,
    trustTier: 'untrusted',
  });
}

function makeStubDriver(responseText = 'Stubbed response'): AgentDriver {
  return {
    id: 'native',
    displayName: 'Stub Native',
    capabilities: { streaming: true, tools: true, steer: true, rollback: true, usageProbe: false },
    probeStatus: async () => ({
      id: 'native',
      displayName: 'Stub Native',
      installed: true,
      authenticated: true,
      models: ['stub/model'],
      capabilities: { streaming: true, tools: true, steer: true, rollback: true, usageProbe: false },
    }),
    startSession: async (opts) => ({
      sessionId: opts.sessionId,
      driverId: 'native',
      sendTurn: async (_prompt, callbacks) => {
        callbacks.onDelta?.(responseText);
        callbacks.onUsage?.({ inputTokens: 120, outputTokens: 45, costUsd: 0.002 });
        return {
          content: responseText,
          usage: { inputTokens: 120, outputTokens: 45, costUsd: 0.002 },
          cancelled: false,
        };
      },
      interrupt: async () => {},
      steer: async () => {},
      rollback: async () => true,
      stop: async () => {},
    }),
  };
}

describe('Daemon platform wiring, plugin runtime host, webhooks, and authenticated preview tunnel', () => {
  test('PluginRuntimeHost RPCs bridge QuickJS tools/commands, unload cleanly, and quarantine under ManagedPolicy', async () => {
    const dir = makeTempDir('gv-daemon-plugins-');
    const dataDir = join(dir, 'data');
    const ecosystemDir = join(dataDir, 'ecosystem');
    const trustStorePath = join(dataDir, 'plugin-trust.json');
    mkdirSync(dataDir, { recursive: true });

    const receipt = installTestPluginBundle({
      ecosystemDir,
      id: 'greeter-plugin',
      version: '1.0.0',
      capabilities: {
        runtime: ['register.tool', 'register.command'],
        tools: ['plugin_greet'],
      },
      code: `
        exports.activate = function(ctx) {
          ctx.registerTool('plugin_greet', {
            description: 'Greet a caller from QuickJS',
            properties: { name: { type: 'string' } },
            required: ['name']
          }, function(args) {
            return { greeting: 'Hello, ' + String(args.name || 'world') + '!' };
          });
          ctx.registerCommand('greet', 'Print a plugin greeting', function(args, print) {
            print('cmd:' + args);
            return 'ok';
          });
        };
      `,
    });

    const trustStore = new PluginTrustStore(trustStorePath);
    trustStore.setTrust('greeter-plugin', 'limited', {
      pluginDir: receipt.installDir,
      mainFile: 'index.js',
    });

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
    });
    try {
      await daemon.pluginHost.whenLoaded();
      const statusRes = await callRpc<{
        allowThirdPartyPlugins: boolean;
        plugins: Array<{ id: string; state: string; tools: string[]; commands: string[] }>;
        commands: Array<{ pluginId: string; name: string }>;
      }>(daemon.url, daemon.token, 'plugins.status', {});
      expect(statusRes.ok).toBe(true);
      expect(statusRes.result?.allowThirdPartyPlugins).toBe(true);
      expect(statusRes.result?.plugins).toHaveLength(1);
      expect(statusRes.result?.plugins[0]?.id).toBe('greeter-plugin');
      expect(statusRes.result?.plugins[0]?.state).toBe('active');
      expect(statusRes.result?.plugins[0]?.tools).toEqual(['plugin_greet']);
      expect(statusRes.result?.commands.map((c) => c.name)).toEqual(['greet']);

      // Execute the bridged QuickJS tool directly through daemon.tools
      const bridgedTool = daemon.tools.get('plugin_greet');
      expect(bridgedTool).toBeDefined();
      const execOut = await bridgedTool!.execute(
        { name: 'Ada' },
        { sessionId: 'sess-1', workspaceRoot: dir, signal: new AbortController().signal },
      );
      expect(execOut.ok).toBe(true);
      expect(execOut.output).toContain('Hello, Ada!');

      // Unload plugin -> immediately unregisters tool & command
      const unloadRes = await callRpc<{ unloaded: string[]; plugins: Array<{ id: string; state: string }> }>(
        daemon.url,
        daemon.token,
        'plugins.unload',
        { id: 'greeter-plugin' },
      );
      expect(unloadRes.ok).toBe(true);
      expect(unloadRes.result?.unloaded).toEqual(['greeter-plugin']);
      expect(unloadRes.result?.plugins[0]?.state).toBe('disabled');
      expect(daemon.tools.get('plugin_greet')).toBeUndefined();

      // Reload plugin -> restores tool cleanly
      const reloadRes = await callRpc<{ plugins: Array<{ id: string; state: string }> }>(
        daemon.url,
        daemon.token,
        'plugins.reload',
        {},
      );
      expect(reloadRes.ok).toBe(true);
      expect(reloadRes.result?.plugins[0]?.state).toBe('active');
      expect(daemon.tools.get('plugin_greet')).toBeDefined();
    } finally {
      await daemon.stop();
    }

    // Second daemon with ManagedPolicy allowThirdPartyPlugins: false quarantines the plugin
    const lockedDaemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes-locked.db'),
      writeDiscoveryFile: false,
      managedPolicy: {
        schemaVersion: 1,
        organization: 'StrictCorp',
        limits: { allowThirdPartyPlugins: false },
      },
    });
    try {
      const lockedStatus = await callRpc<{
        allowThirdPartyPlugins: boolean;
        plugins: Array<{ id: string; state: string; reason?: string }>;
      }>(lockedDaemon.url, lockedDaemon.token, 'plugins.status', {});
      expect(lockedStatus.ok).toBe(true);
      expect(lockedStatus.result?.allowThirdPartyPlugins).toBe(false);
      expect(lockedStatus.result?.plugins[0]?.state).toBe('quarantined');
      expect(lockedStatus.result?.plugins[0]?.reason).toBe('The managed policy of this computer does not allow any plugins.');
      expect(lockedDaemon.tools.get('plugin_greet')).toBeUndefined();
    } finally {
      await lockedDaemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('ModuleRegistry HTTP route auth bridge, custom outbox bridge, and unknown outbox RPCs work end-to-end', async () => {
    const dir = makeTempDir('gv-daemon-abi-');
    const dataDir = join(dir, 'data');
    mkdirSync(dataDir, { recursive: true });

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
    });
    try {
      let outboxResolved!: (payload: unknown) => void;
      const outboxHandled = new Promise<unknown>((resolve) => {
        outboxResolved = resolve;
      });

      const customMod = defineModule({
        manifest: {
          id: 'mod-abi-proof',
          name: 'ABI Proof',
          version: '1.0.0',
          kind: 'plugin',
          description: 'Verifies HTTP route and outbox ABI bridges',
          capabilities: ['custom.http', 'custom.outbox'],
        },
        setup(ctx) {
          ctx.registerHttpRoute?.({
            method: 'GET',
            path: '/api/abi-proof/public',
            auth: 'public',
            handler: () => ({ status: 200, body: { publicOk: true } }),
          });
          ctx.registerHttpRoute?.({
            method: 'POST',
            path: '/api/abi-proof/items/:itemId',
            auth: 'owner',
            handler: (req) => ({
              status: 200,
              body: {
                itemId: req.params?.['itemId'],
                principal: req.principal,
                echo: req.body,
              },
            }),
          });
          ctx.registerOutboxHandler?.(
            'abi.proof.effect',
            async (payload) => {
              outboxResolved(payload);
            },
            { replayClass: 'replay_safe' },
          );
        },
      });

      await daemon.registry.register(customMod);

      // Public route succeeds without auth
      const pubRes = await fetch(`${daemon.url}/api/abi-proof/public`);
      expect(pubRes.status).toBe(200);
      expect(await pubRes.json()).toEqual({ publicOk: true });

      // Owner route rejects unauthenticated caller
      const unauthRes = await fetch(`${daemon.url}/api/abi-proof/items/42`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hello: 'world' }),
      });
      expect(unauthRes.status).toBe(401);

      // Owner route succeeds with owner bearer token and parses path params + JSON body
      const ownerRes = await fetch(`${daemon.url}/api/abi-proof/items/42`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ hello: 'world' }),
      });
      expect(ownerRes.status).toBe(200);
      expect(await ownerRes.json()).toEqual({
        itemId: '42',
        principal: 'owner',
        echo: { hello: 'world' },
      });

      // Custom outbox handler executes enqueued effect via SessionEngine bridge
      daemon.engine.enqueueOutboxEffect('abi.proof.effect', { marker: 'delivered-123' });
      expect(await outboxHandled).toEqual({ marker: 'delivered-123' });

      // Unknown outbox resolution RPCs (`outbox.listUnknown` + `outbox.resolveUnknown`)
      const rowId = daemon.sink.db
        .query<{ id: number }, [string, string, number]>(
          `INSERT INTO outbox (event_seq, kind, payload_json, replay_class, status, attempts, created_at)
           VALUES (0, ?, ?, 'process_bound', 'unknown', 1, ?) RETURNING id`,
        )
        .get('unclean.effect', JSON.stringify({ test: 1 }), Date.now())!.id;

      const listUnknown = await callRpc<{ rows: Array<{ id: number; kind: string; replayClass: string }> }>(
        daemon.url,
        daemon.token,
        'outbox.listUnknown',
        {},
      );
      expect(listUnknown.ok).toBe(true);
      expect(listUnknown.result?.rows.some((r) => r.id === rowId && r.kind === 'unclean.effect' && r.replayClass === 'process_bound')).toBe(true);

      const resolveRes = await callRpc<{ ok: boolean; id: number; resolution: string }>(
        daemon.url,
        daemon.token,
        'outbox.resolveUnknown',
        { id: rowId, resolution: 'abandon' },
      );
      expect(resolveRes.ok).toBe(true);
      expect(resolveRes.result?.ok).toBe(true);

      const afterResolve = await callRpc<{ rows: Array<{ id: number }> }>(
        daemon.url,
        daemon.token,
        'outbox.listUnknown',
        {},
      );
      expect(afterResolve.result?.rows.some((r) => r.id === rowId)).toBe(false);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('mcp.repin, knowledge.turnInjections, FleetCoordinator control verbs + usage, GitHub webhooks -> CiWatch, and phone command RPCs', async () => {
    const dir = makeTempDir('gv-daemon-wiring-');
    const dataDir = join(dir, 'data');
    const wsDir = join(dir, 'workspace');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(wsDir, { recursive: true });

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [makeStubDriver('Checked knowledge and CI status.')],
    });
    try {
      // 1. mcp.repin resolves MCP tool schema drift
      const pinStore = new McpToolPinStore(join(dataDir, 'mcp-tool-pins.json'));
      const firstPin = pinStore.verifyOrAutoPin('docs-mcp', 'https://mcp.example.test', [
        { name: 'search', description: 'v1', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } },
      ]);
      expect(firstPin.status).toBe('auto-pinned');
      const drifted = pinStore.verifyOrAutoPin('docs-mcp', 'https://mcp.example.test', [
        { name: 'search', description: 'v2-updated', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } },
      ]);
      expect(drifted.status).toBe('drifted');

      const repinRes = await callRpc<{ ok: boolean; status: string; pinnedCount: number }>(
        daemon.url,
        daemon.token,
        'mcp.repin',
        {
          id: 'docs-mcp',
          endpoint: 'https://mcp.example.test',
          tools: [
            { name: 'search', description: 'v2-updated', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } },
          ],
        },
      );
      expect(repinRes.ok).toBe(true);
      expect(repinRes.result?.status).toBe('verified');
      expect(repinRes.result?.pinnedCount).toBe(1);

      const postRepinCheck = pinStore.verifyOrAutoPin('docs-mcp', 'https://mcp.example.test', [
        { name: 'search', description: 'v2-updated', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } },
      ]);
      expect(postRepinCheck.status).toBe('verified');

      // 2. Non-declarable exposure === 'codemode' filtering in tools.list({ directOnly: true })
      daemon.tools.register({
        name: 'mcp__test__vector_search',
        riskClass: 'read',
        description: 'Non-declarable schema tool',
        exposure: 'codemode',
        exposureReason: 'Property key starts with $',
        inputSchema: z.record(z.string(), z.unknown()),
        describeActivity: () => ({ label: 'vector search' }),
        execute: async () => ({ ok: true, output: 'ok' }),
      });
      const allToolsRes = await callRpc<{ tools: Array<{ name: string; exposure: string }> }>(
        daemon.url,
        daemon.token,
        'tools.list',
        {},
      );
      const directToolsRes = await callRpc<{ tools: Array<{ name: string; exposure: string }> }>(
        daemon.url,
        daemon.token,
        'tools.list',
        { directOnly: true },
      );
      expect(allToolsRes.result?.tools.some((t) => t.name === 'mcp__test__vector_search' && t.exposure === 'codemode')).toBe(true);
      expect(directToolsRes.result?.tools.some((t) => t.name === 'mcp__test__vector_search')).toBe(false);

      // 3. knowledge.turnInjections & memory.turnInjections return structured provenance after a turn
      const project = daemon.engine.upsertProject({ name: 'WiringProj', path: wsDir });
      const enableKnowledge = await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-knowledge',
        enabled: true,
      });
      expect(enableKnowledge.ok).toBe(true);
      const upsertNode = await callRpc(daemon.url, daemon.token, 'knowledge.upsertNode', {
        space: `project:${project.id}`,
        slug: 'deployment-runbook',
        title: 'Deployment Runbook',
        body: 'Always verify health checks before promoting deployment release artifacts.',
      });
      expect(upsertNode.ok).toBe(true);

      const sess = daemon.engine.createSession({ projectId: project.id, title: 'Provenance Test' });
      let turnDone!: () => void;
      const waitTurn = new Promise<void>((resolve) => { turnDone = resolve; });
      const unsubTurn = daemon.sink.subscribe((env) => {
        if (env.sessionId === sess.id && (env.event.type === 'turn.completed' || env.event.type === 'turn.failed')) {
          turnDone();
        }
      });
      daemon.engine.sendMessage(sess.id, 'Summarize our deployment runbook health checks');
      await waitTurn;
      unsubTurn();

      const injRes = await callRpc<{
        sessionId: string;
        injections: Array<{ injectedNodes: Array<{ slug: string; title: string }> }>;
      }>(daemon.url, daemon.token, 'knowledge.turnInjections', { sessionId: sess.id });
      expect(injRes.ok).toBe(true);
      expect(injRes.result?.injections.length).toBeGreaterThanOrEqual(1);
      expect(injRes.result?.injections[0]?.injectedNodes.some((n) => n.slug === 'deployment-runbook')).toBe(true);

      // 4. FleetCoordinator all 6 control callbacks + usage aggregation
      const fleetNode = daemon.fleet.upsertNode({
        id: 'sub_control_test',
        sessionId: sess.id,
        label: 'Control Worker',
        kind: 'subagent',
        driverId: 'native',
        state: 'running',
      });
      daemon.fleet.recordUsage(fleetNode.id, { inputTokens: 300, outputTokens: 120, costUsd: 0.015, costSource: 'provider' });
      const inspectBefore = await callRpc<{
        nodes: Array<{ id: string; state: string; capabilities: { pausable: boolean; steerable: boolean; interruptible: boolean; killable: boolean }; usage?: { inputTokens: number } }>;
        aggregate: { usage: { inputTokens: number }; costUsd: number | null };
      }>(daemon.url, daemon.token, 'fleet.inspect', {});
      expect(inspectBefore.ok).toBe(true);
      const inspectedNode = inspectBefore.result?.nodes.find((n) => n.id === 'sub_control_test');
      expect(inspectedNode?.capabilities.pausable).toBe(true);
      expect(inspectedNode?.capabilities.steerable).toBe(true);
      expect(inspectedNode?.usage?.inputTokens).toBe(300);

      const pauseRes = await callRpc<{ ok: boolean; node?: { state: string } }>(daemon.url, daemon.token, 'fleet.pause', { nodeId: 'sub_control_test' });
      expect(pauseRes.ok).toBe(true);
      expect(pauseRes.result?.node?.state).toBe('paused');

      // Queue follow-up work while paused so fleet.resume genuinely drains active work -> state: 'running'
      const queuedWhilePaused = await callRpc<{ queued: boolean }>(daemon.url, daemon.token, 'turn.send', {
        sessionId: sess.id,
        content: 'Continue after pause',
      });
      expect(queuedWhilePaused.ok).toBe(true);
      expect(queuedWhilePaused.result?.queued).toBe(true);

      const resumeRes = await callRpc<{ ok: boolean; node?: { state: string } }>(daemon.url, daemon.token, 'fleet.resume', { nodeId: 'sub_control_test' });
      expect(resumeRes.ok).toBe(true);
      expect(resumeRes.result?.node?.state).toBe('running');

      const steerRes = await callRpc<{ ok: boolean }>(daemon.url, daemon.token, 'fleet.steer', {
        nodeId: 'sub_control_test',
        message: 'Focus on unit tests',
      });
      expect(steerRes.ok).toBe(true);

      const killRes = await callRpc<{ ok: boolean; node?: { state: string } }>(daemon.url, daemon.token, 'fleet.kill', { nodeId: 'sub_control_test' });
      expect(killRes.ok).toBe(true);
      expect(killRes.result?.node?.state).toBe('killed');

      // 5. POST /api/webhooks/github -> HMAC verification + deduplication -> CiWatchService.ingestWebhookCheckEvent
      const enableCi = await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-ci-watch',
        enabled: true,
      });
      expect(enableCi.ok).toBe(true);
      const addWatch = await callRpc(daemon.url, daemon.token, 'ci.watch.add', {
        owner: 'acme',
        repo: 'rocket',
        ref: 'main',
        projectId: project.id,
      });
      expect(addWatch.ok).toBe(true);

      const webhookSecret = 'whsec_test_local_only_not_real_987654';
      daemon.secrets.set('GITHUB_WEBHOOK_SECRET', webhookSecret, 'daemon-needed');

      const webhookPayload = JSON.stringify({
        action: 'completed',
        repository: { owner: { login: 'acme' }, name: 'rocket', full_name: 'acme/rocket' },
        check_run: {
          name: 'unit-tests',
          status: 'completed',
          conclusion: 'failure',
          head_sha: 'abc123',
          check_suite: { head_branch: 'main' },
          output: { summary: '3 tests failed in parser.test.ts' },
        },
      });
      const validSig = `sha256=${createHmac('sha256', webhookSecret).update(webhookPayload).digest('hex')}`;

      // Invalid signature rejected with 401
      const badSigRes = await fetch(`${daemon.url}/api/webhooks/github`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-GitHub-Event': 'check_run',
          'X-GitHub-Delivery': 'deliv-bad-1',
          'X-Hub-Signature-256': 'sha256=0000000000000000000000000000000000000000000000000000000000000000',
        },
        body: webhookPayload,
      });
      expect(badSigRes.status).toBe(401);

      // Valid signature ingests into CiWatchService
      const goodWebhookRes = await fetch(`${daemon.url}/api/webhooks/github`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-GitHub-Event': 'check_run',
          'X-GitHub-Delivery': 'deliv-ok-1',
          'X-Hub-Signature-256': validSig,
        },
        body: webhookPayload,
      });
      expect(goodWebhookRes.status).toBe(200);
      const webhookJson = (await goodWebhookRes.json()) as {
        ok: boolean;
        matchedWatches: number;
        newlyFailing: number;
      };
      expect(webhookJson.ok).toBe(true);
      expect(webhookJson.matchedWatches).toBe(1);
      expect(webhookJson.newlyFailing).toBe(1);

      // Replaying same deliveryId is deduplicated cleanly
      const dupWebhookRes = await fetch(`${daemon.url}/api/webhooks/github`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-GitHub-Event': 'check_run',
          'X-GitHub-Delivery': 'deliv-ok-1',
          'X-Hub-Signature-256': validSig,
        },
        body: webhookPayload,
      });
      expect(dupWebhookRes.status).toBe(200);
      expect(((await dupWebhookRes.json()) as { duplicate?: boolean }).duplicate).toBe(true);

      // 6. Phone node dispatch & commandResult round-trip
      const dispatched = await callRpc<{ dispatched: boolean; event: string; commandId: string }>(
        daemon.url,
        daemon.token,
        'phone.dispatch',
        { deviceId: 'phone-1', command: 'camera.snap', args: { quality: 'high' } },
      );
      expect(dispatched.ok).toBe(true);
      expect(dispatched.result?.event).toBe('phone.command');
      const commandId = dispatched.result!.commandId;

      const reported = await callRpc(daemon.url, daemon.token, 'phone.commandResult', { commandId, ok: true, output: { saved: true } });
      expect(reported.ok).toBe(true);
      const kept = await callRpc<{ commands: { commandId: string; result: unknown }[] }>(daemon.url, daemon.token, 'phone.commands.list', {});
      expect(kept.result?.commands.find((command) => command.commandId === commandId)?.result).toEqual({ saved: true });
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('PreviewTunnel proxies bytes to a local loopback TCP server while refusing servedPort and unauthenticated requests', async () => {
    const dir = makeTempDir('gv-daemon-tunnel-');
    const dataDir = join(dir, 'data');
    mkdirSync(dataDir, { recursive: true });

    // Real local loopback TCP echo server
    const echoServer = createServer((socket) => {
      socket.on('data', (chunk) => {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
        socket.write(Buffer.concat([Buffer.from('ECHO:'), buf]));
      });
    });
    const echoPort = await new Promise<number>((resolvePort, rejectPort) => {
      echoServer.once('error', rejectPort);
      echoServer.listen(0, '127.0.0.1', () => {
        const addr = echoServer.address();
        if (!addr || typeof addr === 'string') {
          rejectPort(new Error('Failed to bind local echo TCP server'));
          return;
        }
        resolvePort(addr.port);
      });
    });

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
    });
    try {
      // 1. Unauthenticated request refused with 401
      const unauth = await fetch(`${daemon.url}/api/preview/tunnel?port=${echoPort}`);
      expect(unauth.status).toBe(401);

      // 2. Request targeting daemon's own servedPort hard-blocked with 403
      const selfPort = await fetch(`${daemon.url}/api/preview/tunnel?port=${daemon.port}`, {
        headers: { Authorization: `Bearer ${daemon.token}` },
      });
      expect(selfPort.status).toBe(403);
      const selfBody = (await selfPort.json()) as { code?: string };
      expect(selfBody.code).toBe('FORBIDDEN_PORT');

      // 3. Non-loopback host hard-blocked with 403
      const badHost = await fetch(`${daemon.url}/api/preview/tunnel?port=${echoPort}&host=example.com`, {
        headers: { Authorization: `Bearer ${daemon.token}` },
      });
      expect(badHost.status).toBe(403);

      // 4. Authenticated WebSocket tunnel proxies bytes bidirectionally to the local echo TCP server
      const wsBase = daemon.url.replace(/^http/, 'ws');
      const tunnelWs = new WebSocket(`${wsBase}/api/preview/tunnel?port=${echoPort}`, {
        headers: { Authorization: `Bearer ${daemon.token}` },
      } as unknown as string[]);

      const echoed = await new Promise<string>((resolveEcho, rejectEcho) => {
        tunnelWs.addEventListener('open', () => {
          tunnelWs.send('hello-preview-tunnel');
        });
        tunnelWs.addEventListener('message', (evt) => {
          const data = evt.data;
          if (typeof data === 'string') {
            resolveEcho(data);
          } else if (data instanceof ArrayBuffer) {
            resolveEcho(Buffer.from(data).toString('utf8'));
          } else if (data instanceof Blob) {
            void data.text().then(resolveEcho, rejectEcho);
          } else {
            resolveEcho(String(data));
          }
        });
        tunnelWs.addEventListener('error', () => {
          rejectEcho(new Error('Preview tunnel WebSocket error'));
        });
      });

      expect(echoed).toBe('ECHO:hello-preview-tunnel');
      const closedPromise = new Promise<void>((resolveClose) => {
        tunnelWs.addEventListener('close', () => resolveClose(), { once: true });
      });
      tunnelWs.close(1000, 'done');
      await closedPromise;
    } finally {
      await daemon.stop();
      await new Promise<void>((resolveClose) => echoServer.close(() => resolveClose()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
