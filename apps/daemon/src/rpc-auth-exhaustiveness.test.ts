import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import {
  buildUstarTar,
  installVerifiedBundle,
  PluginTrustStore,
  unpackBundleArchive,
} from '@goodvibes/tools-core';
import {
  authorizePrincipalRpc,
  authorizePrincipalSessionScope,
  type AuthPrincipal,
} from './auth-principals.ts';
import { resolveRpcAuthPolicy, RPC_AUTH_POLICY_MAP } from './rpc-auth-policy.ts';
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

interface RpcResponse<T = unknown> {
  readonly status: number;
  readonly ok: boolean;
  readonly code?: string | undefined;
  readonly result?: T | undefined;
  readonly message?: string | undefined;
}

async function callRpc<T = unknown>(
  baseUrl: string,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<RpcResponse<T>> {
  const resp = await fetch(`${baseUrl}/api/rpc`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Origin: baseUrl,
    },
    body: JSON.stringify({ method, params }),
  });
  const body = (await resp.json()) as {
    readonly ok: boolean;
    readonly code?: string | undefined;
    readonly result?: T | undefined;
    readonly message?: string | undefined;
  };
  return { status: resp.status, ...body };
}

function installPanelAndGatewayPlugin(dataDir: string, id: string, titleWithHostPath: string): void {
  const ecosystemDir = join(dataDir, 'ecosystem');
  const code = `
exports.activate = function(api) {
  api.registerPanel({
    id: 'metrics',
    title: ${JSON.stringify(titleWithHostPath)},
    render: function() { return 'metrics-body-ok'; },
    onAction: function(actionId) { return { message: 'ran:' + actionId }; },
  });
  api.registerCommand('diag', 'Admin diagnostics command', function() { return 'diag-ok'; });
  api.registerGatewayMethod(
    {
      id: 'authPing',
      method: '${id}.authPing',
      transport: ['http', 'ws', 'internal'],
      access: 'authenticated',
    },
    function() { return { pong: 'authenticated' }; },
  );
  api.registerGatewayMethod(
    {
      id: 'adminPing',
      method: '${id}.adminPing',
      transport: ['http', 'ws', 'internal'],
      access: 'operator',
    },
    function() { return { pong: 'operator' }; },
  );
};
`;
  const entries = [
    {
      path: 'goodvibes-bundle.json',
      content: JSON.stringify({
        schemaVersion: 1,
        id,
        name: `Test ${id}`,
        version: '1.0.0',
        description: `Test bundle ${id}`,
        kind: 'plugin',
        author: 'test-suite',
        entry: 'index.js',
        capabilities: {
          runtime: ['register.panel', 'register.command', 'register.gateway'],
          tools: [],
          hooks: [],
          configDomains: [],
          channels: [],
        },
      }),
    },
    { path: 'index.js', content: code },
  ];
  const tar = buildUstarTar(entries);
  const sha = createHash('sha256').update(tar).digest('hex');
  const unpacked = unpackBundleArchive(tar);
  const receipt = installVerifiedBundle({
    unpacked,
    source: { kind: 'file', location: `/tmp/${id}.tar`, sha256: sha },
    sha256: sha,
    ecosystemDir,
    trustTier: 'untrusted',
  });
  const trustStore = new PluginTrustStore(join(dataDir, 'plugin-trust.json'));
  trustStore.setTrust(id, 'limited', {
    pluginDir: receipt.installDir,
    mainFile: 'index.js',
  });
  trustStore.setTrust(`plugin:${id}`, 'trusted', {
    kind: 'plugin',
    pluginDir: receipt.installDir,
    grantedBy: 'operator',
    codeVerified: true,
  });
}

