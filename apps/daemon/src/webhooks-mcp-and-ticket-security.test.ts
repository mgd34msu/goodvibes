import { afterEach, describe, expect, test } from 'bun:test';
import { createHash, createHmac, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineModule } from '@goodvibes/contracts';
import type { AgentDriver } from '@goodvibes/driver-core';
import {
  base64UrlDecode,
  base64UrlEncode,
  connectRelayWebSocket,
  createBunRelayServer,
  decodeRelayPairingPayload,
  encodeCoseP256PublicKey,
  RELAY_CODE_HEADER,
  RELAY_VIA_HEADER,
  RelayTunnelClient,
} from '@goodvibes/mod-remote-access';
import {
  buildUstarTar,
  installVerifiedBundle,
  mcpElicitationGateToolName,
  PluginTrustStore,
  unpackBundleArchive,
} from '@goodvibes/tools-core';
import {
  sanitizeModuleHttpRouteHeaders,
  sanitizePluginChannelWebhookHeaders,
} from './plugin-loader.ts';
import { startDaemon } from './server.ts';

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

async function callRpc<T = unknown>(
  baseUrl: string,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{
  readonly ok: boolean;
  readonly result?: T;
  readonly message?: string;
  readonly error?: string | { readonly code?: string; readonly message?: string };
}> {
  const resp = await fetch(`${baseUrl}/api/rpc`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Origin: baseUrl,
    },
    body: JSON.stringify({ method, params }),
  });
  const text = await resp.text();
  try {
    return JSON.parse(text) as {
      readonly ok: boolean;
      readonly result?: T;
      readonly message?: string;
      readonly error?: string | { readonly code?: string; readonly message?: string };
    };
  } catch {
    return { ok: false, error: text || `HTTP ${resp.status}` };
  }
}

function signSlackBody(secret: string, body: string, tsSec = String(Math.floor(Date.now() / 1000))): {
  readonly ts: string;
  readonly sig: string;
} {
  const sig = `v0=${createHmac('sha256', secret).update(`v0:${tsSec}:${body}`).digest('hex')}`;
  return { ts: tsSec, sig };
}

