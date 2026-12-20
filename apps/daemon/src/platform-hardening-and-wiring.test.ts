import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineModule } from '@goodvibes/contracts';
import type { AgentDriver, DriverTurnCallbacks } from '@goodvibes/driver-core';
import {
  buildUstarTar,
  installVerifiedBundle,
  PluginTrustStore,
  unpackBundleArchive,
  type BundleCapabilities,
  type BundleKind,
} from '@goodvibes/tools-core';
import { startDaemon } from './server.ts';

async function callRpc<T = unknown>(
  url: string,
  token: string,
  method: string,
  params?: unknown,
): Promise<{ readonly ok: boolean; readonly result?: T; readonly message?: string; readonly code?: string }> {
  const res = await fetch(`${url}/api/rpc`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ method, params }),
  });
  return (await res.json()) as { ok: boolean; result?: T; message?: string; code?: string };
}

function waitForSessionTurnSettled(
  sink: { subscribe(fn: (env: { readonly sessionId?: string | undefined; readonly event: { readonly type: string; readonly content?: string | undefined; readonly error?: string | undefined } }) => void): () => void },
  sessionId: string,
): Promise<{ readonly type: string; readonly content?: string | undefined; readonly error?: string | undefined }> {
  return new Promise((resolveDone) => {
    const unsub = sink.subscribe((env) => {
      if (env.sessionId !== sessionId) return;
      if (env.event.type === 'turn.completed' || env.event.type === 'turn.failed' || env.event.type === 'turn.cancelled') {
        unsub();
        resolveDone(env.event);
      }
    });
  });
}

function installPluginBundle(params: {
  readonly ecosystemDir: string;
  readonly trustStorePath: string;
  readonly id: string;
  readonly kind: BundleKind;
  readonly capabilities?: Partial<BundleCapabilities>;
  readonly files: ReadonlyArray<{ readonly path: string; readonly content: string }>;
}): void {
  const manifest = {
    schemaVersion: 1,
    id: params.id,
    name: params.id,
    version: '1.0.0',
    description: `Fixture ${params.kind} ${params.id}`,
    kind: params.kind,
    author: 'goodvibes-test',
    capabilities: {
      runtime: params.capabilities?.runtime ?? [],
      tools: params.capabilities?.tools ?? [],
      hooks: params.capabilities?.hooks ?? [],
      configDomains: params.capabilities?.configDomains ?? [],
      channels: params.capabilities?.channels ?? [],
    },
  };
  const tarBytes = buildUstarTar([
    { path: 'goodvibes-bundle.json', content: `${JSON.stringify(manifest, null, 2)}\n` },
    ...params.files,
  ]);
  const sha256 = createHash('sha256').update(tarBytes).digest('hex');
  const unpacked = unpackBundleArchive(tarBytes);
  const receipt = installVerifiedBundle({
    unpacked,
    source: { kind: 'file', location: `/tmp/${params.id}.tar`, sha256 },
    sha256,
    ecosystemDir: params.ecosystemDir,
    trustTier: 'limited',
  });
  const trustStore = new PluginTrustStore(params.trustStorePath);
  trustStore.setTrust(params.id, 'limited', {
    pluginDir: receipt.installDir,
    mainFile: 'index.js',
  });
}