describe('Exhaustive RPC Auth Policy Map & Fail-Closed authorizePrincipalRpc', () => {
  test('fails closed on unclassified RPCs and prototype keys for paired devices, admin devices, peers, and session-scoped principals', () => {
    const readDevice: AuthPrincipal = { kind: 'device', deviceId: 'dev-read', scopes: ['session:read'] };
    const wildcardDevice: AuthPrincipal = { kind: 'device', deviceId: 'dev-star', scopes: ['*'] };
    const adminDevice: AuthPrincipal = { kind: 'device', deviceId: 'dev-admin', scopes: ['admin'] };
    const peerDevice: AuthPrincipal = {
      kind: 'device',
      deviceId: 'peer-1',
      scopes: ['session:read', 'session:write'],
      peerCeiling: 'ask',
    };
    const scopedOwner: AuthPrincipal = { kind: 'owner', sessionId: 'sess-1' };

    for (const method of ['unclassified.custom.rpc', 'toString', 'constructor', '__proto__']) {
      expect(resolveRpcAuthPolicy(method)).toBeUndefined();
      for (const principal of [readDevice, wildcardDevice, adminDevice, peerDevice, scopedOwner]) {
        const decision = authorizePrincipalRpc(principal, method);
        expect(decision.ok).toBe(false);
        if (!decision.ok) {
          expect(decision.code).toBe('FORBIDDEN_UNCLASSIFIED_RPC');
        }
      }
    }
  });

  test('enforces inline authPolicy precedence, owner-only, peerAllowed, sessionScoped, wildcard bounds, and passkey offer bootstrap', () => {
    const adminDevice: AuthPrincipal = { kind: 'device', deviceId: 'dev-admin', scopes: ['admin'] };
    const wildcardDevice: AuthPrincipal = { kind: 'device', deviceId: 'dev-star', scopes: ['*'] };
    const readDevice: AuthPrincipal = { kind: 'device', deviceId: 'dev-read', scopes: ['session:read'] };
    const peerDevice: AuthPrincipal = {
      kind: 'device',
      deviceId: 'peer-1',
      scopes: ['session:read', 'session:write'],
      peerCeiling: 'ask',
    };
    const continuationDevice: AuthPrincipal = {
      kind: 'device',
      deviceId: 'dev-cont',
      scopes: ['session:read', 'session:write'],
      sessionId: 'sess-1',
    };

    // Inline owner-only policy blocks even admin-scoped paired devices while allowing unscoped owner
    const ownerOnlyReg = { authPolicy: { access: 'owner-only' as const, peerAllowed: false, sessionScoped: 'forbidden' as const } };
    expect(resolveRpcAuthPolicy('custom.ownerOnly', ownerOnlyReg)?.access).toBe('owner-only');
    expect(authorizePrincipalRpc({ kind: 'owner' }, 'custom.ownerOnly', ownerOnlyReg)).toEqual({ ok: true });
    const adminBlocked = authorizePrincipalRpc(adminDevice, 'custom.ownerOnly', ownerOnlyReg);
    expect(adminBlocked.ok).toBe(false);
    if (!adminBlocked.ok) expect(adminBlocked.code).toBe('FORBIDDEN_OWNER_ONLY');

    // Wildcard '*' satisfies session:read & session:write ONLY — never exec, network, or admin
    expect(authorizePrincipalRpc(wildcardDevice, 'plugins.listPanels')).toEqual({ ok: true });
    expect(authorizePrincipalRpc(wildcardDevice, 'plugins.invokePanelAction')).toEqual({ ok: true });
    const execDenied = authorizePrincipalRpc(wildcardDevice, 'pty.create');
    expect(execDenied.ok).toBe(false);
    if (!execDenied.ok) expect(execDenied.code).toBe('FORBIDDEN_MISSING_SCOPE');
    const netDenied = authorizePrincipalRpc(wildcardDevice, 'providers.discoverModels');
    expect(netDenied.ok).toBe(false);
    if (!netDenied.ok) expect(netDenied.code).toBe('FORBIDDEN_MISSING_SCOPE');
    const adminDenied = authorizePrincipalRpc(wildcardDevice, 'plugins.list');
    expect(adminDenied.ok).toBe(false);
    if (!adminDenied.ok) expect(adminDenied.code).toBe('FORBIDDEN_ADMIN_REQUIRED');

    // Peer & session-scoped enforcement for plugins.listPanels
    const peerDenied = authorizePrincipalRpc(peerDevice, 'plugins.listPanels');
    expect(peerDenied.ok).toBe(false);
    if (!peerDenied.ok) expect(peerDenied.code).toBe('FORBIDDEN_PEER_DENIED');

    const contDenied = authorizePrincipalRpc(continuationDevice, 'plugins.listPanels');
    expect(contDenied.ok).toBe(false);
    if (!contDenied.ok) expect(contDenied.code).toBe('FORBIDDEN_SESSION_SCOPED');

    // Session-scoped continuation device CAN call session-required & session-filtered RPCs
    expect(authorizePrincipalRpc(continuationDevice, 'session.detail')).toEqual({ ok: true });
    expect(authorizePrincipalRpc(continuationDevice, 'shell.snapshot')).toEqual({ ok: true });

    // Every `sessionScoped: 'required'` method in RPC_AUTH_POLICY_MAP must be accepted by
    // authorizePrincipalSessionScope for its own sessionId and rejected for a foreign sessionId
    const scopedOwner: AuthPrincipal = { kind: 'owner', sessionId: 'sess-1' };
    const scopeLookup = {
      resolveFleetNodeSessionId: (nodeId: string) => (nodeId === 'node-1' ? 'sess-1' : 'sess-other'),
      hasFleetNode: () => true,
      resolveApprovalSessionId: (approvalId: string) => (approvalId === 'app-1' ? 'sess-1' : 'sess-other'),
      resolveSessionProjectId: (sid: string) => (sid === 'sess-1' ? 'proj-1' : 'proj-other'),
      resolveSessionCwd: (sid: string) => (sid === 'sess-1' ? '/repo-1' : '/repo-other'),
      hasSessionCheckpoint: (sid: string, cid: string, sha: string) => sid === 'sess-1' && cid === 'cp-1' && sha === 'a'.repeat(40),
    };
    const requiredMethods = Object.entries(RPC_AUTH_POLICY_MAP)
      .filter(([, pol]) => pol.sessionScoped === 'required')
      .map(([m]) => m);
    expect(requiredMethods).toContain('session.signal');
    expect(requiredMethods).toContain('session.tree');
    expect(requiredMethods).toContain('session.branch.switch');
    expect(requiredMethods).toContain('session.branch.summarize');
    expect(requiredMethods).toContain('mcp.apps.updateModelContext');
    for (const method of requiredMethods) {
      const ownParams =
        method === 'approval.resolve'
          ? { approvalId: 'app-1', sessionId: 'sess-1' }
          : method === 'fleet.register'
            ? { sessionId: 'sess-1' }
            : method.startsWith('fleet.')
              ? { nodeId: 'node-1' }
              : method === 'git.checkpoint.create'
                ? { sessionId: 'sess-1', cwd: '/repo-1' }
                : method === 'git.checkpoint.restore'
                  ? { sessionId: 'sess-1', cwd: '/repo-1', checkpoint: { id: 'cp-1', sessionId: 'sess-1', commitSha: 'a'.repeat(40) } }
                  : { sessionId: 'sess-1' };
      const foreignParams =
        method === 'approval.resolve'
          ? { approvalId: 'app-other', sessionId: 'sess-other' }
          : method === 'fleet.register'
            ? { sessionId: 'sess-other' }
            : method.startsWith('fleet.')
              ? { nodeId: 'node-other' }
              : method === 'git.checkpoint.create'
                ? { sessionId: 'sess-other', cwd: '/repo-other' }
                : method === 'git.checkpoint.restore'
                  ? { sessionId: 'sess-other', cwd: '/repo-other', checkpoint: { id: 'cp-other', sessionId: 'sess-other', commitSha: 'b'.repeat(40) } }
                  : { sessionId: 'sess-other' };
      expect(authorizePrincipalSessionScope(scopedOwner, method, ownParams, scopeLookup)).toBeNull();
      expect(authorizePrincipalSessionScope(scopedOwner, method, foreignParams, scopeLookup)).not.toBeNull();
    }

    // Verify hardened network / owner-only policy classifications
    for (const netRpc of [
      'azdo.prs.list',
      'azdo.prs.create',
      'azdo.workItems.list',
      'bitbucket.prs.list',
      'bitbucket.prs.create',
      'bitbucket.issues.list',
    ]) {
      expect(RPC_AUTH_POLICY_MAP[netRpc]?.requiredScopes).toEqual(['network']);
      expect(RPC_AUTH_POLICY_MAP[netRpc]?.stepUp).toBe('relay');
    }
    for (const ownerOnlyRpc of [
      'skills.promoteProposal',
      'skills.rejectProposal',
      'remote.push.configureApns',
      'remote.push.configureFcm',
      'secretPrompt.submit',
      'secretPrompt.cancel',
      'session.setOverrides',
    ]) {
      expect(RPC_AUTH_POLICY_MAP[ownerOnlyRpc]?.access).toBe('owner-only');
    }
    expect(RPC_AUTH_POLICY_MAP['session.setOverrides']?.sessionScoped).toBe('required');

    // Passkey registration offer bootstrap allows paired device with active offer, denies without offer or for peer
    expect(authorizePrincipalRpc(readDevice, 'stepup.registration.begin', undefined, () => true)).toEqual({ ok: true });
    expect(authorizePrincipalRpc(readDevice, 'stepup.registration.begin', undefined, () => false).ok).toBe(false);
    expect(authorizePrincipalRpc(peerDevice, 'stepup.registration.begin', undefined, () => true).ok).toBe(false);

    // Policy map explicitly covers plugins.listPanels and keeps admin plugin methods strictly admin
    expect(RPC_AUTH_POLICY_MAP['plugins.listPanels']).toEqual({
      access: 'scoped',
      requiredScopes: ['session:read'],
      peerAllowed: false,
      sessionScoped: 'forbidden',
      stepUp: 'never',
    });
    for (const adminPluginRpc of [
      'plugins.status',
      'plugins.list',
      'plugins.reload',
      'plugins.unload',
      'plugins.invokeCommand',
      'plugins.sendChannelMessage',
      'plugins.respondPrompt',
    ]) {
      expect(RPC_AUTH_POLICY_MAP[adminPluginRpc]?.access).toBe('admin');
    }
  });
});