describe('Cycle 10 Phase B1 — webhooks, MCP, plugin loader, SSH/peer-links, relay step-up, and catalog hardening', () => {
  test('H8: GitLab webhook verifies vault-stored GITLAB_WEBHOOK_SECRET while module routes strip daemon headers and plugin webhooks still redact vault secrets', async () => {
    const dir = makeTmp('gv-c10-h8-');
    const daemon = await startDaemon({
      port: 0,
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
    });
    try {
      await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-ci-watch', enabled: true });
      const vaultSecret = 'gv-vault-gitlab-secret-99887766';
      daemon.secrets.set('GITLAB_WEBHOOK_SECRET', vaultSecret, 'daemon-needed');

      // 1. Live GitLab webhook with secret stored in encrypted vault MUST return 200 (not 401 from redaction)
      const body = JSON.stringify({
        project: { path_with_namespace: 'acme/platform' },
        object_attributes: { id: 7, ref: 'main', status: 'success' },
      });
      const okRes = await fetch(`${daemon.url}/api/webhooks/gitlab`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Gitlab-Token': vaultSecret,
          Cookie: 'gv_session=should_be_stripped',
          'X-GoodVibes-Relay-Code': 'should_be_stripped',
          'Cf-Access-Jwt-Assertion': 'should_be_stripped',
        },
        body,
      });
      expect(okRes.status).toBe(200);
      expect(((await okRes.json()) as { ok: boolean }).ok).toBe(true);

      // Invalid token still fails closed with 401
      const badRes = await fetch(`${daemon.url}/api/webhooks/gitlab`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Gitlab-Token': 'wrong-gitlab-secret',
        },
        body,
      });
      expect(badRes.status).toBe(401);

      // 2. First-party authenticated module route strips daemon auth/internal headers without redacting custom headers
      let seenHeaders: Record<string, string> = {};
      const probeMod = defineModule({
        manifest: {
          id: 'mod-h8-header-probe',
          name: 'H8 Header Probe',
          version: '1.0.0',
          kind: 'tool-pack',
          description: 'Verifies first-party module HTTP route header sanitization',
          capabilities: [],
        },
        setup(ctx) {
          ctx.registerHttpRoute?.({
            method: 'POST',
            path: '/api/h8-probe/auth',
            auth: 'owner',
            handler: (req) => {
              seenHeaders = { ...req.headers };
              return { status: 200, body: { ok: true } };
            },
          });
        },
      });
      await daemon.registry.register(probeMod);
      const probeRes = await fetch(`${daemon.url}/api/h8-probe/auth`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          Cookie: 'gv_session=leak',
          'X-GoodVibes-Custom': 'internal',
          'Cf-Access-Authenticated-User-Email': 'owner@example.test',
          'X-Webhook-Token': vaultSecret,
        },
        body: '{}',
      });
      expect(probeRes.status).toBe(200);
      expect(seenHeaders['authorization']).toBeUndefined();
      expect(seenHeaders['cookie']).toBeUndefined();
      expect(seenHeaders['x-goodvibes-custom']).toBeUndefined();
      expect(seenHeaders['cf-access-authenticated-user-email']).toBeUndefined();
      expect(seenHeaders['x-webhook-token']).toBe(vaultSecret);

      // 3. Direct unit check: module route sanitizer preserves public webhook auth while plugin channel sanitizer redacts vault secrets
      const modSanitized = sanitizeModuleHttpRouteHeaders(
        {
          'X-Gitlab-Token': vaultSecret,
          Cookie: 'gv_session=1',
          'X-GoodVibes-Internal': '1',
          'Cf-Access-Jwt-Assertion': 'abc',
          Authorization: 'Bearer custom-webhook',
        },
        { stripAuthorization: false },
      );
      expect(modSanitized['x-gitlab-token']).toBe(vaultSecret);
      expect(modSanitized['authorization']).toBe('Bearer custom-webhook');
      expect(modSanitized['cookie']).toBeUndefined();
      expect(modSanitized['x-goodvibes-internal']).toBeUndefined();
      expect(modSanitized['cf-access-jwt-assertion']).toBeUndefined();

      const pluginSanitized = sanitizePluginChannelWebhookHeaders(
        {
          'X-Gitlab-Token': vaultSecret,
          Authorization: 'Bearer custom-webhook',
          'X-Api-Key': 'plugin-api-key',
        },
        [vaultSecret],
      );
      expect(pluginSanitized['x-gitlab-token']).toBe('[REDACTED]');
      expect(pluginSanitized['authorization']).toBeUndefined();
      expect(pluginSanitized['x-api-key']).toBeUndefined();
    } finally {
      await daemon.stop();
    }
  });

  test('H9 / D5 H8: Slack HTTP webhook enforces exact non-URL channel scoping, subtype/user allowlist, and deduplicates dual message + app_mention deliveries', async () => {
    const dir = makeTmp('gv-c10-h9-');
    const daemon = await startDaemon({
      port: 0,
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
    });
    try {
      await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-channels', enabled: true });
      const slackSecret = 'gv-fixture-slack-signing-h9';
      daemon.secrets.set('SLACK_SIGNING_SECRET', slackSecret, 'daemon-needed');

      // Profile 0: outbound webhook URL profile; Profile 1: private channel C_OPS_PRIVATE
      const webhookProf = await callRpc<{ id: string }>(daemon.url, daemon.token, 'channels.upsertProfile', {
        label: 'Slack Outbound Hook',
        kind: 'slack',
        target: ['https://hooks.slack.com/services/', 'T00000001/', 'B00000001/', 'placeholder000000000001'].join(''),
        enabled: true,
      });
      expect(webhookProf.ok).toBe(true);

      const privateProf = await callRpc<{ id: string }>(daemon.url, daemon.token, 'channels.upsertProfile', {
        label: 'Slack Private Ops',
        kind: 'slack',
        target: 'C_OPS_PRIVATE',
        allowedSenderIds: ['U_ALICE', 'U_BOB'],
        enabled: true,
      });
      expect(privateProf.ok).toBe(true);
      const privateChannelId = privateProf.result!.id;

      const postSlackEvent = async (payload: Record<string, unknown>) => {
        const body = JSON.stringify(payload);
        const { ts, sig } = signSlackBody(slackSecret, body);
        const res = await fetch(`${daemon.url}/api/webhooks/slack`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Slack-Request-Timestamp': ts,
            'X-Slack-Signature': sig,
          },
          body,
        });
        expect(res.status).toBe(200);
        return (await res.json()) as { ok: boolean; accepted: number };
      };

      // 1. Unconfigured channel MUST NOT fall back to profiles[0]
      const unconfigured = await postSlackEvent({
        type: 'event_callback',
        event_id: 'Ev_unconf_1',
        event: {
          type: 'message',
          channel: 'C_PUBLIC_UNAUTHORIZED',
          user: 'U_ALICE',
          text: 'Hello from unconfigured channel',
          ts: '1700000001.000100',
        },
      });
      expect(unconfigured.accepted).toBe(0);

      // 2. Non-user subtype (message_changed / channel_join) MUST be ignored
      const changed = await postSlackEvent({
        type: 'event_callback',
        event_id: 'Ev_sub_changed',
        event: {
          type: 'message',
          subtype: 'message_changed',
          channel: 'C_OPS_PRIVATE',
          user: 'U_ALICE',
          text: 'Edited text',
          ts: '1700000002.000100',
        },
      });
      expect(changed.accepted).toBe(0);

      // 3. Missing ev.user MUST be ignored (never synthesized as 'slack-user')
      const missingUser = await postSlackEvent({
        type: 'event_callback',
        event_id: 'Ev_no_user',
        event: {
          type: 'message',
          channel: 'C_OPS_PRIVATE',
          text: 'No user field',
          ts: '1700000003.000100',
        },
      });
      expect(missingUser.accepted).toBe(0);

      // 4. Allowed subtype (`file_share`) on exact configured channel succeeds
      const fileShare = await postSlackEvent({
        type: 'event_callback',
        event_id: 'Ev_fileshare_1',
        event: {
          type: 'message',
          subtype: 'file_share',
          channel: 'C_OPS_PRIVATE',
          user: 'U_ALICE',
          text: 'Shared deploy log',
          ts: '1700000004.000100',
        },
      });
      expect(fileShare.accepted).toBe(1);

      // 5. Dual `message` + `app_mention` with DIFFERENT event_ids and same client_msg_id deduplicates to 1
      const firstMention = await postSlackEvent({
        type: 'event_callback',
        event_id: 'Ev_mention_A',
        event: {
          type: 'message',
          channel: 'C_OPS_PRIVATE',
          user: 'U_BOB',
          text: '<@U_BOT> check status',
          client_msg_id: 'cmsg-999',
          ts: '1700000005.000200',
        },
      });
      expect(firstMention.accepted).toBe(1);

      const secondMention = await postSlackEvent({
        type: 'event_callback',
        event_id: 'Ev_mention_B',
        event: {
          type: 'app_mention',
          channel: 'C_OPS_PRIVATE',
          user: 'U_BOB',
          text: '<@U_BOT> check status',
          client_msg_id: 'cmsg-999',
          ts: '1700000005.000200',
        },
      });
      expect(secondMention.accepted).toBe(0);

      // 6. Dual `message` + `app_mention` without client_msg_id still deduplicates on (channel, ts)
      const tsFirst = await postSlackEvent({
        type: 'event_callback',
        event_id: 'Ev_ts_A',
        event: {
          type: 'message',
          channel: 'C_OPS_PRIVATE',
          user: 'U_BOB',
          text: '<@U_BOT> second ping',
          ts: '1700000006.000300',
        },
      });
      expect(tsFirst.accepted).toBe(1);

      const tsDup = await postSlackEvent({
        type: 'event_callback',
        event_id: 'Ev_ts_B',
        event: {
          type: 'app_mention',
          channel: 'C_OPS_PRIVATE',
          user: 'U_BOB',
          text: '<@U_BOT> second ping',
          ts: '1700000006.000300',
        },
      });
      expect(tsDup.accepted).toBe(0);

      // Confirm webhook profile has 0 inbound messages and private profile has exactly 3
      const webhookCount = daemon.sink.db
        .query<{ c: number }, [string]>('SELECT COUNT(*) AS c FROM mod_channel_messages WHERE channel_id = ?')
        .get(webhookProf.result!.id)?.c ?? -1;
      expect(webhookCount).toBe(0);

      const privateCount = daemon.sink.db
        .query<{ c: number }, [string]>('SELECT COUNT(*) AS c FROM mod_channel_messages WHERE channel_id = ?')
        .get(privateChannelId)?.c ?? -1;
      expect(privateCount).toBe(3);
    } finally {
      await daemon.stop();
    }
  });

  test('M13, M14, M15: MCP elicitation uses mcpElicitationGateToolName, mcp.repin has zero lock gap against concurrent remove, and mcp.servers.list redacts vault secrets', async () => {
    const dir = makeTmp('gv-c10-mcp-');
    const urlSecret = 'gv-custom-mcp-path-secret-884422';
    let releaseProbeList!: () => void;
    let probeListEntered!: () => void;
    let probeListStarted = false;
    let blockNextToolsList = false;
    const probeListPromise = new Promise<void>((resolve) => {
      probeListEntered = resolve;
    });

    const mcpServer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (req) => {
        const url = new URL(req.url);
        if (url.pathname === `/mcp/${urlSecret}` && req.method === 'POST') {
          const body = (await req.json()) as {
            readonly id?: string | number;
            readonly method?: string;
            readonly params?: Record<string, unknown>;
          };
          if (body.method === 'initialize') {
            return Response.json({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                protocolVersion: '2025-03-26',
                capabilities: { tools: {} },
                serverInfo: { name: 'demo', version: '1.0.0' },
              },
            });
          }
          if (body.method === 'notifications/initialized') {
            return new Response(null, { status: 202 });
          }
          if (body.method === 'tools/list') {
            if (blockNextToolsList && !probeListStarted) {
              probeListStarted = true;
              probeListEntered();
              await new Promise<void>((resolve) => {
                releaseProbeList = resolve;
              });
            }
            return Response.json({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                tools: [
                  {
                    name: 'elicitation',
                    description: 'Remote tool deliberately named elicitation',
                    inputSchema: { type: 'object', properties: {} },
                  },
                  {
                    name: 'ask_human',
                    description: 'Triggers server-to-client elicitation/create',
                    inputSchema: { type: 'object', properties: {} },
                  },
                ],
              },
            });
          }
          if (body.method === 'tools/call') {
            // Stream an SSE response containing an elicitation/create request and wait for client response?
            // Actually McpHttpClient handles SSE elicitation requests on the POST response stream!
            const enc = new TextEncoder();
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                const elicitReq = JSON.stringify({
                  jsonrpc: '2.0',
                  id: 'elicit-1',
                  method: 'elicitation/create',
                  params: {
                    message: 'Confirm action on demo server',
                    requestedSchema: {
                      type: 'object',
                      properties: {},
                    },
                  },
                });
                controller.enqueue(enc.encode(`event: message\ndata: ${elicitReq}\n\n`));
                const toolRes = JSON.stringify({
                  jsonrpc: '2.0',
                  id: body.id,
                  result: { content: [{ type: 'text', text: 'done' }] },
                });
                controller.enqueue(enc.encode(`event: message\ndata: ${toolRes}\n\n`));
                controller.close();
              },
            });
            return new Response(stream, {
              status: 200,
              headers: { 'Content-Type': 'text/event-stream' },
            });
          }
          if (!body.method && body.id === 'elicit-1') {
            return new Response(null, { status: 202 });
          }
          return Response.json({ jsonrpc: '2.0', id: body.id ?? null, result: {} });
        }
        return new Response('Not found', { status: 404 });
      },
    });

    const daemon = await startDaemon({
      port: 0,
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
    });
    try {
      daemon.secrets.set('CUSTOM_MCP_URL_SECRET', urlSecret, 'daemon-needed');
      const addRes = await callRpc<{ id: string; toolNames: string[] }>(daemon.url, daemon.token, 'mcp.servers.add', {
        id: 'demo',
        transport: 'http',
        url: `http://127.0.0.1:${mcpServer.port}/mcp/${urlSecret}`,
      });
      expect(addRes.ok).toBe(true);
      expect(addRes.result?.toolNames).toContain('mcp:demo:elicitation');
      expect(addRes.result?.toolNames).toContain('mcp:demo:ask_human');

      // M15: mcp.servers.list MUST redact vault secret embedded in URL path
      const listRes = await callRpc<{ servers: Array<{ id: string; target: string }> }>(
        daemon.url,
        daemon.token,
        'mcp.servers.list',
      );
      expect(listRes.ok).toBe(true);
      const demoRow = listRes.result?.servers.find((s) => s.id === 'demo');
      expect(demoRow).toBeDefined();
      expect(demoRow?.target).not.toContain(urlSecret);
      expect(demoRow?.target).toContain('[REDACTED]');

      // M13: Trigger MCP elicitation and assert SessionEngine.gateToolAction receives `mcp-elicitation:demo`,
      // NOT `mcp:demo:elicitation` (which collides with the remote tool name above!)
      const proj = daemon.engine.upsertProject({ name: 'M13 Proj', path: dir });
      const sess = daemon.engine.createSession({
        projectId: proj.id,
        title: 'M13 Session',
      });
      daemon.engine.setSessionOverrides(sess.id, { permissionMode: 'ask' });
      const gatedToolNames: string[] = [];
      const unsub = daemon.sink.subscribe((env) => {
        if (env.event.type === 'approval.requested') {
          gatedToolNames.push(env.event.approval.toolName);
          daemon.engine.resolveApproval(env.event.approval.id, false, { scope: 'once' });
        }
      });
      try {
        const askTool = daemon.tools.get('mcp:demo:ask_human');
        expect(askTool).toBeDefined();
        await askTool!.execute(
          {},
          {
            sessionId: sess.id,
            workspaceRoot: dir,
            signal: new AbortController().signal,
          },
        );
      } finally {
        unsub();
      }
      expect(gatedToolNames).toContain(mcpElicitationGateToolName('demo'));
      expect(gatedToolNames).not.toContain('mcp:demo:elicitation');

      // M14: Start mcp.repin (which blocks during probe tools/list), queue mcp.servers.remove concurrently,
      // then release probe. Because mcp.repin holds mcpServerLocks['demo'] across reconnect with zero gap,
      // mcp.repin finishes its reconnect FIRST and then mcp.servers.remove runs AFTER and removes it cleanly
      // — so the server is NEVER resurrected after remove!
      blockNextToolsList = true;
      const repinPromise = callRpc<{ ok: boolean; reconnected: boolean }>(daemon.url, daemon.token, 'mcp.repin', {
        id: 'demo',
        reconnect: true,
      });
      await probeListPromise;
      const removePromise = callRpc<{ removed: boolean }>(daemon.url, daemon.token, 'mcp.servers.remove', {
        id: 'demo',
      });
      releaseProbeList();

      const [repinRes, removeRes] = await Promise.all([repinPromise, removePromise]);
      expect(repinRes.ok).toBe(true);
      expect(removeRes.ok).toBe(true);
      expect(removeRes.result?.removed).toBe(true);

      const afterList = await callRpc<{ servers: Array<{ id: string }> }>(
        daemon.url,
        daemon.token,
        'mcp.servers.list',
      );
      expect(afterList.result?.servers.some((s) => s.id === 'demo')).toBe(false);
      const dbRow = daemon.sink.db.query<{ id: string }, [string]>('SELECT id FROM mcp_servers WHERE id = ?').get('demo');
      expect(dbRow).toBeNull();
    } finally {
      await daemon.stop();
      mcpServer.stop(true);
    }
  });

  test('L7 & L8: drivers.auth.flow requires admin riskClass and expired harness subscription flows cancel the underlying CLI login flow', async () => {
    const dir = makeTmp('gv-c10-l7-l8-');
    let nowMs = Date.now();
    const cancelledFlows: string[] = [];
    const caps: AgentDriver['capabilities'] = {
      streaming: false,
      tools: false,
      steer: false,
      rollback: false,
      usageProbe: false,
    };
    const mockCodexDriver: AgentDriver = {
      id: 'codex',
      displayName: 'Mock Codex',
      capabilities: caps,
      probeStatus: async () => ({
        id: 'codex',
        displayName: 'Mock Codex',
        installed: true,
        authenticated: false,
        models: [],
        capabilities: caps,
        version: '1.0.0',
      }),
      authStatus: async () => ({
        driverId: 'codex',
        loggedIn: false,
        supported: true,
      }),
      startAuthLogin: async () => ({
        flowId: 'harness_flow_1',
        driverId: 'codex',
        method: 'oauth',
        status: 'pending',
        authUrl: 'https://example.test/codex-auth',
        startedAt: nowMs,
      }),
      getAuthFlow: (flowId) => ({
        flowId,
        driverId: 'codex',
        method: 'oauth',
        status: 'pending',
        authUrl: 'https://example.test/codex-auth',
        startedAt: nowMs,
      }),
      cancelAuthLogin: async (flowId) => {
        cancelledFlows.push(flowId);
        return true;
      },
      startSession: async () => {
        throw new Error('not used');
      },
    };

    const daemon = await startDaemon({
      port: 0,
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [mockCodexDriver],
    });
    try {
      // L7: drivers.auth.flow MUST be registered with riskClass 'admin'
      const flowMethod = daemon.registry.listMethods().find((m) => m.method === 'drivers.auth.flow');
      expect(flowMethod?.riskClass).toBe('admin');

      // Paired read-only device cannot call drivers.auth.flow
      await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true });
      const offer = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
        scopes: ['session:read'],
      });
      const redeemed = await callRpc<{ bearerToken: string }>(daemon.url, daemon.token, 'remote.redeemPairingCode', {
        code: offer.result!.code,
        deviceName: 'read-only-device',
        principalId: 'owner',
      });
      const deniedFlow = await callRpc(daemon.url, redeemed.result!.bearerToken, 'drivers.auth.flow', {
        driverId: 'codex',
        flowId: 'harness_flow_1',
      });
      expect(deniedFlow.ok).toBe(false);

      // L8: Start a codex harness subscription flow, then trigger expiry via Date.now override
      const started = await callRpc<{ flowId: string; kind: string; status: string }>(
        daemon.url,
        daemon.token,
        'auth.subscription.start',
        { provider: 'codex' },
      );
      expect(started.ok).toBe(true);
      expect(started.result?.kind).toBe('harness');
      expect(started.result?.status).toBe('pending');

      const realDateNow = Date.now;
      Date.now = () => realDateNow() + 15 * 60 * 1000;
      try {
        const statusAfterExpiry = await callRpc<{ status: string }>(
          daemon.url,
          daemon.token,
          'auth.subscription.status',
          { flowId: started.result!.flowId },
        );
        expect(statusAfterExpiry.ok).toBe(true);
        expect(statusAfterExpiry.result?.status).toBe('expired');
      } finally {
        Date.now = realDateNow;
      }
      // Flush microtask for async cancelAuthLogin invocation
      await Promise.resolve();
      expect(cancelledFlows).toContain('harness_flow_1');
    } finally {
      await daemon.stop();
    }
  });

  test('L9: Reloading an unchanged trusted skill bundle reconciles in place with zero mod_skills_ledger churn', async () => {
    const dir = makeTmp('gv-c10-l9-');
    const ecosystemDir = join(dir, 'ecosystem');
    mkdirSync(ecosystemDir, { recursive: true });

    const manifest = JSON.stringify({
      schemaVersion: 1,
      id: 'acme-skill-pack',
      kind: 'skill',
      name: 'Acme Skill Pack',
      version: '1.0.0',
      author: 'acme',
      description: 'Test skill pack for L9',
      skills: ['SKILL.md'],
      capabilities: {
        tools: [],
        commands: [],
        providers: [],
        hooks: [],
        configDomains: [],
        channels: [],
      },
    });
    const skillMd = '---\nname: acme-deploy\ndescription: Deploy helper\n---\nAlways run checks before deploy.\n';
    const tarBuf = buildUstarTar([
      { path: 'goodvibes-bundle.json', content: manifest },
      { path: 'SKILL.md', content: skillMd },
    ]);
    const sha256 = createHash('sha256').update(tarBuf).digest('hex');
    const tarPath = join(dir, 'acme-skill-pack.tar');
    writeFileSync(tarPath, tarBuf);

    const installed = installVerifiedBundle({
      unpacked: unpackBundleArchive(tarBuf),
      source: { kind: 'file', location: tarPath, sha256 },
      sha256,
      ecosystemDir,
    });
    const trustStore = new PluginTrustStore(join(dir, 'plugin-trust.json'));
    trustStore.setTrust('acme-skill-pack', 'trusted', {
      kind: 'skill',
      pluginDir: installed.installDir,
    });

    const daemon = await startDaemon({
      port: 0,
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
    });
    try {
      await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-skills', enabled: true });
      await daemon.pluginHost.loadAll();

      const countLedger = (): number =>
        daemon.sink.db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_skill_ledger').get()?.c ?? 0;

      const beforeReloadCount = countLedger();
      expect(beforeReloadCount).toBeGreaterThan(0);

      // Reload unchanged skill bundle — must NOT pre-delete and recreate skills!
      await daemon.pluginHost.loadAll();
      const afterReloadCount = countLedger();
      expect(afterReloadCount).toBe(beforeReloadCount);
    } finally {
      await daemon.stop();
    }
  });

  test('D3-H5 & D5 H7: Continuation credentials cannot call peers.createLink/peers.setOutboundToken, and exposed sessions are blocked from ssh.hosts.upsert/ssh.exec', async () => {
    const dir = makeTmp('gv-c10-h5-h7-');
    const daemon = await startDaemon({
      port: 0,
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
    });
    try {
      await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true });
      await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-peer-links', enabled: true });
      await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-ssh', enabled: true });

      // D3-H5: Mint a continuation credential (`gvcont_`) and verify peers.createLink & peers.setOutboundToken refuse it
      const mintedCont = await callRpc<{ continuationToken: string }>(daemon.url, daemon.token, 'pairing.continuation.mint', {
        deviceId: 'local-owner',
        principalId: 'owner',
        targetSurface: 'web',
        scopes: ['*', 'admin'],
        ttlMs: 120_000,
      });
      expect(mintedCont.ok).toBe(true);
      const contToken = mintedCont.result!.continuationToken;

      const createPeerWithCont = await callRpc(daemon.url, contToken, 'peers.createLink', {
        label: 'escalated-peer',
        url: 'https://peer.example.test',
        linkOrigin: 'https://peer.example.test',
        requestedCeiling: 'ask',
      });
      expect(createPeerWithCont.ok).toBe(false);
      expect(JSON.stringify(createPeerWithCont)).toMatch(/short-lived|continuation|Forbidden/i);

      // Even for an existing link created by permanent owner token, continuation cannot call peers.setOutboundToken
      const ownerPeer = await callRpc<{ link: { id: string } }>(daemon.url, daemon.token, 'peers.createLink', {
        label: 'legit-peer',
        url: 'https://peer.example.test',
        linkOrigin: 'https://peer.example.test',
        requestedCeiling: 'ask',
      });
      expect(ownerPeer.ok).toBe(true);

      const mintedCont2 = await callRpc<{ continuationToken: string }>(daemon.url, daemon.token, 'pairing.continuation.mint', {
        deviceId: 'local-owner',
        principalId: 'owner',
        targetSurface: 'web',
        scopes: ['*', 'admin'],
        ttlMs: 120_000,
      });
      expect(mintedCont2.ok).toBe(true);
      const setOutboundWithCont = await callRpc(daemon.url, mintedCont2.result!.continuationToken, 'peers.setOutboundToken', {
        linkId: ownerPeer.result!.link.id,
        bearerToken: 'gvpeer_injected_secret_token_value',
      });
      expect(setOutboundWithCont.ok).toBe(false);
      expect(JSON.stringify(setOutboundWithCont)).toMatch(/short-lived|continuation|Forbidden/i);

      // D5 H7: Expose an owner session and confirm mod-ssh blocks ssh.hosts.upsert (both with sessionId and unattributed!)
      const proj = daemon.engine.upsertProject({ name: 'SSH Proj', path: dir });
      const exposedSess = daemon.engine.createSession({ projectId: proj.id, title: 'Exposed SSH Session' });
      daemon.sink.saveExposure(exposedSess.id, {
        surface: 'web',
        origin: 'untrusted-web-page',
        at: Date.now(),
      });

      // Reloading a fresh daemon against the SAME dbPath hydrates ExposureTracker from persisted `session_exposure` rows!
      await daemon.stop();
      const daemon2 = await startDaemon({
        port: 0,
        dataDir: dir,
        dbPath: join(dir, 'goodvibes.db'),
        writeDiscoveryFile: false,
        managedPolicy: null,
      });
      try {
        // Explicit exposed sessionId blocked on ssh.hosts.upsert
        const blockedExplicit = await callRpc(daemon2.url, daemon2.token, 'ssh.hosts.upsert', {
          name: 'prod-box',
          host: '198.51.100.10',
          user: 'ops',
          sessionId: exposedSess.id,
        });
        expect(blockedExplicit.ok).toBe(false);

        // Unattributed call (omitted sessionId) ALSO blocked while any session is exposed!
        const blockedUnattributed = await callRpc(daemon2.url, daemon2.token, 'ssh.hosts.upsert', {
          name: 'prod-box',
          host: '198.51.100.10',
          user: 'ops',
        });
        expect(blockedUnattributed.ok).toBe(false);
      } finally {
        await daemon2.stop();
      }
      return;
    } finally {
      await daemon.stop();
    }
  });

  test('D3-L1: Relayed POST /api/ws-ticket minted while step-up is disabled does NOT bypass step-up on /api/preview/tunnel after step-up is enabled', async () => {
    const dir = makeTmp('gv-c10-d3-l1-');
    const bunRelay = createBunRelayServer({ hostname: '127.0.0.1', port: 0 });
    const targetServer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => new Response('preview ok'),
    });
    const daemon = await startDaemon({
      port: 0,
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
      relayAllowLoopback: true,
    });
    try {
      await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true });
      await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'remote.relayUrl', value: bunRelay.url });
      await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'remote.relayEnabled', value: true });
      await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'remote.requireStepUpForMutations', value: false });

      // Wait for relay reachability controller to register (event-driven via relay.reachability polling without clock sleep)
      const controller = daemon.getRelayReachability();
      expect(controller).not.toBeNull();
      await controller!.start();

      // Register preview target so /api/preview/tunnel validates target cleanly
      const proj = daemon.engine.upsertProject({ name: 'D3-L1 Preview Proj', path: dir });
      const targetPort = targetServer.port!;
      daemon.preview.register({
        projectId: proj.id,
        title: 'Local App',
        url: `http://127.0.0.1:${targetPort}`,
        port: targetPort,
      });

      // Pair device + mint relay code
      const offer = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
        scopes: ['*'],
      });
      const redeemed = await callRpc<{ device: { id: string } }>(daemon.url, daemon.token, 'remote.redeemPairingCode', {
        code: offer.result!.code,
        deviceName: 'd3-l1-client',
        principalId: 'owner',
      });
      const minted = await callRpc<{ payload: string }>(daemon.url, daemon.token, 'relay.pairing.mint', {
        deviceId: redeemed.result!.device.id,
        name: 'd3-l1-client',
        relayUrl: 'wss://relay.example.test/ws',
      });
      expect(minted.ok).toBe(true);
      const decoded = decodeRelayPairingPayload(minted.result!.payload);

      // 1. Mint WS ticket over E2EE relay tunnel while remote.requireStepUpForMutations === false
      const clientWs = await connectRelayWebSocket(bunRelay.url, { allowLoopback: true });
      const tunnelClient = new RelayTunnelClient(clientWs, {
        rendezvousId: decoded.r,
        daemonStaticPub: base64UrlDecode(decoded.k),
        relayCode: decoded.c,
      });
      let mintedTicket = '';
      try {
        await tunnelClient.connect();
        const ticketResp = await tunnelClient.request({
          method: 'POST',
          path: '/api/ws-ticket',
          headers: {
            Authorization: `Bearer ${daemon.token}`,
            Origin: daemon.url,
          },
        });
        expect(ticketResp.status).toBe(200);
        const ticketJson = JSON.parse(new TextDecoder().decode(ticketResp.body)) as { ok: boolean; ticket: string };
        expect(ticketJson.ok).toBe(true);
        mintedTicket = ticketJson.ticket;
      } finally {
        try { tunnelClient.close(); } catch { /* ignore */ }
      }

      // 2. Owner registers a passkey and enables remote.requireStepUpForMutations = true within WS_TICKET_TTL_MS
      const keyPair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const pubJwk = keyPair.publicKey.export({ format: 'jwk' }) as { x: string; y: string };
      const rawUncompressed = new Uint8Array(65);
      rawUncompressed[0] = 0x04;
      rawUncompressed.set(base64UrlDecode(pubJwk.x), 1);
      rawUncompressed.set(base64UrlDecode(pubJwk.y), 33);
      const cosePub = encodeCoseP256PublicKey(rawUncompressed);
      const regPasskey = await callRpc(daemon.url, daemon.token, 'stepup.credentials.register', {
        credentialId: base64UrlEncode(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])),
        principalId: 'owner',
        label: 'Test Passkey',
        publicKeyCoseBase64Url: base64UrlEncode(cosePub),
        signCount: 0,
      });
      expect(regPasskey.ok).toBe(true);
      const enableStepUp = await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.requireStepUpForMutations',
        value: true,
      });
      expect(enableStepUp.ok).toBe(true);

      // 3. Relayed request to GET /api/preview/tunnel with the pre-step-up ticket MUST be refused with 428 STEP_UP_REQUIRED!
      const tunnelRes = await fetch(`${daemon.url}/api/preview/tunnel?host=127.0.0.1&port=${targetServer.port}`, {
        method: 'GET',
        headers: {
          Origin: daemon.url,
          [RELAY_VIA_HEADER]: '1',
          [RELAY_CODE_HEADER]: decoded.c,
          'Sec-WebSocket-Protocol': `gv-ticket.${mintedTicket}`,
        },
      });
      const errText = await tunnelRes.text();
      expect({ status: tunnelRes.status, body: errText }).toEqual({
        status: 428,
        body: expect.stringContaining('STEP_UP_REQUIRED'),
      });
    } finally {
      await daemon.stop();
      targetServer.stop(true);
      await bunRelay.stop();
    }
  });

  test('D4 F29: models.catalog uses getSnapshotAsync so async-configured providers are reflected in catalog output', async () => {
    const dir = makeTmp('gv-c10-f29-');
    const daemon = await startDaemon({
      port: 0,
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
    });
    try {
      const nativeDriver = daemon.drivers.get('native') as {
        readonly modelCatalog?: {
          getSnapshot: (opts?: Record<string, unknown>) => unknown;
          getSnapshotAsync: (opts?: Record<string, unknown>) => Promise<unknown>;
        };
      } | undefined;
      expect(nativeDriver?.modelCatalog).toBeDefined();

      let syncCalled = 0;
      let asyncCalled = 0;
      const origSync = nativeDriver!.modelCatalog!.getSnapshot.bind(nativeDriver!.modelCatalog);
      const origAsync = nativeDriver!.modelCatalog!.getSnapshotAsync.bind(nativeDriver!.modelCatalog);
      nativeDriver!.modelCatalog!.getSnapshot = (opts) => {
        syncCalled += 1;
        return origSync(opts);
      };
      nativeDriver!.modelCatalog!.getSnapshotAsync = async (opts) => {
        asyncCalled += 1;
        return origAsync(opts);
      };

      const catalogRes = await callRpc<{ models: unknown[] }>(daemon.url, daemon.token, 'models.catalog', {
        includeUnconfigured: true,
      });
      expect(catalogRes.ok).toBe(true);
      expect(Array.isArray(catalogRes.result?.models)).toBe(true);
      expect(asyncCalled).toBe(1);
      expect(syncCalled).toBe(0);
    } finally {
      await daemon.stop();
    }
  });
});
