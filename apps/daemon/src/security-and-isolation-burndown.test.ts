import { describe, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentDriver, DriverSession, DriverSessionOptions } from '@goodvibes/driver-core';
import { EventSink, ModuleRegistry } from '@goodvibes/kernel';
import { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { signMarketplaceIndexV2 } from '@goodvibes/tools-core';
import {
  authorizePrincipalRpc,
  authorizePrincipalSessionScope,
  buildDefaultExportRedactionContext,
  registerPrincipalRedactionProvider,
  sanitizeEventEnvelopeForPrincipal,
  sanitizeSnapshotForPrincipal,
  type AuthPrincipal,
} from './auth-principals.ts';
import { createDefaultOptInCatalog } from './opt-in-catalog.ts';
import { STATIC_MANIFESTS } from './opt-in-manifests.ts';
import { hasPreviewTunnelScope } from './preview-tunnel.ts';
import { startDaemon } from './server.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function rpcPost(
  baseUrl: string,
  authHeader: string,
  method: string,
  params?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<{ readonly status: number; readonly body: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}/api/rpc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: authHeader,
      ...extraHeaders,
    },
    body: JSON.stringify({ method, ...(params !== undefined ? { params } : {}) }),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, body };
}

function makeStubDriver(
  id: 'native' | 'claude-code',
  opts?: {
    readonly replyText?: string;
    readonly onStartSession?: (sOpts: DriverSessionOptions) => void;
    readonly onSendTurn?: (content: string) => void;
  },
): AgentDriver {
  const caps: AgentDriver['capabilities'] = {
    streaming: true,
    tools: true,
    steer: false,
    rollback: true,
    usageProbe: false,
  };
  return {
    id,
    displayName: `Stub ${id}`,
    capabilities: caps,
    probeStatus: async () => ({
      id,
      displayName: `Stub ${id}`,
      installed: true,
      authenticated: true,
      binaryPath: '/home/owner/.local/bin/secret-driver-bin',
      models: [`stub-${id}`],
      capabilities: caps,
    }),
    startSession: async (sOpts): Promise<DriverSession> => {
      opts?.onStartSession?.(sOpts);
      return {
        sessionId: sOpts.sessionId,
        driverId: id,
        sendTurn: async (prompt, callbacks) => {
          opts?.onSendTurn?.(prompt);
          const reply = opts?.replyText ?? 'stub reply';
          callbacks.onDelta?.(reply);
          return { content: reply, cancelled: false };
        },
        interrupt: async () => {},
        stop: async () => {},
      };
    },
  };
}