describe('plugins.listPanels scope symmetry, sanitization & gateway access', () => {
  test('enforces live daemon scope matrix for plugins.listPanels, admin plugin RPCs, peer/continuation blocks, and gateway methods', async () => {
    const dir = makeTmp('gv-p2-w8-plugins-');
    const dataDir = join(dir, 'data');
    const homePathTitle = `Host Panel ${homedir()}/private-repo/secret.env`;
    installPanelAndGatewayPlugin(dataDir, 'p2w8-demo', homePathTitle);

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      managedPolicy: null,
    });

    try {
      // Enable remote-access and peer-links so we can mint real paired, peer, and continuation tokens
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-remote-access',
        enabled: true,
      })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-peer-links',
        enabled: true,
      })).ok).toBe(true);

      // Reload plugins so the installed test bundle activates in QuickJS
      const reloadRes = await callRpc(daemon.url, daemon.token, 'plugins.reload', {});
      expect(reloadRes.ok).toBe(true);

      const mintPairedDevice = async (
        label: string,
        scopes: readonly string[],
      ): Promise<{ readonly token: string; readonly deviceId: string }> => {
        const codeRes = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
          label,
          scopes: [...scopes],
        });
        expect(codeRes.ok).toBe(true);
        const redeemRes = await callRpc<{ bearerToken: string; device: { id: string } }>(
          daemon.url,
          daemon.token,
          'remote.redeemPairingCode',
          {
            code: codeRes.result!.code,
            deviceName: label,
            principalId: `${label}-id`,
          },
        );
        expect(redeemRes.ok).toBe(true);
        return { token: redeemRes.result!.bearerToken, deviceId: redeemRes.result!.device.id };
      };

      const { token: readToken } = await mintPairedDevice('dev-read', ['session:read']);
      const { token: writeToken, deviceId: writeDeviceId } = await mintPairedDevice('dev-write', ['session:read', 'session:write']);
      const { token: adminToken } = await mintPairedDevice('dev-admin', ['admin']);

      // Mint a peer link token
      const peerRes = await callRpc<{ bearerToken: string }>(daemon.url, daemon.token, 'peers.createLink', {
        label: 'peer-demo',
        url: 'https://peer-demo.example.test',
        linkOrigin: 'peer-demo.example.test',
        requestedCeiling: 'ask',
      });
      expect(peerRes.ok).toBe(true);
      const peerToken = peerRes.result!.bearerToken;

      // Create a project + session so we can mint a session-scoped continuation token
      const projRes = await callRpc<{ id: string }>(daemon.url, daemon.token, 'project.upsert', {
        name: 'demo-proj',
        path: dir,
      });
      expect(projRes.ok).toBe(true);
      const sessRes = await callRpc<{ id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: projRes.result!.id,
        title: 'Scoped Session',
      });
      expect(sessRes.ok).toBe(true);
      const contRes = await callRpc<{ continuationToken: string }>(daemon.url, daemon.token, 'pairing.continuation.mint', {
        deviceId: writeDeviceId,
        principalId: 'dev-write-id',
        targetSurface: 'web',
        sessionId: sessRes.result!.id,
        scopes: ['session:read', 'session:write'],
      });
      expect(contRes.ok).toBe(true);
      const continuationToken = contRes.result!.continuationToken;

      // 1. Paired session:read device CAN call plugins.listPanels and receives ONLY sanitized descriptors
      const listPanelsRes = await callRpc<{
        readonly panels: ReadonlyArray<Record<string, unknown>>;
      }>(daemon.url, readToken, 'plugins.listPanels', {});
      expect(listPanelsRes.ok).toBe(true);
      expect(listPanelsRes.status).toBe(200);
      const panels = listPanelsRes.result?.panels ?? [];
      expect(panels.length).toBe(1);
      const panel = panels[0]!;
      expect(panel['pluginId']).toBe('p2w8-demo');
      expect(panel['panelId']).toBe('metrics');
      expect(panel['hasActions']).toBe(true);
      expect(typeof panel['title']).toBe('string');
      // Sanitized: host home directory path must NOT leak in panel title, and no host/VM internals returned
      expect(String(panel['title'])).not.toContain(homedir());
      expect(Object.keys(listPanelsRes.result ?? {})).toEqual(['panels']);
      expect(Object.keys(panel).sort()).toEqual(['hasActions', 'panelId', 'pluginId', 'title']);

      // 2. Paired session:read device CAN call plugins.renderPanel
      const renderRes = await callRpc<{ readonly content?: string }>(daemon.url, readToken, 'plugins.renderPanel', {
        panelId: 'p2w8-demo:metrics',
      });
      expect(renderRes.ok).toBe(true);
      expect(renderRes.result?.content).toContain('metrics-body-ok');

      // 3. Paired session:read device CANNOT call admin plugin RPCs
      for (const adminCall of [
        { method: 'plugins.status', params: {} },
        { method: 'plugins.list', params: {} },
        { method: 'plugins.reload', params: {} },
        { method: 'plugins.unload', params: { id: 'p2w8-demo' } },
        { method: 'plugins.invokeCommand', params: { name: 'diag' } },
      ]) {
        const denied = await callRpc(daemon.url, readToken, adminCall.method, adminCall.params);
        expect(denied.ok).toBe(false);
        expect(denied.status).toBe(403);
        expect(denied.message ?? '').toMatch(/lacks "admin" scope/i);
      }

      // 4. Peer link CANNOT call plugins.listPanels, plugins.renderPanel, or plugins.invokeGatewayMethod
      const peerPanels = await callRpc(daemon.url, peerToken, 'plugins.listPanels', {});
      expect(peerPanels.ok).toBe(false);
      expect(peerPanels.status).toBe(403);
      const peerRender = await callRpc(daemon.url, peerToken, 'plugins.renderPanel', { panelId: 'p2w8-demo:metrics' });
      expect(peerRender.ok).toBe(false);
      expect(peerRender.status).toBe(403);
      const peerGw = await callRpc(daemon.url, peerToken, 'plugins.invokeGatewayMethod', { method: 'p2w8-demo:authPing' });
      expect(peerGw.ok).toBe(false);
      expect(peerGw.status).toBe(403);

      // 5. Session-scoped continuation principal CANNOT call plugins.listPanels
      const contPanels = await callRpc(daemon.url, continuationToken, 'plugins.listPanels', {});
      expect(contPanels.ok).toBe(false);
      expect(contPanels.status).toBe(403);

      // 6. plugins.invokeGatewayMethod requires admin unless gateway declares access: 'authenticated' AND caller holds session:write
      const readGwAuth = await callRpc(daemon.url, readToken, 'plugins.invokeGatewayMethod', {
        method: 'p2w8-demo:authPing',
      });
      expect(readGwAuth.ok).toBe(false);
      expect(readGwAuth.status).toBe(403);

      const writeGwAuth = await callRpc<{ readonly result?: { readonly pong?: string } }>(
        daemon.url,
        writeToken,
        'plugins.invokeGatewayMethod',
        { method: 'p2w8-demo:authPing' },
      );
      expect(writeGwAuth.ok).toBe(true);
      expect(writeGwAuth.result?.result?.pong).toBe('authenticated');

      const writeGwAdmin = await callRpc(daemon.url, writeToken, 'plugins.invokeGatewayMethod', {
        method: 'p2w8-demo:adminPing',
      });
      expect(writeGwAdmin.ok).toBe(false);
      expect(writeGwAdmin.message ?? '').toMatch(/requires "operator" access/i);

      const adminGwAdmin = await callRpc<{ readonly result?: { readonly pong?: string } }>(
        daemon.url,
        adminToken,
        'plugins.invokeGatewayMethod',
        { method: 'p2w8-demo:adminPing' },
      );
      expect(adminGwAdmin.ok).toBe(true);
      expect(adminGwAdmin.result?.result?.pong).toBe('operator');
    } finally {
      await daemon.stop();
    }
  });
});
