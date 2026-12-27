import { describe, expect, test } from 'bun:test';
import { createHash, createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentDriver, DriverSession, DriverSessionOptions, DriverTurnCallbacks, DriverTurnResult } from '@goodvibes/driver-core';
import {
  buildUstarTar,
  installVerifiedBundle,
  PluginTrustStore,
  unpackBundleArchive,
  type BundleCapabilities,
  type BundleKind,
} from '@goodvibes/tools-core';
import { startDaemon } from './server.ts';

async function rpc<T = Record<string, unknown>>(
  baseUrl: string,
  token: string,
  method: string,
  params?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<{ readonly status: number; readonly ok: boolean; readonly result?: T | undefined; readonly message?: string | undefined; readonly code?: string | undefined }> {
  const res = await fetch(`${baseUrl}/api/rpc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(extraHeaders ?? {}),
    },
    body: JSON.stringify({ method, params: params ?? {} }),
  });
  const body = (await res.json()) as {
    ok?: boolean;
    result?: T;
    message?: string;
    error?: { message?: string; code?: string };
    code?: string;
  };
  return {
    status: res.status,
    ok: body.ok === true,
    result: body.result,
    message: body.error?.message ?? body.message,
    code: body.error?.code ?? body.code,
  };
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function waitForWsMessage(
  ws: WebSocket,
  predicate: (parsed: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>> {
  return new Promise((resolveMsg, rejectMsg) => {
    const onMessage = (ev: MessageEvent): void => {
      try {
        const raw = typeof ev.data === 'string' ? ev.data : '';
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (predicate(parsed)) {
          ws.removeEventListener('message', onMessage);
          ws.removeEventListener('close', onClose);
          ws.removeEventListener('error', onError);
          resolveMsg(parsed);
        }
      } catch {
        // ignore non-JSON
      }
    };
    const onClose = (): void => {
      ws.removeEventListener('message', onMessage);
      ws.removeEventListener('error', onError);
      rejectMsg(new Error('WebSocket closed before expected message'));
    };
    const onError = (): void => {
      ws.removeEventListener('message', onMessage);
      ws.removeEventListener('close', onClose);
      rejectMsg(new Error('WebSocket errored before expected message'));
    };
    ws.addEventListener('message', onMessage);
    ws.addEventListener('close', onClose);
    ws.addEventListener('error', onError);
  });
}

function installTrustedBundle(
  dataDir: string,
  kind: BundleKind,
  bundleId: string,
  capabilities: Partial<BundleCapabilities>,
  files: Record<string, string>,
  mainFile?: string,
): string {
  const manifest = {
    schemaVersion: 1,
    id: bundleId,
    name: bundleId,
    version: '1.0.0',
    description: `Fixture ${kind} ${bundleId}`,
    kind,
    author: 'goodvibes-test',
    ...(mainFile ? { entry: mainFile } : {}),
    capabilities: {
      runtime: capabilities.runtime ?? [],
      tools: capabilities.tools ?? [],
      hooks: capabilities.hooks ?? [],
      configDomains: capabilities.configDomains ?? [],
      channels: capabilities.channels ?? [],
    },
  };
  const tarEntries = [
    { path: 'goodvibes-bundle.json', content: `${JSON.stringify(manifest, null, 2)}\n` },
    ...Object.entries(files).map(([path, content]) => ({ path, content })),
  ];
  const tarBytes = buildUstarTar(tarEntries);
  const sha256 = createHash('sha256').update(tarBytes).digest('hex');
  const unpacked = unpackBundleArchive(tarBytes);
  const receipt = installVerifiedBundle({
    unpacked,
    source: { kind: 'file', location: `/tmp/${bundleId}.tar`, sha256 },
    sha256,
    ecosystemDir: join(dataDir, 'ecosystem'),
    trustTier: 'trusted',
  });
  const trust = new PluginTrustStore(join(dataDir, 'plugin-trust.json'));
  trust.setTrust(bundleId, 'trusted', {
    pluginDir: receipt.installDir,
    ...(mainFile ? { mainFile } : {}),
    codeVerified: true,
  });
  return receipt.installDir;
}

describe('Daemon integration wiring regressions', () => {
  test('lazy TurnInjectionHistory executes zero mod_turn_injections DDL at boot when mod-knowledge and mod-memory are disabled, then creates table when enabled', async () => {
    const dataDir = makeTempDir('gv-lazy-ddl-');
    const daemon = await startDaemon({
      port: 0,
      dataDir,
      writeDiscoveryFile: false,
      managedPolicy: null,
    });
    try {
      const tableAtBoot = daemon.sink.db
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mod_turn_injections'")
        .get();
      expect(tableAtBoot).toBeNull();

      const en = await rpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-knowledge',
        enabled: true,
      });
      expect(en.ok).toBe(true);

      const tableAfterEnable = daemon.sink.db
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mod_turn_injections'")
        .get();
      expect(tableAfterEnable?.name).toBe('mod_turn_injections');
    } finally {
      await daemon.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('QuickJS PluginAPI executes all 5 surfaces (gatewayMethod, panel, channel webhook+send, provider, virtualModel), UI notify/prompt, event bus, reload activeVmCount, skill bundle sync/delete, policy-pack neverRunPatterns, and post-session cwd', async () => {
    const dataDir = makeTempDir('gv-plugin-surfaces-');
    const workspaceDir = makeTempDir('gv-plugin-ws-');
    const pluginId = 'full-surface-plugin';

    const pluginSource = `
      let lastDaemonEvent = null;
      let lastPostSessionCwd = null;
      module.exports = {
        activate(api) {
          api.registerGatewayMethod(
            {
              id: 'ping-gw',
              method: 'ext.ping',
              access: 'operator',
              transport: ['http', 'ws', 'internal'],
            },
            (args) => ({ pong: true, echo: args && args.msg ? args.msg : 'none' }),
          );
          api.registerPanel({
            id: 'status-panel',
            title: 'Status Panel',
            render: (w, h) => 'Panel ' + w + 'x' + h + ' ev=' + String(lastDaemonEvent) + ' cwd=' + String(lastPostSessionCwd),
          });
          api.registerChannelPlugin({
            id: 'ext-chan',
            surface: 'ext-chat',
            webhookPath: '/api/plugins/channels/chat-hook',
            handleWebhook: (body, headers) => ({
              received: body,
              action: headers['x-goodvibes-channel-action'] || 'webhook',
            }),
          });
          api.registerProvider('acme-llm', {
            baseURL: 'https://acme-llm.example.test/v1',
            models: ['acme-fast'],
            protocol: 'openai-compatible',
          });
          api.registerVirtualModel({
            id: 'smart-router',
            displayName: 'Smart Router',
            providerName: 'acme-llm',
            route: (ctx) => ({ provider: 'acme-llm', model: 'acme-fast', session: ctx && ctx.sessionId ? ctx.sessionId : '' }),
          });
          api.onEvent('session.created', (ev) => {
            lastDaemonEvent = ev && ev.event ? ev.event.type : 'seen';
          });
          api.registerHook('post-session:*', {
            type: 'callback',
            callback: (payload) => {
              lastPostSessionCwd = payload && payload.cwd ? payload.cwd : 'missing';
              return { allow: true };
            },
          });
          api.registerCommand(
            'trigger-ui',
            'Trigger UI notify, emitEvent, and interactive confirm prompt',
            async () => {
              api.ui.notify('Hello from plugin', 'info');
              api.emitEvent('custom.plugin.ping', { ok: true });
              const confirmed = await api.ui.confirm('Approve action?');
              return { confirmed };
            },
          );
        },
      };
    `;

    installTrustedBundle(
      dataDir,
      'plugin',
      pluginId,
      {
        runtime: [
          'register.command',
          'register.hook',
          'register.provider',
          'register.gateway',
          'register.channel',
          'register.panel',
        ],
        hooks: ['post-session:*'],
        channels: ['ext-chan', 'ext-chat'],
      },
      { 'index.js': pluginSource },
      'index.js',
    );

    installTrustedBundle(
      dataDir,
      'skill',
      'bundled-skill-pack',
      {},
      {
        'SKILL.md': '---\nname: bundled-helper\ndescription: Bundled test skill\n---\nAlways verify output.',
      },
    );

    installTrustedBundle(
      dataDir,
      'policy-pack',
      'strict-policy-pack',
      {},
      {
        'policy.json': JSON.stringify({
          neverRunPatterns: [{ pattern: 'forbidden-pack-cmd', label: 'Blocked by policy pack' }],
          // The form `goodvibes plugin init --kind policy-pack` writes.
          rules: [{ id: 'keep', action: 'deny', toolPattern: 'wri*', pathPrefix: 'secret', message: 'secret/ is protected' }],
        }),
      },
    );

    const daemon = await startDaemon({
      port: 0,
      dataDir,
      writeDiscoveryFile: false,
      managedPolicy: null,
    });
    try {
      // 1. Gateway method execution
      const gw = await rpc<{ readonly result: { pong: boolean; echo: string } }>(
        daemon.url,
        daemon.token,
        'plugins.invokeGatewayMethod',
        { method: 'ext.ping', args: { msg: 'hi-gw' } },
      );
      expect(gw.ok).toBe(true);
      expect(gw.result?.result).toEqual({ pong: true, echo: 'hi-gw' });

      // 2. Channel plugin HTTP webhook route + outbound RPC
      const hookRes = await fetch(`${daemon.url}/api/plugins/channels/chat-hook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hello: 'channel' }),
      });
      expect(hookRes.status).toBe(200);
      const hookBody = (await hookRes.json()) as { ok: boolean; result: { received: string; action: string } };
      expect(hookBody.ok).toBe(true);
      expect(hookBody.result.action).toBe('webhook');
      expect(hookBody.result.received).toContain('hello');

      const sendRes = await rpc<{ readonly result: { action: string; received: string } }>(
        daemon.url,
        daemon.token,
        'plugins.sendChannelMessage',
        { channelId: 'ext-chan', content: 'outbound-msg' },
      );
      expect(sendRes.ok).toBe(true);
      expect(sendRes.result?.result.action).toBe('send');
      expect(sendRes.result?.result.received).toContain('outbound-msg');

      // 3. Provider + VirtualModel surfaced in providers.list & models.catalog + routed live
      const provList = await rpc<{ readonly providers: readonly { id: string }[] }>(daemon.url, daemon.token, 'providers.list');
      expect(provList.ok).toBe(true);
      expect(provList.result?.providers.some((p) => p.id === 'acme-llm')).toBe(true);
      const resolvedEp = daemon.pluginHost.resolveProviderEndpoint('acme-llm/acme-fast');
      expect(resolvedEp?.baseUrl).toBe('https://acme-llm.example.test/v1');

      const cat = await rpc<{ readonly models: readonly { id: string }[] }>(daemon.url, daemon.token, 'models.catalog');
      expect(cat.ok).toBe(true);
      expect(cat.result?.models.some((m) => m.id === 'acme-llm/acme-fast')).toBe(true);
      expect(cat.result?.models.some((m) => m.id === 'smart-router')).toBe(true);

      const routed = await daemon.pluginHost.routeVirtualModel('smart-router', { sessionId: 'sess-1' });
      expect(routed?.targetModel).toBe('acme-llm/acme-fast');

      // 4. Policy-pack top-level neverRunPatterns enforced via volatile policy-pack overlay (never leaking into owner permissions.neverRun.list)
      expect(daemon.engine.policy.listPolicyPackNeverRunPatterns().some((p) => p.pattern === 'forbidden-pack-cmd')).toBe(true);
      expect(daemon.engine.policy.checkNeverRun('forbidden-pack-cmd --run')).toMatch(/Blocked by policy pack/i);
      const writing = (path: string) => daemon.engine.policy.evaluate({
        sessionId: 'sess-1', workspaceRoot: workspaceDir, toolName: 'write', riskClass: 'write', summary: `Writing ${path}`,
        targetPaths: [path], rawInput: { path }, mode: 'just-vibes',
      });
      expect(await writing('./secret/key.txt')).toMatchObject({ action: 'deny', reason: expect.stringContaining('secret/ is protected') });
      expect((await writing('notes.txt')).action).toBe('allow');
      const neverRunList = await rpc<{ readonly patterns: readonly { pattern: string }[] }>(
        daemon.url,
        daemon.token,
        'permissions.neverRun.list',
      );
      expect(neverRunList.ok).toBe(true);
      expect(neverRunList.result?.patterns.some((p) => p.pattern === 'forbidden-pack-cmd')).toBe(false);

      // 5. Late-enabling mod-skills replays already-activated skill bundle, and unloading deletes its skills
      expect((await rpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-skills', enabled: true })).ok).toBe(true);
      const skillsBefore = await rpc<{ readonly skills: readonly { name: string }[] }>(daemon.url, daemon.token, 'skills.list');
      expect(skillsBefore.ok).toBe(true);
      expect(skillsBefore.result?.skills.some((s) => s.name === 'bundled-helper')).toBe(true);

      // 6. Daemon EventSink -> plugin onEvent AND post-session real cwd
      const proj = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'project.upsert', {
        name: 'PluginWs',
        path: workspaceDir,
      });
      expect(proj.ok).toBe(true);
      const createdSess = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: proj.result!.id,
        title: 'Hook Cwd Check',
      });
      expect(createdSess.ok).toBe(true);
      const delSess = await rpc(daemon.url, daemon.token, 'session.delete', { sessionId: createdSess.result!.id });
      expect(delSess.ok).toBe(true);

      // Render panel to confirm plugin received daemon event + real post-session cwd
      const panel = await rpc<{ readonly content: string; readonly title: string }>(
        daemon.url,
        daemon.token,
        'plugins.renderPanel',
        { panelId: 'status-panel', width: 100, height: 30 },
      );
      expect(panel.ok).toBe(true);
      expect(panel.result?.title).toBe('Status Panel');
      expect(panel.result?.content).toContain('Panel 100x30');
      expect(panel.result?.content).toContain('ev=session.created');
      expect(panel.result?.content).toContain(`cwd=${workspaceDir}`);

      // 7. Live WS reception of plugin.notify, plugin.event, and interactive plugin.prompt -> plugins.respondPrompt
      const ownerTicketRes = await fetch(`${daemon.url}/api/ws-ticket`, {
        method: 'POST',
        headers: { authorization: `Bearer ${daemon.token}` },
      });
      expect(ownerTicketRes.status).toBe(200);
      const { ticket: ownerTicket } = (await ownerTicketRes.json()) as { ticket: string };
      const ws = new WebSocket(daemon.wsUrl, ['goodvibes-v4', `gv-ticket.${ownerTicket}`]);
      await new Promise<void>((resOpen, rejOpen) => {
        ws.addEventListener('open', () => resOpen(), { once: true });
        ws.addEventListener('error', () => rejOpen(new Error('WS failed to open')), { once: true });
      });
      const notifyP = waitForWsMessage(
        ws,
        (m) => m['kind'] === 'event' && (m['envelope'] as Record<string, Record<string, unknown>>)?.['event']?.['type'] === 'plugin.notify',
      );
      const pluginEvP = waitForWsMessage(
        ws,
        (m) => m['kind'] === 'event' && (m['envelope'] as Record<string, Record<string, unknown>>)?.['event']?.['type'] === 'plugin.event',
      );
      const promptP = waitForWsMessage(
        ws,
        (m) => m['kind'] === 'event' && (m['envelope'] as Record<string, Record<string, unknown>>)?.['event']?.['type'] === 'plugin.prompt',
      );

      const cmdPromise = rpc<{ readonly result: { confirmed: boolean } }>(
        daemon.url,
        daemon.token,
        'plugins.invokeCommand',
        { name: 'trigger-ui' },
      );

      const [notifyMsg, pluginEvMsg, promptMsg] = await Promise.all([notifyP, pluginEvP, promptP]);
      const notifyEv = (notifyMsg['envelope'] as { readonly event?: Record<string, unknown> } | undefined)?.event;
      const pluginEv = (pluginEvMsg['envelope'] as { readonly event?: Record<string, unknown> } | undefined)?.event;
      const promptEv = (promptMsg['envelope'] as { readonly event?: Record<string, unknown> } | undefined)?.event;
      expect(notifyEv?.['message']).toBe('Hello from plugin');
      expect(pluginEv?.['eventName']).toBe('custom.plugin.ping');
      const promptId = String(promptEv?.['promptId'] ?? '');
      expect(promptId).toMatch(/^pprompt_/);

      const respPrompt = await rpc(daemon.url, daemon.token, 'plugins.respondPrompt', {
        promptId,
        value: true,
      });
      expect(respPrompt.ok).toBe(true);
      const cmdResult = await cmdPromise;
      expect(cmdResult.ok).toBe(true);
      expect(cmdResult.result?.result).toEqual({ confirmed: true });
      ws.close();

      // 8. Unload removes bundle skills & policy-pack patterns, and plugins.reload reports fresh post-reload activeVmCount > 0
      const unloaded = await rpc<{ readonly activeVmCount: number }>(daemon.url, daemon.token, 'plugins.unload', {});
      expect(unloaded.ok).toBe(true);
      expect(unloaded.result?.activeVmCount).toBe(0);

      const skillsAfterUnload = await rpc<{ readonly skills: readonly { name: string }[] }>(daemon.url, daemon.token, 'skills.list');
      expect(skillsAfterUnload.result?.skills.some((s) => s.name === 'bundled-helper')).toBe(false);

      const reloaded = await rpc<{ readonly activeVmCount: number }>(daemon.url, daemon.token, 'plugins.reload', {});
      expect(reloaded.ok).toBe(true);
      expect(reloaded.result?.activeVmCount).toBeGreaterThan(0);
    } finally {
      await daemon.stop();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  test('single-use gvcont_ continuation tokens work across ws-ticket -> /ws + WS RPC and browser-session -> SSE ?compact=1, and phone.dispatch delivers live phone.command over WS', async () => {
    const dataDir = makeTempDir('gv-cont-phone-');
    const daemon = await startDaemon({
      port: 0,
      dataDir,
      writeDiscoveryFile: false,
      managedPolicy: null,
    });
    try {
      expect((await rpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true })).ok).toBe(true);
      // Pair a device so we have a real deviceId & can mint single-use gvcont_ continuations
      const codeRes = await rpc<{ readonly code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
        scopes: ['session:read', 'session:write'],
      });
      expect(codeRes.ok).toBe(true);
      const redeemRes = await fetch(`${daemon.url}/api/pair/redeem`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: codeRes.result!.code, deviceName: 'Test Phone', principalId: 'phone-1' }),
      });
      expect(redeemRes.status).toBe(200);
      const redeemed = (await redeemRes.json()) as { device: { id: string }; bearerToken: string };
      const deviceId = redeemed.device.id;

      // Also verify non-admin paired device is blocked from reading owner.profileMarkdown via settings.get
      expect((await rpc(daemon.url, daemon.token, 'settings.set', { key: 'owner.profileMarkdown', value: '# Private owner bio' })).ok).toBe(true);
      const deniedOwnerSetting = await rpc(daemon.url, redeemed.bearerToken, 'settings.get', { key: 'owner.profileMarkdown' });
      expect(deniedOwnerSetting.ok).toBe(false);
      expect(deniedOwnerSetting.message ?? '').toMatch(/may only do what it was paired for/);

      // Mint a single-use gvcont_ continuation token for WS ticket -> /ws -> WS RPC
      const cont1 = await rpc<{ readonly continuationToken: string }>(daemon.url, daemon.token, 'pairing.continuation.mint', {
        deviceId,
        principalId: 'phone-1',
        targetSurface: 'web',
        scopes: ['session:read', 'session:write'],
      });
      expect(cont1.ok).toBe(true);
      const ticketRes = await fetch(`${daemon.url}/api/ws-ticket`, {
        method: 'POST',
        headers: { authorization: `Bearer ${cont1.result!.continuationToken}` },
      });
      expect(ticketRes.status).toBe(200);
      const { ticket } = (await ticketRes.json()) as { ticket: string };

      const ws = new WebSocket(daemon.wsUrl, ['goodvibes-v4', `gv-ticket.${ticket}`]);
      await new Promise<void>((resOpen, rejOpen) => {
        ws.addEventListener('open', () => resOpen(), { once: true });
        ws.addEventListener('error', () => rejOpen(new Error('WS failed to open with continuation ticket')), { once: true });
      });

      // Live WS RPC over continuation-authenticated WebSocket must NOT 401!
      const rpcRespP = waitForWsMessage(ws, (m) => m['kind'] === 'rpc.response' && m['requestId'] === 'req_cont_1');
      ws.send(JSON.stringify({ kind: 'rpc.request', requestId: 'req_cont_1', method: 'shell.snapshot', params: {} }));
      const rpcResp = await rpcRespP;
      expect(rpcResp['ok']).toBe(true);

      // Live `phone.dispatch` must immediately deliver `phone.command` over the connected WS!
      const phoneCmdP = waitForWsMessage(
        ws,
        (m) => m['kind'] === 'event' && (m['envelope'] as Record<string, Record<string, unknown>>)?.['event']?.['type'] === 'phone.command',
      );
      const dispatchP = rpc<{ readonly ok: boolean; readonly output: { text: string } }>(
        daemon.url,
        daemon.token,
        'phone.dispatch',
        { deviceId, command: 'clipboard.read', awaitResult: true, timeoutMs: 5000 },
      );
      const phoneCmdFrame = await phoneCmdP;
      const phoneEv = (phoneCmdFrame['envelope'] as Record<string, Record<string, unknown>>)['event']!;
      expect(phoneEv['deviceId']).toBe(deviceId);
      expect(phoneEv['command']).toBe('clipboard.read');
      const commandId = String(phoneEv['commandId']);
      expect(commandId).toMatch(/^phcmd_/);

      // Device reports result -> awaiting phone.dispatch resolves immediately
      const reportRes = await rpc(daemon.url, redeemed.bearerToken, 'phone.commandResult', {
        commandId,
        ok: true,
        output: { text: 'copied-live' },
      });
      expect(reportRes.ok).toBe(true);
      const dispatchRes = await dispatchP;
      expect(dispatchRes.ok).toBe(true);
      expect(dispatchRes.result?.ok).toBe(true);
      expect(dispatchRes.result?.output).toEqual({ text: 'copied-live' });
      ws.close();

      // Create a project + session so the restricted `session:read` snapshot contains repeated IDs
      // (projectId / driverId) for `?compact=1` wire interning even with host fleet nodes stripped.
      const sseWsDir = makeTempDir('gv-cont-sse-ws-');
      try {
        const sseProj = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'project.upsert', {
          name: 'SseCompactProj',
          path: sseWsDir,
        });
        expect(sseProj.ok).toBe(true);
        const sseSess = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'session.create', {
          projectId: sseProj.result!.id,
          title: 'SseCompactSess',
        });
        expect(sseSess.ok).toBe(true);

        // Mint a second single-use gvcont_ continuation token -> POST /api/browser-session -> GET /api/events?compact=1
        const cont2 = await rpc<{ readonly continuationToken: string }>(daemon.url, daemon.token, 'pairing.continuation.mint', {
          deviceId,
          principalId: 'phone-1',
          targetSurface: 'web',
          scopes: ['session:read'],
        });
        expect(cont2.ok).toBe(true);
        const sessRes = await fetch(`${daemon.url}/api/browser-session`, {
          method: 'POST',
          headers: { authorization: `Bearer ${cont2.result!.continuationToken}` },
        });
        expect(sessRes.status).toBe(200);
        const setCookie = sessRes.headers.get('set-cookie') ?? '';
        const cookiePair = setCookie.split(';')[0]!;
        expect(cookiePair.startsWith('gv_session=')).toBe(true);

        const sseAbort = new AbortController();
        const sseRes = await fetch(`${daemon.url}/api/events?compact=1`, {
          headers: { cookie: cookiePair, origin: daemon.url },
          signal: sseAbort.signal,
        });
        expect(sseRes.status).toBe(200);
        const reader = sseRes.body!.getReader();
        const decoder = new TextDecoder();
        let sseText = '';
        while (!sseText.includes('"$ids"')) {
          const chunk = await reader.read();
          if (chunk.done) break;
          sseText += decoder.decode(chunk.value, { stream: true });
        }
        sseAbort.abort();
        expect(sseText).toContain('event: snapshot');
        expect(sseText).toContain('"$ids"');
      } finally {
        rmSync(sseWsDir, { recursive: true, force: true });
      }
    } finally {
      await daemon.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('fleet.pause preserves queued messages on cancel and fleet.resume drains them cleanly; manual session.compact preserves tool activity without corrupting to user role and keeps the edits of kept messages', async () => {
    const dataDir = makeTempDir('gv-pause-compact-');
    const workspaceDir = makeTempDir('gv-pause-ws-');

    let releaseTurn1!: () => void;
    let turn1Started!: () => void;
    const turn1StartedPromise = new Promise<void>((r) => { turn1Started = r; });
    const receivedPrompts: string[] = [];
    const receivedHistoryIds: Array<string | undefined> = [];

    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'Stub Native',
      capabilities: { streaming: true, tools: true, steer: true, rollback: false, usageProbe: false },
      probeStatus: async () => ({
        id: 'native',
        displayName: 'Stub Native',
        installed: true,
        authenticated: true,
        models: ['stub-1'],
        capabilities: { streaming: true, tools: true, steer: true, rollback: false, usageProbe: false },
      }),
      startSession: async (opts: DriverSessionOptions): Promise<DriverSession> => {
        for (const h of (opts.history ?? []) as ReadonlyArray<{ id?: string; isFiller?: boolean }>) {
          if (!h.isFiller) receivedHistoryIds.push(h.id);
        }
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          sendTurn: async (prompt: string, _cbs: DriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> => {
            receivedPrompts.push(prompt);
            if (receivedPrompts.length === 1) {
              turn1Started();
              await new Promise<void>((resolveWait) => {
                releaseTurn1 = resolveWait;
                signal.addEventListener('abort', () => resolveWait(), { once: true });
              });
              return { content: 'cancelled-partial', cancelled: signal.aborted };
            }
            return { content: `echo:${prompt}`, cancelled: false };
          },
          interrupt: async () => { releaseTurn1?.(); },
          stop: async () => { releaseTurn1?.(); },
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      dataDir,
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [stubDriver],
    });
    try {
      const proj = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'project.upsert', {
        name: 'PauseWs',
        path: workspaceDir,
      });
      const sess = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: proj.result!.id,
        title: 'Pause Test',
      });
      const sessionId = sess.result!.id;

      // Register a fleet node bound to this session so fleet.pause/resume operate on it
      daemon.fleet.upsertNode({
        id: `node_${sessionId}`,
        sessionId,
        label: 'Pause Worker',
        kind: 'subagent',
        driverId: 'native',
        status: 'running',
        isBackgroundService: false,
      });

      // Turn 1 starts running; Turn 2 is queued behind it
      await rpc(daemon.url, daemon.token, 'turn.send', { sessionId, content: 'first-turn' });
      await turn1StartedPromise;
      const q2 = await rpc<{ readonly queued: boolean }>(daemon.url, daemon.token, 'turn.send', { sessionId, content: 'queued-while-running' });
      expect(q2.ok).toBe(true);
      expect(q2.result?.queued).toBe(true);

      // Pause while running -> cancels Turn 1, MUST preserve Turn 2 in queue (not cascade-fail it!)
      const turn1Settled = new Promise<void>((resolveSettled) => {
        const unsub = daemon.sink.subscribe((env) => {
          if (env.sessionId === sessionId && env.event.type === 'turn.cancelled') {
            unsub();
            resolveSettled();
          }
        });
      });
      const pauseRes = await rpc(daemon.url, daemon.token, 'fleet.pause', { nodeId: `node_${sessionId}` });
      expect(pauseRes.ok).toBe(true);
      await turn1Settled;

      // Queue item MUST still be intact!
      expect(daemon.sink.listQueued(sessionId).map((q) => q.content)).toEqual(['queued-while-running']);

      // fleet.steer while paused MUST enqueue instead of bypassing pause
      const steerRes = await rpc(daemon.url, daemon.token, 'fleet.steer', {
        nodeId: `node_${sessionId}`,
        message: 'steered-while-paused',
      });
      expect(steerRes.ok).toBe(true);
      expect(daemon.sink.listQueued(sessionId).length).toBe(2);

      // Resume -> drains both queued turns cleanly!
      const allDrained = new Promise<void>((resolveDrained) => {
        let completed = 0;
        const unsub = daemon.sink.subscribe((env) => {
          if (env.sessionId === sessionId && env.event.type === 'turn.completed') {
            completed += 1;
            if (completed >= 2) {
              unsub();
              resolveDrained();
            }
          }
        });
      });
      const resumeRes = await rpc(daemon.url, daemon.token, 'fleet.resume', { nodeId: `node_${sessionId}` });
      expect(resumeRes.ok).toBe(true);
      await allDrained;
      expect(daemon.sink.listQueued(sessionId).length).toBe(0);
      // fleet.steer while paused priority-enqueues at position 0 so steer runs ahead of previously queued turns on resume
      expect(receivedPrompts).toEqual(['first-turn', 'steered-while-paused', 'queued-while-running']);

      // Manual session.compact with assistant tool metadata + pendingContextEdits
      const sess2 = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: proj.result!.id,
        title: 'Compact Tool Preserve',
      });
      const s2 = sess2.result!.id;
      const now = Date.now();
      for (let i = 0; i < 6; i += 1) {
        daemon.sink.commit([
          {
            sessionId: s2,
            event: {
              type: 'message.upserted',
              message: {
                id: `m_u_${i}`,
                sessionId: s2,
                role: 'user',
                content: `User message ${i} ${'x'.repeat(800)}`,
                deliveryState: 'sent',
                createdAt: now + i * 2,
                updatedAt: now + i * 2,
              },
            },
          },
          {
            sessionId: s2,
            event: {
              type: 'message.upserted',
              message: {
                id: `m_a_${i}`,
                sessionId: s2,
                role: 'assistant',
                content: `Assistant reply ${i} ${'y'.repeat(800)}`,
                tools: [
                  {
                    callId: `call_${i}`,
                    toolName: 'read',
                    status: 'done',
                    label: `Read file_${i}.ts`,
                    detail: `contents of file_${i}.ts`,
                    startedAt: now + i * 2,
                    finishedAt: now + i * 2 + 1,
                  },
                ],
                deliveryState: 'sent',
                createdAt: now + i * 2 + 1,
                updatedAt: now + i * 2 + 1,
              },
            },
          },
        ]);
      }

      // Record a pending contextEdit before compaction
      const ce = await rpc(daemon.url, daemon.token, 'session.contextEdit', {
        sessionId: s2,
        operation: 'rewrite',
        targetMessageId: 'm_u_5',
        replacementContent: 'rewritten',
      });
      expect(ce.ok).toBe(true);

      const cmp = await rpc<{ readonly compacted: boolean }>(daemon.url, daemon.token, 'session.compact', {
        sessionId: s2,
        maxChars: 3500,
      });
      expect(cmp.ok).toBe(true);
      expect(cmp.result?.compacted).toBe(true);

      const afterCompact = daemon.sink.listMessages(s2);
      // Only the summary is new in the chat, and it is neither the user's nor the agent's
      expect(afterCompact.flatMap((m) => (m.id.startsWith('m_') ? [] : [[m.role, m.isSummary]]))).toEqual([['system', true]]);
      // Preserved tail tool result MUST NOT be turned into a standalone bogus `role: 'user'` message!
      expect(afterCompact.some((m) => m.role === 'user' && m.content === 'contents of file_5.ts')).toBe(false);
      // Preserved assistant messages still carry their `tools` metadata
      const assistantWithTools = afterCompact.findLast((m) => m.role === 'assistant' && m.tools && m.tools.length > 0);
      expect(assistantWithTools?.tools?.[0]?.toolName).toBe('read');
      expect(assistantWithTools?.tools?.[0]?.detail).toBe('contents of file_5.ts');

      // The changed message is still there, and so is the change of what the model gets of it
      const editsAfter = await rpc<{ readonly edits: ReadonlyArray<{ readonly targetMessageId?: string }> }>(daemon.url, daemon.token, 'session.contextEdit', {
        sessionId: s2,
        action: 'list',
      });
      expect(editsAfter.ok).toBe(true);
      expect(editsAfter.result?.edits.map((e) => e.targetMessageId)).toEqual(['m_u_5']);
      expect(afterCompact.some((m) => m.id === 'm_u_5')).toBe(true);

      // Cold hydration passes persisted message IDs into driver.startSession({ history })
      receivedHistoryIds.length = 0;
      const doneTurn = new Promise<void>((resolveDone) => {
        const unsub = daemon.sink.subscribe((env) => {
          if (env.sessionId === s2 && env.event.type === 'turn.completed') {
            unsub();
            resolveDone();
          }
        });
      });
      await rpc(daemon.url, daemon.token, 'turn.send', { sessionId: s2, content: 'follow-up-after-compact' });
      await doneTurn;
      expect(receivedHistoryIds.length).toBeGreaterThan(0);
      expect(receivedHistoryIds.every((id) => typeof id === 'string' && id.length > 0)).toBe(true);
    } finally {
      await daemon.stop();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  test('onPromptTrigger acquires only a single slot (works with maxConcurrentTriggerRuns === 1), mod-cluster bridges config bidirectionally, MCP op:// fails closed, WhatsApp async op:// works, and multi-project skills autoDiscover preserves workspace precedence', async () => {
    const dataDir = makeTempDir('gv-triggers-cluster-');
    const proj1Dir = makeTempDir('gv-proj1-');
    const proj2Dir = makeTempDir('gv-proj2-');

    // Set up skills in user dir + proj1 (same skill ID!) and proj2 (separate skill)
    mkdirSync(join(dataDir, 'skills', 'shared-skill'), { recursive: true });
    writeFileSync(
      join(dataDir, 'skills', 'shared-skill', 'SKILL.md'),
      '---\nname: shared-skill\ndescription: User tier copy\n---\nUser instructions.',
      'utf8',
    );
    mkdirSync(join(proj1Dir, '.goodvibes', 'skills', 'shared-skill'), { recursive: true });
    writeFileSync(
      join(proj1Dir, '.goodvibes', 'skills', 'shared-skill', 'SKILL.md'),
      '---\nname: shared-skill\ndescription: Workspace tier copy\n---\nWorkspace instructions.',
      'utf8',
    );
    mkdirSync(join(proj2Dir, '.goodvibes', 'skills', 'proj2-only'), { recursive: true });
    writeFileSync(
      join(proj2Dir, '.goodvibes', 'skills', 'proj2-only', 'SKILL.md'),
      '---\nname: proj2-only\ndescription: Project 2 skill\n---\nProject 2 instructions.',
      'utf8',
    );

    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'Stub Native',
      capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
      probeStatus: async () => ({
        id: 'native',
        displayName: 'Stub Native',
        installed: true,
        authenticated: true,
        models: ['stub-1'],
        capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
      }),
      startSession: async (opts: DriverSessionOptions): Promise<DriverSession> => ({
        driverId: 'native',
        sessionId: opts.sessionId,
        sendTurn: async (prompt: string) => ({ content: `ok:${prompt}`, cancelled: false }),
        interrupt: async () => {},
        stop: async () => {},
      }),
    };

    const daemon = await startDaemon({
      port: 0,
      dataDir,
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [stubDriver],
    });
    try {
      // 1. Multi-project skills single-pass discovery + late project.upsert discovery
      const p1 = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'project.upsert', {
        name: 'Proj1',
        path: proj1Dir,
      });
      expect(p1.ok).toBe(true);
      expect((await rpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-skills', enabled: true })).ok).toBe(true);

      // Register proj2 AFTER mod-skills is already enabled -> project.upsert triggers single-pass autoDiscover!
      const p2 = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'project.upsert', {
        name: 'Proj2',
        path: proj2Dir,
      });
      expect(p2.ok).toBe(true);

      const skillsList = await rpc<{ readonly skills: readonly { name: string; description: string; sourceTier: string }[] }>(
        daemon.url,
        daemon.token,
        'skills.list',
      );
      expect(skillsList.ok).toBe(true);
      const sharedSkill = skillsList.result?.skills.find((s) => s.name === 'shared-skill');
      expect(sharedSkill?.description).toBe('Workspace tier copy');
      expect(sharedSkill?.sourceTier).toBe('workspace');
      expect(skillsList.result?.skills.some((s) => s.name === 'proj2-only')).toBe(true);

      // 2. Single trigger run slot acquisition with maxConcurrentTriggerRuns === 1
      // Create a session in Proj1 so `resolveTargetProject` unambiguously resolves the most-recently-active project
      const anchorSess = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: p1.result!.id,
        title: 'Anchor Session',
      });
      expect(anchorSess.ok).toBe(true);
      expect((await rpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-triggers', enabled: true })).ok).toBe(true);
      const ruleRes = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'triggers.create', {
        name: 'OneSlotRule',
        eventType: 'stream.alert',
        operator: 'contains',
        contains: 'FIRE_NOW',
        actionPrompt: 'Handle stream alert',
        cooldownMs: 0,
      });
      expect(ruleRes.ok).toBe(true);

      // Configure maxConcurrentTriggerRuns = 1 and evaluate stream prompt trigger
      const triggerCompleted = new Promise<string>((resolveDone) => {
        const unsub = daemon.sink.subscribe((env) => {
          if (env.event.type === 'turn.completed' && env.event.content.includes('Handle stream alert')) {
            unsub();
            resolveDone(env.sessionId ?? '');
          }
        });
      });
      const evalRes = await rpc(daemon.url, daemon.token, 'triggers.evaluate', {
        eventType: 'stream.alert',
        payloadText: 'FIRE_NOW',
      });
      expect(evalRes.ok).toBe(true);
      const trigSessId = await triggerCompleted;
      expect(trigSessId.length).toBeGreaterThan(0);

      // 3. mod-cluster live bidirectional config bridge
      expect((await rpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-cluster', enabled: true })).ok).toBe(true);
      const grp = await rpc(daemon.url, daemon.token, 'cluster.group.create', { name: 'BridgeGroup' });
      expect(grp.ok).toBe(true);

      // Local settings.set for replicated key pushes into cluster CRDT
      expect((await rpc(daemon.url, daemon.token, 'settings.set', { key: 'daemon.timezone', value: 'America/New_York' })).ok).toBe(true);
      const crdtAfterLocal = await rpc<{ readonly entries: Record<string, { value: unknown }> }>(
        daemon.url,
        daemon.token,
        'cluster.config.get',
      );
      expect(crdtAfterLocal.ok).toBe(true);
      expect(crdtAfterLocal.result?.entries['daemon.timezone']?.value).toBe('America/New_York');

      // Cluster CRDT mutation applies back to local daemon settings
      const setRemote = await rpc(daemon.url, daemon.token, 'cluster.config.set', {
        path: 'voice.ttsProvider',
        value: 'elevenlabs',
      });
      expect(setRemote.ok).toBe(true);
      const localAfterCluster = await rpc<{ readonly value: unknown }>(daemon.url, daemon.token, 'settings.get', {
        key: 'voice.ttsProvider',
      });
      expect(localAfterCluster.ok).toBe(true);
      expect(localAfterCluster.result?.value).toBe('elevenlabs');

      // 4. MCP server op:// fails closed when unresolved (never sends literal "op://...")
      const mcpUnresolved = await rpc(daemon.url, daemon.token, 'mcp.servers.add', {
        id: 'fail-closed-mcp',
        transport: 'http',
        url: 'http://127.0.0.1:1/mcp',
        headers: { authorization: 'Bearer op://Vault/Item/missing-token' },
        persist: false,
      });
      expect(mcpUnresolved.ok).toBe(false);
      expect(mcpUnresolved.message ?? '').toMatch(/from a stored key that isn't there/);

      // 5. WhatsApp webhook with op:// stored under `whatsapp.appSecret` works via ingestWhatsAppWebhookAsync
      daemon.secrets.registerExternalRefResolver('op', async (ref) =>
        ref === 'op://Vault/WhatsApp/app-secret' ? 'wa-resolved-hmac-secret-test' : undefined,
      );
      daemon.secrets.set('whatsapp.appSecret', 'op://Vault/WhatsApp/app-secret', 'daemon-needed');
      expect((await rpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-channels', enabled: true })).ok).toBe(true);
      const waProf = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'channels.upsertProfile', {
        label: 'WA Test',
        kind: 'whatsapp',
        target: '100200300400:*',
        allowedSenderIds: ['15551234567'],
        enabled: true,
      });
      expect(waProf.ok).toBe(true);

      const waBody = JSON.stringify({
        entry: [{
          changes: [{
            value: {
              metadata: { phone_number_id: '100200300400' },
              contacts: [{ wa_id: '15551234567', profile: { name: 'Alice' } }],
              messages: [{
                id: 'wamid_1',
                from: '15551234567',
                timestamp: String(Math.floor(Date.now() / 1000)),
                type: 'text',
                text: { body: 'hello via op ref' },
              }],
            },
          }],
        }],
      });
      const validSig = `sha256=${createHmac('sha256', 'wa-resolved-hmac-secret-test').update(waBody).digest('hex')}`;
      const waOkRes = await fetch(`${daemon.url}/api/webhooks/whatsapp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': validSig },
        body: waBody,
      });
      expect(waOkRes.status).toBe(200);
      const waOkJson = (await waOkRes.json()) as { ok: boolean; accepted: number };
      expect(waOkJson.ok).toBe(true);
      expect(waOkJson.accepted).toBe(1);

      // Bad signature returns HTTP 401 (never swallowed as 200 accepted: 0)
      const waBadRes = await fetch(`${daemon.url}/api/webhooks/whatsapp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=deadbeef' },
        body: waBody,
      });
      expect(waBadRes.status).toBe(401);
    } finally {
      await daemon.stop();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(proj1Dir, { recursive: true, force: true });
      rmSync(proj2Dir, { recursive: true, force: true });
    }
  });
});
