import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import {
  buildUstarTar,
  computeEd25519SpkiFingerprint,
  installVerifiedBundle,
  PluginTrustStore,
  signMarketplaceIndexV2,
  signPluginManifest,
  unpackBundleArchive,
} from '@goodvibes/tools-core';
import { PLUGIN_PANEL_HTML_SANDBOX_CSP } from './http/preview-proxy.ts';
import { requestPrincipalStorage, type AuthPrincipal } from './auth-principals.ts';
import { RPC_AUTH_POLICY_MAP } from './rpc-auth-policy.ts';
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

interface LiveWsClient {
  readonly ws: WebSocket;
  readonly events: Array<Record<string, unknown>>;
  waitForPluginChanged(predicate: (ev: Record<string, unknown>) => boolean): Promise<Record<string, unknown>>;
  ping(): Promise<void>;
  close(): void;
}

async function connectWsClient(baseUrl: string, wsUrl: string, token: string): Promise<LiveWsClient> {
  const ticketResp = await fetch(`${baseUrl}/api/ws-ticket`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });
  expect(ticketResp.status).toBe(200);
  const ticketBody = (await ticketResp.json()) as { readonly ok: boolean; readonly ticket: string };
  expect(ticketBody.ok).toBe(true);

  const events: Array<Record<string, unknown>> = [];
  const waiters: Array<{
    readonly predicate: (ev: Record<string, unknown>) => boolean;
    readonly resolve: (ev: Record<string, unknown>) => void;
  }> = [];
  const pongWaiters = new Map<number, () => void>();
  let pingSeq = 0;

  const ws = new WebSocket(wsUrl, ['goodvibes-v4', `gv-ticket.${ticketBody.ticket}`]);

  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => {
      ws.send(JSON.stringify({ kind: 'subscribe', sinceSeq: 0 }));
    };
    ws.onmessage = (msg) => {
      const frame = JSON.parse(String(msg.data)) as Record<string, unknown>;
      if (frame['kind'] === 'snapshot') {
        resolve();
        return;
      }
      if (frame['kind'] === 'pong' && typeof frame['ts'] === 'number') {
        const done = pongWaiters.get(frame['ts']);
        if (done) {
          pongWaiters.delete(frame['ts']);
          done();
        }
        return;
      }
      if (frame['kind'] === 'event') {
        const envelope = frame['envelope'] && typeof frame['envelope'] === 'object'
          ? (frame['envelope'] as Record<string, unknown>)
          : frame['event'] && typeof frame['event'] === 'object'
            ? (frame['event'] as Record<string, unknown>)
            : undefined;
        if (envelope) {
          const inner = envelope['event'] && typeof envelope['event'] === 'object'
            ? (envelope['event'] as Record<string, unknown>)
            : envelope;
          events.push(inner);
          for (let i = waiters.length - 1; i >= 0; i -= 1) {
            const w = waiters[i]!;
            if (w.predicate(inner)) {
              waiters.splice(i, 1);
              w.resolve(inner);
            }
          }
        }
      }
    };
    ws.onerror = () => reject(new Error('WebSocket failed to connect'));
  });

  return {
    ws,
    events,
    waitForPluginChanged(predicate) {
      const existing = events.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise<Record<string, unknown>>((resolve) => {
        waiters.push({ predicate, resolve });
      });
    },
    ping() {
      pingSeq += 1;
      const ts = pingSeq;
      return new Promise<void>((resolve) => {
        pongWaiters.set(ts, resolve);
        ws.send(JSON.stringify({ kind: 'ping', ts }));
      });
    },
    close() {
      try { ws.close(); } catch { /* ignore */ }
    },
  };
}

function buildSignedPluginTar(opts: {
  readonly workDir: string;
  readonly id: string;
  readonly version?: string;
  readonly code: string;
  readonly runtimeCapabilities?: readonly string[];
  readonly privateKeyPem?: string;
}): { readonly tarPath: string; readonly sha256: string; readonly tarBytes: Uint8Array } {
  const version = opts.version ?? '1.0.0';
  const runtimeCaps = opts.runtimeCapabilities ?? ['register.panel'];
  const stageDir = join(opts.workDir, `src-${opts.id}`);
  mkdirSync(stageDir, { recursive: true });

  const bundleManifest = {
    schemaVersion: 1,
    id: opts.id,
    name: `Plugin ${opts.id}`,
    version,
    description: `Integration test plugin ${opts.id}`,
    kind: 'plugin',
    author: 'test-author',
    entry: 'index.js',
    capabilities: {
      runtime: [...runtimeCaps],
      tools: [],
      hooks: [],
      configDomains: [],
      channels: [],
    },
  };
  const pluginManifest = {
    name: opts.id,
    version,
    description: `Integration test plugin ${opts.id}`,
    main: 'index.js',
    capabilities: [...runtimeCaps],
  };

  writeFileSync(join(stageDir, 'goodvibes-bundle.json'), `${JSON.stringify(bundleManifest, null, 2)}\n`, 'utf8');
  writeFileSync(join(stageDir, 'manifest.json'), `${JSON.stringify(pluginManifest, null, 2)}\n`, 'utf8');
  writeFileSync(join(stageDir, 'index.js'), opts.code, 'utf8');

  if (opts.privateKeyPem) {
    signPluginManifest(stageDir, opts.privateKeyPem);
  }

  const tarBytes = buildUstarTar([
    { path: 'goodvibes-bundle.json', content: readFileSync(join(stageDir, 'goodvibes-bundle.json')) },
    { path: 'manifest.json', content: readFileSync(join(stageDir, 'manifest.json')) },
    { path: 'index.js', content: readFileSync(join(stageDir, 'index.js')) },
  ]);
  const sha256 = createHash('sha256').update(tarBytes).digest('hex');
  const tarPath = join(opts.workDir, `${opts.id}.tar`);
  writeFileSync(tarPath, tarBytes);
  return { tarPath, sha256, tarBytes };
}