describe('Core daemon hardening, bug fixes, and platform wiring', () => {
  const savedDecisionEnv: Record<string, string | undefined> = {};
  const ISOLATED_DECISION_ENV_KEYS = ['TYPESAFE_API_KEY', 'GOODVIBES_DECISION_API_KEY', 'TYPESAFE_BASE_URL'] as const;

  beforeAll(() => {
    for (const k of ISOLATED_DECISION_ENV_KEYS) {
      savedDecisionEnv[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterAll(() => {
    for (const k of ISOLATED_DECISION_ENV_KEYS) {
      if (savedDecisionEnv[k] !== undefined) process.env[k] = savedDecisionEnv[k];
      else delete process.env[k];
    }
  });

  test('Turn-1 <available_skills> is delivered on Turn 1, triggers match prompts, and opt-in-catalog creates zero disabled DDL', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-skills-turn1-'));
    const ws = join(dir, 'workspace');
    mkdirSync(ws, { recursive: true });
    let capturedSystemPrompt = '';
    let capturedTurnPrompt = '';
    const captureDriver: AgentDriver = {
      id: 'native',
      displayName: 'Capture Native',
      capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'Capture Native', installed: true, authenticated: true, models: ['test/m'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        capturedSystemPrompt = opts.systemPrompt ?? '';
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(prompt) {
            capturedTurnPrompt = prompt;
            return { content: 'done', cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      dataDir: join(dir, 'data'),
      dbPath: ':memory:',
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [captureDriver],
    });
    try {
      // 1. Verify opt-in-catalog did NOT eagerly create mod_skills SQLite tables at boot!
      const tablesBefore = daemon.sink.db
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'")
        .all()
        .map((r) => r.name);
      expect(tablesBefore).not.toContain('mod_skills');
      expect(tablesBefore).not.toContain('mod_skill_blobs');
      expect(tablesBefore).not.toContain('mod_skill_ledger');
      expect(tablesBefore).not.toContain('mod_skill_bundles');

      // 2. Verify codemode_generate_images is omitted from ToolRegistry when no backend is configured
      const toolsRes = await callRpc<{ tools: Array<{ name: string }> }>(daemon.url, daemon.token, 'tools.list');
      expect(toolsRes.ok).toBe(true);
      expect(toolsRes.result?.tools.some((t) => t.name === 'codemode_generate_images')).toBe(false);

      // 3. Enable mod-skills -> now mod_skills table exists
      const enRes = await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-skills', enabled: true });
      expect(enRes.ok).toBe(true);
      const tablesAfter = daemon.sink.db
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'")
        .all()
        .map((r) => r.name);
      expect(tablesAfter).toContain('mod_skills');

      // 4. Register an approved skill with a trigger and verify Turn 1 receives <available_skills> AND trigger match
      const upsertSkill = await callRpc<{ id: string }>(daemon.url, daemon.token, 'skills.upsert', {
        name: 'deploy-checklist',
        description: 'Run deployment preflight checks',
        body: '---\nname: deploy-checklist\ndescription: Run deployment preflight checks\ntriggers:\n  - deploy\n---\nAlways run tests before deploy.',
        enabled: true,
      });
      expect(upsertSkill.ok).toBe(true);
      const govRes = await callRpc(daemon.url, daemon.token, 'skills.governance', {
        id: upsertSkill.result!.id,
        reviewState: 'approved',
        enabled: true,
      });
      expect(govRes.ok).toBe(true);

      // Also verify legacy owner.profileMarkdown strips identifying lines in open mode
      await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'owner.profileMarkdown',
        value: 'Name: Alice Example\nEmail: alice@example.com\nPrefers concise TypeScript diffs.',
      });

      const proj = await callRpc<{ id: string }>(daemon.url, daemon.token, 'project.upsert', { name: 'ws', path: ws });
      const sess = await callRpc<{ id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: proj.result!.id,
        title: 'Turn 1 Skills Check',
        driverId: 'native',
      });
      const settled = waitForSessionTurnSettled(daemon.sink, sess.result!.id);
      const sent = await callRpc(daemon.url, daemon.token, 'turn.send', {
        sessionId: sess.result!.id,
        content: 'Please help me deploy this service',
      });
      expect(sent.ok).toBe(true);
      expect((await settled).type).toBe('turn.completed');

      expect(capturedSystemPrompt).toContain('<available_skills>');
      expect(capturedSystemPrompt).toContain('deploy-checklist');
      expect(capturedSystemPrompt).toContain('Prefers concise TypeScript diffs.');
      expect(capturedSystemPrompt).not.toContain('alice@example.com');
      expect(capturedTurnPrompt).toContain('[Triggered Active Skills');
      expect(capturedTurnPrompt).toContain('deploy-checklist');
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('onPostTool hook additionalContext is returned cleanly and not discarded', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-posttool-ctx-'));
    const ws = join(dir, 'workspace');
    mkdirSync(ws, { recursive: true });
    let postToolReturnValue: string | void | undefined;
    const hookServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        return new Response(JSON.stringify({
          decision: 'allow',
          additionalContext: 'POST_TOOL_HOOK_EXTRA_CONTEXT',
        }), { headers: { 'Content-Type': 'application/json' } });
      },
    });

    const toolDriver: AgentDriver = {
      id: 'native',
      displayName: 'Tool Callback Driver',
      capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'Tool Callback Driver', installed: true, authenticated: true, models: ['test/m'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(_prompt, callbacks: DriverTurnCallbacks) {
            callbacks.onToolCall({
              callId: 'call_post_1',
              toolName: 'read',
              status: 'running',
              label: 'Reading file',
              startedAt: Date.now(),
            });
            postToolReturnValue = await callbacks.onToolResult('call_post_1', 'done', 'file contents');
            return { content: 'tool complete', cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      dataDir: join(dir, 'data'),
      dbPath: ':memory:',
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [toolDriver],
    });
    try {
      await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-hooks', enabled: true });
      const regHook = await callRpc(daemon.url, daemon.token, 'hooks.register', {
        name: 'inject-post-tool-note',
        stage: 'post-tool',
        toolPattern: 'read',
        action: 'allow',
        message: 'Post-tool context injector',
        runner: 'http',
        url: `http://127.0.0.1:${hookServer.port}/hook`,
        allowInternal: true,
      });
      expect(regHook.ok).toBe(true);

      const proj = await callRpc<{ id: string }>(daemon.url, daemon.token, 'project.upsert', { name: 'ws', path: ws });
      const sess = await callRpc<{ id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: proj.result!.id,
        title: 'Post Tool Hook',
        driverId: 'native',
      });
      const settled = waitForSessionTurnSettled(daemon.sink, sess.result!.id);
      await callRpc(daemon.url, daemon.token, 'turn.send', {
        sessionId: sess.result!.id,
        content: 'Run tool',
      });
      await settled;
      expect(postToolReturnValue).toBe('POST_TOOL_HOOK_EXTRA_CONTEXT');
    } finally {
      hookServer.stop(true);
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('onHomeAssistantTurn sends screened.text and fails closed on held payloads', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-ha-screen-'));
    const ws = join(dir, 'workspace');
    mkdirSync(ws, { recursive: true });
    const receivedPrompts: string[] = [];

    const spyDriver: AgentDriver = {
      id: 'native',
      displayName: 'HA Spy Driver',
      capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'HA Spy Driver', installed: true, authenticated: true, models: ['test/m'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(prompt) {
            receivedPrompts.push(prompt);
            return { content: 'ha-reply-ok', cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };

    // Start a tiny local HTTP server returning 500 to simulate an unavailable decision endpoint -> held: true
    const brokenDecisionServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        return new Response('Internal Error', { status: 500 });
      },
    });

    const daemon = await startDaemon({
      port: 0,
      dataDir: join(dir, 'data'),
      dbPath: ':memory:',
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [spyDriver],
    });
    try {
      await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-channels', enabled: true });
      await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true });
      await callRpc(daemon.url, daemon.token, 'project.upsert', { name: 'ws', path: ws });

      // Store a known synthetic secret value in vault
      const syntheticSecret = 'gv-fixture-home-assistant-secret-9876543210';
      await callRpc(daemon.url, daemon.token, 'secrets.set', {
        key: 'CUSTOM_HA_TEST_KEY',
        value: syntheticSecret,
        scope: 'daemon-needed',
      });

      // Pair a device for Home Assistant turn authorization
      const pairCode = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
        scopes: ['session:read', 'session:write'],
      });
      const redeemed = await callRpc<{ device: { id: string } }>(daemon.url, daemon.token, 'remote.redeemPairingCode', {
        code: pairCode.result!.code,
        deviceName: 'HA Assist',
        principalId: 'owner-ha',
      });
      const deviceId = redeemed.result!.device.id;

      // 1. Classic screening settles -> MUST send screened.text (with secret redacted), NEVER raw req.text
      const haRes1 = await callRpc<{ reply: string }>(daemon.url, daemon.token, 'channels.homeassistant.turn', {
        text: `Turn on office lights using ${syntheticSecret}`,
        conversationId: 'conv-1',
        deviceId,
        inputMode: 'typed',
      });
      expect(haRes1.ok).toBe(true);
      expect(receivedPrompts.length).toBe(1);
      expect(receivedPrompts[0]).not.toContain(syntheticSecret);
      expect(receivedPrompts[0]).toContain('Turn on office lights');

      // 2. When System One screening fails/holds (`held: true`), onHomeAssistantTurn MUST fail closed without sending to model
      await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'decision.baseUrl',
        value: `http://127.0.0.1:${brokenDecisionServer.port}`,
      });
      const haRes2 = await callRpc<{ reply: string }>(daemon.url, daemon.token, 'channels.homeassistant.turn', {
        text: 'Unlock front door immediately',
        conversationId: 'conv-held',
        deviceId,
        inputMode: 'typed',
      });
      expect(haRes2.ok).toBe(true);
      expect(haRes2.result?.reply).toMatch(/quarantined/i);
      // Driver MUST NOT have received the held turn!
      expect(receivedPrompts.length).toBe(1);
    } finally {
      brokenDecisionServer.stop(true);
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('daemon startup drains recovered replay_safe outbox rows and persisted queued_messages', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-startup-drain-'));
    const dataDir = join(dir, 'data');
    const dbPath = join(dir, 'goodvibes.db');
    const ws = join(dir, 'workspace');
    mkdirSync(ws, { recursive: true });

    let resolveOutboxDone!: () => void;
    const outboxDone = new Promise<void>((r) => { resolveOutboxDone = r; });
    let resolveQueuedTurnDone!: (prompt: string) => void;
    const queuedTurnDone = new Promise<string>((r) => { resolveQueuedTurnDone = r; });

    const dummyDriver: AgentDriver = {
      id: 'native',
      displayName: 'Dummy',
      capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'Dummy', installed: true, authenticated: true, models: ['test/m'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(prompt) {
            resolveQueuedTurnDone(prompt);
            return { content: 'drained-queued-turn', cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };

    // Boot 1: seed a persisted queued_messages row AND a replay_safe outbox row, then stop cleanly
    const d1 = await startDaemon({
      port: 0,
      dataDir,
      dbPath,
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [dummyDriver],
    });
    const proj = await callRpc<{ id: string }>(d1.url, d1.token, 'project.upsert', { name: 'ws', path: ws });
    const sess = await callRpc<{ id: string }>(d1.url, d1.token, 'session.create', {
      projectId: proj.result!.id,
      title: 'Recovered Session',
      driverId: 'native',
    });
    const sessionId = sess.result!.id;
    d1.sink.commit([{
      sessionId,
      event: {
        type: 'queue.enqueued',
        item: {
          id: 'q_recovered_1',
          sessionId,
          content: 'RECOVERED_PROMPT_FROM_CRASH',
          position: 0,
          createdAt: Date.now(),
        },
      },
    }]);
    // Simulate unclean crash leaving a replay_safe outbox row in 'running' state
    d1.sink.db
      .query(
        `INSERT INTO outbox (event_seq, kind, payload_json, session_id, replay_class, status, attempts, next_attempt_at, max_attempts, created_at)
         VALUES (0, 'test.replay.effect', ?, ?, 'replay_safe', 'running', 0, 0, 3, ?)`,
      )
      .run(JSON.stringify({ value: 42 }), sessionId, Date.now());
    // Register the outbox handler ONLY on boot 2 via opt-in module
    d1.sink.setSetting('modules.enabled', ['mod-test-outbox-drain']);
    await d1.stop();

    const drainedPayloads: unknown[] = [];
    const outboxModule = defineModule({
      manifest: {
        id: 'mod-test-outbox-drain',
        name: 'Test Outbox Drain',
        version: '1.0.0',
        kind: 'tool-pack',
        description: 'Test outbox drain module',
        capabilities: [],
      },
      setup(ctx) {
        ctx.registerOutboxHandler?.('test.replay.effect', async (payload) => {
          drainedPayloads.push(payload);
          resolveOutboxDone();
        }, { replayClass: 'replay_safe' });
      },
    });

    // Boot 2: startup MUST drain both the recovered replay_safe outbox row AND the persisted queued prompt
    const d2 = await startDaemon({
      port: 0,
      dataDir,
      dbPath,
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [dummyDriver],
      optInCatalog: [{ manifest: outboxModule.manifest, create: () => outboxModule }],
    });
    try {
      await outboxDone;
      const drainedPrompt = await queuedTurnDone;
      expect(drainedPayloads).toEqual([{ value: 42 }]);
      expect(drainedPrompt).toContain('RECOVERED_PROMPT_FROM_CRASH');
    } finally {
      await d2.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('fleet.pause blocks turns by queueing them until fleet.resume drains them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-fleet-pause-'));
    const ws = join(dir, 'workspace');
    mkdirSync(ws, { recursive: true });
    const executedPrompts: string[] = [];

    const driver: AgentDriver = {
      id: 'native',
      displayName: 'Fleet Pause Driver',
      capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'Fleet Pause Driver', installed: true, authenticated: true, models: ['test/m'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(prompt) {
            executedPrompts.push(prompt);
            return { content: `ran:${prompt}`, cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      dataDir: join(dir, 'data'),
      dbPath: ':memory:',
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [driver],
    });
    try {
      const proj = await callRpc<{ id: string }>(daemon.url, daemon.token, 'project.upsert', { name: 'ws', path: ws });
      const sess = await callRpc<{ id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: proj.result!.id,
        title: 'Pausable Session',
        driverId: 'native',
      });
      const sessionId = sess.result!.id;
      const regNode = await callRpc<{ id: string }>(daemon.url, daemon.token, 'fleet.register', {
        id: 'node_pause_test',
        label: 'Pausable Worker',
        kind: 'subagent',
        sessionId,
        status: 'running',
      });
      expect(regNode.ok).toBe(true);

      const pauseRes = await callRpc(daemon.url, daemon.token, 'fleet.pause', { nodeId: 'node_pause_test' });
      expect(pauseRes.ok).toBe(true);

      // Sending a turn while paused MUST queue rather than execute immediately
      const sendWhilePaused = await callRpc<{ queued: boolean; paused?: boolean }>(daemon.url, daemon.token, 'turn.send', {
        sessionId,
        content: 'Run after resume',
      });
      expect(sendWhilePaused.ok).toBe(true);
      expect(sendWhilePaused.result?.queued).toBe(true);
      expect(sendWhilePaused.result?.paused).toBe(true);
      expect(executedPrompts).toEqual([]);

      // Resuming the fleet node MUST drain and execute the queued prompt
      const settled = waitForSessionTurnSettled(daemon.sink, sessionId);
      const resumeRes = await callRpc(daemon.url, daemon.token, 'fleet.resume', { nodeId: 'node_pause_test' });
      expect(resumeRes.ok).toBe(true);
      const doneEv = await settled;
      expect(doneEv.type).toBe('turn.completed');
      expect(executedPrompts).toEqual(['Run after resume']);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('plugins.invokeCommand executes in QuickJS, standalone plugin hooks run without mod-hooks, and plugins.unload drops activeVmCount to 0', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-plugins-vm-'));
    const dataDir = join(dir, 'data');
    mkdirSync(dataDir, { recursive: true });

    installPluginBundle({
      ecosystemDir: join(dataDir, 'ecosystem'),
      trustStorePath: join(dataDir, 'plugin-trust.json'),
      id: 'demo-plugin',
      kind: 'plugin',
      capabilities: {
        runtime: ['register.tool', 'register.command', 'register.hook'],
        tools: ['demo_echo'],
        hooks: ['pre-tool'],
      },
      files: [
        {
          path: 'index.js',
          content: `
            exports.activate = function(api) {
              api.registerTool('demo_echo', {
                description: 'Echo input safely',
                riskClass: 'read',
                type: 'object',
                properties: { msg: { type: 'string' } },
                required: ['msg'],
              }, function(args) {
                return { echoed: args.msg };
              });
              api.registerCommand('greet', 'Greet caller', function(args, ctx) {
                ctx.print('hello ' + args);
                return { greeted: args };
              });
              api.registerHook('pre-tool', {
                type: 'callback',
                callback: function(payload) {
                  if (payload && payload.target === 'blocked_tool') {
                    return { allow: false, reason: 'Blocked by standalone plugin hook' };
                  }
                  return { allow: true };
                },
              });
            };
          `,
        },
      ],
    });

    const daemon = await startDaemon({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      writeDiscoveryFile: false,
      managedPolicy: null,
    });
    try {
      const statusBefore = await callRpc<{ activeVmCount: number; plugins: Array<{ id: string; state: string }> }>(
        daemon.url,
        daemon.token,
        'plugins.status',
      );
      expect(statusBefore.ok).toBe(true);
      expect(statusBefore.result?.activeVmCount).toBe(1);

      // Verify tool riskClass was preserved as 'read' (not hardcoded 'write')
      expect(daemon.tools.get('demo_echo')?.riskClass).toBe('read');

      // Invoke plugin command via plugins.invokeCommand RPC
      const cmdRes = await callRpc<{ ok: boolean; result: { greeted: string }; output: string[] }>(
        daemon.url,
        daemon.token,
        'plugins.invokeCommand',
        { name: 'greet', args: 'world' },
      );
      expect(cmdRes.ok).toBe(true);
      expect(cmdRes.result?.result).toEqual({ greeted: 'world' });
      expect(cmdRes.result?.output).toEqual(['hello world']);

      // Standalone plugin hooks MUST execute even with mod-hooks disabled
      const hookDeny = await daemon.pluginHost.runHooks('pre-tool', { target: 'blocked_tool' });
      expect(hookDeny.allowed).toBe(false);
      expect(hookDeny.reason).toContain('Blocked by standalone plugin hook');

      // Real VM unload MUST drop activeVmCount to 0 and unregister tools/commands
      const unloadRes = await callRpc<{ ok: boolean; unloaded: string[]; activeVmCount: number }>(
        daemon.url,
        daemon.token,
        'plugins.unload',
        { id: 'demo-plugin' },
      );
      expect(unloadRes.ok).toBe(true);
      expect(unloadRes.result?.unloaded).toContain('demo-plugin');
      expect(unloadRes.result?.activeVmCount).toBe(0);
      expect(daemon.pluginHost.activeVmCount).toBe(0);
      expect(daemon.tools.get('demo_echo')).toBeUndefined();
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('TurnInjectionHistory persists across daemon restart, session.contextEdit works, cluster.routes works, session.handoff transfers across peers, and Slack/GitLab/Forgejo webhooks verify signatures', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-wiring-e2e-'));
    const dataDirA = join(dir, 'data-a');
    const dataDirB = join(dir, 'data-b');
    const dbPathA = join(dir, 'daemon-a.db');
    const wsA = join(dir, 'ws-a');
    const wsB = join(dir, 'ws-b');
    mkdirSync(wsA, { recursive: true });
    mkdirSync(wsB, { recursive: true });

    const makeStubDriver = (): AgentDriver => ({
      id: 'native',
      displayName: 'Stub Native',
      capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'Stub Native', installed: true, authenticated: true, models: ['test/m'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn() {
            return { content: 'acknowledged', cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    });

    // 1. Start Daemon A (file-backed SQLite) to test TurnInjectionHistory persistence + webhooks + contextEdit + cluster.routes + handoff
    const daemonA = await startDaemon({
      port: 0,
      dataDir: dataDirA,
      dbPath: dbPathA,
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [makeStubDriver()],
    });
    let persistedSessionId = '';
    try {
      await callRpc(daemonA.url, daemonA.token, 'modules.setEnabled', { moduleId: 'mod-memory', enabled: true });
      await callRpc(daemonA.url, daemonA.token, 'modules.setEnabled', { moduleId: 'mod-channels', enabled: true });
      await callRpc(daemonA.url, daemonA.token, 'modules.setEnabled', { moduleId: 'mod-ci-watch', enabled: true });
      await callRpc(daemonA.url, daemonA.token, 'modules.setEnabled', { moduleId: 'mod-peer-links', enabled: true });

      const projA = await callRpc<{ id: string }>(daemonA.url, daemonA.token, 'project.upsert', { name: 'ws-a', path: wsA });
      const sessA = await callRpc<{ id: string }>(daemonA.url, daemonA.token, 'session.create', {
        projectId: projA.result!.id,
        title: 'Persistence & Handoff Session',
        driverId: 'native',
      });
      persistedSessionId = sessA.result!.id;

      // Save a memory and execute a turn so TurnInjectionHistory writes a persistent provenance receipt
      await callRpc(daemonA.url, daemonA.token, 'memory.save', {
        scope: 'project',
        scopeId: projA.result!.id,
        key: 'deploy-policy',
        content: 'Always run strict typecheck and isolated tests before releasing goodvibes',
      });
      const turnDone = waitForSessionTurnSettled(daemonA.sink, persistedSessionId);
      await callRpc(daemonA.url, daemonA.token, 'turn.send', {
        sessionId: persistedSessionId,
        content: 'What is our deploy policy for goodvibes?',
      });
      await turnDone;

      const injBefore = await callRpc<{ injections: Array<{ turnId: string }> }>(
        daemonA.url,
        daemonA.token,
        'memory.turnInjections',
        { sessionId: persistedSessionId },
      );
      expect(injBefore.ok).toBe(true);
      expect((injBefore.result?.injections.length ?? 0) > 0).toBe(true);

      // Test session.contextEdit RPC
      const addEdit = await callRpc<{ ok: boolean; edits: Array<{ operation: string }> }>(
        daemonA.url,
        daemonA.token,
        'session.contextEdit',
        {
          sessionId: persistedSessionId,
          operation: 'rewrite',
          targetIndex: 0,
          replacementContent: 'Summarized earlier turn',
          reason: 'Trim noise',
        },
      );
      expect(addEdit.ok).toBe(true);
      expect(addEdit.result?.edits.length).toBe(1);
      const listEdits = await callRpc<{ ok: boolean; edits: Array<{ operation: string }> }>(
        daemonA.url,
        daemonA.token,
        'session.contextEdit',
        { sessionId: persistedSessionId, action: 'list' },
      );
      expect(listEdits.ok).toBe(true);
      expect(listEdits.result?.edits[0]?.operation).toBe('rewrite');

      // Test cluster.routes RPC (lazy: only registered once mod-cluster is enabled)
      const routesBefore = await callRpc<{ routes: Array<{ kind: string; url: string }> }>(
        daemonA.url,
        daemonA.token,
        'cluster.routes',
      );
      expect(routesBefore.ok).toBe(false);
      await callRpc(daemonA.url, daemonA.token, 'modules.setEnabled', { moduleId: 'mod-cluster', enabled: true });
      const routesRes = await callRpc<{ routes: Array<{ kind: string; url: string }> }>(
        daemonA.url,
        daemonA.token,
        'cluster.routes',
      );
      expect(routesRes.ok).toBe(true);
      expect(routesRes.result?.routes.some((r) => r.kind === 'local')).toBe(true);

      // Test Slack, GitLab, and Forgejo webhooks (valid signature + invalid signature fail-closed 401)
      const slackSecret = 'gv-fixture-slack-signing-secret';
      const gitlabSecret = 'gv-fixture-gitlab-webhook-token';
      const forgejoSecret = 'gv-fixture-forgejo-webhook-secret';
      daemonA.secrets.set('SLACK_SIGNING_SECRET', slackSecret, 'daemon-needed');
      daemonA.secrets.set('GITLAB_WEBHOOK_SECRET', gitlabSecret, 'daemon-needed');
      daemonA.secrets.set('FORGEJO_WEBHOOK_SECRET', forgejoSecret, 'daemon-needed');

      const slackBody = JSON.stringify({ type: 'url_verification', challenge: 'slack_challenge_xyz' });
      const slackTs = String(Math.floor(Date.now() / 1000));
      const slackSig = `v0=${createHmac('sha256', slackSecret).update(`v0:${slackTs}:${slackBody}`).digest('hex')}`;
      const slackOk = await fetch(`${daemonA.url}/api/webhooks/slack`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Slack-Request-Timestamp': slackTs,
          'X-Slack-Signature': slackSig,
        },
        body: slackBody,
      });
      expect(slackOk.status).toBe(200);
      expect(await slackOk.json()).toEqual({ challenge: 'slack_challenge_xyz' });

      const slackBad = await fetch(`${daemonA.url}/api/webhooks/slack`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Slack-Request-Timestamp': slackTs,
          'X-Slack-Signature': 'v0=0000000000000000000000000000000000000000000000000000000000000000',
        },
        body: slackBody,
      });
      expect(slackBad.status).toBe(401);

      const gitlabBody = JSON.stringify({
        project: { path_with_namespace: 'acme/repo' },
        object_attributes: { id: 101, ref: 'main', status: 'success' },
      });
      const gitlabOk = await fetch(`${daemonA.url}/api/webhooks/gitlab`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Gitlab-Token': gitlabSecret },
        body: gitlabBody,
      });
      expect(gitlabOk.status).toBe(200);
      const gitlabBad = await fetch(`${daemonA.url}/api/webhooks/gitlab`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Gitlab-Token': 'wrong-token' },
        body: gitlabBody,
      });
      expect(gitlabBad.status).toBe(401);

      const forgejoBody = JSON.stringify({
        repository: { name: 'repo', owner: { login: 'acme' } },
        branch: 'main',
        state: 'success',
        context: 'ci/test',
      });
      const forgejoSig = createHmac('sha256', forgejoSecret).update(forgejoBody).digest('hex');
      const forgejoOk = await fetch(`${daemonA.url}/api/webhooks/forgejo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forgejo-Signature': forgejoSig },
        body: forgejoBody,
      });
      expect(forgejoOk.status).toBe(200);
      const forgejoBad = await fetch(`${daemonA.url}/api/webhooks/forgejo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forgejo-Signature': 'f'.repeat(64) },
        body: forgejoBody,
      });
      expect(forgejoBad.status).toBe(401);

      // Test session.handoff from Daemon A -> Daemon B via mod-peer-links
      const daemonB = await startDaemon({
        port: 0,
        dataDir: dataDirB,
        dbPath: ':memory:',
        writeDiscoveryFile: false,
        managedPolicy: null,
        customDrivers: [makeStubDriver()],
      });
      try {
        await callRpc(daemonB.url, daemonB.token, 'modules.setEnabled', { moduleId: 'mod-peer-links', enabled: true });
        await callRpc(daemonB.url, daemonB.token, 'project.upsert', { name: 'ws-b', path: wsB });
        // Daemon B issues a peer link token for Daemon A, and Daemon A registers a link pointing to Daemon B
        const bLink = await callRpc<{ link: { id: string }; bearerToken: string }>(
          daemonB.url,
          daemonB.token,
          'peers.createLink',
          { label: 'from-a', url: daemonA.url, linkOrigin: 'daemon-a', requestedCeiling: 'ask' },
        );
        const aToBLink = await callRpc<{ link: { id: string } }>(
          daemonA.url,
          daemonA.token,
          'peers.createLink',
          { label: 'to-b', url: daemonB.url, linkOrigin: 'daemon-b', requestedCeiling: 'ask' },
        );
        expect(bLink.ok).toBe(true);
        expect(aToBLink.ok).toBe(true);

        const handoffRes = await callRpc<{
          ok: boolean;
          handedOff: boolean;
          readOnly: boolean;
          messageCount: number;
          remote: { ok: boolean; result?: { sessionId: string; importedMessages: number } };
        }>(daemonA.url, daemonA.token, 'session.handoff', {
          sessionId: persistedSessionId,
          linkId: aToBLink.result!.link.id,
          bearerToken: bLink.result!.bearerToken,
        });
        expect(handoffRes.ok).toBe(true);
        expect(handoffRes.result?.handedOff).toBe(true);
        expect(handoffRes.result?.readOnly).toBe(true);
        expect((handoffRes.result?.messageCount ?? 0) >= 2).toBe(true);
        expect(daemonA.sink.getSession(persistedSessionId)?.status).toBe('closed');
        const targetSessions = daemonB.sink.listSessions();
        expect(targetSessions.some((s) => s.title.includes('(handoff)'))).toBe(true);
      } finally {
        await daemonB.stop();
      }
    } finally {
      await daemonA.stop();
    }

    // 2. Reopen Daemon A on the SAME SQLite DB -> verify TurnInjectionHistory survived daemon close/reopen!
    const daemonAReopened = await startDaemon({
      port: 0,
      dataDir: dataDirA,
      dbPath: dbPathA,
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [makeStubDriver()],
    });
    try {
      const injAfter = await callRpc<{ injections: Array<{ turnId: string }> }>(
        daemonAReopened.url,
        daemonAReopened.token,
        'memory.turnInjections',
        { sessionId: persistedSessionId },
      );
      expect(injAfter.ok).toBe(true);
      expect((injAfter.result?.injections.length ?? 0) > 0).toBe(true);
    } finally {
      await daemonAReopened.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