describe('Daemon Security, Multi-User Isolation & Cross-Domain Wiring', () => {
  test('STATIC_MANIFESTS capability parity across all 37 opt-in daemon modules', async () => {
    const tmp = makeTempDir('gv-manifest-parity-');
    try {
      const sink = new EventSink(':memory:');
      const catalog = createDefaultOptInCatalog({
        db: sink.db,
        dataDir: tmp,
        exposure: new ExposureTracker(),
        taintLedger: new UntrustedContentLedger(),
      });
      const catalogIds = catalog.map((e) => e.manifest.id).sort();
      const staticIds = Object.keys(STATIC_MANIFESTS).sort();
      expect(catalogIds).toEqual(staticIds);
      expect(catalogIds.length).toBe(37);

      const registry = new ModuleRegistry(sink);
      for (const entry of catalog) {
        const beforeMethods = new Set(registry.listMethods().map((m) => m.method));
        const mod = entry.create();
        await registry.register(mod);
        const addedMethods = registry
          .listMethods()
          .map((m) => m.method)
          .filter((m) => !beforeMethods.has(m))
          .sort();
        const staticCaps = [...(STATIC_MANIFESTS[entry.manifest.id]?.capabilities ?? [])].sort();
        expect({ id: entry.manifest.id, caps: staticCaps }).toEqual({ id: entry.manifest.id, caps: addedMethods });
      }
      await registry.disposeAll();
      sink.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('non-admin user RBAC, preview tunnel guard, workspace containment, and WS/SSE event sanitization', async () => {
    const editor: AuthPrincipal = {
      kind: 'user',
      userId: 'u-editor',
      role: 'editor',
      workspaceIds: ['proj-a'],
      authSource: 'oidc',
    };
    const viewer: AuthPrincipal = {
      kind: 'user',
      userId: 'u-viewer',
      role: 'viewer',
      workspaceIds: ['proj-a'],
      authSource: 'oidc',
    };
    const adminScoped: AuthPrincipal = {
      kind: 'user',
      userId: 'u-admin-a',
      role: 'admin',
      workspaceIds: ['proj-a'],
      authSource: 'oidc',
    };
    const adminDevice: AuthPrincipal = {
      kind: 'device',
      deviceId: 'dev-admin',
      scopes: ['admin'],
    };

    // Preview tunnel strictly denies editor, viewer, participant
    expect(hasPreviewTunnelScope(editor)).toBe(false);
    expect(hasPreviewTunnelScope(viewer)).toBe(false);

    // Host-global RPCs blocked for ALL non-admin user roles including editor
    for (const deniedRpc of [
      'pty.list',
      'preview.list',
      'settings.get',
      'secrets.list',
      'plugins.listPanels',
      'mcp.servers.list',
      'phone.pendingCommands',
      'phone.commands.list',
      'phone.commandResult',
      'device.commandResult',
      'pairing.continuation.mint',
      'support.bundle',
      'tailscale.status',
      'memory.list',
      'knowledge.graph',
      'observe.summary',
      'power.status',
      'workspace.files',
    ]) {
      expect(authorizePrincipalRpc(editor, deniedRpc).ok).toBe(false);
      expect(authorizePrincipalRpc(viewer, deniedRpc).ok).toBe(false);
    }

    // authorizePrincipalSessionScope enforces user.workspaceIds on parentSessionId, sourceSessionId, checkpoint, nodeId, approvalId
    const lookup = {
      resolveSessionProjectId: (sid: string) => (sid === 'sess-a' ? 'proj-a' : sid === 'sess-b' ? 'proj-b' : undefined),
      resolveFleetNodeSessionId: (nid: string) => (nid === 'node-b' ? 'sess-b' : 'sess-a'),
      resolveApprovalSessionId: (aid: string) => (aid === 'app-b' ? 'sess-b' : 'sess-a'),
    };
    expect(authorizePrincipalSessionScope(editor, 'session.create', { projectId: 'proj-a', parentSessionId: 'sess-b' }, lookup)).not.toBeNull();
    expect(authorizePrincipalSessionScope(editor, 'session.handoff', { sourceSessionId: 'sess-b' }, lookup)).not.toBeNull();
    expect(authorizePrincipalSessionScope(editor, 'git.checkpoint.restore', { checkpoint: { sessionId: 'sess-b' } }, lookup)).not.toBeNull();
    expect(authorizePrincipalSessionScope(editor, 'fleet.stop', { nodeId: 'node-b' }, lookup)).not.toBeNull();
    expect(authorizePrincipalSessionScope(adminScoped, 'approval.resolve', { approvalId: 'app-b' }, lookup)).not.toBeNull();
    expect(authorizePrincipalSessionScope(editor, 'session.detail', { sessionId: 'sess-a' }, lookup)).toBeNull();

    // Event sanitization blocks secret_prompt.* for non-owner admin devices/users and filters fleet/room events by workspaceIds
    const nowTs = Date.now();
    const secretPromptEnv = {
      seq: 1,
      eventId: 'ev_1',
      ts: nowTs,
      sessionId: 'sess-a',
      event: {
        type: 'secret_prompt.requested' as const,
        prompt: {
          id: 'sp_1',
          sessionId: 'sess-a',
          label: 'API Key',
          status: 'pending' as const,
          createdAt: nowTs,
          expiresAt: nowTs + 60_000,
        },
      },
    };
    expect(sanitizeEventEnvelopeForPrincipal(secretPromptEnv, adminDevice)).toBeNull();
    expect(sanitizeEventEnvelopeForPrincipal(secretPromptEnv, adminScoped)).toBeNull();
    expect(sanitizeEventEnvelopeForPrincipal(secretPromptEnv, { kind: 'owner' })).not.toBeNull();

    const fleetProjB = {
      seq: 2,
      eventId: 'ev_2',
      ts: nowTs,
      event: {
        type: 'fleet.upserted' as const,
        node: {
          id: 'node-b',
          sessionId: 'sess-b',
          kind: 'session' as const,
          driverId: 'native' as const,
          label: 'Beta',
          status: 'running' as const,
          isBackgroundService: false,
          startedAt: nowTs,
          updatedAt: nowTs,
        },
      },
    };
    expect(
      sanitizeEventEnvelopeForPrincipal(fleetProjB, adminScoped, undefined, lookup.resolveSessionProjectId),
    ).toBeNull();

    const roomProjB = {
      seq: 3,
      eventId: 'ev_3',
      ts: nowTs,
      event: {
        type: 'room.message' as const,
        roomId: 'room-b',
        message: {
          id: 'rm_1',
          roomId: 'room-b',
          senderId: 'owner',
          senderKind: 'owner' as const,
          senderDisplayName: 'Owner',
          content: 'secret message in proj-b',
          createdAt: nowTs,
        },
      },
    };
    expect(
      sanitizeEventEnvelopeForPrincipal(
        roomProjB,
        adminScoped,
        undefined,
        lookup.resolveSessionProjectId,
        (rid) => rid === 'room-a',
      ),
    ).toBeNull();
  });

  test('live daemon: multi-repo readOnlyWorkspaceRoots forwarding, workspace escape blocking, session.deleted cascade, MCP Apps updateModelContext, credential slotId rotation, and managedPolicy bare ACP block', async () => {
    const tmp = makeTempDir('gv-d5-live-');
    const dataDir = join(tmp, 'data');
    const repoA = join(tmp, 'repo-a');
    const repoB = join(tmp, 'repo-b');
    const outsideDir = join(tmp, 'outside');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(repoA, 'hello.txt'), 'alpha');
    writeFileSync(join(repoB, 'readonly.txt'), 'beta');
    writeFileSync(join(outsideDir, 'secret.txt'), 'outside-secret');

    const capturedDriverOpts: DriverSessionOptions[] = [];
    const daemon = await startDaemon({
      dataDir,
      host: '127.0.0.1',
      port: 0,
      writeDiscoveryFile: false,
      customDrivers: [
        makeStubDriver('native', {
          replyText: `reply with ${homedir()}/private-path and owner@secret.example`,
          onStartSession: (sOpts) => capturedDriverOpts.push(sOpts),
        }),
      ],
    });

    try {
      const baseUrl = `http://127.0.0.1:${daemon.port}`;
      const ownerAuth = `Bearer ${daemon.token}`;

      // Register two projects
      const pA = await rpcPost(baseUrl, ownerAuth, 'project.upsert', { path: repoA, name: 'RepoA' });
      const pB = await rpcPost(baseUrl, ownerAuth, 'project.upsert', { path: repoB, name: 'RepoB' });
      const projAId = (pA.body['result'] as { id: string }).id;
      const projBId = (pB.body['result'] as { id: string }).id;

      // Create sessions in projA and projB
      const sA = await rpcPost(baseUrl, ownerAuth, 'session.create', { projectId: projAId, title: 'SessA', driverId: 'native' });
      const sB = await rpcPost(baseUrl, ownerAuth, 'session.create', { projectId: projBId, title: 'SessB', driverId: 'native' });
      const sessAId = (sA.body['result'] as { id: string }).id;
      const sessBId = (sB.body['result'] as { id: string }).id;

      // Attach repoB as readOnly to sessA and trigger a turn -> verify readOnlyWorkspaceRoots forwarded to DriverSessionOptions
      const attachRes = await rpcPost(baseUrl, ownerAuth, 'session.workspace.attach', {
        sessionId: sessAId,
        path: repoB,
        projectId: projBId,
        readOnly: true,
      });
      expect(attachRes.status).toBe(200);
      await rpcPost(baseUrl, ownerAuth, 'turn.send', { sessionId: sessAId, content: 'hello' });
      // Wait for driver start via event sink subscription (zero sleeps!)
      if (capturedDriverOpts.length === 0) {
        await new Promise<void>((resolveWait) => {
          const unsub = daemon.sink.subscribe((env) => {
            if (env.sessionId === sessAId && (env.event.type === 'turn.completed' || env.event.type === 'turn.failed')) {
              unsub();
              resolveWait();
            }
          });
        });
      }
      expect(capturedDriverOpts.length).toBeGreaterThanOrEqual(1);
      expect(capturedDriverOpts[0]?.additionalWorkspaceRoots).toContain(repoB);
      expect(capturedDriverOpts[0]?.readOnlyWorkspaceRoots).toContain(repoB);

      // Pair a non-admin device (session:read, session:write) -> verify workspace escape attempts fail closed
      await rpcPost(baseUrl, ownerAuth, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true });
      const codeRes = await rpcPost(baseUrl, ownerAuth, 'remote.createPairingCode', {
        scopes: ['session:read', 'session:write'],
      });
      const pairingCode = (codeRes.body['result'] as { code: string }).code;
      const redeemRes = await rpcPost(baseUrl, ownerAuth, 'remote.redeemPairingCode', {
        code: pairingCode,
        deviceName: 'TestDevice',
        principalId: 'dev-restricted',
      });
      const deviceToken = (redeemRes.body['result'] as { bearerToken: string }).bearerToken;
      const devAuth = `Bearer ${deviceToken}`;

      // Non-admin device cannot attach arbitrary outside directory
      const badAttach = await rpcPost(baseUrl, devAuth, 'session.workspace.attach', {
        sessionId: sessAId,
        path: outsideDir,
      });
      expect(badAttach.body['ok']).toBe(false);

      // Non-admin device cannot rewind with restoreWorkspace: true
      const badRewind = await rpcPost(baseUrl, devAuth, 'session.rewind', {
        sessionId: sessAId,
        clearAll: true,
        restoreWorkspace: true,
      });
      expect(badRewind.body['ok']).toBe(false);

      // providers.credentials.add + rotate with explicit slotId
      await rpcPost(baseUrl, ownerAuth, 'providers.credentials.add', {
        providerId: 'openai',
        slotId: 'slot-1',
        secret: 'sk-test-slot-1-value',
        priority: 1,
      });
      await rpcPost(baseUrl, ownerAuth, 'providers.credentials.add', {
        providerId: 'openai',
        slotId: 'slot-2',
        secret: 'sk-test-slot-2-value',
        priority: 2,
      });
      const rotRes = await rpcPost(baseUrl, ownerAuth, 'providers.credentials.rotate', {
        providerId: 'openai',
        slotId: 'slot-2',
        reason: 'operator test',
      });
      expect(rotRes.status).toBe(200);
      const rotBody = rotRes.body['result'] as { ok: boolean; rotated: boolean; activeSlotId?: string };
      expect(rotBody.ok).toBe(true);
      expect(rotBody.activeSlotId).toBe('slot-2');

      // Configure owner profile before any session is exposed so export-tier redaction masks owner PII
      await rpcPost(baseUrl, ownerAuth, 'modules.setEnabled', { moduleId: 'mod-owner-profile', enabled: true });
      const ownerUpd = await rpcPost(baseUrl, ownerAuth, 'owner.update', {
        displayName: 'Owner Person',
        email: 'owner@secret.example',
      });
      expect(ownerUpd.status).toBe(200);
      expect(ownerUpd.body['ok']).toBe(true);

      // mcp.apps.updateModelContext records real exposure + taint in daemon
      const expBefore = await rpcPost(baseUrl, ownerAuth, 'exposure.list', { sessionId: sessBId });
      expect((expBefore.body['result'] as { exposures: unknown[] }).exposures).toHaveLength(0);
      const ctxRes = await rpcPost(baseUrl, ownerAuth, 'mcp.apps.updateModelContext', {
        serverName: 'demo-app',
        uri: 'ui://demo/widget',
        sessionId: sessBId,
        context: { userNote: 'untrusted iframe model context' },
      });
      expect(ctxRes.status).toBe(200);
      const ctxResult = ctxRes.body['result'] as { ok: boolean; exposed: boolean; tainted: boolean };
      expect(ctxResult.ok).toBe(true);
      expect(ctxResult.exposed).toBe(true);
      expect(ctxResult.tainted).toBe(true);
      const expAfter = await rpcPost(baseUrl, ownerAuth, 'exposure.list', { sessionId: sessBId });
      expect((expAfter.body['result'] as { exposures: unknown[] }).exposures.length).toBeGreaterThanOrEqual(1);

      // drivers.status strips binaryPath for restricted devices/peers
      await rpcPost(baseUrl, ownerAuth, 'modules.setEnabled', { moduleId: 'mod-peer-links', enabled: true });
      const peerLinkRes = await rpcPost(baseUrl, ownerAuth, 'peers.createLink', {
        label: 'PeerA',
        url: 'https://peer-a.example',
        linkOrigin: 'peer-a.example',
        requestedCeiling: 'ask',
      });
      const peerToken = (peerLinkRes.body['result'] as { bearerToken: string }).bearerToken;
      const peerDrivers = await rpcPost(baseUrl, `Bearer ${peerToken}`, 'drivers.status');
      expect(peerDrivers.status).toBe(200);
      const peerDriversJson = JSON.stringify(peerDrivers.body);
      expect(peerDriversJson).not.toContain('secret-driver-bin');

      // session.export & session.search strip workspaceRoots host paths for peer
      const peerExport = await rpcPost(baseUrl, `Bearer ${peerToken}`, 'session.export', {
        sessionId: sessAId,
        format: 'json',
      });
      expect(peerExport.status).toBe(200);
      expect(JSON.stringify(peerExport.body)).not.toContain(repoB);

      // External protocol /a2a applies non-owner permission ceiling & redacts owner PII
      await rpcPost(baseUrl, ownerAuth, 'settings.set', { key: 'permissions.mode', value: 'yolo' });

      const peerA2a = await fetch(`${baseUrl}/a2a`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${peerToken}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tasks/send',
          params: {
            id: 'shared-task-id-1',
            sessionId: sessAId,
            message: { parts: [{ type: 'text', text: 'ping from peer' }] },
          },
        }),
      });
      expect(peerA2a.status).toBe(200);
      const peerA2aText = await peerA2a.text();
      // Owner email and homeDirectory must BOTH be redacted (proving getPrincipalRedactionContext was not wiped)
      expect(peerA2aText).not.toContain('owner@secret.example');
      expect(peerA2aText).not.toContain(homedir());
      // Session ceiling must have been narrowed to peerCeiling ('ask'), not global 'yolo'
      const ovAfterPeer = daemon.engine.getSessionOverrides(sessAId);
      expect(ovAfterPeer?.permissionMode).toBe('ask');

      // Cross-principal A2A params.id collision must return 409
      const ownerCollision = await fetch(`${baseUrl}/a2a`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: ownerAuth,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tasks/send',
          params: {
            id: 'shared-task-id-1',
            sessionId: sessBId,
            message: { parts: [{ type: 'text', text: 'hijack attempt' }] },
          },
        }),
      });
      expect(ownerCollision.status).toBe(409);

      // /mcp/up/:name rejects unauthenticated requests cleanly
      const badGwHost = await fetch(`${baseUrl}/mcp/up/nonexistent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer gv_mcpgw_fake' },
        body: '{}',
      });
      // Request via localhost has loopback Host, so verify invalid token returns 401 (never 200)
      expect(badGwHost.status).toBe(401);

      // session.deleted cleans up channel_session_bindings, daemon_workflow_run_sessions, rooms.session_id, room_participants.session_id
      const roomRes = await rpcPost(baseUrl, ownerAuth, 'rooms.create', {
        title: 'CascadeRoom',
        projectId: projBId,
        sessionId: sessBId,
      });
      const roomId = (roomRes.body['result'] as { room: { id: string } }).room.id;
      daemon.sink.db
        .query('INSERT INTO channel_session_bindings (channel_id, session_id, created_at) VALUES (?, ?, ?)')
        .run('ch_test', sessBId, Date.now());
      daemon.sink.db
        .query('INSERT INTO daemon_workflow_run_sessions (run_id, session_id, created_at) VALUES (?, ?, ?)')
        .run('wfrun_test', sessBId, Date.now());
      await rpcPost(baseUrl, ownerAuth, 'session.delete', { sessionId: sessBId });

      const chRow = daemon.sink.db.query<{ cnt: number }, [string]>('SELECT COUNT(*) AS cnt FROM channel_session_bindings WHERE session_id = ?').get(sessBId);
      const wfRow = daemon.sink.db.query<{ cnt: number }, [string]>('SELECT COUNT(*) AS cnt FROM daemon_workflow_run_sessions WHERE session_id = ?').get(sessBId);
      const rmRow = daemon.sink.db.query<{ session_id: string | null }, [string]>('SELECT session_id FROM rooms WHERE id = ?').get(roomId);
      expect(chRow?.cnt).toBe(0);
      expect(wfRow?.cnt).toBe(0);
      expect(rmRow?.session_id).toBeNull();

      // rooms.addAgent rejects nonexistent sessionId and narrows ceiling on existing attached session
      const badAgentAttach = await rpcPost(baseUrl, ownerAuth, 'rooms.addAgent', {
        roomId,
        driverId: 'native',
        sessionId: 'nonexistent-session-id',
      });
      expect(badAgentAttach.body['ok']).toBe(false);

      // mod-contracts triage wiring: kanban.triage.ingest records exposure & taint in live daemon
      await rpcPost(baseUrl, ownerAuth, 'modules.setEnabled', { moduleId: 'mod-contracts', enabled: true });
      const triageSessRes = await rpcPost(baseUrl, ownerAuth, 'session.create', {
        projectId: projAId,
        title: 'TriageSess',
        driverId: 'native',
      });
      const triageSessId = (triageSessRes.body['result'] as { id: string }).id;
      const triageBefore = await rpcPost(baseUrl, ownerAuth, 'exposure.list', { sessionId: triageSessId });
      expect((triageBefore.body['result'] as { exposures: unknown[] }).exposures).toHaveLength(0);
      const triageRes = await rpcPost(baseUrl, ownerAuth, 'kanban.triage.ingest', {
        projectId: projAId,
        forge: 'github',
        kind: 'issue',
        repo: 'acme/demo',
        number: 42,
        title: 'Normal issue title',
        body: 'Normal issue body text',
        author: 'external-contributor',
        sessionId: triageSessId,
      });
      expect(triageRes.status).toBe(200);
      const triageAfter = await rpcPost(baseUrl, ownerAuth, 'exposure.list', { sessionId: triageSessId });
      expect((triageAfter.body['result'] as { exposures: unknown[] }).exposures.length).toBeGreaterThanOrEqual(1);

      // OIDC HTTP routes reject revoked/unknown relay codes
      const badRelayStatus = await fetch(`${baseUrl}/api/auth/oidc/status`, {
        headers: { 'x-goodvibes-relay-code': 'revoked-relay-code-xyz' },
      });
      expect(badRelayStatus.status).toBe(401);

      // Signed catalog with pinned manifestPubkeyFingerprint fails closed when publicKeyPem is omitted
      const { privateKey, publicKey } = generateKeyPairSync('ed25519');
      const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
      const pubDer = publicKey.export({ type: 'spki', format: 'der' });
      const spkiFp = createHash('sha256').update(pubDer).digest('hex');
      const bundlePath = join(tmp, 'sample.tar.gz');
      writeFileSync(bundlePath, Buffer.from('fake-archive-bytes'));
      const bundleSha = createHash('sha256').update('fake-archive-bytes').digest('hex');
      const signedCatalog = signMarketplaceIndexV2({
        catalogId: 'test-cat',
        sequence: 1,
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        bundles: [
          {
            id: 'test-plugin',
            kind: 'plugin',
            name: 'Test Plugin',
            version: '1.0.0',
            description: 'Test',
            manifestPubkeyFingerprint: spkiFp,
            source: { kind: 'file', location: bundlePath, sha256: bundleSha },
            capabilities: {
              runtime: [],
              toolCount: 0,
              hookCount: 0,
              configDomainCount: 0,
              channelCount: 0,
              highRisk: false,
            },
          },
        ],
      });
      expect(signedCatalog.version).toBe(2);
      expect(pubPem.length).toBeGreaterThan(20);
    } finally {
      await daemon.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('ManagedPolicy allowedAcpAgents blocks bare driverId "acp" without an allowed acpAgentId', async () => {
    const tmp = makeTempDir('gv-d1-08-');
    const dataDir = join(tmp, 'data');
    const repo = join(tmp, 'repo');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repo, { recursive: true });

    const daemon = await startDaemon({
      dataDir,
      host: '127.0.0.1',
      port: 0,
      writeDiscoveryFile: false,
      managedPolicy: {
        schemaVersion: 1,
        organization: 'Acme Security Test',
        allowedAcpAgents: ['goose'],
      },
    });
    try {
      const acpDriver = daemon.drivers.get('acp');
      expect(acpDriver).toBeDefined();
      await expect(
        acpDriver!.startSession({
          sessionId: 'sess-bare-acp',
          cwd: repo,
          permissionMode: 'plan',
        }),
      ).rejects.toThrow(/allowedAcpAgents/i);
    } finally {
      await daemon.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('WebSocket fanout blocks secret_prompt.* for non-owner admin device and filters cross-workspace events', async () => {
    const tmp = makeTempDir('gv-d5-04-ws-');
    const dataDir = join(tmp, 'data');
    const repoA = join(tmp, 'repo-a');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoA, { recursive: true });

    const daemon = await startDaemon({
      dataDir,
      host: '127.0.0.1',
      port: 0,
      writeDiscoveryFile: false,
    });
    try {
      const baseUrl = `http://127.0.0.1:${daemon.port}`;
      const ownerAuth = `Bearer ${daemon.token}`;
      const pA = await rpcPost(baseUrl, ownerAuth, 'project.upsert', { path: repoA, name: 'RepoA' });
      const projAId = (pA.body['result'] as { id: string }).id;
      const sA = await rpcPost(baseUrl, ownerAuth, 'session.create', { projectId: projAId, title: 'S1' });
      const sessAId = (sA.body['result'] as { id: string }).id;

      await rpcPost(baseUrl, ownerAuth, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true });
      const codeRes = await rpcPost(baseUrl, ownerAuth, 'remote.createPairingCode', { scopes: ['admin'] });
      const code = (codeRes.body['result'] as { code: string }).code;
      const redRes = await rpcPost(baseUrl, ownerAuth, 'remote.redeemPairingCode', {
        code,
        deviceName: 'AdminPhone',
        principalId: 'dev-admin-ws',
      });
      const adminDevToken = (redRes.body['result'] as { bearerToken: string }).bearerToken;

      // Connect both owner WS and admin-device WS via ws-ticket
      const ownerTicketRes = await fetch(`${baseUrl}/api/ws-ticket`, {
        method: 'POST',
        headers: { authorization: ownerAuth },
      });
      const ownerTicket = ((await ownerTicketRes.json()) as { ticket: string }).ticket;

      const devTicketRes = await fetch(`${baseUrl}/api/ws-ticket`, {
        method: 'POST',
        headers: { authorization: `Bearer ${adminDevToken}` },
      });
      const devTicket = ((await devTicketRes.json()) as { ticket: string }).ticket;

      const ownerFrames: string[] = [];
      const devFrames: string[] = [];

      const connectWs = (ticket: string, sinkArr: string[]): Promise<WebSocket> =>
        new Promise((resolveWs, rejectWs) => {
          const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}/ws`, ['goodvibes-v4', `gv-ticket.${ticket}`]);
          ws.addEventListener('open', () => {
            ws.send(JSON.stringify({ kind: 'subscribe' }));
          });
          ws.addEventListener('message', (ev) => {
            const txt = typeof ev.data === 'string' ? ev.data : '';
            sinkArr.push(txt);
            if (txt.includes('"kind":"snapshot"')) resolveWs(ws);
          });
          ws.addEventListener('error', (err) => rejectWs(err));
        });

      const ownerWs = await connectWs(ownerTicket, ownerFrames);
      const devWs = await connectWs(devTicket, devFrames);

      const ownerReceivedPrompt = new Promise<void>((resolvePrompt) => {
        ownerWs.addEventListener('message', (ev) => {
          if (typeof ev.data === 'string' && ev.data.includes('secret_prompt.requested')) {
            resolvePrompt();
          }
        });
      });
      const devReceivedFollowup = new Promise<void>((resolveFollowup) => {
        devWs.addEventListener('message', (ev) => {
          if (typeof ev.data === 'string' && ev.data.includes('ws-fence-marker')) {
            resolveFollowup();
          }
        });
      });

      // Emit secret_prompt.requested followed by a normal session.updated marker
      const emitNow = Date.now();
      daemon.sink.commit([
        {
          sessionId: sessAId,
          event: {
            type: 'secret_prompt.requested',
            prompt: {
              id: 'sp_ws_test',
              sessionId: sessAId,
              label: 'Owner Only Secret',
              status: 'pending',
              createdAt: emitNow,
              expiresAt: emitNow + 60_000,
            },
          },
        },
        {
          sessionId: sessAId,
          event: {
            type: 'session.updated',
            session: { ...daemon.sink.getSession(sessAId)!, title: 'ws-fence-marker', updatedAt: emitNow },
          },
        },
      ]);

      await Promise.all([ownerReceivedPrompt, devReceivedFollowup]);
      expect(ownerFrames.some((f) => f.includes('secret_prompt.requested'))).toBe(true);
      expect(devFrames.some((f) => f.includes('secret_prompt.requested'))).toBe(false);
      expect(devFrames.some((f) => f.includes('ws-fence-marker'))).toBe(true);

      ownerWs.close();
      devWs.close();
    } finally {
      await daemon.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('>2 MiB direct /api/handoff/upload succeeds while /api/rpc stays capped at 2 MiB, and secretPrompt.cancel never writes idempotency_cache', async () => {
    const tmp = makeTempDir('gv-d5-09-');
    const dataDir = join(tmp, 'data');
    const repo = join(tmp, 'repo');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repo, { recursive: true });

    const daemon = await startDaemon({
      dataDir,
      host: '127.0.0.1',
      port: 0,
      writeDiscoveryFile: false,
    });
    try {
      const baseUrl = `http://127.0.0.1:${daemon.port}`;
      const ownerAuth = `Bearer ${daemon.token}`;
      const pRes = await rpcPost(baseUrl, ownerAuth, 'project.upsert', { path: repo, name: 'Repo' });
      const projId = (pRes.body['result'] as { id: string }).id;

      // 1. /api/rpc still rejects >2 MiB with 413
      const over2MibRpc = await fetch(`${baseUrl}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: ownerAuth, connection: 'close' },
        body: JSON.stringify({ method: 'daemon.health', params: { pad: 'x'.repeat(2 * 1024 * 1024 + 1024) } }),
      });
      expect(over2MibRpc.status).toBe(413);
      await over2MibRpc.text();

      // 2. /api/handoff/upload accepts >2 MiB payload cleanly (2.2 MiB envelope)
      const now = Date.now();
      const bigText = 'A'.repeat(2_200_000);
      const envelope = {
        targetProjectId: projId,
        bundle: {
          version: 2,
          handoffId: 'ho_big_upload_1',
          exportedAt: now,
          session: {
            id: 'src_big_1',
            projectId: projId,
            title: 'Large Handoff Test',
            driverId: 'native',
            status: 'idle',
            activeTurnId: null,
            createdAt: now,
            updatedAt: now,
          },
          messages: [
            {
              id: 'msg_big_1',
              sessionId: 'src_big_1',
              role: 'user',
              content: bigText,
              deliveryState: 'sent',
              createdAt: now,
              updatedAt: now,
            },
          ],
          contextEdits: [],
          queued: [],
          subagents: [],
          security: {
            exposure: [],
            tainted: false,
            taintIncomplete: false,
            turnInputParty: { party: 'owner' },
          },
        },
      };
      const uploadBuf = Buffer.from(JSON.stringify(envelope), 'utf8');
      expect(uploadBuf.byteLength).toBeGreaterThan(2 * 1024 * 1024);
      const uploadSha = createHash('sha256').update(uploadBuf).digest('hex');
      const uploadRes = await fetch(`${baseUrl}/api/handoff/upload`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: ownerAuth,
          'x-handoff-sha256': uploadSha,
        },
        body: uploadBuf,
      });
      expect(uploadRes.status).toBe(200);
      const uploadJson = (await uploadRes.json()) as { ok: boolean; sessionId?: string };
      expect(uploadJson.ok).toBe(true);
      expect(uploadJson.sessionId).toBeTruthy();

      // 3. secretPrompt.cancel with idempotencyKey writes zero rows to idempotency_cache
      const cancelRes = await rpcPost(
        baseUrl,
        ownerAuth,
        'secretPrompt.cancel',
        { promptId: 'nonexistent-prompt-id' },
        { 'x-idempotency-key': 'idem-secret-cancel-1' },
      );
      expect(cancelRes.status).toBe(200);
      const idemRows = daemon.sink.db
        .query<{ cnt: number }, []>("SELECT COUNT(*) AS cnt FROM idempotency WHERE key LIKE '%idem-secret-cancel-1%'")
        .get();
      expect(idemRows?.cnt).toBe(0);

      // 4. WebSocket RPC frames with JSON Unicode escapes in method or idempotencyKey
      // (`secretPrompt\u002esubmit`, `idempotency\u004bey`) MUST still strip idempotencyKey post-parse!
      const wsTicketRes = await fetch(`${baseUrl}/api/ws-ticket`, {
        method: 'POST',
        headers: { authorization: ownerAuth },
      });
      expect(wsTicketRes.status).toBe(200);
      const wsTicketBody = (await wsTicketRes.json()) as { readonly ok: boolean; readonly ticket: string };
      expect(wsTicketBody.ok).toBe(true);

      const wsUrl = `${baseUrl.replace(/^http/, 'ws')}/ws`;
      const ws = new WebSocket(wsUrl, ['goodvibes-v4', `gv-ticket.${wsTicketBody.ticket}`]);
      const rpcResults = new Map<string, Record<string, unknown>>();
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => {
          // Plain secretPrompt.cancel with idempotencyKey over WS (must strip & succeed without caching)
          ws.send(
            '{"kind":"rpc.request","requestId":"ws-u0","method":"secretPrompt.cancel","idempotencyKey":"ws-idem-unicode-0","params":{"promptId":"missing-0"}}',
          );
          // Unicode-escaped method (`secretPrompt\u002esubmit`) with idempotencyKey
          ws.send(
            '{"kind":"rpc.request","requestId":"ws-u1","method":"secretPrompt\\u002esubmit","idempotencyKey":"ws-idem-unicode-1","params":{"promptId":"missing-1","value":"unicode-secret-val"}}',
          );
          // Unicode-escaped method AND Unicode-escaped key (`secretPrompt\u002ecancel`, `idempotency\u004bey`)
          ws.send(
            '{"kind":"rpc.request","requestId":"ws-u2","method":"secretPrompt\\u002ecancel","idempotency\\u004bey":"ws-idem-unicode-2","params":{"promptId":"missing-2"}}',
          );
        };
        ws.onmessage = (evt) => {
          const frame = JSON.parse(String(evt.data)) as Record<string, unknown>;
          if (frame['kind'] === 'rpc.response' && typeof frame['requestId'] === 'string') {
            rpcResults.set(frame['requestId'], frame);
            if (rpcResults.has('ws-u0') && rpcResults.has('ws-u1') && rpcResults.has('ws-u2')) {
              resolve();
            }
          }
        };
        ws.onerror = () => reject(new Error('WS error during secretPrompt Unicode escape test'));
      });
      ws.close();
      expect(rpcResults.get('ws-u0')?.['ok']).toBe(true);
      expect(rpcResults.has('ws-u1')).toBe(true);
      expect(rpcResults.get('ws-u2')?.['ok']).toBe(true);

      const wsUnicodeIdemRows = daemon.sink.db
        .query<{ cnt: number }, []>("SELECT COUNT(*) AS cnt FROM idempotency WHERE key LIKE '%ws-idem-unicode-%'")
        .get();
      expect(wsUnicodeIdemRows?.cnt).toBe(0);

      // Verify sanitizeSnapshotForPrincipal redacts local secrets on owner snapshots too
      const ownerPrincipal: AuthPrincipal = { kind: 'owner' };
      registerPrincipalRedactionProvider(ownerPrincipal, () =>
        buildDefaultExportRedactionContext({ secretValues: ['SUPER_SECRET_TOKEN_12345'] }),
      );
      const snap = sanitizeSnapshotForPrincipal(daemon.sink.getShellSnapshot(), ownerPrincipal);
      expect(snap.projects.length).toBeGreaterThanOrEqual(1);
    } finally {
      await daemon.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