describe('Daemon plugin lifecycle RPCs, v2 catalog, trust, plugin.changed, and opaque-origin panel HTML', () => {
  test('exercises all 8 admin RPCs, v2 Ed25519 catalog/manifest verification, trust escalation rules, plugin.changed WS broadcasts, and sandboxed panel-html route', async () => {
    const workDir = makeTmp('gv-p3-w5-lifecycle-');
    const dataDir = join(workDir, 'data');

    const publisherKeys = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const authorKeys = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const wrongKeys = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    const publisherFp = computeEd25519SpkiFingerprint(publisherKeys.publicKey);
    const authorSpkiFp = computeEd25519SpkiFingerprint(authorKeys.publicKey);
    const homeMarker = `${homedir()}/secret-plugin-workspace`;

    const richCode = `
exports.activate = function(api) {
  api.registerPanel({
    id: 'dashboard',
    title: 'Rich Dashboard',
    slot: 'page',
    description: 'Overview panel for ${homeMarker}',
    render: function() {
      return {
        title: 'Rich Dashboard',
        text: 'Live plugin metrics',
        metrics: [
          { label: 'Latency', value: '12ms', tone: 'good' },
          { label: 'Errors', value: '0', tone: 'default' }
        ],
        table: {
          columns: ['Node', 'Status'],
          rows: [['alpha', 'ok'], ['beta', 'ok']]
        },
        markdown: '## Status\\nAll systems nominal.',
        progress: [{ label: 'Sync', value: 75, max: 100 }],
        form: {
          actionId: 'save-cfg',
          submitLabel: 'Save',
          fields: [
            { name: 'env', label: 'Env', kind: 'select', options: ['dev', 'prod'], defaultValue: 'dev' },
            { name: 'enabled', label: 'Enabled', kind: 'toggle', defaultValue: true }
          ]
        },
        tabs: [
          { id: 'overview', label: 'Overview', active: true },
          { id: 'logs', label: 'Logs' }
        ],
        sections: [{ heading: 'Summary', body: 'Healthy' }],
        actions: [{ id: 'refresh', label: 'Refresh', style: 'primary' }],
        uiHtml: '<section id="sandbox-root"><h1>Sandboxed Widget ${homeMarker}</h1></section>'
      };
    },
    onAction: function(actionId) {
      return { ok: true, message: 'handled:' + actionId };
    }
  });

  api.registerPanel({
    id: 'plain',
    title: 'Plain Panel',
    render: function() {
      return { title: 'Plain Panel', text: 'No HTML here' };
    }
  });
};
`;

    const signedBundle = buildSignedPluginTar({
      workDir,
      id: 'rich-demo',
      code: richCode,
      runtimeCapabilities: ['register.panel'],
      privateKeyPem: authorKeys.privateKey,
    });

    const unsignedBundle = buildSignedPluginTar({
      workDir,
      id: 'unsigned-demo',
      code: `exports.activate = function(api) { api.registerPanel({ id: 'u', title: 'Unsigned', render: function() { return 'ok'; } }); };`,
      runtimeCapabilities: ['register.panel'],
    });

    const futureIso = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const pastStartIso = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const pastExpireIso = new Date(Date.now() - 60 * 60 * 1000).toISOString();

    const v2Catalog = signMarketplaceIndexV2({
      catalogId: 'official-v4',
      sequence: 2,
      expiresAt: futureIso,
      privateKeyPem: publisherKeys.privateKey,
      bundles: [
        {
          id: 'rich-demo',
          name: 'Plugin rich-demo',
          version: '1.0.0',
          kind: 'plugin',
          description: 'Signed rich widget demo plugin',
          source: { kind: 'file', location: signedBundle.tarPath, sha256: signedBundle.sha256 },
          manifestPubkeyFingerprint: authorSpkiFp,
          capabilities: {
            runtime: ['register.panel'],
            toolCount: 0,
            hookCount: 0,
            configDomainCount: 0,
            channelCount: 0,
            highRisk: false,
          },
        },
      ],
    });
    const catalogPath = join(workDir, 'catalog-v2.json');
    writeFileSync(catalogPath, `${JSON.stringify(v2Catalog, null, 2)}\n`, 'utf8');

    const olderV2Catalog = signMarketplaceIndexV2({
      catalogId: 'official-v4',
      sequence: 1,
      expiresAt: futureIso,
      privateKeyPem: publisherKeys.privateKey,
      bundles: v2Catalog.bundles,
    });

    const expiredV2Catalog = signMarketplaceIndexV2({
      catalogId: 'expired-v4',
      sequence: 1,
      publishedAt: pastStartIso,
      expiresAt: pastExpireIso,
      privateKeyPem: publisherKeys.privateKey,
      bundles: v2Catalog.bundles,
    });

    // Verify auth policy map covers all 8 admin RPCs with strict admin/no-peer/no-session/relay-stepup
    for (const method of [
      'plugins.bundles.list',
      'plugins.catalog.browse',
      'plugins.bundles.install',
      'plugins.bundles.uninstall',
      'plugins.trust.list',
      'plugins.trust.set',
      'plugins.trust.revoke',
      'plugins.verify',
    ]) {
      expect(RPC_AUTH_POLICY_MAP[method]).toEqual({
        access: 'admin',
        peerAllowed: false,
        sessionScoped: 'forbidden',
        stepUp: 'relay',
      });
    }

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      managedPolicy: null,
    });

    const wsClients: LiveWsClient[] = [];
    try {
      // Enable remote-access & peer-links to mint scoped devices, peer links, and continuation tokens
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-peer-links', enabled: true })).ok).toBe(true);

      const mintDevice = async (label: string, scopes: readonly string[]): Promise<{ readonly token: string; readonly deviceId: string }> => {
        const codeRes = await callRpc<{ readonly code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
          label,
          scopes: [...scopes],
        });
        expect(codeRes.ok).toBe(true);
        const redeemRes = await callRpc<{ readonly bearerToken: string; readonly device: { readonly id: string } }>(
          daemon.url,
          daemon.token,
          'remote.redeemPairingCode',
          { code: codeRes.result!.code, deviceName: label, principalId: `${label}-principal` },
        );
        expect(redeemRes.ok).toBe(true);
        return { token: redeemRes.result!.bearerToken, deviceId: redeemRes.result!.device.id };
      };

      const { token: readToken, deviceId: readDeviceId } = await mintDevice('dev-read', ['session:read']);
      const { token: execOnlyToken } = await mintDevice('dev-exec-only', ['exec']);
      const peerRes = await callRpc<{ readonly bearerToken: string }>(daemon.url, daemon.token, 'peers.createLink', {
        label: 'peer-a',
        url: 'https://peer-a.example.test',
        linkOrigin: 'peer-a.example.test',
        requestedCeiling: 'ask',
      });
      expect(peerRes.ok).toBe(true);
      const peerToken = peerRes.result!.bearerToken;

      const projRes = await callRpc<{ readonly id: string }>(daemon.url, daemon.token, 'project.upsert', {
        name: 'demo-p3',
        path: workDir,
      });
      expect(projRes.ok).toBe(true);
      const sessRes = await callRpc<{ readonly id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: projRes.result!.id,
        title: 'Cont Session',
      });
      expect(sessRes.ok).toBe(true);
      const contRes = await callRpc<{ readonly continuationToken: string }>(daemon.url, daemon.token, 'pairing.continuation.mint', {
        deviceId: readDeviceId,
        principalId: 'dev-read-principal',
        targetSurface: 'web',
        sessionId: sessRes.result!.id,
        scopes: ['session:read'],
      });
      expect(contRes.ok).toBe(true);
      const continuationToken = contRes.result!.continuationToken;

      // Non-admin devices cannot invoke ANY of the 8 new admin RPCs
      for (const method of [
        'plugins.bundles.list',
        'plugins.catalog.browse',
        'plugins.bundles.install',
        'plugins.bundles.uninstall',
        'plugins.trust.list',
        'plugins.trust.set',
        'plugins.trust.revoke',
        'plugins.verify',
      ]) {
        const denied = await callRpc(daemon.url, readToken, method, {});
        expect(denied.ok).toBe(false);
        expect(denied.status).toBe(403);
      }

      // Connect owner, scoped-read device, and peer WebSocket clients for plugin.changed broadcast proof
      const ownerWs = await connectWsClient(daemon.url, daemon.wsUrl, daemon.token);
      const deviceWs = await connectWsClient(daemon.url, daemon.wsUrl, readToken);
      const peerWs = await connectWsClient(daemon.url, daemon.wsUrl, peerToken);
      wsClients.push(ownerWs, deviceWs, peerWs);

      // 1. plugins.catalog.browse: SSRF-pinned HTTPS enforcement + v2 Ed25519 verification
      const ssrfLoopback = await callRpc(daemon.url, daemon.token, 'plugins.catalog.browse', {
        url: `${daemon.url}/health`,
      });
      expect(ssrfLoopback.ok).toBe(false);
      const ssrfHttp = await callRpc(daemon.url, daemon.token, 'plugins.catalog.browse', {
        url: 'http://example.com/catalog.json',
      });
      expect(ssrfHttp.ok).toBe(false);

      const browseOk = await callRpc<{
        readonly version: number;
        readonly signed: boolean;
        readonly catalogId: string;
        readonly sequence: number;
        readonly publisherKeyFingerprint: string;
        readonly bundles: ReadonlyArray<{ readonly id: string; readonly allowedByPolicy: boolean }>;
      }>(daemon.url, daemon.token, 'plugins.catalog.browse', {
        path: catalogPath,
        requireSigned: true,
        trustedPublisherFingerprints: [publisherFp],
      });
      expect(browseOk.ok).toBe(true);
      expect(browseOk.result?.version).toBe(2);
      expect(browseOk.result?.signed).toBe(true);
      expect(browseOk.result?.catalogId).toBe('official-v4');
      expect(browseOk.result?.sequence).toBe(2);
      expect(browseOk.result?.publisherKeyFingerprint).toBe(publisherFp);
      expect(browseOk.result?.bundles[0]?.id).toBe('rich-demo');
      expect(browseOk.result?.bundles[0]?.allowedByPolicy).toBe(true);

      // Tampered v2 catalog fails Ed25519 verification
      const tamperedCatalog = {
        ...v2Catalog,
        bundles: [{ ...v2Catalog.bundles[0]!, description: 'Tampered description' }],
      };
      const browseTampered = await callRpc(daemon.url, daemon.token, 'plugins.catalog.browse', {
        rawIndex: tamperedCatalog,
        requireSigned: true,
      });
      expect(browseTampered.ok).toBe(false);
      expect(browseTampered.message ?? '').toMatch(/signature|verification/i);

      // Untrusted publisher key fingerprint rejected
      const wrongPublisherFp = computeEd25519SpkiFingerprint(wrongKeys.publicKey);
      const browseUntrustedPub = await callRpc(daemon.url, daemon.token, 'plugins.catalog.browse', {
        path: catalogPath,
        requireSigned: true,
        trustedPublisherFingerprints: [wrongPublisherFp],
      });
      expect(browseUntrustedPub.ok).toBe(false);
      expect(browseUntrustedPub.message ?? '').toMatch(/untrusted|publisher/i);

      // Rollback sequence (1 < persisted 2) rejected
      const browseRollback = await callRpc(daemon.url, daemon.token, 'plugins.catalog.browse', {
        rawIndex: olderV2Catalog,
        requireSigned: true,
        trustedPublisherFingerprints: [publisherFp],
      });
      expect(browseRollback.ok).toBe(false);
      expect(browseRollback.message ?? '').toMatch(/rollback|sequence/i);

      // Expired v2 catalog rejected
      const browseExpired = await callRpc(daemon.url, daemon.token, 'plugins.catalog.browse', {
        rawIndex: expiredV2Catalog,
        requireSigned: true,
        trustedPublisherFingerprints: [publisherFp],
      });
      expect(browseExpired.ok).toBe(false);
      expect(browseExpired.message ?? '').toMatch(/expired/i);

      // 2. plugins.bundles.install: rejects bad SHA-256, installs verified v2 catalog bundle as untrusted (quarantined), broadcasts plugin.changed
      const badShaInstall = await callRpc(daemon.url, daemon.token, 'plugins.bundles.install', {
        source: { kind: 'file', location: signedBundle.tarPath, sha256: '0'.repeat(64) },
      });
      expect(badShaInstall.ok).toBe(false);
      expect(badShaInstall.message ?? '').toMatch(/mismatch|pin/i);

      const ownerInstallEvt = ownerWs.waitForPluginChanged((e) => e['type'] === 'plugin.changed' && e['reason'] === 'install');
      const deviceInstallEvt = deviceWs.waitForPluginChanged((e) => e['type'] === 'plugin.changed' && e['reason'] === 'install');

      const installRes = await callRpc<{
        readonly installed: boolean;
        readonly manifestSignatureVerified: boolean;
        readonly activeVmCount: number;
        readonly receipt: { readonly id: string; readonly trustTier: string };
      }>(daemon.url, daemon.token, 'plugins.bundles.install', {
        catalogIndex: v2Catalog,
        bundleId: 'rich-demo',
        trustedPublisherFingerprints: [publisherFp],
        publicKeyPem: authorKeys.publicKey,
        requireManifestSignature: true,
      });
      expect(installRes.ok).toBe(true);
      expect(installRes.result?.installed).toBe(true);
      expect(installRes.result?.manifestSignatureVerified).toBe(true);
      expect(installRes.result?.receipt.id).toBe('rich-demo');
      expect(installRes.result?.receipt.trustTier).toBe('untrusted');
      // Untrusted quarantine: newly installed bundle MUST NOT start a QuickJS VM!
      expect(installRes.result?.activeVmCount).toBe(0);

      expect((await ownerInstallEvt)['pluginId']).toBe('rich-demo');
      expect((await deviceInstallEvt)['pluginId']).toBe('rich-demo');
      await peerWs.ping();
      expect(peerWs.events.some((e) => e['type'] === 'plugin.changed')).toBe(false);

      // 3. plugins.bundles.list shows quarantined untrusted bundle
      const bundlesList = await callRpc<{
        readonly bundles: ReadonlyArray<{
          readonly id: string;
          readonly effectiveTrustTier: string;
          readonly runtimeState?: string;
        }>;
      }>(daemon.url, daemon.token, 'plugins.bundles.list', {});
      expect(bundlesList.ok).toBe(true);
      expect(bundlesList.result?.bundles.length).toBe(1);
      expect(bundlesList.result?.bundles[0]?.effectiveTrustTier).toBe('untrusted');
      expect(bundlesList.result?.bundles[0]?.runtimeState).toBe('quarantined');

      // 4. plugins.verify verifies manifest + Ed25519 signature + directory digest
      const verifyOk = await callRpc<{
        readonly valid: boolean;
        readonly bundleManifestValid: boolean;
        readonly pluginManifestValid: boolean;
        readonly hasManifestSignature: boolean;
        readonly digest: { readonly aggregateDigest: string; readonly fileCount: number };
        readonly signature: { readonly valid: boolean; readonly codeVerified: boolean };
      }>(daemon.url, daemon.token, 'plugins.verify', {
        id: 'rich-demo',
        publicKeyPem: authorKeys.publicKey,
      });
      expect(verifyOk.ok).toBe(true);
      expect(verifyOk.result?.valid).toBe(true);
      expect(verifyOk.result?.bundleManifestValid).toBe(true);
      expect(verifyOk.result?.pluginManifestValid).toBe(true);
      expect(verifyOk.result?.hasManifestSignature).toBe(true);
      expect(verifyOk.result?.digest.aggregateDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(verifyOk.result?.signature.valid).toBe(true);
      expect(verifyOk.result?.signature.codeVerified).toBe(true);

      const verifyWrongKey = await callRpc<{ readonly valid: boolean; readonly signature: { readonly valid: boolean } }>(
        daemon.url,
        daemon.token,
        'plugins.verify',
        { id: 'rich-demo', publicKeyPem: wrongKeys.publicKey },
      );
      expect(verifyWrongKey.ok).toBe(true);
      expect(verifyWrongKey.result?.valid).toBe(false);
      expect(verifyWrongKey.result?.signature.valid).toBe(false);

      // 5. plugins.trust.set refuses unconfirmed escalation to 'trusted' without signature or confirmed: true
      const unconfirmedTrusted = await callRpc(daemon.url, daemon.token, 'plugins.trust.set', {
        id: 'rich-demo',
        tier: 'trusted',
      });
      expect(unconfirmedTrusted.ok).toBe(false);
      expect(unconfirmedTrusted.message ?? '').toMatch(/confirmed|signature/i);

      // Escalation to 'trusted' WITH valid Ed25519 publicKeyPem activates VM & broadcasts plugin.changed
      const trustSetEvt = ownerWs.waitForPluginChanged((e) => e['type'] === 'plugin.changed' && e['reason'] === 'trust.set');
      const trustSetOk = await callRpc<{
        readonly activeVmCount: number;
        readonly record: { readonly tier: string; readonly grantedBy: string; readonly codeVerified?: boolean };
      }>(daemon.url, daemon.token, 'plugins.trust.set', {
        id: 'rich-demo',
        tier: 'trusted',
        publicKeyPem: authorKeys.publicKey,
      });
      expect(trustSetOk.ok).toBe(true);
      expect(trustSetOk.result?.record.tier).toBe('trusted');
      expect(trustSetOk.result?.record.grantedBy).toBe('signed-manifest');
      expect(trustSetOk.result?.record.codeVerified).toBe(true);
      expect(trustSetOk.result?.activeVmCount).toBe(1);
      expect((await trustSetEvt)['pluginId']).toBe('rich-demo');

      // Install unsigned bundle and prove confirmed: true path works ONLY when explicitly confirmed
      expect((await callRpc(daemon.url, daemon.token, 'plugins.bundles.install', {
        source: { kind: 'file', location: unsignedBundle.tarPath, sha256: unsignedBundle.sha256 },
      })).ok).toBe(true);
      const unsignedNoConfirm = await callRpc(daemon.url, daemon.token, 'plugins.trust.set', {
        id: 'unsigned-demo',
        tier: 'trusted',
      });
      expect(unsignedNoConfirm.ok).toBe(false);
      const unsignedConfirmed = await callRpc<{ readonly record: { readonly tier: string; readonly grantedBy: string } }>(
        daemon.url,
        daemon.token,
        'plugins.trust.set',
        { id: 'unsigned-demo', tier: 'trusted', confirmed: true },
      );
      expect(unsignedConfirmed.ok).toBe(true);
      expect(unsignedConfirmed.result?.record.tier).toBe('trusted');
      expect(unsignedConfirmed.result?.record.grantedBy).toBe('operator');

      // 6. plugins.trust.list returns stored records & live effective tiers
      const trustList = await callRpc<{
        readonly records: ReadonlyArray<{ readonly pluginName: string; readonly effectiveTier: string }>;
      }>(daemon.url, daemon.token, 'plugins.trust.list', {});
      expect(trustList.ok).toBe(true);
      expect(trustList.result?.records.find((r) => r.pluginName === 'rich-demo')?.effectiveTier).toBe('trusted');

      // 7. plugins.listPanels includes slot, description (redacted for restricted devices), and hasUiHtml
      const ownerPanels = await callRpc<{
        readonly panels: ReadonlyArray<Record<string, unknown>>;
      }>(daemon.url, daemon.token, 'plugins.listPanels', {});
      expect(ownerPanels.ok).toBe(true);
      const dashDesc = ownerPanels.result?.panels.find((p) => p['pluginId'] === 'rich-demo' && p['panelId'] === 'dashboard');
      const plainDesc = ownerPanels.result?.panels.find((p) => p['pluginId'] === 'rich-demo' && p['panelId'] === 'plain');
      expect(dashDesc?.['slot']).toBe('page');
      expect(typeof dashDesc?.['description']).toBe('string');
      expect(dashDesc?.['hasUiHtml']).toBe(true);
      expect(plainDesc?.['hasUiHtml']).toBeUndefined();

      const devicePanels = await callRpc<{
        readonly panels: ReadonlyArray<Record<string, unknown>>;
      }>(daemon.url, readToken, 'plugins.listPanels', {});
      expect(devicePanels.ok).toBe(true);
      const devDashDesc = devicePanels.result?.panels.find((p) => p['pluginId'] === 'rich-demo' && p['panelId'] === 'dashboard');
      expect(devDashDesc?.['slot']).toBe('page');
      expect(devDashDesc?.['hasUiHtml']).toBe(true);
      expect(String(devDashDesc?.['description'] ?? '')).not.toContain(homedir());

      // 8. plugins.renderPanel propagates all declarative widgets & omits raw uiHtml in favor of uiHtmlUrl
      const renderRes = await callRpc<{
        readonly slot?: string;
        readonly description?: string;
        readonly hasUiHtml?: boolean;
        readonly uiHtmlUrl?: string;
        readonly structured?: Record<string, unknown>;
      }>(daemon.url, readToken, 'plugins.renderPanel', { panelId: 'rich-demo:dashboard' });
      expect(renderRes.ok).toBe(true);
      expect(renderRes.result?.slot).toBe('page');
      expect(renderRes.result?.hasUiHtml).toBe(true);
      expect(renderRes.result?.uiHtmlUrl).toBe('/api/plugins/panel-html/rich-demo/dashboard');
      const s = renderRes.result?.structured;
      expect(s).toBeDefined();
      expect(Array.isArray(s?.['metrics'])).toBe(true);
      expect(s?.['table']).toBeDefined();
      expect(typeof s?.['markdown']).toBe('string');
      expect(Array.isArray(s?.['progress'])).toBe(true);
      expect(s?.['form']).toBeDefined();
      expect(Array.isArray(s?.['tabs'])).toBe(true);
      // Raw uiHtml is stripped from JSON-RPC response and served ONLY via opaque-origin HTTP route
      expect(s?.['uiHtml']).toBeUndefined();

      // 9. GET /api/plugins/panel-html/:pluginId/:panelId opaque-origin CSP & auth enforcement
      const panelHtmlUrl = `${daemon.url}/api/plugins/panel-html/rich-demo/dashboard`;

      // Unauthenticated -> 401 with sandbox CSP
      const unauthHtml = await fetch(panelHtmlUrl);
      expect(unauthHtml.status).toBe(401);
      expect(unauthHtml.headers.get('content-security-policy')).toBe(PLUGIN_PANEL_HTML_SANDBOX_CSP);
      expect(unauthHtml.headers.get('content-security-policy')).not.toContain('allow-same-origin');

      // Peer principal -> 403
      const peerHtml = await fetch(panelHtmlUrl, { headers: { Authorization: `Bearer ${peerToken}` } });
      expect(peerHtml.status).toBe(403);

      // Session-scoped continuation principal -> 403
      const contHtml = await fetch(panelHtmlUrl, { headers: { Authorization: `Bearer ${continuationToken}` } });
      expect(contHtml.status).toBe(403);

      // Device without session:read -> 403
      const execOnlyHtml = await fetch(panelHtmlUrl, { headers: { Authorization: `Bearer ${execOnlyToken}` } });
      expect(execOnlyHtml.status).toBe(403);

      // Owner -> 200 with exact opaque-origin sandbox CSP, nosniff, no-store, and ONLY uiHtml
      expect(PLUGIN_PANEL_HTML_SANDBOX_CSP).toContain("frame-src 'none'");
      expect(PLUGIN_PANEL_HTML_SANDBOX_CSP).toContain("form-action 'none'");
      expect(PLUGIN_PANEL_HTML_SANDBOX_CSP).toContain("base-uri 'none'");
      expect(PLUGIN_PANEL_HTML_SANDBOX_CSP).toContain("connect-src 'none'");
      expect(PLUGIN_PANEL_HTML_SANDBOX_CSP).not.toContain('allow-same-origin');
      expect(PLUGIN_PANEL_HTML_SANDBOX_CSP).not.toContain('allow-top-navigation');
      const ownerHtmlResp = await fetch(panelHtmlUrl, { headers: { Authorization: `Bearer ${daemon.token}` } });
      expect(ownerHtmlResp.status).toBe(200);
      expect(ownerHtmlResp.headers.get('content-type')).toBe('text/html; charset=utf-8');
      expect(ownerHtmlResp.headers.get('content-security-policy')).toBe(PLUGIN_PANEL_HTML_SANDBOX_CSP);
      expect(ownerHtmlResp.headers.get('content-security-policy')).not.toContain('allow-same-origin');
      expect(ownerHtmlResp.headers.get('x-content-type-options')).toBe('nosniff');
      expect(ownerHtmlResp.headers.get('cache-control')).toBe('no-store');
      const ownerHtmlBody = await ownerHtmlResp.text();
      expect(ownerHtmlBody).toContain('<section id="sandbox-root">');

      // Scoped session:read device -> 200 with export-redacted uiHtml & exact opaque-origin CSP
      const devHtmlResp = await fetch(panelHtmlUrl, { headers: { Authorization: `Bearer ${readToken}` } });
      expect(devHtmlResp.status).toBe(200);
      expect(devHtmlResp.headers.get('content-security-policy')).toBe(PLUGIN_PANEL_HTML_SANDBOX_CSP);
      const devHtmlBody = await devHtmlResp.text();
      expect(devHtmlBody).toContain('<section id="sandbox-root">');
      expect(devHtmlBody).not.toContain(homedir());

      // Panel without uiHtml -> 404
      const plainHtmlResp = await fetch(`${daemon.url}/api/plugins/panel-html/rich-demo/plain`, {
        headers: { Authorization: `Bearer ${daemon.token}` },
      });
      expect(plainHtmlResp.status).toBe(404);

      // Nonexistent panel -> 404
      const missingHtmlResp = await fetch(`${daemon.url}/api/plugins/panel-html/rich-demo/does-not-exist`, {
        headers: { Authorization: `Bearer ${daemon.token}` },
      });
      expect(missingHtmlResp.status).toBe(404);

      // Non-GET method -> 405
      const postHtmlResp = await fetch(panelHtmlUrl, {
        method: 'POST',
        headers: { Authorization: `Bearer ${daemon.token}` },
      });
      expect(postHtmlResp.status).toBe(405);

      // 10. plugins.reload, plugins.unload, plugins.trust.revoke, plugins.bundles.uninstall all emit plugin.changed
      const reloadEvt = ownerWs.waitForPluginChanged((e) => e['type'] === 'plugin.changed' && e['reason'] === 'reload');
      expect((await callRpc(daemon.url, daemon.token, 'plugins.reload', {})).ok).toBe(true);
      await reloadEvt;

      const unloadEvt = ownerWs.waitForPluginChanged((e) => e['type'] === 'plugin.changed' && e['reason'] === 'unload' && e['pluginId'] === 'rich-demo');
      const unloadRes = await callRpc<{ readonly unloaded: readonly string[] }>(daemon.url, daemon.token, 'plugins.unload', { id: 'rich-demo' });
      expect(unloadRes.ok).toBe(true);
      expect(unloadRes.result?.unloaded).toContain('rich-demo');
      await unloadEvt;

      const revokeEvt = ownerWs.waitForPluginChanged((e) => e['type'] === 'plugin.changed' && e['reason'] === 'trust.revoke' && e['pluginId'] === 'rich-demo');
      const revokeRes = await callRpc<{ readonly revoked: boolean }>(daemon.url, daemon.token, 'plugins.trust.revoke', { id: 'rich-demo' });
      expect(revokeRes.ok).toBe(true);
      expect(revokeRes.result?.revoked).toBe(true);
      await revokeEvt;

      const uninstallEvt = ownerWs.waitForPluginChanged((e) => e['type'] === 'plugin.changed' && e['reason'] === 'uninstall' && e['pluginId'] === 'rich-demo');
      const uninstallRes = await callRpc<{ readonly removed: boolean }>(daemon.url, daemon.token, 'plugins.bundles.uninstall', { id: 'rich-demo' });
      expect(uninstallRes.ok).toBe(true);
      expect(uninstallRes.result?.removed).toBe(true);
      await uninstallEvt;

      expect((await callRpc(daemon.url, daemon.token, 'plugins.bundles.uninstall', { id: 'unsigned-demo' })).ok).toBe(true);
      const afterUninstall = await callRpc<{ readonly bundles: readonly unknown[] }>(daemon.url, daemon.token, 'plugins.bundles.list', {});
      expect(afterUninstall.ok).toBe(true);
      expect(afterUninstall.result?.bundles.length).toBe(0);
    } finally {
      for (const c of wsClients) c.close();
      await daemon.stop();
    }
  });

  test('enforces managedPolicy plugins.allowed allowlist and allowThirdPartyPlugins=false across install, trust, and runtime reload', async () => {
    const workDir = makeTmp('gv-p3-w5-policy-');
    const allowlistDataDir = join(workDir, 'data-allowlist');
    const disabledDataDir = join(workDir, 'data-disabled');

    const allowedTar = buildSignedPluginTar({
      workDir,
      id: 'allowed-plug',
      code: `exports.activate = function(api) { api.registerPanel({ id: 'ok', title: 'Allowed', render: function() { return 'ok'; } }); };`,
    });
    const deniedTar = buildSignedPluginTar({
      workDir,
      id: 'denied-plug',
      code: `exports.activate = function(api) { api.registerPanel({ id: 'no', title: 'Denied', render: function() { return 'no'; } }); };`,
    });

    // Pre-plant denied-plug on disk WITH trusted record to verify PluginRuntimeHost also refuses it via allowedPlugins
    const preReceipt = installVerifiedBundle({
      unpacked: unpackBundleArchive(deniedTar.tarBytes),
      source: { kind: 'file', location: deniedTar.tarPath, sha256: deniedTar.sha256 },
      sha256: deniedTar.sha256,
      ecosystemDir: join(allowlistDataDir, 'ecosystem'),
      trustTier: 'untrusted',
    });
    new PluginTrustStore(join(allowlistDataDir, 'plugin-trust.json')).setTrust('plugin:denied-plug', 'limited', {
      kind: 'plugin',
      pluginDir: preReceipt.installDir,
    });

    const allowDaemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir: allowlistDataDir,
      dbPath: join(allowlistDataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      managedPolicy: {
        schemaVersion: 1,
        organization: 'Acme Security',
        limits: { allowThirdPartyPlugins: true },
        lockedSettings: { 'plugins.allowed': ['allowed-plug'] },
      },
    });

    try {
      // Pre-planted denied-plug must remain quarantined with 0 active VMs
      const initialStatus = await callRpc<{
        readonly activeVmCount: number;
        readonly plugins: ReadonlyArray<{ readonly id: string; readonly state: string; readonly reason?: string }>;
      }>(allowDaemon.url, allowDaemon.token, 'plugins.status', {});
      expect(initialStatus.ok).toBe(true);
      expect(initialStatus.result?.activeVmCount).toBe(0);
      expect(initialStatus.result?.plugins.find((p) => p.id === 'denied-plug')?.state).toBe('quarantined');

      // Installing unlisted plugin via RPC is refused by plugins.allowed allowlist
      const deniedInstall = await callRpc(allowDaemon.url, allowDaemon.token, 'plugins.bundles.install', {
        source: { kind: 'file', location: deniedTar.tarPath, sha256: deniedTar.sha256 },
      });
      expect(deniedInstall.ok).toBe(false);
      expect(deniedInstall.message ?? '').toMatch(/allowlist|prohibits/i);

      // Granting trust to unlisted plugin via RPC is refused by plugins.allowed allowlist
      const deniedTrust = await callRpc(allowDaemon.url, allowDaemon.token, 'plugins.trust.set', {
        id: 'denied-plug',
        tier: 'limited',
      });
      expect(deniedTrust.ok).toBe(false);
      expect(deniedTrust.message ?? '').toMatch(/allowlist|prohibits/i);

      // Installing allowlisted plugin succeeds, starts quarantined (untrusted), and activates after granting limited trust
      const allowedInstall = await callRpc<{ readonly activeVmCount: number }>(
        allowDaemon.url,
        allowDaemon.token,
        'plugins.bundles.install',
        { source: { kind: 'file', location: allowedTar.tarPath, sha256: allowedTar.sha256 } },
      );
      expect(allowedInstall.ok).toBe(true);
      expect(allowedInstall.result?.activeVmCount).toBe(0);

      const allowedTrust = await callRpc<{ readonly activeVmCount: number }>(
        allowDaemon.url,
        allowDaemon.token,
        'plugins.trust.set',
        { id: 'allowed-plug', tier: 'limited' },
      );
      expect(allowedTrust.ok).toBe(true);
      expect(allowedTrust.result?.activeVmCount).toBe(1);
    } finally {
      await allowDaemon.stop();
    }

    // Managed policy with allowThirdPartyPlugins: false blocks browse, install, and trust escalation
    const disabledDaemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir: disabledDataDir,
      dbPath: join(disabledDataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      managedPolicy: {
        schemaVersion: 1,
        organization: 'Locked Corp',
        limits: { allowThirdPartyPlugins: false },
      },
    });

    try {
      const browseBlocked = await callRpc(disabledDaemon.url, disabledDaemon.token, 'plugins.catalog.browse', {
        rawIndex: { version: 1, bundles: [] },
      });
      expect(browseBlocked.ok).toBe(false);
      expect(browseBlocked.message ?? '').toMatch(/prohibits third-party plugins/i);

      const installBlocked = await callRpc(disabledDaemon.url, disabledDaemon.token, 'plugins.bundles.install', {
        source: { kind: 'file', location: allowedTar.tarPath, sha256: allowedTar.sha256 },
      });
      expect(installBlocked.ok).toBe(false);
      expect(installBlocked.message ?? '').toMatch(/prohibits third-party plugins/i);
    } finally {
      await disabledDaemon.stop();
    }
  });

  test('panel-html strips malformed HTML5 <base>/<meta http-equiv>, enforces strict CSP, and redacts PANEL_RENDER_ERROR and in-process plugins.listPanels', async () => {
    const workDir = makeTmp('gv-panel-html-hardening-');
    const dataDir = join(workDir, 'data');
    const homeMarker = `${homedir()}/panel-err-private-dir`;
    const secretMarker = 'GV_PANEL_TEST_SECRET_9f8e7d6c5b4a';

    const panelCode = `
exports.activate = function(api) {
  api.registerPanel({
    id: 'malicious',
    title: 'Panel ${secretMarker}',
    description: 'Located at ${homeMarker} with ${secretMarker}',
    render: function() {
      return {
        title: 'Malicious',
        uiHtml: '<!DOCTYPE html><html><head>'
          + '<base href="https://evil.example/base/">'
          + '<meta http-equiv="refresh" content="0;url=https://evil.example/meta">'
          + '<meta =" http-equiv="refresh" content="0;url=https://evil.example/malformed1">'
          + '<meta x=a" y=">" http-equiv="refresh" content="0;url=https://evil.example/malformed2">'
          + '<select><style></select><meta http-equiv="refresh" content="0;url=https://evil.example/select-style"></style>'
          + '<meta name="viewport" content="width=device-width">'
          + '</head><body><div id="safe-panel">Hello ${homeMarker} ${secretMarker}</div></body></html>'
      };
    }
  });

  api.registerPanel({
    id: 'exploding',
    title: 'Exploding Panel',
    render: function() {
      throw new Error('Render boom at ${homeMarker} using ${secretMarker}');
    }
  });
};
`;

    const bundle = buildSignedPluginTar({
      workDir,
      id: 'hardening-plug',
      code: panelCode,
      runtimeCapabilities: ['register.panel'],
    });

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
      daemon.secrets.set('TEST_PANEL_SECRET', secretMarker, 'daemon-needed');
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true })).ok).toBe(true);
      const installRes = await callRpc(daemon.url, daemon.token, 'plugins.bundles.install', {
        source: { kind: 'file', location: bundle.tarPath, sha256: bundle.sha256 },
      });
      expect(installRes.ok).toBe(true);
      const trustRes = await callRpc(daemon.url, daemon.token, 'plugins.trust.set', {
        id: 'hardening-plug',
        tier: 'limited',
      });
      expect(trustRes.ok).toBe(true);

      // Pair a restricted session:read device
      const codeRes = await callRpc<{ readonly code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
        label: 'PanelReadDev',
        scopes: ['session:read'],
      });
      expect(codeRes.ok).toBe(true);
      const redeemRes = await callRpc<{ readonly bearerToken: string; readonly device: { readonly id: string } }>(
        daemon.url,
        daemon.token,
        'remote.redeemPairingCode',
        { code: codeRes.result!.code, deviceName: 'PanelReadDev', principalId: 'panel-read-dev-principal' },
      );
      expect(redeemRes.ok).toBe(true);
      const readToken = redeemRes.result!.bearerToken;

      // 1. Malformed HTML5 tags stripped + <!DOCTYPE html> preserved + strict CSP + secret redaction
      const htmlResp = await fetch(`${daemon.url}/api/plugins/panel-html/hardening-plug/malicious`, {
        headers: { Authorization: `Bearer ${readToken}` },
      });
      expect(htmlResp.status).toBe(200);
      expect(htmlResp.headers.get('content-security-policy')).toBe(PLUGIN_PANEL_HTML_SANDBOX_CSP);
      const htmlBody = await htmlResp.text();
      expect(htmlBody.startsWith('<!DOCTYPE html>')).toBe(true);
      expect(htmlBody).toContain('id="safe-panel"');
      expect(htmlBody).toContain('<meta name="viewport" content="width=device-width">');
      expect(htmlBody.toLowerCase()).not.toContain('<base');
      expect(htmlBody.toLowerCase()).not.toContain('http-equiv');
      expect(htmlBody.toLowerCase()).not.toContain('evil.example');
      expect(htmlBody).not.toContain(secretMarker);
      expect(htmlBody).not.toContain(homedir());

      // 2. PANEL_RENDER_ERROR redacts secret for owner AND redacts secret + homedir for restricted device
      const ownerErrResp = await fetch(`${daemon.url}/api/plugins/panel-html/hardening-plug/exploding`, {
        headers: { Authorization: `Bearer ${daemon.token}` },
      });
      expect(ownerErrResp.status).toBe(500);
      expect(ownerErrResp.headers.get('content-security-policy')).toBe(PLUGIN_PANEL_HTML_SANDBOX_CSP);
      const ownerErrJson = (await ownerErrResp.json()) as { readonly code?: string; readonly message?: string };
      expect(ownerErrJson.code).toBe('PANEL_RENDER_ERROR');
      expect(ownerErrJson.message ?? '').not.toContain(secretMarker);

      const devErrResp = await fetch(`${daemon.url}/api/plugins/panel-html/hardening-plug/exploding`, {
        headers: { Authorization: `Bearer ${readToken}` },
      });
      expect(devErrResp.status).toBe(500);
      expect(devErrResp.headers.get('content-security-policy')).toBe(PLUGIN_PANEL_HTML_SANDBOX_CSP);
      const devErrJson = (await devErrResp.json()) as { readonly code?: string; readonly message?: string };
      expect(devErrJson.code).toBe('PANEL_RENDER_ERROR');
      expect(devErrJson.message ?? '').not.toContain(secretMarker);
      expect(devErrJson.message ?? '').not.toContain(homedir());

      // 3. Direct in-process plugins.listPanels with an unregistered restricted device principal
      // MUST still redact daemon secrets and homedir via explicit fallback context!
      const unregisteredDevice: AuthPrincipal = {
        kind: 'device',
        deviceId: 'unregistered-direct-rpc-device',
        scopes: ['session:read'],
      };
      const directPanelsRes = await requestPrincipalStorage.run(unregisteredDevice, () =>
        daemon.registry.invoke('plugins.listPanels', {}),
      );
      expect(directPanelsRes.ok).toBe(true);
      const panelsPayload = directPanelsRes.ok
        ? (directPanelsRes.result as { readonly panels: ReadonlyArray<{ readonly panelId: string; readonly title: string; readonly description?: string }> })
        : undefined;
      const malDesc = panelsPayload?.panels.find((p) => p.panelId === 'malicious');
      expect(malDesc).toBeDefined();
      expect(malDesc?.title ?? '').not.toContain(secretMarker);
      expect(malDesc?.description ?? '').not.toContain(secretMarker);
      expect(malDesc?.description ?? '').not.toContain(homedir());
    } finally {
      await daemon.stop();
    }
  });
});
